import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakePlayer, setRect } from './_helpers/fakePlayer.js';
import { createDoubleTapSeek, DOUBLE_TAP_MS, STREAK_MS } from '../../../src/doubleTapSeek.js';

let player;
let video;
let dts;

// A 600px wide player: left third ends at 210px, right third starts at 390px.
const LEFT = 60;
const MIDDLE = 300;
const RIGHT = 540;

function pointer(target, type, { clientX = 0, clientY = 100, pointerType = 'touch' } = {}) {
  const ev = new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  target.dispatchEvent(ev);
  return ev;
}

function tap(x, { target = video, pointerType = 'touch', hold = 50, moveTo } = {}) {
  pointer(target, 'pointerdown', { clientX: x, pointerType });
  vi.advanceTimersByTime(hold);
  pointer(target, 'pointerup', { clientX: moveTo ?? x, pointerType });
}

function doubleTap(x, opts) {
  tap(x, opts);
  vi.advanceTimersByTime(100);
  tap(x, opts);
}

const ripple = (side) => player.el().querySelector(`.vjs-dtap-${side}`);
const shown = (side) => ripple(side).classList.contains('vjs-dtap-show');
const label = (side) => ripple(side).querySelector('.vjs-dtap-label').textContent;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  document.body.innerHTML = '';
  player = createFakePlayer({ currentTime: 50, duration: 200, paused: false });
  player.currentTime.mockImplementation((t) => {
    if (t === undefined) return player.state.currentTime;
    player.state.currentTime = t;
    return undefined;
  });
  video = document.createElement('video');
  video.className = 'vjs-tech';
  player.el().insertBefore(video, player.el().firstChild);
  setRect(player.el(), { left: 0, width: 600, height: 340 });
  dts = createDoubleTapSeek(player);
});

afterEach(() => {
  dts.destroy();
  vi.useRealTimers();
});

