/**
 * Share bounty views: who brought a viewer to a video, counted from watching we
 * timed ourselves.
 *
 * A creator can fund a video so people who share it get paid for the viewers they
 * bring (the checker's share bounties). The link carries the sharer
 * (`/watch?v=author/permlink&s=alice`), the 3speak.tv frontend passes it into
 * POST /api/watch/start as `share`, and this file decides whether the session
 * counts as a view for that sharer. The checker reads `share_views` and does the
 * money: which bounty, caps, the split, the payout.
 *
 * 🚨 A VIEW IS ONLY EVER RECORDED FROM BEATS WE TIMED. A client claiming "I watched"
 * gets nothing: the row is written from watchBeat once the session's own measured
 * on-screen content time passes the bar, exactly like the viewer rewards above it.
 *
 * What a row holds, and what it does not:
 *   - the sharer (a Hive name they put in their own link), the video, the day;
 *   - `key`: a keyed hash that is the same for the same viewer on the same video on
 *     the same day, and nothing else. For a signed-in viewer it is made from their
 *     proven name, for anyone else from their connection's address. The day and the
 *     video are inside the hash, so two rows can never be linked across days or
 *     videos, and the address itself is never stored. It exists so the checker can
 *     count each viewer once per day.
 *   - `signed`: whether the viewer's login was proven by a token (then `key` is made
 *     from the login, so they count once a day on any device).
 *   - the user agent, so the checker can drop crawlers with its own filter.
 *   No viewer name is stored, signed in or not.
 *
 * 🚨 ONLY A WATCH ON 3SPEAK.TV COUNTS (owner, 2026-11-29), never this player embedded
 * on another site. The session must say it came from the site (`source: '3speak'`)
 * AND the browser's Origin header must be one of SHARE_ORIGINS. An embed elsewhere
 * runs from the player's own origin or the host page's, and a browser cannot fake
 * that header.
 *
 * Nothing counts when there is no hash secret: without one every anonymous viewer
 * would look new, and a reload loop would be a farm.
 *
 * Env:
 *   SHARE_VIEWS_COLLECTION   default share_views
 *   SHARE_MIN_SECONDS        default 30 (on-screen seconds of the video)
 *   SHARE_MIN_PCT            default 80: a video shorter than the bar counts once
 *                            this much of it was watched, so a 20 s Short can count
 *   SHARE_HASH_SECRET        falls back to IP_HASH_SECRET, then VIEW_IP_HASH_SECRET
 *   SHARE_ORIGINS            hosts a counted watch may come from,
 *                            default 3speak.tv,www.3speak.tv
 */
const crypto = require('crypto');

const COLLECTION = process.env.SHARE_VIEWS_COLLECTION || 'share_views';
const MIN_SECONDS = Math.max(1, parseInt(process.env.SHARE_MIN_SECONDS, 10) || 30);
const MIN_PCT = Math.min(100, Math.max(1, parseFloat(process.env.SHARE_MIN_PCT) || 80));
// Rows are read by the checker's settlement a week or so later; past this nobody
// needs them, so they expire on their own.
const ROW_TTL_DAYS = 120;
const NAME_RE = /^[a-z][a-z0-9.-]{2,15}$/;

// The view counter's secret is on every player box; the inputs here start with
// `share:`, so these hashes never equal one made for anything else.
const allowedHosts = () => new Set(String(process.env.SHARE_ORIGINS || '3speak.tv,www.3speak.tv')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));

