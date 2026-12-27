import videojs from 'video.js';
import 'video.js/dist/video-js.css';
import qualityLevels from 'videojs-contrib-quality-levels';
import qualitySelector from 'videojs-hls-quality-selector';
import './styles.css';
import subtitleManager from './subtitleManager';
import { initCaptionUI, updateOverlay, onSubtitleUpdate } from './captionUI';
import { setTipVideo } from './tipButton';
import { createScrubPreview } from './scrubPreview';
import { createHeatmap } from './heatmapBar';
import { createDoubleTapSeek } from './doubleTapSeek';
import { createPictureTurn } from './pictureTurn';
import { createAdBreak } from './adBreak';
import { createTimelineUI } from './timelineUI';
import { sanitizeTimeline } from '../timeline.js';
// Only for the shadow element that preloads the banner-free copy — the main player is
// video.js/VHS and is not touched by this.
import Hls from 'hls.js';
import { installSourceReport, setReportContext } from './sourceReport.js';
import { createStartAt, splitStart } from './startAt.js';
import { createRenditionGuard, renditionKey, reloadSources, fallbackUrl } from './renditionGuard.js';

// Tell an embedding page where each playlist and segment really came from (S3,
// the hotnode or an IPFS gateway). Only in an iframe; see sourceReport.js.
if (window.parent !== window) {
  installSourceReport(videojs.Vhs, (m) => window.parent.postMessage(m, '*'), window.location.origin);
}

// Register plugins once
if (!videojs.getPlugin('qualityLevels')) {
  videojs.registerPlugin('qualityLevels', qualityLevels);
}
if (!videojs.getPlugin('hlsQualitySelector')) {
  videojs.registerPlugin('hlsQualitySelector', qualitySelector);
}

// Watch tracking used to persist a per-browser viewer id ('3speak_viewer_id') in
// localStorage, which made every browser a stable, trackable device across visits.
// It is gone — a watch session is identified only by the server-issued `sid`, held
// in memory for the duration of the watch. Evict the leftover from browsers that
// still carry one.
try { localStorage.removeItem('3speak_viewer_id'); } catch { /* storage disabled */ }

// Initialize Video.js player
let player;
let startAt; // the second the address asks to start at (startAt.js, created with the player)
let scrubPreview = null; // YouTube-style low-res seek-bar preview (created with the player)
let scrubPreviewEnabled = true; // on by default; disable with ?preview=0/false/no
let heatmapBar = null; // "most replayed" seek-bar heatmap (created with the player)
let pictureTurn = null; // turns a video its creator marked as lying on its side (created with the player)
// The creator's chapters + link toasters (src/timelineUI.js), created with the player.
let timelineUI = null;
let timelineLoad = 0; // guards a late /api/timeline answer against a newer video
// Server-side ad insertion. Holds the mapping from the player's (stitched) timeline
// back to content time — see src/adBreak.js for why that matters.
const adBreak = createAdBreak();

/* 🚨 THE TIMELINE SHOWS THE VIDEO, NOT THE FILE.
 *
 * A spot is stitched into the manifest, so the file video.js is handed is longer than
 * the creator's video by exactly the ad, and every position past the cut sits that
 * much further along. Drawn against the file, the bar carries a region belonging to
 * the ad, the clock counts seconds nobody made, and the scrubber can be dropped
 * inside the spot.
 *
 * The alternative — reloading a clean manifest once the ad has run — is the source
 * swap the banner used to do, and it was never seamless. So the file is left exactly
 * as it is and only the CONTROL is re-expressed, through the same two functions the
 * watch-duration reporting already uses: contentTime() and its inverse.
 *
 * Patched on the prototypes rather than by swapping components, because these are the
 * three questions video.js asks about position and they are asked on every frame. All
 * of them fall through to the original whenever there is no ad in the file, so a
 * playback without one behaves exactly as it did before.
 */
(function drawTimelineInContentTime() {
  const SeekBar = videojs.getComponent('SeekBar');
  const sb = SeekBar.prototype;
  const wasPercent = sb.getPercent;
  const wasCurrent = sb.getCurrentTime_;
  const wasSeek = sb.userSeek_;

  // How long the creator's video is, or null when that question does not apply.
  const contentLen = (player) => {
    if (!adBreak.resolved) return null;
    const d = adBreak.contentDuration(player.duration());
    return d > 0 ? d : null;
  };

  sb.getCurrentTime_ = function getCurrentTime_() {
    const t = wasCurrent.call(this);
    return adBreak.resolved ? adBreak.contentTime(t) : t;
  };

  sb.getPercent = function getPercent() {
    const live = this.player_.liveTracker && this.player_.liveTracker.isLive();
    // A pending seek is a scrub in progress on touch, and it is already held as a
    // fraction of the file — dividing it by the file's length stays correct.
    if (live || this.pendingSeekTime() !== null) return wasPercent.call(this);
    const d = contentLen(this.player_);
    if (!d) return wasPercent.call(this);
    const p = this.getCurrentTime_() / d;
    return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0;
  };

  sb.userSeek_ = function userSeek_(ct) {
    const fileLen = this.player_.duration();
    const d = contentLen(this.player_);
    if (!d || !(fileLen > 0)) return wasSeek.call(this, ct);
    /* What arrives here is `distance x player.duration()` — a position along the
     * FILE. The bar the viewer dragged is the VIDEO, so the fraction is right and the
     * scale is wrong: re-express it against the content, then hand back the file
     * position that content second lives at. */
    return wasSeek.call(this, adBreak.playerTimeFor((ct / fileLen) * d));
  };

  // The clock either side of the bar. Same three questions, same two functions.
  const CurrentTimeDisplay = videojs.getComponent('CurrentTimeDisplay');
  const wasCurrentContent = CurrentTimeDisplay.prototype.updateContent;
  CurrentTimeDisplay.prototype.updateContent = function updateContent(event) {
    if (!adBreak.resolved) return wasCurrentContent.call(this, event);
    const t = this.player_.ended()
      ? this.player_.duration()
      : (this.player_.scrubbing() ? this.player_.getCache().currentTime : this.player_.currentTime());
    return this.updateTextNode_(adBreak.contentTime(t));
  };

  const DurationDisplay = videojs.getComponent('DurationDisplay');
  const wasDuration = DurationDisplay.prototype.updateContent;
  DurationDisplay.prototype.updateContent = function updateContent(event) {
    if (!adBreak.resolved) return wasDuration.call(this, event);
    return this.updateTextNode_(adBreak.contentDuration(this.player_.duration()));
  };

  const RemainingTimeDisplay = videojs.getComponent('RemainingTimeDisplay');
  const wasRemaining = RemainingTimeDisplay.prototype.updateContent;
  RemainingTimeDisplay.prototype.updateContent = function updateContent(event) {
    const d = adBreak.resolved ? adBreak.contentDuration(this.player_.duration()) : null;
    if (!(d > 0)) return wasRemaining.call(this, event);
    /* 🚨 A REMAINDER IS A LENGTH, NOT A POSITION. contentTime() maps positions, so
     * running the remainder through it would be meaningless — it is the difference of
     * two mapped positions instead. */
    const left = this.player_.ended() ? 0 : Math.max(0, d - adBreak.contentTime(this.player_.currentTime()));
    return this.updateTextNode_(left);
  };
}());
let heatmapEnabled = true; // on by default; disable with ?heatmap=0/false/no
let currentVideoData = null;
// Qualities this video could not decode; left out of every pick until the next video.
const renditionGuard = createRenditionGuard();
let isDebugMode = false;
let shouldAutoplay = false;
let shouldShowControls = true; // Controls visible by default
let isChrome = false; // Detected once at startup for performance
let isTVMode = false; // TV mode disables video.js hotkeys, Enter toggles fullscreen
let shouldStartMuted = false; // Start player muted (parent can unmute via postMessage)
// intendedMuted tracks the mute state WE want, not what Video.js reports.
// Video.js can silently reset player.muted() during source changes / HLS setup.
// The play handler uses this flag to re-enforce the correct mute state before playing.
let intendedMuted = false;
let shouldLoop = false; // Loop video playback (seek to start on ended)
let videoIsVertical = false; // Tracks video orientation for screen.orientation.lock
let shouldShowCaptions = true; // Show captions by default (captions=0 disables)
let skipViewCount = false; // /play route or ?noview=1 → don't increment the view counter (watch-duration tracking still runs)

function debugLog(...args) {
  if (isDebugMode) {
    console.log('[3Speak Debug]', ...args);
  }
}

/* 3Speak Pro perk: a Pro creator's video plays without the 3Speak logo, so they can
 * embed it on their own site unbranded. The server says so per video (`ownerPro` on
 * /api/watch, /api/embed and a playlist's audio items, server proOwner.js); there is
 * nothing to configure. Only the 3Speak brand marks go: the corner logo(s), the page
 * header logo, and the logo on a notice card (renderCenteredOverlay). Ads and their
 * labels, controls, the tip button, the creator's links and every notice stay.
 *
 * Hidden three ways, so nothing brings a mark back: the `owner-pro` body class (CSS
 * display:none !important), the `hidden` attribute, and handleLogoVisibility, which
 * leaves the marks alone while it is set. Per video: a playlist that moves on to
 * another creator's video shows the logo again. */
const BRAND_MARKS = '.player-logo, .header-logo';
let ownerPro = false;

function applyOwnerBranding(pro) {
  ownerPro = pro === true;
  document.body.classList.toggle('owner-pro', ownerPro);
  document.querySelectorAll(BRAND_MARKS).forEach((el) => { el.hidden = ownerPro; });
}

