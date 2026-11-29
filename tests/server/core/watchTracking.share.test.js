// Share bounty views (shareViews.js): a session opened from a share link counts as
// one view for the sharer once its own measured on-screen time passes the bar, with
// a per-day viewer hash and no viewer name stored.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { resetDb, closeTestDb } from '../../helpers/mongo.js';
import {
  loadTracking, driver, seedVideo, freezeClock, tick, one, rows, mintToken, HEADERS,
} from './_helpers/tracking.js';

let wt;
let db;
let d;

const SECRET = 's'.repeat(32);
const TOKEN_SECRET = 'p'.repeat(32);

beforeAll(async () => {
  ({ wt, db } = await loadTracking({
    AD_PARTNER_KEYS: `3speak:${TOKEN_SECRET}`,
  }));
  // Read on every session start, not at load.
  process.env.SHARE_HASH_SECRET = SECRET;
  d = driver(wt);
});
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  freezeClock();
  await resetDb();
  await seedVideo({ duration: 120 }); // badadib/abc123
});
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => {
  delete process.env.SHARE_HASH_SECRET;
  await db.close();
  await closeTestDb();
});

const views = () => rows('share_views');
const token = (v) => mintToken({ v, a: '3speak', p: 'badadib/abc123', secret: TOKEN_SECRET });

async function watch(to, body = {}, headers = HEADERS, beat = {}) {
  const s = (await d.start({ source: '3speak', share: 'alice', ...body }, headers)).body;
  await d.play(s, 0, to, { headers, ...beat });
  return s;
}

describe('a share view', () => {
  it('is written once 30 s were watched on screen, and only once', async () => {
    const s = (await d.start({ source: '3speak', share: '@Alice' })).body;
    await d.play(s, 0, 25);
    expect(await views()).toEqual([]);
    await d.play(s, 25, 30);
    await d.play(s, 30, 60);
    const all = await views();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ sid: s.sid, owner: 'badadib', permlink: 'abc123', type: 'embed', sharer: 'alice', signed: false, userAgent: 'vitest-agent' });
    expect(all[0].key).toMatch(/^[0-9a-f]{32}$/);
    expect(all[0].day).toBe(new Date().toISOString().slice(0, 10));
    // No name, no address.
    expect(JSON.stringify(all[0])).not.toContain('203.0.113.7');
    expect(all[0]).not.toHaveProperty('viewer');
    expect((await one('view-sessions', { sid: s.sid })).shareCounted).toBe(true);
  });

  it('counts on-screen time only: beats from a hidden tab do not get there', async () => {
    await watch(60, {}, HEADERS, { hidden: true });
    expect(await views()).toEqual([]);
  });

  it('a video shorter than the bar counts at 80% of it', async () => {
    await resetDb();
    await seedVideo({ duration: 20 });
    const s = (await d.start({ source: '3speak', share: 'alice' })).body;
    await d.play(s, 0, 15, { step: 5 });
    expect(await views()).toEqual([]);
    await d.play(s, 15, 20, { step: 5 });
    expect(await views()).toHaveLength(1);
  });

  it('the same connection on the same video and day has the same key; another day or video does not', async () => {
    await watch(30);
    await watch(30);
    const [a, b] = await views();
    expect(a.key).toBe(b.key);
    await watch(30, {}, { ...HEADERS, 'x-real-ip': '198.51.100.9' });
    expect((await views())[2].key).not.toBe(a.key);
    tick(24 * 3600 * 1000);
    await watch(30);
    expect((await views())[3].key).not.toBe(a.key);
  });

  it('a proven signed-in viewer is marked signed and keyed by login, whatever the connection', async () => {
    await watch(30, { shareViewerToken: token('bob') });
    await watch(30, { shareViewerToken: token('bob') }, { ...HEADERS, 'x-real-ip': '198.51.100.9' });
    const [a, b] = await views();
    expect(a.signed).toBe(true);
    expect(a.key).toBe(b.key);
    // The proof is for the share only: it does not put a name on the session.
    const s = await one('view-sessions', { sid: a.sid });
    expect(s.viewer).toBeNull();
    expect(s.shareSigned).toBe(true);
  });

  it('a forged or foreign token is simply unsigned', async () => {
    await watch(30, { shareViewerToken: mintToken({ v: 'bob', a: '3speak', p: 'badadib/abc123', secret: 'x'.repeat(32) }) });
    await watch(30, { shareViewerToken: mintToken({ v: 'bob', a: '3speak', p: 'badadib/other', secret: TOKEN_SECRET }) });
    expect((await views()).map((v) => v.signed)).toEqual([false, false]);
  });
});

describe('no share view', () => {
  it('without a share, or with one that is not a Hive name', async () => {
    const plain = (await d.start({ source: '3speak' })).body;
    await d.play(plain, 0, 40);
    await watch(40, { share: 'no spaces!' });
    await watch(40, { share: 'ab' });
    expect(await views()).toEqual([]);
  });

  it('when the sharer is the creator, or the viewer is the sharer or the creator', async () => {
    await watch(40, { share: 'badadib' });
    await watch(40, { shareViewerToken: token('alice') });
    await watch(40, { shareViewerToken: token('badadib') });
    await watch(40, { viewer: 'alice' }); // named without proof by 3speak.tv
    expect(await views()).toEqual([]);
  });

  it('when there is no hash secret', async () => {
    const saved = process.env.IP_HASH_SECRET;
    const savedView = process.env.VIEW_IP_HASH_SECRET;
    delete process.env.SHARE_HASH_SECRET;
    delete process.env.IP_HASH_SECRET;
    delete process.env.VIEW_IP_HASH_SECRET;
    try {
      await watch(40);
      expect(await views()).toEqual([]);
    } finally {
      process.env.SHARE_HASH_SECRET = SECRET;
      if (saved !== undefined) process.env.IP_HASH_SECRET = saved;
      if (savedView !== undefined) process.env.VIEW_IP_HASH_SECRET = savedView;
    }
  });

  it('a failing write never breaks the beat', async () => {
    const s = (await d.start({ source: '3speak', share: 'alice' })).body;
    const database = (await import('../../helpers/mongo.js')).testDb;
    const dbh = await database();
    await dbh.createCollection('share_views').catch(() => {});
    await dbh.command({ collMod: 'share_views', validator: { sharer: { $type: 'int' } }, validationAction: 'error' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const last = await d.play(s, 0, 35);
      expect(last.status).toBe(200);
      expect(await views()).toEqual([]);
    } finally {
      await dbh.command({ collMod: 'share_views', validator: {} });
    }
  });
});
