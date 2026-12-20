/**
 * Double tap to skip, the way phone video apps do it.
 *
 * A double tap on the left part of the picture goes back STEP seconds, on the right
 * part forward. Further single taps on the same side, while the ripple is still up,
 * keep adding STEP each ("20s", "30s"...). The middle third is left alone, so a
 * double tap there still does whatever video.js does with it.
 *
 * Touch and pen only. With a mouse a double click is fullscreen everywhere, and
 * taking that away from desktop viewers would be a surprise rather than a feature.
 *
 * The seek itself is an ordinary currentTime() call, so the ad guards in main.js
 * (spent spot jump, no-skip lock) still see it. `canSeek` is asked first anyway, so
 * no ripple appears during a spot the viewer cannot leave.
 */

export const DOUBLE_TAP_STEP_S = 10;
/** Longest gap between the two taps of a double tap. */
export const DOUBLE_TAP_MS = 300;
/** How long after the last skip a single tap on the same side still counts. */
export const STREAK_MS = 700;
/** A finger that moved further than this was a swipe or a drag, not a tap. */
const MAX_MOVE_PX = 24;
/** A press longer than this was a hold, not a tap. */
const MAX_PRESS_MS = 350;
/** Share of the width on each side that counts as "left" or "right". */
const SIDE_SHARE = 0.35;

/* Only a tap on the PICTURE counts. Everything else drawn over it (control bar,
 * menus, the ad disclosure, the banner's click target, chapter cards...) is there to
 * be tapped for its own sake, and an allow-list cannot miss one added later. */
const PICTURE = '.vjs-tech, video, .vjs-text-track-display, .vjs-poster';

export function createDoubleTapSeek(player, { step = DOUBLE_TAP_STEP_S, canSeek = () => true } = {}) {
  const root = player.el();

  const ripples = {};
  ['back', 'forward'].forEach((side) => {
    const el = document.createElement('div');
    el.className = `vjs-dtap-ripple vjs-dtap-${side}`;
    el.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'vjs-dtap-label';
    el.appendChild(label);
    root.appendChild(el);
    ripples[side] = { el, label, timer: 0 };
  });

  let down = null;        // { x, y, at } of the press in progress
  let lastTap = null;     // { side, at, x, y } of the last single tap
  let streak = null;      // { side, total, at } while skips keep adding up
  let swallowDblclickUntil = 0;

  const now = () => Date.now();

  function sideOf(clientX) {
    const r = root.getBoundingClientRect();
    if (!r.width) return null;
    const share = (clientX - r.left) / r.width;
    if (share < SIDE_SHARE) return 'back';
    if (share > 1 - SIDE_SHARE) return 'forward';
    return null;
  }

  function seekable() {
    if (player.liveTracker && typeof player.liveTracker.isLive === 'function' && player.liveTracker.isLive()) return false;
    const d = player.duration();
    if (!isFinite(d) || d <= 0) return false;
    if (typeof player.hasStarted === 'function' && !player.hasStarted()) return false;
    try { return canSeek() !== false; } catch (_) { return false; }
  }

  function showRipple(side, total) {
    const r = ripples[side];
    r.label.textContent = side === 'back' ? `« ${total}s` : `${total}s »`;
    r.el.classList.remove('vjs-dtap-show');
    // Restart the fade so a streak pulses on every added step.
    void r.el.offsetWidth;
    r.el.classList.add('vjs-dtap-show');
    clearTimeout(r.timer);
    r.timer = setTimeout(() => r.el.classList.remove('vjs-dtap-show'), STREAK_MS);
    const other = ripples[side === 'back' ? 'forward' : 'back'];
    clearTimeout(other.timer);
    other.el.classList.remove('vjs-dtap-show');
  }

  function skip(side) {
    const d = player.duration();
    const at = player.currentTime();
    if (!isFinite(at)) return false;
    // Stop just short of the end, so a forward skip does not land on "ended" and
    // trip the replay screen when the viewer only wanted to get closer to it.
    const to = side === 'back'
      ? Math.max(0, at - step)
      : Math.min(Math.max(0, d - 0.25), at + step);
    if (to === at) return false;
    player.currentTime(to);
    return true;
  }

  function onDown(e) {
    if (e.pointerType === 'mouse') return;
    down = { x: e.clientX, y: e.clientY, at: now() };
  }

  function onUp(e) {
    if (e.pointerType === 'mouse' || !down) return;
    const press = down;
    down = null;
    const onPicture = e.target === root || (e.target && e.target.closest && e.target.closest(PICTURE));
    if (!onPicture) { lastTap = null; return; }
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > MAX_MOVE_PX) { lastTap = null; return; }
    const t = now();
    if (t - press.at > MAX_PRESS_MS) { lastTap = null; return; }

    const side = sideOf(e.clientX);
    if (!side) { lastTap = null; streak = null; return; }

    // A tap that continues a running streak on the same side adds another step.
    if (streak && streak.side === side && t - streak.at <= STREAK_MS) {
      if (!seekable() || !skip(side)) return;
      streak.total += step;
      streak.at = t;
      swallowDblclickUntil = t + DOUBLE_TAP_MS * 2;
      showRipple(side, streak.total);
      lastTap = null;
      return;
    }

    if (lastTap && lastTap.side === side && t - lastTap.at <= DOUBLE_TAP_MS
      && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= MAX_MOVE_PX * 3) {
      lastTap = null;
      if (!seekable() || !skip(side)) return;
      streak = { side, total: step, at: t };
      swallowDblclickUntil = t + DOUBLE_TAP_MS * 2;
      showRipple(side, step);
      return;
    }

    streak = null;
    lastTap = { side, at: t, x: e.clientX, y: e.clientY };
  }

  /* Some mobile browsers turn the two taps into a dblclick as well, and video.js
   * answers a dblclick on the picture with fullscreen. Capture phase on the player
   * root is the way down to the tech element, so stopping it here gets there first. */
  function onDblclick(e) {
    if (now() <= swallowDblclickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onCancel() { down = null; }

  root.addEventListener('pointerdown', onDown, true);
  root.addEventListener('pointerup', onUp, true);
  root.addEventListener('pointercancel', onCancel, true);
  root.addEventListener('dblclick', onDblclick, true);

  return {
    destroy() {
      root.removeEventListener('pointerdown', onDown, true);
      root.removeEventListener('pointerup', onUp, true);
      root.removeEventListener('pointercancel', onCancel, true);
      root.removeEventListener('dblclick', onDblclick, true);
      Object.values(ripples).forEach((r) => { clearTimeout(r.timer); r.el.remove(); });
    },
  };
}