function initializePlayer() {
  const isFixedLayout = document.body.classList.contains('layout-mobile') ||
                        document.body.classList.contains('layout-square') ||
                        document.body.classList.contains('layout-desktop') ||
                        document.body.classList.contains('layout-fill');

  debugLog('initializePlayer()', {
    isFixedLayout,
    bodyClassList: document.body.className
  });

  // Detect Mac OS - all browsers on Mac have strict SourceBuffer quota limits
  const isMac = /Mac|iPad|iPhone|iPod/.test(navigator.platform) || 
                /Mac|iPad|iPhone|iPod/.test(navigator.userAgent);
  const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

  /* 🚨 WHO ACTUALLY NEEDS THE NATIVE HLS PLAYER: iOS, and nothing else.
   *
   * iPhone Safari has no Media Source Extensions, so VHS has nothing to attach to and
   * the m3u8 must go to the element itself. Everywhere else MSE exists and VHS should
   * handle the playlist — which matters here beyond preference, because a stitched
   * playlist is something only VHS knows how to follow.
   *
   * iPadOS reports itself as a Mac, so the touch-point test is what separates an iPad
   * from a desktop that happens to have a touchscreen.
   */
  const isIOS = /iPad|iPhone|iPod/.test(navigator.platform)
    || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);
  const overrideNativeHls = !isIOS;
  
  // Mac OS has strict memory quotas - apply conservative buffer settings for ALL browsers on Mac
  const bufferSettings = isMac ? {
    maxBufferLength: 20,              // Mac: 20 seconds (conservative)
    maxMaxBufferLength: 40,           // Mac: 40 seconds max
    maxBufferSize: 20 * 1000 * 1000,  // Mac: 20MB buffer limit
    maxBufferHole: 0.3,
    bandwidth: 3000000,               // Mac: Start conservative
  } : {
    maxBufferLength: 30,              // Linux/Windows: 30 seconds
    maxMaxBufferLength: 60,           // 60 seconds max
    maxBufferSize: 30 * 1000 * 1000,  // 30MB buffer
    maxBufferHole: 0.5,
    bandwidth: 5000000,               // Start with 5Mbps
  };
  
  debugLog('Buffer settings', { isMac, isSafari, platform: navigator.platform, bufferSettings });

  player = videojs('snapie-player', {
    controls: shouldShowControls,
    autoplay: false,
    preload: 'auto',
    muted: shouldStartMuted,
    fluid: !isFixedLayout,        // DISABLE fluid in mobile/square layouts
    responsive: !isFixedLayout,   // DISABLE responsive too
    playbackRates: [0.5, 1, 1.5, 2],
    userActions: {
      hotkeys: !isTVMode,  // Disable hotkeys in TV mode (we handle Enter for fullscreen)
      click: true  // Enable tap/click on video to play/pause
    },
    controlBar: {
      volumePanel: {
        inline: true
      }
    },
    html5: {
      hls: {
        enableLowInitialPlaylist: false,
        smoothQualityChange: true,
        /* 🚨 WAS `isSafari && !isMac`, which is false EVERYWHERE.
         *
         * The comment said "only use native on Safari non-Mac (iOS)" and the code did
         * the opposite of what that needs. isMac matches iPad|iPhone|iPod, so on iOS
         * the expression is `true && !true` — false. On Android Chrome isSafari is
         * false, so it is false there too. With overrideNative off, VHS stands aside
         * wherever the browser claims to play HLS natively, and Android Chrome claims
         * exactly that while not actually doing it: canPlayType answers "maybe", the
         * m3u8 goes to the media element, and the element reports
         * MEDIA_ERR_SRC_NOT_SUPPORTED with networkState 3 before a byte is played.
         * Nothing to do with ads — no HLS video played on Android Chrome at all. */
        overrideNative: overrideNativeHls,
        ...bufferSettings,
        limitRenditionByPlayerDimensions: false,
        handleManifestRedirects: true,
        withCredentials: false
      },
      vhs: {
        enableLowInitialPlaylist: false,
        smoothQualityChange: true,
        // Same correction as the hls block above.
        overrideNative: overrideNativeHls,
        ...bufferSettings,
        limitRenditionByPlayerDimensions: false,
        handleManifestRedirects: true,
        withCredentials: false
      }
    }
  });

  debugLog('player created with options', {
    fluidOption: !isFixedLayout,
    responsiveOption: !isFixedLayout
  });

  debugLog('Player muted state from constructor:', player.muted(), '(shouldStartMuted:', shouldStartMuted, ')');

  // Apply loop — video.js native loop replays seamlessly without ended event
  if (shouldLoop) {
    player.loop(true);
    debugLog('Player looping enabled via URL parameter');
  }

  // Initialize quality selector plugin
  player.hlsQualitySelector({
    displayCurrentQuality: true,
  });

  pictureTurn = createPictureTurn({
    box: player.el(),
    inSpot: () => adBreak.resolved && adBreak.isInside(player.currentTime()),
    onChange: () => handleAspectRatio(true),
  });
  if (currentVideoData) applyRotation(currentVideoData);

  // YouTube-style scrub preview above the seek bar (only meaningful when the
  // control bar / seek bar is present). A video already loaded before this
  // point gets its source applied immediately.
  if (shouldShowControls && scrubPreviewEnabled) {
    try {
      scrubPreview = createScrubPreview(player);
      if (currentVideoData && currentVideoData.videoUrl) {
        scrubPreview.setSource(currentVideoData.videoUrl);
        scrubPreview.setRotation(pictureTurn.rotation);
      }
    } catch (e) {
      console.warn('Scrub preview init failed:', e);
    }
  }

  /* Double tap left / right of the picture to skip 10s back / forward (touch only).
   * Same rule as the keyboard guard further down: nothing that moves the playhead
   * while a spot or its countdown is running. Not in TV mode (remote, no touch) and
   * not without controls, where the embedder asked for a player you cannot drive. */
  if (shouldShowControls && !isTVMode) {
    try {
      createDoubleTapSeek(player, {
        canSeek: () => {
          if (!adBreak.active) return true;
          const t = player.currentTime();
          return !adBreak.isInside(t) && !adBreak.seekLocked(t);
        },
      });
    } catch (e) {
      console.warn('Double tap seek init failed:', e);
    }
  }

  // "Most replayed" heatmap above the seek bar (same gating as the scrub preview).
  if (shouldShowControls && heatmapEnabled) {
    try {
      heatmapBar = createHeatmap(player);
      if (currentVideoData && currentVideoData.owner && currentVideoData.permlink) {
        heatmapBar.setVideo(currentVideoData.owner, currentVideoData.permlink, currentVideoData.type);
      }
    } catch (e) {
      console.warn('Heatmap init failed:', e);
    }
  }

  // Chapters + link toasters. Toasters work without controls too; chapter marks only
  // appear where there is a seek bar to draw them on.
  try {
    timelineUI = createTimelineUI(player, {
      // CONTENT time, the same mapping the ticker and the watch tracker use: with a
      // spot stitched in, the file's clock runs ahead of the creator's video by the
      // ad, and contentTime() takes it back out (identity when there is none).
      contentTime: (t) => adBreak.contentTime(t),
      // The length the seek bar is drawn against (see drawTimelineInContentTime).
      contentDuration: () => {
        const d = player.duration();
        if (!isFinite(d) || d <= 0) return null;
        return adBreak.resolved ? adBreak.contentDuration(d) : d;
      },
      // Never over an ad: while the spot plays, during its "Ad in N" countdown, and
      // while a spot is known to exist but its position is not (resolve() pending),
      // because then nobody can say whether the playhead is inside it.
      adHold: (t) => adBreak.active
        && (!adBreak.resolved || adBreak.isInside(t) || adBreak.countdownAt(t) != null),
    });
    if (scrubPreview) scrubPreview.setLabel((frac) => timelineUI.chapterLabel(frac));
  } catch (e) {
    console.warn('Timeline UI init failed:', e);
  }

  // Setup logo fade behavior
  const logoTopLeft = document.getElementById('logo-top-left');
  const logoBottomRight = document.getElementById('logo-bottom-right');
  
  function handleLogoVisibility() {
    // A Pro owner's video shows no logo at all (applyOwnerBranding): never fade one in.
    if (ownerPro) return;
    const isPlaying = !player.paused();
    const isUserActive = player.userActive();
    
    // Hide logos when playing and user is inactive
    if (isPlaying && !isUserActive) {
      if (logoTopLeft) logoTopLeft.style.opacity = '0';
      if (logoBottomRight) logoBottomRight.style.opacity = '0';
    } else {
      // Show logos when paused or user is active
      if (logoTopLeft) logoTopLeft.style.opacity = '0.85';
      if (logoBottomRight) logoBottomRight.style.opacity = '0.85';
    }
  }

  // Player event listeners
  player.on('ready', function() {
    debugLog('Player ready', {
      isFixedLayout,
      actualOptions: {
        fluid: player.options_.fluid,
        responsive: player.options_.responsive
      }
    });
    
    // PERFORMANCE: IPFS-optimized VHS buffer configuration
    try {
      const tech = player.tech({ IWillNotUseThisInPlugins: true });
      if (tech && tech.vhs) {
        const vhs = tech.vhs;
        
        // Assume decent bandwidth for faster startup
        vhs.bandwidth = 2500000; // 2.5 Mbps
        
        // IPFS-optimized buffer settings
        if (vhs.options_) {
          vhs.options_ = {
            ...vhs.options_,
            // Aggressive buffering for IPFS jitter
            maxBufferLength: 30,
            maxBufferSize: 100 * 1000 * 1000, // 100MB buffer
            maxBufferHole: 1.0,  // Tolerate 1s gaps (IPFS can be slow)
            
            // Faster startup
            enableLowInitialPlaylist: true,
            smoothQualityChange: true,
            
            // IPFS resilience - more retries and longer timeout
            maxPlaylistRetries: 5,
            timeout: 15000  // 15s for slow IPFS gateways
          };
          
          debugLog('VHS buffer optimizations applied', vhs.options_);
        }
      }
    } catch (error) {
      console.warn('Could not apply VHS optimizations:', error);
    }
    
    updatePlayerState('Ready');
  });

  // Measured again whenever the picture changes size: a spot spliced into the video
  // can be a different shape from it (see handleAspectRatio), and a landscape PRE-ROLL
  // is the first frame loadedmetadata measures.
  player.on('resize', function() {
    handleAspectRatio(true);
  });

  startAt = createStartAt(player, adBreak);

  player.on('loadedmetadata', function() {
    // JW Player approach: Read dimensions and set aspect ratio dynamically
    handleAspectRatio();
    
    // PERFORMANCE: Start at mid-quality instead of lowest (like JW Player)
    try {
      const qualityLevels = player.qualityLevels();
      // A quality this video could not decode stays off; the middle one is picked
      // from the qualities that are left.
      const usable = [];
      for (let i = 0; qualityLevels && i < qualityLevels.length; i++) {
        if (renditionGuard.has(renditionKey(qualityLevels[i]))) qualityLevels[i].enabled = false;
        else usable.push(i);
      }
      if (usable.length > 2) {
        const midQuality = usable[Math.floor(usable.length / 2)];
        
        // Enable mid-quality level
        for (const i of usable) {
          qualityLevels[i].enabled = (i === midQuality);
        }
        
        debugLog('Starting at mid-quality level:', midQuality, 'of', qualityLevels.length);
      }
    } catch (error) {
      debugLog('Could not set mid-quality startup:', error);
    }

    // Autoplay: try with sound first, fall back to muted
    // Skip autoplay entirely on Chrome (unreliable autoplay policy)
    if (shouldAutoplay) {
      if (shouldStartMuted) {
        // URL requested muted start — just play muted, don't try unmuted first
        debugLog('Autoplay: mute param set, playing muted');
        player.muted(true);
        player.play().catch(function(err) {
          debugLog('Muted autoplay failed:', err.message);
        });
      } else if (isChrome) {
        // Chrome: skip autoplay entirely (detected at startup)
        debugLog('Autoplay: Chrome detected, skipping autoplay');
      } else {
        // Other browsers: try with sound first, fall back to muted
        debugLog('Autoplay: attempting play with sound');
        player.muted(false);
        player.play().catch(function(error) {
          debugLog('Autoplay with sound failed, trying muted:', error.message);
          player.muted(true);
          player.play().then(function() {
            showMutedAutoplayInfo();
          }).catch(function(err) {
            debugLog('Muted autoplay also failed:', err.message);
          });
        });
      }
    }

    if (isDebugMode) {
      const tech = player.el_.querySelector('.vjs-tech');
      const videoJsEl = player.el();
      if (tech) {
        const techRect = tech.getBoundingClientRect();
        const techStyles = window.getComputedStyle(tech);
        debugLog('vjs-tech styles after loadedmetadata', {
          rect: {
            width: techRect.width,
            height: techRect.height,
            top: techRect.top,
            left: techRect.left
          },
          styles: {
            position: techStyles.position,
            width: techStyles.width,
            height: techStyles.height,
            top: techStyles.top,
            left: techStyles.left,
            transform: techStyles.transform
          }
        });
      } else {
        debugLog('vjs-tech element not found after loadedmetadata');
      }

      if (videoJsEl) {
        const wrapperRect = videoJsEl.getBoundingClientRect();
        debugLog('.video-js wrapper rect', {
          width: wrapperRect.width,
          height: wrapperRect.height
        });
      }
    }
  });





  player.on('play', function() {
    debugLog('Video playing');
    updatePlayerState('Playing');
    
    // Hide replay button when playing
    const replayBtn = document.querySelector('.vjs-replay-button');
    if (replayBtn) {
      replayBtn.style.display = 'none';
    }
    
    // Increment view count on first play (unless /play route or ?noview=1)
    if (currentVideoData && !player.hasIncrementedView && !skipViewCount) {
      incrementViewCount(currentVideoData);
      player.hasIncrementedView = true;
    }

    // Open a server-measured watch-duration session on first play (always —
    // independent of the view counter, so /play still tracks duration).
    if (currentVideoData && !player.hasStartedWatchSession) {
      player.hasStartedWatchSession = true;
      startWatchSession(currentVideoData);
    }

    // Learn where the cut actually landed. Until this resolves, contentTime() is the
    // identity — under-reporting the offset for a second beats subtracting a guess.
    if (adBreak.active && !adBreak.resolved) {
      adBreak.resolve().then((w) => { if (w) debugLog('Sponsor break at', w); });
    }


    // Self-heal duration on first play — see maybeHealDuration for why this
    // isn't just `player.duration()` read synchronously here.
    if (currentVideoData && currentVideoData.type === 'embed' && !player.hasHealedDuration) {
      maybeHealDuration(currentVideoData);
    }
  });
  
  // PERFORMANCE: Aggressive quality upgrades on first play (JW Player style)
  player.one('firstplay', function() {
    debugLog('First play - enabling aggressive quality upgrades');
    
    try {
      const tech = player.tech({ IWillNotUseThisInPlugins: true });
      if (tech && tech.vhs && tech.vhs.selectPlaylist) {
        const originalSelectPlaylist = tech.vhs.selectPlaylist.bind(tech.vhs);
        
        // Override playlist selection for aggressive upgrades
        tech.vhs.selectPlaylist = function() {
          const playlist = originalSelectPlaylist();
          const vhs = tech.vhs;
          
          if (vhs && vhs.playlists && vhs.playlists.master) {
            const levels = vhs.playlists.master.playlists;
            const currentBandwidth = vhs.systemBandwidth || vhs.bandwidth || 2500000;
            
            // Upgrade aggressively: allow 1.5x bandwidth buffer
            const targetBandwidth = currentBandwidth * 1.5;
            const eligibleLevels = levels.filter(p => 
              p.attributes && p.attributes.BANDWIDTH <= targetBandwidth
            );
            
            if (eligibleLevels.length > 0) {
              // Pick highest quality within 1.5x bandwidth
              const upgraded = eligibleLevels[eligibleLevels.length - 1];
              debugLog('Aggressive quality upgrade:', {
                from: playlist ? playlist.attributes?.BANDWIDTH : 'unknown',
                to: upgraded.attributes.BANDWIDTH,
                currentBandwidth,
                targetBandwidth
              });
              return upgraded;
            }
          }
          
          return playlist;
        };
      }
    } catch (error) {
      debugLog('Could not enable aggressive quality upgrades:', error);
    }
  });

  player.on('pause', function() {
    debugLog('Video paused');
    updatePlayerState('Paused');
    handleLogoVisibility();
    // Final measured beat for the sliver since the last one, so a viewer who
    // pauses is credited up to the pause point.
    watchBeat();
  });

  player.on('ended', function() {
    debugLog('Video ended');
    updatePlayerState('Ended');
    showReplayButton();
    // Capture the tail — a short video that ends before the first interval
    // still gets a genuine watched-duration row.
    watchBeat();
  });
  
  // Handle user activity changes
  player.on('useractive', function() {
    handleLogoVisibility();
  });
  
  player.on('userinactive', function() {
    handleLogoVisibility();
  });

  // Track stall count for gateway rotation
  player.stallCount = 0;
  player.lastStallTime = 0;

  // Monitor buffering and manage buffer cleanup (especially important for Safari)
  player.on('waiting', function() {
    debugLog('Player waiting/buffering');

    const now = Date.now();
    const timeSinceLastStall = now - player.lastStallTime;

    // If stalling frequently (within 10 seconds), increment counter
    if (timeSinceLastStall < 10000) {
      player.stallCount++;
      debugLog(`Stall count: ${player.stallCount}`);
    } else {
      player.stallCount = 1;
    }
    player.lastStallTime = now;

    // Try to force buffer ahead when stalling
    try {
      const tech = player.tech({ IWillNotUseThisInPlugins: true });
      if (tech && tech.vhs) {
        debugLog('VHS buffer info', {
          buffered: player.buffered(),
          currentTime: player.currentTime(),
          systemBandwidth: tech.vhs.systemBandwidth,
          bandwidth: tech.vhs.bandwidth,
          stallCount: player.stallCount
        });

        // Mac OS: Aggressive buffer cleanup to avoid quota errors (all browsers on Mac)
        const isMac = /Mac|iPad|iPhone|iPod/.test(navigator.platform) ||
                      /Mac|iPad|iPhone|iPod/.test(navigator.userAgent);
        // Same correction as the banner path: sourceUpdater_ lives on the playlist
        // controller, not on the handler, so this has been a silent no-op too.
        const macMpc = tech && tech.vhs
          && (tech.vhs.playlistController_ || tech.vhs.masterPlaylistController_);
        if (isMac && macMpc && macMpc.sourceUpdater_) {
          try {
            const currentTime = player.currentTime();
            const sourceUpdater = macMpc.sourceUpdater_;

            // Remove old buffered data (keep only 10 seconds behind current time)
            if (currentTime > 10) {
              debugLog('Mac OS: Cleaning old buffer to prevent quota errors');
              sourceUpdater.remove('video', 0, currentTime - 10);
              sourceUpdater.remove('audio', 0, currentTime - 10);
            }
          } catch (e) {
            debugLog('Could not clean buffer:', e);
          }
        }

        // Force bandwidth estimation higher if we're stalling (but not on Mac)
        if (!isMac && tech.vhs.bandwidth && tech.vhs.bandwidth < 5000000) {
          debugLog('Increasing bandwidth estimate to prevent stalling');
          tech.vhs.bandwidth = Math.max(tech.vhs.bandwidth * 2, 5000000);
        }

        // After 3 stalls, try fallback gateway if available
        const stallFallback = fallbackUrl(currentVideoData);
        if (player.stallCount >= 3 && stallFallback && !player.triedFallback) {
          console.warn('[3Speak Player] Too many stalls - switching to fallback gateway:', stallFallback);
          player.triedFallback = true;
          player.stallCount = 0;

          player.src({
            src: stallFallback,
            type: 'application/x-mpegURL'
          });

          // Resume from current position
          const currentTime = player.currentTime();
          player.one('loadedmetadata', function() {
            player.currentTime(currentTime);
            player.play();
          });

          updatePlayerState('Switched to backup gateway');
        }
      }
    } catch (e) {
      debugLog('Could not access VHS tech:', e);
    }
  });

  // Consolidated timeupdate handler — single listener for buffer cleanup + postMessage
  let lastTimeUpdate = 0;
  const isInIframe = window.parent !== window;

  /* 🚨 A SPOT THAT HAS RUN IS A HOLE IN THE TIMELINE.
   *
   * The ad is stitched into the manifest, so its seconds are real positions somebody
   * can drag the handle onto — and scrubbing back over your own video used to play
   * the ad again. Reloading onto a clean manifest would fix it and cost far more than
   * it is worth: that is the source swap the banner used to do, and it was never
   * seamless. So the seconds stay in the file and the playhead simply refuses to rest
   * on them, jumping to whichever side the viewer was travelling towards.
   *
   * `lastSeen` is the position BEFORE this event, which is the only way to tell a
   * scrub back from a scrub forward. Bound on `seeked` as well as the tick because a
   * quarter-second of an ad the viewer has already sat through still reads as one. */
  let lastSeen = null;
  /* `fromSeek` says whether the playhead was MOVED or simply arrived.
   *
   * 🚨 The lock must only ever refuse a seek. Playing normally into the cut walks the
   * clock forward across window_.start like any other second, and treating that as a
   * jump to be refused pins the playhead just short of the ad and never lets the spot
   * start at all — the break would be unreachable and unbillable, which is the exact
   * opposite of the point. Spent-spot jumping has no such problem (those seconds are
   * meant to be skipped however they are reached), so it runs on every call. */
  const jumpSpentSpot = (fromSeek) => {
    const at = player.currentTime();
    if (!isFinite(at)) return;
    /* Two rules, in order, and they never both apply: skipTargetFor moves the playhead
     * OUT of a spot already watched, lockedSeekTarget refuses to let it leave one that
     * has not been. The second is the backstop for every way past a break that is not
     * the progress bar — the keyboard, a media key, a TV remote, anything a later
     * feature adds — because they all end up setting currentTime whatever they called
     * to get here. */
    const to = adBreak.skipTargetFor(at, lastSeen)
      ?? (fromSeek ? adBreak.lockedSeekTarget(at, lastSeen) : null);
    if (to == null) { lastSeen = at; return; }
    try { player.currentTime(to); } catch (_) { /* it plays through, as it used to */ }
    lastSeen = to;
  };
  /* 🚨 'seeking', not just 'seeked'.
   *
   * 'seeked' fires once the media has SETTLED on the new position, by which time a
   * frame or two of the ad has already been decoded and shown — which is the flash of
   * ad you get from clicking into its span. 'seeking' fires the moment currentTime
   * changes, before anything is presented, and setting currentTime again from inside
   * it simply supersedes the seek in flight.
   *
   * Both are bound: 'seeking' does the work, 'seeked' is the backstop for any path
   * that reaches a new position without announcing it first. */
  player.on('seeking', () => jumpSpentSpot(true));
  player.on('seeked', () => jumpSpentSpot(true));

  /* 🚨 WATCH THE BOUNDARY BY FRAME, not by timeupdate.
   *
   * A seek is announced, so it can be redirected before anything is drawn. Ordinary
   * playback into a spent spot is not: it just arrives, and timeupdate only reports
   * about four times a second, so up to a quarter second of an ad the viewer already
   * sat through was presented before the jump. That is exactly what re-watching the
   * run-up to a mid-roll showed.
   *
   * So while a spent spot is close ahead, the clock is read every frame instead.
   * Armed only within a second and a half of the cut and dropped as soon as playback
   * is past it or paused, so this is not a render-loop the player carries around. */
  /* How far ahead of the cut to leave. Covers the gap between the frame on screen and
   * the clock, plus the seek's own latency. */
  const BOUNDARY_LEAD_S = 0.16;
  let boundaryRaf = 0;
  const boundaryTick = () => {
    boundaryRaf = 0;
    const start = adBreak.spotStart();
    const at = player.currentTime();
    if (start == null || !adBreak.spotConsumed || !isFinite(at) || player.paused()) return;
    /* 🚨 JUMP BEFORE THE CUT, not on it.
     *
     * Waiting until the playhead is inside the spot is already too late twice over:
     * the frame being shown is decoded ahead of what currentTime reports, and the
     * seek itself takes long enough that the ad frame sits on screen while it runs.
     * Leaving early costs a sixth of a second of the creator's video at a point the
     * viewer is about to be moved away from anyway, and it is the difference between
     * a glimpse of somebody's ad and none. */
    if (at >= start - BOUNDARY_LEAD_S) {
      const to = adBreak.endOfBreak();
      if (isFinite(to)) { try { player.currentTime(to); } catch (_) { /* it plays through */ } }
      return;
    }
    if (start - at > 1.5) return;
    boundaryRaf = requestAnimationFrame(boundaryTick);
  };
  const armBoundary = () => {
    if (boundaryRaf) return;
    const start = adBreak.spotStart();
    const at = player.currentTime();
    if (start == null || !adBreak.spotConsumed || !isFinite(at) || player.paused()) return;
    if (at < start && start - at <= 1.5) boundaryRaf = requestAnimationFrame(boundaryTick);
    else if (at < start) boundaryRaf = 0;
  };

  player.on('timeupdate', function() {
    const currentTime = player.currentTime();
    adBreak.noteTime(currentTime);
    jumpSpentSpot(false);   // arrived, not moved — see jumpSpentSpot
    armBoundary();
    if (adBreak.resolved) pictureTurn.follow(() => !player.paused());

    // Watch-duration heartbeat — timeupdate only fires while the video is
    // genuinely advancing (not when paused), so it doubles as our "still
    // watching" signal. Beat at most once per interval; the server measures the
    // real wall-clock gap between beats.
    const W = player.watch;
    if (W && W.sid && Date.now() - W.lastBeatAt >= W.beatMs) {
      watchBeat();
    }

    // Disclosure. Required by EU and US advertising rules, and rendered in the
    // player's own chrome rather than as a separate element a filter list could
    // strip without breaking playback.
    if (adBreak.active) {
      const inside = adBreak.isInside(currentTime);
      updateSponsorLabel(inside);
      // Hide the scrubber while the SPOT is on screen. An advertiser paying for a
      // five-second spot should not be handed a drag handle straight past it, and a
      // timeline that still moves invites exactly that.
      //
      // 🚨 ROLL ONLY. isInside() reads the roll window; a banner has its own
      // (isBannerVisible) and deliberately does not come through here. A banner is
      // painted into the creator's video while it plays normally — taking the
      // timeline away then would be removing a control from ordinary playback.
      setRollChrome(inside);
      // From the first frame of the countdown, not from the first frame of the spot.
      // See setImminentChrome: the bar is dimmed rather than taken away, because the
      // creator's video is still playing underneath it.
      setImminentChrome(!inside && adBreak.seekLocked(currentTime));
      // A mid-roll that arrives with no warning is the part viewers resent most. A
      // few seconds' notice costs the advertiser nothing and turns an interruption
      // into a beat. Never while the spot is already playing.
      // countdownAt() rather than the arithmetic inline: it is what arms the seek
      // lock, so the hint appearing and the timeline locking are one event, not two.
      updateAdCountdown(inside ? null : adBreak.countdownAt(currentTime));
      // Skip: on screen for the WHOLE spot, counting down first and pressable after.
      // A button that appears partway through is one nobody is looking for.
      updateSkipControl(inside && adBreak.skipOffered
        ? { until: adBreak.secondsUntilSkip(currentTime), ready: adBreak.canSkip(currentTime) }
        : null);
    }
    // The banner is independent of the spot: it can run on a playback with no spot
    // at all, so it is driven on its own terms.
    const bannerOn = adBreak.isBannerVisible(currentTime);
    // Exactly one of these does anything: a burned banner needs a click target over
    // pixels that are already there, an overlay one is drawn by us.
    updateBannerClick(bannerOn);
    updateBannerOverlay(bannerOn);
    // The ticker: its own window, its own element, nothing in the playlist.
    updateTicker(currentTime);
    // Link toasters + chapter marks. After the ticker, so they are placed below the
    // band it has just drawn.
    if (timelineUI) timelineUI.update(currentTime);
    // The clean copy is only worth holding while there is a banner to close. Built
    // when one starts, torn down when it ends.
    // ⚠️ Never tear down a shadow a dismissal has claimed. Closing the banner clears
    // it from adBreak synchronously, so the very next tick sees no banner — and used
    // to destroy the preloaded copy a moment before the swap could use it.
    /* Built AHEAD of the banner, not with it.
     *
     * The clean copy needs a few seconds to buffer, and the close button is reachable
     * from the banner's very first frame. Starting it at the same moment meant an early
     * click found it unready and fell through to a refetch, which is the pause. A lead
     * of fifteen seconds is comfortably more than it needs on any connection that can
     * play the video at all, and costs nothing extra: it is the same stream, started
     * sooner and still torn down the moment the banner ends. */
    if (adBreak.bannerDueWithin(currentTime, SHADOW_LEAD_S)) ensureShadow();
    else if (!shadowClaimed) teardownShadow('banner window passed');

    // Periodic buffer cleanup for Mac OS (every 5 seconds during playback)
    if (isMac) {
      if (!player.lastBufferCleanTime || currentTime - player.lastBufferCleanTime > 5) {
        player.lastBufferCleanTime = currentTime;

        try {
          const tech = player.tech({ IWillNotUseThisInPlugins: true });
          // Same correction as the banner path: the source updater lives on the
          // playlist controller, not on the handler. Read from the handler this has
          // been a silent no-op since VHS 3.
          const mpc = tech && tech.vhs
            && (tech.vhs.playlistController_ || tech.vhs.masterPlaylistController_);
          if (mpc && mpc.sourceUpdater_ && currentTime > 15) {
            const sourceUpdater = mpc.sourceUpdater_;
            const cleanupPoint = currentTime - 10; // Keep 10 seconds behind

            debugLog('Mac OS: Periodic buffer cleanup', { currentTime, cleanupPoint });
            sourceUpdater.remove('video', 0, cleanupPoint);
            sourceUpdater.remove('audio', 0, cleanupPoint);
          }
        } catch (e) {
          // Silently fail buffer cleanup
        }
      }
    }

    // Send time updates to parent window for external timeline control
    // Throttle to ~4 updates per second to avoid flooding
    if (isInIframe) {
      const now = Date.now();
      if (now - lastTimeUpdate >= 250) {
        lastTimeUpdate = now;

        window.parent.postMessage({
          type: '3speak-timeupdate',
          currentTime: currentTime,
          duration: player.duration(),
          paused: player.paused(),
          muted: player.muted(),
          volume: player.volume()
        }, '*');
      }
    }
  });

  // Flush a final measured watch beat when the tab is hidden/closed (sendBeacon
  // survives unload) so the last watched sliver isn't lost.
  const flushWatchBeat = () => { if (player && player.watch && player.watch.sid) watchBeat(true); };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushWatchBeat();
  });
  window.addEventListener('pagehide', flushWatchBeat);

  // Send duration when it becomes available
  player.on('durationchange', function() {
    if (window.parent === window) return;

    window.parent.postMessage({
      type: '3speak-durationchange',
      duration: player.duration()
    }, '*');
  });

  // Send play/pause state changes to parent window
  player.on('play', function() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: '3speak-play' }, '*');
    }
    // A paused video freezes the ticker mid-crawl; playing resumes it from there.
    if (tickerEl) tickerEl.classList.remove('is-paused');
  });

  player.on('pause', function() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: '3speak-pause' }, '*');
    }
    if (tickerEl) tickerEl.classList.add('is-paused');
  });

  player.on('ended', function() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: '3speak-ended' }, '*');
    }
  });

  player.on('error', function(error) {
    // An audio item of a playlist moves on to its next gateway itself (playlistAudio.js).
    if (audioItem) return;
    console.error('Player error:', error);
    debugLog('Player error details', error);
    
    const playerError = player.error();
    
    // Enhanced error diagnostics
    if (playerError) {
      const errorInfo = {
        code: playerError.code,
        message: playerError.message,
        type: ['MEDIA_ERR_ABORTED', 'MEDIA_ERR_NETWORK', 'MEDIA_ERR_DECODE', 'MEDIA_ERR_SRC_NOT_SUPPORTED'][playerError.code - 1] || 'UNKNOWN',
        currentSrc: player.currentSrc(),
        networkState: player.networkState(),
        readyState: player.readyState(),
        browser: navigator.userAgent,
        platform: navigator.platform
      };
      
      console.error('🔴 DETAILED ERROR INFO:', errorInfo);
      
      // Try to get tech-specific error details
      try {
        const tech = player.tech({ IWillNotUseThisInPlugins: true });
        if (tech && tech.vhs) {
          console.error('VHS State:', {
            currentPlaylist: tech.vhs.playlists?.media()?.uri || 'unknown',
            bandwidth: tech.vhs.bandwidth,
            systemBandwidth: tech.vhs.systemBandwidth,
            mediaRequests: tech.vhs.mediaRequests_,
            hasPlaylists: !!tech.vhs.playlists,
            masterPlaylistController: !!tech.vhs.masterPlaylistController_
          });
        }
      } catch (e) {
        console.error('Could not get VHS details:', e);
      }
    }
    
    // Check for MEDIA_ERR_DECODE (code 3)
    // This could be: codec issue, corrupted segments, CORS, or network problems
    if (playerError && playerError.code === 3) {
      console.error('🔴 MEDIA_ERR_DECODE detected');
      console.error('Possible causes: 1) Codec incompatibility (HEVC) 2) Corrupted segments 3) CORS issues 4) Network problems');
      
      // First, play on without the quality that failed: a hardware decoder can refuse one
      // rendition (e.g. an H.264 level that does not exist) while the others play fine.
      if (retryWithoutFailingRendition()) return;

      // Then try the fallback gateway - might be corrupted segments on this gateway
      const decodeFallback = fallbackUrl(currentVideoData);
      if (decodeFallback && !player.triedFallback) {
        console.log('[3Speak Player] MEDIA_ERR_DECODE - Trying fallback gateway:', decodeFallback);
        player.triedFallback = true;
        player.src({
          src: decodeFallback,
          type: 'application/x-mpegURL'
        });
        player.load();
        updatePlayerState('Retrying with different gateway...');
        return;
      }
      
      // If fallback also failed, show codec error
      console.error('❌ Fallback also failed - likely codec or corruption issue');
      showCodecError();
      updatePlayerState('Decode Error - See Console');
      return;
    }
    
    // If error is CORS/network related and we have a fallback, try it
    const networkFallback = fallbackUrl(currentVideoData);
    if (networkFallback && !player.triedFallback) {
      debugLog('Trying fallback gateway...');
      console.log('[3Speak Player] Network/CORS error - Trying fallback gateway:', networkFallback);
      player.triedFallback = true;
      player.src({
        src: networkFallback,
        type: 'application/x-mpegURL'
      });
      player.load();
      updatePlayerState('Retrying with fallback gateway...');
    } else {
      updatePlayerState('Error');
    }
  });

  // Log when player starts loading a source
  player.on('loadstart', function() {
    debugLog('Loadstart - Current source:', player.currentSrc());
    // Every source load builds a new VHS handler; keep left-out qualities out of its picks.
    try {
      const tech = player.tech({ IWillNotUseThisInPlugins: true });
      renditionGuard.guardSelector(tech && tech.vhs);
    } catch (_) { /* no VHS (native HLS): nothing to guard */ }
  });

  // Log when data is loaded
  player.on('loadeddata', function() {
    debugLog('Loaded successfully - Source:', player.currentSrc());
  });

  // Track muted state changes
  player.on('volumechange', function() {
    debugLog('VOLUMECHANGE: muted=' + player.muted() + ', volume=' + player.volume());
    if (window.parent !== window) {
      window.parent.postMessage({
        type: '3speak-volumechange',
        muted: player.muted(),
        volume: player.volume()
      }, '*');
    }
  });

  // Listen for postMessage commands from parent window (for TV/iframe control)
  window.addEventListener('message', function(event) {
    debugLog('Received postMessage from:', event.origin, 'data:', event.data);

    if (!player) {
      debugLog('Player not ready, ignoring message');
      return;
    }

    const data = event.data;
    if (!data) {
      return;
    }

    // Handle different message formats that parent might send
    const command = data.type || data.action || data.command;

    debugLog('Received postMessage command:', command, data);

    switch (command) {
      case 'play':
      case 'playVideo':
        // Use intendedMuted (our tracked state) instead of player.muted().
        // Video.js can silently reset player.muted() during source/HLS setup,
        // so player.muted() is unreliable. intendedMuted is always correct.
        debugLog('Play command, intendedMuted:', intendedMuted, ', player.muted():', player.muted());

        // Re-enforce the intended mute state before playing
        player.muted(intendedMuted);

        if (intendedMuted) {
          // Muted — just play, no unmute attempt
          player.play().catch(function(err) {
            debugLog('Muted play failed:', err.message);
          });
        } else {
          // Unmuted — try with sound, fall back to muted if blocked
          player.play().catch(function(error) {
            debugLog('Play with sound blocked, trying muted:', error.message);
            player.muted(true);
            player.play().then(function() {
              showMutedAutoplayInfo();
            }).catch(function(err) {
              debugLog('Muted play also failed:', err.message);
            });
          });
        }
        break;
      case 'pause':
      case 'pauseVideo':
        player.pause();
        break;
      case 'toggle-play':
      case 'togglePlay':
        if (player.paused()) {
          player.play();
        } else {
          player.pause();
        }
        break;
      case 'mute':
        intendedMuted = true;
        player.muted(true);
        break;
      case 'unmute':
        intendedMuted = false;
        player.muted(false);
        break;
      case 'toggleMute':
        intendedMuted = !intendedMuted;
        player.muted(intendedMuted);
        break;
      case 'seek':
        if (typeof data.time === 'number') {
          player.currentTime(data.time);
        }
        break;
      case 'seekForward':
        player.currentTime(player.currentTime() + (data.seconds || 10));
        break;
      case 'seekBackward':
        player.currentTime(player.currentTime() - (data.seconds || 10));
        break;
      case 'toggleFullscreen':
      case 'toggle-fullscreen':
        if (player.isFullscreen()) {
          player.exitFullscreen();
        } else {
          player.requestFullscreen();
        }
        break;
      case 'enterFullscreen':
      case 'enter-fullscreen':
        if (!player.isFullscreen()) {
          player.requestFullscreen();
        }
        break;
      case 'exitFullscreen':
      case 'exit-fullscreen':
        if (player.isFullscreen()) {
          player.exitFullscreen();
        }
        break;
      case 'lock-orientation':
        // Lock screen orientation based on video dimensions
        // Portrait videos → lock portrait, landscape videos → lock landscape
        if (screen.orientation && screen.orientation.lock) {
          var orientationType = videoIsVertical ? 'portrait' : 'landscape';
          screen.orientation.lock(orientationType).then(function() {
            debugLog('Screen orientation locked to', orientationType);
          }).catch(function(err) {
            debugLog('Screen orientation lock failed:', err.message);
          });
        } else {
          debugLog('Screen orientation lock API not available');
        }
        break;
      case 'unlock-orientation':
        // Unlock screen orientation
        if (screen.orientation && screen.orientation.unlock) {
          screen.orientation.unlock();
          debugLog('Screen orientation unlocked');
        }
        break;
      case 'fullscreen-entered':
        // Parent entered CSS fullscreen, make player fill the container
        debugLog('Parent CSS fullscreen entered, enabling fill mode');
        player.fill(true);
        player.fluid(false);
        // Force dimensions
        player.width('100%');
        player.height('100%');
        // Add class for CSS override
        document.body.classList.add('tv-fullscreen-mode');
        break;
      case 'fullscreen-exited':
        // Parent exited CSS fullscreen, restore normal mode
        debugLog('Parent CSS fullscreen exited, restoring layout');
        // Remove class first
        document.body.classList.remove('tv-fullscreen-mode');
        // Reset inline styles on player-wrapper
        var playerWrapper = document.querySelector('.player-wrapper');
        if (playerWrapper) {
          playerWrapper.style.width = '';
          playerWrapper.style.height = '';
          playerWrapper.style.paddingBottom = '';
          playerWrapper.style.maxHeight = '';
        }
        // Reset inline styles on player element
        var playerEl = player.el();
        if (playerEl) {
          playerEl.style.position = '';
          playerEl.style.top = '';
          playerEl.style.left = '';
          playerEl.style.width = '';
          playerEl.style.height = '';
        }
        // Reset inline styles on video tech element
        var techEl = player.tech({ IWillNotUseThisInPlugins: true });
        if (techEl && techEl.el()) {
          techEl.el().style.width = '';
          techEl.el().style.height = '';
          techEl.el().style.position = '';
          techEl.el().style.top = '';
          techEl.el().style.left = '';
          techEl.el().style.transform = '';
        }
        // Check if we're in a fixed layout mode
        var isFixedLayoutOnExit = document.body.classList.contains('layout-mobile') ||
                                   document.body.classList.contains('layout-square') ||
                                   document.body.classList.contains('layout-desktop') ||
                        document.body.classList.contains('layout-fill');
        // Restore player modes
        player.fill(false);
        // Only enable fluid mode if NOT in a fixed layout
        // Fixed layouts use CSS padding-bottom for aspect ratio - fluid mode calculates wrong dimensions
        if (!isFixedLayoutOnExit) {
          player.fluid(true);
          debugLog('Fluid mode restored (no fixed layout)');
        } else {
          debugLog('Skipping fluid mode (fixed layout handles aspect ratio via CSS)');
        }
        // Force player to recalculate dimensions
        player.width('');
        player.height('');
        // Trigger resize to recalculate layout
        setTimeout(function() {
          player.trigger('resize');
          player.trigger('playerresize');
          window.dispatchEvent(new Event('resize'));
          debugLog('Triggered resize events');
        }, 100);
        break;
      case 'setVolume':
      case 'set-volume':
        if (typeof data.volume === 'number') {
          // Clamp volume between 0 and 1
          var vol = Math.max(0, Math.min(1, data.volume));
          player.volume(vol);
          // Unmute if setting volume > 0
          if (vol > 0 && player.muted()) {
            intendedMuted = false;
            player.muted(false);
          }
        }
        break;
      case 'volumeUp':
      case 'volume-up':
        var currentVol = player.volume();
        var stepUp = data.step || 0.1;
        player.volume(Math.min(1, currentVol + stepUp));
        if (player.muted()) {
          intendedMuted = false;
          player.muted(false);
        }
        break;
      case 'volumeDown':
      case 'volume-down':
        var currentVolDown = player.volume();
        var stepDown = data.step || 0.1;
        player.volume(Math.max(0, currentVolDown - stepDown));
        break;
      case 'toggle-pip':
      case 'togglePip':
        var videoEl = player.tech({ IWillNotUseThisInPlugins: true }).el();
        // tech.el() returns the wrapper div; get the actual <video> inside it
        if (videoEl && videoEl.tagName !== 'VIDEO') {
          videoEl = videoEl.querySelector('video');
        }
        debugLog('PiP toggle — videoEl:', videoEl?.tagName, 'pipEnabled:', document.pictureInPictureEnabled, 'current:', document.pictureInPictureElement);
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(function(err) {
            debugLog('Exit PiP failed:', err.message);
          });
        } else if (videoEl && videoEl.requestPictureInPicture && !pictureTurn.rotation) {
          videoEl.requestPictureInPicture().catch(function(err) {
            debugLog('Enter PiP failed:', err.message);
          });
        } else {
          debugLog('PiP not available — no video element or requestPictureInPicture not supported');
        }
        break;
      case 'getState':
      case 'get-state':
        // Return current player state to parent
        if (window.parent !== window) {
          window.parent.postMessage({
            type: '3speak-state',
            currentTime: player.currentTime(),
            duration: player.duration(),
            paused: player.paused(),
            muted: player.muted(),
            intendedMuted: intendedMuted,
            volume: player.volume(),
            ended: player.ended()
          }, '*');
        }
        break;
      case 'getQualityLevels':
      case 'get-quality-levels':
        if (window.parent !== window) {
          var ql = player.qualityLevels();
          var levels = [];
          var activeIndex = -1; // -1 = auto
          if (ql && ql.length > 0) {
            for (var qi = 0; qi < ql.length; qi++) {
              levels.push({
                index: qi,
                height: ql[qi].height || 0,
                width: ql[qi].width || 0,
                bitrate: ql[qi].bitrate || 0,
                label: ql[qi].height ? (ql[qi].height + 'p') : ('Level ' + qi),
                enabled: ql[qi].enabled !== false
              });
              // If only one level is enabled, that's the active one
            }
            // Detect active: if exactly one level is enabled, that's the selected one
            var enabledCount = levels.filter(function(l) { return l.enabled; }).length;
            if (enabledCount === 1) {
              activeIndex = levels.findIndex(function(l) { return l.enabled; });
            }
          }
          window.parent.postMessage({
            type: '3speak-quality-levels',
            levels: levels,
            currentIndex: activeIndex
          }, '*');
        }
        break;
      case 'setQualityLevel':
      case 'set-quality-level':
        var qlSet = player.qualityLevels();
        if (qlSet && qlSet.length > 0) {
          var targetLevel = data.level;
          if (targetLevel === -1 || targetLevel === 'auto') {
            // Auto: enable all levels
            for (var ai = 0; ai < qlSet.length; ai++) {
              qlSet[ai].enabled = true;
            }
            debugLog('Quality set to auto (all levels enabled)');
          } else if (typeof targetLevel === 'number' && targetLevel >= 0 && targetLevel < qlSet.length) {
            // Specific level: enable only that one
            for (var si = 0; si < qlSet.length; si++) {
              qlSet[si].enabled = (si === targetLevel);
            }
            debugLog('Quality set to level', targetLevel, '(' + (qlSet[targetLevel].height || '?') + 'p)');
          }
          // Notify parent of the change
          if (window.parent !== window) {
            window.parent.postMessage({
              type: '3speak-quality-changed',
              level: targetLevel
            }, '*');
          }
        }
        break;
      case 'setCaptions':
      case 'set-captions':
        if (shouldShowCaptions) {
          var captionLang = data.lang || null;
          subtitleManager.selectLanguage(captionLang);
        }
        break;
      case 'getCaptionLanguages':
      case 'get-caption-languages':
        if (window.parent !== window) {
          window.parent.postMessage({
            type: '3speak-caption-languages',
            languages: subtitleManager.availableLanguages,
            selectedLang: subtitleManager.selectedLang
          }, '*');
        }
        break;
      default:
        // Unknown command, ignore
        break;
    }
  });

  return player;
}

