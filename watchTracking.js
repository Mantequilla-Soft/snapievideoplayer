/**
 * Server-measured watch-duration + timeline-coverage tracking — ported from the
 * snapieaudio pay-per-listen heartbeat (server/controllers/listenController.js)
 * and extended with per-position coverage for a YouTube-style "most replayed"
 * heatmap.
 *
 * Watch time can NEVER be trusted from a single client-reported number (trivially
 * forged with curl). Instead:
 *   1. POST /api/watch/start → opens a server-side session bound to
 *      (sid, owner, permlink) via an HMAC token, returns a heartbeat interval.
 *   2. POST /api/watch/beat  → sent every ~BEAT_SECONDS while the video is really
 *      playing (plus a final beat on pause/end/tab-hide). Each beat reports the
 *      current playback `position`. The server credits only the wall-clock gap it
 *      measures between beats (clamped) for the watched-seconds total, AND fills
 *      the timeline buckets the playhead actually traversed since the last beat.
 *
 * PRIVACY: no viewer IP is stored, anywhere. The ONE exception is not an IP either:
 * a viewer who opted into ad rewards gets a KEYED HASH of their address (and of its
 * /24) on their `ad_viewer_watch` reward row, so several reward accounts watching
 * from one connection can be seen (see viewerIpHashes). Anonymous sessions never
 * get one. The IP is resolved to an ISO country
 * code on ingest (local GeoLite2 DB, no network call) and then discarded within
 * the request. A session is identified only by `sid` — 16 random server-issued
 * bytes that live in a client-side JS variable for the length of one watch and are
 * never written to the viewer's device. Nothing survives a reload, so no
 * cross-visit viewing profile can form. (Rows written before 2026-07-14 may still
 * carry `ip`/`viewerId`; scripts/migrate-drop-ips.cjs backfills and removes them.)
 *
 * Two durable stores:
 *   • `view-durations` — one upserted row per session: video, country, watched
 *     seconds, % of duration, plus WHERE the session started (startPosition) and
 *     the last position seen (lastPosition).
 *   • `view-heatmaps`  — one aggregate doc per video: a fixed-size `buckets`
 *     array counting how often each slice of the timeline was watched across all
 *     sessions. Replaying/scrubbing back over a moment increments its bucket
 *     again, so hot spots emerge — exactly what the player renders above the
 *     scrubber. A contiguous playhead advance fills the buckets it crossed; a
 *     seek (jump/rewind) is NOT filled (only real watching counts).
 *
 * Ephemeral sessions live in `view-sessions` (TTL-expired), used only for the
 * anti-forge measurement + per-session position/accumulation state.
 *
 * NOTE: tracks watch behaviour only — it does NOT touch the `views` counter.
 */

const crypto = require('crypto');
const geoip = require('geoip-lite');
const db = require('./db');
const { isPlaceholderStatus } = require('./videoStatus');
const { resolveShare, recordShareView } = require('./shareViews');
const { clientIp } = require('./clientIp');
const { verifySessionVouch } = require('./sessionVouch');

const LOG_COLLECTION = process.env.WATCH_LOG_COLLECTION || 'view-durations';
const SESSION_COLLECTION = process.env.WATCH_SESSION_COLLECTION || 'view-sessions';

/* ─── viewer ad rewards ───────────────────────────────────────────────────
 * Recorded HERE, in the server-measured tracker, and nowhere else. The whole
 * point of this file is that watch time is computed from heartbeats we time
 * ourselves rather than from a number a client claims — and a metric that pays
 * real money must not be the one exception to that.
 *
 * Everything below is a guard against being farmed. See the checker's
 * ad_viewer_rewards notes for the measurements behind each threshold.
 */
const VIEWER_PREFS_COLLECTION = process.env.AD_VIEWER_PREFS_COLLECTION || 'ad_viewer_prefs';
const VIEWER_WATCH_COLLECTION = process.env.AD_VIEWER_WATCH_COLLECTION || 'ad_viewer_watch';
// A video only counts once the viewer has actually seen most of it.
const VIEWER_MIN_PCT = parseFloat(process.env.AD_VIEWER_MIN_PCT) || 75;
// 🚨 Seconds countable from ONE video, whatever its length. There are 34-hour
// uploads on the platform: without this, looping one of them at 75% is worth more
// than every genuine viewer combined. 20 minutes keeps ~90% of real watching
// (67% of the qualifying pool is 5-15min videos) and makes the farm worthless.
const VIEWER_MAX_SECONDS = parseInt(process.env.AD_VIEWER_MAX_SECONDS, 10) || 1200;

/* Which surfaces may bank a reward at all.
 *
 * '3speak' is the native site. A partner running the player SDK inside their own
 * app is added here BY NAME: unlike an embed it has a logged-in user, so it can
 * pass a viewer worth recording. An embed ('player') can never qualify however it
 * is configured, because it has no session of its own to know who is watching.
 *
 * 🚨 EVERY NAME IN THIS LIST IS TRUSTED TO NAME ITS VIEWER. The name arrives from
 * the client and is only ever re-checked against the opt-in below, never proved, so
 * adding an entry extends that trust to whoever ships that string — and the string
 * is in their frontend, so in practice to anyone who reads it. Owner's call
 * 2026-09-17: the signed ad-prefs opt-in is the bar, and it is the same bar
 * 3speak.tv itself meets. Worth revisiting when the pool is large enough to be
 * worth farming; at present a qualifying watch-hour is worth well under a cent.
 */
const VIEWER_REWARD_SOURCES = new Set(
  String(process.env.AD_VIEWER_REWARD_SOURCES || '3speak')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean),
);

const viewerName = (v) => String(v || '').trim().toLowerCase().slice(0, 16);

/* ─── who may NAME a viewer ───────────────────────────────────────────────────
 *
 * A viewer name is the one field here that is worth forging: it decides whose
 * reward ledger a watch lands in, and the ledger pays real money. The name arrives
 * from the client, so the question is who is allowed to assert one.
 *
 * A browser cannot hold a signing key, so 3speak.tv's own frontend asks its server for
 * a token instead, and that server signs only for a login it can independently verify.
 * AD_VIEWER_TOKEN_REQUIRED governs whether a caller may be identified any other way;
 * with it set, a token is the only route and every path is signed.
 *
 * 🚨 AN EMBED IS DIFFERENT IN KIND FROM AN APP. An iframe URL is copy-pasteable and
 * ends up in referrers, histories and shoulder-surfing range, so the embed never takes
 * a viewer name in the clear. It presents a token its partner's backend signed, which
 * means the partner holds a secret we issued and can revoke, and every row is
 * attributable to exactly one app.
 *
 * AD_PARTNER_KEYS = "appid:secret,otherapp:othersecret"
 */
const PARTNER_KEYS = (() => {
  const out = new Map();
  for (const pair of String(process.env.AD_PARTNER_KEYS || '').split(',')) {
    const i = pair.indexOf(':');
    if (i <= 0) continue;
    const app = pair.slice(0, i).trim().toLowerCase();
    const secret = pair.slice(i + 1).trim();
    // A short secret is worse than none, because it reads as protection.
    if (app && secret.length >= 24) out.set(app, secret);
  }
  return out;
})();
const TOKEN_REQUIRED = String(process.env.AD_VIEWER_TOKEN_REQUIRED || '') === 'true';
/* How far in the future a token may claim to be valid. A partner mints one per page
 * view, so minutes is generous; the ceiling is what stops a leaked token being useful
 * for a farm rather than for the watch it was issued for. */
