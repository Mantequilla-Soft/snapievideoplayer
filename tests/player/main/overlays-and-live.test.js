import './_helpers/mocks.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { boot, cleanup, calls, hub, videoFixture } from './_helpers/boot.js';

afterEach(() => cleanup());

const card = () => document.querySelector('.player-message');
const state = () => document.getElementById('player-state').textContent;
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('error card', () => {
  it('no ?v= shows the usage hint and never builds a player', async () => {
    const { fetch } = await boot({ url: '/embed?mode=iframe' });
    expect(hub.videojsCalls).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    const box = card();
    expect(box.textContent).toContain('No video specified');
    expect(box.style.position).toBe('fixed');
    expect(box.querySelector('img').getAttribute('src')).toBe('/assets/legacyLogo3Speaksmall.png');
    // Only the message line, no debug sub-line.
    expect(box.querySelectorAll('span')).toHaveLength(1);
    const video = document.getElementById('snapie-player');
    expect(video.hasAttribute('controls')).toBe(false);
    expect(video.classList.contains('video-js')).toBe(false);
    expect(video.style.display).toBe('none');
    expect(document.querySelectorAll('.player-wrapper .player-logo')).toHaveLength(0);
    expect(document.querySelector('.player-wrapper').style.background).toBe('rgb(0, 0, 0)');
    expect(state()).toBe('Error');
  });

  it('a missing video that is no stream says so and shows the id', async () => {
    quiet();
    const { fetch } = await boot({ routes: { '/api/embed': { status: 404, body: { error: 'Video not found' } } } });
    expect(calls(fetch, '/api/stream')[0][0]).toBe('/api/stream?v=badadib%2Fxyz');
    const spans = card().querySelectorAll('span');
    expect(spans[0].textContent).toBe('Video not found');
    expect(spans[1].textContent).toBe('badadib/xyz');
    expect(hub.videojsCalls).toHaveLength(0);
  });

  it('the server error text is shown when there is one', async () => {
    quiet();
    await boot({ routes: { '/api/embed': { status: 404, body: { error: 'Video is still processing', status: 'encoding' } } } });
    expect(card().querySelector('span').textContent).toBe('Video is still processing');
  });

  it('an error body without a message falls back to a generic one', async () => {
    quiet();
    await boot({ routes: { '/api/embed': { status: 500, body: {} } } });
    expect(card().querySelector('span').textContent).toBe('Failed to fetch video');
  });

  it('a network failure, a broken stream probe and an unreadable probe body all end on the card', async () => {
    quiet();
    await boot({ routes: { '/api/embed': new Error('Failed to fetch'), '/api/stream': new Error('offline') } });
    expect(card().querySelector('span').textContent).toBe('Failed to fetch');
    await boot({ routes: { '/api/embed': { status: 404, body: { error: 'Video not found' } }, '/api/stream': { status: 502, body: '<html>' } } });
    expect(card().querySelector('span').textContent).toBe('Video not found');
  });

  it('a second card replaces the first', async () => {
    quiet();
    await boot({ url: '/embed' });
    expect(document.querySelectorAll('.player-message')).toHaveLength(1);
  });

  it('a non-JSON error response (e.g. an nginx 502 page) shows "Failed to fetch video", not a JSON parse error', async () => {
    quiet();
    await boot({ routes: { '/api/embed': { status: 502, body: '<html>Bad gateway</html>' } } });
    expect(card().querySelector('span').textContent).toBe('Failed to fetch video');
  });
});

