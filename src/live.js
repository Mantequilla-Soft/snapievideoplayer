// Live OpenPods playback (WebRTC / LiveKit).
//
// The general 3Speak embed player is HLS/Video.js. A running OpenPods
// standalone session is a WebRTC stream, not a file — the host publishes a
// single client-composited "program" feed to a LiveKit room. This module is
// a self-contained viewer for that feed: it mints an anonymous guest token
// from the hangouts API (open CORS, no auth needed for standalone rooms),
// connects to LiveKit, and attaches the host's track to the existing
// `#snapie-player` <video> element.
//
// Nothing here touches the HLS path — it's only imported when `?live=` is set.
// The one exception is a video PRE-ROLL (livePreroll.js), played on the same
// <video> before the LiveKit connection is made.

import { Room, RoomEvent, Track } from 'livekit-client';
import { playLivePreroll } from './livePreroll.js';
import { mountLiveChat } from './liveChat.js';

// Defaults: the production streaming server (live.3speak.tv), where 3speak.tv
// and preview.3speak.tv stream. An embedder can override per-URL with `?api=`
// and `?lk=`.
const DEFAULT_API = 'https://live.3speak.tv';
const DEFAULT_LK = 'wss://live.3speak.tv';

function el(tag, className, styles) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (styles) Object.assign(node.style, styles);
  return node;
}

// The free-tier 3Speak mark for a stream that came in straight from OBS.
//
// A browser studio burns this logo into its program feed (the SDK's
// drawWatermark). A stream from OBS never passes through that canvas, so for a
// free host the hangouts server marks the room `headless && watermark` and the
// player draws the same mark: the same image (assets/3S_logodark.png, copied
// from the 3speak.tv frontend) and the same geometry as drawWatermark and the
// site's StreamWatermark, i.e. top-left of the PICTURE (inside the letterbox),
// a margin of 16/720 of the frame height, the logo 6% of the frame height, 90%
// opacity. It replaces the small corner logo, and the LIVE badge moves to its
// right so the two never overlap.
const WATERMARK_SRC = '/assets/3S_logodark.png';
const WATERMARK_ASPECT = 1200 / 296;

function addWatermark(wrapper, video, badge) {
  const corner = document.getElementById('logo-top-left');
  if (corner) corner.style.display = 'none';
  const img = el('img', 'live-watermark', {
    position: 'absolute', zIndex: 3, opacity: '0.9', width: 'auto',
    pointerEvents: 'none', userSelect: 'none', display: 'none',
  });
  img.src = WATERMARK_SRC;
  img.alt = '';
  img.draggable = false;
  wrapper.appendChild(img);

  const measure = () => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const box = wrapper.getBoundingClientRect();
    if (!box.width || !box.height) return;
    // Before the first frame, assume the 16:9 frame the wrapper is sized for.
    const scale = vw && vh ? Math.min(box.width / vw, box.height / vh) : 1;
    const fw = vw && vh ? vw * scale : box.width;
    const fh = vw && vh ? vh * scale : box.height;
    const margin = (16 / 720) * fh;
    const left = (box.width - fw) / 2 + margin;
    const top = (box.height - fh) / 2 + margin;
    const height = Math.max(12, Math.round(fh * 0.06));
    Object.assign(img.style, {
      left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, height: `${height}px`, display: 'block',
    });
    // Keep the LIVE badge just right of the mark.
    if (badge) badge.style.left = `${Math.round(left + height * WATERMARK_ASPECT + 8)}px`;
  };
  measure();
  video.addEventListener('loadedmetadata', measure);
  video.addEventListener('resize', measure);
  window.addEventListener('resize', measure);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(wrapper);
}

// Fullscreen for the live view. The player box goes fullscreen, not the bare
// <video>, so the watermark, badge and viewer count come along. iPhone Safari
// cannot fullscreen an element, only a <video> (webkitEnterFullscreen), which
// is the fallback there; with neither, no button. Embeds need `allowfullscreen`
// on the iframe, which the documented snippet carries (EMBEDDING.md).
const FS_ENTER = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>';
const FS_EXIT = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3"/></svg>';

