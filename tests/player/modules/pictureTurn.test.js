// The creator's turn of the picture (src/pictureTurn.js).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createPictureTurn } from '../../../src/pictureTurn.js';

let box;
let spot;
let onChange;
let resized;
let observed;
let turn;
let frames;

const size = (w, h) => {
  Object.defineProperty(box, 'clientWidth', { configurable: true, value: w });
  Object.defineProperty(box, 'clientHeight', { configurable: true, value: h });
};
const css = (name) => box.style.getPropertyValue(name);
const turned = () => box.classList.contains('vjs-picture-turned');
const frame = () => { const f = frames; frames = []; f.forEach((cb) => cb()); };

beforeEach(() => {
  box = document.createElement('div');
  size(800, 450);
  spot = false;
  frames = [];
  onChange = vi.fn();
  observed = { disconnect: vi.fn() };
  vi.stubGlobal('ResizeObserver', class { constructor(cb) { resized = cb; } observe() {} disconnect() { observed.disconnect(); } });
  vi.stubGlobal('requestAnimationFrame', (cb) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => { frames = []; });
  turn = createPictureTurn({ box, inSpot: () => spot, onChange });
});
afterEach(() => { turn.destroy(); vi.unstubAllGlobals(); });

describe('createPictureTurn', () => {
  it('a quarter turn lays the picture out with the sides swapped', () => {
    turn.set(270);
    expect(turned()).toBe(true);
    expect([css('--turn'), css('--turn-w'), css('--turn-h')]).toEqual(['270deg', '450px', '800px']);
    expect(turn.quarter).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('upside down keeps the sides', () => {
    turn.set(180);
    expect([css('--turn'), css('--turn-w'), css('--turn-h')]).toEqual(['180deg', '800px', '450px']);
    expect(turn.quarter).toBe(false);
  });

  it('follows the player when it changes size', () => {
    turn.set(90);
    size(1600, 900);
    resized();
    expect([css('--turn-w'), css('--turn-h')]).toEqual(['900px', '1600px']);
  });

  it.each([0, 45, '90', undefined, NaN, 360])('%p turns nothing', (v) => {
    turn.set(v);
    expect(turned()).toBe(false);
    expect(turn.rotation).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('the next video starts upright', () => {
    turn.set(90);
    turn.set(0);
    expect(turned()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('a sponsor spot is never turned, and the video turns again after it', () => {
    let playing = true;
    turn.set(90);
    turn.follow(() => playing);
    turn.follow(() => playing); // one loop, however often it is asked for
    expect(frames).toHaveLength(1);
    spot = true;
    frame();
    expect(turned()).toBe(false);
    expect(turn.rotation).toBe(90);
    spot = false;
    frame();
    expect(turned()).toBe(true);
    playing = false;
    frame();
    expect(frames).toHaveLength(0);
  });

  it('an upright video has nothing to follow', () => {
    turn.follow(() => true);
    expect(frames).toHaveLength(0);
  });

  it('stops watching when destroyed', () => {
    turn.set(90);
    turn.follow(() => true);
    turn.destroy();
    expect(frames).toHaveLength(0);
    expect(observed.disconnect).toHaveBeenCalled();
  });
});