describe('double tap', () => {
  it('on the right skips 10s forward and shows the ripple', () => {
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(60);
    expect(shown('forward')).toBe(true);
    expect(label('forward')).toBe('10s »');
    expect(shown('back')).toBe(false);
  });

  it('on the left skips 10s back', () => {
    doubleTap(LEFT);
    expect(player.state.currentTime).toBe(40);
    expect(shown('back')).toBe(true);
    expect(label('back')).toBe('« 10s');
  });

  it('in the middle does nothing', () => {
    doubleTap(MIDDLE);
    expect(player.state.currentTime).toBe(50);
    expect(shown('back') || shown('forward')).toBe(false);
  });

  it('a single tap does nothing', () => {
    tap(RIGHT);
    vi.advanceTimersByTime(DOUBLE_TAP_MS + 50);
    expect(player.state.currentTime).toBe(50);
  });

  it('two taps too far apart in time are not a double tap', () => {
    tap(RIGHT);
    vi.advanceTimersByTime(DOUBLE_TAP_MS + 50);
    tap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('one tap on each side is not a double tap', () => {
    tap(LEFT);
    vi.advanceTimersByTime(100);
    tap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('ignores the mouse, where a double click stays fullscreen', () => {
    doubleTap(RIGHT, { pointerType: 'mouse' });
    expect(player.state.currentTime).toBe(50);
  });

  it('works with a pen', () => {
    doubleTap(RIGHT, { pointerType: 'pen' });
    expect(player.state.currentTime).toBe(60);
  });

  it('ignores a swipe and a long press', () => {
    tap(RIGHT, { moveTo: RIGHT - 80 });
    vi.advanceTimersByTime(100);
    tap(RIGHT, { moveTo: RIGHT - 80 });
    expect(player.state.currentTime).toBe(50);

    tap(RIGHT, { hold: 600 });
    vi.advanceTimersByTime(100);
    tap(RIGHT, { hold: 600 });
    expect(player.state.currentTime).toBe(50);
  });

  it('a cancelled press is forgotten', () => {
    tap(RIGHT);
    vi.advanceTimersByTime(100);
    pointer(video, 'pointerdown', { clientX: RIGHT });
    pointer(video, 'pointercancel', { clientX: RIGHT });
    pointer(video, 'pointerup', { clientX: RIGHT });
    expect(player.state.currentTime).toBe(50);
  });

  it('only counts taps on the picture, not on controls or overlays drawn over it', () => {
    const btn = document.createElement('button');
    player.el().appendChild(btn);
    doubleTap(RIGHT, { target: btn });
    expect(player.state.currentTime).toBe(50);

    const banner = document.createElement('div');
    banner.className = 'vjs-banner-click';
    player.el().appendChild(banner);
    doubleTap(RIGHT, { target: banner });
    expect(player.state.currentTime).toBe(50);

    // The bare player root (letterbox area) is picture too.
    doubleTap(RIGHT, { target: player.el() });
    expect(player.state.currentTime).toBe(60);
  });
});

describe('streak', () => {
  it('further single taps on the same side keep adding 10s', () => {
    doubleTap(RIGHT);
    vi.advanceTimersByTime(200);
    tap(RIGHT);
    expect(player.state.currentTime).toBe(70);
    expect(label('forward')).toBe('20s »');
    vi.advanceTimersByTime(200);
    tap(RIGHT);
    expect(player.state.currentTime).toBe(80);
    expect(label('forward')).toBe('30s »');
  });

  it('ends after the streak window, and the ripple fades', () => {
    doubleTap(RIGHT);
    vi.advanceTimersByTime(STREAK_MS + 100);
    expect(shown('forward')).toBe(false);
    tap(RIGHT);
    expect(player.state.currentTime).toBe(60);
  });

  it('a tap on the other side ends it', () => {
    doubleTap(RIGHT);
    vi.advanceTimersByTime(100);
    tap(LEFT);
    expect(player.state.currentTime).toBe(60);
    vi.advanceTimersByTime(100);
    tap(LEFT);
    expect(player.state.currentTime).toBe(50);
    expect(shown('back')).toBe(true);
    expect(shown('forward')).toBe(false);
  });
});

describe('limits', () => {
  it('back never goes below 0', () => {
    player.state.currentTime = 4;
    doubleTap(LEFT);
    expect(player.state.currentTime).toBe(0);
  });

  it('forward stops just short of the end instead of ending the video', () => {
    player.state.currentTime = 195;
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(199.75);
  });

  it('does nothing already at the start, and shows no ripple', () => {
    player.state.currentTime = 0;
    doubleTap(LEFT);
    expect(player.currentTime).not.toHaveBeenCalledWith(0);
    expect(shown('back')).toBe(false);
  });

  it('does nothing on a live stream or without a duration', () => {
    player.liveTracker = { isLive: () => true };
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
    delete player.liveTracker;

    player.state.duration = Infinity;
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('does nothing before playback has started', () => {
    player.state.hasStarted = false;
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('asks canSeek first, so a running ad cannot be skipped', () => {
    dts.destroy();
    const canSeek = vi.fn(() => false);
    dts = createDoubleTapSeek(player, { canSeek });
    doubleTap(RIGHT);
    expect(canSeek).toHaveBeenCalled();
    expect(player.state.currentTime).toBe(50);
    expect(shown('forward')).toBe(false);
  });

  it('treats a throwing canSeek as no', () => {
    dts.destroy();
    dts = createDoubleTapSeek(player, { canSeek: () => { throw new Error('x'); } });
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('a zero-width player has no sides', () => {
    setRect(player.el(), { left: 0, width: 0, height: 0 });
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
  });

  it('honours a custom step', () => {
    dts.destroy();
    dts = createDoubleTapSeek(player, { step: 5 });
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(55);
    expect(label('forward')).toBe('5s »');
  });
});

describe('dblclick', () => {
  it('is swallowed right after a double tap, so video.js does not go fullscreen', () => {
    const seen = vi.fn();
    video.addEventListener('dblclick', seen);
    doubleTap(RIGHT);
    const ev = new MouseEvent('dblclick', { bubbles: true, cancelable: true });
    video.dispatchEvent(ev);
    expect(seen).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
  });

  it('passes through otherwise', () => {
    const seen = vi.fn();
    video.addEventListener('dblclick', seen);
    video.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(seen).toHaveBeenCalled();
  });
});

describe('destroy', () => {
  it('removes the ripples and stops listening', () => {
    dts.destroy();
    expect(ripple('forward')).toBeNull();
    doubleTap(RIGHT);
    expect(player.state.currentTime).toBe(50);
    dts = { destroy() {} };
  });
});
