// sessionVouch.js: the @threespeak session vouch, verified with Node's own crypto.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { require, rootPath } from './_helpers/load.js';
import { hiveKeyPair, signVouch } from '../../helpers/vouch.js';

const sv = require(rootPath('sessionVouch.js'));

const KEY = hiveKeyPair();
const OTHER = hiveKeyPair();

beforeEach(() => { sv._resetKeys(); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); sv._resetKeys(); });

const args = (over = {}) => {
  const timestamp = over.timestamp ?? Date.now();
  const user = over.user ?? '~newbie1';
  const kind = over.kind ?? 'progress';
  return { user, kind, timestamp, signature: over.signature ?? signVouch(KEY, user, timestamp, kind) };
};

describe('publicKeyFromHive', () => {
  it('reads a Hive public key, and refuses one with a bad checksum or shape', () => {
    expect(sv.publicKeyFromHive(KEY.pub)).not.toBeNull();
    const broken = `${KEY.pub.slice(0, -1)}${KEY.pub.endsWith('1') ? '2' : '1'}`;
    expect(sv.publicKeyFromHive(broken)).toBeNull();
    expect(sv.publicKeyFromHive('STM0OIl')).toBeNull();
    expect(sv.publicKeyFromHive('')).toBeNull();
    expect(sv.publicKeyFromHive(`STM${'1'.repeat(50)}`)).toBeNull();
  });
});

describe('verifySessionVouch with pinned keys', () => {
  beforeEach(() => { vi.stubEnv('VOUCH_PUBLIC_KEYS', ` ${OTHER.pub}, ${KEY.pub} `); });

  it('accepts a vouch signed by any pinned key', async () => {
    expect(await sv.verifySessionVouch(args())).toBe(true);
  });

  it('builds the same message as the site and the checker', () => {
    expect(sv.vouchMessage('~newbie1', 1700000000000, 'progress')).toBe('3speak-podcasts|progress-vouch|~newbie1|session|1700000000000');
  });

  it('refuses a vouch for another user, another kind, or another time', async () => {
    const a = args();
    expect(await sv.verifySessionVouch({ ...a, user: '~newbie2' })).toBe(false);
    expect(await sv.verifySessionVouch({ ...a, kind: 'listen' })).toBe(false);
    expect(await sv.verifySessionVouch({ ...a, timestamp: a.timestamp + 1 })).toBe(false);
  });

  it('refuses a vouch older than a day (or a day ahead), unless maxAgeMs allows it', async () => {
    const old = args({ timestamp: Date.now() - 25 * 3600 * 1000 });
    expect(await sv.verifySessionVouch(old)).toBe(false);
    expect(await sv.verifySessionVouch({ ...old, maxAgeMs: 26 * 3600 * 1000 })).toBe(true);
    expect(await sv.verifySessionVouch(args({ timestamp: Date.now() + 25 * 3600 * 1000 }))).toBe(false);
  });

  it('refuses a signature by a key that is not a signer', async () => {
    vi.stubEnv('VOUCH_PUBLIC_KEYS', OTHER.pub);
    expect(await sv.verifySessionVouch(args())).toBe(false);
  });

  it.each([
    ['no signature', { signature: undefined }],
    ['a short signature', { signature: 'ab12' }],
    ['a signature that is not hex', { signature: 'z'.repeat(130) }],
    ['a signature object', { signature: { $gt: '' } }],
    ['no timestamp', { timestamp: undefined }],
    ['a timestamp that is not a number', { timestamp: 'soon' }],
    ['a user that is not a name', { user: 'a b' }],
    ['a kind that is not a word', { kind: 'pro|gress' }],
  ])('refuses %s, never throwing', async (_label, over) => {
    const a = { ...args(), ...over };
    expect(await sv.verifySessionVouch(a)).toBe(false);
  });
});

describe('verifySessionVouch with keys from Hive', () => {
  const accounts = (keys) => vi.fn(async () => ({
    ok: true,
    json: async () => ({ result: [{ name: 'threespeak', posting: { key_auths: keys.map((k) => [k, 1]) } }] }),
  }));

  beforeEach(() => { vi.stubEnv('HIVE_API', 'https://hive.test'); });

  it('reads the posting keys of VOUCH_SIGNERS once and keeps them', async () => {
    const fetch = accounts([OTHER.pub, KEY.pub]);
    vi.stubGlobal('fetch', fetch);
    expect(await sv.verifySessionVouch(args())).toBe(true);
    expect(await sv.verifySessionVouch(args())).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://hive.test');
    expect(JSON.parse(init.body)).toMatchObject({ method: 'condenser_api.get_accounts', params: [['threespeak']] });
  });

  it('asks for the accounts named in VOUCH_SIGNERS', async () => {
    vi.stubEnv('VOUCH_SIGNERS', 'ThreeSpeak, helper');
    const fetch = accounts([KEY.pub]);
    vi.stubGlobal('fetch', fetch);
    await sv.verifySessionVouch(args());
    expect(JSON.parse(fetch.mock.calls[0][1].body).params).toEqual([['threespeak', 'helper']]);
  });

  it('verifies nothing when Hive cannot be read, and tries again later', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect(await sv.verifySessionVouch(args())).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    sv._resetKeys();
    expect(await sv.verifySessionVouch(args())).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ error: 'x' }) })));
    sv._resetKeys();
    expect(await sv.verifySessionVouch(args())).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      vi.stubGlobal('fetch', accounts([KEY.pub]));
      vi.setSystemTime(Date.now() + 31 * 1000);
      expect(await sv.verifySessionVouch(args())).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a signature with one bit changed never passes', async () => {
    vi.stubGlobal('fetch', accounts([KEY.pub]));
    const a = args();
    const flipped = Buffer.from(a.signature, 'hex');
    flipped[40] ^= 1;
    expect(await sv.verifySessionVouch({ ...a, signature: flipped.toString('hex') })).toBe(false);
  });
});