const TOKEN_MAX_TTL_S = Math.max(60, parseInt(process.env.AD_VIEWER_TOKEN_MAX_TTL_S, 10) || 900);

const b64urlToBuf = (v) => Buffer.from(String(v).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/**
 * Verify a partner-signed viewer token.
 *
 * `<payload>.<sig>`, payload = base64url JSON { v, a, p, e }:
 *   v  viewer's Hive account
 *   a  app id, which must match a key we issued
 *   p  "owner/permlink" this token is good for
 *   e  expiry, unix seconds
 *
 * 🚨 BOUND TO ONE VIDEO AND SHORT-LIVED on purpose. The token travels in an iframe
 * URL, so it is visible to the page embedding it and to anyone looking over a
 * shoulder. Bound this way, a leaked one buys the watch it was already for.
 *
 * Returns { viewer, app } or null. Never throws: a bad token must cost the viewer
 * their credit, never the video.
 */
function verifyViewerToken(token, { owner, permlinks }) {
  try {
    if (typeof token !== 'string' || token.length > 1024) return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const rawPayload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const claims = JSON.parse(b64urlToBuf(rawPayload).toString('utf8'));

    const app = String(claims.a || '').trim().toLowerCase();
    const secret = PARTNER_KEYS.get(app);
    if (!secret) return null;                       // unknown or revoked partner

    const expected = crypto.createHmac('sha256', secret).update(rawPayload).digest();
    const given = b64urlToBuf(sig);
    if (given.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(given, expected)) return null;

    const now = Math.floor(Date.now() / 1000);
    const exp = parseInt(claims.e, 10);
    if (!Number.isFinite(exp) || exp <= now) return null;          // expired
    if (exp - now > TOKEN_MAX_TTL_S) return null;                  // absurd lifetime

    /* Bound to the video actually being opened, so one token is not a farm licence.
     *
     * ⚠️ EITHER permlink form is accepted. A partner mints with whatever their URL
     * carries, which for a 3Speak link is usually the HIVE post's permlink, while the
     * session is keyed by the ASSET's. Demanding the canonical one would mean every
     * partner silently minting unusable tokens. */
    const bound = String(claims.p || '').toLowerCase();
    const o = String(owner || '').toLowerCase();
    const ok = (permlinks || []).some((pl) => pl && `${o}/${String(pl).toLowerCase()}` === bound);
    if (!ok) return null;

    const viewer = viewerName(claims.v);
    if (!/^[a-z][a-z0-9.-]{2,15}$/.test(viewer)) return null;
    return { viewer, app };
  } catch {
    return null;                                    // malformed is simply unsigned
  }
}

/* ─── incubating viewers ──────────────────────────────────────────────────
 * Watch time for a user with no Hive account, who is working towards one.
 *
 * Tracked WITHOUT the ad-rewards opt-in above, deliberately: this is not a
 * payout, it is one of the goals on their own onboarding checklist, and it is
 * shown back to them on their profile as a progress bar. Asking a brand new
 * user to opt into tracking before their progress will move is a worse deal
 * than simply telling them the goal exists, which the bar does.
 *
 * A SEPARATE collection from ad_viewer_watch, and this matters: that ledger is
 * read by the payout job, which pays the `viewer` name on Hive. An incubation
 * handle is not a Hive account. Writing these rows there would mean paying an
 * account that does not exist -- or worse, paying whoever registers that name
 * on Hive later.
 */
const INCUBATION_WATCH_COLLECTION = process.env.INCUBATION_WATCH_COLLECTION || 'incubation_watch';
// Same ceiling as the reward ledger, for the same reason: without it, looping
// one long upload is worth more than watching the platform. It also means the
// hour cannot come from a single video, which is the point of the goal.
const INCUBATION_MAX_SECONDS = parseInt(process.env.INCUBATION_MAX_SECONDS, 10) || VIEWER_MAX_SECONDS;
// A handle is claimed against the same charset as a Hive account name, because
// it has to be free to BECOME one at graduation.
const HANDLE_RE = /^[a-z0-9.-]{3,16}$/;
const incubationName = (v) => {
  const h = String(v || '').trim().toLowerCase();
  return HANDLE_RE.test(h) ? h : null;
};

/* 🚨 A HANDLE IS ONLY CREDITED WITH PROOF. The handle arrives from the client, so
 * on its own anyone could build anyone's onboarding hour. The proof is the session
 * vouch 3speak.tv's API already hands a signed-in warm-up user (sessionVouch.js):
 * `3speak-podcasts|progress-vouch|~<handle>|session|<ms>`, signed by @threespeak,
 * the same day-long vouch that moves their listening progress on the checker. The
 * site sends it as `incubationVouch: { signature, timestamp }`.
 *
 * INCUBATION_VOUCH_MODE: 'log' (default) credits a handle without a good vouch as
 * before and logs one `[incubation-vouch] ... (logged)` line; 'enforce' credits
 * only a proven handle. Read per request. */
const incubationVouchMode = () => (String(process.env.INCUBATION_VOUCH_MODE || '').trim().toLowerCase() === 'enforce' ? 'enforce' : 'log');

/** The incubation handle of this request, when it is proven (or the mode is 'log'). */
async function provenIncubationViewer(body, where) {
  const handle = incubationName(body?.incubationViewer);
  if (!handle) return null;
  const v = body?.incubationVouch;
  const sent = !!v && typeof v === 'object';
  if (sent && await verifySessionVouch({ user: `~${handle}`, kind: 'progress', signature: v.signature, timestamp: v.timestamp })) {
    return handle;
  }
  // The handle itself is not logged: the video is enough to follow a rollout.
  const reason = sent ? 'invalid' : 'missing';
  if (incubationVouchMode() === 'enforce') {
    console.log(`[incubation-vouch] ${reason} for ${where} (refused)`);
    return null;
  }
  console.log(`[incubation-vouch] ${reason} for ${where} (logged)`);
  return handle;
}
const HEATMAP_COLLECTION = process.env.WATCH_HEATMAP_COLLECTION || 'view-heatmaps';
const BEAT_SECONDS = Math.max(1, parseInt(process.env.WATCH_BEAT_SECONDS, 10) || 5);
// Number of timeline slices in the heatmap (YouTube uses 100). Fixed per video
// so the buckets array stays a stable length the player can render directly.
const BUCKET_COUNT = Math.max(10, parseInt(process.env.WATCH_BUCKET_COUNT, 10) || 100);
// A single beat can credit at most this much real time (covers a slightly late
// beat / tab throttling). A long gap from a paused/backgrounded tab is clamped,
// so idle time is never counted as watched.
const MAX_BEAT_CREDIT_MS = Math.max(BEAT_SECONDS * 1000 * 1.6, 8000);
// Per-process secret. Sessions live only minutes (< a few video-lengths), so
// losing them on restart is fine and we don't need a configured secret.
const SESSION_SECRET = crypto.randomBytes(32);

const ID_RE = /^[a-z0-9._-]+$/i;

/* ─── live streams (owner, 2026-11-09) ────────────────────────────────────
 * Watching a live stream on 3speak.tv earns from the same viewer pool as videos,
 * paid as 'stream-viewer'. A stream has no length, so the video rule (75% of the
 * timeline) cannot apply. Instead:
 *
 *   counted       only seconds the SERVER times between beats, only while the tab
 *                 is on screen, and only while the stream is really live.
 *   qualifies     at AD_STREAM_VIEWER_MIN_SECONDS on screen (5 min).
 *   capped        at AD_STREAM_VIEWER_MAX_SECONDS per stream (20 min, as a video).
 *   one row       per (viewer, host, room, go-live time), upserted with $max, so
 *                 two tabs do not stack and a reused room name is a new stream.
 *
 * 🚨 The room is checked against the streaming server (GET /rooms/:name): it must
 * exist, be a stream (not a conference room), be hosted by the account named, and
 * be broadcasting. Without that check anyone could invent room names and bank 20
 * minutes against each. Fails CLOSED: a lookup that errors credits nothing.
 */
const LIVE_ROOM_APIS = String(process.env.LIVE_ROOM_API_URLS || 'https://live.3speak.tv')
  .split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
const LIVE_MIN_SECONDS = parseInt(process.env.AD_STREAM_VIEWER_MIN_SECONDS, 10) || 300;
const LIVE_MAX_SECONDS = parseInt(process.env.AD_STREAM_VIEWER_MAX_SECONDS, 10) || VIEWER_MAX_SECONDS;
// How long one answer about a room is trusted. Every beat of every viewer asks, so
// without this a popular stream would hit the streaming server several times a
// second; a minute means a stream that ended stops counting within a minute.
const LIVE_ROOM_TTL_MS = 60 * 1000;
const LIVE_ROOM_ERROR_TTL_MS = 10 * 1000;
// A live session has no length to scale its lifetime by: it lives while beats come.
const LIVE_SESSION_IDLE_MS = 10 * 60 * 1000;
const liveRoomCache = new Map();

/** { liveAt } when `room` is a stream hosted by `host` that is live now, else null. */
async function liveRoom(host, room) {
  const key = `${host}/${room}`;
  const hit = liveRoomCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  let value = null;
  let failed = false;
  for (const base of LIVE_ROOM_APIS) {
    try {
      const r = await fetch(`${base}/rooms/${encodeURIComponent(room)}`, { signal: AbortSignal.timeout(3000) });
      if (r.status === 404) continue;            // not on this server; try the next
      if (!r.ok) { failed = true; continue; }
      const m = await r.json();
      if (m && m.mode === 'standalone' && String(m.host || '').toLowerCase() === host
        && m.broadcasting === true && typeof m.liveAt === 'string' && m.liveAt) {
        value = { liveAt: m.liveAt };
      }
      failed = false;
      break;
    } catch {
      failed = true;
    }
  }
  if (liveRoomCache.size > 5000) {
    for (const [k, v] of liveRoomCache) if (v.exp <= Date.now()) liveRoomCache.delete(k);
  }
  liveRoomCache.set(key, { value, exp: Date.now() + (failed ? LIVE_ROOM_ERROR_TTL_MS : LIVE_ROOM_TTL_MS) });
  return value;
}

let indexesEnsured = false;
async function ensureIndexes() {
  if (indexesEnsured) return;
  indexesEnsured = true;
  try {
    const database = db.getDb();
    const log = database.collection(LOG_COLLECTION);
    await log.createIndex({ sid: 1 }, { unique: true });     // one row per session
    await log.createIndex({ owner: 1, permlink: 1, updatedAt: -1 }); // per-video reporting
    await log.createIndex({ owner: 1, country: 1 });                 // country demographics
    // The old { ip: 1, updatedAt: -1 } "per-IP reporting" index is gone along with
    // the field. Drop it if this process meets a database that still has it —
    // createIndex() alone would leave the old one in place.
    await log.dropIndex('ip_1_updatedAt_-1').catch(() => { /* already gone */ });
    const sess = database.collection(SESSION_COLLECTION);
    await sess.createIndex({ sid: 1 }, { unique: true });
    await sess.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // TTL cleanup
    const heat = database.collection(HEATMAP_COLLECTION);
    await heat.createIndex({ owner: 1, permlink: 1 }, { unique: true }); // one doc per video
    const incWatch = database.collection(INCUBATION_WATCH_COLLECTION);
    // One row per (viewer, video) — the upsert key — and the sum the progress
    // endpoint runs is by handle alone.
    await incWatch.createIndex({ handle: 1, owner: 1, permlink: 1 }, { unique: true });
    await incWatch.createIndex({ handle: 1 });
  } catch (err) {
    indexesEnsured = false;
    console.error('Failed to ensure watch-duration indexes:', err.message);
  }
}

// Real client IP: clientIp.js reads the proxy's headers only from the proxy itself.
//
// The IP is read, used, and dropped inside a single request: it is resolved to a
// country by countryOf() below and NEVER persisted — not to `view-durations`, not
// to the ephemeral `view-sessions`, not to the HMAC token. Nothing downstream can
// recover it.

// Keyed hashes of a REWARD viewer's address, never the address itself: same
// `viewer_ip_hash` = same connection, same `viewer_net_hash` = same /24 (/48 for
// IPv6). Used only on `ad_viewer_watch` rows, which already name the account, so
// several reward accounts watching from one connection become visible.
//
// 🚨 Byte-for-byte the same inputs as the upload service (embedvideos
// src/utils/ipHash.ts: `ip:<addr>`, `net:<a.b.c.0/24>`), so with the SAME
// IP_HASH_SECRET a viewer hash and an uploader hash compare directly. Keep the two
// in step. No secret = both null = nothing recorded. Rotating the secret unlinks
// every earlier hash. ⚠️ IPv4 is brute-forceable WITH the key: never log or share it.
function viewerIpHashes(ip) {
  const secret = process.env.IP_HASH_SECRET || '';
  if (!secret || !ip || ip === 'unknown') return { viewer_ip_hash: null, viewer_net_hash: null };
  const addr = String(ip).replace(/^::ffff:/i, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(addr);
  const net = v4
    ? `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
    : `${addr.toLowerCase().split('::')[0].split(':').filter(Boolean).slice(0, 3).join(':')}::/48`;
  const h = (v) => crypto.createHmac('sha256', secret).update(v).digest('hex').slice(0, 32);
  return { viewer_ip_hash: h(`ip:${addr}`), viewer_net_hash: h(`net:${net}`) };
}

// ISO 3166-1 alpha-2 country for an IP, resolved ON INGEST via a LOCAL MaxMind
// GeoLite2 database bundled with geoip-lite. No network call, no third-party
// processor, nothing leaves the box. Returns null when the IP can't be placed
// (private range, unknown block) — an unlocatable view is simply not counted
// against any country.
function countryOf(ip) {
  if (!ip || ip === 'unknown') return null;
  try {
    const g = geoip.lookup(ip);
    return (g && g.country) ? g.country : null;
  } catch {
    return null;
  }
}

// Binds the heartbeat token to the session, NOT to the viewer's IP.
//
// The IP used to be in this HMAC, which forced us to keep it in the session row
// to re-derive the token on each beat. It bought little: the threat is a forged
// watch-time number, and a forger uses their own IP anyway. The real defence is
// unchanged — the server credits only the wall-clock gap it measures between
// beats, clamped by MAX_BEAT_CREDIT_MS. `sid` is 16 random bytes and the secret
// is per-process, so the token is still unguessable.
function sessionToken(sid, owner, permlink) {
  return crypto.createHmac('sha256', SESSION_SECRET)
    .update(`${sid}.${owner}.${permlink}`).digest('hex');
}
function tokenMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}

// Map a playback position (seconds) to a timeline bucket index [0, n-1].
function bucketIndex(pos, durationSec, n) {
  if (!(durationSec > 0)) return 0;
  const i = Math.floor((pos / durationSec) * n);
  return Math.min(n - 1, Math.max(0, i));
}
// The length used for % watched and for the heatmap axis.
//
// 🚨 THE VIDEO'S OWN RECORD DECIDES, NOT THE PLAYER. The stored duration comes
// from the upload service; the number in the request body is whatever the client
// chose to send. The axis is shared: the first session for a video creates the
// heatmap document, and every later session buckets against its `duration`. A
// reported length taken from one client would therefore set how much of the
// timeline every later viewer has to cover, and with it whether anyone can reach
// the VIEWER_MIN_PCT bar the rewards ask for. So a stored duration always wins,
// and the reported one is used only for a video that has none, for that session
// alone (see `durationTrusted` below: such a session never touches the shared
// heatmap document).
//
// Under HLS/MSE a player reading at 'play' can also report just the buffered
// span (6 s for a 120 s video was seen in production), which is one more reason
// the stored value is the better source whenever there is one.
const MAX_DURATION_SEC = 86400;
const validDuration = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < MAX_DURATION_SEC ? n : 0;
};
/** The length the video's own record gives, in seconds, or 0 when it has none.
 *  A length a player filled in through POST /api/duration is still only reported. */
function knownDuration(video) {
  if (video?.durationSource === 'player') return 0;
  return validDuration(video?.duration);
}
/** { duration, trusted }: the known length when there is one, else the reported one. */
function resolveDuration(clientDur, video) {
  const known = knownDuration(video);
  if (known) return { duration: known, trusted: true };
  return { duration: validDuration(clientDur) || validDuration(video?.duration), trusted: false };
}
// A stored heatmap axis is kept while it stays within these bounds of the known
// length. Older documents took their axis from the first session's reported
// duration, so a few disagree with the video; outside the bounds the buckets
// were filled on the wrong scale and the axis is rebuilt from the known length.
// The upper bound stays below 1/0.75: on a longer axis a complete watch could not
// cover the VIEWER_MIN_PCT share of it.
const AXIS_MIN_RATIO = 0.8;
const AXIS_MAX_RATIO = 1.25;
function axisAgrees(stored, known) {
  const s = Number(stored);
  return Number.isFinite(s) && s >= known * AXIS_MIN_RATIO && s <= known * AXIS_MAX_RATIO;
}
function clampPos(pos, durationSec) {
  const p = Number(pos);
  if (!Number.isFinite(p) || p < 0) return 0;
  return durationSec > 0 ? Math.min(p, durationSec) : p;
}
// Where the view happened. Sanitized to a short slug; defaults to 'player'
// (the embed iframe) when unset — that's what unlabelled/older clients are.
function normalizeSource(s) {
  const v = String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20);
  return v || 'player';
}

/**
 * Who is watching, and through which app, for the reward ledger.
 *
 * A partner-signed token both NAMES the viewer and says which app did it, so the
 * `source` recorded is the one that actually signed rather than whatever the body
 * claimed. That is what makes a row attributable and an app revocable.
 *
 * 🚨 An unsigned name is honoured ONLY for 3speak.tv, whose frontend cannot hold a
 * secret and whose exposure the owner has weighed. Anything else naming a viewer
 * without a signature is dropped to anonymous: the session still tracks, the video
 * still plays, nobody's ledger is written to.
 */
function resolveIdentity(req, owner, permlinks) {
  let source = normalizeSource(req.body?.source);
  // Who is watching, and ONLY when they have opted into rewards. The client sends
  // it, but the opt-in is re-checked against the database before a single
  // identified row is written: a client asserting somebody's name must never be
  // enough to start storing their viewing.
  let viewer = viewerName(req.body?.viewer);
  const signed = verifyViewerToken(req.body?.viewerToken, { owner, permlinks });
  if (signed) {
    viewer = signed.viewer;
    source = signed.app;
  } else if (viewer && (TOKEN_REQUIRED || source !== '3speak')) {
    viewer = null;
  }
  return { viewer, source };
}

/**
 * POST /api/watch/start — open a measured watch session.
 * body: { owner, permlink, type: 'legacy'|'embed', duration?, position?, share?, shareViewerToken?, shareTicket? }
 * `share` is the sharer from a share link, `shareTicket` the ticket GET
 * /api/share/ticket issued for it (see shareViews.js).
 * `duration` (player.duration()) is only used when the video's record has no
 * length (see resolveDuration); `position` is where playback currently is
 * (non-zero if the viewer opened at a timestamp).
 */
async function watchStart(req, res) {
  try {
    await ensureIndexes();

    const owner = typeof req.body?.owner === 'string' ? req.body.owner.trim() : '';
    const permlink = typeof req.body?.permlink === 'string' ? req.body.permlink.trim() : '';
    const type = req.body?.type === 'legacy' ? 'legacy' : 'embed';
    if (!ID_RE.test(owner) || !ID_RE.test(permlink)) {
      return res.status(400).json({ error: 'Invalid owner/permlink' });
    }
    // A live stream: owner = the host, permlink = the room. Its own path, because
    // nothing below (duration, heatmap, view-durations) means anything for one.
    if (req.body?.type === 'live') return await liveWatchStart(req, res, owner.toLowerCase(), permlink);

    const video = type === 'legacy'
      ? await db.findLegacyVideo(owner, permlink)
      : await db.findEmbedVideo(owner, permlink);
    if (!video) return res.status(404).json({ error: 'Video not found' });

    // A video the player CAN'T serve (deleted / still encoding / failed) does not
    // produce an error page: getVideoSource() answers with a short PLACEHOLDER
    // notice clip, currently ~6s. The viewer watches that clip to the end and
    // leaves, but the duration recorded here is the ORIGINAL video's — so the
    // session lands in `view-durations` as "6s of a 135s video = 4.4% watched"
    // and the dead video reads as the worst-retained content on the site, while
    // dragging down the global mean every other video is scored against.
    // Measured 2026-08-20: 1121 videos, 3469 sessions, 13% of the whole dataset.
    // A placeholder view is not a watch, so don't open a session for it.
    if (isPlaceholderStatus(video.status)) {
      return res.json({ tracked: false, reason: 'placeholder' });
    }

    // One bit, set by the player when the ad decision said this viewer is a Pro
    // subscriber. It carries NO identity — it says "this playback was ad-free", which
    // is what the inventory forecast needs so it stops selling impressions that can
    // never be served. Without it the forecast quietly oversells to paying users.
    const premium = req.body?.premium === true;

    const { duration, trusted: durationTrusted } = resolveDuration(req.body?.duration, video);
    if (duration <= 0) {
      // Can't measure a %/heatmap without a duration.
      return res.json({ tracked: false, reason: 'no_duration' });
    }
    const durationSec = Math.max(1, Math.round(duration));
    // Canonical key for the row + heatmap: the embed collection resolves
    // permlink → hive_permlink, so use the real doc permlink.
    const keyPermlink = video.permlink || permlink;

    // Ensure the per-video heatmap doc exists with a stable duration + zeroed
    // buckets, and bump its session count. Beats bucket against the doc's stored
    // duration so every session aligns to the same axis.
    //
    // Only with a KNOWN length. A session whose length was only reported by its
    // own client buckets against that for itself and leaves the shared document
    // alone, so no single client can set the axis for everybody else.
    const database = db.getDb();
    const now = new Date();
    let heatmapDuration = durationSec;
    let bucketCount = BUCKET_COUNT;
    if (durationTrusted) {
      const heatmaps = database.collection(HEATMAP_COLLECTION);
      const hm = await heatmaps.findOneAndUpdate(
        { owner, permlink: keyPermlink },
        {
          $setOnInsert: {
            owner, permlink: keyPermlink, type,
            duration: durationSec, bucketCount: BUCKET_COUNT,
            buckets: new Array(BUCKET_COUNT).fill(0),
            createdAt: now,
          },
          $inc: { sessions: 1 },
          $set: { updatedAt: now },
        },
        { upsert: true, returnDocument: 'after' },
      );
      const hmDoc = hm?.value ?? hm;
      heatmapDuration = hmDoc?.duration || durationSec;
      bucketCount = hmDoc?.bucketCount || BUCKET_COUNT;
      if (!axisAgrees(heatmapDuration, durationSec)) {
        // Rebuilt on the known length. The old counts sit on the wrong scale, so
        // they are dropped rather than carried over. Conditional on the stored
        // axis, so two sessions starting together reset it once.
        await heatmaps.updateOne(
          { owner, permlink: keyPermlink, duration: hmDoc?.duration },
          {
            $set: {
              duration: durationSec, bucketCount: BUCKET_COUNT,
              buckets: new Array(BUCKET_COUNT).fill(0),
              axisResetAt: now, updatedAt: now,
            },
          },
        );
        console.warn(`[watch-start] heatmap axis of ${owner}/${keyPermlink} rebuilt: stored=${heatmapDuration}s known=${durationSec}s`);
        heatmapDuration = durationSec;
        bucketCount = BUCKET_COUNT;
      }
    }

    // Geolocate on ingest, then throw the IP away. `country` (ISO-3166 alpha-2) is
    // the ONLY thing derived from it that we keep — an aggregate statistic, not
    // personal data. The raw IP never reaches Mongo.
    //
    // Private mode additionally suppresses the country, so a private-mode viewer
    // contributes nothing to the creator's demographics at all.
    //
    // NOTE: any `viewerId` an older cached client still sends is deliberately
    // IGNORED. It was a persistent localStorage device id; keeping it would let a
    // stale client keep building a cross-visit viewing profile server-side.
    const isPrivate = req.body?.private === true || req.body?.private === 'true';
    const country = isPrivate ? null : countryOf(clientIp(req));
    const userAgent = req.headers['user-agent'] || '';
    const sid = crypto.randomBytes(16).toString('hex');
    const durationMs = Math.round(duration * 1000);
    const startPosition = clampPos(req.body?.position, heatmapDuration);
    // Where the view happened: 'player' (embed iframe) | '3speak' (native site),
    // and who is watching (see resolveIdentity).
    const { viewer, source } = resolveIdentity(req, owner, [permlink, keyPermlink]);
    // An incubating viewer, who has no Hive name to be the `viewer` above. Held
    // on the session for the same reason: the credit is decided from beats we
    // time ourselves, so the identity has to be fixed when the session opens.
    const incViewer = await provenIncubationViewer(req.body, `${owner}/${keyPermlink}`);
    // A share link (share bounties, see shareViews.js). Its own token, separate from
    // viewerToken: proving who is watching for a share must not start storing a
    // name on the session for somebody who never opted into rewards. Only the
    // verdict (signed or not) and a per-day hash are kept.
    const shareSigned = req.body?.share
      ? verifyViewerToken(req.body?.shareViewerToken, { owner, permlinks: [permlink, keyPermlink] })
      : null;
    const shareInfo = req.body?.share
      ? resolveShare({
        share: req.body.share,
        signedViewer: shareSigned?.viewer || null,
        claimedViewer: viewer || viewerName(req.body?.viewer) || null,
        owner,
        permlink: keyPermlink,
        ip: clientIp(req),
        source: normalizeSource(req.body?.source),
        origin: req.headers?.origin,
        // Issued by GET /api/share/ticket for this video, this sharer and this address.
        ticket: req.body?.shareTicket,
        videoId: video._id,
        now: now.getTime(),
      })
      : null;

    await database.collection(SESSION_COLLECTION).insertOne({
      sid,
      owner,
      permlink: keyPermlink,
      type,
      source,
      viewer: viewer || null,
      incViewer: incViewer || null,
      durationMs,
      heatmapDuration,     // seconds — stable axis for bucketing
      // False when the length came only from this session's own client: then the
      // shared heatmap is left alone and the share bar does not shrink with it.
      durationTrusted,
      bucketCount,
      country,             // ISO-3166 alpha-2, resolved on ingest; the IP is gone
      premium,             // ad-free playback — excluded from sellable ad inventory
      private: isPrivate,
      userAgent,
      accumulatedMs: 0,    // wall-clock attention (real seconds spent)
      contentMs: 0,        // video content consumed (playhead advance) — speed-correct
      // The same figure as contentMs, but only for beats sent while the tab was
      // actually on screen. Kept SEPARATE rather than replacing contentMs: the
      // incubation goal is the only consumer that should discount a video left
      // playing in a background tab. View durations, the heatmap and ad viewer
      // rewards all still measure what was played, which is what they are for.
      visibleContentMs: 0,
      startPosition,       // where the watch began on the timeline
      lastPosition: startPosition,
      maxPosition: startPosition, // furthest point reached (drop-off / retention)
      coveredBuckets: [],  // distinct timeline buckets this session actually watched
      rateSum: 0,          // Σ playbackRate over beats → avg speed
      rateBeats: 0,
      startedAt: now,
      lastBeatAt: now,
      ...(shareInfo || {}),
      // Generous TTL: a few video-lengths so a paused tab can resume.
      expiresAt: new Date(Date.now() + durationMs * 4 + 5 * 60 * 1000),
    });

    res.json({
      sid,
      token: sessionToken(sid, owner, keyPermlink),
      beatSeconds: BEAT_SECONDS,
    });
  } catch (error) {
    console.error('Error starting watch session:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * POST /api/watch/beat — heartbeat while the video is really playing.
 * body: { sid, token, position? }
 * Advances the watched-seconds total (clamped wall-clock) and fills the timeline
 * buckets the playhead traversed since the last beat.
 */
async function watchBeat(req, res) {
  try {
    const sid = typeof req.body?.sid === 'string' ? req.body.sid : '';
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!sid || !token) return res.status(400).json({ error: 'Invalid beat' });

    const database = db.getDb();
    const sessions = database.collection(SESSION_COLLECTION);
    const s = await sessions.findOne({ sid });
    if (!s) return res.status(410).json({ error: 'no_session' });

    // Token is bound to the session's video + the IP seen at start.
    if (!tokenMatches(token, sessionToken(sid, s.owner, s.permlink))) {
      return res.status(403).json({ error: 'bad_token' });
    }
    if (s.type === 'live') return await liveWatchBeat(req, res, database, s);

    const now = Date.now();
    const gap = Math.max(0, now - new Date(s.lastBeatAt).getTime());
    // Credit only the real elapsed time between beats, capped so one delayed/
    // forged beat can't claim a huge span.
    const credit = Math.min(gap, MAX_BEAT_CREDIT_MS);
    const accumulatedMs = s.accumulatedMs + credit;

    // ---- timeline coverage --------------------------------------------------
    const durSec = s.heatmapDuration || Math.round(s.durationMs / 1000);
    const n = s.bucketCount || BUCKET_COUNT;
    const lastPos = Number(s.lastPosition) || 0;
    const curPos = clampPos(req.body?.position, durSec);
    // The playhead is "watching" (contiguous) if it advanced forward by no more
    // than the real time elapsed × a tolerance (covers up-to-~2.5x playback and
    // a late beat). A rewind or a big jump is a SEEK — we don't fill the gap,
    // only real playback counts toward the heatmap.
    const contiguousMax = Math.max((credit / 1000) * 2.5, 12);
    const incs = {};
    let contentMs = s.contentMs || 0;
    let visibleContentMs = s.visibleContentMs || 0;
    // The 12s floor above is for a beat that lands right after a delayed one: its own
    // gap is tiny but the playhead really moved. It must not let beats sent back to
    // back bank content with no time passing, so the session as a whole may never
    // count more content than 2.5x the real time since it started (+ the same 12s).
    const sinceStartMs = Math.max(0, now - new Date(s.startedAt).getTime());
    const contentBudgetMs = Number.isFinite(sinceStartMs) ? sinceStartMs * 2.5 + 12000 - contentMs : Infinity;
    // Absent means visible. An older player build does not send this field, and
    // treating its beats as background would silently stop crediting watch time
    // for every viewer on it -- a far worse failure than counting some.
    const beatHidden = req.body?.hidden === true || req.body?.hidden === 'true';
    const covered = new Set(Array.isArray(s.coveredBuckets) ? s.coveredBuckets : []);
    if (durSec > 0 && curPos >= lastPos && (curPos - lastPos) <= contiguousMax
        && (curPos - lastPos) * 1000 <= contentBudgetMs) {
      // Content consumed = playhead advance. This is SPEED-CORRECT: at 1.5x the
      // playhead moves 1.5x faster, so more content accrues per wall-second —
      // exactly the fix for fast playback under-counting watch progress.
      contentMs += (curPos - lastPos) * 1000;
      if (!beatHidden) visibleContentMs += (curPos - lastPos) * 1000;
      const b0 = bucketIndex(lastPos, durSec, n);
      const b1 = bucketIndex(curPos, durSec, n);
      for (let b = b0; b <= b1; b++) {
        incs[`buckets.${b}`] = (incs[`buckets.${b}`] || 0) + 1; // aggregate replay count
        covered.add(b);                                          // this session's unique coverage
      }
    }

    const maxPosition = Math.max(Number(s.maxPosition) || 0, curPos);
    // Average playback speed this session (for analytics), if the client reports it.
    const rate = Number(req.body?.rate);
    const rateSum = (s.rateSum || 0) + (Number.isFinite(rate) && rate > 0 ? rate : 0);
    const rateBeats = (s.rateBeats || 0) + (Number.isFinite(rate) && rate > 0 ? 1 : 0);

    await sessions.updateOne(
      { sid },
      {
        $set: {
          accumulatedMs, contentMs, visibleContentMs, lastBeatAt: new Date(now),
          lastPosition: curPos, maxPosition,
          coveredBuckets: Array.from(covered), rateSum, rateBeats,
        },
      },
    );

    // A session on a length only its own client reported has no shared axis to
    // fill (see watchStart). Older sessions have no flag and fill as before.
    if (Object.keys(incs).length && s.durationTrusted !== false) {
      await database.collection(HEATMAP_COLLECTION).updateOne(
        { owner: s.owner, permlink: s.permlink },
        { $inc: incs, $set: { updatedAt: new Date(now) } },
      );
    }

    const watchedSeconds = Math.round(accumulatedMs / 1000);       // wall-clock attention
    const contentSeconds = Math.round(contentMs / 1000);           // content consumed (speed-correct)
    const visibleContentSeconds = Math.round(visibleContentMs / 1000); // ...of it, watched on screen
    const videoDuration = durSec;
    // % of the video actually SEEN = distinct buckets covered (speed- AND
    // replay-correct; replays don't push it past 100, a skipped middle isn't counted).
    const watchedPct = Math.min(100, Math.round((covered.size / n) * 1000) / 10);
    const avgRate = rateBeats > 0 ? Math.round((rateSum / rateBeats) * 100) / 100 : null;

    await database.collection(LOG_COLLECTION).updateOne(
      { sid },
      {
        $set: {
          owner: s.owner,
          permlink: s.permlink,
          type: s.type,
          source: s.source || 'player',
          country: s.country ?? null,   // ISO-3166 alpha-2; no IP is ever written here
          // Carried from the session onto the durable row: services/adInventory.js
          // in the checker filters on it, and it reads THIS collection, not the
          // ephemeral session one. A Pro subscriber's playback is ad-free, so it is
          // not inventory and must not be sold.
          premium: !!s.premium,
          private: !!s.private,
          userAgent: s.userAgent,
          watchedSeconds,   // wall-clock time actually spent watching
          contentSeconds,   // seconds of video content consumed (handles >1x speed)
          videoDuration,
          watchedPct,       // unique % of the timeline seen
          lastPosition: curPos,
          maxPosition,      // furthest point reached (retention / where they left)
          avgRate,          // average playback speed
          updatedAt: new Date(now),
        },
        $setOnInsert: { sid, startPosition: Number(s.startPosition) || 0, startedAt: new Date(s.startedAt) },
      },
      { upsert: true },
    );

    await recordViewerReward(database, s, { watchedPct, contentSeconds }, viewerIpHashes(clientIp(req)));
    await recordIncubationWatch(database, s, { contentSeconds: visibleContentSeconds });
    await recordShareView(database, s, {
      visibleContentSeconds, accumulatedMs, ip: clientIp(req), sessionCollection: SESSION_COLLECTION,
    });

    res.json({ watchedSeconds, contentSeconds, watchedPct, videoDuration, position: curPos });
  } catch (error) {
    console.error('Error recording watch beat:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * POST /api/watch/start with type 'live': open a session on a live stream.
 * body: { owner: host, permlink: room, type: 'live', source, viewer?, viewerToken?, private? }
 * Answers { tracked: false, reason: 'not_live' } unless the room is a stream by
 * that host that is broadcasting right now (see liveRoom).
 */
async function liveWatchStart(req, res, host, room) {
  const stream = await liveRoom(host, room);
  if (!stream) return res.json({ tracked: false, reason: 'not_live' });

  const { viewer, source } = resolveIdentity(req, host, [room]);
  const isPrivate = req.body?.private === true || req.body?.private === 'true';
  const sid = crypto.randomBytes(16).toString('hex');
  const now = new Date();
  await db.getDb().collection(SESSION_COLLECTION).insertOne({
    sid,
    owner: host,
    permlink: room,
    type: 'live',
    // Which go-live this is. A beat after the room went live AGAIN (same name, new
    // stream) is not this session's stream and credits nothing.
    streamAt: stream.liveAt,
    source,
    viewer: viewer || null,
    private: isPrivate,
    liveMs: 0,           // seconds on screen while live, timed here, never claimed
    startedAt: now,
    lastBeatAt: now,
    expiresAt: new Date(now.getTime() + LIVE_SESSION_IDLE_MS),
  });
  return res.json({ sid, token: sessionToken(sid, host, room), beatSeconds: BEAT_SECONDS, live: true });
}

/**
 * POST /api/watch/beat on a live session. body: { sid, token, hidden? }
 * Credits the real time since the last beat (clamped), only while the tab is on
 * screen and the stream is still the one this session opened on.
 */
async function liveWatchBeat(req, res, database, s) {
  const now = Date.now();
  const gap = Math.max(0, now - new Date(s.lastBeatAt).getTime());
  const hidden = req.body?.hidden === true || req.body?.hidden === 'true';
  const stream = hidden ? null : await liveRoom(s.owner, s.permlink);
  const stillLive = !!stream && stream.liveAt === s.streamAt;
  const credit = !hidden && stillLive ? Math.min(gap, MAX_BEAT_CREDIT_MS) : 0;
  const liveMs = (Number(s.liveMs) || 0) + credit;

  await database.collection(SESSION_COLLECTION).updateOne(
    { sid: s.sid },
    { $set: { liveMs, lastBeatAt: new Date(now), expiresAt: new Date(now + LIVE_SESSION_IDLE_MS) } },
  );

  const liveSeconds = Math.round(liveMs / 1000);
  await recordStreamViewerReward(database, s, liveSeconds, viewerIpHashes(clientIp(req)));
  return res.json({ live: true, liveSeconds, counting: credit > 0, qualifies: liveSeconds >= LIVE_MIN_SECONDS });
}

/**
 * Bank a qualifying live-stream watch toward the viewer's share of ad revenue,
 * paid as 'stream-viewer' (the checker reads `live: true`).
 *
 * The video rules that carry over, each load-bearing: opted in (re-read, never
 * trusted), source on the allowlist, not private, not the host. The video % bar
 * is replaced by LIVE_MIN_SECONDS on screen, and the cap by LIVE_MAX_SECONDS.
 *
 * 🚨 `permlink` on the row is `<room>#live-<go-live ms>`, not the room alone. The
 * ledger is unique on (viewer, owner, permlink): the room alone would merge a
 * reused room name's next stream into this one (and, once paid, never pay again),
 * and could collide with a video of the same permlink. '#' never appears in a
 * Hive permlink, so a stream row can never be a video's. `room` and `streamAt`
 * are kept as their own fields for reporting.
 *
 * Failure is swallowed: a reward ledger must never break the tracking it hangs off.
 */
async function recordStreamViewerReward(database, s, liveSeconds, ipHashes = {}) {
  try {
    const viewer = viewerName(s.viewer);
    if (!viewer) return;
    if (!VIEWER_REWARD_SOURCES.has(s.source)) return;
    if (s.private) return;
    if (viewer === String(s.owner || '').toLowerCase()) return;
    if (!(liveSeconds >= LIVE_MIN_SECONDS)) return;

    const opted = await database.collection(VIEWER_PREFS_COLLECTION)
      .findOne({ _id: viewer }, { projection: { rewardsEnabled: 1 } });
    if (!opted || opted.rewardsEnabled !== true) return;

    const seconds = Math.min(Math.round(liveSeconds), LIVE_MAX_SECONDS);
    const streamMs = Date.parse(s.streamAt);
    if (!Number.isFinite(streamMs)) return;

    await database.collection(VIEWER_WATCH_COLLECTION).updateOne(
      { viewer, owner: s.owner, permlink: `${s.permlink}#live-${streamMs}` },
      {
        $max: { contentSeconds: seconds },
        $set: {
          at: new Date(),
          ...(ipHashes.viewer_ip_hash
            ? { viewer_ip_hash: ipHashes.viewer_ip_hash, viewer_net_hash: ipHashes.viewer_net_hash }
            : {}),
        },
        $setOnInsert: {
          payoutId: null, firstAt: new Date(), app: s.source || '3speak',
          live: true, room: s.permlink, streamAt: new Date(streamMs),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error('[stream-viewer-reward] not recorded:', err && err.message);
  }
}

/**
 * GET /api/heatmap?v=owner/permlink[&type=embed|legacy]
 * Returns the aggregate timeline-coverage buckets for a video so the player can
 * render a "most replayed" heatmap above the scrubber.
 * → { tracked, bucketCount, duration, sessions, max, buckets:[...], normalized:[0..1] }
 */
async function getHeatmap(req, res) {
  try {
    const v = typeof req.query?.v === 'string' ? req.query.v : '';
    const slash = v.indexOf('/');
    const owner = slash > 0 ? v.slice(0, slash).trim() : '';
    const rawPermlink = slash > 0 ? v.slice(slash + 1).trim() : '';
    const type = req.query?.type === 'legacy' ? 'legacy' : 'embed';
    if (!ID_RE.test(owner) || !ID_RE.test(rawPermlink)) {
      return res.status(400).json({ error: 'Invalid v=owner/permlink' });
    }

    // Resolve to the canonical asset permlink the beats keyed on.
    const video = type === 'legacy'
      ? await db.findLegacyVideo(owner, rawPermlink)
      : await db.findEmbedVideo(owner, rawPermlink);
    const keyPermlink = video?.permlink || rawPermlink;

    const doc = await db.getDb().collection(HEATMAP_COLLECTION)
      .findOne({ owner, permlink: keyPermlink });
    if (!doc || !Array.isArray(doc.buckets)) {
      return res.json({ tracked: false, bucketCount: BUCKET_COUNT, buckets: [], normalized: [] });
    }
    const buckets = doc.buckets.map((x) => Number(x) || 0);
    const max = buckets.reduce((m, x) => (x > m ? x : m), 0);
    const normalized = max > 0 ? buckets.map((x) => Math.round((x / max) * 1000) / 1000) : buckets.map(() => 0);
    res.json({
      tracked: true,
      owner: doc.owner,
      permlink: doc.permlink,
      duration: doc.duration,
      bucketCount: doc.bucketCount || buckets.length,
      sessions: doc.sessions || 0,
      max,
      buckets,
      normalized,
    });
  } catch (error) {
    console.error('Error fetching heatmap:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}


/**
 * Bank a qualifying watch toward the viewer's share of ad revenue.
 *
 * Every condition here is load-bearing, so they are spelled out rather than
 * collapsed into one boolean:
 *
 *   opted in      re-read from the database, never trusted from the request.
 *   source        on the AD_VIEWER_REWARD_SOURCES allowlist. That is 3speak.tv plus
 *                 any partner app running the SDK in its own UI. An embed on
 *                 someone else's site can never be on it: it cannot know who is
 *                 watching, and 84% of watch hours come from embeds — counting
 *                 them would fund a pool almost nobody could ever be paid from.
 *   not the owner otherwise a creator watching their own upload earns both the
 *                 creator share and the viewer share off one play.
 *   not private   private mode means "do not record this", which outranks a payout.
 *
 * ⚠️ PRO SUBSCRIBERS DO EARN, even though they are never shown an ad. The earlier
 * reasoning — that their view generates no revenue, so paying them would be a
 * transfer — was the wrong frame. The pool is carved out of the PLATFORM's own
 * share, not out of other viewers' or creators' money, so who it rewards is the
 * platform's choice to make; and excluding the people who pay for the platform
 * would be a strange way to thank them. Measured 2026-09-02: premium accounts
 * contributed 0 of 68 qualifying hours in 30 days, so this costs nothing today.
 *   >= 75%        the bar. `watchedPct` is unique timeline coverage, so seeking to
 *                 the end gives one bucket, not a qualifying view.
 *
 * 🚨 ONE ROW PER (viewer, owner, permlink), upserted with $max. Rewatching can
 * only ever raise the best figure already recorded, never add to it. Measured:
 * rewatching inflates plays 63%, and one account replayed a single video 85 times.
 * Summing would have paid all 85.
 *
 * Failure is swallowed on purpose: this is a reward ledger hanging off the end of
 * view tracking, and it must never break the thing it is attached to.
 */
async function recordViewerReward(database, s, { watchedPct, contentSeconds }, ipHashes = {}) {
  try {
    const viewer = viewerName(s.viewer);
    if (!viewer) return;
    if (!VIEWER_REWARD_SOURCES.has(s.source)) return;
    if (s.private) return;
    if (viewer === String(s.owner || '').toLowerCase()) return;
    if (!(watchedPct >= VIEWER_MIN_PCT)) return;

    const opted = await database.collection(VIEWER_PREFS_COLLECTION)
      .findOne({ _id: viewer }, { projection: { rewardsEnabled: 1 } });
    if (!opted || opted.rewardsEnabled !== true) return;

    // contentSeconds, not watchedSeconds: the former is speed-corrected, so half
    // speed cannot double a payout and 2x is not penalised.
    const seconds = Math.min(Math.max(0, Math.round(contentSeconds) || 0), VIEWER_MAX_SECONDS);
    if (seconds <= 0) return;

    await database.collection(VIEWER_WATCH_COLLECTION).updateOne(
      { viewer, owner: s.owner, permlink: s.permlink },
      {
        $max: { watchedPct, contentSeconds: seconds },
        // The connection of the latest beat. Only set when there is a hash, so a
        // missing key never wipes one recorded earlier.
        $set: {
          at: new Date(),
          ...(ipHashes.viewer_ip_hash
            ? { viewer_ip_hash: ipHashes.viewer_ip_hash, viewer_net_hash: ipHashes.viewer_net_hash }
            : {}),
        },
        /* `app` is the session's source, and it is set ON INSERT ONLY.
         *
         * The row is keyed on (viewer, owner, permlink) and merged with $max, so a
         * viewer who watches the same video on two surfaces has ONE row whose
         * seconds may have come from either. First-touch attribution is therefore
         * imperfect at the edges and, unlike last-writer-wins, it is at least
         * stable: a row never changes hands, every row counts once, and summing
         * seconds by `app` still adds up to the pool.
         *
         * That is also the property farm detection needs. A farm shows up as a
         * burst of NEW rows, and new rows are exactly what this stamps.
         *
         * ⚠️ Rows written before this shipped have no `app`. They are 3speak.tv by
         * definition — nothing else could have written one — so treat a missing
         * field as '3speak' when reporting rather than backfilling. */
        $setOnInsert: { payoutId: null, firstAt: new Date(), app: s.source || '3speak' },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error('[viewer-reward] not recorded:', err && err.message);
  }
}

/**
 * Bank watch time towards an incubating user's onboarding goal.
 *
 * Mirrors recordViewerReward, minus the two conditions that do not apply:
 *
 *   no opt-in     they are opted in by virtue of being here. See the note on
 *                 INCUBATION_WATCH_COLLECTION for why this is not the same
 *                 decision as joining a payout ledger.
 *   no % bar      the reward ledger asks "did they watch this video?", which
 *                 needs a completion threshold. This asks "how long have they
 *                 watched?", so partial views count for what they were.
 *
 * The conditions that DO carry over, all load-bearing:
 *
 *   source        3speak.tv only. An embed on someone else's site is not the
 *                 onboarding journey and cannot identify the viewer anyway.
 *   not the owner watching your own uploads on a loop is not watching 3Speak.
 *   not private   private mode means "do not record this".
 *   on screen     the seconds handed in here are the VISIBLE ones only, so a
 *                 video left playing in a background tab does not build the
 *                 hour. Listening is a fine way to use 3Speak; it is just not
 *                 evidence of the thing this goal is asking about.
 *
 * 🚨 ONE ROW PER (handle, owner, permlink), upserted with $max, so rewatching a
 * video can only raise its best figure and never add to it. With the per-video
 * ceiling that makes the hour something you reach by watching the platform, not
 * by leaving one tab open. Seconds are speed-corrected content, so 0.5x cannot
 * stretch an hour into two and 2x is not punished.
 *
 * Failure is swallowed: this hangs off the end of view tracking and must never
 * break it.
 */
async function recordIncubationWatch(database, s, { contentSeconds }) {
  try {
    const handle = incubationName(s.incViewer);
    if (!handle) return;
    if (s.source !== '3speak') return;
    if (s.private) return;
    if (handle === String(s.owner || '').toLowerCase()) return;

    const seconds = Math.min(Math.max(0, Math.round(contentSeconds) || 0), INCUBATION_MAX_SECONDS);
    if (seconds <= 0) return;

    await database.collection(INCUBATION_WATCH_COLLECTION).updateOne(
      { handle, owner: s.owner, permlink: s.permlink },
      {
        $max: { contentSeconds: seconds },
        $set: { at: new Date() },
        $setOnInsert: { firstAt: new Date() },
      },
      { upsert: true },
    );
  } catch (err) {
    console.error('[incubation-watch] not recorded:', err && err.message);
  }
}

module.exports = { watchStart, watchBeat, getHeatmap, _liveRoomCache: liveRoomCache };