// Parse URL parameters
function getUrlParams() {
  const params = new URLSearchParams(window.location.search);
  const path = window.location.pathname;
  // Route → video type: /embed → embed, /watch → legacy, /play → embed (or
  // ?type=legacy). The /play route (and ?noview=1) plays without counting a
  // view — watch-duration tracking still runs.
  let type;
  if (path.includes('/embed')) type = 'embed';
  else if (path.includes('/play')) type = params.get('type') === 'legacy' ? 'legacy' : 'embed';
  else type = 'legacy';
  const noview = path.includes('/play')
    || ['1', 'true', 'yes'].includes((params.get('noview') || '').toLowerCase());
  return {
    ...splitStart(params.get('v'), params.get('t')), // video, start (startAt.js)
    type,
    noview,
    // Live OpenPods playback: `?live=<roomName>` streams a running standalone
    // OpenPods session over WebRTC (LiveKit) instead of HLS. `api`/`lk` let an
    // embedder point at a different hangouts API / LiveKit server.
    live: params.get('live') || params.get('room'),
    api: params.get('api'), // hangouts API base override (default preview)
    lk: params.get('lk'), // LiveKit ws URL override (default preview)
    mode: params.get('mode'), // 'iframe' for minimal embedding UI
    layout: params.get('layout'), // 'mobile', 'square', or 'desktop' (default)
    debug: params.get('debug'),
    noscroll: params.get('noscroll'), // '1' or 'true' to disable scrollbars
    autoplay: params.get('autoplay'), // '1' or 'true' to autoplay (muted)
    controls: params.get('controls'), // '0' or 'false' to hide controls
    tvmode: params.get('tvmode'), // '1' or 'true' for TV mode (Enter key toggles fullscreen)
    mute: params.get('mute'), // '1' or 'true' to start player muted (parent can unmute via postMessage)
    loop: params.get('loop'), // '1' or 'true' to loop video playback
    captions: params.get('captions'), // '0' or 'false' to disable captions
    preview: params.get('preview'), // '0' or 'false' to disable the seek-bar scrub preview (on by default)
    heatmap: params.get('heatmap'), // '0' or 'false' to disable the "most replayed" heatmap (on by default)
    // '1': play only from the source the server assigned (the S3 copy of an archived
    // video), no fallback and no sponsor break. For checking a copy, not for viewers.
    strict: params.get('strict') === '1'
  };
}

