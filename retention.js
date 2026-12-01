/**
 * Data retention: what the 3speak.tv data page promises about watch data, done here.
 *
 * The page ("How 3Speak handles your data", section 6) says:
 *   - watch-statistics rows are deleted after 365 days;
 *   - the keyed IP hash on a view-count row is removed after 365 days.
 * Nothing did either until this job (owner, 2026-12-01: keep the promise, make the
 * code match it). Change one, change the other.
 *
 * Once a day:
 *   1. `view-durations` (and the bot-purge copy `purged_bot_view_durations`): rows
 *      last updated more than RETENTION_DAYS ago are DELETED. The per-video
 *      heatmaps are counts per second of the video with nothing about a viewer,
 *      so they stay.
 *   2. `views` (and `purged_bot_views`): `ipHash` is UNSET on rows older than
 *      RETENTION_DAYS. The row stays. The view count a video shows lives on the
 *      video document (incrementEmbedViews), not in these rows, so no count moves.
 *
 * `views` holds millions of rows and has no index on `timestamp`, so the age test
 * uses `_id`: its embedded time matches `timestamp` to the second on this
 * collection (checked 2026-12-01). The clear walks `_id` ranges of one day each,
 * oldest first, and saves how far it got in `retention_state`, so a run only ever
 * touches days it hasn't finished and a restart picks up where it stopped. The first
 * run works through every year since 2019, with a short pause between days so the
 * shared database never sees one huge write.
 *
 * Every step is idempotent, so several player instances on one database are safe.
 *
 * Env:
 *   RETENTION_DAYS        default 365 (the page's number; 30 is the floor)
 *   RETENTION_JOB         'off' disables the job on this instance
 *   RETENTION_PAUSE_MS    pause between one-day steps, default 150
 */
const { ObjectId } = require('mongodb');
const db = require('./db');

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_COLLECTION = 'retention_state';
const VIEWS_STATE_ID = 'views-ip-hash';
const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;

const keepDays = () => Math.max(30, parseInt(process.env.RETENTION_DAYS, 10) || 365);
const pauseMs = () => {
  const n = parseInt(process.env.RETENTION_PAUSE_MS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 150;
};
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
const idAt = (ms) => ObjectId.createFromTime(Math.floor(ms / 1000));
const viewsCollection = () => process.env.MONGODB_COLLECTION_VIEWS || 'views';

/** Delete watch-statistics rows last updated before the cutoff. */
async function expireWatchStats(database, cutoff) {
  let deleted = 0;
  for (const name of ['view-durations', 'purged_bot_view_durations']) {
    const r = await database.collection(name).deleteMany({ updatedAt: { $lt: cutoff } });
    deleted += r.deletedCount || 0;
  }
  return deleted;
}

/**
 * Unset `ipHash` on `views` rows older than the cutoff, one day of `_id` at a time,
 * resuming from the saved position.
 */
async function clearViewHashes(database, cutoff) {
  const views = database.collection(viewsCollection());
  const state = database.collection(STATE_COLLECTION);
  const saved = await state.findOne({ _id: VIEWS_STATE_ID });
  const end = cutoff.getTime();
  let from = saved && saved.upTo instanceof Date ? saved.upTo.getTime() : null;

  if (from === null) {
    // First run: start at the oldest row. `_id` order is indexed, so this is one
    // index read, not a scan. No rows at all: nothing to walk.
    const first = await views.find({}, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(1).next();
    from = first ? first._id.getTimestamp().getTime() : end;
  }

  let cleared = 0;
  const pause = pauseMs();
  while (from < end) {
    const to = Math.min(from + DAY_MS, end);
    const r = await views.updateMany(
      { _id: { $gte: idAt(from), $lt: idAt(to) }, ipHash: { $type: 'string' } },
      { $unset: { ipHash: '' } },
    );
    cleared += r.modifiedCount || 0;
    from = to;
    await state.updateOne({ _id: VIEWS_STATE_ID }, { $set: { upTo: new Date(from) } }, { upsert: true });
    if (from < end) await sleep(pause);
  }

  // The bot-purge copy is a few thousand rows: one pass is enough.
  const purged = await database.collection('purged_bot_views').updateMany(
    { _id: { $lt: idAt(end) }, ipHash: { $type: 'string' } },
    { $unset: { ipHash: '' } },
  );
  return cleared + (purged.modifiedCount || 0);
}

let running = false;

/** One full pass. Returns what it did, or null when a pass is already running. */
async function runOnce(now = Date.now()) {
  if (running) return null;
  running = true;
  try {
    const database = db.getDb();
    const cutoff = new Date(now - keepDays() * DAY_MS);
    const statsDeleted = await expireWatchStats(database, cutoff);
    const hashesCleared = await clearViewHashes(database, cutoff);
    if (statsDeleted || hashesCleared) {
      console.log(`[retention] older than ${cutoff.toISOString()}: deleted ${statsDeleted} watch-stat rows, cleared ${hashesCleared} view IP hashes`);
    }
    return { cutoff, statsDeleted, hashesCleared };
  } finally {
    running = false;
  }
}

let timer = null;

/** Start the daily job (first pass two minutes after start-up). */
function start() {
  if (String(process.env.RETENTION_JOB || '').toLowerCase() === 'off' || timer) return;
  const tickOnce = () => runOnce().catch((err) => console.error('[retention] failed:', err && err.message));
  timer = setTimeout(function loop() {
    tickOnce();
    timer = setTimeout(loop, DAY_MS);
    if (timer.unref) timer.unref();
  }, FIRST_RUN_DELAY_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = { runOnce, start, stop, expireWatchStats, clearViewHashes };
