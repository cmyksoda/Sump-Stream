/* sump.stream broadcast engine.
   No server: the live schedule is a seeded shuffle per UTC day, and your
   position in it is just the wall clock. Every viewer sees the same sump. */

(() => {
  'use strict';

  const DAY = 86400;
  const STALL_MS = 45000;
  const STALL_POLL_MS = 5000;
  const RESYNC_GRACE_MS = 2500;
  const SYNC_FLASH_MS = 600;

  const tickerEl = document.getElementById('nowplaying');
  const countEl = document.getElementById('count');
  const refreshedEl = document.getElementById('refreshed');
  const staticEl = document.getElementById('static');
  const tuneinEl = document.getElementById('tunein');
  const muteBtn = document.getElementById('mute');
  const ccBtn = document.getElementById('cc');
  const liveBtn = document.getElementById('live');
  const shieldEl = document.getElementById('shield');

  if (!window.SUMP || !window.SUMP.videos || window.SUMP.videos.length === 0) {
    tickerEl.textContent = 'No sumps loaded. Run scripts/refresh_playlist.py first.';
    return;
  }

  const videos = window.SUMP.videos;
  countEl.textContent = videos.length.toLocaleString('en-US');
  refreshedEl.textContent = window.SUMP.generated;

  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  let cachedDay = -1;
  let order = [];
  let cum = [];
  let total = 0;

  function orderFor(day) {
    if (day === cachedDay) return;
    // Knuth-multiplied so consecutive days don't get correlated shuffles
    const rand = mulberry32(Math.imul(day, 2654435761));
    order = videos.slice();
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    cum = [];
    total = 0;
    for (const v of order) {
      cum.push(total);
      total += v.duration;
    }
    cachedDay = day;
  }

  function scheduleNow() {
    const now = Date.now() / 1000;
    orderFor(Math.floor(now / DAY));
    const t = (now % DAY) % total;
    let i = 0;
    while (i + 1 < order.length && cum[i + 1] <= t) i++;
    return { index: i, offset: Math.floor(t - cum[i]) };
  }

  function setNowPlaying(title, videoId) {
    tickerEl.textContent = title;
    tickerEl.title = title;
    if (videoId) {
      tickerEl.href = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    } else {
      tickerEl.removeAttribute('href');
    }
  }

  const initialSlot = scheduleNow();
  setNowPlaying(order[initialSlot.index].title, order[initialSlot.index].id);

  // youtube embeds require a referer header; file:// sends none (error 153)
  if (location.protocol === 'file:') {
    setNowPlaying('YouTube refuses to sump over file://. Serve the folder instead.');
    tuneinEl.disabled = true;
    const mainLabel = tuneinEl.querySelector('.tune-label');
    const subLabel = tuneinEl.querySelector('.tune-sub');
    if (mainLabel) mainLabel.textContent = 'Serve over HTTP to watch';
    if (subLabel) subLabel.textContent = 'Run python3 -m http.server 8000 and open localhost:8000';
    return;
  }

  const badIds = new Set(); // embed-blocked or broken, skipped for this viewer
  let player = null;
  let current = initialSlot.index;
  let hasPlayed = false;
  let tunedIn = false;
  let needsResync = false;
  let resyncing = false;
  let resyncTimer = null;
  let isMuted = true;
  let captionsOn = false;
  let lastPlayingAt = Date.now();

  function markResyncing() {
    resyncing = true;
    clearTimeout(resyncTimer);
    resyncTimer = setTimeout(() => {
      resyncing = false;
    }, RESYNC_GRACE_MS);
  }

  function syncMuteUI(muted) {
    isMuted = muted;
    muteBtn.disabled = !tunedIn;
    muteBtn.dataset.muted = String(muted);
    muteBtn.setAttribute('aria-pressed', String(muted));
    const label = !tunedIn
      ? 'Tune in first to control sound'
      : muted
        ? 'Unmute sound'
        : 'Mute sound';
    muteBtn.setAttribute('aria-label', label);
    muteBtn.title = label;
    const textNode = muteBtn.querySelector('.mute-text');
    if (textNode) textNode.textContent = muted ? 'Muted' : 'Sound';
  }

  function setMuted(muted) {
    const effective = tunedIn ? muted : true;
    syncMuteUI(effective);
    if (!player) return;
    if (effective && typeof player.mute === 'function') player.mute();
    else if (!effective && typeof player.unMute === 'function') player.unMute();
  }

  function returnToTuneIn() {
    if (!tunedIn) return;
    tunedIn = false;
    needsResync = true;
    resyncing = false;
    clearTimeout(resyncTimer);
    delete document.documentElement.dataset.tuned;
    delete document.documentElement.dataset.playing;
    setMuted(true);
    if (player && typeof player.pauseVideo === 'function') {
      player.pauseVideo();
    }
    staticEl.classList.remove('gone');
    tuneinEl.hidden = false;
  }

  function applyCaptions() {
    if (!player) return;
    if (captionsOn) {
      if (typeof player.loadModule === 'function') player.loadModule('captions');
    } else if (typeof player.unloadModule === 'function') {
      // both module names: "captions" is the html5 player, "cc" the legacy one
      player.unloadModule('captions');
      player.unloadModule('cc');
    }
  }

  function playAt(index, offset) {
    let i = ((index % order.length) + order.length) % order.length;
    let hops = 0;
    while (badIds.has(order[i].id) && hops < order.length) {
      i = (i + 1) % order.length;
      offset = 0;
      hops++;
    }
    if (hops >= order.length) {
      setNowPlaying('Every single sump failed to load. Incredible. Refresh?');
      return;
    }
    current = i;
    markResyncing();
    if (player && typeof player.loadVideoById === 'function') {
      player.loadVideoById({ videoId: order[i].id, startSeconds: offset });
    }
    setNowPlaying(order[i].title, order[i].id);
  }

  function resync() {
    const s = scheduleNow();
    playAt(s.index, s.offset);
    liveBtn.dataset.synced = 'true';
    setTimeout(() => {
      delete liveBtn.dataset.synced;
    }, SYNC_FLASH_MS);
  }

  // youtube's embed sometimes boots with a stale viewport measurement and
  // leaves the video small in a white corner; a 1px resize forces a re-measure
  function kickLayout() {
    const f = player && player.getIframe && player.getIframe();
    if (!f) return;
    f.style.height = 'calc(100% + 1px)';
    requestAnimationFrame(() => {
      f.style.height = '';
    });
  }

  function onStateChange(e) {
    if (e.data === YT.PlayerState.PLAYING) {
      hasPlayed = true;
      resyncing = false;
      clearTimeout(resyncTimer);
      lastPlayingAt = Date.now();
      if (tunedIn) {
        document.documentElement.dataset.playing = 'true';
      }
      kickLayout();
      applyCaptions(); // each new video reloads the caption module; reapply choice
    } else if (e.data === YT.PlayerState.PAUSED) {
      if (tunedIn && !resyncing) {
        returnToTuneIn();
      }
    } else if (e.data === YT.PlayerState.ENDED) {
      const s = scheduleNow();
      // if the clock still points at what just ended we're running late; move on
      if (s.index === current) playAt(current + 1, 0);
      else playAt(s.index, s.offset);
    }
  }

  function onError() {
    if (current >= 0) badIds.add(order[current].id);
    playAt(current + 1, 0);
  }

  syncMuteUI(true);

  ccBtn.addEventListener('click', () => {
    captionsOn = !captionsOn;
    ccBtn.classList.toggle('on', captionsOn);
    ccBtn.setAttribute('aria-pressed', String(captionsOn));
    applyCaptions();
  });

  window.onYouTubeIframeAPIReady = () => {
    const s = scheduleNow();
    current = s.index;
    player = new YT.Player('player', {
      width: '100%',
      height: '100%',
      videoId: order[s.index].id,
      playerVars: {
        autoplay: 1,
        mute: 1,
        start: s.offset,
        controls: 0,
        disablekb: 1,
        fs: 0,
        rel: 0,
        iv_load_policy: 3,
        playsinline: 1,
      },
      events: {
        onReady: () => {
          setMuted(tunedIn ? isMuted : true);
          applyCaptions();
          if (typeof player.playVideo === 'function') player.playVideo();
          kickLayout();
          setNowPlaying(order[current].title, order[current].id);
        },
        onStateChange,
        onError,
      },
    });
  };

  tuneinEl.addEventListener('click', () => {
    tunedIn = true;
    document.documentElement.dataset.tuned = 'true';
    tuneinEl.hidden = true;
    staticEl.classList.add('gone');
    setMuted(false);
    if (needsResync) {
      needsResync = false;
      resync();
    } else if (player && typeof player.playVideo === 'function') {
      player.playVideo(); // the click is the autoplay-unblocking gesture
    }
    liveBtn.focus();
  });

  tickerEl.addEventListener('click', () => {
    if (tunedIn) returnToTuneIn();
  });

  function toggleMute() {
    if (!tunedIn) return;
    if (player && typeof player.isMuted === 'function') {
      setMuted(player.isMuted() === false);
    } else {
      setMuted(!isMuted);
    }
  }

  shieldEl.addEventListener('click', toggleMute);
  muteBtn.addEventListener('click', toggleMute);
  liveBtn.addEventListener('click', resync);

  // a sump that never starts would freeze the broadcast forever; skip it.
  // gated on tunedIn and hasPlayed so idle or blocked-autoplay browsers don't silently churn.
  setInterval(() => {
    if (!tunedIn || !hasPlayed || !player || typeof player.getPlayerState !== 'function') return;
    const st = player.getPlayerState();
    if (st === YT.PlayerState.PLAYING) {
      lastPlayingAt = Date.now();
      return;
    }
    if (Date.now() - lastPlayingAt > STALL_MS) {
      lastPlayingAt = Date.now();
      onError();
    }
  }, STALL_POLL_MS);

  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
})();
