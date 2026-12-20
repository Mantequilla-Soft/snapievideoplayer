// 3Speak Pro perk: a Pro creator's video (`ownerPro: true` from the API) plays
// without the 3Speak logo (main.js applyOwnerBranding).
import './_helpers/mocks.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { boot, cleanup, flush, hub, videoFixture } from './_helpers/boot.js';

afterEach(() => cleanup());

const marks = () => [...document.querySelectorAll('.player-logo, .header-logo')];
const withHeader = { setup: () => document.body.insertAdjacentHTML('afterbegin', '<div class="header-logo"><img alt=""></div>') };

describe('a Pro owner\'s video', () => {
  it('hides the corner logos and the header logo', async () => {
    await boot({ ...withHeader, video: videoFixture({ ownerPro: true }) });
    expect(document.body.classList.contains('owner-pro')).toBe(true);
    expect(marks()).toHaveLength(3);
    for (const el of marks()) expect(el.hidden).toBe(true);
  });

  it('pause, activity and idling never fade a logo back in', async () => {
    const { player } = await boot({ video: videoFixture({ ownerPro: true }) });
    player.s.paused = true;
    player.trigger('pause');
    player.s.paused = false;
    player.trigger('useractive');
    player.s.userActive = false;
    player.trigger('userinactive');
    for (const el of marks()) {
      expect(el.style.opacity).toBe('');
      expect(el.hidden).toBe(true);
    }
  });

  it('is decided before the page stops resolving, so the logo never shows first', async () => {
    const seen = [];
    const observer = new MutationObserver((records) => seen.push(...records));
    await boot({
      setup: () => {
        document.body.classList.add('is-resolving');
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
      },
      video: videoFixture({ ownerPro: true }),
    });
    seen.push(...observer.takeRecords());
    observer.disconnect();
    const stopped = seen.filter((r) => /\bis-resolving\b/.test(r.oldValue || '')).at(-1);
    expect(document.body.classList.contains('is-resolving')).toBe(false);
    expect(stopped.oldValue).toMatch(/\bowner-pro\b/);
  });

  it('keeps everything else: the player, its controls and the tip button', async () => {
    const { player } = await boot({ video: videoFixture({ ownerPro: true }) });
    expect(hub.videojsCalls[0].options.controls).toBe(true);
    expect(player.src).toHaveBeenCalled();
    expect(hub.tip).toHaveBeenCalledWith(player, expect.objectContaining({ ownerPro: true }));
  });

  it('a notice card for it shows the message without the 3Speak logo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await boot({
      setup: (h) => { h.tip = vi.fn(() => { throw new Error('Could not load the video'); }); },
      video: videoFixture({ ownerPro: true }),
    });
    const card = document.querySelector('.player-message');
    expect(card.querySelector('span').textContent).toBe('Could not load the video');
    expect(card.querySelector('img')).toBeNull();
  });
});

describe('any other video', () => {
  it.each([
    ['ownerPro false', { ownerPro: false }],
    ['no ownerPro field', {}],
    ['a value that is not exactly true', { ownerPro: 'true' }],
  ])('%s keeps the logos and their fade', async (_label, over) => {
    const { player } = await boot({ ...withHeader, video: videoFixture(over) });
    expect(document.body.classList.contains('owner-pro')).toBe(false);
    for (const el of marks()) expect(el.hidden).toBe(false);
    player.s.paused = true;
    player.trigger('pause');
    expect(document.getElementById('logo-top-left').style.opacity).toBe('0.85');
  });

  it('a notice card keeps the 3Speak logo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await boot({ setup: (h) => { h.tip = vi.fn(() => { throw new Error('boom'); }); } });
    expect(document.querySelector('.player-message img').getAttribute('src')).toBe('/assets/legacyLogo3Speaksmall.png');
  });
});

describe('a playlist moves between owners', () => {
  const AUDIO_API = 'https://audio.3speak.tv';
  const LIST = {
    id: 'pl1', owner: 'badadib', name: 'Mixed', audioApi: AUDIO_API,
    items: [
      { v: 'badadib/an-episode', kind: 'audio', audio: 'aud1abcd', title: 'Episode', thumbnail: null, duration: 60, ownerPro: true },
      { v: 'ashenadib/two', title: 'Two', thumbnail: null, duration: 20 },
    ],
  };
  const watchRoute = (url) => (String(url).includes('badadib/pl1')
    ? { status: 404, body: { error: 'Video not found', videoPlaylist: 'badadib/pl1' } }
    : { body: videoFixture({ owner: 'ashenadib', permlink: 'two', ownerPro: false }) });

  it('a Pro owner\'s audio item plays without the logo; the next creator\'s video gets it back', async () => {
    const { player } = await boot({
      url: '/watch?v=badadib/pl1&mode=iframe',
      routes: {
        '/api/watch': watchRoute,
        '/api/playlist': { body: LIST },
        [`${AUDIO_API}/api/audio`]: { body: { format: 'm4a', audio_cid: 'Qmaudio', audioUrl: 'https://gw.test/ipfs/Qmaudio' } },
        [`${AUDIO_API}/api/audio/play-start`]: { body: { sid: 's1', token: 't1', beatSeconds: 3 } },
        'https://checker.3speak.tv/audio/listen/start': { body: { sid: 'l1', token: 'lt1', beatSeconds: 10 } },
      },
    });
    expect(player.audioPosterMode()).toBe(true);
    expect(document.body.classList.contains('owner-pro')).toBe(true);
    for (const el of marks()) expect(el.hidden).toBe(true);

    player.s.ended = true;
    player.trigger('ended');
    await flush(40);
    expect(player.audioPosterMode()).toBe(false);
    expect(document.body.classList.contains('owner-pro')).toBe(false);
    for (const el of marks()) expect(el.hidden).toBe(false);
  });
});