describe('ended or live streams behind a video id', () => {
  it('an ended stream post says the stream has ended', async () => {
    quiet();
    await boot({ routes: {
      '/api/embed': { status: 404, body: { error: 'Video not found' } },
      '/api/stream': { status: 404, body: { found: false, endedStream: true } },
    } });
    const spans = card().querySelectorAll('span');
    expect(spans[0].textContent).toBe('This stream has already ended');
    expect(spans[1].textContent).toBe('badadib/xyz');
    expect(state()).toBe('Ended');
  });

  it('an owner/room id that is live opens the live viewer instead of Video.js', async () => {
    quiet();
    await boot({
      url: '/embed?v=badadib/room1&mute=1',
      routes: {
        '/api/embed': { status: 404, body: { error: 'Video not found' } },
        '/api/stream': { body: { found: true, roomName: 'room1', api: 'https://hangout.3speak.tv/api', lk: 'wss://lk', host: 'badadib', watermark: 1 } },
      },
    });
    expect(hub.live).toHaveBeenCalledWith({
      roomName: 'room1', apiBase: 'https://hangout.3speak.tv/api', lkUrl: 'wss://lk',
      host: 'badadib', watermark: true, muted: true,
    });
    expect(hub.videojsCalls).toHaveLength(0);
    expect(card()).toBeNull();
  });

  it('a live viewer that fails to start shows its message', async () => {
    quiet();
    await boot({
      setup: (h) => { h.live = vi.fn(async () => { throw new Error('Room is full'); }); },
      routes: {
        '/api/embed': { status: 404, body: { error: 'Video not found' } },
        '/api/stream': { body: { found: true, roomName: 'r' } },
      },
    });
    expect(card().querySelector('span').textContent).toBe('Room is full');
    expect(state()).toBe('Ended');
  });

  it('a failure without a message gets the default text', async () => {
    quiet();
    await boot({
      setup: (h) => { h.live = vi.fn(async () => { throw new Error(''); }); },
      routes: {
        '/api/embed': { status: 404, body: { error: 'x' } },
        '/api/stream': { body: { found: true, roomName: 'r' } },
      },
    });
    expect(card().querySelector('span').textContent).toBe('Could not start the live session');
  });
});

describe('slash-less ids are streams', () => {
  it('resolves the room and opens the live viewer, skipping the video API', async () => {
    const { fetch } = await boot({
      url: '/embed?v=myroom',
      routes: { '/api/stream': { body: { found: true, roomName: 'myroom', api: 'a', lk: 'l', host: 'badadib' } } },
    });
    expect(calls(fetch, '/api/stream')[0][0]).toBe('/api/stream?v=myroom');
    expect(calls(fetch, '/api/embed')).toHaveLength(0);
    expect(hub.live).toHaveBeenCalledWith({ roomName: 'myroom', apiBase: 'a', lkUrl: 'l', host: 'badadib', watermark: false, muted: false });
    expect(hub.videojsCalls).toHaveLength(0);
  });

  it('an unknown room has ended', async () => {
    await boot({ url: '/embed?v=myroom' });
    const spans = card().querySelectorAll('span');
    expect(spans[0].textContent).toBe('This stream has already ended');
    expect(spans).toHaveLength(1);
  });

  it('a live start failure is shown', async () => {
    await boot({
      url: '/embed?v=myroom',
      setup: (h) => { h.live = vi.fn(async () => { throw new Error('LiveKit down'); }); },
      routes: { '/api/stream': { body: { found: true, roomName: 'myroom' } } },
    });
    expect(card().querySelector('span').textContent).toBe('LiveKit down');
  });

  it('or the default text', async () => {
    await boot({
      url: '/embed?v=myroom',
      setup: (h) => { h.live = vi.fn(async () => { throw new Error(''); }); },
      routes: { '/api/stream': { body: { found: true, roomName: 'myroom' } } },
    });
    expect(card().querySelector('span').textContent).toBe('Could not start the live session');
  });
});