function addFullscreenButton(wrapper, video) {
  const canBox = !!(document.fullscreenEnabled && wrapper.requestFullscreen);
  const canVideo = typeof video.webkitEnterFullscreen === 'function';
  if (!canBox && !canVideo) return null;
  const btn = el('button', 'live-fullscreen', {
    position: 'absolute', right: '12px', bottom: '12px', zIndex: 6,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: '36px', height: '36px', padding: '0', cursor: 'pointer',
    border: '1px solid rgba(255,255,255,0.25)', borderRadius: '8px',
    background: 'rgba(0,0,0,0.55)', color: '#fff',
  });
  btn.type = 'button';
  const sync = () => {
    const on = document.fullscreenElement === wrapper;
    btn.innerHTML = on ? FS_EXIT : FS_ENTER;
    btn.title = on ? 'Exit fullscreen' : 'Fullscreen';
    btn.setAttribute('aria-label', btn.title);
  };
  sync();
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (canBox) {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => { /* already out */ });
      else wrapper.requestFullscreen().catch(() => { /* refused (iframe without allowfullscreen) */ });
    } else {
      try { video.webkitEnterFullscreen(); } catch { /* not while nothing plays */ }
    }
  });
  document.addEventListener('fullscreenchange', sync);
  wrapper.appendChild(btn);
  return btn;
}

