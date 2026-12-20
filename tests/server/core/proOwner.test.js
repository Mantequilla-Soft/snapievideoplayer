// proOwner.js: is a video's owner a 3Speak Pro member (no 3Speak logo on their videos)?
// A fake `embed-users` collection; each test loads the module fresh (empty cache).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requireFresh } from './_helpers/load.js';

let pro;
let rows;
let users;
let db;

beforeEach(() => {
  pro = requireFresh('proOwner.js');
  rows = {};
  users = {
    findOne: vi.fn(async (q) => rows[q.username] || null),
    find: vi.fn((q) => ({ toArray: async () => q.username.$in.map((n) => rows[n]).filter(Boolean) })),
  };
  db = { collection: vi.fn(() => users) };
});
afterEach(() => { vi.useRealTimers(); });

const row = (username, fields) => { rows[username] = { username, ...fields }; };
const HOUR = 3600e3;

describe('ownerIsPro: the embed-users row', () => {
  it('premium: true with no end date is Pro', async () => {
    row('badadib', { premium: true });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
    expect(db.collection).toHaveBeenCalledWith('embed-users');
    expect(users.findOne).toHaveBeenCalledWith(
      { username: 'badadib' },
      { projection: { _id: 0, username: 1, premium: 1, premium_expires_at: 1 } },
    );
  });

  it.each([
    ['no row', null],
    ['premium false', { premium: false }],
    ['premium not exactly true', { premium: 'true' }],
    ['an expired pass (Date)', { premium: true, premium_expires_at: new Date(Date.now() - 1000) }],
    ['an expired pass (ISO string)', { premium: true, premium_expires_at: new Date(Date.now() - 1000).toISOString() }],
    ['an unreadable end date', { premium: true, premium_expires_at: 'soon' }],
  ])('%s is not Pro', async (_label, fields) => {
    if (fields) row('badadib', fields);
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
  });

  it.each([
    ['Date', () => new Date(Date.now() + HOUR)],
    ['ISO string', () => new Date(Date.now() + HOUR).toISOString()],
    ['ms number', () => Date.now() + HOUR],
    ['null (no end)', () => null],
  ])('a pass that is still running (%s) is Pro', async (_label, at) => {
    row('badadib', { premium: true, premium_expires_at: at() });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
  });

  it('normalises the name, and never asks for one that is not a Hive account', async () => {
    row('badadib', { premium: true });
    expect(await pro.ownerIsPro(db, '  BadAdib ')).toBe(true);
    for (const bad of ['', null, undefined, 'ab', '1abc', 'x'.repeat(17), 'bad adib']) {
      expect(await pro.ownerIsPro(db, bad)).toBe(false);
    }
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });
});

describe('ownerIsPro: cache', () => {
  it('answers from memory for five minutes, then asks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    row('badadib', { premium: true });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
    delete rows.badadib;
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
    expect(users.findOne).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + pro.CACHE_MS + 1);
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(users.findOne).toHaveBeenCalledTimes(2);
  });

  it('a "no" is cached too', async () => {
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    row('badadib', { premium: true });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });

  it('a pass that runs out while cached stops counting on time, without asking again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    row('badadib', { premium: true, premium_expires_at: new Date(Date.now() + 60e3) });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
    vi.setSystemTime(Date.now() + 61e3);
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });

  it('clearProCache forgets every answer', async () => {
    row('badadib', { premium: true });
    await pro.ownerIsPro(db, 'badadib');
    pro.clearProCache();
    delete rows.badadib;
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(users.findOne).toHaveBeenCalledTimes(2);
  });
});

describe('ownerIsPro: failure keeps the logo', () => {
  it('a lookup error answers false, logs only the error name, and is not cached', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    users.findOne.mockRejectedValueOnce(Object.assign(new Error('mongodb://user:secret@host failed'), { name: 'MongoNetworkError' }));
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(log).toHaveBeenCalledWith('Pro owner lookup failed:', 'MongoNetworkError');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    row('badadib', { premium: true });
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
  });

  it('an error without a name, or a broken db handle, answers false', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    users.findOne.mockRejectedValueOnce(null);
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(false);
    expect(log).toHaveBeenCalledWith('Pro owner lookup failed:', 'error');
    expect(await pro.ownerIsPro(null, 'badadib')).toBe(false);
  });

  it('a slow lookup is not waited for past LOOKUP_WAIT_MS; its late answer is cached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer;
    users.findOne.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const pending = pro.ownerIsPro(db, 'badadib');
    await vi.advanceTimersByTimeAsync(pro.LOOKUP_WAIT_MS);
    expect(await pending).toBe(false);
    answer({ username: 'badadib', premium: true });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(await pro.ownerIsPro(db, 'badadib')).toBe(true);
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });
});

describe('proOwners (a playlist\'s audio owners)', () => {
  it('one $in query for the names not cached, a Set of the Pro ones', async () => {
    row('badadib', { premium: true });
    row('ashenadib', { premium: true, premium_expires_at: new Date(Date.now() - 1000) });
    row('cachedadib', { premium: true });
    await pro.ownerIsPro(db, 'cachedadib');
    const found = await pro.proOwners(db, ['badadib', 'BADADIB', 'ashenadib', 'nobodyadib', 'cachedadib', 'x', null]);
    expect([...found].sort()).toEqual(['badadib', 'cachedadib']);
    expect(users.find).toHaveBeenCalledTimes(1);
    expect(users.find.mock.calls[0][0]).toEqual({ username: { $in: ['badadib', 'ashenadib', 'nobodyadib'] } });
  });

  it('nothing to ask: no query', async () => {
    expect([...await pro.proOwners(db, [])]).toEqual([]);
    expect([...await pro.proOwners(db, ['x'])]).toEqual([]);
    expect([...await pro.proOwners(db, undefined)]).toEqual([]);
    expect(users.find).not.toHaveBeenCalled();
    expect(users.findOne).not.toHaveBeenCalled();
  });

  it('a failed query answers an empty Set', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    users.find.mockReturnValueOnce({ toArray: async () => { throw new Error('boom'); } });
    expect([...await pro.proOwners(db, ['badadib', 'ashenadib'])]).toEqual([]);
  });

  it('keeps at most 5000 owners in memory, dropping the oldest', async () => {
    const names = Array.from({ length: 5001 }, (_, i) => `user${String(i).padStart(4, '0')}`);
    await pro.proOwners(db, names);
    users.findOne.mockClear();
    await pro.ownerIsPro(db, names[5000]);
    expect(users.findOne).not.toHaveBeenCalled();
    await pro.ownerIsPro(db, names[0]);
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });
});