// Fetch video data from API
async function fetchVideoData(videoParam, type, strict = false) {
  try {
    const endpoint = type === 'embed' ? '/api/embed' : '/api/watch';
    const url = `${endpoint}?v=${videoParam}${strict ? '&strict=1' : ''}`;
    
    debugLog(`Fetching video data from: ${url}`);
    
    const response = await fetch(url);
    
    if (!response.ok) {
      // A proxy error page (nginx 502) is HTML: never show the JSON parser's message.
      const error = await response.json().catch(() => ({}));
      throw Object.assign(new Error(error.error || 'Failed to fetch video'), {
        audioEmbed: error.audioEmbed,
        videoPlaylist: error.videoPlaylist,
      });
    }
    
    const data = await response.json();
    
    return data;
    
  } catch (error) {
    console.error('Error fetching video:', error);
    throw error;
  }
}

// The page starts as `is-resolving` (index.html): a spinner instead of the bare
// <video controls>, whose own play bar would otherwise show while we ask the server
// what `v` is. Ends when Video.js, the live viewer (live.js) or a message takes
// over. An audio hand-off keeps it until the audio player has loaded.
function doneResolving() {
  document.body.classList.remove('is-resolving');
}

// `v` named an audio or an audio playlist, not a video (server audioEmbed.js): hand the
// frame to the audio player, so a Hive frontend that only embeds play.3speak.tv video
// links shows the audio player there. Embedded or ?mode=iframe → its embed look.
function openAudioEmbed(audioUrl) {
  const url = new URL(audioUrl);
  if (getUrlParams().mode === 'iframe' || window.self !== window.top) url.searchParams.set('iframe', '1');
  window.location.replace(url.toString());
}

// An audio item of a playlist playing now (playlistAudio.js), or null for a video.
let audioItem = null;

// An audio item of a playlist (videoPlaylist.js `kind: 'audio'`), in this same
// player with its cover as the picture. `list` from audioSources(). None of the video
// bookkeeping (view, watch session, sponsor break, heatmap, tip): playlistAudio.js
// counts the listen the way the audio player does.
async function loadPlaylistAudio(item, list, api) {
  applyOwnerBranding(item.ownerPro); // before the import, so the logo never shows first
  const audio = await import('./playlistAudio.js');
  watchBeat(true);
  player.watch = null;
  currentVideoData = null;
  audioItem = item;
  renditionGuard.reset();
  adBreak.reset();
  applyRotation(null);
  resetTicker();
  applyTimeline(null);
  setTipVideo(player, null);
  if (heatmapBar) heatmapBar.setVideo(null);
  if (scrubPreview) scrubPreview.setSource(null);
  player.poster(item.thumbnail || '');
  player.audioPosterMode(true);
  player.toggleClass('vjs-playlist-audio', true);
  player.toggleClass('no-cover', !item.thumbnail);
  audio.loadAudio(player, { api, permlink: item.audio, list });
  updateCurrentSource(item.title);
  updatePlayerState('Ready');
}

// The next item of a playlist (playlist.js), in this same player: close the current
// watch session, start the per-video bookkeeping (view, watch session, sponsor break,
// captions) afresh and play. Throws when the item does not load.
async function playPlaylistItem(item, { strict, captions, api }) {
  if (item.kind === 'audio') {
    const { audioSources } = await import('./playlistAudio.js');
    await loadPlaylistAudio(item, await audioSources(api, item.audio), api);
    if (captions) subtitleManager.checkAvailability(null, null); // the last video's, gone
    const started = player.play();
    if (started && started.catch) started.catch(() => {});
    return;
  }
  const data = await fetchVideoData(item.v, 'legacy', strict);
  if (audioItem) {
    audioItem = null;
    (await import('./playlistAudio.js')).stopAudio(player);
    player.audioPosterMode(false);
    player.toggleClass('vjs-playlist-audio', false);
    player.toggleClass('no-cover', false);
  }
  watchBeat(true);
  player.watch = null;
  player.hasIncrementedView = false;
  player.hasStartedWatchSession = false;
  const replayBtn = document.querySelector('.vjs-replay-button');
  if (replayBtn) replayBtn.style.display = 'none';
  await loadVideoFromData(data);
  if (captions && data.owner && data.permlink) subtitleManager.checkAvailability(data.owner, data.permlink);
  const started = player.play();
  if (started && started.catch) started.catch(() => {});
}

// When there's no video entry for `v`, ask our own backend to resolve it as a
// live OpenPods stream. The backend probes the configured stream endpoints
// (STREAM_ENDPOINTS env) and returns { found, roomName, api, lk, host, … } so
// the embed URL stays identical to any other video and integrators change
// nothing — the player does all the routing.
async function resolveStream(videoParam) {
  if (!videoParam) return null;
  try {
    const res = await fetch(`/api/stream?v=${encodeURIComponent(videoParam)}`);
    // Parse the body even on 404 — a miss may still carry { endedStream: true }
    // when the id is a stream POST whose room has already closed.
    return await res.json().catch(() => null);
  } catch (error) {
    debugLog('Stream resolve failed', error?.message);
    return null;
  }
}

// Self-heal duration: fill in a stored duration that is missing
async function healDuration(videoData, realDuration) {
  try {
    const response = await fetch('/api/duration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner: videoData.owner,
        permlink: videoData.permlink,
        duration: realDuration
      })
    });
    if (response.ok) {
      const payload = await response.json();
      if (payload.success) {
        debugLog(`Duration healed: ${realDuration}s`);
      } else {
        debugLog('Duration heal request accepted but not applied');
      }
    }
  } catch (error) {
    console.error('Error healing duration:', error);
  }
}

// Under HLS/MSE, player.duration() read right at 'play' (which fires right
// after 'loadedmetadata') can transiently report only the span of segments
// buffered so far — not the full manifest total — until VHS reconciles it a
// moment later via 'durationchange'. Reading it synchronously is how a
// 120s video was self-healed down to 6s in production. This waits for two
// consecutive equal readings (or a short timeout) before trusting the number.
function getStableDuration(maxWaitMs = 1500) {
  return new Promise((resolve) => {
    const first = player.duration();
    if (!isFinite(first) || first <= 0) {
      resolve(undefined);
      return;
    }

    let lastSeen = first;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      player.off('durationchange', onChange);
      clearTimeout(timer);
      resolve(value);
    };

    const onChange = () => {
      const next = player.duration();
      if (!isFinite(next) || next <= 0) return;
      if (next === lastSeen) {
        // Same value seen twice in a row (this change + the prior baseline) — stable.
        finish(next);
      }
      lastSeen = next;
    };
    player.on('durationchange', onChange);

    // No further durationchange within the window — treat the last value seen as stable.
    const timer = setTimeout(() => finish(lastSeen), maxWaitMs);
  });
}

// Self-heal duration on first play: fill in a stored duration that is MISSING.
// The server only ever fills an empty one (POST /api/duration never changes a
// stored length), so a video that has one is left alone. The reading is
// stabilised first (see getStableDuration): a fill is written once, so a
// transient buffer-span reading must not be the one that lands.
async function maybeHealDuration(videoData) {
  const storedDuration = Number(videoData.duration) || 0;
  if (storedDuration > 0) {
    player.hasHealedDuration = true;
    return;
  }
  const firstRead = player.duration();
  // No reading yet: try again on the next play.
  if (!isFinite(firstRead) || firstRead <= 0) return;
  player.hasHealedDuration = true;
  const stable = await getStableDuration();
  if (stable && isFinite(stable) && stable > 0) {
    healDuration(videoData, stable);
  }
}

// Increment view count
async function incrementViewCount(videoData) {
  try {
    const response = await fetch('/api/view', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        owner: videoData.owner,
        permlink: videoData.permlink,
        type: videoData.type
      })
    });
    
    if (response.ok) {
      debugLog('View count incremented');
    }
  } catch (error) {
    console.error('Error incrementing view count:', error);
  }
}

// ---------------------------------------------------------------------------
// Watch-duration heartbeat (server-measured, anti-forge).
// Mirrors the snapieaudio listen tracker: /api/watch/start opens a server-side
// session bound to (sid, owner, permlink, ip) via an HMAC token; /api/watch/beat
// is sent (throttled) while the video is genuinely playing. The server credits
// only the real wall-clock gap it measures between beats, so watch time can't be
// forged with a single request. Each session upserts ONE row into `view-durations`
// with watchedSeconds + watchedPct + ip + video. Runs regardless of the view
// counter — /play tracks duration without counting a view.
// ---------------------------------------------------------------------------
/**
 * Show or hide the Sponsored label over the break.
 *
 * Created lazily inside the player element so it inherits fullscreen and sits above
 * the video. Text comes from the server (`ad.label`) rather than being hardcoded, so
 * the wording can change without shipping a player build.
 */
let sponsorLabelEl = null;
let sponsorResumeEl = null;
let sponsorBuiltFor = null;

/**
 * Player chrome while a video roll is on screen. A class on the player root, so the
 * decision lives in CSS and nothing has to remember which controls were hidden in
 * order to put them back.
 */
function setRollChrome(inside) {
  const host = player && player.el && player.el();
  if (!host) return;
  host.classList.toggle('vjs-roll-playing', !!inside);
}

/**
 * Player chrome in the seconds BEFORE the spot, while the countdown is on screen.
 *
 * Deliberately not setRollChrome: that hides the whole control bar, which is right
 * while somebody else's video is playing and wrong here, where the creator's video is
 * still running and the viewer should keep pause, volume and fullscreen. Only the
 * scrubber goes, and it dims rather than disappearing — a bar that vanished for three
 * seconds and came back would read as the player glitching.
 */
function setImminentChrome(locked) {
  const host = player && player.el && player.el();
  if (!host) return;
  host.classList.toggle('vjs-roll-imminent', !!locked);
}

/* Below this width the disclosure collapses to a single line.
 *
 * A judgement about the PLAYER, not the device. The detailed card is fine on a
 * full-size player and covers a quarter of a small embed, and an embed can be small on
 * any device — which is why this is measured from the player element rather than from
 * the viewport or the user agent.
 */
const SPONSOR_COMPACT_PX = 480;

function sponsorIsCompact() {
  try {
    const el = player && player.el && player.el();
    const w = el ? el.getBoundingClientRect().width : 0;
    return w > 0 && w < SPONSOR_COMPACT_PX;
  } catch (_) {
    return false;
  }
}

function updateSponsorLabel(show) {
  if (!show) {
    if (sponsorLabelEl) sponsorLabelEl.style.display = 'none';
    return;
  }
  const host = player && player.el && player.el();
  if (!host) return;
  const info = adBreak.info || {};
  const brand = info.brand || {};

  // Rebuilt only when the spot changes, not on every timeupdate: the countdown is
  // the one part that ticks, and it is updated in place below.
  if (!sponsorLabelEl || sponsorBuiltFor !== info.sid) {
    if (sponsorLabelEl && sponsorLabelEl.parentNode) sponsorLabelEl.parentNode.removeChild(sponsorLabelEl);
    sponsorBuiltFor = info.sid;

    // An anchor when there is somewhere to go, a plain div otherwise, so the
    // overlay never looks clickable while doing nothing. The href points at the
    // stitcher, which counts the click and then redirects — the advertiser's real
    // address is never in the page.
    const clickUrl = brand.clickUrl || null;
    sponsorLabelEl = document.createElement(clickUrl ? 'a' : 'div');
    sponsorLabelEl.className = 'vjs-sponsor-note' + (clickUrl ? ' vjs-sponsor-link' : '');
    if (clickUrl) {
      sponsorLabelEl.href = clickUrl;
      sponsorLabelEl.target = '_blank';
      sponsorLabelEl.rel = 'noopener noreferrer';
      sponsorLabelEl.setAttribute(
        'aria-label',
        'Open ' + (brand.productName || 'the advertiser') + "'s website in a new tab",
      );
      // videojs swallows clicks on its own surface, and a click here must never
      // also toggle play/pause.
      sponsorLabelEl.addEventListener('click', (e) => e.stopPropagation());
    }

    /* ONE LINE, in this order: who it is from, what it is, and how long is left.
     *
     * It was a stacked card — a 57px logo, the advertiser's handle on its own line,
     * the product name, the slogan under it, then the countdown — and on a small
     * player it covered the top-left quarter of the ad it was labelling. The viewer
     * could not see the thing being advertised, which serves nobody: not the
     * advertiser who paid for the frame, and not the disclosure, which only has to be
     * legible.
     *
     * So: a small logo, "Ad · @account", the product name, the slogan, the countdown.
     * The slogan is the only part that can be any length, so it is the only part
     * allowed to scroll.
     */
    const logo = document.createElement(brand.logoUrl ? 'img' : 'span');
    logo.className = 'vjs-sponsor-logo';
    if (brand.logoUrl) { logo.src = brand.logoUrl; logo.alt = ''; logo.loading = 'lazy'; }
    sponsorLabelEl.appendChild(logo);

    const from = document.createElement('span');
    from.className = 'vjs-sponsor-from';
    /* Just the disclosure word. The Hive handle was the longest thing on the row and
     * the least useful: the logo and the product name already say whose ad this is,
     * and every character here is a character of somebody's video covered up. */
    from.textContent = 'Ad';
    sponsorLabelEl.appendChild(from);

    if (brand.productName) {
      const n = document.createElement('strong');
      n.className = 'vjs-sponsor-name';
      n.textContent = brand.productName;
      sponsorLabelEl.appendChild(n);
    }

    if (brand.slogan) {
      /* Scrolls only when it does not fit.
       *
       * An advertiser writes whatever length of slogan they like, and the overlay
       * cannot grow to match without eating the frame again. Short ones sit still,
       * which is what most are; long ones move so they can still be read in full. The
       * threshold is characters rather than a measured width because the measurement
       * is not available until it is in the document, and being a little wrong here
       * costs a scroll that was not needed rather than text nobody can read. */
      const wrap = document.createElement('span');
      wrap.className = 'vjs-sponsor-slogan';
      const sl = document.createElement('span');
      sl.className = 'vjs-sponsor-slogan-text';
      sl.textContent = brand.slogan;
      if (String(brand.slogan).length > SLOGAN_SCROLL_CHARS) {
        wrap.classList.add('vjs-sponsor-slogan-scroll');
        // Duplicated so the loop has no gap at the wrap-around.
        const copy = sl.cloneNode(true);
        copy.setAttribute('aria-hidden', 'true');
        wrap.appendChild(sl);
        wrap.appendChild(copy);
      } else {
        wrap.appendChild(sl);
      }
      sponsorLabelEl.appendChild(wrap);
    }

    sponsorResumeEl = document.createElement('span');
    sponsorResumeEl.className = 'vjs-sponsor-resume';
    sponsorLabelEl.appendChild(sponsorResumeEl);

    host.appendChild(sponsorLabelEl);
  }

  // Re-evaluated every tick, not at build time: a player can be resized or taken
  // fullscreen mid-spot, and the layout should follow it.
  if (sponsorLabelEl) sponsorLabelEl.classList.toggle('vjs-sponsor-compact', sponsorIsCompact());

  // The wait, ticking in whole seconds. Held at "in a moment" rather than 0: the
  // last tick is over before the number could be read.
  const t = (player && isFinite(player.currentTime())) ? player.currentTime() : 0;
  const remain = adBreak.secondsRemaining(t);
  if (sponsorResumeEl) {
    /* Both wordings, and the LAYOUT picks one. A full-size player has room to say what
     * the number means; a small embed has room for the number. Two spans rather than
     * two strings, so the choice belongs to the CSS that owns the layout and cannot
     * drift from it. */
    const left = remain == null ? null : Math.ceil(remain);
    sponsorResumeEl.innerHTML = '';
    if (left != null) {
      const lead = document.createElement('span');
      lead.className = 'vjs-sponsor-resume-lead';
      lead.textContent = 'Video continues in ';
      const num = document.createElement('span');
      num.textContent = left > 0 ? left + 's' : 'a moment';
      sponsorResumeEl.appendChild(lead);
      sponsorResumeEl.appendChild(num);
    }
  }

  sponsorLabelEl.style.display = 'flex';
}

// How many seconds of warning a viewer gets before the break: AD_COUNTDOWN_FROM,
// imported from adBreak.js. It sizes the seek lock as well as the hint, and the two
// have to be the same window or the warning names a second the lock then refuses.

/**
 * The pre-roll warning: "Ad in 3" counting down to the break.
 *
 * Deliberately separate from the disclosure overlay: it appears BEFORE the spot,
 * belongs to the content the viewer is still watching, and sits in the opposite
 * corner so it never covers the disclosure that follows it.
 */
let adCountdownEl = null;
function updateAdCountdown(secs) {
  if (secs == null) {
    if (adCountdownEl) adCountdownEl.style.display = 'none';
    return;
  }
  if (!adCountdownEl) {
    const host = player && player.el && player.el();
    if (!host) return;
    adCountdownEl = document.createElement('div');
    adCountdownEl.className = 'vjs-ad-countdown';
    host.appendChild(adCountdownEl);
  }
  adCountdownEl.textContent = 'Ad in ' + secs;
  adCountdownEl.style.display = 'block';
}

/**
 * A click target over the burned-in banner.
 *
 * The banner itself is composited into the video by the stitcher, so there is
 * nothing here to draw — only somewhere to click. Positioned from the placement
 * percentages the server reports rather than guessed, so the target sits exactly
 * where the pixels are, and only while the banner is actually on screen.
 */
let bannerClickEl = null;
// The close button that sits with it. Built and torn down together.
let bannerCloseEl = null;
/* How much playback to leave untouched when a banner is closed.
 *
 * 🚨 MEASURED, not guessed. We know nothing about the viewer's connection or device,
 * and any fixed number is wrong for somebody: too small on a phone on a bad signal and
 * it stalls, large enough for that phone and the banner outstays its welcome on fibre.
 *
 * The player already knows what it needs. VHS measures its own throughput, and the
 * playlist declares the rendition's bitrate and segment length, so how long a
 * replacement segment takes is arithmetic rather than a hunch:
 *
 *     seconds to fetch one segment = segment length x rendition bitrate / throughput
 *
 * The margin is a segment (the one being played through) plus several fetches' worth
 * of slack, so a connection that is just barely keeping up still gets its replacement
 * in time. Clamped at both ends: never less than a segment and a half, because
 * anything under that cannot survive a single slow response, and never more than half
 * a minute, because past that the banner has effectively not been closed.
 *
 * Falls back to a deliberately generous number when the measurements are missing. An
 * over-long margin costs a few extra seconds of banner; a short one costs a stall,
 * and only one of those is worth avoiding. */
