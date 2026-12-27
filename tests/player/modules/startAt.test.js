import { describe, it, expect } from 'vitest';
import { splitStart } from '../../../src/startAt.js';

describe('splitStart', () => {
  it.each([
    ['badadib/xyz', null, { video: 'badadib/xyz', start: 0 }],
    ['badadib/xyz', '59', { video: 'badadib/xyz', start: 59 }],
    ['badadib/xyz', '59s', { video: 'badadib/xyz', start: 59 }],
    ['badadib/my-video-771--t59', null, { video: 'badadib/my-video-771', start: 59 }],
    ['badadib/my-video-771--t0', null, { video: 'badadib/my-video-771', start: 0 }],
    ['badadib/my-video--t59', '12', { video: 'badadib/my-video', start: 12 }],
    // Not a start: left as it is.
    ['badadib/the-t59', null, { video: 'badadib/the-t59', start: 0 }],
    ['badadib/a--time', null, { video: 'badadib/a--time', start: 0 }],
    ['badadib/--t59', null, { video: 'badadib/--t59', start: 0 }],
    ['room--t59', null, { video: 'room--t59', start: 0 }],
    ['badadib/xyz', '-5', { video: 'badadib/xyz', start: 0 }],
    ['badadib/xyz', '1e9', { video: 'badadib/xyz', start: 0 }],
    [null, null, { video: null, start: 0 }],
  ])('v=%s t=%s', (v, t, want) => { expect(splitStart(v, t)).toEqual(want); });
});
