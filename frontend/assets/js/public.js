/* Private Live — public viewer experience (event page + checkout page).
 * Vanilla JavaScript only: no frameworks, no third-party libraries, no secrets.
 */
(function () {
  'use strict';

  var App = window.App;
  if (!App) return;
  var show = App.show;

  var page = document.body ? document.body.getAttribute('data-page') : '';
  if (page === 'event') initEventPage();
  else if (page === 'payment') initCheckoutPage();

  function el(id) { return document.getElementById(id); }
  function setText(node, text) {
    if (!node) return;
    node.textContent = text == null ? '' : String(text);
  }

  /* ======================================================================
   * EVENT PAGE
   * ==================================================================== */
  var S = {
    slug: '',
    payload: null,
    clockOffset: 0,
    pollTimer: null,
    polling: false,
    hbTimer: null,
    hbInterval: 0,
    joinedAt: null,
    lastTick: 0,
    viewers: 0,
  };

  // Player state
  var P = {
    mode: 'none', // none | screen-relay | screen-hls | media-video | media-image | idle-screen | idle-media
    screenKey: null,
    mediaKey: null,
    mediaSig: null,
    localPaused: false,
    atEnd: false,
    latestMediaUrl: null,
    imgRetry: null,
    relay: null,
    hlsUrl: null,
    hlsErrors: 0,
    hlsRetryAt: 0,
    veilAction: null,
  };

  var E = {};

  function initEventPage() {
    var segs = location.pathname.split('/').filter(Boolean);
    var slug = segs.length >= 2 && segs[0] === 'live' ? decodeURIComponent(segs[1]) : '';
    S.slug = slug;

    E.head = el('event-head');
    E.title = el('event-title');
    E.badge = el('status-badge');
    E.scheduledText = el('scheduled-text');
    E.priceText = el('price-text');
    E.eyePill = el('eye-pill');
    E.viewerCount = el('viewer-count');
    E.viewerLabel = el('viewer-label');
    E.playerShell = el('player-shell');
    E.stage = el('stage');
    E.video = el('video');
    E.imageView = el('image-view');
    E.stageIdle = el('stage-idle');
    E.liveTag = el('live-tag');
    E.stageEye = el('stage-eye');
    E.stageViewerCount = el('stage-viewer-count');
    E.stageViewerLabel = el('stage-viewer-label');
    E.veil = el('stage-veil');
    E.veilSpinner = el('veil-spinner');
    E.bigPlay = el('big-play');
    E.veilTitle = el('veil-title');
    E.veilText = el('veil-text');
    E.veilAction = el('veil-action');
    E.controls = el('controls');
    E.btnPlay = el('btn-play');
    E.iconPlay = el('icon-play');
    E.iconPause = el('icon-pause');
    E.btnMute = el('btn-mute');
    E.iconVol = el('icon-vol');
    E.iconMuted = el('icon-muted');
    E.volSlider = el('vol-slider');
    E.qualitySelect = el('quality-select');
    E.btnPip = el('btn-pip');
    E.btnFullscreen = el('btn-fullscreen');
    E.playerStatus = el('player-status');
    E.paywall = el('paywall');
    E.paywallPrice = el('paywall-price');
    E.paywallNote = el('paywall-note');
    E.paywallBtn = el('paywall-btn');
    E.descPanel = el('desc-panel');
    E.eventDesc = el('event-desc');
    E.messagePanel = el('message-panel');
    E.messageTitle = el('message-title');
    E.messageText = el('message-text');
    E.footNote = el('foot-note');

    if (!slug) {
      showFatal('This live event link is not valid.');
      return;
    }

    bindPlayer();
    schedulePoll(0);

    // Media timeline drift correction while a presentation video is playing.
    setInterval(function () {
      if (P.mode === 'media-video') {
        var p = S.payload;
        if (p && p.program && p.status === 'live') applyProgramMedia(false);
      }
    }, 1000);

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        S.lastTick = Date.now();
        if (S.hbTimer) beat();
      }
    });
    window.addEventListener('pagehide', leaveEvent);
  }

  /* ---------------------- DOM helpers ---------------------- */

  function setStatus(text, isError) {
    if (!E.playerStatus) return;
    E.playerStatus.textContent = text || '';
    if (isError) E.playerStatus.classList.add('is-error');
    else E.playerStatus.classList.remove('is-error');
    show(E.playerStatus, !!text);
  }

  function setVeil(cfg) {
    if (!E.veil) return;
    if (!cfg) {
      show(E.veil, false);
      P.veilAction = null;
      return;
    }
    show(E.veil, true);
    show(E.veilSpinner, !!cfg.spinner);
    show(E.bigPlay, !!cfg.play);
    setText(E.veilTitle, cfg.title || '');
    setText(E.veilText, cfg.text || '');
    P.veilAction = typeof cfg.action === 'function' ? cfg.action : null;
    if (cfg.actionLabel && P.veilAction) {
      setText(E.veilAction, cfg.actionLabel);
      show(E.veilAction, true);
    } else {
      show(E.veilAction, false);
    }
    E.veil.setAttribute('data-mode', cfg.mode || 'info');
  }

  function buildIdle(title, text) {
    if (!E.stageIdle) return;
    E.stageIdle.textContent = '';
    var strong = document.createElement('strong');
    strong.textContent = title || '';
    var span = document.createElement('span');
    span.textContent = text || '';
    E.stageIdle.appendChild(strong);
    E.stageIdle.appendChild(span);
    show(E.stageIdle, true);
  }

  function updateLiveTag(text, kind) {
    if (!E.liveTag) return;
    E.liveTag.textContent = text;
    E.liveTag.className = 'live-tag' + (kind === 'paused' ? ' is-paused' : '');
    show(E.liveTag, true);
  }

  function setStageChrome(kind) {
    if (kind === 'paused') updateLiveTag('PAUSED', 'paused');
    else updateLiveTag('LIVE', 'live');
    show(E.stageEye, true);
  }

  function setViewers(count) {
    S.viewers = Math.max(0, Number(count) || 0);
    var text = App.fmt.number(S.viewers);
    setText(E.viewerCount, text);
    setText(E.stageViewerCount, text);
    var label = S.viewers === 1 ? 'viewer' : 'viewers';
    setText(E.viewerLabel, label);
    setText(E.stageViewerLabel, label);
  }

  /* ---------------------- Player: controls ---------------------- */

  function updatePlayIcon() {
    if (!E.iconPlay || !E.iconPause) return;
    var playing = E.video && !E.video.paused && !E.video.ended;
    show(E.iconPlay, !playing);
    show(E.iconPause, playing);
  }

  function updateVolumeUi() {
    if (!E.video) return;
    var muted = E.video.muted || E.video.volume === 0;
    show(E.iconVol, !muted);
    show(E.iconMuted, muted);
    if (E.volSlider && document.activeElement !== E.volSlider) {
      E.volSlider.value = String(muted ? 0 : E.video.volume);
    }
  }

  function updateControlsForMode() {
    if (!E.controls) return;
    var p = S.payload || {};
    var mode = P.mode;
    var isVideo = mode === 'screen-relay' || mode === 'screen-hls' || mode === 'media-video';
    show(E.controls, isVideo);
    if (!isVideo) return;
    var canPlay = mode !== 'screen-relay';
    show(E.btnPlay, canPlay);
    E.btnPlay.disabled = !canPlay;
    var pipOk = !!(document.pictureInPictureEnabled && E.video && E.video.requestPictureInPicture && p.allowPip !== false);
    show(E.btnPip, pipOk);
    var fsOk = !!(document.fullscreenEnabled && E.playerShell && E.playerShell.requestFullscreen);
    show(E.btnFullscreen, fsOk);
    show(E.qualitySelect, false);
    updatePlayIcon();
    updateVolumeUi();
  }

  function togglePlay() {
    var v = E.video;
    if (!v) return;
    if (P.mode === 'screen-relay') return;
    if (v.paused || v.ended || P.localPaused) {
      P.localPaused = false;
      if (P.mode === 'media-video' && P.atEnd) {
        P.atEnd = false;
        applyProgramMedia(true);
        return;
      }
      attemptPlay();
    } else {
      P.localPaused = true;
      try { v.pause(); } catch (e) {}
    }
    updatePlayIcon();
  }

  function attemptPlay() {
    var v = E.video;
    if (!v) return;
    var result;
    try { result = v.play(); } catch (e) { result = null; }
    if (!result || typeof result.then !== 'function') return;
    result.then(function () {
      if (P.mode === 'screen-relay' || P.mode === 'screen-hls' || P.mode === 'media-video') {
        setVeil(null);
      }
    }).catch(function (err) {
      if (P.mode !== 'screen-relay' && P.mode !== 'screen-hls' && P.mode !== 'media-video') return;
      if (err && err.name === 'NotAllowedError') {
        setVeil({ play: true, title: 'Tap to play', text: 'Your browser needs one tap to start playback with sound.' });
      }
    });
  }

  async function togglePip() {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (E.video && E.video.requestPictureInPicture) {
        await E.video.requestPictureInPicture();
      }
    } catch (err) {
      setStatus('Picture-in-Picture is not available right now.', true);
    }
  }

  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen();
      } else if (E.playerShell && E.playerShell.requestFullscreen) {
        var r = E.playerShell.requestFullscreen();
        if (r && typeof r.catch === 'function') r.catch(function () {});
      }
    } catch (e) { /* ignored */ }
  }

  function bindPlayer() {
    var v = E.video;
    if (!v) return;

    v.addEventListener('playing', function () {
      if (P.mode === 'screen-relay') {
        setVeil(null);
        setStatus('Live stream connected.', false);
        P.hlsErrors = 0;
        P.hlsRetryAt = 0;
      } else if (P.mode === 'screen-hls') {
        setVeil(null);
        setStatus('Streaming live.', false);
        P.hlsErrors = 0;
        P.hlsRetryAt = 0;
      } else if (P.mode === 'media-video') {
        setVeil(null);
        if (S.payload && S.payload.program && S.payload.program.mediaPaused) {
          setStatus('Presentation paused by host.', false);
        } else {
          setStatus('', false);
        }
      }
      updatePlayIcon();
    });

    v.addEventListener('pause', updatePlayIcon);
    v.addEventListener('play', updatePlayIcon);
    v.addEventListener('volumechange', updateVolumeUi);
    v.addEventListener('waiting', function () {
      if (P.mode === 'screen-hls' || P.mode === 'media-video') {
        if (!v.paused && !v.ended && !E.veil.hidden) return;
        if (!v.paused && !v.ended) setStatus('Buffering…', false);
      }
    });
    v.addEventListener('error', onVideoError);
    v.addEventListener('loadedmetadata', function () {
      if (P.mode === 'media-video') applyProgramMedia(true);
    });
    v.addEventListener('ended', function () {
      if (P.mode === 'media-video') {
        P.atEnd = true;
        updatePlayIcon();
      }
    });
    v.addEventListener('click', function () {
      if (P.mode === 'screen-relay') return;
      if (P.mode === 'media-video' || P.mode === 'screen-hls') togglePlay();
    });

    // PiP lifecycle
    document.addEventListener('enterpictureinpicture', function () {
      setText(E.btnPip && E.btnPip.querySelector('span'), 'Exit PiP');
    });
    document.addEventListener('leavepictureinpicture', function () {
      setText(E.btnPip && E.btnPip.querySelector('span'), 'PiP');
    });

    E.bigPlay.addEventListener('click', function () {
      if (P.mode !== 'screen-relay' && P.mode !== 'screen-hls' && P.mode !== 'media-video') return;
      setVeil({ spinner: true });
      attemptPlay();
    });
    E.veilAction.addEventListener('click', function () {
      var action = P.veilAction;
      if (typeof action === 'function') action();
    });
    E.btnPlay.addEventListener('click', togglePlay);
    E.btnMute.addEventListener('click', function () {
      if (!E.video) return;
      if (E.video.muted || E.video.volume === 0) {
        E.video.muted = false;
        if (E.video.volume === 0) E.video.volume = 0.6;
      } else {
        E.video.muted = true;
      }
      updateVolumeUi();
    });
    E.volSlider.addEventListener('input', function () {
      if (!E.video) return;
      var val = parseFloat(E.volSlider.value);
      if (isNaN(val)) val = 1;
      E.video.volume = Math.max(0, Math.min(1, val));
      E.video.muted = val <= 0;
      updateVolumeUi();
    });
    E.btnPip.addEventListener('click', togglePip);
    E.btnFullscreen.addEventListener('click', toggleFullscreen);

    E.imageView.addEventListener('error', function () {
      if (P.mode !== 'media-image') return;
      var latest = P.latestMediaUrl;
      if (latest && E.imageView.getAttribute('data-src') !== latest) {
        E.imageView.setAttribute('data-src', latest);
        E.imageView.src = latest;
      }
    });
  }

  /* ---------------------- Relay (MSE) playback ---------------------- */

  function concatBytes(a, b) {
    if (!a || !a.length) {
      var copy = new Uint8Array(b.length);
      copy.set(b);
      return copy;
    }
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function stopRelay() {
    var rel = P.relay;
    P.relay = null;
    if (!rel) return;
    rel.aborted = true;
    if (rel.timer) clearTimeout(rel.timer);
    if (rel.controller) {
      try { rel.controller.abort(); } catch (e) { /* ignored */ }
    }
    try {
      if (rel.ms && rel.ms.readyState === 'open') rel.ms.endOfStream();
    } catch (e) { /* ignored */ }
    if (rel.objectUrl) {
      try { URL.revokeObjectURL(rel.objectUrl); } catch (e) { /* ignored */ }
    }
  }

  function stopVideoElement() {
    var v = E.video;
    if (!v) return;
    try { v.pause(); } catch (e) { /* ignored */ }
    v.removeAttribute('src');
    v.removeAttribute('data-src');
    try { v.load(); } catch (e) { /* ignored */ }
    P.mediaKey = null;
    P.mediaSig = null;
    P.screenKey = null;
    P.latestMediaUrl = null;
    P.hlsUrl = null;
    P.localPaused = false;
    P.atEnd = false;
  }

  function teardownPlayersKeepLayout() {
    P.mode = 'none';
    stopRelay();
    stopVideoElement();
    P.imgRetry = null;
  }

  function teardownAll() {
    teardownPlayersKeepLayout();
    show(E.video, false);
    show(E.imageView, false);
    E.imageView.removeAttribute('src');
    E.imageView.removeAttribute('data-src');
    setVeil(null);
    updateControlsForMode();
  }

  function startRelay(epochKey) {
    if (!('MediaSource' in window)) {
      P.mode = 'none';
      P.screenKey = null;
      show(E.video, false);
      updateControlsForMode();
      setVeil({ title: 'Playback not supported', text: 'This browser cannot play the built-in live relay stream. Try a recent version of Chrome, Edge, Firefox or Safari.' });
      return;
    }
    var rel = {
      aborted: false,
      controller: null,
      ms: null,
      sb: null,
      queue: [],
      appending: false,
      attempts: 0,
      quotaFails: 0,
      timer: null,
      objectUrl: null,
      reconnecting: false,
      epochKey: epochKey,
    };
    P.relay = rel;
    P.mode = 'screen-relay';
    P.screenKey = epochKey;
    P.localPaused = false;

    show(E.imageView, false);
    show(E.stageIdle, false);
    show(E.video, true);
    E.imageView.removeAttribute('src');

    var ms = new MediaSource();
    rel.ms = ms;
    rel.objectUrl = URL.createObjectURL(ms);
    E.video.loop = false;
    E.video.src = rel.objectUrl;
    ms.addEventListener('sourceopen', function () {
      if (rel.aborted || P.relay !== rel) return;
      openRelayStream(rel);
    }, { once: true });

    updateControlsForMode();
    setVeil({ spinner: true, title: '', text: '' });
    setStatus('Connecting to live stream…', false);
  }

  async function openRelayStream(rel) {
    var p = S.payload;
    if (!p || !p.playback || p.playback.kind !== 'relay') {
      scheduleRelayReconnect(rel);
      return;
    }
    var controller = new AbortController();
    rel.controller = controller;
    try {
      var res = await fetch(p.playback.url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error('Stream request failed (' + res.status + ')');
      var mime = res.headers.get('X-Relay-Mime') || 'video/webm; codecs="vp8,opus"';
      if (rel.aborted || P.relay !== rel) return;
      if (!rel.ms || rel.ms.readyState !== 'open') throw new Error('Media source closed');
      var sb;
      try {
        sb = rel.ms.addSourceBuffer(mime);
      } catch (e) {
        sb = rel.ms.addSourceBuffer('video/webm; codecs="vp8,opus"');
      }
      rel.sb = sb;
      try { sb.mode = 'segments'; } catch (e) { /* optional */ }
      sb.addEventListener('updateend', function () {
        rel.appending = false;
        relayAfterAppend(rel);
      });
      sb.addEventListener('error', function () {
        scheduleRelayReconnect(rel);
      });

      rel.reconnecting = false;
      rel.attempts = 0;
      rel.quotaFails = 0;
      setVeil(null);
      attemptPlay();

      var reader = res.body.getReader();
      var acc = new Uint8Array(0);
      while (!rel.aborted && P.relay === rel) {
        var chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value && chunk.value.length) acc = concatBytes(acc, chunk.value);
        var off = 0;
        while (acc.length - off >= 4) {
          var view = new DataView(acc.buffer, acc.byteOffset + off, 4);
          var len = view.getUint32(0, false);
          if (len <= 0 || len > 16 * 1024 * 1024) throw new Error('Invalid relay frame');
          if (acc.length - off < 4 + len) break;
          var frame = new Uint8Array(len);
          frame.set(acc.subarray(off + 4, off + 4 + len));
          enqueueRelayFrame(rel, frame);
          off += 4 + len;
        }
        if (off > 0) acc = off < acc.length ? acc.slice(off) : new Uint8Array(0);
      }
      if (rel.aborted || P.relay !== rel) return;
      try { reader.releaseLock(); } catch (e) { /* ignored */ }
      // Server closed the stream (epoch rotation or broadcast stop): reconnect with backoff.
      scheduleRelayReconnect(rel);
    } catch (err) {
      if (rel.aborted || P.relay !== rel) return;
      if (err && err.name === 'AbortError') return;
      scheduleRelayReconnect(rel);
    }
  }

  function enqueueRelayFrame(rel, frame) {
    if (rel.aborted || P.relay !== rel) return;
    rel.queue.push(frame);
    // Stay close to live if the decoder falls behind: drop the oldest queued chunks.
    if (rel.queue.length > 600) rel.queue.splice(0, rel.queue.length - 300);
    pumpRelayQueue(rel);
  }

  function pumpRelayQueue(rel) {
    if (rel.aborted || P.relay !== rel || !rel.sb) return;
    if (rel.appending || rel.sb.updating) return;
    if (!rel.ms || rel.ms.readyState !== 'open') return;
    if (!rel.queue.length) return;
    var frame = rel.queue.shift();
    try {
      rel.sb.appendBuffer(frame);
      rel.appending = true;
      rel.quotaFails = 0;
    } catch (err) {
      if (err && (err.name === 'QuotaExceededError' || err.code === 22)) {
        rel.quotaFails += 1;
        if (rel.quotaFails > 4) {
          scheduleRelayReconnect(rel);
          return;
        }
        try {
          var b = E.video.buffered;
          var cut = E.video.currentTime - 2;
          if (b.length > 0 && cut > b.start(0)) rel.sb.remove(b.start(0), cut);
        } catch (e2) { /* ignored */ }
        if (rel.queue.length > 240) rel.queue.splice(0, rel.queue.length - 120);
        rel.queue.unshift(frame);
        return;
      }
      scheduleRelayReconnect(rel);
    }
  }

  function relayAfterAppend(rel) {
    if (rel.aborted || P.relay !== rel || !rel.sb) return;
    try {
      var b = E.video.buffered;
      if (b.length > 0) {
        var start = b.start(0);
        var end = b.end(b.length - 1);
        var ct = E.video.currentTime;
        // Follow the live edge if the decoder drifts behind the buffer.
        if (!E.video.paused && end - ct > 6) {
          try { E.video.currentTime = Math.max(start, end - 1.2); } catch (e) { /* ignored */ }
        }
        // Trim old buffered media so long broadcasts do not exhaust memory.
        if (ct - start > 24 && !rel.sb.updating) {
          try { rel.sb.remove(start, Math.max(start + 1, ct - 12)); } catch (e) { /* ignored */ }
        }
      }
    } catch (e) { /* ignored */ }
    pumpRelayQueue(rel);
  }

  function scheduleRelayReconnect(rel) {
    if (rel.aborted || P.relay !== rel || rel.reconnecting) return;
    rel.reconnecting = true;
    rel.attempts += 1;
    if (rel.controller) {
      try { rel.controller.abort(); } catch (e) { /* ignored */ }
    }
    var delay = Math.min(5000, 400 * Math.pow(2, Math.min(rel.attempts - 1, 4)));
    setVeil({ spinner: true, title: '', text: 'Reconnecting to live stream…' });
    setStatus('Connection interrupted — reconnecting…', true);
    rel.timer = setTimeout(function () {
      if (P.relay !== rel || rel.aborted) return;
      if (P.mode !== 'screen-relay') return;
      if (!S.payload || S.payload.status !== 'live' || !S.payload.program || S.payload.program.mode !== 'screen') return;
      var epoch = S.payload.program.epoch || '';
      var currentKey = 'relay:' + epoch;
      var attempts = rel.attempts;
      P.mode = 'none';
      P.screenKey = null;
      P.relay = null;
      rel.aborted = true;
      try {
        if (rel.ms && rel.ms.readyState === 'open') rel.ms.endOfStream();
      } catch (e) { /* ignored */ }
      if (rel.objectUrl) {
        try { URL.revokeObjectURL(rel.objectUrl); } catch (e) { /* ignored */ }
      }
      startRelay(currentKey);
      if (P.relay) P.relay.attempts = attempts;
    }, delay);
  }

  /* ---------------------- Native HLS playback ---------------------- */

  function scheduleHlsRefresh() {
    P.hlsErrors = (P.hlsErrors || 0) + 1;
    if (P.hlsErrors > 5) P.hlsErrors = 5;
    P.hlsRetryAt = Date.now() + Math.min(30000, 1500 * Math.pow(2, P.hlsErrors - 1));
    P.screenKey = null;
    pollNow();
  }

  /* ---------------------- Media playback ---------------------- */

  function computeMediaTarget(prog, durSec) {
    var nowMs = Date.now() + S.clockOffset;
    var base = Number(prog.mediaPositionMs) || 0;
    var targetMs = prog.mediaPaused || !prog.mediaStartedAt ? base : base + Math.max(0, nowMs - prog.mediaStartedAt);
    var durMs = durSec ? durSec * 1000 : Number(prog.durationMs) || 0;
    if (prog.mediaLoop && durMs > 0) targetMs = targetMs % durMs;
    else if (durMs > 0) targetMs = Math.min(targetMs, Math.max(0, durMs - 150));
    return Math.max(0, targetMs) / 1000;
  }

  function loadMediaVideo(src) {
    var v = E.video;
    v.setAttribute('data-src', src);
    v.loop = false;
    v.src = src;
    v.load();
  }

  function applyProgramMedia(force) {
    var p = S.payload;
    if (!p || P.mode !== 'media-video' || !p.program) return;
    var prog = p.program;
    var v = E.video;
    var durSec = isFinite(v.duration) && v.duration > 0 ? v.duration : (Number(prog.durationMs) > 0 ? Number(prog.durationMs) / 1000 : null);
    var sig = [
      prog.mediaPaused ? 1 : 0,
      prog.mediaStartedAt || 0,
      prog.mediaPositionMs || 0,
      prog.mediaLoop ? 1 : 0,
      p.status || '',
    ].join(':');
    var target = computeMediaTarget(prog, durSec);
    v.loop = !!prog.mediaLoop;
    var durMs = durSec ? durSec * 1000 : Number(prog.durationMs) || 0;
    var pastEnd = !prog.mediaLoop && durMs > 0 && target * 1000 >= durMs - 150;

    if (sig !== P.mediaSig || force) {
      P.mediaSig = sig;
      P.localPaused = false;
      P.atEnd = false;
      if (v.readyState >= 1) {
        try { v.currentTime = target; } catch (e) { /* ignored */ }
      }
      if (prog.mediaPaused) {
        try { v.pause(); } catch (e) { /* ignored */ }
        setStatus('Presentation paused by host.', false);
      } else if (!pastEnd) {
        attemptPlay();
        setStatus('', false);
      }
      updatePlayIcon();
      return;
    }
    if (prog.mediaPaused || P.localPaused || P.atEnd || v.ended) return;
    if (pastEnd) {
      // The program timeline has reached the end of this clip; hold the last frame.
      if (!v.paused) { try { v.pause(); } catch (e) { /* ignored */ } }
      P.atEnd = true;
      updatePlayIcon();
      return;
    }
    if (v.readyState >= 2 && Math.abs(v.currentTime - target) > 1.2) {
      try { v.currentTime = target; } catch (e) { /* ignored */ }
    }
  }

  function onVideoError() {
    var v = E.video;
    if (P.mode === 'media-video') {
      var latest = P.latestMediaUrl;
      if (latest && v.getAttribute('data-src') !== latest) {
        setVeil({ spinner: true, title: '', text: '' });
        loadMediaVideo(latest);
        return;
      }
      P.mediaKey = null;
      P.mode = 'none';
      setVeil({ title: 'Presentation unavailable', text: 'The presentation media could not be loaded. Retrying…', actionLabel: 'Retry', action: pollNow });
      setStatus('Presentation media failed to load.', true);
      schedulePoll(4000);
      return;
    }
    if (P.mode === 'screen-hls') {
      setVeil({ spinner: true, title: '', text: 'Reconnecting to live stream…' });
      setStatus('Live stream interrupted — retrying…', true);
      scheduleHlsRefresh();
    }
  }

  function renderMedia(p) {
    var prog = p.program || {};
    if (!prog.mediaId || !prog.mediaKind || !prog.mediaUrl) {
      teardownPlayersKeepLayout();
      P.mode = 'idle-media';
      show(E.video, false);
      show(E.imageView, false);
      updateControlsForMode();
      setVeil({ spinner: true, title: '', text: 'Preparing presentation…' });
      return;
    }
    if (prog.mediaKind === 'image') {
      var imgKey = 'img:' + prog.mediaId;
      if (P.mode !== 'media-image' || P.mediaKey !== imgKey) {
        teardownPlayersKeepLayout();
        P.mode = 'media-image';
        P.mediaKey = imgKey;
        P.latestMediaUrl = prog.mediaUrl;
        P.imgRetry = null;
        show(E.video, false);
        show(E.imageView, true);
        E.imageView.setAttribute('data-src', prog.mediaUrl);
        E.imageView.src = prog.mediaUrl;
        setVeil(null);
        setStatus('', false);
        updateControlsForMode();
      } else {
        P.latestMediaUrl = prog.mediaUrl;
      }
      return;
    }
    if (prog.mediaKind !== 'video') {
      teardownPlayersKeepLayout();
      P.mode = 'idle-media';
      setVeil({ title: 'Unsupported media', text: 'This presentation item cannot be displayed.' });
      updateControlsForMode();
      return;
    }
    var key = 'vid:' + prog.mediaId;
    if (P.mode !== 'media-video' || P.mediaKey !== key) {
      teardownPlayersKeepLayout();
      P.mode = 'media-video';
      P.mediaKey = key;
      P.latestMediaUrl = prog.mediaUrl;
      show(E.imageView, false);
      E.imageView.removeAttribute('src');
      show(E.video, true);
      updateControlsForMode();
      setStatus('Loading presentation…', false);
      setVeil({ spinner: true, title: '', text: '' });
      loadMediaVideo(prog.mediaUrl);
    } else {
      P.latestMediaUrl = prog.mediaUrl;
    }
    applyProgramMedia(false);
    updateControlsForMode();
  }

  /* ---------------------- Screen playback ---------------------- */

  function renderScreen(p) {
    var prog = p.program || {};
    var playback = p.playback;
    show(E.imageView, false);
    E.imageView.removeAttribute('src');
    show(E.stageIdle, false);

    if (!playback || !playback.url) {
      if (P.mode !== 'idle-screen') {
        teardownPlayersKeepLayout();
        P.mode = 'idle-screen';
        show(E.video, false);
      }
      updateControlsForMode();
      setVeil({ spinner: true, title: '', text: 'Waiting for the live stream to begin…' });
      setStatus('Waiting for the broadcast signal from the host.', false);
      return;
    }

    if (playback.kind === 'relay') {
      var key = 'relay:' + (prog.epoch || '');
      if (P.mode === 'screen-relay' && P.screenKey === key && P.relay) return;
      teardownPlayersKeepLayout();
      startRelay(key);
      return;
    }

    // Native HLS (Safari / iOS; adaptive bitrate is controlled by the provider).
    var hlsKey = 'hls:' + (playback.provider || '') + ':' + String(playback.url).split('?')[0];
    if (P.mode === 'screen-hls' && P.screenKey === hlsKey && E.video.getAttribute('data-src') === playback.url) return;
    if (P.mode === 'screen-hls' && P.screenKey === hlsKey) return;

    teardownPlayersKeepLayout();
    if (Date.now() < (P.hlsRetryAt || 0)) {
      P.mode = 'none';
      show(E.video, false);
      updateControlsForMode();
      setVeil({ spinner: true, title: '', text: 'Reconnecting to live stream…' });
      setStatus('Connection interrupted — retrying…', true);
      return;
    }

    var canHls = E.video.canPlayType('application/vnd.apple.mpegurl') || E.video.canPlayType('application/x-mpegURL');
    if (!canHls) {
      P.mode = 'none';
      P.screenKey = null;
      show(E.video, false);
      updateControlsForMode();
      setVeil({
        title: 'Playback not supported in this browser',
        text: 'This event is delivered as an HLS live stream, which plays natively in Safari and on iOS. In Chrome or Firefox on desktop, ask the host to use the built-in relay stream.',
      });
      setStatus('', false);
      return;
    }

    P.mode = 'screen-hls';
    P.screenKey = hlsKey;
    P.hlsUrl = playback.url;
    P.localPaused = false;
    show(E.video, true);
    E.video.setAttribute('data-src', playback.url);
    E.video.loop = false;
    E.video.src = playback.url;
    E.video.load();
    updateControlsForMode();
    setVeil({ spinner: true, title: '', text: 'Connecting to live stream…' });
    setStatus('Connecting to live stream…', false);
    attemptPlay();
  }

  /* ---------------------- Master render ---------------------- */

  function computeScreen(p) {
    if (!p) return 'loading';
    if (p.status === 'unavailable') return 'unavailable';
    if (p.status === 'scheduled') return 'scheduled';
    var active = p.status === 'live' || p.status === 'paused';
    if (!active) return 'ended';
    if (!p.hasAccess) return 'paywall';
    if (p.status === 'paused') return 'paused';
    var mode = p.program ? p.program.mode : 'idle';
    if (mode === 'media') return 'media';
    if (mode === 'screen') return 'screen';
    return 'idle';
  }

  function render() {
    var p = S.payload;
    if (!p) return;
    var screen = computeScreen(p);
    var title = typeof p.title === 'string' ? p.title : '';

    if (title) {
      show(E.head, true);
      setText(E.title, title);
      document.title = title + ' · Private Live';
    } else {
      show(E.head, false);
    }

    var badgeMap = { live: 'LIVE', paused: 'PAUSED', scheduled: 'SCHEDULED', ended: 'ENDED' };
    if (badgeMap[p.status]) {
      setText(E.badge, badgeMap[p.status]);
      E.badge.className = 'badge badge-' + p.status;
      show(E.badge, true);
    } else {
      show(E.badge, false);
    }

    if (p.status === 'scheduled') {
      setText(
        E.scheduledText,
        p.scheduledStartAt ? 'Starts ' + App.fmt.dateTime(p.scheduledStartAt) : 'Start time to be announced'
      );
      show(E.scheduledText, true);
    } else {
      show(E.scheduledText, false);
    }

    if (!p.hasAccess && p.status !== 'unavailable' && p.status !== 'ended' && p.status !== 'scheduled') {
      var priceLabel = Number(p.priceAmount) > 0 ? App.fmt.money(p.priceAmount, p.currency) + ' · one-time' : 'Free access';
      setText(E.priceText, priceLabel);
      show(E.priceText, true);
    } else {
      show(E.priceText, false);
    }

    show(E.eyePill, p.status === 'live' || p.status === 'paused');
    if (typeof p.viewerCount === 'number') setViewers(p.viewerCount);

    // Reset per-section visibility before applying the state.
    show(E.playerShell, false);
    show(E.paywall, false);
    show(E.descPanel, false);
    show(E.messagePanel, false);
    show(E.footNote, false);
    show(E.liveTag, false);
    show(E.stageEye, false);
    show(E.stageIdle, false);

    var desc = typeof p.description === 'string' && p.description.trim() ? p.description : '';
    function showDescription() {
      if (!desc) return;
      setText(E.eventDesc, desc);
      show(E.descPanel, true);
    }

    switch (screen) {
      case 'unavailable':
        teardownAll();
        show(E.eyePill, false);
        show(E.messagePanel, true);
        setText(E.messageTitle, title || 'Broadcast unavailable');
        setText(E.messageText, p.message || 'This broadcast is temporarily unavailable.');
        break;

      case 'scheduled':
        teardownAll();
        show(E.messagePanel, true);
        setText(E.messageTitle, 'Scheduled');
        setText(
          E.messageText,
          p.scheduledStartAt
            ? 'Starts ' + App.fmt.dateTime(p.scheduledStartAt) + '. This page updates automatically when the broadcast begins.'
            : 'The host will announce the start time. This page updates automatically when the broadcast begins.'
        );
        showDescription();
        break;

      case 'paywall':
        teardownAll();
        setText(E.paywallPrice, Number(p.priceAmount) > 0 ? App.fmt.money(p.priceAmount, p.currency) : 'Free');
        setText(
          E.paywallNote,
          Number(p.priceAmount) > 0
            ? 'One-time payment for this event · each viewer pays individually'
            : 'Free broadcast · click below to unlock access'
        );
        E.paywallBtn.href = p.checkoutUrl || '/live/' + encodeURIComponent(S.slug);
        setText(E.paywallBtn, Number(p.priceAmount) > 0 ? 'Pay & Watch' : 'Watch Free');
        show(E.paywall, true);
        showDescription();
        break;

      case 'ended':
        teardownAll();
        show(E.eyePill, false);
        show(E.messagePanel, true);
        setText(E.messageTitle, 'Broadcast ended');
        setText(
          E.messageText,
          p.hasAccess ? 'This live broadcast has ended.' : 'This live broadcast has ended. Tickets for this event are no longer available.'
        );
        showDescription();
        break;

      case 'paused':
        teardownAll();
        show(E.playerShell, true);
        show(E.stageIdle, false);
        setVeil({
          title: 'Broadcast paused',
          text: 'The host has paused the live stream. It will resume shortly — keep this page open.',
        });
        setStatus('', false);
        setStageChrome('paused');
        showDescription();
        break;

      case 'idle':
        teardownAll();
        show(E.playerShell, true);
        setVeil(null);
        buildIdle('Starting soon', 'The live broadcast is being prepared. It will start momentarily.');
        setStatus('', false);
        setStageChrome('live');
        break;

      case 'media':
        show(E.playerShell, true);
        renderMedia(p);
        setStageChrome('live');
        break;

      case 'screen':
        show(E.playerShell, true);
        renderScreen(p);
        setStageChrome('live');
        break;

      default:
        break;
    }

    // Presence: only paid viewers watching a live or paused event count as connected.
    var eligible = !!p.hasAccess && (p.status === 'live' || p.status === 'paused');
    if (eligible) {
      ensureHeartbeat(p);
    } else {
      stopHeartbeat();
      if (S.joinedAt) leaveEvent();
    }
  }

  function showFatal(message) {
    teardownAll();
    show(E.head, false);
    show(E.eyePill, false);
    show(E.paywall, false);
    show(E.descPanel, false);
    show(E.playerShell, false);
    show(E.footNote, false);
    show(E.messagePanel, true);
    setText(E.messageTitle, 'Event unavailable');
    setText(E.messageText, message);
    setStatus('', false);
    stopHeartbeat();
  }

  /* ---------------------- Polling ---------------------- */

  function schedulePoll(delay) {
    if (S.pollTimer) clearTimeout(S.pollTimer);
    var d = typeof delay === 'number' ? delay : 4000;
    S.pollTimer = setTimeout(poll, d);
  }

  function pollNow() {
    if (S.pollTimer) clearTimeout(S.pollTimer);
    poll();
  }

  async function poll() {
    if (S.polling) return;
    S.polling = true;
    try {
      var p = await App.api('/api/public/events/' + encodeURIComponent(S.slug), { csrf: false });
      if (!p || typeof p !== 'object') throw new Error('Unexpected server response');
      S.payload = p;
      if (typeof p.serverTime === 'number') S.clockOffset = p.serverTime - Date.now();
      render();
      schedulePoll(4000);
    } catch (err) {
      if (!S.payload) {
        var status = err && err.status;
        var fatal = status === 404 || status === 403 || status === 410;
        showFatal(
          fatal
            ? 'This event link is not valid or is no longer available.'
            : 'The event could not be loaded. Check your connection — retrying automatically…'
        );
        schedulePoll(fatal ? 20000 : 5000);
      } else {
        setStatus('Connection issue — retrying…', true);
        schedulePoll(5000);
      }
    } finally {
      S.polling = false;
    }
  }

  /* ---------------------- Presence heartbeat ---------------------- */

  function ensureHeartbeat(p) {
    var interval = Math.max(3, Math.min(30, Number(p.heartbeatSeconds) || 5)) * 1000;
    if (!S.joinedAt) {
      S.joinedAt = Date.now();
      S.lastTick = Date.now();
    }
    if (!S.hbTimer) {
      S.hbInterval = interval;
      S.lastTick = Date.now();
      beat();
      S.hbTimer = setInterval(beat, interval);
    } else if (S.hbInterval !== interval) {
      clearInterval(S.hbTimer);
      S.hbInterval = interval;
      S.hbTimer = setInterval(beat, interval);
    }
  }

  function stopHeartbeat() {
    if (S.hbTimer) {
      clearInterval(S.hbTimer);
      S.hbTimer = null;
    }
    S.hbInterval = 0;
  }

  async function beat() {
    var p = S.payload;
    if (!p || !S.joinedAt) return;
    if (!(p.hasAccess && (p.status === 'live' || p.status === 'paused'))) return;
    if (document.visibilityState === 'hidden') {
      S.lastTick = Date.now();
      return;
    }
    var nowMs = Date.now();
    var delta = Math.max(0, Math.min(120, (nowMs - S.lastTick) / 1000));
    S.lastTick = nowMs;
    try {
      var res = await App.api('/api/public/events/' + encodeURIComponent(S.slug) + '/heartbeat', {
        method: 'POST',
        csrf: false,
        body: { joinedAt: S.joinedAt, watchDeltaSeconds: Math.round(delta * 100) / 100 },
      });
      if (res && typeof res.viewerCount === 'number') setViewers(res.viewerCount);
    } catch (err) {
      // Transient failure: the next heartbeat retries.
    }
  }

  function leaveEvent() {
    if (!S.joinedAt || !S.slug) return;
    var url = '/api/public/events/' + encodeURIComponent(S.slug) + '/leave';
    try {
      if (navigator.sendBeacon) navigator.sendBeacon(url);
      else fetch(url, { method: 'POST', credentials: 'same-origin', keepalive: true });
    } catch (e) { /* ignored */ }
    S.joinedAt = null;
  }

  /* ======================================================================
   * CHECKOUT PAGE
   * ==================================================================== */
  var C = {
    session: null,
    statusTimer: null,
    redirectStarted: false,
  };

  function initCheckoutPage() {
    var segs = location.pathname.split('/').filter(Boolean);
    var token = segs.length >= 2 && segs[0] === 'pay' ? decodeURIComponent(segs[1]) : '';
    if (!token) {
      checkoutFatal('This checkout link is not valid.');
      return;
    }

    C.loading = el('pay-loading');
    C.content = el('pay-content');
    C.title = el('pay-title');
    C.sub = el('pay-sub');
    C.sumEvent = el('sum-event');
    C.sumGateway = el('sum-gateway');
    C.sumAmount = el('sum-amount');
    C.testmode = el('pay-testmode');
    C.note = el('pay-gateway-note');
    C.error = el('pay-error');
    C.success = el('pay-success');
    C.btn = el('pay-btn');
    C.polling = el('pay-polling');
    C.backLink = el('back-link');
    C.fatal = el('pay-fatal');
    C.backWrap = el('pay-back-wrap');

    C.btn.addEventListener('click', function () {
      if (!C.session) return;
      show(C.error, false);
      var order = (C.session.order || {});
      if (order.gateway === 'sandbox') paySandbox();
      else if (order.gateway === 'razorpay') openRazorpay();
      else startStatusPolling();
    });

    startCheckout(token);
  }

  function checkoutFatal(message) {
    if (C.loading) show(C.loading, false);
    if (C.content) show(C.content, false);
    if (C.btn) show(C.btn, false);
    if (C.polling) show(C.polling, false);
    stopStatusPollingSilent();
    if (C.fatal) {
      C.fatal.textContent = message;
      show(C.fatal, true);
    }
    if (C.backWrap) show(C.backWrap, true);
  }

  function showCheckoutError(message) {
    if (!C.error) return;
    C.error.textContent = message;
    show(C.error, !!message);
  }

  function gatewayLabel(order) {
    if (!order) return '';
    if (order.gateway === 'sandbox') return 'Sandbox test payment (no real money charged)';
    if (order.gateway === 'razorpay') return 'Razorpay · UPI, cards, net banking';
    return App.fmt.titleCase(order.gateway || '') || 'Payment gateway';
  }

  async function startCheckout(token) {
    try {
      var session = await App.api('/api/public/checkout', {
        method: 'POST',
        csrf: false,
        body: { slug: token },
      });
      if (!session || !session.event) throw new Error('Checkout could not be prepared.');
      C.session = session;
      renderCheckoutSession(session);
    } catch (err) {
      var msg = (err && err.message) || 'Checkout could not be started. Please try again.';
      if (err && (err.status === 403 || err.status === 404 || err.status === 409)) {
        checkoutFatal(msg);
      } else {
        show(C.loading, false);
        show(C.content, true);
        showCheckoutError(msg);
        if (C.btn) show(C.btn, false);
        if (C.backWrap) show(C.backWrap, true);
      }
    }
  }

  function renderCheckoutSession(s) {
    var ev = s.event || {};
    var order = s.order || {};
    document.title = 'Secure Checkout · ' + (ev.title || 'Private Live');

    show(C.loading, false);
    show(C.content, true);
    show(C.error, false);
    show(C.note, false);
    show(C.testmode, false);
    show(C.success, false);
    show(C.polling, false);

    setText(C.title, 'Access · ' + (ev.title || 'Live event'));
    setText(C.sub, ev.description || 'Complete your payment to unlock this live broadcast.');
    setText(C.sumEvent, ev.title || 'Live event');
    setText(C.sumGateway, gatewayLabel(order));

    var isFree = !!s.free || Number(order.amountMinor) === 0;
    setText(C.sumAmount, isFree ? 'Free' : App.fmt.money(order.amountMinor, order.currency || ev.currency || 'INR'));

    if (ev.slug) {
      C.backLink.href = '/live/' + encodeURIComponent(ev.slug);
      C.backLink.textContent = '← Back to event';
    }

    if (s.alreadyPaid) {
      paymentSuccess(
        isFree
          ? 'This is a free event — your access is unlocked.'
          : 'You already have access to this event.',
        ev.slug || '',
        isFree
      );
      return;
    }

    if (order.gateway === 'sandbox') {
      show(C.testmode, true);
      setText(C.btn, 'Complete test payment');
    } else if (order.gateway === 'razorpay') {
      setText(C.btn, 'Pay ' + App.fmt.money(order.amountMinor, order.currency || 'INR') + ' securely');
      if (order.testMode) show(C.testmode, true);
    } else {
      setText(C.btn, 'Pay ' + App.fmt.money(order.amountMinor, order.currency || 'INR'));
      C.note.textContent = 'Complete the payment in the gateway checkout. This page unlocks automatically once the gateway confirms your payment on the server.';
      show(C.note, true);
    }
    show(C.btn, true);
    App.setBusy(C.btn, false);
  }

  function paymentSuccess(message, slug, freeAccess) {
    stopStatusPolling();
    show(C.polling, false);
    show(C.error, false);
    show(C.note, false);
    show(C.testmode, false);
    show(C.btn, false);
    show(C.content, true);
    C.success.textContent = message;
    show(C.success, true);

    var targetSlug = slug || (C.session && C.session.event && C.session.event.slug) || '';
    if (targetSlug) {
      var url = '/live/' + encodeURIComponent(targetSlug);
      if (C.backLink) {
        C.backLink.href = url;
        C.backLink.textContent = 'Open broadcast →';
      }
      if (!C.redirectStarted && !freeAccess) {
        C.redirectStarted = true;
        setTimeout(function () { location.assign(url); }, 1400);
      }
    }
  }

  function paySandbox() {
    App.setBusy(C.btn, true, 'Processing test payment…');
    show(C.error, false);
    App.api('/api/public/payments/sandbox-complete', {
      method: 'POST',
      csrf: false,
      body: { orderId: C.session.order.orderId },
    })
      .then(function () {
        App.setBusy(C.btn, false);
        paymentSuccess('Test payment confirmed by the server. Your access has been granted.');
      })
      .catch(function (err) {
        App.setBusy(C.btn, false);
        showCheckoutError((err && err.message) || 'The test payment could not be completed. Please try again.');
        startStatusPolling();
      });
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error('Could not load the payment gateway. Check your connection and try again.')); };
      document.head.appendChild(script);
    });
  }

  function openRazorpay() {
    var s = C.session;
    var order = s.order || {};
    if (!order.keyId || !order.orderId) {
      showCheckoutError('The payment gateway is not ready for this order. Please reload this page.');
      return;
    }
    App.setBusy(C.btn, true, 'Opening secure checkout…');
    show(C.error, false);

    loadScript('https://checkout.razorpay.com/v1/checkout.js')
      .then(function () {
        if (typeof window.Razorpay !== 'function') throw new Error('Payment gateway unavailable.');
        var rzp = new window.Razorpay({
          key: order.keyId,
          amount: order.amountMinor,
          currency: order.currency,
          name: 'Private Live',
          description: s.event.title,
          order_id: order.orderId,
          image: undefined,
          theme: { color: '#E32636' },
          handler: function (response) {
            verifyRazorpayPayment(response);
          },
          modal: {
            ondismiss: function () {
              App.setBusy(C.btn, false);
              showCheckoutError('The payment window was closed before completion. You can try again.');
            },
          },
        });
        rzp.on('payment.failed', function (response) {
          var desc = response && response.error && response.error.description;
          App.setBusy(C.btn, false);
          showCheckoutError(desc || 'The payment failed. Please try again.');
        });
        App.setBusy(C.btn, false);
        rzp.open();
      })
      .catch(function (err) {
        App.setBusy(C.btn, false);
        showCheckoutError((err && err.message) || 'Could not open the payment gateway. Check your connection and try again.');
        startStatusPolling();
      });
  }

  async function verifyRazorpayPayment(response) {
    show(C.error, false);
    App.setBusy(C.btn, true, 'Verifying payment…');
    try {
      var result = await App.api('/api/public/payments/confirm', {
        method: 'POST',
        csrf: false,
        body: {
          orderId: C.session.order.orderId,
          paymentId: response.razorpay_payment_id,
          signature: response.razorpay_signature,
        },
      });
      App.setBusy(C.btn, false);
      var paid = !result || result.paid !== false;
      if (result && (result.status === 'failed' || result.status === 'refunded')) {
        showCheckoutError('The payment was not completed (' + result.status + '). If money was deducted it will be returned by the gateway.');
        App.setBusy(C.btn, false, '');
        show(C.btn, true);
        return;
      }
      if (paid) {
        paymentSuccess('Payment verified by the server. Your access has been granted.');
      } else {
        showCheckoutError('Payment is still being confirmed. This page will update automatically.');
        startStatusPolling();
      }
    } catch (err) {
      App.setBusy(C.btn, false);
      showCheckoutError(
        (err && err.message) ||
          'Payment verification is pending. If money was deducted, access will be granted automatically once the gateway confirms.'
      );
      startStatusPolling();
    }
  }

  function stopStatusPollingSilent() {
    if (C.statusTimer) {
      clearTimeout(C.statusTimer);
      C.statusTimer = null;
    }
  }

  function stopStatusPolling() {
    stopStatusPollingSilent();
    if (C.polling) show(C.polling, false);
  }

  function startStatusPolling() {
    if (!C.session || !C.session.order || !C.session.order.orderId) return;
    if (C.statusTimer) return;
    show(C.polling, true);
    var startedAt = Date.now();
    var tick = async function () {
      C.statusTimer = null;
      var order = C.session.order;
      try {
        var st = await App.api(
          '/api/public/payments/status/' + encodeURIComponent(order.orderId) + '?gateway=' + encodeURIComponent(order.gateway),
          { csrf: false }
        );
        var state = st && (st.status || st.paymentStatus) ? (st.status || st.paymentStatus) : '';
        var paid = !!(st && (st.paid === true || st.granted === true || state === 'paid' || state === 'success'));
        if (paid) {
          paymentSuccess('Payment confirmed by the server. Your access has been granted.');
          return;
        }
        if (state === 'failed' || state === 'refunded') {
          stopStatusPolling();
          App.setBusy(C.btn, false);
          showCheckoutError(
            state === 'failed'
              ? 'The payment failed. If money was deducted it will be returned by the gateway.'
              : 'This payment was refunded. Contact the host if you believe this is a mistake.'
          );
          return;
        }
      } catch (err) {
        // Transient network failure: keep polling until the deadline.
      }
      if (Date.now() - startedAt > 180000) {
        stopStatusPolling();
        App.setBusy(C.btn, false);
        showCheckoutError('We have not received the payment confirmation yet. If money was deducted, access will be granted automatically once the gateway confirms it.');
        return;
      }
      C.statusTimer = setTimeout(tick, 3000);
    };
    C.statusTimer = setTimeout(tick, 2000);
  }
})();