const BANNER_MARGIN_MIN_S = 9;
const BANNER_MARGIN_MAX_S = 30;
const BANNER_MARGIN_FALLBACK_S = 15;

function bannerRemoveMargin(tech) {
  try {
    const vhs = tech && tech.vhs;
    const pc = vhs && (vhs.playlistController_ || vhs.masterPlaylistController_);
    const playlists = (pc && pc.mainPlaylistLoader_) || (vhs && vhs.playlists);
    const media = playlists && playlists.media && playlists.media();
    const target = Number(media && media.targetDuration) || 0;
    // What VHS has actually measured, in bits per second.
    const throughput = Number(vhs && vhs.bandwidth) || 0;
    // What this rendition costs, from the playlist itself.
    const bitrate = Number(media && media.attributes && media.attributes.BANDWIDTH) || 0;
    if (!target || !throughput || !bitrate) return BANNER_MARGIN_FALLBACK_S;

    const fetchSeconds = (target * bitrate) / throughput;
    // One segment to play through, plus three fetches of slack. Three because a single
    // slow response should not be able to catch us out, and the cost of being wrong in
    // this direction is only that the banner lingers.
    const wanted = target + (fetchSeconds * 3);
    return Math.min(BANNER_MARGIN_MAX_S, Math.max(BANNER_MARGIN_MIN_S, wanted));
  } catch (_) {
    return BANNER_MARGIN_FALLBACK_S;
  }
}
let bannerBuiltFor = null;
/**
 * The Skip control on a spot: bottom-right, above the control bar.
 *
 * One element with two states so it never moves under the cursor. Waiting is a plain
 * div, not a button: a control that looks pressable and does nothing is worse than one
 * that plainly is not ready yet.
 *
 * Pressing it tells the server (which counts the spot as watched, since the button only
 * exists after the threshold) and seeks to the end of the break. The spot is spliced
 * INTO the playlist, so moving the playhead past it is the whole of skipping.
 */
let skipEl = null;
function updateSkipControl(state) {
  if (!state) {
    if (skipEl) skipEl.style.display = 'none';
    return;
  }
  const host = player && player.el && player.el();
  if (!host) return;
  if (!skipEl) {
    skipEl = document.createElement('button');
    skipEl.type = 'button';
    skipEl.className = 'vjs-ad-skip';
    // Must not also reach the video surface, or the click toggles play/pause.
    skipEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (skipEl.dataset.ready !== '1') return;
      try { adBreak.recordSkip(); } catch (_) { /* the skip still happens */ }
      const to = adBreak.endOfBreak();
      if (isFinite(to)) { try { player.currentTime(to); } catch (_) { /* it plays out */ } }
    });
    host.appendChild(skipEl);
  }
  const ready = !!state.ready;
  skipEl.dataset.ready = ready ? '1' : '0';
  skipEl.className = 'vjs-ad-skip' + (ready ? ' vjs-ad-skip-ready' : ' vjs-ad-skip-waiting');
  skipEl.textContent = ready
    ? 'Skip ad'
    : 'Skip in ' + Math.max(1, Math.ceil(Number(state.until) || 0));
  skipEl.style.display = 'inline-flex';

  /* 🚨 THE CORNER, unless the controls are actually ON SCREEN.
   *
   * Reserving room for the control bar all the time is what put this button a third
   * of the way up the picture: during a spot the viewer is not touching anything, so
   * video.js fades the bar to `opacity: 0` while LEAVING it in layout at full height.
   * Measuring it therefore reserved space under a bar nobody could see.
   *
   * So the button sits in the bottom-right corner, and only lifts while the bar is
   * genuinely visible — which is also the only time it could be covered by it. Run
   * every tick, so it follows the controls fading in and out. */
  const bar = host.querySelector('.vjs-control-bar');
  let lift = 12;
  if (bar) {
    const cs = window.getComputedStyle(bar);
    const onScreen = cs.display !== 'none'
      && cs.visibility !== 'hidden'
      && parseFloat(cs.opacity || '1') > 0.05;
    if (onScreen) lift = Math.round(bar.getBoundingClientRect().height + 8);
  }
  skipEl.style.bottom = lift + 'px';
}

/* Draw the banner ourselves, when the server handed us the creative instead of
 * burning it in. Mobile only — see the request above for why.
 *
 * Positioned by the SAME placement percentages the burned version uses, so the two
 * look alike and the geometry has one definition. The disclosure is drawn here too:
 * a burned banner carries its label in the pixels, and an overlay has to draw its
 * own. It is not optional in either case.
 */
/* ─── The ticker ─────────────────────────────────────────────────────────────
 *
 * One line crawling along the top of the frame: a fixed "Ad" label, then the
 * advertiser's avatar, @name, product and message moving right to left. Same markup and
 * rules as the 3speak.tv watch page (components/ads/TickerCrawl.jsx there):
 *
 * - it crosses ONCE in the booked seconds, and freezes while the video is paused;
 * - it counts as SEEN only after its whole crossing was watched: playback time that
 *   advanced with the strip on screen and the tab in front. A seek out of the window
 *   throws a partial run away. Only then is the impression reported and the ad put in
 *   the seen-list, so the browser agrees with the checker;
 * - a click goes to OUR origin, which counts it and redirects to the approved link.
 *
 * Along the TOP of the frame, so it never competes with the control bar. The 3Speak
 * logo (top-left) and the muted-autoplay button (top-right) sit on the band's ends.
 */
let tickerEl = null;
let tickerFor = null;
let tickerWatch = { seconds: 0, lastT: null, done: false };

function resetTicker() {
  if (tickerEl && tickerEl.parentNode) tickerEl.parentNode.removeChild(tickerEl);
  tickerEl = null;
  tickerFor = null;
  tickerWatch = { seconds: 0, lastT: null, done: false };
}

function buildTicker(info) {
  const el = document.createElement('div');
  el.className = 'vjs-ticker';
  el.style.setProperty('--ticker-duration', Math.max(3, Number(info.durationSeconds) || 15) + 's');

  const label = document.createElement('span');
  label.className = 'vjs-ticker-label';
  label.textContent = info.label || 'Ad';
  el.appendChild(label);

  const win = document.createElement(info.clickUrl ? 'a' : 'span');
  win.className = 'vjs-ticker-window';
  if (info.clickUrl) {
    win.href = info.clickUrl;
    win.target = '_blank';
    win.rel = 'noopener noreferrer sponsored';
    win.setAttribute('aria-label', 'Open ' + (info.productName || 'the advertiser') + ' in a new tab');
    // Never let a tap reach video.js, which would toggle playback instead.
    ['click', 'pointerdown', 'touchstart'].forEach((ev) => win.addEventListener(ev, (e) => e.stopPropagation()));
  }

  const track = document.createElement('span');
  track.className = 'vjs-ticker-track';
  const content = document.createElement('span');
  content.className = 'vjs-ticker-content';
  if (info.account) {
    const img = document.createElement('img');
    img.className = 'vjs-ticker-avatar';
    img.src = 'https://images.hive.blog/u/' + encodeURIComponent(info.account) + '/avatar/small';
    img.alt = '';
    content.appendChild(img);
    const who = document.createElement('strong');
    who.className = 'vjs-ticker-account';
    who.textContent = '@' + info.account;
    content.appendChild(who);
  }
  if (info.productName) {
    const prod = document.createElement('span');
    prod.className = 'vjs-ticker-product';
    prod.textContent = info.productName;
    content.appendChild(prod);
  }
  const msg = document.createElement('span');
  msg.className = 'vjs-ticker-message';
  // textContent, never innerHTML: this is advertiser-written text.
  msg.textContent = info.message;
  content.appendChild(msg);
  track.appendChild(content);
  win.appendChild(track);
  el.appendChild(win);
  return el;
}

/* The 'hold' style: ease in from the right, readable for the middle 60% of the booked
 * seconds, ease out to the left. A line that fits stops centred; a longer one rests
 * with its start just inside the left edge, pans slowly until its end is in view and
 * rests there a moment before leaving.
 * Measured once it is on the page and again when the player changes size
 * (fullscreen). Same positions and keyframes as the site's TickerCrawl, so the
 * /advertise preview is what an embed shows too. */
const TICKER_HOLD_EDGE = 12;
function fitTickerHold(el) {
  const win = el.querySelector('.vjs-ticker-window');
  const content = el.querySelector('.vjs-ticker-content');
  if (!win || !content) return;
  const w = win.clientWidth;
  const c = content.scrollWidth;
  const measured = w > 0 && c > 0;
  el.classList.toggle('is-hold', measured);
  if (!measured) return;
  const fits = c <= w - 2 * TICKER_HOLD_EDGE;
  const start = fits ? Math.round((w - c) / 2) : TICKER_HOLD_EDGE;
  const end = fits ? start : Math.round(w - c - TICKER_HOLD_EDGE);
  el.style.setProperty('--ticker-from', w + 'px');
  el.style.setProperty('--ticker-start', start + 'px');
  el.style.setProperty('--ticker-end', end + 'px');
  el.style.setProperty('--ticker-to', -c + 'px');
  // The entry's ease-out ends at the pan's speed, so it slows into the pan rather than
  // stopping first. Same formula as TickerCrawl's holdEntryEase().
  const entry = w - start;
  const pan = start - end;
  const k = entry > 0 ? Math.min(1, (0.4 * Math.max(0, pan)) / entry) : 0;
  el.style.setProperty('--ticker-in-ease', 'cubic-bezier(0.2, 0.9, 0.65, ' + (1 - k * 0.35).toFixed(3) + ')');
}

function updateTicker(currentTime) {
  const info = adBreak.tickerInfo;
  const dur = player && isFinite(player.duration()) ? player.duration() : 0;
  const on = !!info && adBreak.isTickerVisible(currentTime, dur);
  /* A video spot cutting in mid-crossing PAUSES the ticker rather than ending it: hidden
   * and frozen while the spot plays, then carrying on from the same point with its
   * watched seconds kept. Throwing the run away there meant a ticker sharing a playback
   * with an early spot could never complete, and so was never counted. */
  if (!on && tickerEl && adBreak.isInside(currentTime) && !tickerWatch.done) {
    tickerEl.style.display = 'none';
    tickerEl.classList.add('is-paused');
    tickerWatch.lastT = null;
    return;
  }
  if (!on) {
    // Out of the window: hide it and forget a partial run. A crossing that has been
    // watched stays watched.
    if (tickerEl) { tickerEl.remove(); tickerEl = null; tickerFor = null; }
    if (!tickerWatch.done) { tickerWatch.seconds = 0; tickerWatch.lastT = null; }
    return;
  }
  const host = player && player.el && player.el();
  if (!host) return;
  // Rebuilt on every entry into the window, so a viewer who scrubs back in sees it
  // crawl from the start rather than from wherever it was left.
  if (!tickerEl || tickerFor !== info.adKey) {
    if (tickerEl) tickerEl.remove();
    tickerEl = buildTicker(info);
    tickerFor = info.adKey;
    if (player.paused()) tickerEl.classList.add('is-paused');
    host.appendChild(tickerEl);
    if (info.style === 'hold') {
      const el = tickerEl;
      fitTickerHold(el);
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => { if (el.isConnected) fitTickerHold(el); else ro.disconnect(); });
        ro.observe(el);
      }
    }
  }
  // Back from a spot that paused it.
  if (tickerEl.style.display === 'none') {
    tickerEl.style.display = '';
    if (!player.paused()) tickerEl.classList.remove('is-paused');
  }

  const playing = !player.paused() && document.visibilityState === 'visible';
  if (playing && tickerWatch.lastT != null) {
    const dt = currentTime - tickerWatch.lastT;
    // Normal playback only: a jump inside the window is not time watched.
    if (dt > 0 && dt <= 1.5) tickerWatch.seconds += dt;
  }
  tickerWatch.lastT = playing ? currentTime : null;
  const booked = Number(info.durationSeconds) || 0;
  if (!tickerWatch.done && booked > 0 && tickerWatch.seconds >= booked * 0.95) {
    tickerWatch.done = true;
    try { adBreak.tickerWatched(); } catch (_) { /* an unreported impression is not a crash */ }
  }
}

let bannerOverlayEl = null;
let bannerOverlayFor = null;
let bannerShownReported = false;
let bannerShownSince = 0;

function updateBannerOverlay(show) {
  const ov = adBreak.bannerOverlay;
  if (!show || !ov || (!ov.imageUrl && !ov.videoUrl)) {
    if (bannerOverlayEl) bannerOverlayEl.style.display = 'none';
    return;
  }
  const host = player && player.el && player.el();
  if (!host) return;

  const key = ov.imageUrl || ov.videoUrl;
  if (!bannerOverlayEl || bannerOverlayFor !== key) {
    if (bannerOverlayEl && bannerOverlayEl.parentNode) bannerOverlayEl.parentNode.removeChild(bannerOverlayEl);
    bannerOverlayFor = key;
    const info = adBreak.bannerInfo || {};
    const pl = info.placement || {};

    bannerOverlayEl = document.createElement('div');
    bannerOverlayEl.className = 'vjs-banner-overlay';
    bannerOverlayEl.style.width = (Number(pl.widthPct) || 60) + '%';
    // Exactly where it was booked. The advertiser bought a position in the frame.
    bannerOverlayEl.style.bottom = (Number(pl.bottomPct) || 6) + '%';
    bannerOverlayEl.style.maxHeight = (Number(pl.maxHeightPct) || 15) + '%';
    /* 🚨 AND AN ASPECT RATIO, or the box has no height at all.
     *
     * Width and max-height give it no size of its own, so the container collapsed to
     * zero and the creative inside it — sized at height:100% of an auto-height parent —
     * rendered as nothing. The close button is absolutely positioned, so it was the one
     * thing still visible: an x floating over no banner.
     *
     * The burned click target has always set this, for the same reason. Same number
     * from the same placement, so the drawn banner occupies exactly the box the burned
     * one would have. */
    bannerOverlayEl.style.aspectRatio = String(Number(pl.aspect) || 5.6);

    /* The creative. Silent, because a banner shares the frame with something the
     * viewer chose and does not get to take over their sound.
     *
     * NOT looped. The burned version stopped looping when the rule became that an
     * advertiser books a number of seconds and supplies a creative that long; a drawn
     * one that kept restarting would have run longer than the booking it came from. */
    let media;
    if (ov.videoUrl) {
      media = document.createElement('video');
      media.muted = true;
      media.loop = false;
      media.playsInline = true;
      media.autoplay = true;
      if (Hls.isSupported()) {
        const h = new Hls({ maxBufferLength: 10 });
        h.loadSource(ov.videoUrl);
        h.attachMedia(media);
        media.__hls = h;
      } else {
        media.src = ov.videoUrl;
      }
    } else {
      media = document.createElement('img');
      media.src = ov.imageUrl;
      media.alt = '';
    }
    media.className = 'vjs-banner-overlay-media';

    /* Re-shape the box to the creative once its real proportions are known.
     *
     * The server sends no aspect for a banner (placement.aspect is null), so the 5.6
     * above is only a placeholder that gives the box a height before anything has
     * loaded. Left at the placeholder the box is taller than the artwork inside it,
     * and the close button then sits in the corner of the BOX — floating above the
     * banner rather than on it, which is exactly where it looked wrong. */
    const box = bannerOverlayEl;
    const fitBox = (w, h) => {
      if (w > 0 && h > 0) box.style.aspectRatio = String(w / h);
    };
    if (ov.videoUrl) {
      media.addEventListener('loadedmetadata', () => fitBox(media.videoWidth, media.videoHeight));
    } else {
      media.addEventListener('load', () => fitBox(media.naturalWidth, media.naturalHeight));
    }

    bannerOverlayEl.appendChild(media);

    // Required disclosure, in the banner's own corner so it travels with the ad.
    const label = document.createElement('span');
    label.className = 'vjs-banner-overlay-label';
    label.textContent = ov.label || 'Ad';
    bannerOverlayEl.appendChild(label);

    // The whole thing is the click target when there is somewhere to go.
    const clickUrl = (info.brand && info.brand.clickUrl) || null;
    if (clickUrl) {
      const a = document.createElement('a');
      a.className = 'vjs-banner-overlay-hit';
      a.href = clickUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.setAttribute('aria-label', 'Open ' + ((info.brand && info.brand.productName) || 'the advertiser') + "'s website in a new tab");
      a.addEventListener('click', (e) => e.stopPropagation());
      bannerOverlayEl.appendChild(a);
    }

    // Close. Instant here: there is nothing to re-download, only an element to hide.
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'vjs-banner-overlay-close';
    x.setAttribute('aria-label', 'Close this ad');
    x.textContent = '\u00d7';
    /* Every gesture, not just click. video.js toggles playback from a tap on its own
     * surface, and on touch that handler runs on pointerdown — so stopping the click
     * alone still let a tap pause the video on its way past. */
    /* 🚨 CLOSES ON THE DOWN EVENT, NOT ON `click`.
     *
     * The very guard that stops a tap reaching video.js — preventDefault() on
     * touchstart and pointerdown — also suppresses the click the browser would have
     * synthesised afterwards. So the button swallowed the tap and then never heard
     * about it, and on a phone the x did nothing at all. Acting on the down event is
     * what a close button wants anyway. */
    let closed = false;
    const closeBanner = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      if (closed) return;
      closed = true;
      if (bannerOverlayEl) bannerOverlayEl.style.display = 'none';
      bannerOverlayFor = null;
      try { adBreak.dismissBanner(); } catch (_) { /* it is already hidden */ }
    };
    ['pointerdown', 'touchstart', 'mousedown'].forEach((ev) => {
      x.addEventListener(ev, closeBanner, { passive: false });
    });
    // Kept for the keyboard, and for anything that fires no pointer event at all.
    x.addEventListener('click', closeBanner);
    bannerOverlayEl.appendChild(x);

    host.appendChild(bannerOverlayEl);
    bannerShownSince = Date.now();
    bannerShownReported = false;
  }
  bannerOverlayEl.style.display = 'block';

  /* No measuring here any more. The overlay sits UNDER .vjs-control-bar, so the bar
   * wins the hit test wherever they overlap and gives it back the moment the controls
   * fade, which is the same rule the burned banner's click target has always used.
   * Trimming the anchor as well would have made the banner unclickable in exactly the
   * state where nothing is in front of it. */

  // Same wait as the burned one, from the same server-sent threshold.
  const nowT = (player && isFinite(player.currentTime())) ? player.currentTime() : 0;
  const xEl = bannerOverlayEl.querySelector('.vjs-banner-overlay-close');
  if (xEl) xEl.style.display = adBreak.bannerClosable(nowT) ? 'flex' : 'none';

  /* Reported once, after it has actually been on screen for what was booked.
   *
   * The server refuses an early claim as well, so this is belt and braces rather than
   * the only guard — but claiming honestly from here means the refusal never has to
   * fire in normal use. */
  const booked = Number((adBreak.bannerInfo || {}).durationSeconds) || 0;
  if (!bannerShownReported && booked > 0 && (Date.now() - bannerShownSince) >= booked * 1000) {
    bannerShownReported = true;
    try { adBreak.reportBannerShown(); } catch (_) { /* an unreported impression is not a crash */ }
  }
}

