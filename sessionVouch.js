/**
 * The session vouch 3speak.tv's API hands a signed-in page: "we verified a session
 * for <user>", signed with a posting key of one of VOUCH_SIGNERS (@threespeak) over
 *
 *   3speak-podcasts|<kind>-vouch|<user>|session|<unix ms>
 *
 * The site's API signs it (POST /api/podcasts/signature, its server/index.cjs), the
 * checker verifies the same message (utils/progressVouch.js). A warm-up user, who
 * has no Hive account yet, is vouched for as `~<handle>`; `~` never appears in a
 * Hive name, so such a vouch can never stand for a Hive account.
 *
 * Verified with Node's own crypto, no Hive library: a Hive signature is one recovery
 * byte followed by r and s, an ECDSA signature on secp256k1 over sha256(message).
 * Instead of recovering the key, r||s is checked against each posting key of the
 * signers.
 *
 * Keys: VOUCH_PUBLIC_KEYS (comma list of STM... keys) when set; otherwise the
 * posting keys of VOUCH_SIGNERS (default `threespeak`), read from HIVE_API and kept
 * for KEY_TTL_MS. A failed read verifies nothing until it is retried.
 *
 * Env: VOUCH_SIGNERS, VOUCH_PUBLIC_KEYS, HIVE_API
 */
const crypto = require('crypto');

const KEY_TTL_MS = 10 * 60 * 1000;
const KEY_FAIL_TTL_MS = 30 * 1000;
const KEY_FETCH_MS = 4000;
const DAY_MS = 24 * 3600 * 1000;
const USER_RE = /^~?[a-z0-9][a-z0-9.-]{1,31}$/;
const KIND_RE = /^[a-z]{1,20}$/;

/** The message a vouch signs. Must match the site's signer and the checker. */
const vouchMessage = (user, timestamp, kind) => ['3speak-podcasts', `${kind}-vouch`, user, 'session', String(timestamp)].join('|');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(str) {
  let n = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error('not base58');
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros += 1;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

/** A Hive public key (`STM` + base58 of key and checksum) as a KeyObject, or null. */
function publicKeyFromHive(text) {
  try {
    const s = String(text || '').trim();
    if (!/^[A-Z]{3}[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(s)) return null;
    const raw = base58Decode(s.slice(3));
    if (raw.length !== 37) return null;
    const point = raw.subarray(0, 33);
    const check = crypto.createHash('ripemd160').update(point).digest().subarray(0, 4);
    if (!check.equals(raw.subarray(33))) return null;
    const full = crypto.ECDH.convertKey(point, 'secp256k1', undefined, undefined, 'uncompressed');
    return crypto.createPublicKey({
      key: { kty: 'EC', crv: 'secp256k1', x: full.subarray(1, 33).toString('base64url'), y: full.subarray(33).toString('base64url') },
      format: 'jwk',
    });
  } catch {
    return null;
  }
}

const hiveApi = () => process.env.HIVE_API || 'https://api.hive.blog';
const signers = () => String(process.env.VOUCH_SIGNERS || 'threespeak')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

let keyCache = { id: '', until: 0, keys: [] };

/** The signers' posting keys as KeyObjects (pinned, or from Hive and cached). */
async function signerKeys() {
  const pinned = String(process.env.VOUCH_PUBLIC_KEYS || '').trim();
  const id = pinned ? `pin:${pinned}` : `hive:${hiveApi()}:${signers().join(',')}`;
  if (keyCache.id === id && keyCache.until > Date.now()) return keyCache.keys;
  let texts = [];
  let ok = true;
  if (pinned) {
    texts = pinned.split(',');
  } else {
    try {
      const r = await fetch(hiveApi(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_accounts', params: [signers()], id: 1 }),
        signal: AbortSignal.timeout(KEY_FETCH_MS),
      });
      const j = r.ok ? await r.json() : null;
      if (!j || !Array.isArray(j.result)) throw new Error('no result');
      for (const acc of j.result) {
        for (const auth of acc?.posting?.key_auths || []) texts.push(auth?.[0]);
      }
    } catch {
      ok = false;
    }
  }
  const keys = texts.map(publicKeyFromHive).filter(Boolean);
  keyCache = { id, until: Date.now() + (ok ? KEY_TTL_MS : KEY_FAIL_TTL_MS), keys };
  return keys;
}

/**
 * Is `signature` a vouch of kind `kind` for `user`, made at `timestamp` (unix ms,
 * at most `maxAgeMs` away from now) by one of the signers? Never throws.
 */
async function verifySessionVouch({ user, kind, signature, timestamp, maxAgeMs = DAY_MS }) {
  try {
    const u = String(user || '');
    if (!USER_RE.test(u) || !KIND_RE.test(String(kind || ''))) return false;
    if (typeof signature !== 'string' || !/^[0-9a-f]{130}$/i.test(signature)) return false;
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > maxAgeMs) return false;
    const rs = Buffer.from(signature, 'hex').subarray(1);
    const message = Buffer.from(vouchMessage(u, ts, kind), 'utf8');
    for (const key of await signerKeys()) {
      if (crypto.verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, rs)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Tests only: forget the cached keys. */
function _resetKeys() {
  keyCache = { id: '', until: 0, keys: [] };
}

module.exports = { verifySessionVouch, publicKeyFromHive, vouchMessage, _resetKeys };
