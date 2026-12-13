// Hive-style keys and session vouches for tests, made with Node's crypto: a
// public key as `STM` + base58(compressed point + ripemd160 checksum), and a
// signature as one recovery byte + r + s, hex, over sha256 of the vouch message.
import crypto from 'node:crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(buf) {
  let n = BigInt(`0x${buf.toString('hex') || '0'}`);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; out = `1${out}`; }
  return out;
}

/** { privateKey, pub } where pub is the Hive (STM...) form of the public key. */
export function hiveKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const point = Buffer.concat([Buffer.from([(y[y.length - 1] & 1) ? 3 : 2]), x]);
  const check = crypto.createHash('ripemd160').update(point).digest().subarray(0, 4);
  return { privateKey, pub: `STM${base58(Buffer.concat([point, check]))}` };
}

/** The vouch signature `3speak-podcasts|<kind>-vouch|<user>|session|<ts>` by `key`. */
export function signVouch(key, user, timestamp, kind = 'progress') {
  const message = `3speak-podcasts|${kind}-vouch|${user}|session|${timestamp}`;
  const rs = crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return Buffer.concat([Buffer.from([31]), rs]).toString('hex');
}
