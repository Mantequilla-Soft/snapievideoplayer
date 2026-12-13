// Share bounty views (shareViews.js): a session opened from a share link counts as
// one view for the sharer once its own measured on-screen time passes the bar, with
// a per-day viewer hash and no viewer name stored.
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { resetDb, closeTestDb } from '../../helpers/mongo.js';
import {
  loadTracking, driver, seedVideo, freezeClock, tick, one, rows, mintToken, HEADERS,
} from './_helpers/tracking.js';
import { fakeRes } from './_helpers/http.js';
import { require, rootPath } from './_helpers/load.js';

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
  // The per-day limits are counted in memory; every test starts from none.
  require(rootPath('shareViews.js'))._resetLimits();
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

// A watch on 3speak.tv: the site's fetch carries its Origin.
const SITE = { ...HEADERS, origin: 'https://3speak.tv' };
const views = () => rows('share_views');
const token = (v) => mintToken({ v, a: '3speak', p: 'badadib/abc123', secret: TOKEN_SECRET });

async function watch(to, body = {}, headers = SITE, beat = {}) {
  const s = (await d.start({ source: '3speak', share: 'alice', ...body }, headers)).body;
  await d.play(s, 0, to, { headers, ...beat });
  return s;
}

describe('a share view', () => {
  it('is written once 30 s were watched on screen, and only once', async () => {
    const s = (await d.start({ source: '3speak', share: '@Alice' }, SITE)).body;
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
    await watch(60, {}, SITE, { hidden: true });
    expect(await views()).toEqual([]);
  });

  it('a video shorter than the bar counts at 80% of it', async () => {
    await resetDb();
    await seedVideo({ duration: 20 });
    const s = (await d.start({ source: '3speak', share: 'alice' }, SITE)).body;
    await d.play(s, 0, 15, { step: 5 });
    expect(await views()).toEqual([]);
    await d.play(s, 15, 20, { step: 5 });
    expect(await views()).toHaveLength(1);
  });

  it('a length reported only by the client does not lower the bar', async () => {
    await resetDb();
    await seedVideo({ duration: undefined });
    const s = (await d.start({ source: '3speak', share: 'alice', duration: 20 }, SITE)).body;
    await d.play(s, 0, 20, { step: 5 });
    expect(await views()).toEqual([]);
  });

  it('the same connection on the same video and day has the same key; another day or video does not', async () => {
    await watch(30);
    await watch(30);
    const [a, b] = await views();
    expect(a.key).toBe(b.key);
    await watch(30, {}, { ...SITE, 'x-real-ip': '198.51.100.9' });
    expect((await views())[2].key).not.toBe(a.key);
    tick(24 * 3600 * 1000);
    await watch(30);
    expect((await views())[3].key).not.toBe(a.key);
  });

  it('a proven signed-in viewer is marked signed and keyed by login, whatever the connection', async () => {
    await watch(30, { shareViewerToken: token('bob') });
    await watch(30, { shareViewerToken: token('bob') }, { ...SITE, 'x-real-ip': '198.51.100.9' });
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
  it('unless it was watched on 3speak.tv: not an embed, not another site, not without an Origin', async () => {
    await watch(40, { source: 'player' });                                   // the embed iframe
    await watch(40, {}, { ...HEADERS, origin: 'https://othersite.example' });
    await watch(40, {}, { ...HEADERS, origin: 'http://3speak.tv' });
    await watch(40, {}, { ...HEADERS, origin: 'not a url' });
    await watch(40, {}, HEADERS);                                            // curl, no Origin
    expect(await views()).toEqual([]);
  });

  it('SHARE_ORIGINS adds a host (a preview site)', async () => {
    process.env.SHARE_ORIGINS = '3speak.tv, preview.3speak.tv';
    try {
      await watch(40, {}, { ...HEADERS, origin: 'https://preview.3speak.tv' });
      expect(await views()).toHaveLength(1);
    } finally {
      delete process.env.SHARE_ORIGINS;
    }
  });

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
    const s = (await d.start({ source: '3speak', share: 'alice' }, SITE)).body;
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

describe('share tickets (GET /api/share/ticket)', () => {
  const sv = require(rootPath('shareViews.js'));
  const LOOPBACK = { remoteAddress: '127.0.0.1' };
  async function askTicket(query, headers = SITE) {
    const res = fakeRes();
    await sv.shareTicket({ query, headers, socket: LOOPBACK }, res);
    return res;
  }
  const ticketFor = async (s = 'alice', v = 'badadib/abc123', headers = SITE) => (await askTicket({ v, s }, headers)).body.ticket;
  let log;
  beforeEach(() => {
    sv._resetLimits();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  const logged = () => log.mock.calls.map((c) => c[0]).filter((l) => /^\[share-/.test(l));

  it('issues a ticket for a video, never cached', async () => {
    const res = await askTicket({ v: 'badadib/my-hive-post', s: '@Alice' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body.ticket).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(res.body.expiresIn).toBe(3600);
  });

  it.each([
    [{ v: 'badadib', s: 'alice' }],
    [{ v: 'badadib/abc123', s: 'no spaces!' }],
    [{ v: 'badadib/abc123' }],
    [{ v: ['badadib/abc123'], s: 'alice' }],
  ])('400 for %j', async (query) => {
    expect((await askTicket(query)).statusCode).toBe(400);
  });

  it('404 for a video that does not exist', async () => {
    expect((await askTicket({ v: 'badadib/nothing', s: 'alice' })).statusCode).toBe(404);
  });

  it('answers 429 past SHARE_TICKETS_PER_IP_HOUR for one address', async () => {
    vi.stubEnv('SHARE_TICKETS_PER_IP_HOUR', '2');
    expect((await askTicket({ v: 'badadib/abc123', s: 'alice' })).statusCode).toBe(200);
    expect((await askTicket({ v: 'badadib/abc123', s: 'alice' })).statusCode).toBe(200);
    expect((await askTicket({ v: 'badadib/abc123', s: 'alice' })).statusCode).toBe(429);
    expect((await askTicket({ v: 'badadib/abc123', s: 'alice' }, { ...SITE, 'x-real-ip': '198.51.100.9' })).statusCode).toBe(200);
  });

  it('answers 500 when the lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(require(rootPath('db.js')), 'findEmbedVideo').mockRejectedValue(new Error('down'));
    const res = await askTicket({ v: 'badadib/abc123', s: 'alice' });
    expect([res.statusCode, res.body]).toEqual([500, { error: 'Internal server error' }]);
  });

  it('gives no ticket without a secret', async () => {
    vi.stubEnv('SHARE_HASH_SECRET', '');
    const res = await askTicket({ v: 'badadib/abc123', s: 'alice' });
    expect(res.body).toEqual({ ticket: null, expiresIn: 0 });
  });

  it('a session with a good ticket is ticketed, and so is its view', async () => {
    const s = await watch(30, { shareTicket: await ticketFor() });
    expect(await one('view-sessions', { sid: s.sid })).toMatchObject({ shareTicketed: true, shareTicket: expect.stringMatching(/^[0-9a-f]{24}$/) });
    const [row] = await views();
    expect(row.ticketed).toBe(true);
    expect(logged()).toEqual([]);
  });

  describe('in log mode (the default)', () => {
    it('a session without a ticket still counts, with one line logged', async () => {
      await watch(30);
      expect((await views()).map((v) => v.ticketed)).toEqual([false]);
      expect(logged()).toEqual(['[share-ticket] missing for badadib/abc123 share=alice (logged)']);
    });

    it('a reused ticket still counts, with one line logged', async () => {
      const t = await ticketFor();
      await watch(30, { shareTicket: t });
      await watch(30, { shareTicket: t }, { ...SITE, 'user-agent': 'other' });
      expect(await views()).toHaveLength(2);
      expect(logged()).toEqual(['[share-ticket] reused for badadib/abc123 share=alice (logged)']);
    });
  });

  describe('in enforce mode', () => {
    beforeEach(() => { vi.stubEnv('SHARE_TICKET_MODE', 'enforce'); });

    it('counts a session with a good ticket', async () => {
      await watch(30, { shareTicket: await ticketFor() });
      expect(await views()).toHaveLength(1);
    });

    it('counts nothing without a ticket, or with one that is tampered with or for something else', async () => {
      await seedVideo({ permlink: 'other', hive_permlink: 'other-post' });
      const good = await ticketFor();
      const [payload, sig] = good.split('.');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const tampered = `${Buffer.from(JSON.stringify({ ...claims, s: 'carol' })).toString('base64url')}.${sig}`;
      await watch(40);
      await watch(40, { shareTicket: 'junk' });
      await watch(40, { shareTicket: tampered });
      await watch(40, { shareTicket: await ticketFor('alice', 'badadib/other') });
      await watch(40, { shareTicket: await ticketFor('carol') });
      await watch(40, { shareTicket: good }, { ...SITE, 'x-real-ip': '198.51.100.9' });
      expect(await views()).toEqual([]);
      expect(logged()).toEqual([
        '[share-ticket] missing for badadib/abc123 share=alice (refused)',
        '[share-ticket] malformed for badadib/abc123 share=alice (refused)',
        '[share-ticket] signature for badadib/abc123 share=alice (refused)',
        '[share-ticket] video for badadib/abc123 share=alice (refused)',
        '[share-ticket] sharer for badadib/abc123 share=alice (refused)',
        '[share-ticket] address for badadib/abc123 share=alice (refused)',
      ]);
      // The session itself is tracked all the same, only without the share.
      expect((await rows('view-sessions')).every((s) => !s.share)).toBe(true);
    });

    it('counts nothing for an expired ticket', async () => {
      const t = await ticketFor();
      tick(3601 * 1000);
      await watch(40, { shareTicket: t });
      expect(await views()).toEqual([]);
    });

    it('one ticket writes one view: a second session with it is refused', async () => {
      const t = await ticketFor();
      const a = (await d.start({ source: '3speak', share: 'alice', shareTicket: t }, SITE)).body;
      const b = (await d.start({ source: '3speak', share: 'alice', shareTicket: t }, SITE)).body;
      await d.play(a, 0, 30, { headers: SITE });
      await d.play(b, 0, 40, { headers: SITE });
      const all = await views();
      expect(all.map((v) => v.sid)).toEqual([a.sid]);
      expect((await one('view-sessions', { sid: b.sid })).shareRefused).toBe('ticket_used');
      expect(logged()).toEqual(['[share-ticket] reused for badadib/abc123 share=alice (refused)']);
    });
  });
});

describe('share views: real time and limits', () => {
  const sv = require(rootPath('shareViews.js'));
  let log;
  beforeEach(() => {
    sv._resetLimits();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('needs half the bar in real time: content played fast does not get there sooner', async () => {
    const s = (await d.start({ source: '3speak', share: 'alice' }, SITE)).body;
    // 5 s of content every 2 s of real time: 30 s of content after 12 s.
    for (let p = 5; p <= 30; p += 5) await d.beat(s, { after: 2000, position: p });
    expect(await views()).toEqual([]);
    await d.beat(s, { after: 2000, position: 35 });
    expect(await views()).toEqual([]);           // 14 s
    await d.beat(s, { after: 2000, position: 40 });
    expect(await views()).toHaveLength(1);       // 16 s
  });

  it('SHARE_MIN_WALL_RATIO sets that share', async () => {
    vi.stubEnv('SHARE_MIN_WALL_RATIO', '1');
    const s = (await d.start({ source: '3speak', share: 'alice' }, SITE)).body;
    for (let p = 5; p <= 50; p += 5) await d.beat(s, { after: 2500, position: p });
    expect(await views()).toEqual([]);           // 25 s
    await d.beat(s, { after: 5000, position: 55 });
    expect(await views()).toHaveLength(1);       // 30 s
  });

  it('counts at most SHARE_VIEWS_PER_IP_DAY views a day from one address', async () => {
    vi.stubEnv('SHARE_VIEWS_PER_IP_DAY', '2');
    vi.stubEnv('SHARE_VIEWS_PER_SHARER_NET_DAY', '0');
    await watch(30, { share: 'alice' });
    await watch(30, { share: 'bobby' });
    const third = await watch(30, { share: 'carol' });
    expect((await views()).map((v) => v.sharer)).toEqual(['alice', 'bobby']);
    expect((await one('view-sessions', { sid: third.sid })).shareRefused).toBe('limit_address');
    expect(log.mock.calls.map((c) => c[0])).toContain('[share-limit] address limit reached for badadib/abc123 share=carol');
    await watch(30, { share: 'carol' }, { ...SITE, 'x-real-ip': '198.51.100.9' });
    tick(24 * 3600 * 1000);
    await watch(30, { share: 'dave1' });
    expect((await views()).map((v) => v.sharer)).toEqual(['alice', 'bobby', 'carol', 'dave1']);
  });

  it('counts at most SHARE_VIEWS_PER_SHARER_NET_DAY views for one sharer from one network', async () => {
    vi.stubEnv('SHARE_VIEWS_PER_SHARER_NET_DAY', '1');
    await watch(30);
    await watch(30, {}, { ...SITE, 'x-real-ip': '203.0.113.8' });            // same /24
    await watch(30, { share: 'bobby' }, { ...SITE, 'x-real-ip': '203.0.113.8' }); // another sharer
    await watch(30, {}, { ...SITE, 'x-real-ip': '198.51.100.9' });           // another network
    expect((await views()).map((v) => v.sharer)).toEqual(['alice', 'bobby', 'alice']);
  });

  it('0 turns a limit off', async () => {
    vi.stubEnv('SHARE_VIEWS_PER_IP_DAY', '0');
    vi.stubEnv('SHARE_VIEWS_PER_SHARER_NET_DAY', '0');
    for (let i = 0; i < 6; i++) await watch(30);
    expect(await views()).toHaveLength(6);
  });
});
