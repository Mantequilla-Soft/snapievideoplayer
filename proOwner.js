/**
 * 3Speak Pro perk: a Pro creator's videos play without the 3Speak logo, so the
 * creator can embed them on their own site unbranded. The player API says so per
 * video as `ownerPro` (server.js); the page then hides the logo (src/main.js
 * applyOwnerBranding). Nothing to configure: the owner's Pro status decides.
 *
 * Pro is a row in `embed-users`: { username, premium: true }, and when
 * `premium_expires_at` is set (a day pass, a trial) it must still be ahead. The
 * checker writes those rows (services/premiumSubsSync.js, the points shop); this
 * file only reads them.
 *
 * One indexed lookup per owner (`username` is unique-indexed) with a projection,
 * kept in memory for five minutes. The end date is kept with it, so a pass that
 * runs out inside those five minutes stops counting on time. Anything that goes
 * wrong answers false, which only keeps the logo: a lookup error is logged by name
 * and not cached, and a slow one is not waited for past LOOKUP_WAIT_MS (its answer
 * still lands in the cache for the next request).
 */
const USERS_COLLECTION = process.env.PREMIUM_USERS_COLLECTION || 'embed-users';
const CACHE_MS = 5 * 60 * 1000;
const LOOKUP_WAIT_MS = 1000;
const MAX_CACHED = 5000;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PROJECTION = { _id: 0, username: 1, premium: 1, premium_expires_at: 1 };

const cache = new Map(); // username -> { until, premium, expiresAt }

const normalise = (username) => String(username || '').trim().toLowerCase();

/** premium_expires_at as ms: null when not set (no end), 0 when unreadable (ended). */
function expiryOf(value) {
  if (value === undefined || value === null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value));
  return Number.isFinite(t) ? t : 0;
}

function isPro(entry, now = Date.now()) {
  return !!entry && entry.premium && (entry.expiresAt === null || entry.expiresAt > now);
}

function remember(name, row) {
  const entry = {
    until: Date.now() + CACHE_MS,
    premium: !!row && row.premium === true,
    expiresAt: row ? expiryOf(row.premium_expires_at) : null,
  };
  cache.delete(name);
  cache.set(name, entry);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return entry;
}

/** Cache entries for these (valid, normalised) names, asking Mongo once for the misses. */
async function entriesFor(db, names) {
  const now = Date.now();
  const out = new Map();
  const misses = [];
  for (const name of names) {
    const hit = cache.get(name);
    if (hit && hit.until > now) out.set(name, hit);
    else misses.push(name);
  }
  if (misses.length) {
    const users = db.collection(USERS_COLLECTION);
    const rows = misses.length === 1
      ? [await users.findOne({ username: misses[0] }, { projection: PROJECTION })]
      : await users.find({ username: { $in: misses } }, { projection: PROJECTION }).toArray();
    const byName = new Map(rows.filter(Boolean).map((r) => [r.username, r]));
    for (const name of misses) out.set(name, remember(name, byName.get(name) || null));
  }
  return out;
}

/** `work`, or null after LOOKUP_WAIT_MS or on an error. Never rejects. */
function bounded(work) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, LOOKUP_WAIT_MS, null);
    if (timer.unref) timer.unref();
  });
  const safe = work.catch((error) => {
    console.error('Pro owner lookup failed:', (error && error.name) || 'error');
    return null;
  });
  return Promise.race([safe, late]).finally(() => clearTimeout(timer));
}

/** Whether `username` is a 3Speak Pro member right now. False on any doubt. */
async function ownerIsPro(db, username) {
  const name = normalise(username);
  if (!ACCOUNT_RE.test(name)) return false;
  const entries = await bounded(entriesFor(db, [name]));
  return isPro(entries && entries.get(name));
}

/** The Pro members among `usernames`, as a Set of normalised names. One query at most. */
async function proOwners(db, usernames) {
  const names = [...new Set((usernames || []).map(normalise))].filter((n) => ACCOUNT_RE.test(n));
  if (!names.length) return new Set();
  const entries = await bounded(entriesFor(db, names));
  return new Set(names.filter((n) => isPro(entries && entries.get(n))));
}

/** Forget every cached answer (tests). */
function clearProCache() {
  cache.clear();
}

module.exports = { ownerIsPro, proOwners, clearProCache, LOOKUP_WAIT_MS, CACHE_MS };
