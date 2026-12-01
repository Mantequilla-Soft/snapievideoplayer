// retention.js: what the data page promises (365 days) done in the database.
// Watch-statistics rows older than a year are deleted; view-count rows older than
// a year lose their IP hash but stay, so no view count moves.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { requireFresh } from './_helpers/load.js';
import { testDb, resetDb, closeTestDb } from '../../helpers/mongo.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * DAY);
const idAt = (date) => ObjectId.createFromTime(Math.floor(date.getTime() / 1000));

let db;
let retention;
const col = async (name) => (await testDb()).collection(name);

beforeAll(async () => {
  db = requireFresh('db.js');
  retention = requireFresh('retention.js', { RETENTION_PAUSE_MS: '0' });
  await db.connect();
});
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('RETENTION_PAUSE_MS', '0');
  await resetDb();
});
afterAll(async () => {
  retention.stop();
  await db.close();
  await closeTestDb();
});

async function seedView(age, extra = {}) {
  const when = daysAgo(age);
  const views = await col('views');
  await views.insertOne({ _id: idAt(when), timestamp: when, author: 'badadib', permlink: 'abc', ipHash: `h${age}`, ...extra });
}

describe('watch statistics', () => {
  it('deletes rows last updated more than 365 days ago and keeps the rest', async () => {
    const vd = await col('view-durations');
    await vd.insertMany([
      { sid: 'old', updatedAt: daysAgo(400) },
      { sid: 'edge', updatedAt: daysAgo(364) },
      { sid: 'new', updatedAt: daysAgo(1) },
    ]);
    const r = await retention.runOnce(NOW);
    expect(r.statsDeleted).toBe(1);
    expect((await vd.find().toArray()).map((x) => x.sid).sort()).toEqual(['edge', 'new']);
  });

  it('applies the same rule to the bot-purge copy', async () => {
    const pd = await col('purged_bot_view_durations');
    await pd.insertMany([{ sid: 'a', updatedAt: daysAgo(500) }, { sid: 'b', updatedAt: daysAgo(10) }]);
    await retention.runOnce(NOW);
    expect((await pd.find().toArray()).map((x) => x.sid)).toEqual(['b']);
  });

  it('honours RETENTION_DAYS', async () => {
    vi.stubEnv('RETENTION_DAYS', '90');
    const vd = await col('view-durations');
    await vd.insertMany([{ sid: 'a', updatedAt: daysAgo(100) }, { sid: 'b', updatedAt: daysAgo(80) }]);
    await retention.runOnce(NOW);
    expect((await vd.find().toArray()).map((x) => x.sid)).toEqual(['b']);
  });
});

describe('view-count IP hashes', () => {
  it('clears the hash on year-old rows, keeps the rows, keeps newer hashes', async () => {
    await seedView(2000);
    await seedView(400);
    await seedView(366);
    await seedView(300);
    await seedView(0);
    const r = await retention.runOnce(NOW);
    expect(r.hashesCleared).toBe(3);
    const rows = await (await col('views')).find().sort({ _id: 1 }).toArray();
    expect(rows).toHaveLength(5);
    expect(rows.map((x) => x.ipHash ?? null)).toEqual([null, null, null, 'h300', 'h0']);
    expect(rows.every((x) => x.author === 'badadib' && x.timestamp instanceof Date)).toBe(true);
  });

  it('saves its position and resumes from it on the next run', async () => {
    await seedView(800);
    await retention.runOnce(NOW);
    const state = await (await col('retention_state')).findOne({ _id: 'views-ip-hash' });
    expect(state.upTo.getTime()).toBe(Math.floor(daysAgo(365).getTime() / 1000) * 1000);

    // A row before the saved position is never visited again; a row that has just
    // turned a year old is.
    await seedView(900, { ipHash: 'behind' });
    await seedView(364.5, { ipHash: 'aged' });
    const r = await retention.runOnce(NOW + DAY);
    expect(r.hashesCleared).toBe(1);
    const left = await (await col('views')).find({ ipHash: { $exists: true } }).toArray();
    expect(left.map((x) => x.ipHash)).toEqual(['behind']);
  });

  it('clears year-old hashes in the bot-purge copy', async () => {
    const pv = await col('purged_bot_views');
    await pv.insertMany([
      { _id: idAt(daysAgo(400)), ipHash: 'x' },
      { _id: idAt(daysAgo(5)), ipHash: 'y' },
    ]);
    await retention.runOnce(NOW);
    expect((await pv.find().sort({ _id: 1 }).toArray()).map((x) => x.ipHash ?? null)).toEqual([null, 'y']);
  });

  it('does nothing on an empty database', async () => {
    const r = await retention.runOnce(NOW);
    expect(r).toMatchObject({ statsDeleted: 0, hashesCleared: 0 });
    expect(await (await col('retention_state')).countDocuments()).toBe(0);
  });
});

describe('scheduling', () => {
  it('a second pass while one is running returns null', async () => {
    await seedView(400);
    const [a, b] = await Promise.all([retention.runOnce(NOW), retention.runOnce(NOW)]);
    expect([a, b].filter((x) => x === null)).toHaveLength(1);
  });

  it('RETENTION_JOB=off never schedules a pass', () => {
    vi.stubEnv('RETENTION_JOB', 'off');
    const spy = vi.spyOn(global, 'setTimeout');
    retention.start();
    expect(spy).not.toHaveBeenCalled();
  });

  it('the scheduled pass runs two minutes after start, then again a day later', async () => {
    vi.stubEnv('RETENTION_JOB', '');
    const vd = await col('view-durations');
    await vd.insertOne({ sid: 'old', updatedAt: new Date(Date.now() - 400 * DAY) });
    // Each pass ends with a log line when it did something. Waiting for it (not just
    // the delete) means no pass is still running when the next step or test starts.
    const passes = () => console.log.mock.calls.filter((c) => /^\[retention\] .*deleted 1 watch-stat rows/.test(c[0])).length;
    // No setTimeout spy here: spying on the fake one leaves it behind after the test.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      retention.start();
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000 - 1);
      expect(passes()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(passes()).toBe(1));
      expect(await vd.countDocuments()).toBe(0);

      // The pass re-armed the timer: a day later the next one runs.
      await vd.insertOne({ sid: 'old2', updatedAt: new Date(Date.now() - 400 * DAY) });
      await vi.advanceTimersByTimeAsync(DAY);
      await vi.waitFor(() => expect(passes()).toBe(2));
      expect(await vd.countDocuments()).toBe(0);
    } finally {
      retention.stop();
      vi.useRealTimers();
    }
  });

  it('a failing scheduled pass is logged, not thrown', async () => {
    vi.stubEnv('RETENTION_JOB', '');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, 'getDb').mockImplementation(() => { throw new Error('not connected'); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      retention.start();
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    } finally {
      retention.stop();
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(err).toHaveBeenCalledWith('[retention] failed:', 'not connected'));
  });

  it('pauses between one-day steps when RETENTION_PAUSE_MS is set', async () => {
    vi.stubEnv('RETENTION_PAUSE_MS', '1');
    await seedView(368);
    await seedView(366);
    const r = await retention.runOnce(NOW);
    expect(r.hashesCleared).toBe(2);
  });

  it('start() schedules the first pass, once', () => {
    vi.stubEnv('RETENTION_JOB', '');
    const spy = vi.spyOn(global, 'setTimeout');
    retention.start();
    retention.start();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe(2 * 60 * 1000);
    retention.stop();
  });
});