function updateBannerClick(show) {
  // An overlay banner draws its own click target, so this one must stay out of the way.
  if (adBreak.bannerOverlay) { if (bannerClickEl) bannerClickEl.style.display = 'none'; if (bannerCloseEl) bannerCloseEl.style.display = 'none'; return; }
  const info = adBreak.bannerInfo;
  const clickUrl = info && info.brand && info.brand.clickUrl;
  if (!show || !clickUrl) {
    if (bannerClickEl) bannerClickEl.style.display = 'none';
    if (bannerCloseEl) bannerCloseEl.style.display = 'none';
    return;
  }
  if (!bannerClickEl || bannerBuiltFor !== clickUrl) {
    if (bannerClickEl && bannerClickEl.parentNode) bannerClickEl.parentNode.removeChild(bannerClickEl);
    const host = player && player.el && player.el();
    if (!host) return;
    bannerBuiltFor = clickUrl;
    bannerClickEl = document.createElement('a');
    bannerClickEl.className = 'vjs-banner-click';
    bannerClickEl.href = clickUrl;
    bannerClickEl.target = '_blank';
    bannerClickEl.rel = 'noopener noreferrer';
    bannerClickEl.setAttribute(
      'aria-label',
      'Open ' + ((info.brand && info.brand.productName) || info.advertiser || 'the advertiser') + "'s website in a new tab",
    );
    // Must not also reach the video surface, or the click toggles play/pause.
    bannerClickEl.addEventListener('click', (e) => e.stopPropagation());

    const pl = info.placement || {};
    // Percentages of the FRAME, which is what the stitcher burned against, so the
    // target tracks the banner through resizes and fullscreen without recalculating.
    const widthPct = Number(pl.widthPct) || 60;
    const bottomPct = Number(pl.bottomPct) || 6;
    const aspect = Number(pl.aspect) || 5.6;
    const maxHeightPct = Number(pl.maxHeightPct) || 15;
    bannerClickEl.style.width = widthPct + '%';
    bannerClickEl.style.bottom = bottomPct + '%';
    bannerClickEl.style.aspectRatio = String(aspect);
    bannerClickEl.style.maxHeight = maxHeightPct + '%';
    host.appendChild(bannerClickEl);

    /* Close, just above the banner's top-right corner.
     *
     * OUTSIDE the click target, deliberately: inside it, closing an ad would also
     * open the ad. A sibling positioned against the same host, offset off the top of
     * the banner box so it never covers the advertiser's artwork.
     */
    bannerCloseEl = document.createElement('button');
    bannerCloseEl.type = 'button';
    bannerCloseEl.className = 'vjs-banner-close';
    bannerCloseEl.setAttribute('aria-label', 'Close this ad');
    bannerCloseEl.title = 'Close this ad';
    bannerCloseEl.textContent = '\u00d7';
    bannerCloseEl.style.right = ((100 - widthPct) / 2) + '%';
    bannerCloseEl.style.bottom = 'calc(' + bottomPct + '% + ' + maxHeightPct + '%)';
    bannerCloseEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissBanner();
    });
    host.appendChild(bannerCloseEl);
  }
  bannerClickEl.style.display = 'block';
  // The close button waits: see adBreak.bannerClosable. The click target does not —
  // following the ad is something a viewer may do from the first frame.
  const t = (player && isFinite(player.currentTime())) ? player.currentTime() : 0;
  if (bannerCloseEl) bannerCloseEl.style.display = adBreak.bannerClosable(t) ? 'flex' : 'none';
}

/**
 * Close the banner: swap the source, do not try to un-burn what is downloaded.
 *
 * 🚨 The covered seconds keep the SAME segment urls whether or not a banner is on
 * them, so dropping the buffer just refetches the burned bytes and the browser serves
 * them from its own cache. A dismissed session's playlist points those seconds at the
 * CDN original instead, so RELOADING THE SOURCE genuinely changes which files play.
 *
 * The dismiss request is awaited: the playlist is only clean once the server knows, and
 * reloading first is a race the viewer loses about half the time.
 *
 * A spot already passed is retired, because reloading walks the playhead through zero
 * and a spot booked at the start of the video is inside its own window there. Its
 * chrome would otherwise come back over a video that is merely reloading.
 */

/* The shadow player: the same video WITHOUT the banner, buffered and ready.
 *
 * 🚨 This is the only way closing a banner can be instant, and every other approach
 * failed for the same reason. The banner is burned into the pixels, so removing it
 * means replacing bytes the player already downloaded, and replacing them means
 * downloading again — a refetch, a rebuffer, a pause. Source swaps, buffer removals
 * and loader resets are all different ways of paying that cost.
 *
 * So the clean copy is fetched IN ADVANCE, while the banner is still running, into a
 * second hidden element. When the viewer closes the ad there is nothing to fetch: the
 * seconds they are about to watch are already decoded, and the swap is a change of
 * which element is on screen.
 *
 * ⚠️ It costs a second stream for as long as it is alive, so it is alive only while a
 * banner actually is: created when one starts and torn down when it ends. And it is
 * DESKTOP ONLY — mobile browsers throttle or refuse a second simultaneous video, and
 * doubling the decoder load on a phone to save a one-second pause is a bad trade in
 * exactly the place people notice heat and battery.
 */
let shadowEl = null;
let shadowFor = null;
// Set while a dismissal is using the shadow, so the timeupdate tick leaves it alone.
let shadowClaimed = false;
// How far ahead of a banner to start buffering the clean copy.
const SHADOW_LEAD_S = 15;
// Above this, a slogan scrolls instead of being clipped. See updateSponsorLabel.
const SLOGAN_SCROLL_CHARS = 26;

function shadowSourceUrl() {
  try {
    const cur = player.currentSource();
    if (!cur || !cur.src || cur.src.indexOf('/m/') === -1) return null;
    // Same session playlist, asking the server to leave the banner out of it.
    return cur.src + (cur.src.indexOf('?') === -1 ? '?' : '&') + 'nobanner=1';
  } catch (_) { return null; }
}

/* Is this a device that should not be asked to decode two videos at once?
 *
 * 🚨 NOT window.innerWidth. This player is usually in an IFRAME, where the viewport is
 * the size of the embed and not of the screen — a 380px player on a desktop reported
 * 380 and was treated as a phone, so the preloaded copy was never built and every
 * close fell through to a reload. That was silent, because a width check has nothing
 * to report.
 *
 * The question is what the DEVICE can do, so ask about the device: a coarse pointer
 * and touch points are what separate a phone from a small window on a desktop. */
function isHandheld() {
  try {
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const touch = (navigator.maxTouchPoints || 0) > 1;
    const ua = /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(navigator.userAgent || '');
    return (coarse && touch) || ua;
  } catch (_) {
    return false;
  }
}

function ensureShadow() {
  /* Nothing to preload when the banner is DRAWN rather than burned.
   *
   * The shadow's only job is to have clean video ready for the moment a burned banner
   * is closed. An overlay leaves the video untouched, so on a handheld this would be
   * double bandwidth and double decode for a swap that never happens — which is
   * exactly the load a phone should not be carrying. */
  if (adBreak.bannerOverlay) return;
  // One stream is enough on a phone. See isHandheld: this is a question about the
  // DEVICE, and a narrow embed on a desktop is not one.
  if (isHandheld()) {
    return;
  }
  const url = shadowSourceUrl();
  if (!url) {
    return;
  }
  if (shadowFor === url) return;
  teardownShadow('source url changed to ' + url);

  const host = player && player.el && player.el();
  if (!host || !Hls.isSupported()) {
    return;
  }
  shadowBuilds += 1;

  shadowEl = document.createElement('video');
  shadowEl.className = 'vjs-shadow-clean';
  shadowEl.muted = true;            // it is only here to buffer; the main element has the audio
  shadowEl.playsInline = true;
  shadowEl.preload = 'auto';
  host.appendChild(shadowEl);
  shadowFor = url;

  try {
    const hls = new Hls({ maxBufferLength: 30 });
    shadowEl.__hls = hls;
    hls.loadSource(url);
    hls.attachMedia(shadowEl);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      try {
        // Follow the main element, so the clean copy buffers the seconds that are
        // about to be watched rather than the start of the video.
        shadowEl.currentTime = player.currentTime();
        shadowEl.play().catch(() => {});
      } catch (_) { /* it will be caught up at swap time */ }
    });
  } catch (_) { teardownShadow('hls threw while starting'); }
}

let shadowBuilds = 0;
let shadowTeardowns = 0;
let lastTeardownWhy = null;
function teardownShadow(why) {
  if (shadowEl) { shadowTeardowns += 1; lastTeardownWhy = why || 'unspecified'; }
  try { if (shadowEl && shadowEl.__hls) shadowEl.__hls.destroy(); } catch (_) { /* gone */ }
  if (shadowEl && shadowEl.parentNode) shadowEl.parentNode.removeChild(shadowEl);
  shadowEl = null;
  shadowFor = null;
}

/**
 * Switch to the preloaded banner-free copy, if it is ready. Returns whether it was.
 *
 * Nothing is fetched and nothing is discarded: the shadow has been decoding the same
 * seconds without the banner for as long as the banner has been on screen, so this is
 * a change of which element is visible and audible.
 *
 * Refuses unless the shadow has actually buffered past the playhead. One still catching
 * up would stall exactly like a refetch, which is the bug this exists to avoid.
 */
function swapToShadow(at) {
  try {
    let ahead = null;
    if (shadowEl && shadowEl.buffered && shadowEl.buffered.length) {
      ahead = shadowEl.buffered.end(shadowEl.buffered.length - 1) - at;
    }
    if (!shadowEl || shadowEl.readyState < 3 || ahead == null || ahead <= 2) return false;

    const wasPlaying = !player.paused();
    shadowEl.currentTime = at;
    shadowEl.muted = player.muted();
    shadowEl.volume = player.volume();
    shadowEl.classList.add('vjs-shadow-live');
    try { player.pause(); } catch (_) { /* already still */ }
    try { player.el().classList.add('vjs-hidden-under-shadow'); } catch (_) { /* cosmetic */ }
    if (wasPlaying) { const pp = shadowEl.play(); if (pp && pp.catch) pp.catch(() => {}); }
    // It is the element being watched now, so it must never be torn down as "the
    // shadow" again.
    shadowFor = null;
    return true;
  } catch (_) {
    return false;
  }
}

async function dismissBanner() {
  /* 🚨 CLAIM THE SHADOW FIRST, and swap before awaiting anything.
   *
   * adBreak.dismissBanner() clears the banner synchronously, so a timeupdate tick
   * during the await saw no banner and destroyed the preloaded copy — the swap then
   * found `exists: false` and fell through to a refetch. That is why fetches kept
   * appearing on the click however the fast path was written.
   *
   * The swap does not need the server anyway. The shadow is already playing clean
   * content, so switching to it is complete on its own; telling the checker to stop
   * burning is bookkeeping for segments this playback will now never ask for. */
  shadowClaimed = true;
  if (bannerClickEl) bannerClickEl.style.display = 'none';
  if (bannerCloseEl) bannerCloseEl.style.display = 'none';
  try {
    const at = player && isFinite(player.currentTime()) ? player.currentTime() : null;
    const end = adBreak.endOfBreak();
    if (isFinite(end) && at != null && end <= at) adBreak.retireSpot();

    /* Swap FIRST, tell the server after.
     *
     * The shadow is already playing clean content, so the switch is complete without
     * the server hearing about it. Awaiting the request before swapping is what let a
     * timeupdate tick run in between and tear the shadow down; it also put a network
     * round trip in front of a click that should feel instant.
     *
     * The request still goes, unawaited, so segments this playback never reaches are
     * not burned and the dismissal is recorded against the impression. */
    if (swapToShadow(at)) {
      try { adBreak.dismissBanner(); } catch (_) { /* the swap already happened */ }
      return;
    }

    await adBreak.dismissBanner();

    if (at == null) return;

    /* FALLBACK: drop the buffer ahead and let VHS refill it.
     *
     * Reloading the source works but tears down the MediaSource, which costs about a
     * second of black. Nothing needs tearing down: the burned segments are served
     * `no-cache`, so a refetch reaches the server, and a dismissed session answers with
     * a 302 to the plain original. Removing the buffered range ahead of the playhead
     * makes VHS refetch exactly those seconds, and they come back without the banner.
     *
     * ⚠️ THE MARGIN IS THE WHOLE TRICK, and it has to be bigger than it looks.
     *
     * It buys the time VHS needs to fetch a replacement segment before the playhead
     * reaches the hole. At a second and a half it did not: a segment is about six
     * seconds and the round trip plus download regularly outruns that, so playback
     * caught up with the gap and stalled — the exact pause the buffer path exists to
     * avoid.
     *
     * A whole segment of runway is the honest number. The cost is that the banner
     * stays a few seconds longer, which is easy to accept because the CONTROLS vanish
     * on the click: the viewer gets their acknowledgement immediately and the picture
     * catches up. A stall is the thing they would actually notice.
     *
     * `sourceUpdater_` is internal, so this is guarded and falls through to the source
     * swap when it is not there — Safari plays HLS natively and has no VHS at all. The
     * Mac buffer cleanup above already leans on the same API, so it is not a new bet.
     */
    try {
      const tech = player.tech({ IWillNotUseThisInPlugins: true });
      const vhs = tech && tech.vhs;
      /* 🚨 The buffer lives on the PLAYLIST CONTROLLER, not on the VHS handler.
       *
       * `vhs.sourceUpdater_` is undefined in VHS 3.x — it is
       * `vhs.playlistController_.sourceUpdater_`. Reading the wrong one made the guard
       * below false every single time, so this never took the cheap path at all and
       * silently fell through to the source reload. That is the reload you can see in
       * the network tab, and it is why widening margins and resetting loaders changed
       * nothing: none of that code was running.
       *
       * `masterPlaylistController_` is the pre-3.x name, kept so a future downgrade
       * does not quietly reintroduce the same silence. */
      const pc = vhs && (vhs.playlistController_ || vhs.masterPlaylistController_);
      const su = pc && pc.sourceUpdater_;
      if (su && typeof su.remove === 'function') {
        const from = at + bannerRemoveMargin(tech);
        const dur = player.duration();
        const to = isFinite(dur) && dur > from ? dur : from + 600;
        su.remove('video', from, to);
        su.remove('audio', from, to);

        /* 🚨 REMOVING IS NOT ENOUGH. VHS has to be told it no longer has them.
         *
         * The loader tracks which segments it has APPENDED, not what is currently in
         * the buffer, so after a remove it still believes that range is done and never
         * refetches it. Playback simply runs into the hole and stalls — which is why
         * widening the margin only moved the pause later instead of preventing it.
         *
         * resetLoader() clears that bookkeeping (and, unlike resetEverything(), leaves
         * the buffer alone — that one removes from 0 to Infinity and rebuffers the
         * lot). monitorBuffer_() then kicks a refill immediately rather than waiting
         * for the next poll, so the replacement is on its way while the playhead still
         * has its margin to play through. */
        const loader = pc.mainSegmentLoader_;
        if (loader && typeof loader.resetLoader === 'function') loader.resetLoader();
        if (loader && typeof loader.monitorBuffer_ === 'function') loader.monitorBuffer_();
        return;
      }
    } catch (_) { /* fall through to the source swap */ }

    const wasPlaying = player && !player.paused();
    const current = player.currentSource();
    if (!current || !current.src) return;

    const resume = () => {
      if (!wasPlaying || !player || !player.paused()) return;
      const p = player.play();
      if (p && p.catch) p.catch(() => { /* the viewer can press play */ });
    };

    /* 🚨 LISTEN FIRST, then swap.
     *
     * These were attached after player.src(), and a source that resolves quickly fires
     * loadedmetadata before the next statement runs — so the handler was never called,
     * the position was never restored and playback never resumed. The listener has to
     * exist before the thing it is listening for.
     */
    player.one('loadedmetadata', () => {
      try {
        player.currentTime(at);
        /* Play AFTER the seek lands, not alongside it. play() issued while the player
         * is still seeking is routinely interrupted, and video.js rejects the promise
         * rather than retrying. The timeout is the backstop for a seek that never
         * reports, which is common enough on a fresh MediaSource. */
        player.one('seeked', resume);
        setTimeout(resume, 900);
      } catch (_) { /* the viewer can press play */ }
    });

    // src() already loads in video.js; a second load() here can fire loadedmetadata
    // twice and re-run the seek on top of itself.
    player.src(current);
  } catch (_) { /* the banner runs its course */ }
}

/**
 * Who is watching, if the embedding page told us.
 *
 * The player has no session of its own, so this only works when the page passes
 * `?viewer=<hive account>` — the same shape as the existing `private` flag. Without
 * it a Pro subscriber cannot be recognised and WILL be shown ads, so any surface
 * that knows its viewer has to pass this.
 */
function viewerAccount() {
  const q = new URLSearchParams(window.location.search);
  const v = (q.get('viewer') || '').trim().toLowerCase();
  if (/^[a-z][a-z0-9.-]{2,15}$/.test(v)) return v;
  /* Fall back to the name inside a partner token, so a page that passes `vt` does not
   * also have to pass `viewer`.
   *
   * ⚠️ READ, NOT VERIFIED, and that is fine HERE: this value only reaches the ad
   * decision, which recognises a Pro subscriber and caps repeats. Nothing identified is
   * stored by it, and claiming somebody else's name can only cost you ads. The signature
   * is checked where it matters, on the watch session, by the server that holds the key. */
  return viewerTokenClaims()?.v || null;
}

/** The partner token from the URL, or null. */
function viewerToken() {
  const t = (new URLSearchParams(window.location.search).get('vt') || '').trim();
  return t && t.length <= 1024 ? t : null;
}

/** Its claims, decoded WITHOUT verification. Never trust these for anything stored. */
function viewerTokenClaims() {
  try {
    const t = viewerToken();
    if (!t) return null;
    const payload = t.slice(0, t.indexOf('.'));
    if (!payload) return null;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const c = JSON.parse(json);
    const v = String(c.v || '').trim().toLowerCase();
    return /^[a-z][a-z0-9.-]{2,15}$/.test(v) ? { ...c, v } : null;
  } catch { return null; }
}

/** Where the viewer is in the CONTENT, with any stitched ad time removed. */
function playerContentTime() {
  const t = (player && isFinite(player.currentTime())) ? player.currentTime() : 0;
  return adBreak.active ? adBreak.contentTime(t) : t;
}

