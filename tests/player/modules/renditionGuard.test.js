// Leaving out a quality the browser could not decode (src/renditionGuard.js).
import { describe, it, expect, vi } from 'vitest';
import {
  MAX_DECODE_RETRIES, renditionKey, createRenditionGuard, reloadSources, fallbackUrl,
} from '../../../src/renditionGuard.js';

const pl = (height, bandwidth) => ({ attributes: { RESOLUTION: { width: Math.round(height * 16 / 9), height }, BANDWIDTH: bandwidth } });
const ladder = () => [pl(1080, 6500000), pl(720, 3500000), pl(480, 1800000)];
const keys = (playlists) => playlists.map(renditionKey);

describe('renditionKey', () => {
  it('keys a VHS playlist and a quality level the same way', () => {
    expect(renditionKey(pl(720, 3500000))).toBe('720p@3500000');
    expect(renditionKey({ height: 720, bitrate: 3500000, enabled: true })).toBe('720p@3500000');
  });

  it('copes with half the information', () => {
    expect(renditionKey({ attributes: { BANDWIDTH: 128000 } })).toBe('0p@128000');
    expect(renditionKey({ attributes: { RESOLUTION: { height: 480 } } })).toBe('480p@0');
    expect(renditionKey({ height: 480 })).toBe('480p@0');
    expect(renditionKey({ bitrate: 9 })).toBe('0p@9');
  });

  it('is null when there is nothing to recognise', () => {
    expect(renditionKey(null)).toBeNull();
    expect(renditionKey(undefined)).toBeNull();
    expect(renditionKey({ attributes: {} })).toBeNull();
    expect(renditionKey({ uri: 'x.m3u8' })).toBeNull();
  });
});

describe('createRenditionGuard: exclude', () => {
  it('leaves a quality out while others remain', () => {
    const guard = createRenditionGuard();
    const all = keys(ladder());
    expect(guard.exclude('720p@3500000', all)).toBe(true);
    expect(guard.has('720p@3500000')).toBe(true);
    expect(guard.has('480p@1800000')).toBe(false);
    expect(guard.size).toBe(1);
  });

  it('never leaves out the last quality, a repeat, or an unknown one', () => {
    const guard = createRenditionGuard();
    const all = keys(ladder());
    expect(guard.exclude('720p@3500000', all)).toBe(true);
    expect(guard.exclude('720p@3500000', all)).toBe(false);
    expect(guard.exclude('1080p@6500000', all)).toBe(true);
    expect(guard.exclude('480p@1800000', all)).toBe(false);
    expect(guard.exclude(null, all)).toBe(false);
    expect(guard.exclude('360p@1', undefined)).toBe(false);
    expect(guard.has(null)).toBe(false);
    expect(guard.size).toBe(2);
  });

  it('stops after the retry budget', () => {
    const guard = createRenditionGuard(1);
    const all = keys(ladder());
    expect(guard.exclude('720p@3500000', all)).toBe(true);
    expect(guard.exclude('1080p@6500000', all)).toBe(false);
    expect(MAX_DECODE_RETRIES).toBe(3);
  });

  it('reset allows every quality again and refills the budget', () => {
    const guard = createRenditionGuard(1);
    const all = keys(ladder());
    guard.exclude('720p@3500000', all);
    guard.reset();
    expect(guard.has('720p@3500000')).toBe(false);
    expect(guard.size).toBe(0);
    expect(guard.exclude('720p@3500000', all)).toBe(true);
  });
});

describe('createRenditionGuard: apply and guardSelector', () => {
  it('apply disables exactly the left-out playlists', () => {
    const guard = createRenditionGuard();
    const playlists = ladder();
    guard.exclude('720p@3500000', keys(playlists));
    guard.apply({ playlists });
    expect(playlists.map((p) => !!p.disabled)).toEqual([false, true, false]);
    expect(() => guard.apply(null)).not.toThrow();
    expect(() => guard.apply({})).not.toThrow();
  });

  it('the guarded selector disables left-out playlists before VHS picks', () => {
    const guard = createRenditionGuard();
    const playlists = ladder();
    guard.exclude('720p@3500000', keys(playlists));
    const seen = [];
    const vhs = {
      playlists: { main: { playlists } },
      selectPlaylist: vi.fn(function (arg) {
        seen.push({ self: this, arg, disabled: playlists.map((p) => !!p.disabled) });
        return playlists.find((p) => !p.disabled && p.attributes.BANDWIDTH <= 4e6);
      }),
    };
    const original = vhs.selectPlaylist;
    expect(guard.guardSelector(vhs)).toBe(true);
    expect(vhs.selectPlaylist).not.toBe(original);
    expect(vhs.selectPlaylist('x')).toBe(playlists[2]);
    expect(seen[0]).toEqual({ self: vhs, arg: 'x', disabled: [false, true, false] });
  });

  it('wraps a handler only once and ignores what is not a VHS handler', () => {
    const guard = createRenditionGuard();
    const vhs = { selectPlaylist: () => null };
    expect(guard.guardSelector(vhs)).toBe(true);
    const wrapped = vhs.selectPlaylist;
    expect(guard.guardSelector(vhs)).toBe(false);
    expect(vhs.selectPlaylist).toBe(wrapped);
    expect(vhs.selectPlaylist()).toBeNull();
    expect(guard.guardSelector(null)).toBe(false);
    expect(guard.guardSelector({})).toBe(false);
  });
});

describe('reloadSources', () => {
  const a = { src: 'https://a/m.m3u8', type: 'application/x-mpegURL' };
  const b = { src: 'https://b/m.m3u8', type: 'application/x-mpegURL' };
  const c = { src: 'https://c/m.m3u8', type: 'application/x-mpegURL' };

  it('puts the playing source first and keeps the rest of the chain', () => {
    expect(reloadSources(b, [a, b, c])).toEqual([b, a, c]);
    expect(reloadSources(a, [])).toEqual([a]);
    expect(reloadSources(a, null)).toEqual([a]);
  });

  it('without a playing source it reloads the chain, minus empty entries', () => {
    expect(reloadSources(null, [a, null, { src: '' }, c])).toEqual([a, c]);
    expect(reloadSources({}, undefined)).toEqual([]);
  });
});

describe('fallbackUrl', () => {
  it('takes the first backup that differs from the main URL', () => {
    expect(fallbackUrl({ videoUrl: 'm', videoUrlFallback1: 'm', videoUrlFallback2: 'f2', videoUrlFallback3: 'f3' })).toBe('f2');
    expect(fallbackUrl({ videoUrl: 'm', videoUrlFallback1: 'f1' })).toBe('f1');
  });

  it('still honours a single videoUrlFallback', () => {
    expect(fallbackUrl({ videoUrl: 'm', videoUrlFallback: 'f', videoUrlFallback1: 'f1' })).toBe('f');
  });

  it('is null when every backup is the main URL or nothing is known', () => {
    expect(fallbackUrl({ videoUrl: 'm', videoUrlFallback1: 'm', videoUrlFallback2: 'm', videoUrlFallback3: 'm' })).toBeNull();
    expect(fallbackUrl({ videoUrl: 'm' })).toBeNull();
    expect(fallbackUrl(null)).toBeNull();
  });
});