export async function initLiveSession({ roomName, apiBase, lkUrl, host = null, watermark, muted = false } = {}) {
  if (!roomName) throw new Error('No live session specified (missing ?live=<room>)');

  const api = (apiBase || DEFAULT_API).replace(/\/$/, '');
  const lk = lkUrl || DEFAULT_LK;

  const wrapper = document.querySelector('.player-wrapper');
  const video = document.getElementById('snapie-player');
  if (!wrapper || !video) throw new Error('Player container missing');
  document.body.classList.remove('is-resolving'); // the live viewer takes the frame (main.js doneResolving)

  // Establish a reliable 16:9 frame ourselves. The composited OpenPods program
  // is 16:9, and we never init Video.js on this path — so we override whatever
  // sizing the embed mode uses (iframe mode has min-height:0; layout modes use
  // padding-bottom aimed at Video.js's absolutely-positioned tech) and give the
  // wrapper a real box the video + overlays can fill.
  Object.assign(wrapper.style, {
    position: 'relative',
    width: '100%',
    height: 'auto',
    aspectRatio: '16 / 9',
    paddingBottom: '0',
    minHeight: '0',
    maxHeight: '100vh',
    background: '#000',
  });

  // Repurpose the Video.js <video> as a plain autoplay surface that fills the
  // frame. Stripping the skin classes leaves a clean native element.
  video.classList.remove('video-js', 'vjs-default-skin');
  video.removeAttribute('controls');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.autoplay = true;
  video.muted = true; // video element stays muted; audio plays via <audio> below
  Object.assign(video.style, {
    position: 'absolute', top: '0', left: '0',
    width: '100%', height: '100%', objectFit: 'contain', background: '#000',
  });

  // A dedicated audio sink — attaching audio to the muted <video> would be
  // silent, so the host's audio track gets its own element.
  const audioSink = el('audio');
  audioSink.autoplay = true;
  wrapper.appendChild(audioSink);

  // Whether the viewer (or the page around the embed, with `?mute=1` or a
  // `mute` message) wants the sound off. Held here, not read off the element:
  // LiveKit sets `muted = false` on the sink by itself, in attach() every time
  // audio lands and in startAudio() (which it also runs when an iOS tab comes
  // back into view). Whenever that happens, the viewer's choice goes back.
  let wantMuted = !!muted;
  audioSink.addEventListener('volumechange', () => {
    if (audioSink.muted !== wantMuted) audioSink.muted = wantMuted;
  });

  // --- overlay chrome (LIVE badge, viewer count, states) -----------------

  const badge = el('div', 'live-badge', {
    // Offset right so it clears the 3Speak logo kept at top-left (25px @ 10px).
    position: 'absolute', top: '12px', left: '46px', zIndex: 5,
    display: 'flex', alignItems: 'center', gap: '6px',
    padding: '4px 10px', borderRadius: '6px', fontFamily: 'system-ui, sans-serif',
    fontSize: '12px', fontWeight: '700', color: '#fff',
    background: 'rgba(0,0,0,0.55)', letterSpacing: '0.02em',
  });
  const dot = el('span', null, {
    width: '8px', height: '8px', borderRadius: '50%', background: '#888', display: 'inline-block',
  });
  const badgeText = el('span');
  badgeText.textContent = 'CONNECTING';
  badge.appendChild(dot); badge.appendChild(badgeText);

  const viewers = el('div', 'live-viewers', {
    position: 'absolute', top: '12px', right: '12px', zIndex: 5,
    padding: '4px 10px', borderRadius: '6px', fontFamily: 'system-ui, sans-serif',
    fontSize: '12px', fontWeight: '600', color: '#fff', background: 'rgba(0,0,0,0.55)',
  });
  viewers.textContent = '👁 0';

  const placeholder = el('div', 'live-placeholder', {
    position: 'absolute', inset: '0', zIndex: 4,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontFamily: 'system-ui, sans-serif', fontSize: '15px', color: '#ccc',
    background: '#000', textAlign: 'center', padding: '0 24px',
  });
  placeholder.textContent = 'Connecting to the live session…';

  const unmute = el('button', 'live-unmute', {
    position: 'absolute', bottom: '16px', left: '50%', transform: 'translateX(-50%)',
    zIndex: 6, display: 'none', cursor: 'pointer', border: 'none',
    padding: '10px 18px', borderRadius: '999px', fontFamily: 'system-ui, sans-serif',
    fontSize: '14px', fontWeight: '700', color: '#fff', background: '#e31337',
    boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
  });
  unmute.textContent = '🔊 Tap to enable audio';

  wrapper.appendChild(badge);
  wrapper.appendChild(viewers);
  wrapper.appendChild(placeholder);
  wrapper.appendChild(unmute);
  addFullscreenButton(wrapper, video);

  // --- sound: on or off --------------------------------------------------
  // The LiveKit room, once made (below), and whether the pre-roll spot is on
  // the <video> right now (its sound is the <video>'s, not the sink's).
  let room = null;
  let spotPlaying = false;

  // The audio button: shown while the sound is off on purpose, or while the
  // browser holds it back until a tap. Not over the spot, which has its own.
  const syncUnmute = () => {
    if (spotPlaying) return;
    unmute.style.display = wantMuted || (room && !room.canPlaybackAudio) ? 'block' : 'none';
  };
  // Tell the page around the embed, as the video player does
  // ('3speak-volumechange'), so its own mute button shows the right state.
  const postVolume = () => {
    if (window.parent === window) return;
    window.parent.postMessage({ type: '3speak-volumechange', muted: wantMuted, volume: 1 }, '*');
  };
  const setMuted = async (on) => {
    const changed = wantMuted !== on;
    wantMuted = on;
    audioSink.muted = on;
    if (spotPlaying) {
      video.muted = on;
      if (!on) video.play().catch(() => { /* the spot's own sound button stays */ });
    } else if (!on && room) {
      try { await room.startAudio(); } catch { /* the button stays for a tap */ }
    }
    syncUnmute();
    if (changed) postVolume();
  };

  // The page around the embed mutes and unmutes with the same messages the
  // video player takes (main.js), and can ask for the state.
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    const command = data.type || data.action || data.command;
    if (command === 'mute') setMuted(true);
    else if (command === 'unmute') setMuted(false);
    else if (command === 'toggleMute') setMuted(!wantMuted);
    else if ((command === 'getState' || command === 'get-state') && window.parent !== window) {
      window.parent.postMessage({ type: '3speak-state', live: true, paused: false, muted: wantMuted, intendedMuted: wantMuted, volume: 1 }, '*');
    }
  });

  let live = false;
  const setLive = (on) => {
    live = on;
    dot.style.background = on ? '#e31337' : '#888';
    badgeText.textContent = on ? 'LIVE' : 'OFFLINE';
    placeholder.style.display = on ? 'none' : 'flex';
    if (!on) placeholder.textContent = 'The streamer is offline';
  };

  // --- resolve host identity (so we only render the streamer, not guests) --
  // Prefer the host handed in by the backend resolver; only hit the API when
  // we weren't given one (e.g. the direct `?live=<room>` override path).
  // The direct `?live=` path also has no watermark answer yet, so it reads the
  // room once for both.
  let hostIdentity = host || null;
  let showWatermark = watermark;
  if (!hostIdentity || showWatermark === undefined) {
    try {
      const metaRes = await fetch(`${api}/rooms/${encodeURIComponent(roomName)}`);
      if (metaRes.ok) {
        const meta = await metaRes.json();
        hostIdentity = hostIdentity || meta?.host || null;
        if (showWatermark === undefined) showWatermark = !!(meta?.headless && meta?.watermark);
      }
    } catch { /* non-fatal — fall back to first non-guest track */ }
  }
  if (showWatermark) addWatermark(wrapper, video, badge);

  const isViewerIdentity = (id) => id && (id.startsWith('guest-') || id.startsWith('obs-'));
  const isHost = (id) => (hostIdentity ? id === hostIdentity : !isViewerIdentity(id));

  const updateViewers = (room) => {
    let count = 1; // count ourselves as a viewer
    room.remoteParticipants.forEach((p) => {
      if (p.identity !== hostIdentity && !p.identity.startsWith('obs-')) count += 1;
    });
    viewers.textContent = `👁 ${count}`;
  };

  // --- mint a guest token --------------------------------------------------
  const tokRes = await fetch(`${api}/rooms/${encodeURIComponent(roomName)}/listen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!tokRes.ok) {
    if (tokRes.status === 404) throw new Error('This stream has already ended');
    throw new Error('Could not join the live session');
  }
  const { token } = await tokRes.json();
  if (!token) throw new Error('The live session did not return a viewer token');

  // --- pre-roll ------------------------------------------------------------
  // After the room is known to exist (the guest token above) and BEFORE the
  // connection, so nothing of the stream is seen or heard under the spot. Only
  // with a known host: the checker places the spot on the host's stream.
  // The stream's own chrome sits ABOVE the <video>: the "Connecting…"
  // placeholder covers the whole frame until the first track lands, and the
  // badge / viewer count / watermark sit in its corners. The spot plays on that
  // same <video>, so all of it steps aside for the spot and comes back after.
  if (hostIdentity) {
    // (The fullscreen button too: the spot's Skip sits in that corner.)
    const chrome = [placeholder, badge, viewers, wrapper.querySelector('.live-watermark'), wrapper.querySelector('.live-fullscreen')].filter(Boolean);
    const shown = chrome.map((node) => node.style.display);
    chrome.forEach((node) => { node.style.display = 'none'; });
    try {
      // A muted embed starts the spot muted too; a viewer who turns its sound
      // on wants the stream's sound as well.
      spotPlaying = true;
      const spot = await playLivePreroll({ wrapper, video, host: hostIdentity, room: roomName, muted: wantMuted });
      if (spot?.soundOn) wantMuted = false;
    } finally {
      spotPlaying = false;
      chrome.forEach((node, i) => { node.style.display = shown[i]; });
    }
  }

  // --- connect -------------------------------------------------------------
  room = new Room({ adaptiveStream: true, dynacast: true });

  // Read-only stream chat beside / over the picture (liveChat.js). Mounted
  // before connecting so no message sent during the join is missed.
  mountLiveChat({ wrapper, room });

  const attach = (track, participant) => {
    if (!isHost(participant.identity)) return;
    if (track.kind === Track.Kind.Video) {
      track.attach(video);
      setLive(true);
    } else if (track.kind === Track.Kind.Audio) {
      track.attach(audioSink);
      audioSink.muted = wantMuted; // attach() just unmuted it
    }
  };

  room
    .on(RoomEvent.TrackSubscribed, (track, _pub, participant) => attach(track, participant))
    .on(RoomEvent.TrackUnsubscribed, (track) => track.detach())
    .on(RoomEvent.ParticipantConnected, () => updateViewers(room))
    .on(RoomEvent.ParticipantDisconnected, (p) => {
      if (p.identity === hostIdentity) setLive(false);
      updateViewers(room);
    })
    // Browser blocked autoplaying audio → surface a tap-to-enable button.
    .on(RoomEvent.AudioPlaybackStatusChanged, syncUnmute)
    .on(RoomEvent.Disconnected, () => setLive(false));

  unmute.addEventListener('click', () => setMuted(false));

  await room.connect(lk, token);
  updateViewers(room);

  // Attach anything already published before our TrackSubscribed handler was
  // wired (autoSubscribe re-fires, but this covers the race deterministically).
  room.remoteParticipants.forEach((participant) => {
    participant.trackPublications.forEach((pub) => {
      if (pub.isSubscribed && pub.track) attach(pub.track, participant);
    });
  });

  // If the host is present but no video landed yet, say "starting…" rather
  // than "offline".
  const hostPresent = hostIdentity
    ? [...room.remoteParticipants.values()].some((p) => p.identity === hostIdentity)
    : room.remoteParticipants.size > 0;
  if (!live) {
    // setLive(false) writes "offline"; the "starting" text must come after it.
    setLive(false);
    if (hostPresent) placeholder.textContent = 'Stream is starting…';
  }

  // `?mute=1`: the sound stays off until a tap or an `unmute` message.
  audioSink.muted = wantMuted;
  if (wantMuted) unmute.style.display = 'block';

  return room;
}