async function startWatchSession(videoData) {
  if (!videoData || !videoData.owner || !videoData.permlink) return;
  player.watch = { sid: null, token: null, beatMs: 5000, lastBeatAt: 0, starting: true };
  try {
    // Prefer the STORED duration (from the embed-video doc, via /api/embed or
    // /api/watch) over a live player.duration() read — reading the DOM/MSE
    // duration right as playback starts is exactly the race that used to send
    // a transient ~6s buffer-span instead of the real duration (see
    // getStableDuration's comment). The stored value is only missing for a
    // brand-new upload that hasn't been healed yet, so THAT'S the one case
    // worth waiting on a stabilized live reading for.
    const storedDuration = videoData.duration;
    const realDuration = (storedDuration && isFinite(storedDuration) && storedDuration > 0)
      ? storedDuration
      : await getStableDuration();
    const response = await fetch('/api/watch/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner: videoData.owner,
        permlink: videoData.permlink,
        type: videoData.type,
        duration: realDuration,
        position: playerContentTime(),
        source: 'player',
        /* The partner's signed token, when the embedding page passed one. The server
         * verifies it, takes the viewer from it, and records the signing app as the
         * source -- so an embed can credit its own viewers without this player, or the
         * page it sits in, being trusted to name anybody. Absent, the session is
         * anonymous exactly as before. */
        viewerToken: viewerToken() || undefined,
        // Marks the row as ad-free so the inventory forecast stops selling it.
        premium: adBreak.isPremiumViewer,
        private: ['1', 'true', 'yes'].includes((new URLSearchParams(window.location.search).get('private') || '').toLowerCase())
      })
    });
    if (!response.ok) return;
    const data = await response.json();
    // No session when the video has no measurable duration ({ tracked:false }).
    if (!data || !data.sid || !player.watch) return;
    player.watch.sid = data.sid;
    player.watch.token = data.token;
    player.watch.beatMs = (data.beatSeconds || 5) * 1000;
    player.watch.lastBeatAt = Date.now(); // first beat one interval from now
    debugLog('Watch session opened', data.sid);
  } catch (error) {
    debugLog('Could not open watch session:', error);
  } finally {
    if (player.watch) player.watch.starting = false;
  }
}

/**
 * Send one watch heartbeat. Called (throttled) from timeupdate while the video
 * is really advancing, plus a final beat on pause/end/tab-hide. Best-effort —
 * never disrupts playback. Uses sendBeacon on tab-hide so the tail isn't lost.
 */
function watchBeat(useBeacon) {
  const W = player && player.watch;
  if (!W || !W.sid) return;
  W.lastBeatAt = Date.now(); // throttle before the async call so we don't double-fire
  // CONTENT time, not player time. With a spot stitched in, currentTime() runs ahead
  // of the video by the ad's length, and reporting that would credit ad seconds as
  // watch time on the creator's video.
  const position = playerContentTime();
  const rate = (player && player.playbackRate) ? player.playbackRate() : 1;
  // Whether this beat happened with the tab on screen. timeupdate keeps firing
  // for a video playing in a hidden tab, so without this a backgrounded stream
  // accrues watch time exactly like a watched one. Only the incubation goal
  // acts on it -- view durations and ad rewards still count what was played.
  const hidden = typeof document !== 'undefined' && document.visibilityState !== 'visible';
  const payload = JSON.stringify({ sid: W.sid, token: W.token, position, rate, hidden });
  try {
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon('/api/watch/beat', new Blob([payload], { type: 'application/json' }));
      return;
    }
    fetch('/api/watch/beat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true
    }).catch(() => {});
  } catch (error) {
    // best-effort — never disrupt playback
  }
}

/* The creator's turn of the picture (`rotation`, set in 3Speak's edit window).
 *
 * The system's own full screen and Picture-in-Picture play the file as it is, on its
 * side. So a turned video offers no Picture-in-Picture, and where a phone would hand
 * full screen to the system player (iPhone) it fills the page instead. Not in an
 * iframe: there the page IS the frame, and the button would do nothing. */
function applyRotation(videoData) {
  if (!pictureTurn) return;
  pictureTurn.set(Number(videoData && videoData.rotation) || 0);
  const turned = pictureTurn.rotation !== 0;
  player.options_.preferFullWindow = turned && window.parent === window;
  player.disablePictureInPicture(turned);
  if (scrubPreview) scrubPreview.setRotation(pictureTurn.rotation);
}

// Load video into player
async function loadVideoFromData(videoData) {
  if (!player) {
    console.error('Player not initialized');
    return;
  }

  currentVideoData = videoData;
  applyOwnerBranding(videoData.ownerPro);
  setTipVideo(player, videoData);
  player.hasIncrementedView = false;
  player.hasHealedDuration = false;
  player.hasStartedWatchSession = false;
  player.watch = null;
  player.triedFallback = false;
  renditionGuard.reset();

  // Set poster/thumbnail if available
  if (videoData.thumbnail) {
    debugLog('Setting thumbnail', videoData.thumbnail);
    player.poster(videoData.thumbnail);
  } else {
    debugLog('No thumbnail available for this video');
  }

  // Ask whether this playback carries a sponsor spot. A stitched manifest plays the
  // ad inline; anything less than a clear yes falls straight through to the content
  // URL, because no ad is always better than no video.
  adBreak.reset();
  resetTicker();
  applyRotation(videoData); // after the reset: the last video's spot says nothing about this one
  applyTimeline(videoData);
  let primaryUrl = videoData.videoUrl;
  try {
    // 🚨 NEVER ON A SHORT. The only slot that fits inside a short is a pre-roll, and
    // a 15-second spot in front of a 12-second short delivers an impression to
    // someone who never wanted the content — which is why shorts have their own
    // format (shorts_roll) played BETWEEN them rather than inside one.
    //
    // The shorts FEED honoured this by never asking. This player asks for anything
    // it is handed, so a short opened as an embed got a roll spliced into it. The
    // server refuses too, but not asking is the better fix: it is one condition on
    // data the player already has, and it does not depend on the API being the one
    // that remembers.
    //
    // The FLAG, not the length. Length was never the test — the shorts that surfaced
    // this are 61-68s, past any threshold anyone would pick.
    //
    // 🚨 NEVER ON A PLACEHOLDER either. A processing / deleted / failed video plays a
    // stock notice clip, not the creator's content: a roll in front of "this video was
    // deleted" bills an advertiser for an impression on nothing, and the banner and
    // ticker would run across a notice that has no audience. The server says which it
    // is, so this is the same one-condition skip as the short.
    //
    // 🚨 NOT WHEN STRICT IS ASKED FOR (?strict=1), whether or not the server could
    // honour it: a sponsor break swaps in a manifest from the ad server, strict is
    // there to see where the video itself plays from, and a check is not an audience.
    const stitched = (videoData.short === true || videoData.isPlaceholder || getUrlParams().strict) ? null : await adBreak.request({
      owner: videoData.owner,
      permlink: videoData.permlink,
      viewer: viewerAccount(),
      manifestUrl: videoData.videoUrl,
      /* Burned on desktop, drawn in the page on a handheld.
       *
       * Burning is unblockable, which is the whole reason it exists, and desktop can
       * afford it: the clean copy is preloaded alongside so closing the banner is a
       * swap between two decoded streams rather than a refetch.
       *
       * A phone cannot. Removing burned pixels means replacing bytes already
       * downloaded, the only way to do that without a pause is a second video stream,
       * and mobile browsers will not reliably give us one. So there the creative is
       * handed over and drawn, where closing it is hiding an element.
       *
       * The trade is only made where it has to be: an overlay can be hidden by a
       * filter rule, and that is accepted on the device where the alternative is an ad
       * nobody can close. */
      /* ALWAYS drawn, never burned into the picture.
       *
       * Burning it in meant closing it needed a second, banner-free copy of the video
       * downloaded in parallel and swapped in at the moment of the click — the shadow
       * machinery below — and that swap was never seamless enough to feel like
       * anything but a stutter. A drawn banner closes by hiding an element.
       *
       * The overlay also leaves the video bytes untouched, so the burn cache and the
       * per-variant segment rewriting stop being on the path at all. ensureShadow()
       * returns early on this flag, so nothing is preloaded either. */
      bannerOverlay: true,
      // This player can draw the ticker. Whether a viewer gets one is the checker's
      // call (beta testers on beta channels while the format is in beta).
      ticker: true,
    });
    if (stitched) {
      primaryUrl = stitched;
      debugLog('Playing with a sponsor break', adBreak.info);
    }
    // Exposed under ?debug=1 only. The Sponsored label is driven by timeupdate,
    // which needs decodable media — so on any browser without H.264 it can never
    // be exercised. Set here rather than on play for exactly that reason.
    if (isDebugMode) window.__3sAdDebug = { adBreak, updateSponsorLabel };
  } catch (_) { /* play the plain video */ }

  // Set video sources with CDN-first fallback chain. The stitched manifest goes
  // FIRST and the original stays right behind it, so a stitcher outage degrades to
  // ordinary playback instead of a dead player.
  const sources = [
    {
      src: primaryUrl,
      type: 'application/x-mpegURL'
    }
  ];
  if (primaryUrl !== videoData.videoUrl) {
    sources.push({ src: videoData.videoUrl, type: 'application/x-mpegURL' });
  }
  
  debugLog('Primary video URL:', videoData.videoUrl);
  
  // Add fallback chain: CDN -> Supernode -> Hotnode -> Audionode
  if (videoData.videoUrlFallback1 && videoData.videoUrlFallback1 !== videoData.videoUrl) {
    sources.push({
      src: videoData.videoUrlFallback1,
      type: 'application/x-mpegURL'
    });
    debugLog('Fallback1 video URL:', videoData.videoUrlFallback1);
  }
  
  if (videoData.videoUrlFallback2 && videoData.videoUrlFallback2 !== videoData.videoUrl) {
    sources.push({
      src: videoData.videoUrlFallback2,
      type: 'application/x-mpegURL'
    });
    debugLog('Fallback2 video URL:', videoData.videoUrlFallback2);
  }
  
  if (videoData.videoUrlFallback3 && videoData.videoUrlFallback3 !== videoData.videoUrl) {
    sources.push({
      src: videoData.videoUrlFallback3,
      type: 'application/x-mpegURL'
    });
    debugLog('Fallback3 video URL:', videoData.videoUrlFallback3);
  }

  player.src(sources);
  player.load();

  // Point the scrub-preview at the same manifest (pinned to lowest rendition).
  if (scrubPreview && videoData.videoUrl) {
    // Always the original: the stitched playlist is per-session and no-store, and
    // scrubbing should preview the video, not the sponsor spot.
    scrubPreview.setSource(videoData.videoUrl);
  }

  // Load the "most replayed" heatmap for this video.
  if (heatmapBar && videoData.owner && videoData.permlink) {
    heatmapBar.setVideo(videoData.owner, videoData.permlink, videoData.type);
  }

  debugLog('Video sources set', sources);
  
  // Update UI
  const title = videoData.title || `${videoData.owner}/${videoData.permlink}`;
  updateCurrentSource(title);
  
  // Update view count
  updateViewCount(videoData.views);
  
  // Update info panel
  if (videoData.isPlaceholder) {
    updatePlayerState(`Placeholder (${videoData.status})`);
  } else {
    updatePlayerState('Ready');
  }
  
  debugLog('Loaded video data', videoData);
}





/* The creator's chapters + link toasters for this video.
 *
 * Normally in the /api/watch or /api/embed response. When the server's Hive lookup was
 * still running it says so (`timelinePending`) rather than hold playback, and it is
 * collected here in the background: the video is already loading by then. Sanitised
 * again on this side: the API is not the only thing that can hand the player data. */
function applyTimeline(videoData) {
  const mine = ++timelineLoad;
  if (!timelineUI) return;
  timelineUI.setTimeline(sanitizeTimeline(videoData && videoData.timeline));
  const post = videoData && videoData.timelinePending && videoData.timelinePost;
  if (!post || !/^[a-z][a-z0-9.-]{2,15}\/[a-z0-9-]{1,255}$/.test(post)) return;
  fetch('/api/timeline?post=' + encodeURIComponent(post))
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (mine !== timelineLoad || !d || !d.timeline) return;
      timelineUI.setTimeline(sanitizeTimeline(d.timeline));
      debugLog('Timeline arrived late', d.timeline);
    })
    .catch(() => { /* no timeline is always fine */ });
}

// JW Player approach: Read video dimensions and set aspect ratio dynamically
// A resize can land a moment before the clock reaches the cut, so "inside the spot"
// is asked this far ahead as well.
const SPOT_EDGE_S = 0.5;

function handleAspectRatio(fromResize) {
  if (!player) return;
  
  // As it is on screen: a quarter turn makes a portrait file a landscape picture.
  pictureTurn.update();
  const turned = pictureTurn.quarter;
  const videoWidth = turned ? player.videoHeight() : player.videoWidth();
  const videoHeight = turned ? player.videoWidth() : player.videoHeight();
  
  // If the browser hasn't parsed the HLS stream yet, dimensions are 0
  // This is a race condition bug - wait for the next frame to try again
  if (videoWidth === 0 || videoHeight === 0) {
    debugLog('Video dimensions are zero - waiting for loadeddata event');
    player.one('loadeddata', handleAspectRatio);
    return;
  }
  
  if (!videoWidth || !videoHeight) {
    debugLog('Video dimensions not yet available');
    return;
  }

  const aspectRatio = `${videoWidth}:${videoHeight}`;

  // Check if we're in a fixed layout mode (mobile/square/desktop)
  const hasFixedLayout = document.body.classList.contains('layout-mobile') ||
                        document.body.classList.contains('layout-square') ||
                        document.body.classList.contains('layout-desktop') ||
                        document.body.classList.contains('layout-fill');
  
  /* A fluid box (the standalone page) follows the PICTURE, the spot included. A
   * landscape spot in a portrait video is encoded landscape (the checker's
   * adConform.js), so the box opens out to 16:9 for the length of the break and goes
   * back to the video's shape after it. Fixed layouts, `fill` for an iframe among
   * them, handle their own aspect ratios via CSS. */
  if (!hasFixedLayout) {
    player.aspectRatio(aspectRatio);
    debugLog('Dynamic aspect ratio applied', aspectRatio);
  } else {
    debugLog('Fixed layout mode detected - skipping dynamic aspect ratio');
  }

  const t = player.currentTime();
  const inSpot = adBreak.resolved && (adBreak.isInside(t) || adBreak.isInside(t + SPOT_EDGE_S));

  /* The VIDEO's orientation is another matter: the spot's frames say nothing about it.
   * It drives the vertical-video class and the orientation lock, so it is left alone
   * inside the spot and decided by the video's own frames on the next resize. */
  if (!inSpot) {
    const isVertical = videoHeight > videoWidth;
    videoIsVertical = isVertical; // Store at module level for postMessage orientation commands

    debugLog('handleAspectRatio video dimensions', {
      videoWidth,
      videoHeight,
      orientation: isVertical ? 'vertical' : 'horizontal'
    });

    // Add class for any additional styling needs
    if (isVertical) {
      player.addClass('vertical-video');
    } else {
      player.removeClass('vertical-video');
    }
  }

  postPictureShape(videoWidth, videoHeight, inSpot, fromResize !== true);
}

/* 🚀 FRONTEND INTEGRATION: tell the parent window the shape of the PICTURE ON SCREEN.
 *
 * Hosts size the iframe from this: Ecency gives a vertical one a 3:5 box and anything
 * else 16:9, re-evaluated on every message. While a spot plays it is the SPOT's shape
 * (`ad: true`), so a landscape spot in a portrait video opens the host's frame out to
 * 16:9 for the break, and the video's own shape after it puts the frame back. A host
 * that only cares about the video can ignore `ad: true` messages.
 *
 * Always on load; after that only when the shape changes, so a quality switch (new
 * size, same shape) does not re-post on every rendition change. */
let lastPostedShape = null;
function postPictureShape(width, height, ad, always) {
  if (window.parent === window) return;
  const isVertical = height > width;
  const orientation = isVertical ? 'vertical' : (width === height ? 'square' : 'horizontal');
  if (!always && orientation === lastPostedShape) return;
  lastPostedShape = orientation;
  const message = {
    type: '3speak-player-ready',
    isVertical,
    width,
    height,
    aspectRatio: width / height,
    orientation,
    ad: !!ad
  };
  window.parent.postMessage(message, '*');
  debugLog('Sent video info to parent window:', message);
}