describe('?live= branch', () => {
  it('goes straight to the live viewer with the overrides', async () => {
    const { fetch } = await boot({ url: '/embed?live=room9&api=https://h.example/api&lk=wss://lk.example&mute=yes&mode=iframe&layout=mobile&noscroll=true&debug=1' });
    expect(hub.live).toHaveBeenCalledWith({ roomName: 'room9', apiBase: 'https://h.example/api', lkUrl: 'wss://lk.example', muted: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(hub.videojsCalls).toHaveLength(0);
    expect(document.body.classList.contains('iframe-mode')).toBe(true);
    expect(document.documentElement.classList.contains('iframe-mode')).toBe(true);
    expect(document.body.classList.contains('layout-mobile')).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('?room= is an alias and adds no classes by default', async () => {
    await boot({ url: '/embed?room=room9' });
    expect(hub.live).toHaveBeenCalledWith({ roomName: 'room9', apiBase: null, lkUrl: null, muted: false });
    expect(document.body.className).toBe('');
    expect(document.body.style.overflow).toBe('');
  });

  it('a failure shows the error card', async () => {
    await boot({ url: '/embed?live=room9', setup: (h) => { h.live = vi.fn(async () => { throw new Error('No such room'); }); } });
    expect(card().querySelector('span').textContent).toBe('No such room');
    expect(state()).toBe('Error');
    await boot({ url: '/embed?live=room9', setup: (h) => { h.live = vi.fn(async () => { throw null; }); } });
    expect(card().querySelector('span').textContent).toBe('Could not start the live session');
  });
});

describe('an audio or audio playlist behind a video id', () => {
  const LIST = 'https://audio.3speak.tv/play?list=0123456789abcdef0123456789abcdef';
  const VIA = '/watch?v=badadib/0123456789abcdef0123456789abcdef';
  const audioRoute = { '/api/watch': { status: 404, body: { error: 'Video not found', audioEmbed: LIST } } };

  // jsdom cannot navigate (it prints "Not implemented: navigation"), so record the
  // audio player URL the page builds for location.replace().
  function watchNavigation() {
    const built = [];
    const Real = URL;
    vi.stubGlobal('URL', class extends Real {
      constructor(...a) { super(...a); if (this.host === 'audio.3speak.tv') built.push(this); }
    });
    quiet();
    return { target: () => built.at(-1)?.toString() };
  }

  it('hands the frame to the audio player in its embed look, no video player, no stream probe', async () => {
    const nav = watchNavigation();
    const { fetch } = await boot({ url: `${VIA}&mode=iframe`, routes: audioRoute });
    expect(nav.target()).toBe(`${LIST}&iframe=1`);
    expect(hub.videojsCalls).toHaveLength(0);
    expect(calls(fetch, '/api/stream')).toHaveLength(0);
    expect(card()).toBeNull();
  });

  it('opened directly (not framed, no mode=iframe) it keeps the audio player page look', async () => {
    const nav = watchNavigation();
    vi.stubGlobal('parent', window);
    await boot({ url: VIA, iframe: false, routes: audioRoute });
    expect(nav.target()).toBe(LIST);
  });
});

describe('the resolving spinner (body.is-resolving from index.html)', () => {
  const resolving = () => document.body.classList.contains('is-resolving');
  const startResolving = { setup: () => document.body.classList.add('is-resolving') };

  it('ends when Video.js takes over a video', async () => {
    await boot({ ...startResolving });
    expect(hub.videojsCalls.length).toBeGreaterThan(0);
    expect(resolving()).toBe(false);
  });

  it('ends when a message replaces the player', async () => {
    quiet();
    await boot({ ...startResolving, routes: { '/api/embed': { status: 404, body: { error: 'Video not found' } } } });
    expect(card()).not.toBeNull();
    expect(resolving()).toBe(false);
  });

  it('stays through an audio hand-off, until the audio player has loaded', async () => {
    quiet();
    await boot({ ...startResolving, url: '/watch?v=badadib/0123456789abcdef0123456789abcdef&mode=iframe',
      routes: { '/api/watch': { status: 404, body: { error: 'Video not found', audioEmbed: 'https://audio.3speak.tv/play?a=x' } } } });
    expect(resolving()).toBe(true);
    expect(card()).toBeNull();
  });
});

describe('a playlist of videos behind a video id', () => {
  const LIST = {
    id: 'pl1', owner: 'badadib', name: 'My videos',
    items: [
      { v: 'badadib/one', title: 'One', thumbnail: null, duration: 10 },
      { v: 'badadib/two', title: 'Two', thumbnail: null, duration: 20 },
    ],
  };
  const watchRoute = (url) => (String(url).includes('badadib/pl1')
    ? { status: 404, body: { error: 'Video not found', videoPlaylist: 'badadib/pl1' } }
    : { body: videoFixture({ permlink: String(url).split('/').pop().split('&')[0] }) });

  it('plays the first video with the playlist controls, then the next one when it ends', async () => {
    const { fetch, player } = await boot({
      url: '/watch?v=badadib/pl1&mode=iframe',
      routes: { '/api/watch': watchRoute, '/api/playlist': { body: LIST } },
    });
    expect(calls(fetch, '/api/playlist')[0][0]).toBe('/api/playlist?v=badadib/pl1');
    expect(calls(fetch, '/api/watch').map(([u]) => u)).toEqual(['/api/watch?v=badadib/pl1', '/api/watch?v=badadib/one']);
    expect(hub.videojsCalls.length).toBeGreaterThan(0);
    expect(player.el().querySelector('.vjs-playlist-next')).not.toBeNull();
    expect(calls(fetch, '/api/stream')).toHaveLength(0);

    player.hasIncrementedView = true;
    player.hasStartedWatchSession = true;
    const srcCalls = player.src.mock.calls.length;
    player.trigger('ended');
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(calls(fetch, '/api/watch').at(-1)[0]).toBe('/api/watch?v=badadib/two');
    expect(player.src.mock.calls.length).toBeGreaterThan(srcCalls);
    expect(player.hasIncrementedView).toBe(false);
    expect(player.hasStartedWatchSession).toBe(false);
    expect(player.el().querySelector('.vjs-playlist-pos').textContent).toBe('2 / 2');
  });
  it('a quality left out after a decode error in one video is allowed again in the next', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { fetch, player } = await boot({
      url: '/watch?v=badadib/pl1&mode=iframe',
      routes: { '/api/watch': watchRoute, '/api/playlist': { body: LIST } },
    });
    const pl = (height, bandwidth) => ({ attributes: { RESOLUTION: { height }, BANDWIDTH: bandwidth } });
    const playing720 = () => {
      const playlists = [pl(1080, 6500000), pl(720, 3500000), pl(480, 1800000)];
      player.techObj.vhs = {
        playlists: { main: { playlists }, media: () => playlists[1] },
        selectPlaylist: () => playlists.find((p) => !p.disabled),
      };
      return playlists;
    };
    playing720();
    player.s.error = { code: 3, message: 'decode' };
    player.trigger('error');
    expect(state()).toBe('Retrying in another quality...');

    player.trigger('ended');
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(calls(fetch, '/api/watch').at(-1)[0]).toBe('/api/watch?v=badadib/two');

    const next = playing720();
    player.trigger('loadstart');
    player.techObj.vhs.selectPlaylist();
    expect(next.map((p) => !!p.disabled)).toEqual([false, false, false]);
    player.trigger('error');
    expect(state()).toBe('Retrying in another quality...');
  });

  it('a mixed playlist starting with an audio plays it with its cover, counts a listen not a view, then the video', async () => {
    const AUDIO_API = 'https://audio.3speak.tv';
    const MIXED = {
      ...LIST, audioApi: AUDIO_API,
      items: [
        { v: 'badadib/an-episode', kind: 'audio', audio: 'aud1abcd', title: 'Episode', thumbnail: 'https://img.test/cover.jpg', duration: 60 },
        { v: 'badadib/two', title: 'Two', thumbnail: null, duration: 20 },
      ],
    };
    const { fetch, player } = await boot({
      url: '/watch?v=badadib/pl1&mode=iframe',
      routes: {
        '/api/watch': watchRoute,
        '/api/playlist': { body: MIXED },
        [`${AUDIO_API}/api/audio`]: { body: { format: 'm4a', audio_cid: 'Qmaudio', audioUrl: 'https://gw.test/ipfs/Qmaudio' } },
        [`${AUDIO_API}/api/audio/play-start`]: { body: { sid: 's1', token: 't1', beatSeconds: 3 } },
        'https://checker.3speak.tv/audio/listen/start': { body: { sid: 'l1', token: 'lt1', beatSeconds: 10 } },
      },
    });
    // Only the playlist id went to /api/watch: the audio is no video.
    expect(calls(fetch, '/api/watch').map(([u]) => u)).toEqual(['/api/watch?v=badadib/pl1']);
    expect(calls(fetch, `${AUDIO_API}/api/audio`)[0][0]).toBe(`${AUDIO_API}/api/audio?a=aud1abcd`);
    expect(player.src).toHaveBeenLastCalledWith({ src: 'https://gw.test/ipfs/Qmaudio', type: 'audio/mp4' });
    expect(player.poster).toHaveBeenLastCalledWith('https://img.test/cover.jpg');
    expect(player.audioPosterMode()).toBe(true);
    expect(player.el().classList.contains('vjs-playlist-audio')).toBe(true);
    expect(player.el().querySelector('.vjs-playlist-card.is-audio')).not.toBeNull();

    await player.play();
    player.trigger('play');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls(fetch, '/api/view')).toHaveLength(0);
    expect(calls(fetch, '/api/watch/start')).toHaveLength(0);
    expect(JSON.parse(calls(fetch, `${AUDIO_API}/api/audio/play-start`)[0][1].body)).toEqual({ permlink: 'aud1abcd' });
    expect(calls(fetch, 'https://checker.3speak.tv/audio/listen/start')).toHaveLength(1);

    player.s.ended = true;
    player.trigger('ended');
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(calls(fetch, '/api/watch').at(-1)[0]).toBe('/api/watch?v=badadib/two');
    expect(player.audioPosterMode()).toBe(false);
    expect(player.el().classList.contains('vjs-playlist-audio')).toBe(false);
    expect(player.el().querySelector('.vjs-playlist-pos').textContent).toBe('2 / 2');
  });
});