/** Is this Origin header 3speak.tv (or another host in SHARE_ORIGINS)? */
function fromSite(origin) {
  try {
    const u = new URL(String(origin || ''));
    return u.protocol === 'https:' && allowedHosts().has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const secret = () => process.env.SHARE_HASH_SECRET || process.env.IP_HASH_SECRET || process.env.VIEW_IP_HASH_SECRET || '';
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const name = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '');

/**
 * At session start: does this session carry a share, and whose?
 *
 * @param {object} a
 * @param {string} a.share          the `share` field the client sent
 * @param {string|null} a.signedViewer  viewer proven by a token, if any
 * @param {string|null} a.claimedViewer viewer the client named without proof
 * @param {string} a.owner          the video's owner
 * @param {string} a.permlink       the video's key permlink
 * @param {string} a.ip             the viewer's address (used here, never stored)
 * @param {string} a.source         the session's source ('3speak' for the site)
 * @param {string} a.origin         the request's Origin header
 * @param {number} [a.now]
 * @returns {{share, shareKey, shareSigned, shareDay}|null}
 */
function resolveShare({ share, signedViewer, claimedViewer, owner, permlink, ip, source, origin, now = Date.now() }) {
  const sharer = name(share);
  if (!NAME_RE.test(sharer)) return null;
  if (source !== '3speak' || !fromSite(origin)) return null;
  const o = name(owner);
  // The creator sharing their own video would only be paid back their own money.
  if (sharer === o) return null;
  // Nobody brings themselves, and the creator watching is not a viewer brought.
  for (const v of [signedViewer, claimedViewer].map(name)) {
    if (v && (v === sharer || v === o)) return null;
  }
  const key = secret();
  if (!key) return null;
  const day = dayKey(now);
  const video = `${o}/${String(permlink || '').toLowerCase()}`;
  const signed = name(signedViewer);
  let input;
  if (signed) {
    input = `share:v:${day}:${video}:${signed}`;
  } else {
    if (!ip || ip === 'unknown') return null;
    input = `share:ip:${day}:${video}:${String(ip).replace(/^::ffff:/i, '').toLowerCase()}`;
  }
  return {
    share: sharer,
    shareKey: crypto.createHmac('sha256', key).update(input).digest('hex').slice(0, 32),
    shareSigned: !!signed,
    shareDay: day,
  };
}

/** The on-screen seconds a session needs before it counts. */
function threshold(durationSec) {
  const d = Number(durationSec) || 0;
  return d > 0 ? Math.min(MIN_SECONDS, (d * MIN_PCT) / 100) : MIN_SECONDS;
}

let indexesEnsured = false;
async function ensureIndexes(database) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    const col = database.collection(COLLECTION);
    await col.createIndex({ sid: 1 }, { unique: true });
    await col.createIndex({ owner: 1, permlink: 1, at: 1 });
    await col.createIndex({ sharer: 1, at: -1 });
    await col.createIndex({ at: 1 }, { expireAfterSeconds: ROW_TTL_DAYS * 86400 });
  } catch (err) {
    indexesEnsured = false;
    console.error('Failed to ensure share view indexes:', err.message);
  }
}

/**
 * On a beat: write the view once the session has been watched long enough.
 * Returns true when this beat wrote it. Never throws: a share must never break
 * the watch tracking it hangs off.
 */
async function recordShareView(database, s, { visibleContentSeconds, sessionCollection }) {
  try {
    if (!s.share || s.shareCounted) return false;
    // A length only the viewer's own client reported cannot lower the bar: such a
    // session needs the full SHARE_MIN_SECONDS.
    const durSec = s.durationTrusted === false ? 0 : (s.heatmapDuration || Math.round((s.durationMs || 0) / 1000));
    if (!(visibleContentSeconds >= threshold(durSec))) return false;
    await ensureIndexes(database);
    const res = await database.collection(COLLECTION).updateOne(
      { sid: s.sid },
      {
        $setOnInsert: {
          sid: s.sid,
          owner: s.owner,
          permlink: s.permlink,
          type: s.type,
          sharer: s.share,
          key: s.shareKey,
          signed: !!s.shareSigned,
          day: s.shareDay,
          userAgent: String(s.userAgent || '').slice(0, 400),
          startedAt: new Date(s.startedAt),
          at: new Date(),
        },
      },
      { upsert: true },
    );
    await database.collection(sessionCollection).updateOne({ sid: s.sid }, { $set: { shareCounted: true } });
    return !!res.upsertedCount;
  } catch (err) {
    console.error('Failed to record share view:', err.message);
    return false;
  }
}

module.exports = { resolveShare, recordShareView, threshold, fromSite, SHARE_VIEWS_COLLECTION: COLLECTION };