// Show replay button overlay
function showReplayButton() {
  // Check if replay button already exists
  let replayBtn = document.querySelector('.vjs-replay-button');
  
  if (!replayBtn) {
    // Create replay button
    replayBtn = document.createElement('button');
    replayBtn.className = 'vjs-replay-button';
    replayBtn.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/>
      </svg>
      <span>Replay</span>
    `;
    
    // Add click handler
    replayBtn.addEventListener('click', function() {
      if (player) {
        player.currentTime(0);
        player.play();
        replayBtn.style.display = 'none';
      }
    });
    
    // Add to player
    player.el().appendChild(replayBtn);
  }
  
  // Show the button
  replayBtn.style.display = 'flex';
  debugLog('Replay button shown');
}

// Show muted autoplay info button
function showMutedAutoplayInfo() {
  // Check if info already exists
  let infoContainer = document.querySelector('.vjs-muted-autoplay-info');

  if (!infoContainer) {
    // Create info button container
    infoContainer = document.createElement('div');
    infoContainer.className = 'vjs-muted-autoplay-info';
    infoContainer.innerHTML = `
      <button type="button" aria-label="Sound info">i</button>
      <div class="vjs-muted-autoplay-popup">
        <p>Sound is off because your browser blocked autoplay with audio. Tap the speaker icon to unmute.</p>
        <div class="browser-links">
          <p>Allow autoplay with sound:</p>
          <a href="https://support.mozilla.org/en-US/kb/block-autoplay" target="_blank" rel="noopener">Firefox</a>
          <a href="https://browserhow.com/how-to-allow-or-block-sound-and-media-on-brave-browser/" target="_blank" rel="noopener">Brave</a>
          <a href="https://www.microsoft.com/en-us/edge/learning-center/manage-autoplay" target="_blank" rel="noopener">Edge</a>
          <span class="chrome-strikeout">Chrome</span>
        </div>
      </div>
    `;

    const btn = infoContainer.querySelector('button');
    const popup = infoContainer.querySelector('.vjs-muted-autoplay-popup');

    // Toggle popup on click
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      popup.classList.toggle('visible');
    });

    // Close popup when clicking elsewhere
    document.addEventListener('click', function() {
      popup.classList.remove('visible');
    });

    // Hide info when user unmutes
    player.on('volumechange', function() {
      if (!player.muted()) {
        infoContainer.classList.remove('visible');
      }
    });

    // Add to player
    player.el().appendChild(infoContainer);
  }

  // Show the info button
  infoContainer.classList.add('visible');
  debugLog('Muted autoplay info shown');
}

// Update UI helpers
function updateCurrentSource(sourceName) {
  const sourceElement = document.getElementById('current-source');
  if (sourceElement) {
    sourceElement.textContent = sourceName;
  }
}

function updatePlayerState(state) {
  const stateElement = document.getElementById('player-state');
  if (stateElement) {
    stateElement.textContent = state;
  }
}

function updateViewCount(count) {
  const viewElement = document.getElementById('view-count');
  if (viewElement) {
    viewElement.textContent = count ? count.toLocaleString() : '-';
  }
}

// Show error message
// Chrome-less, centered message covering the whole player frame — no bright red
// banner, no play button/controls, with the 3Speak logo kept top-left. Fills
// the iframe viewport (position:fixed) so it stays visible even in iframe mode,
// where .player-wrapper has min-height:0 and collapses once the (uninitialized)
// video is hidden. Used for BOTH live-stream states ("already ended") and video
// load failures.
function renderCenteredOverlay(message, stateLabel, subText) {
  doneResolving();
  const wrapper = document.querySelector('.player-wrapper');

  // Hide the video + any leftover chrome so no play button, control bar, LIVE
  // badge or "Connecting…" text shows behind the message. We draw our own logo
  // into the overlay, so the wrapper's copy is removed to avoid a double.
  const video = document.getElementById('snapie-player');
  if (video) {
    video.removeAttribute('controls');
    video.classList.remove('video-js', 'vjs-default-skin');
    video.style.display = 'none';
  }
  if (wrapper) {
    wrapper.querySelectorAll('.player-logo, .live-badge, .live-viewers, .live-placeholder, .live-unmute')
      .forEach((n) => n.remove());
    wrapper.style.background = '#000';
  }

  document.querySelector('.player-message')?.remove();
  const box = document.createElement('div');
  box.className = 'player-message';
  Object.assign(box.style, {
    position: 'fixed', inset: '0', zIndex: '999',
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    textAlign: 'center', padding: '0 24px',
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    color: '#e6e6e6', background: '#000',
  });

  // 3Speak logo, kept top-left. Not on a Pro owner's video (applyOwnerBranding).
  if (!ownerPro) {
    const logo = document.createElement('img');
    logo.src = '/assets/legacyLogo3Speaksmall.png';
    logo.alt = '3Speak';
    Object.assign(logo.style, {
      position: 'absolute', top: '12px', left: '12px',
      width: '25px', height: 'auto', opacity: '0.85', pointerEvents: 'none',
    });
    box.appendChild(logo);
  }

  const text = document.createElement('span');
  Object.assign(text.style, { fontSize: '16px', fontWeight: '600' });
  text.textContent = message;
  box.appendChild(text);

  // Optional debug sub-line (e.g. the `v` param) — non-bold, muted, below.
  if (subText) {
    const sub = document.createElement('span');
    Object.assign(sub.style, {
      marginTop: '6px', fontSize: '13px', fontWeight: '400',
      color: '#8a8a8a', wordBreak: 'break-all',
    });
    sub.textContent = subText;
    box.appendChild(sub);
  }

  document.body.appendChild(box);
  updatePlayerState(stateLabel || 'Error');
}

// Live-stream state (e.g. "This stream has already ended").
function showPlayerMessage(message, subText) {
  renderCenteredOverlay(message, 'Ended', subText);
}

// Video load failure — same clean centered card as the live states (replaces
// the old bright-red banner).
function showError(message, subText) {
  renderCenteredOverlay(message, 'Error', subText);
}

/**
 * After MEDIA_ERR_DECODE: leave out the quality that was playing and reload at the same
 * second, so the viewer goes on in a quality the decoder accepts. false when there is
 * no VHS (native HLS), nothing else to play, or the retries are used up.
 */
function retryWithoutFailingRendition() {
  let loader;
  try {
    const tech = player.tech({ IWillNotUseThisInPlugins: true });
    loader = tech && tech.vhs && tech.vhs.playlists;
  } catch (_) {
    return false;
  }
  const main = loader && loader.main;
  if (!main || !Array.isArray(main.playlists) || typeof loader.media !== 'function') return false;

  const failed = renditionKey(loader.media());
  if (!renditionGuard.exclude(failed, main.playlists.map(renditionKey))) return false;

  const sources = reloadSources(player.currentSource(),
    typeof player.currentSources === 'function' ? player.currentSources() : []);
  if (!sources.length) return false;

  const at = player.currentTime() || 0;
  const wasPlaying = typeof player.hasStarted === 'function' ? player.hasStarted() : true;
  console.warn('[3Speak Player] MEDIA_ERR_DECODE in', failed, '- playing on without that quality');

  const resume = () => {
    if (!wasPlaying || !player.paused()) return;
    const p = player.play();
    if (p && p.catch) p.catch(() => { /* the viewer can press play */ });
  };
  // Listen first, then swap: a quick source can fire loadedmetadata inside src().
  player.one('loadedmetadata', () => {
    try {
      if (at > 0) {
        player.currentTime(at);
        player.one('seeked', resume);
      }
      setTimeout(resume, 900);
    } catch (_) { /* the viewer can press play */ }
  });
  // src() loads by itself; an extra load() could fire loadedmetadata twice.
  player.src(sources);
  updatePlayerState('Retrying in another quality...');
  return true;
}

// Show codec/decode error overlay
function showCodecError() {
  // Check if error overlay already exists
  let errorOverlay = document.querySelector('.vjs-codec-error-overlay');
  
  if (!errorOverlay) {
    // Create codec error overlay
    errorOverlay = document.createElement('div');
    errorOverlay.className = 'vjs-codec-error-overlay';
    errorOverlay.innerHTML = `
      <div class="codec-error-content">
        <div class="codec-error-icon">⚠️</div>
        <h3>Video Playback Error</h3>
        <p>The video cannot be decoded properly. This could be due to several reasons:</p>
        <div class="codec-error-details">
          <h4>Possible Causes:</h4>
          <p><strong>1. Codec Incompatibility:</strong> Video may use H.265/HEVC codec (not supported in Chrome/Firefox)</p>
          <p><strong>2. Corrupted Segments:</strong> Some video segments may be incomplete or damaged</p>
          <p><strong>3. Network Issues:</strong> Segments failed to download completely</p>
          <p><strong>4. CORS/Gateway Problems:</strong> Server configuration blocking proper playback</p>
          
          <h4>What to try:</h4>
          <p>✓ Refresh the page and try again</p>
          <p>✓ Try a different browser (if it works there, it's a codec issue)</p>
          <p>✓ Check browser console (F12) for detailed error messages</p>
          <p>✓ Contact video creator if problem persists</p>
        </div>
        <div class="codec-error-technical">
          <strong>Technical Details:</strong><br>
          Error Code: MEDIA_ERR_DECODE (3)<br>
          Browser: <span id="error-browser">Unknown</span><br>
          Platform: <span id="error-platform">Unknown</span><br>
          <br>
          Check console for full diagnostic information.
        </div>
      </div>
    `;
    
    // Add to player
    player.el().appendChild(errorOverlay);
    
    // Fill in browser/platform info
    const browserSpan = errorOverlay.querySelector('#error-browser');
    const platformSpan = errorOverlay.querySelector('#error-platform');
    if (browserSpan) browserSpan.textContent = navigator.userAgent.split(' ').pop() || 'Unknown';
    if (platformSpan) platformSpan.textContent = navigator.platform || 'Unknown';
  }
  
  // Show the overlay
  errorOverlay.style.display = 'flex';
  debugLog('Decode error overlay shown');
}

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', async function() {
  // 1. FIRST: Get URL parameters and apply classes BEFORE initializing player
  const { video, start, type, noview, live, api, lk, mode, layout, debug, noscroll, autoplay, controls, tvmode, mute, loop, captions, preview, heatmap, strict } = getUrlParams();

  // Live OpenPods session (`?live=<roomName>`) takes a completely separate
  // path: a WebRTC/LiveKit viewer, NOT the Video.js/HLS pipeline. Branch out
  // before any HLS player init so nothing below runs for the live case.
  if (live) {
    isDebugMode = ['1', 'true', 'yes', 'debug'].includes((debug || '').toLowerCase());
    if (mode === 'iframe') {
      document.body.classList.add('iframe-mode');
      document.documentElement.classList.add('iframe-mode');
    }
    if (layout) document.body.classList.add(`layout-${layout}`);
    if (noscroll === '1' || noscroll === 'true') {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
    }
    try {
      // Dynamic import so livekit-client is code-split out of the main HLS
      // bundle — it only downloads when someone actually watches a live pod.
      const { initLiveSession } = await import('./live.js');
      await initLiveSession({
        roomName: live,
        apiBase: api,
        lkUrl: lk,
        muted: ['1', 'true', 'yes'].includes((mute || '').toLowerCase()),
      });
    } catch (error) {
      showError(error?.message || 'Could not start the live session');
    }
    return;
  }

  skipViewCount = !!noview;
  isDebugMode = ['1', 'true', 'yes', 'debug'].includes((debug || '').toLowerCase());
  shouldAutoplay = ['1', 'true', 'yes'].includes((autoplay || '').toLowerCase());
  isTVMode = ['1', 'true', 'yes'].includes((tvmode || '').toLowerCase());
  shouldStartMuted = ['1', 'true', 'yes'].includes((mute || '').toLowerCase());
  intendedMuted = shouldStartMuted; // Sync initial intent
  shouldLoop = ['1', 'true', 'yes'].includes((loop || '').toLowerCase());
  // Controls are shown by default, hide only if explicitly set to '0' or 'false'
  shouldShowControls = !['0', 'false', 'no'].includes((controls || '').toLowerCase());
  // Captions are shown by default, disable only if explicitly set to '0' or 'false'
  shouldShowCaptions = !['0', 'false', 'no'].includes((captions || '').toLowerCase());
  // Scrub preview is on by default, disable only if explicitly set to '0' or 'false'
  scrubPreviewEnabled = !['0', 'false', 'no'].includes((preview || '').toLowerCase());
  // "Most replayed" heatmap is on by default, disable only if explicitly '0'/'false'
  heatmapEnabled = !['0', 'false', 'no'].includes((heatmap || '').toLowerCase());

  // PERFORMANCE: Detect Chrome once at startup (avoid regex on every video load)
  isChrome = /Chrome/.test(navigator.userAgent) && !/Edg|Brave/.test(navigator.userAgent);

  debugLog('DOMContentLoaded params', { video, type, mode, layout, debug, noscroll, autoplay, controls, mute, loop, captions, shouldAutoplay, shouldShowControls, shouldStartMuted, shouldLoop, shouldShowCaptions, isChrome });
  
  if (mode === 'iframe') {
    document.body.classList.add('iframe-mode');
    document.documentElement.classList.add('iframe-mode');
    debugLog('Iframe mode enabled - minimal UI');
  }
  
  /* An iframe with no layout FILLS the frame its host gave it, picture fitted inside.
   * Left fluid, the box took the video's own shape at full width, so a portrait video in
   * a 16:9 iframe (Ecency embeds with `mode=iframe` only) was a box nearly twice the
   * frame's height, cropped to its black top. Inside an iframe the host decides the
   * size; the player's job is to fit into it, and a landscape spot then fills a 16:9
   * frame on its own. */
  const effectiveLayout = layout || (mode === 'iframe' ? 'fill' : null);
  if (effectiveLayout) {
    document.body.classList.add(`layout-${effectiveLayout}`);
    debugLog('Layout class added to body', `layout-${effectiveLayout}`);
  } else {
    debugLog('No layout parameter provided');
  }
  
  // Apply no-scroll mode to prevent iframe scrollbars
  if (noscroll === '1' || noscroll === 'true') {
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    debugLog('No-scroll mode enabled');
  }
  
  debugLog('Body class list before init', document.body.className);

  if (!video) {
    showError('No video specified. URL should be: /watch?v=owner/permlink or /embed?v=owner/permlink');
    return;
  }

  // 2. Decide video-vs-stream BEFORE touching Video.js — same `?v=` URL for
  //    both, so integrators change nothing. A video is always "owner/permlink"
  //    (has a slash); a live OpenPods room name never does. So a slash-less id
  //    IS a stream: resolve it across the configured endpoints, and if nothing
  //    answers, the stream has ended. A live stream uses a WebRTC pipeline and
  //    must NOT initialize Video.js.
  const looksLikeStream = !video.includes('/');

  if (looksLikeStream) {
    debugLog('Slash-less id → treating as a live stream', video);
    const stream = await resolveStream(video);
    if (stream && stream.found) {
      debugLog('Live stream resolved', stream);
      try {
        const { initLiveSession } = await import('./live.js');
        await initLiveSession({
          roomName: stream.roomName,
          apiBase: stream.api,
          lkUrl: stream.lk,
          host: stream.host,
          watermark: !!stream.watermark,
          muted: shouldStartMuted,
        });
      } catch (e) {
        showPlayerMessage(e?.message || 'Could not start the live session');
      }
      return;
    }
    showPlayerMessage('This stream has already ended');
    return;
  }

  // 3. Has a slash → normally a regular video ("owner/permlink"). But a live
  //    OpenPods announcement embeds as "host/roomName" too (peakd/ecency and our
  //    own PostView build the player from video.info.author + video.info.permlink),
  //    so if there's no video entry, probe the stream endpoints once before
  //    giving up. A resolved stream uses the WebRTC path (no Video.js).
  debugLog('Beginning video load', { type, video });
  let videoData = null;
  let videoError = null;
  try {
    videoData = await fetchVideoData(video, type, strict);
    // Every source report says whether the server is really playing strict.
    setReportContext({ strict: !!videoData && videoData.strict === true });
  } catch (error) {
    videoError = error;
  }

  if (!videoData && videoError?.audioEmbed) {
    openAudioEmbed(videoError.audioEmbed);
    return;
  }

  // A playlist of videos (videoPlaylist.js): start with the first video that loads;
  // playlist.js plays the rest in this same player.
  // It may start with an audio (a mixed playlist): then firstAudio, its sources.
  let playlist = null;
  let firstAudio = null;
  if (!videoData && videoError?.videoPlaylist) {
    const { loadPlaylist } = await import('./playlist.js');
    playlist = await loadPlaylist(videoError.videoPlaylist);
    for (let i = 0; playlist && !videoData && !firstAudio && i < playlist.items.length && i < 5; i++) {
      const item = playlist.items[i];
      try {
        if (item.kind === 'audio') {
          const { audioSources } = await import('./playlistAudio.js');
          firstAudio = await audioSources(playlist.audioApi, item.audio);
        } else {
          videoData = await fetchVideoData(item.v, 'legacy', strict);
        }
        playlist.index = i;
      } catch { /* try the next one */ }
    }
  }

  if (!videoData && !firstAudio) {
    const stream = await resolveStream(video);
    if (stream && stream.found) {
      debugLog('Live stream resolved from owner/room id', stream);
      try {
        const { initLiveSession } = await import('./live.js');
        await initLiveSession({
          roomName: stream.roomName,
          apiBase: stream.api,
          lkUrl: stream.lk,
          host: stream.host,
          watermark: !!stream.watermark,
          muted: shouldStartMuted,
        });
      } catch (e) {
        showPlayerMessage(e?.message || 'Could not start the live session');
      }
      return;
    }
    // It was a stream POST, but the room has closed → "already ended", not
    // "video not found".
    if (stream && stream.endedStream) {
      showPlayerMessage('This stream has already ended', video);
      return;
    }
    // Neither a video nor a live stream — surface the id for later debugging.
    showError(videoError?.message || 'Video not found', video);
    return;
  }

  // A Pro owner's video: the logo goes BEFORE the page stops resolving (the marks
  // are kept invisible until then, styles.css), so it never shows for a moment.
  applyOwnerBranding(firstAudio ? playlist.items[playlist.index].ownerPro : videoData.ownerPro);

  //    NOW initialize Video.js (it can detect layout classes correctly) and
  //    wire captions / TV mode.
  doneResolving();
  initializePlayer();

  if (shouldShowCaptions) {
    subtitleManager.init(onSubtitleUpdate);
    initCaptionUI(player);
    player.on('timeupdate', function() {
      if (subtitleManager.cues.length > 0) {
        // CONTENT time, not player time. Cues are timed against the creator's video;
        // a stitched spot pushes everything after it later in the PLAYER's timeline,
        // so raw currentTime runs every cue early by the length of the spot for the
        // whole rest of the video. contentTime() is a no-op when nothing is spliced.
        //
        // And nothing over the spot itself: contentTime() clamps to the cut point
        // while the break runs, so the last cue before the ad would otherwise sit
        // frozen on top of somebody else's video for its whole length.
        var t = player.currentTime();
        if (adBreak.active && adBreak.isInside(t)) updateOverlay(-1);
        else updateOverlay(adBreak.contentTime(t));
      }
    });
  }

  // No seeking out of a spot from the keyboard.
  //
  // Hiding the control bar takes away the BUTTONS, but video.js hotkeys are still
  // listening — so the arrow keys walked straight past an ad the advertiser had
  // paid for, which made the hidden bar mostly decorative.
  //
  // Capture phase on document, the same trick TV mode uses below: video.js binds on
  // the player element, so intercepting at the document on the way DOWN is what gets
  // there first.
  //
  // Only the keys that move the playhead. Space and K still pause, M still mutes, F
  // is still fullscreen and the volume keys still work — the viewer keeps every
  // control that does not skip the ad, which is the whole point.
  var SEEK_KEYS = ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  document.addEventListener('keydown', function(event) {
    if (!adBreak.active || !player) return;
    var t = player.currentTime();
    // 🚨 roll AND run-up — banners keep every key. seekLocked covers the countdown as
    // well as the spot: the arrow keys walked past a break the viewer had just been
    // warned about, which is the one moment they have a reason to try.
    if (!adBreak.isInside(t) && !adBreak.seekLocked(t)) return;
    if (SEEK_KEYS.indexOf(event.key) === -1) return;
    event.preventDefault();
    event.stopPropagation();
  }, true); // capture phase

  // TV Mode: Enter key toggles fullscreen (direct user gesture in iframe)
  // Use capture phase to intercept before video.js hotkeys handle it
  debugLog('TV Mode check:', isTVMode, 'tvmode param:', tvmode);
  if (isTVMode) {
    debugLog('TV Mode ENABLED - Enter key will toggle fullscreen');
    document.addEventListener('keydown', function(event) {
      if (event.keyCode === 13 || event.key === 'Enter') {
        debugLog('Enter key pressed, toggling fullscreen');
        if (player && player.isFullscreen()) {
          player.exitFullscreen();
        } else if (player) {
          player.requestFullscreen();
        }
        event.preventDefault();
        event.stopPropagation();
      }
    }, true); // capture phase
  }

  try {
    // Load video into player
    if (firstAudio) await loadPlaylistAudio(playlist.items[playlist.index], firstAudio, playlist.audioApi);
    else {
      if (!playlist && !videoData?.isPlaceholder) startAt.set(start);
      await loadVideoFromData(videoData);
    }

    if (playlist) {
      const { mountPlaylist } = await import('./playlist.js');
      mountPlaylist(player, playlist, (item) => playPlaylistItem(item, { strict, captions: shouldShowCaptions, api: playlist.audioApi }));
    }

    // Check for available captions
    if (shouldShowCaptions && videoData && videoData.owner && videoData.permlink) {
      subtitleManager.checkAvailability(videoData.owner, videoData.permlink);
    }

  } catch (error) {
    showError(error.message, video);
  }
});

// Export player instance for external access
export { player, loadVideoFromData };
