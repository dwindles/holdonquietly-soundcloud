// Preload runs in the SoundCloud page context. It:
//  - injects a slim custom titlebar (SoundCloud wordmark + palette + window btns)
//  - injects a color / gradient picker that recolors SoundCloud's orange accent
//  - hides clutter (GO MOBILE, footer legal links, upsell / cookie popups)
//  - styles the scrollbar
// Window controls talk to the main process over IPC (exposed via contextBridge).

// WebView2 injects this whole file before page scripts (CSP-exempt), so code
// here runs directly in the page's main world. Window controls + drag talk to
// the C# host via window.chrome.webview.postMessage.
function scPost(cmd) {
  try { window.chrome.webview.postMessage(cmd); } catch (e) {}
}

// "Log in on your phone" — redeem side. The desktop app's QR opens the proxy with
// SoundCloud's two login cookies in the URL fragment (never sent to any server).
// Set them on this domain, scrub them from the address bar, and reload signed in.
// Only ever on the proxy, never on soundcloud.com itself.
(() => {
  try {
    const h = location.hash || '';
    if (h.indexOf('#hoq-login=') !== 0) return;
    if (!/(^|\.)holdonquietly\.com$/i.test(location.hostname)) return;
    // Scrub first, whatever happens next, so the login never sits in the
    // address bar or the history entry.
    history.replaceState(null, '', location.pathname + location.search);
    let b = h.slice(11).replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    const d = JSON.parse(atob(b));
    // Cookie-safe characters only: a ';' in a value would smuggle in attributes.
    // RFC 6265 cookie-octet: printable ASCII minus space, " , ; and \ (sc_session
    // is URL-encoded JSON, so it carries { } % : — a narrower set refused it).
    const ok = (v) => typeof v === 'string' && /^[!#-+\--:<-\[\]-~]{8,1024}$/.test(v);
    if (!ok(d.o)) return;
    const tail = '; path=/; max-age=31536000; secure; samesite=lax';
    const dom = '; domain=.' + location.hostname;
    // Drop any half-session first so there's no duplicate cookie to trip on.
    ['oauth_token', 'sc_session'].forEach((n) => {
      document.cookie = n + '=; path=/; max-age=0';
      document.cookie = n + '=; path=/; max-age=0' + dom;
    });
    // The proxy's pair service sets the login (proxy/pair-server.js): Safari caps
    // a cookie set from script at 7 days, Home Screen web apps included, which
    // signed phones out every week. Set from here only if that fails.
    const here = () => {
      document.cookie = 'oauth_token=' + d.o + tail;            // host-only, as SoundCloud sets it
      if (ok(d.s)) document.cookie = 'sc_session=' + d.s + tail + dom;
      document.cookie = 'soundcloud_session_hint=1' + tail + dom;
    };
    fetch('/__hoq/pair/login', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ o: d.o, s: ok(d.s) ? d.s : '', h: location.hostname }),
    }).then((r) => { if (!r.ok) here(); }, here).then(() => location.reload(), () => location.reload());
  } catch (e) {}
})();

// <hoq-webi-bridge>
// --- New track pages through the proxy ("webi" bridge) -----------------------
// Signed in, SoundCloud shows track pages with its new app inside an iframe and
// the two talk by postMessage — pinned to https://soundcloud.com both ways: the
// frame posts to the parent with that target origin (the browser drops it when
// the parent is our proxy), and it ignores any message whose origin isn't on
// its TRUSTED_V2_ORIGINS list. Both ends live on the proxy (hoq-rewrites.conf
// points webi_host here): re-address what the frame posts to the parent, and
// inside the frame present the parent's messages as SoundCloud's. Proxy only.
//
// Each piece is guarded on its own: Safari refused the first version's trick of
// redefining the parent's postMessage from inside the frame, the one try/catch
// swallowed everything after it, and song pages sat loading forever on iPhone.
(() => {
  const SC = 'https://soundcloud.com';
  const isSC = (t) => t === SC || t === SC + '/';
  if (!/(^|\.)holdonquietly\.com$/i.test(location.hostname)) return;

  if (window === window.top) {
    // The app owns its postMessage. A call addressed to SoundCloud comes from
    // the frame: hand it to the frame's courier (below), because a message's
    // .source is the realm of the script that called postMessage last, and the
    // app only accepts "ready" from the frame itself.
    try {
      const native = window.postMessage;
      window.__hoqNativePostMessage = native;
      window.postMessage = function (msg, target) {
        const a = Array.prototype.slice.call(arguments);
        if (isSC(target)) {
          a[1] = location.origin;
          if (typeof window.__hoqFrameCourier === 'function') return window.__hoqFrameCourier(a);
        }
        return native.apply(window, a);
      };
    } catch (e) {}
    return;
  }
  if (!/^\/n\//.test(location.pathname)) return;

  // Frame: the courier is frame-realm code, so what it sends is the frame's.
  // Only a plain property on the parent — nothing of the parent is redefined.
  try {
    const par = window.parent;
    const native = par.__hoqNativePostMessage;
    if (native) par.__hoqFrameCourier = function (a) { return native.apply(par, a); };
  } catch (e) {}

  try {
    const d = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
    Object.defineProperty(MessageEvent.prototype, 'origin', {
      configurable: true, enumerable: d.enumerable,
      get() {
        const o = d.get.call(this);
        return o === location.origin && this.source === window.parent ? SC : o;
      },
    });
  } catch (e) {}

  try {
      // The new app's code loads straight from SoundCloud's asset CDN, not
      // through us, so nginx never rewrites its API hosts — and those refuse our
      // origin (/me, likes, reposts, comments all "Failed to fetch"). Send the
      // calls through the proxy's subdomains, and hand back the answers with
      // nginx's host rewrites undone: the new app only accepts artwork from
      // SoundCloud's own hosts and crashed ("Something went wrong") on ours.
      const H = location.hostname.replace(/\./g, '\\.');
      const API = /^https:\/\/(api-v2|api-auth|api|graph)\.soundcloud\.com(?=[/?]|$)/;
      const BACK = [
        ['hls', 'cf-hls-media.sndcdn.com'], ['hls2', 'hls-media.sndcdn.com'], ['secure-cdn', 'secure.sndcdn.com'],
        ['a-v2', 'a-v2.sndcdn.com'], ['style', 'style.sndcdn.com'], ['va', 'va.sndcdn.com'], ['wis', 'wis.sndcdn.com'],
        ['wave', 'wave.sndcdn.com'], ['i1', 'i1.sndcdn.com'], ['i2', 'i2.sndcdn.com'], ['i3', 'i3.sndcdn.com'], ['i4', 'i4.sndcdn.com'],
        ['api-v2', 'api-v2.soundcloud.com'], ['api-auth', 'api-auth.soundcloud.com'], ['api', 'api.soundcloud.com'],
        ['graph', 'graph.soundcloud.com'], ['secure', 'secure.soundcloud.com'], ['pushers', 'pushers.soundcloud.com'], ['dwt', 'dwt.soundcloud.com'],
      ].map(([sub, real]) => [new RegExp('\\b' + sub.replace(/-/g, '\\-') + '\\.' + H + '\\b', 'g'), real]);
      const unRewrite = (t) => BACK.reduce((s, [re, real]) => s.replace(re, real), t);
      const fix = (u) => (typeof u === 'string' && API.test(u) ? u.replace(API, (m, h) => 'https://' + h + '.' + location.hostname) : u);
      const fetch0 = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && typeof input.url === 'string' ? input.url : '';
        if (!API.test(url)) return fetch0.apply(this, arguments);
        const req = typeof input === 'string' || input instanceof URL ? fix(url) : new Request(fix(url), input);
        return fetch0.call(this, req, init).then((r) => {
          // JSON only: buffering a stream (text/event-stream) would never finish.
          if (!/application\/json/.test(r.headers.get('content-type') || '')) return r;
          return r.text().then((t) => new Response(unRewrite(t), { status: r.status, statusText: r.statusText, headers: r.headers }));
        });
      };
  } catch (e) {}
})();
// --- Phone site: no Google display ads -----------------------------------------
// The desktop app's blocker extension stops these; a website can't load one.
// SoundCloud's own code sets up a full-screen "webi_interstitial" slot
// (#div-gpt-ad-interstitial) and adds Google's gpt.js to <head> with appendChild
// once cookie consent allows it. On the proxy, scripts from Google's ad hosts are
// never added (top page and the new app's frames alike), so the slot never fills.
(() => {
  try {
    if (!/(^|\.)holdonquietly\.com$/i.test(location.hostname)) return;
    const AD = /^https?:\/\/([a-z0-9-]+\.)*(doubleclick\.net|googlesyndication\.com|googletagservices\.com|adservice\.google\.com|amazon-adsystem\.com)\//i;
    const isAd = (n) => !!n && n.nodeName === 'SCRIPT' && AD.test(n.src || '');
    const N = Node.prototype, app0 = N.appendChild, ins0 = N.insertBefore;
    N.appendChild = function (n) { return isAd(n) ? n : app0.call(this, n); };
    N.insertBefore = function (n, ref) { return isAd(n) ? n : ins0.call(this, n, ref); };
    const st = document.createElement('style');
    st.textContent = '#div-gpt-ad-interstitial, [id^="div-gpt-ad"], [id^="google_ads_iframe"], ins.adsbygoogle, #google_vignette { display: none !important; }';
    (document.head || document.documentElement).appendChild(st);
  } catch (e) {}
})();
// </hoq-webi-bridge>

// --- iPhone (phone site): which <audio> is playing -----------------------------
// There the phone site plays through Safari's own HLS on a plain <audio>, with no
// Web Audio in the path (window.__hoqNativeHls, set by the proxy build), so
// createMediaElementSource below never runs and __hoqMediaEl was never set: the
// lock screen's position, the gap keep-alive and the players had no element.
// Taken from play() instead.
(() => {
  try {
    if (!window.__hoqNativeHls) return;
    const P = HTMLMediaElement.prototype, play0 = P.play;
    P.play = function () {
      if (this instanceof HTMLAudioElement) window.__hoqMediaEl = this;
      return play0.apply(this, arguments);
    };
  } catch (e) {}
})();

// --- iPhone, locked: keep the page awake between songs -------------------------
// iOS freezes a locked page's scripts once it stops playing audio, and between
// songs nothing plays: SoundCloud's own code never got to start the next one
// until the phone was unlocked. For those few seconds (from just before a song
// ends until the next one plays, at most 25 s) a Web Audio source plays a
// constant 0.0001: inaudible, but not silence, so the page counts as playing.
// Its context is unlocked by your first tap and kept suspended otherwise.
// localStorage hoqKeepAlive = "0" turns it off.
(() => {
  try {
    if (!window.__hoqNativeHls) return;
    let off = false;
    try { off = localStorage.getItem('hoqKeepAlive') === '0'; } catch (e) {}
    const AC = window.AudioContext || window.webkitAudioContext;
    if (off || !AC) return;
    let ac = null, src = null, stopT = 0;
    const unlock = () => {
      if (ac) return;
      try { ac = new AC(); } catch (e) { ac = null; return; }
      ac.resume().then(() => { if (!src) ac.suspend().catch(() => {}); }, () => {});
    };
    ['touchend', 'click'].forEach((ev) => document.addEventListener(ev, unlock, { capture: true, passive: true }));
    const stop = () => {
      clearTimeout(stopT);
      if (src) { try { src.stop(); src.disconnect(); } catch (e) {} src = null; }
      if (ac && ac.state === 'running') ac.suspend().catch(() => {});
    };
    const start = () => {
      if (src || !ac) return;
      try {
        src = ac.createConstantSource();
        src.offset.value = 0.0001;
        src.connect(ac.destination);
        src.start();
      } catch (e) { src = null; return; }
      ac.resume().catch(() => {});
      clearTimeout(stopT);
      stopT = setTimeout(stop, 25000);
    };
    let bound = null;
    setInterval(() => {
      const el = window.__hoqMediaEl;
      if (!el || el === bound) return;
      bound = el;
      el.addEventListener('timeupdate', () => {
        const left = (el.duration - el.currentTime) / (el.playbackRate || 1);
        if (document.hidden && isFinite(left) && left > 0 && left < 3) start();
      });
      el.addEventListener('ended', () => { if (document.hidden) start(); });
      el.addEventListener('playing', () => { if (src) setTimeout(stop, 1500); });
    }, 1000);
  } catch (e) {}
})();

// --- Lock screen / Now Playing controls ---------------------------------------
// SoundCloud's player registers seekforward/seekbackward for every track, and
// iOS shows that pair as ±10 buttons IN PLACE OF previous/next whenever both
// exist. Refusing the pair gives the lock screen track skip, like SoundCloud's
// own app; seekto makes its scrubber draggable. (The app's ★ is a native-only
// control — the Media Session API has no like action, so no site can show it.)
// Kept in place, not set once: iOS greyed out next and the scrubber on the
// phone. Previous/next and seekto are put back whenever anything clears them,
// re-applied as tracks change, and the position is reported (SoundCloud never
// calls setPositionState, and iOS wants it for a draggable scrubber).
(() => {
  try {
    const MS = window.MediaSession;
    if (!MS || !navigator.mediaSession || MS.prototype.__hoqLock) return;
    MS.prototype.__hoqLock = true;
    const orig = MS.prototype.setActionHandler;
    const click = (sel) => { const b = document.querySelector(sel); if (b) b.click(); };
    const seekTo = (sec) => {
      const wrap = document.querySelector('.playbackTimeline__progressWrapper');
      const dur = typeof playerProgress === 'function' ? playerProgress().dur : 0;
      if (!wrap || !(dur > 0)) return;
      const r = wrap.getBoundingClientRect();
      const x = r.left + Math.max(0, Math.min(1, sec / dur)) * r.width, y = r.top + r.height / 2;
      wrap.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y }));
      wrap.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x, clientY: y }));
    };
    // Ours, for when SoundCloud has none (it sets previous/next once; its own
    // play-next goes through its queue, so it's kept when it's there).
    const mine = {
      nexttrack: () => click('.skipControl__next'),
      previoustrack: () => click('.skipControl__previous'),
      seekto: (d) => { if (d && isFinite(d.seekTime)) seekTo(d.seekTime); },
    };
    const sc = {};
    const pick = (action, handler) => {
      if (action === 'seekforward' || action === 'seekbackward') return null;
      if (action === 'seekto') return mine.seekto;
      return handler || mine[action] || null;
    };
    MS.prototype.setActionHandler = function (action, handler) {
      if (action in mine) sc[action] = handler || null;
      return orig.call(this, action, pick(action, handler));
    };
    const ms = navigator.mediaSession;
    const install = () => {
      ['nexttrack', 'previoustrack', 'seekto'].forEach((a) => {
        try { orig.call(ms, a, pick(a, sc[a])); } catch (e) {}
      });
      ['seekforward', 'seekbackward'].forEach((a) => { try { orig.call(ms, a, null); } catch (e) {} });
    };
    let lastKey = '', boundEl = null;
    const tick = () => {
      const el = window.__hoqMediaEl;
      if (el && el !== boundEl) {
        boundEl = el;   // its own events: SoundCloud's <audio> isn't in the page, so they never reach document
        ['play', 'pause', 'seeked', 'loadedmetadata', 'ratechange'].forEach((ev) => el.addEventListener(ev, () => setTimeout(tick, 0)));
      }
      const key = (el && (el.currentSrc || el.src)) || '';
      if (key !== lastKey) { lastKey = key; install(); }   // a new track: put ours back
      if (el && ms.setPositionState) {
        const dur = el.duration;
        if (isFinite(dur) && dur > 0) {
          try { ms.setPositionState({ duration: dur, position: Math.max(0, Math.min(el.currentTime || 0, dur)), playbackRate: el.playbackRate || 1 }); } catch (e) {}
        }
      }
    };
    setTimeout(install, 4000);
    setInterval(tick, 2000);
    // a seek, a pause or a new song: tell iOS right away rather than at the next tick
    ['play', 'pause', 'seeked', 'loadedmetadata', 'ratechange'].forEach((ev) =>
      document.addEventListener(ev, () => setTimeout(tick, 0), true));
  } catch (e) {}
})();

// --- Copy-protected songs: a time limit on asking for their key ---------------
// SoundCloud's player asks again when its licence server fails, but sets no time limit:
// one answer that never came left the song at 0:00 "playing" for ever, and every protected
// song after it too (the audio element stays locked until that request ends).
(() => {
  try {
    const X = XMLHttpRequest.prototype, open = X.open;
    if (X.__hoqLic) return;
    X.__hoqLic = true;
    X.open = function (method, url) {
      const r = open.apply(this, arguments);
      try { if (/^https:\/\/license\.media-streaming\./.test(String(url)) && !this.timeout) this.timeout = 10000; } catch (e) {}
      return r;
    };
  } catch (e) {}
})();

// --- Audio tap for the visualizer / ambient nebula ---------------------------
// SoundCloud plays through Web Audio and makes exactly ONE MediaElementSource on
// its audio element (a same-origin blob: with crossOrigin=anonymous, so it is
// NOT CORS-tainted). We can't create a second source on that element, but this
// runs before SoundCloud's code, so we patch createMediaElementSource to hang an
// AnalyserNode off their source the moment they make it — giving us real
// frequency data. Purely a tap: the analyser is never connected to a destination.
(() => {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || AC.prototype.__hoqTapped) return;
    AC.prototype.__hoqTapped = true;
    const orig = AC.prototype.createMediaElementSource;
    AC.prototype.createMediaElementSource = function (el) {
      const node = orig.call(this, el);
      try {
        const an = this.createAnalyser();
        an.fftSize = 512; an.smoothingTimeConstant = 0.82;
        node.connect(an);
        window.__hoqAudioAnalyser = an;
      } catch (e) {}
      try {
        // THIS context is the one SoundCloud actually plays through, so it is the
        // one whose output device we can steer with setSinkId (the "play out of…"
        // picker). Element-level el.setSinkId() aborts in WebView2; context-level
        // works. Capturing it here — the moment SC wires up its source — is why
        // this patch has to run before SC's code (it does; injected at doc-start).
        window.__hoqSCAC = this;
        window.__hoqMediaEl = el;   // the <audio> element — used for seek/volume/time in the mini player
        if (typeof window.__hoqApplySink === 'function') window.__hoqApplySink();
      } catch (e) {}
      return node;
    };
  } catch (e) {}
})();

// --- Audio output routing (the header "play out of <device>" picker) ----------
// SoundCloud's own AudioContext (captured above) drives playback; setSinkId on it
// moves ALL SoundCloud audio to a chosen device — e.g. your headphones — without
// touching the Windows default. Storing the choice here (not just in the picker)
// so it re-applies automatically the instant SC builds its context on first play.
(() => {
  try {
    window.__hoqSinkId = (() => { try { return localStorage.getItem('hoqSinkId') || ''; } catch (e) { return ''; } })();
    // Returns a promise<bool>. Never rejects, and crucially can only move the
    // audio or no-op — it never silences it (no graph surgery, just a sink swap).
    window.__hoqApplySink = function () {
      const ac = window.__hoqSCAC;
      const id = window.__hoqSinkId || '';
      if (!ac || typeof ac.setSinkId !== 'function') return Promise.resolve(false);
      try {
        return Promise.resolve(ac.setSinkId(id)).then(() => true).catch(() => false);
      } catch (e) { return Promise.resolve(false); }
    };
  } catch (e) {}
})();

// --- Output-device watchdog -------------------------------------------------------
// A chosen output that stops taking audio (monitor/HDMI asleep or switched input,
// headset unplugged, device grabbed exclusively) freezes the AudioContext clock.
// SoundCloud then waits forever and EVERY song shows as buffering. If the clock
// stalls while a song should be playing, fall back to the system default for this
// session (the saved choice is kept) and say so. When Windows reports a device
// change, the saved device is tried again.
(() => {
  try {
    let lastAc = -1, lastWall = 0, stalls = 0, fellBackFrom = '';
    const playingNow = () => { const b = document.querySelector('.playControls__play'); return !!b && /^pause/i.test(b.getAttribute('aria-label') || ''); };
    const fallBack = (why) => {
      const id = window.__hoqSinkId || '';
      if (!id) return false;
      fellBackFrom = id; window.__hoqSinkId = '';          // session only: localStorage keeps the choice
      try { window.__hoqApplySink(); } catch (e) {}
      try { window.__hoqUpdate && window.__hoqUpdate('notice', 'Switched to your default speakers', 'Your chosen output stopped responding' + (why ? ' (' + why + ')' : '') + '. It will be tried again when it reconnects.'); } catch (e) {}
      return true;
    };
    window.__hoqSinkWatch = { get fellBackFrom() { return fellBackFrom; } };
    setInterval(() => {
      const ac = window.__hoqSCAC; if (!ac) return;
      if (!ac.__hoqErrHooked) { ac.__hoqErrHooked = true; try { ac.addEventListener('error', () => fallBack('device error')); } catch (e) {} }
      const now = performance.now() / 1000;
      if (playingNow() && ac.state === 'suspended') { try { ac.resume(); } catch (e) {} }
      if (playingNow() && ac.state === 'running' && lastAc >= 0 && now - lastWall > 0.5) {
        const rate = (ac.currentTime - lastAc) / (now - lastWall);
        stalls = rate < 0.5 ? stalls + 1 : 0;
        if (stalls >= 3) { stalls = 0; fallBack(''); }
      } else stalls = 0;
      lastAc = ac.currentTime; lastWall = now;
    }, 1500);
    navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener('devicechange', () => {
      if (!fellBackFrom) return;
      navigator.mediaDevices.enumerateDevices().then((ds) => {
        if (!ds.some((d) => d.kind === 'audiooutput' && d.deviceId === fellBackFrom)) return;
        let saved = ''; try { saved = localStorage.getItem('hoqSinkId') || ''; } catch (e) {}
        if (saved !== fellBackFrom) { fellBackFrom = ''; return; }   // they picked something else meanwhile
        window.__hoqSinkId = fellBackFrom; fellBackFrom = '';
        try { window.__hoqApplySink(); } catch (e) {}
      }).catch(() => {});
    });
  } catch (e) {}
})();

// --- Equalizer -----------------------------------------------------------------
// A 6-band graphic EQ spliced into SoundCloud's own audio graph at the very last
// stage. Rather than reroute SC's source (which risks breaking its volume), we
// patch AudioNode.connect so that whatever SC connects to the context destination
// is transparently passed through our filter chain first. SC's internal graph is
// left completely untouched. Fail-safe: any error falls back to the real connect,
// so the worst case is "EQ does nothing" and audio always plays.
const HOQ_EQ_FREQS = [70, 180, 450, 1100, 2800, 7000];
function hoqEnsureEqChain(ac) {
  if (ac.__hoqEqIn) return ac.__hoqEqIn;
  const rc = AudioNode.prototype.__hoqRealConnect;   // the un-patched connect
  const bands = HOQ_EQ_FREQS.map((f, i) => {
    const b = ac.createBiquadFilter();
    b.type = i === 0 ? 'lowshelf' : (i === HOQ_EQ_FREQS.length - 1 ? 'highshelf' : 'peaking');
    b.frequency.value = f; b.Q.value = 0.9; b.gain.value = 0;
    return b;
  });
  for (let i = 0; i < bands.length - 1; i++) rc.call(bands[i], bands[i + 1]);
  let tail = ac.destination;
  try { tail = hoqBuildFx(ac, rc); } catch (e) { tail = ac.destination; }
  rc.call(bands[bands.length - 1], tail);   // real connect, or we'd recurse
  ac.__hoqEqBands = bands;
  ac.__hoqEqIn = bands[0];
  (window.__hoqFxCtxs = window.__hoqFxCtxs || []).push(ac);
  try { hoqApplyEqGains(ac); } catch (e) {}
  try { hoqApplyFx(ac); } catch (e) {}
  return ac.__hoqEqIn;
}

// --- Volume boost + leveler + space effects (after the EQ bands) -------------
// bands -> pre -+-> dry ---------------------+
//               +-> convolver (reverb) -> wet +-> sum -> HP -> LP -> pan -> boost -> limiter -> out
//               +-> delay <-> feedback (echo) +
// Reverbs are synthesized impulse responses (no downloaded files). Everything is
// transparent at rest: no reverb buffer, filters wide open, boost 0 dB, limiter
// at ratio 1. The limiter only engages when boosting/levelling so a +12 dB boost
// squashes instead of clipping.
const HOQ_SPACES = {
  bathroom:   { label: 'Bathroom',    tip: 'The song through the door at a party', rt: .8, pre: 2, d0: 6000, d1: 2500, wet: .45, dry: .85, lp: 650, lpQ: .8, er: [[5, .5], [9, .4], [14, .3]] },
  shower:     { label: 'Shower',      tip: 'Bright tiled echo', rt: 1.3, pre: 1, d0: 11000, d1: 6000, wet: .55, dry: .8, er: [[3, .7], [6, .6], [9, .5], [13, .4], [17, .35], [22, .3]] },
  room:       { label: 'Room',        tip: 'A small live room', rt: .55, pre: 4, d0: 8000, d1: 3000, wet: .3, dry: 1 },
  hall:       { label: 'Concert hall', tip: 'Big, smooth hall', rt: 2.4, pre: 22, d0: 7000, d1: 2000, wet: .38, dry: .9 },
  church:     { label: 'Church',      tip: 'Long stone tail', rt: 5, pre: 38, d0: 6000, d1: 1200, wet: .5, dry: .75 },
  stadium:    { label: 'Stadium',     tip: 'Huge, with a bounce back', rt: 3.2, pre: 70, d0: 5000, d1: 1500, wet: .42, dry: .8, hp: 110, echo: .42, fb: .28, echoMix: .3 },
  cave:       { label: 'Cave',        tip: 'Dark and echoey', rt: 3.8, pre: 30, d0: 3500, d1: 700, wet: .5, dry: .75, echo: .29, fb: .38, echoMix: .3 },
  nextdoor:   { label: 'Next room',   tip: 'Through the wall', rt: .6, pre: 6, d0: 3000, d1: 900, wet: .35, dry: .8, lp: 320, lpQ: .7 },
  car:        { label: 'Car outside', tip: 'Someone bumping it in the parking lot', rt: 1.8, pre: 15, d0: 4000, d1: 1200, wet: .3, dry: .9, lp: 420, lpQ: 1.6, echo: .12, fb: .1, echoMix: .18 },
  underwater: { label: 'Underwater',  tip: 'Muffled and floaty', rt: 1.6, pre: 10, d0: 1500, d1: 400, wet: .55, dry: .7, lp: 420, lpQ: 4 },
  radio:      { label: 'Old radio',   tip: 'Thin AM-radio tone', rt: .25, pre: 2, d0: 4000, d1: 2000, wet: .12, dry: 1, hp: 450, lp: 3200, lpQ: 1.2 },
  phone:      { label: 'Phone speaker', tip: 'Played off a phone on the table', rt: .15, pre: 1, d0: 6000, d1: 3000, wet: .08, dry: 1, hp: 750, lp: 7000, lpQ: 1.8 },
  tunnel:     { label: 'Tunnel',      tip: 'Metallic flutter echo', rt: 2.2, pre: 8, d0: 5000, d1: 1800, wet: .35, dry: .85, echo: .055, fb: .5, echoMix: .25 },
  eightd:     { label: '8D',          tip: 'Circles around your head (headphones)', rt: 1.4, pre: 12, d0: 7000, d1: 2500, wet: .28, dry: .95, pan: .9 },
};
function hoqFxState() {
  const g = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
  const boost = Math.max(0, Math.min(12, +g('hoqBoost', '0') || 0));
  const space = HOQ_SPACES[g('hoqSpace', '')] ? g('hoqSpace', '') : '';
  let amount = +g('hoqSpaceAmt', '100'); if (!(amount >= 0 && amount <= 100)) amount = 100;
  let speed = +g('hoqSpeed', '1'); if (!(speed >= 0.5 && speed <= 1.5)) speed = 1;
  let xfade = +g('hoqXfade', '0'); if (!(xfade >= 0 && xfade <= 8)) xfade = 0;
  return { boost, level: g('hoqLevel', '0') === '1', space, amount, speed, xfade };
}
function hoqMakeIR(ac, s) {
  const sr = ac.sampleRate, pre = Math.floor(sr * s.pre / 1000);
  const len = pre + Math.floor(sr * s.rt * 1.15) + 1;
  const buf = ac.createBuffer(2, len, sr);
  let seed = 0x2545f491;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) / 4294967296) * 2 - 1; };
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch); let lp = 0, a = 0;
    for (let i = pre; i < len; i++) {
      const t = (i - pre) / sr;
      if (((i - pre) & 63) === 0) { const fc = s.d0 * Math.pow(s.d1 / s.d0, Math.min(1, t / s.rt)); a = 1 - Math.exp(-2 * Math.PI * fc / sr); }
      lp += a * (rnd() - lp);
      const fadeIn = Math.min(1, t / 0.004);   // no click at the reverb onset
      d[i] = lp * Math.exp(-6.9 * t / s.rt) * fadeIn;
    }
    (s.er || []).forEach(([ms, gn], k) => {   // discrete early reflections (tiles/walls)
      const idx = Math.floor(sr * (ms + (ch ? 0.7 * (k + 1) : 0)) / 1000);
      if (idx < len) d[idx] += gn * (k % 2 ? -1 : 1) * 0.6;
    });
  }
  // Normalise energy so wet ~ the dry level regardless of length: sum(h^2) = 1.
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch); let e = 0;
    for (let i = 0; i < len; i++) e += d[i] * d[i];
    const k = e > 0 ? 1 / Math.sqrt(e) : 0;
    for (let i = 0; i < len; i++) d[i] *= k;
  }
  return buf;
}
function hoqBuildFx(ac, rc) {
  const n = {};
  n.pre = ac.createGain();
  n.dry = ac.createGain();
  n.conv = ac.createConvolver(); n.conv.normalize = false;
  n.wet = ac.createGain(); n.wet.gain.value = 0;
  n.delay = ac.createDelay(1.5); n.delay.delayTime.value = 0.3;
  n.fb = ac.createGain(); n.fb.gain.value = 0;
  n.echoLp = ac.createBiquadFilter(); n.echoLp.type = 'lowpass'; n.echoLp.frequency.value = 3000;
  n.echoOut = ac.createGain(); n.echoOut.gain.value = 0;
  n.sum = ac.createGain();
  n.hp = ac.createBiquadFilter(); n.hp.type = 'highpass'; n.hp.frequency.value = 10; n.hp.Q.value = 0.7;
  n.lp = ac.createBiquadFilter(); n.lp.type = 'lowpass'; n.lp.frequency.value = Math.min(20000, ac.sampleRate / 2 - 100); n.lp.Q.value = 0.7;
  n.panTrim = ac.createGain();   // panning stereo folds L+R onto one side (+6 dB); trim for 8D
  n.pan = ac.createStereoPanner();
  n.clip = ac.createWaveShaper(); n.clip.oversample = 'none';   // curve only while boosting/effects
  n.osc = ac.createOscillator(); n.osc.frequency.value = 0.11;
  n.oscAmt = ac.createGain(); n.oscAmt.gain.value = 0;
  n.agc = ac.createGain();       // "even out volume": slow auto-gain toward one loudness
  n.xf = ac.createGain();        // crossfade: song fades out into the next (driven by hoqPlaybackTick)
  n.meter = ac.createAnalyser(); n.meter.fftSize = 2048;
  n.boost = ac.createGain();
  n.lim = ac.createDynamicsCompressor();
  n.lim.threshold.value = 0; n.lim.knee.value = 0; n.lim.ratio.value = 1; n.lim.attack.value = 0.003; n.lim.release.value = 0.25;
  rc.call(n.pre, n.dry); rc.call(n.dry, n.sum);
  rc.call(n.pre, n.conv); rc.call(n.conv, n.wet); rc.call(n.wet, n.sum);
  rc.call(n.pre, n.delay); rc.call(n.delay, n.echoLp); rc.call(n.echoLp, n.fb); rc.call(n.fb, n.delay);
  rc.call(n.echoLp, n.echoOut); rc.call(n.echoOut, n.sum);
  rc.call(n.sum, n.hp); rc.call(n.hp, n.lp); rc.call(n.lp, n.panTrim); rc.call(n.panTrim, n.pan); rc.call(n.pan, n.agc); rc.call(n.agc, n.xf); rc.call(n.xf, n.boost); rc.call(n.pan, n.meter);
  rc.call(n.boost, n.lim); rc.call(n.lim, n.clip); rc.call(n.clip, ac.destination);
  rc.call(n.osc, n.oscAmt); rc.call(n.oscAmt, n.pan.pan);
  try { n.osc.start(); } catch (e) {}
  n.irs = {};
  ac.__hoqFx = n;
  return n.pre;
}
function hoqApplyFx(ac) {
  const n = ac && ac.__hoqFx; if (!n) return;
  const st = hoqFxState(), t = ac.currentTime, nyq = Math.min(20000, ac.sampleRate / 2 - 100);
  const set = (p, v, tc) => { try { p.setTargetAtTime(v, t, tc || 0.04); } catch (e) { p.value = v; } };
  const s = st.space ? HOQ_SPACES[st.space] : null, a = s ? st.amount / 100 : 0;
  // reverb buffer: swap while the wet path is faded out so it never clicks
  if (n.curSpace !== st.space) {
    n.curSpace = st.space;
    try { n.wet.gain.cancelScheduledValues(t); n.wet.gain.setValueAtTime(0, t); } catch (e) { n.wet.gain.value = 0; }
    try {
      if (s) { if (!n.irs[st.space]) n.irs[st.space] = hoqMakeIR(ac, s); n.conv.buffer = n.irs[st.space]; }
      else n.conv.buffer = null;
    } catch (e) {}
  }
  set(n.wet.gain, s ? s.wet * a : 0, 0.08);
  set(n.dry.gain, s ? 1 - (1 - s.dry) * a : 1);
  const echoOn = s && s.echo;
  if (echoOn) set(n.delay.delayTime, s.echo, 0.01);
  set(n.fb.gain, echoOn ? s.fb * a : 0);
  set(n.echoOut.gain, echoOn ? s.echoMix * a : 0);
  set(n.hp.frequency, s && s.hp ? 10 * Math.pow(s.hp / 10, a) : 10, 0.06);
  set(n.lp.frequency, s && s.lp ? nyq * Math.pow(s.lp / nyq, a) : nyq, 0.06);
  set(n.lp.Q, s && s.lp ? 0.7 + ((s.lpQ || 0.7) - 0.7) * a : 0.7);
  set(n.oscAmt.gain, s && s.pan ? s.pan * a : 0, 0.2);
  set(n.panTrim.gain, s && s.pan ? 1 - 0.3 * a : 1, 0.2);
  if (!(s && s.pan)) set(n.pan.pan, 0, 0.2);
  // Soft clipper catches the few peaks the compressor's attack lets through.
  // Identity below 0.8, smooth knee to 1.0 above. No curve at rest = bit-exact pass.
  const needClip = st.boost > 0 || st.level || !!s;
  if (needClip && !n.clipCurve) {
    const N = 4097, c = new Float32Array(N);
    for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * 4 - 2, ax = Math.abs(x); c[i] = ax <= 0.8 ? x : Math.sign(x) * (0.8 + 0.2 * Math.tanh((ax - 0.8) / 0.2)); }
    n.clipCurve = c;
  }
  try { n.clip.curve = needClip ? n.clipCurve : null; } catch (e) {}
  set(n.boost.gain, Math.pow(10, st.boost / 20));
  hoqAgc(ac, st.level);
  // limiter: off (ratio 1) at rest; brickwall-ish when boosting / levelling / heavy reverb
  if (st.boost > 0 || st.level || (s && s.wet * a > 0.3)) {
    set(n.lim.threshold, -1.5, 0.1); set(n.lim.knee, 0, 0.1); set(n.lim.ratio, 20, 0.1);
    n.lim.attack.value = 0.002; n.lim.release.value = 0.2;
  } else {
    set(n.lim.threshold, 0, 0.1); set(n.lim.knee, 0, 0.1); set(n.lim.ratio, 1, 0.1);
  }
}
// Auto-volume: measures loudness (pre-boost) a few times a second, keeps a ~3 s
// running average, and glides a gain toward a -16 dB RMS target (max +12/-9 dB).
// Silence/gaps between songs are ignored so it doesn't pump up the noise floor.
const HOQ_AGC_TARGET = -16;
function hoqAgc(ac, on) {
  const n = ac.__hoqFx; if (!n) return;
  if (!on) {
    if (n.agcTimer) { clearInterval(n.agcTimer); n.agcTimer = 0; }
    try { n.agc.gain.setTargetAtTime(1, ac.currentTime, 0.3); } catch (e) { n.agc.gain.value = 1; }
    n.agcPow = 0; return;
  }
  if (n.agcTimer) return;
  const buf = new Float32Array(n.meter.fftSize);
  n.agcPow = 0;
  n.agcTimer = setInterval(() => {
    try {
      if (ac.state !== 'running') return;
      n.meter.getFloatTimeDomainData(buf);
      let e = 0; for (let i = 0; i < buf.length; i++) e += buf[i] * buf[i];
      const p = e / buf.length;
      if (p < 1e-5) return;                                // below -50 dB: silence, hold
      n.agcPow = n.agcPow ? n.agcPow * 0.92 + p * 0.08 : p;   // ~3 s average at 4 Hz
      const db = 10 * Math.log10(n.agcPow);
      const want = Math.max(-9, Math.min(12, HOQ_AGC_TARGET - db));
      n.agc.gain.setTargetAtTime(Math.pow(10, want / 20), ac.currentTime, 1.2);
      n.agcDb = want;
    } catch (e) {}
  }, 250);
}
window.__hoqFX = {
  spaces: HOQ_SPACES,
  get: hoqFxState,
  set(patch) {
    const map = { boost: 'hoqBoost', space: 'hoqSpace', amount: 'hoqSpaceAmt', level: 'hoqLevel', speed: 'hoqSpeed', xfade: 'hoqXfade' };
    Object.keys(patch || {}).forEach((k) => {
      if (!map[k]) return;
      let v = patch[k]; if (k === 'level') v = v ? '1' : '0';
      try { localStorage.setItem(map[k], String(v)); } catch (e) {}
    });
    (window.__hoqFxCtxs || []).forEach((ac) => { try { hoqApplyFx(ac); } catch (e) {} });
  },
  active() { const s = hoqFxState(); return s.boost > 0 || s.level || !!s.space || s.speed !== 1 || s.xfade > 0; },
};
// Seek the way a person does: press on SoundCloud's own progress bar at the spot.
// Setting the audio element's currentTime directly bypasses SoundCloud's HLS
// loader (it fetches the chunks itself), so playback sat 'buffering' forever.
function hoqSeek(sec) {
  if (hoqYtSeek(sec)) return true;   // a Go+ song playing from YouTube: its player seeks
  try {
    const w = document.querySelector('.playControls .playbackTimeline__progressWrapper');
    if (!w) return false;
    const dur = +w.getAttribute('aria-valuemax') || ((window.__hoqMediaEl || {}).duration);
    if (!(dur > 0) || !(sec >= 0)) return false;
    const r = w.getBoundingClientRect();
    if (!r.width) return false;
    const x = r.left + r.width * Math.min(0.995, sec / dur), y = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, buttons: 1 };
    w.dispatchEvent(new MouseEvent('mousedown', o));
    w.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, o, { buttons: 0 })));
    document.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, o, { buttons: 0 })));
    w.dispatchEvent(new MouseEvent('click', Object.assign({}, o, { buttons: 0 })));
    return true;
  } catch (e) { return false; }
}

window.__hoqSeek = hoqSeek;

// --- Playback ticker: speed/pitch, crossfade, resume --------------------------
// Speed: playbackRate with preservesPitch OFF, so speed and pitch move together
// like a record (slowed / nightcore) — a straight resample, no time-stretch warble.
// Crossfade: SoundCloud only ever plays one track at a time, so two songs can't
// overlap; instead the last N seconds fade out and the next song fades in over
// N/2 (a gain stage after the leveller). Resume: the last track + position are
// saved every few seconds; SoundCloud restores the track itself on launch (at
// 0:00), so the first time it plays this session we jump back to where you were.
(() => {
  let xfOut = false, fadeIn = false, lastTitle = '', lastPos = 0, resumeDone = false, saveAt = 0;
  const curTitle = () => { const a = document.querySelector('.playbackSoundBadge__titleLink'); return a ? (a.getAttribute('title') || a.textContent || '').trim() : ''; };
  const resumeSaved = () => { try { return JSON.parse(localStorage.getItem('hoqResume')) || null; } catch (e) { return null; } };
  setInterval(() => {
    const el = window.__hoqMediaEl;
    if (!el) return;
    if (!el.paused) window.__hoqEverPlayed = true;   // hoqWhenIdle: from now on, wait for a pause
    const st = hoqFxState();
    // ads are muted / fast-forwarded by the ad skipper: leave their rate alone
    if (!el.muted) {
      if (el.preservesPitch !== (st.speed === 1)) { try { el.preservesPitch = st.speed === 1; } catch (e) {} }
      if (Math.abs(el.playbackRate - st.speed) > 0.001) { try { el.playbackRate = st.speed; } catch (e) {} }
    }
    const title = curTitle(), pos = el.currentTime || 0, dur = el.duration;
    const rate = el.playbackRate || 1;

    // resume: once per session, on the first real playback of the restored track
    // Auto-resume is OFF: seeking the moment a song starts stalled SoundCloud's
    // stream loader on signed-in accounts (stuck buffering). Position is still
    // saved; the jump back stays disabled until it can be done safely.
    if (false && !resumeDone && !el.paused && title) {
      resumeDone = true;
      const r = resumeSaved();
      const fresh = r && r.pos > 10 && Date.now() - (r.at || 0) < 30 * 86400000;
      if (fresh && r.title === title && pos < 3 && isFinite(dur) && r.pos < dur - 15) {
        hoqSeek(r.pos);
      } else if (fresh && r.title !== title && r.path && pos < 3 && performance.now() < 15 * 60000) {
        // SoundCloud restored the last track you PICKED, not the one autoplay had
        // moved on to: switch to where you actually were
        try { el.pause(); } catch (e) {}
        hoqPfOpenAndPlay(r.path, r.pos);
      }
    }
    if (title && !el.paused && pos > 5 && Date.now() - saveAt > 4000) {
      saveAt = Date.now();
      let path = ''; try { const h = npPublicUrl('.playbackSoundBadge__titleLink'); path = h ? new URL(h).pathname : ''; } catch (e) {}
      try { localStorage.setItem('hoqResume', JSON.stringify({ title, path, pos: Math.floor(pos), at: saveAt })); } catch (e) {}
    }

    // crossfade envelope
    const n = window.__hoqSCAC && window.__hoqSCAC.__hoqFx;
    if (!n) return;
    const X = st.xfade;
    if (title !== lastTitle) { if (xfOut && X) fadeIn = true; xfOut = false; lastTitle = title; }
    else if (xfOut && pos < lastPos - 5) { fadeIn = !!X; xfOut = false; }   // repeat-one looped back
    lastPos = pos;
    let g = 1;
    if (X > 0 && isFinite(dur) && dur > X * 2 + 10) {
      const remain = (dur - pos) / rate;
      if (remain < X) { xfOut = true; g = Math.max(0, remain / X); }
      if (fadeIn) {
        const inT = (X / 2), played = pos / rate;
        if (played < inT) g = Math.min(g, Math.max(0.02, played / inT)); else fadeIn = false;
      }
    } else fadeIn = false;
    if (el.paused) return;
    try { n.xf.gain.setTargetAtTime(g, window.__hoqSCAC.currentTime, 0.06); } catch (e) { n.xf.gain.value = g; }
  }, 100);
})();

function hoqApplyEqGains(ac) {
  const bands = ac && ac.__hoqEqBands; if (!bands) return;
  let on = false, gains = [0, 0, 0, 0, 0, 0];
  try { on = localStorage.getItem('hoqEQOn') === '1'; } catch (e) {}
  try { const g = JSON.parse(localStorage.getItem('hoqEQ') || 'null'); if (Array.isArray(g)) gains = g; } catch (e) {}
  const t = ac.currentTime;
  bands.forEach((b, i) => { try { b.gain.setTargetAtTime(on ? (+gains[i] || 0) : 0, t, 0.03); } catch (e) { b.gain.value = on ? (+gains[i] || 0) : 0; } });
}
(() => {
  try {
    const P = window.AudioNode && AudioNode.prototype;
    const Dest = window.AudioDestinationNode;
    if (!P || !Dest || P.__hoqConnPatched) return;
    P.__hoqConnPatched = true;
    const realConnect = P.connect;
    P.__hoqRealConnect = realConnect;
    P.connect = function (dest) {
      try {
        if (dest instanceof Dest) {
          const eqIn = hoqEnsureEqChain(dest.context);
          if (eqIn && eqIn !== this) return realConnect.call(this, eqIn);
        }
      } catch (e) {}
      return realConnect.apply(this, arguments);
    };
    // ...and out again the same way. SoundCloud unplugs a finished song from the destination;
    // it was never plugged in there, so that threw, and SoundCloud took it for a broken player:
    // an error report for every song, with up to 5 MB of its log in it, kept in memory.
    const realDisconnect = P.disconnect;
    P.disconnect = function (dest) {
      if (dest instanceof Dest) {
        const eqIn = dest.context.__hoqEqIn;
        if (eqIn && eqIn !== this) { try { return realDisconnect.call(this, eqIn); } catch (e) {} }
      }
      return realDisconnect.apply(this, arguments);
    };
  } catch (e) {}
})();
// Read/write access for the EQ UI. Persisted, and re-applied whenever the context
// exists (the chain is built lazily on first play via the connect patch above).
window.__hoqEQ = {
  freqs: HOQ_EQ_FREQS,
  labels: ['70', '180', '450', '1.1k', '2.8k', '7k'],
  get() { try { const g = JSON.parse(localStorage.getItem('hoqEQ') || 'null'); if (Array.isArray(g)) return g; } catch (e) {} return [0, 0, 0, 0, 0, 0]; },
  isOn() { try { return localStorage.getItem('hoqEQOn') === '1'; } catch (e) { return false; } },
  set(gains, on) {
    try { localStorage.setItem('hoqEQ', JSON.stringify(gains)); } catch (e) {}
    try { localStorage.setItem('hoqEQOn', on ? '1' : '0'); } catch (e) {}
    (window.__hoqFxCtxs || []).forEach((ac) => { try { hoqApplyEqGains(ac); } catch (e) {} });
  },
};

// --- Global media keys --------------------------------------------------------
// The C# host registers the hardware media keys system-wide (so they work while a
// game is focused) and calls this to drive SoundCloud's transport.
window.__hoqMedia = function (action) {
  try {
    if (hoqYtMedia(action)) return;   // a Go+ song playing from YouTube: play/pause/stop go to its player
    const q = (s) => document.querySelector(s);
    if (action === 'next') { const b = q('.playControls__next') || q('.skipControl__next'); if (b) b.click(); }
    else if (action === 'prev') { const b = q('.playControls__prev') || q('.skipControl__previous'); if (b) b.click(); }
    // Stop only ever pauses: as a toggle, pressing it while paused started the music.
    else if (action === 'stop' || action === 'pause') { const b = q('.playControls__play'); if (b && b.classList.contains('playing')) b.click(); }
    else if (action === 'play') { const b = q('.playControls__play'); if (b && !b.classList.contains('playing')) b.click(); }
    else { const b = q('.playControls__play'); if (b) b.click(); } // playpause
  } catch (e) {}
};

// --- Anti-bot-detection (does NOT clobber chrome.webview) ---
(() => {
  try { Object.defineProperty(navigator, 'webdriver', { get: () => false }); } catch (e) {}
  try { if (window.chrome && !window.chrome.runtime) window.chrome.runtime = {}; } catch (e) {}
  try {
    const orig = navigator.permissions && navigator.permissions.query;
    if (orig) navigator.permissions.query = (p) =>
      p && p.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : orig(p);
  } catch (e) {}
})();

// --- Audio-ad killer: hooks the media engine (SoundCloud uses detached media
// objects, not <audio> in the DOM), detects adswizz ads, mutes + fast-forwards. ---
(() => {
  if (window.__scAdKiller) return; window.__scAdKiller = true;
  var media = new Set();
  function watch(el){ if (el.__scWatched) return; el.__scWatched = true; }
  // --- Custom volume: our own 0..1 level applied to every media element ---
  // Guarded: on a sandboxed page (a bot check can be served that way) touching
  // localStorage throws, and a throw here stopped the whole file, titlebar and
  // Fix blocked included, leaving a frameless window that couldn't be moved or closed.
  var vol = NaN;
  try { vol = parseFloat(localStorage.getItem('scVol')); } catch (e) {}
  if (isNaN(vol)) vol = 1;
  window.__scGetVolume = function(){ return vol; };
  window.__scSetVolume = function(v){
    v = Math.max(0, Math.min(1, v)); vol = v;
    try { localStorage.setItem('scVol', String(v)); } catch(e){}
    media.forEach(function(el){ try { el.volume = v; el.muted = v <= 0; } catch(e){} });
  };
  try {
    var P = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function(){ media.add(this); watch(this); try { this.volume = vol; } catch(e){} return P.apply(this, arguments); };
  } catch(e){}
  try {
    var A = window.Audio;
    if (A) { window.Audio = function(){ var el = new A(arguments[0]); media.add(el); return el; }; window.Audio.prototype = A.prototype; }
  } catch(e){}
  function badge(on){ var b = document.getElementById('sc-ad-badge'); if (b) b.style.display = on ? 'block' : 'none'; }
  function apply(mute, rate){ media.forEach(function(el){ try { el.muted = mute; el.playbackRate = rate; } catch(e){} }); }
  var AD_SRC = /adswizz|doubleclick\.net|googlesyndication/i;
  function isAd(){
    try {
      var hit = false;
      media.forEach(function(el){ if (!el.paused && AD_SRC.test(el.currentSrc || '')) hit = true; });
      if (hit) return true;
      var pc = document.querySelector('.playControls');
      if (/\bm-ad\b|advertisement/i.test((pc && pc.className) || '')) return true;
    } catch(e){}
    return false;
  }
  var active = false, force = 0;
  setInterval(function(){
    var ad = isAd();
    if (ad || force > 0){
      apply(true, 16);
      if (!active && ad){ active = true; badge(true); }
    } else if (active){ active = false; apply(false, 1); badge(false); }
    if (force > 0){ force--; if (force === 0 && !ad){ apply(false, 1); badge(false); } }
  }, 350);
  document.addEventListener('sc-kill-ad', function(){ force = 16; badge(true); });
})();

const TITLEBAR_H = 34; // px

window.scDesktop = {
  minimize: () => scPost('win:minimize'),
  maximize: () => scPost('win:maximize'),
  close: () => scPost('win:close'),
  reset: () => scPost('app:reset'),
};

// Resize the frameless window by dragging near its edges (WebView2 covers the
// window edges, so WPF can't resize — we detect edges and trigger native resize).
function setupResize() {
  if (window.top !== window) return;
  const EDGE = 6;
  const curFor = {
    top: 'ns-resize', bottom: 'ns-resize', left: 'ew-resize', right: 'ew-resize',
    topleft: 'nwse-resize', bottomright: 'nwse-resize', topright: 'nesw-resize', bottomleft: 'nesw-resize',
  };
  const dirAt = (x, y) => {
    let d = '';
    if (y <= EDGE) d += 'top'; else if (y >= innerHeight - EDGE) d += 'bottom';
    if (x <= EDGE) d += 'left'; else if (x >= innerWidth - EDGE) d += 'right';
    return d;
  };
  let edged = null;
  window.addEventListener('mousemove', (e) => {
    const d = dirAt(e.clientX, e.clientY);
    if (d && d !== edged) {
      document.documentElement.style.setProperty('cursor', curFor[d], 'important');
      edged = d;
    } else if (!d && edged) {
      document.documentElement.style.removeProperty('cursor');
      edged = null;
    }
  }, true);
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest && e.target.closest('.sc-tb-btn, .sc-light')) return; // let window buttons work
    const d = dirAt(e.clientX, e.clientY);
    if (d) { e.preventDefault(); e.stopPropagation(); scPost('win:resize:' + d); }
  }, true);
}

// ---------------------------------------------------------------------------
// Base stylesheet (clutter removal + scrollbar + accent hooks + titlebar offset)
// ---------------------------------------------------------------------------
// The app logo, inlined. It used to load from the holdonquietly.app virtual
// host, but soundcloud.com's CSP blocks that origin outright, so every place
// the logo appeared (tab header, Discord embed, friends fallback cover, the
// injected CSS mark) rendered as a broken image. data: URIs are permitted.
const HOQ_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAC1WSURBVHhe7bwHWBTn+v6/KSYaYzya2DUqggWxARZARQURBUEE7Eqx94YFG/Yu0kQFKaKoYMGKvSuK1AWW3pGOwO7szGyZ2ft3vUP8noRzchI95fr/z+FzXRNhs7sz+7zvPOV+nkUkaqKJJppoookmmmiiiSaaaKKJJppoookmROPt5rSfPXvlD40fb+Lfzxd6Q0cb2cxcOGP+6q1jVq70+GHu5v0/Onp4fNP4iU386/lSJBK11h1i5LJqj9fIxXt9hlnPXPSTy6Y9IwF81fjJTfzr+ZosQF+D4ePH2s7aNX21Rw+RSNTMat6KYfoWs2b1MrJerj/OYYHLSvd2jV/YxL+Ijt20DA1Gjt84auLsBWZWs9yHDOnTuV1fk5M99MeHdx9oMrXbwNGTjcc7eE13XtqNPN8j5GlzAF98fH18fHwz7+job3/zpk38YzyAL508PJoPH2tlMGS4qcuMxWsXuh/2MTEcaTmj+4CRN3saTvAB8KXDgjUr7efN69+l95CBYybNmk9e6ygS/dU1de/efPfJS4OOhN1v+ev3b+If89XAgQNbmkx0mGXrsmq92WS7ldOcF012cFpk2W/IyK26o+3iDMynjLSbs2iTh6e/VgctrfYikegvRmZ2e0uBvg/y2QlP8mnbfLlmkIGBqFnjN/+fxsPDgwTV3wDg6x/7GLeycJhvSXY18fEikaid4ejRQ63mrVihO84xsrex7dX2/UY96TLYLH/g+JlFZjYzXA3N7WO2HfAeIhKJWpjaTN8we9MR1YyNx7mJi3dh8op9mOfupQm6E3tfo9H0b3zO/1W+IL7ZL/Jpx4+/k/8s2XZ0SNdeutrGExwW7N17rAt5bERXUYvW3QetadNvTEGrXsPDm7fvtf7b1u0Xfdnix6UtO/fb38twfLLFtMXeY63sBo2fOves0w4/9LV0Rl/zOehv6QJdC2f0n+AM/SnLsC/ourReoxn28SIi09K++XWM+F+C+OYvl3p4DVzucajzL4994TB/mbaxlYNNq+4DRljOWLq78qnf9617DN7bbsC4stY/D9AnT/Lw8Ph+gq0TyYBaa2t3H6I7zNSx93DL8AGGozZMnO9e32fiQvQZ74SOJjMh0honHD8MtkF/S2f0tnCGd8SjnKL6+jZbfSJ6nox41EUk+t9cAPKhfxgwYGSbCQ6uNuSBVq1a/di59zCPXobjbzX/sad312HWGDNrtVhrhE3Gqn2BHU6FXutl4TC/7bKd3nPtnNfoG09w6OMwf+2Oxes3jfnmm+8m6YyYJNexcOFaDbCE/eaT6DjWGaKuIyHqOgptjGdizJID0BrliFnu3nieVrL52LGIFo0v6n+NViKR6Btjsym2xuYTDTv10FtlbG53euq0OR4D+/eb/nX7PqmtDOxhM39jTHsdw0X9xs9l1207uGuS/YyZJibDBukaWRyevmhdaMuWzfrrmVhe1zaxqW5taIee412x51oSWg11RB+rJdC1XoLxa31w4kUprJbtg9FMN9xNLnEH4put3HrQ2MbFzS7o6uNBjS/uv5Zf+VwSZDt16N6nx+Ch4w7/RXtodEej6UqbhZur7Oxs3b7t2De59WBrbpzjwtyuA0Zli7qNxNDJ82UT7J2PftFRz6vHcOtye+c1ewePsYnqOGBsZa9RDjVdRs/E4OluOJcsw96r7+C63Qe2i7fhVb4U994DCw6eh/7UFTh/942v1iBj57aDrcp6W6+Aq9tej0aX+V/LlyQPX+lxRPeX3/9CMvQ2HX72aqEzCiKt8eg8Zh5cV26Obttz4DNRt1Fo1scCWuPmcQbT3TRW67zgevACZuwMxdSNPhi7cDcG2S7l+oy0zWndZ1TV8DnuMHBcjch0BfIVQFZ+CTJzCkEo5QCHjd4wcFgDUyd31Zd9LCDqMwmtBloVjrZ1HtXoOv97CHma9JdDFx58DLQkrfzW0sFF19x6pil5oJVIpNO6Vcs1X3cfphb1s4Ko9wT8PHoWWvQ2re03cQmWel7B/shX2Bf+GJv9IrH6UBDWHAqCm1c4PEKisev8I6z0jYKe7Sq01Z+MNv0tsPf8I8HovyYptxQDrRZizJL9EPWZiG90xtR1HmwWYGZlY/7bK/7vormBtfV3G4+f7eeyfv9wD49Iolp+RxZBT3+UlbnVjIUdBpoFtBpgWf1ln/GaL/pNhKjHGHytYw7XQ5fgdSseqw4GYMz05eg+Ygq+62sGkdZoiHqOxjc649B56GSY2C/G0t1+OBL5FAsOhaP1QGu00BqFgIs3kZmdh7yCYty6/wzTV+6C8+5gaJs71fzU1+iK/byFE1e5ewwcbz9neOOL/m+CpJsk2Da3mbvI0GrGArvxDnN6kkX4XiTq+33PYdlf9p8Mke5kfDT+D4NssP3cM+w5exumjgvRkhi9/TA06z8J2pOWYNiszRgxdyv07FajtcFUiDoMx5c9TWFo7YRNXsHYfyUGHUfOERbH7/wNeJ+NwsbjYXA7FgpzxwX3u/TQXg0P0ZcW01zmTZ6zZCnRhkhcct2wodWGQ2fItf7XQYJuG+Lv+/Yd+qPJeBu7voNN5rXUNor7S2+T0u96GMpFOuYQaY/Hd7oTsT38BbaeuID+ZtMg6jQCbQynwn6DN+bvDcHU9Z4YO38nTF12YPLqw3DZFQCXXUHoPWEBRD8NQ3t9KyzYcgCHrr2BlpkTJs7fjAXuh5XOK90ju/XQtiAXYz5u3Oq17rtMx9nOnKw3YozpxKkzVy9etU3HYf5abQ+/yI+F4X8lJOv5nmQ+7XoNeqhtZENb283wbd+m9cKvOvTNFHU3xcKjl7EzKAoGlrMh6mwEQ8f1cN0bikG2K/GlthlEXUxAArNwkJ+7m0JrnBPm7QjA5FWHIepkjNZ6E7B8txd2nHuMrsaO0B5iOoec3MjIqH0b3XF7Ohs7lExd5pHitHT9fLvZszsNHWW+RFfXlFzX/zcgegyAZp/a5PjldR9f+xudZ+VK729d3I/oGo230mvdpd8uHWObEtuZC/brjbD0MzQet+PLNt1f6M/YAI+wx7CcswJfaY/BANsVmLjyIETdR0LUbTREfS3xRePjF7cl+lEfo5y2wm7dUYg6GqHTMFtsPRmBtX5RsJ63JrKD4WTPb/paKL/qb42vtEYyPYdb5ds7LV9uOHLcHBPzSVN/fa3/cXZfkegsu1W/YslN6elFtxTPlt7jYpbe52M23acf7HhEnfCLqV/xMrfeQKPR/F/lWBof/9322+XDl0fTa5bcrPNZcoO6s+w+93r5Xe71sgca8tq77g+pk0deyDaFPEyzPHBgt8FSMx2tTp26LGrRZYCk/1hH+Zz5K5e2E4k6tullmN5cd4Jm6iY/zFh/GF1HTMGPw+ygN2Ulvu1vCZuN/ug2fj5Evcz+ZgFEOuPRcsgUGMzZiu90LTB2/g4YzXUX4oLZ7FU4fDUGfa2XoUV/S7TuZ5rZXkf/UJsfWs7orzfospHRSBfjsRYrV3t4kFT4P8vaEV1buF4scHa6Qb1ccotSbHsNHE0E/JOBYAlwNhM4lwkESQDfeODAC1bq/YqK3hJdPnnmxQ/HXW/Ruavustj5FvBKBvzFQHAqcEYCBGc0vEegBDj6Dtj1SKbe9qC+aNuVjAsO89euGKin5/59J+35XQaYRnQfPPZFC+2R1e1GOGKo/UoMt1uClnqW6DxqBprrTcJq/ztYF/QYPxlNA4kTjRfgSx1zdBs3D5Pc/DB791m0HWIN69WH0Vx3InqaTse2wCi47j8H08lzz6Iy8nsnJyezNp21ZvQaNv5lV+NpEToTF5Ws2ul1LPo/2aSZ5/d65ryrtenrXwBH44EQsQZXJCo8KlAjLFWFqxksQlOVuJShQFCKCmdSeYSmNxjVOx6C0c+IgYtpPC6mqXEhjUNUFic8P0yiwL18FtfSacSVMHiRU4dHaRW4HF+BYw+Kse68mF929Kp45frN+2bOnr3s+w7dQ0la+aOhHXQnzof22FlooWcJ0c8jMdp1J84l1mGU6078xdAOX+tOFNyQqM/HYwK+GzQZerbLMGzOFiz0vokp6zyhY+6EvpOXo5nOWCzadQLbwp7CbOaqlO4mU73bDbcvaTHQGsQVfaNrieb9zBmTKQsO/UcU0RE/iNrOPR13bskj4GAsEJqowONCDk8LFIgrpfGiQIqoLBq3cygEprAITlXCM0GJo4kKnBar4J/M4Wy6BhfS1Dgn0eBMCoczYhV84tU4layCb5IS3olKBKeyOJVI4VxiJe6klCE6MQ+xKem48eglwiKuwWTqYhjaLYPTqh2Zg0dNuNms+1BpuxH2GGq/HF2MpkLU1wJf9BqLHedfwvthLka57oCWxXx83X+S4IZEP4+CqPtoiHqNQzPdCZiy6QTWBz/BsXtZOP2yGMOmrcEA26VCvTBtzW7sjXiBbmPm4dve4/Btz+GaNn1HK9v0HOzTqm1n57YtRF0b2+nfwsiBA3vPDslOXv8KOBlD4U4Oj7RqFSgVgwqpHBVyFnl1NF4Xy/H2PY1LEjkuZbA4lcTAK16JM2IOJ5PVOCXmEJKmxkkxj4AUDkEpHE6L1TiTqsaZFB6nkxt+90tUwTdZgfMSBqeTpLifK0N0ajnuPn+FVe4e0B1jj7lrdsN+8Ra01Dbm2w23xzCHFWg/fKpg2PbG03D65XvBqK5HIqFluRBf9bNA6yGTscb/FvZefosf9a1h7LITh++kw/95Mc68qcClNAZOe4LRZ4ILvuk3AaNnroJH2EPo26/iTcwnv9bp1cPNcviQgR/tAqR9s887SGji6zo6fmMxZ8Wgg6cjf/bwOE2KxX8No4cM6TcrOCvL/TUQ8o7C0yKAVpPinINGowbHq8GolZArFcj+wCLnA4OHuRRu5jAIl1A4Ec8iKFkFr0QVTiWrEZzGITCFFwwenMojLI3DhQwe4RIOZ1OUCHz3AYfvZmNvVBK2n3+BZT63sPr4BSzcdQpz1+yE7bzl6DhwLAZYzMGsVTvQRs8cHY2nwcx5M9oa2kHUcwwGOqxFWEItfJ8U4OCtNKzwj0Z/uzWwWX0IeQCCnufgez1L+N2X4F4xEJZYh4CYcoSLZdgTGQsdM2e0HWKFkY7LsDXkLgnoKv0x1vmWs5bu0zGbt017zPSL3UfPfKht4VLqsn5/gLe397c/tGvXS89kwrQtvuf0Nx083bqxHT+LbiJR5+knk1LdY4Cz72R4UwpooAH5L6/hwGl4cDwPhUoJRqlAQS2FwtoGd/QoT46IDCn8k1kEiVl4JTQsQEgaj1CJGpcyeURlc7iVo8aDAh4PCtW4lSnFbUkNriRX4VxsCQKe5mLfrTRsv/QWbqFPsMrnClbv9YXzmm1oqTUM3Ybb4gc9C3QaOQPT1uxHT9OZQn5vMGOjYNSgt5XCzg4XU7iVWQcDu6XQHjtbqIx/GGSNtDI5JPXAk2INLqbSggq6/0octM3m4ScDW1i6bsCGUzcxZu6G+l6DTS626TsSfY0sk1p0G1j1Te9x6DbUCg4L17tfeJXQ2cDA4F9j9F/RzM4j8vr6l0BInBxvywClSgmOU4FRqUApVaDVKlAMizpWhRpagYxqGtk1NB7n1gt3wZVMGXyTaASmqOCdoBZ2fGQmj1t5PJ4Xc4gr45BSxSG3jkN2nRp5MhXy61XIqVYhsUqJF8UKXJbQOB1Tib3Rudh84S32BV3FtsN+WLZ+M7SNrEFk5nbDHeCy3Rv6kxdA1NkYo5y24XySFMGxVTibUIeHRUABA7wQ52Dmsh1wXOCOZ/Hp4ABU0kB2HfCyDLiex2NL6FP0s3DGT/qT4bh6LxYeCsdIx5XVgw2Gze/Qtadrl+7asV21+tz6+ttvl3/1fTt7nf6Dj5lPmbtw5U7PlUdPh/RtbMTPxtRhxYqF0SqcfEPjZpYKtFKJWpqGTKFADc2imqJRxyhRJqVRLlehmGKRUSlHzgcazwtkeFhA416eHEHJcoSmyeEZp0BwmgpXc3g8LOKRXMUhv45HFcOjXkEODlIVD0qtQT3Lo7ReiYQSKW6KKxH4ohhHHhZh7/0CBNxPwsqDwXBctB6jbOai/0hrNO83Aa4e/rBZ6iEE2aF2yxDwslgw/vVsFcTVQLmc3Le/Rc0BCg6oZYGsOiCmBlh6LBKdjBygNdoRi3efhMWKIxg80blu/vI1C7T761v30Na95jBjznjjcVaj7OYucuzYtbtl74FGT6fNX3Vk1ebdBo3t+Fm0F4m0pvvGle9/A9zKUqOgloFcwUJG02CVCshZBWhWAYVKLfwsV6hQzypRJWNRLVegsFaOlHIaKWU0rqVTuJoph2c8C/8kJc6nq3ErT4P4SrWw82sYDjIlD7mKA63WCMcHmkNFnQJpFQye5bGISFfi+KsKrAl+hC0+YXBcuh1Ws5Zh0cY9GGZJNJ+hmLB4J9YeP4/WQ6zR1sAGWwNvISJDjefvgUIpIFcBah7gfzm4Xx2sGqhVAzEFMox1dsdX2mMxft56OO88jf52qzB8snPYonVbHY3GWUzRHjL6nqmtU4zT6i2rNh8NsB5lOdlJW09/j+PC9U5rtx8y9fDwIBN4/xwT5mw86vYYCH0nQ8YHQKNRQc1xgIYnvzQcH/fT//2sAc83xAQ1p0Ydo4CUVSClXI537xkhRT2dzCAgSSlkO1G5HJ4V8xBXcsit51AsVaNErkY5rRZ+LpBySKjUCDv41Ls6eD5/j+MvSuAZ9RI2rusw1NoZw2wXwHLuSrTqY4Iuo2dg25mbsF2xB6KOI2Ayez3C3hYjRQpUyAEl91uj//ogV0/yCt9rL9C8nwV6jHLEsoPBsFhxCD8Ns4f9vCWXZi1aMXWAgfHaDj36ves33OzegFFWMXbzlobq9Bt0wNB4rO8W37MT1nocWea6fMPH3sXn8a1I1MPR602ZZ4waj/N+Mfxn0bAoCpUK1XIWJXUUHuXIcS+HhW8cgwCxUgjKF9M53MzlcD9fjSfFPF6V8nhUxOFpsRo3cnkEpfIIknDYfTcf7t4X4LB8ByznrMLGYyGwXuQOgwmzMGH6Aoh+HAz79Ydw4NJj9J/oIizCtDV7kPi+HpTm9xdA2D8AXmeWYbDNInQYZIF57sewwvMifjZ3gbbp9GR947EbBhsYHe7QofPk7r10r/QdqL9dd/DQzR27/OzQ6Wctk65afe0Gm5htN7ebbePo+E9OWg+zWbBh5T0VQuNplFLEhkLO+U/Ba3hoeA6ldQyK6xV4XkghOkeOiHQ5/BJohIiV8E7gcSZZjdA0NQKI0VN5nJFosO9hCdyDo7HyyFm4n32Iy28ysN7rAkynuGC7dygmuqxHf/NZ+FHPAq36T8CGE5dwIOJpQ7bzl0GwX+aB4lryQX6fG8/j0cdsNn42sMTirUeF4svIaStJRdXzFrstXrtlb5fO3XUC9fSNq5es27J93R6vkRaTp62xsbEh+v8PnTv3IrOkbRvb8nNobrnt8vM9scDjfA6UQo0qSoF6lgWtUkGtVjW+9k9Dw0MpuCcGuR8YZNbIcDNTiuh8FmeSaJxKpnFSrMDxOBX83klx8F4mtkbGwu9JJiKzlLhXqMCh83fgduAE1u3zhuPSrYKvXrjDGy37joHop6HobOKIXWHROH4nEaZOWyDqYIiuhtbYfuQUnsYkIruwFEVl1UjNzEPk7ceYtXw72umZw8TGBfv8QnHqdgxs1h1Bs77jVV0HjfPv27fvin6DR1zs0K3n7p+6aEVNd1l20dFpmfM4K4cZjo6ORPH94khYWMv4ePzzo4tfi0RDp5+WyP0TNXhaoIK4gsH9XDmisqR4UyLH4zwpSmUKlMsU0PCqv96/n4BGo4GGV6NWzuIDTSOmmMbb9wyuSmoRKmFxPl2B429l8HxVBd+3NTiRqMK1HA6BcR/gcyMWwQ/jEfQsE0eCL8PIxgVzNhzC2OkrYDlvDXoZTcIXPxuji5E9NvhfRvDrQvhcj8HstfvQw8QenUY4op/ZHPQeOwtdhtuh3RArmExZhM37/XDl0RtceR4PyyU7INKZAOOpi1Ntba1n9RtkOGfowIG9RSIRGeay0NM3fjV5mtMIkanpx2ArLILnubud/CKfflpf4HVybvvAt/UGFxOlxknFNV0GjHd2XHJDjnCxGmfFLCIyaPiS3ZjEIjhFAf8EJUJTGFzLkONpAYWiOlZIQ0k1/EmxQqNBPc2ilmaQUEohvozGVYkUIakMzogVOBanhD+RJMQcfOOUCIyrw/GnhQh9V42n5cCx66+xdq8fQh/EYfqSjeg1wgrWLuux7nAAWuqOFe6EZjpmmLRsF7zvvMPrYhmSSqVIfl+P/Go5Uouq8VSchzeSQiTnl+OVOAuHT51HfwsniLqMQLNuBll6prZpq9a5mw0YaeloOWNxtK2j42BSm+oOGhq0evUmshgfIb0Lwe97ePy2j/F3MRV1bz7v6ocFc29zVxbcZN8vv0Or1kbL1G7RsjKna3Si2z0GEakKeL+lEJqmQoCYR0QOhzt5HC5ncYJuQ8Sz/W/kgh+PzpYiu5pGYb1CqA1YNakZFFDzaqFS/ntoNDwohUI4UiooJJbTuJEtFaSAELEMnrEKnEhW43iCCkdjFfCPlyJAzOKChEXg4zQcCH+A2MI6zNlwBE6rt2Pq/FUY47gQniERMJ3ihCHm9ugwyAyitnr4ru84TJjvjn2nLiLi3ks8S8hATEouHr8V42zUA6zeeRyGVi5Cx+wnA1tpp16DFvbpo+0y2GDEfHMbx83tuuhM1TIwi7R0cF1GOnK9++sH2c9xNm5s1z+F9aGnU2Zek0vWvACOxAOnk4DIdA3u5wOPi4E7hUC4WIkrGSr4JsoRmqoSUsZL2RrczNUgIpv/RcdRYn8ci5vZckRlUHhTQiO1SgFxmRylUhq5tXLUyBkhDZWySnA8J6Snv4b8Th6vZxUooxTIrmEQnSPF3VxKyJLOptHwIQppnBJnUhl4xdE4+bYEZ19lISqDhk/oZez2CsK9t4m4dv8p7ryOxf7jvli12QPLNnnA9/QZbNixB8PG2wl1gqi9IZppm+KHQVb4YYAlWvQ1h0hrDERdRkH08xg0HzIVk+dvuLjt4PF+Y60dN+sbmW63sJ3uptN/SD+D0eaTRk6ctlEkEvXT0dN/sszN49N7vxMPPtvjfJfDgddqhMXL8bRQgyIpwPwmyeHwnlIivUaB8DQK5zMYnEhkcTKRQ1CqEn4JapxIZhGZySBSQiO5nMG7MjnSK2mhAn5TSiOjisabEgrviuXIrKGRUCpHvUKBOlb56xP9ho/6EqmwaxglkioYxJQweJBH42KaDHfzKAQnfsAFcTVelyjgF/UCW71CkFWnQmZhEd4kpyNZkoa9B47hsNcJrPU4gpqaKsTFxeKwpxd6G1tjxeadMJkwBd0Nx8PU3hXDJzqgk/54tOozBiKtsWhrNAt2TivDe+sOsezee9C9UWYTLwBoPmCkpZmp7XTB5bTp+HNInyFG+xvb9g8Z435l98LHgNcrOa5JFIL28XuoODVkShYplTSeF9GCES4kU3hSQONaJo2kcjmyqhkhEJPMiOhCNXIFahkl4krlSChn8SBPjsh0Bs+KGFxOp5BfS6OgTtH4VP8ADoyKg1zBQVIpQ1aNHE/zpYgpVeDK63QcDLqC7CoZxCV1kOQVoKisEklJyQg+G47Iqzdw6Vq08C73HjyEl99J+J05j/OXIuHl54+ExGTcffYat+7fx9J1W7B07SaIOgzB17qTYD5tUfnocROudO9nuGWIkem2wcNGzhw1yqJbv8HDdTp01fHv1KtfyCfn+QaOG2bOuaHE8RdS3MhQopJp/GH/FpKp8DyHEikraP2SCkoQ24rr5OD/L+D+tQJWcyqwagUS30vxuphGmITCyWTS4WLgk0jjZaFUuBP+Vo35Y4irkimVyK+j8SbnPUKjn+NGahXy6hR4lV2KWjmFD/X1ePLsBd7EvsOzl6+RX1gMipLhydNnCAgOQ4I4DV5+p5Cbl4fisirkFZUgp6AIvgFnMdVpORxcVmC09XSs2HJA7bbj0M2goJNk9LFTdx1d5269eu/p0E3raJde/ec1tu0f0lwk6jbZP7NwTwxwOVWBCrrxx/sjGgzGKhTCgnDc3y/KamkWlRSD29kyRGayOBLP4gwpqFKU8E5S4mK6HM8LaYBXCov7qbCcGgWVNbgVl4U3hXW4k8ci4b0UrwqkgkCY/74Ur97EoqKiAvHJqVCp1KiuqkJ6ZiYuXb6GU4FnsHPvQeQVFCIuWYKs/CI8e/UGew55YuXm3Xj1+hXmuS5AfJoEnmHXMdNl2VX3+TM6/DIGQ2Tmz2s5Dpm7b+fyJ0BwrAzpHxp/rE9EyN95cBwnLIZSrYRMqcIHhkVCGfH7NI6+I8FThSCxGlEFPKJy1QiTkKyJxa0cGjJWDnWjYPxHEAmcBPZ76ZW4JqlHZBYNvyQG17LkuJFJI6GwGjFpucjIzoFUKkVVrVR4HUVRKHlfisKiIpSWluL6zdt48PAxZBSFN3GJuBV9H+kZGXj77h0uXLqEma5LEHn7Pi7fe4YjEU/wLLvGtbE9P5V2FkdjMw/EanA/lwf/6RvvV/BgVUrQLIvieuKWFEgskyOunMG9fApnU+UITmVwPEGNK3kc7hfyeFnM4VWpGrdyOPglKIU7g2RHCiJJ/gl4jQachsPbQimeF8vgmVCPM2kq+CVzCEjmhFT4tFiJsLhSRKeUIbu0EgoFiw/1FFiFUtgkBLVajcLCQrx//x7u23cjOyf3V2fhEBB6DqaWU7DiUCjCX6Rjlc817Lopwc1iTb5GoyEF2Ofxk46+1azz5ZrAeCXy6n91zk+CGItHFcUgt5YUTTLcz5bjYR6NgCQ5zklYeMYrcJIYQqLC5RwOD4s5xJTyeFPGI7Zcjdv5KngmqBCRweBlIQWp8o8XgMSZQqkS4ioKQSkswlJo+MSRKpnD5Qwe13J5oY0ZmKzEgYeFOHHjNZIr5JBSFGiG/ZuUt7q6Gm9j4xAUeg77DhxBwJkQnLsQgU3bPGA42hL7Ay7AJ1mJrRdeY9elGAS/LcezOiC9lj/a2K5/Gt3p23ese8TjukQBBfep278huBZ8oFFUx+CipB43suTwT6CF4Ep23vH4hv7u2TTS5eJwI5tDdK4KD4s4PCzkEJ1Hijc1wjM5eCYxuJxJ4ZpEihKpQsia/hrEP54PYIWsSo20CimeFdK4kEbBP4mFf7ISp8UcwtI5XEhX46ykwbV5xdTA/dwTXI1JR3IFC1b591NdmUyGzKxsFBYVoiA/D1ev38Dh4z5w2XQAuwOvYtHeQHi9rMD5t0V4nF6F/HqgTAkU1SuLAWg1tu2fYtjy0yF7Y4Eb6QzqWAVkrAIaEP3m9yUDXsjIeVRSLHJr5DiXKsOlDBoHYxUISmURKFYiIpPHtWwyx8MhKofHrVwOV7MajvAMHufTVQhLU+NEEpl0IBMOapxKYHE1Q45zKfVIKGMQV0KjoJZGqZRB3gcK5TIGudUNkkRKJYPLEhnu5DIIT6UQkCQTsqkTSUoEpTAITlXAL0mO6xkUTr8uxvO0AiHFlTLsL/XE30L6FASSRBQWlyCzoBBnr97GociX2HH+MVwORsDvSQHu5jFIqQNKKQ5SJSBV85AquU/PfgjDlgecO5ECnExQIraMxqvChoyByAVkmoH42N9eJJluUCHvgxyvi2iEp8rgl6AQqt6ILB53izk8ec/jUTGPJyU8bhPDZ2twIUMljJiEpKqEjldAckM88IpnBL8fnNowpnI1S45AMYPrOQ0tykvpFG7kkJYlhRtZMmGxw9MaGjehYjluZNOIyqRxM7teSGEf5UqRWU0jq4ZBQR0rVNCV0obUlsSKP4LEAqWCFTIgcWYWLly9gS3+EdjoGw7Xvadx/HEBTtxPxd0sGZKrgIwPPIpUQImc92ls2z/F8OUBYadSAa93SlzLlONCihzJ5RQklTQqaQZylQqcWilo9WqeQy0lE3b+o3wZbmSRjEaOwBQNLmRpcDefx4MiDe4X8biex+FaHo/QVE4QzEJSFfCKoxCVQ+GcRI7oPBqPC+S4nkUKJ2JIOW5nM4jKkCMwSY6QNPLeLHwTVTiZrMLxOCX8EhXwilfgaDyD8+kMAhMpPClk8ayIRd4HWriDVYIUrm7oyn0GZAGk0noUlpQJ2c+tew+w2ycQ+06FY+2RIKw+dRfu517gdGwNLmbxwh19uwx4V85f/9RBY4Hhy0+fJwtwNI70YWmcEsvxII/Bm2IaqWWU0Lutk8uFjhWjUqCsnug4SjzJl+JmFgWfBEYYJSE7OyBVjdNkkIoYPYFBODFSPIun+XK8KZYLxRdRRiUVcsEdFJGAXUYhs4bF/XwGt7NoRKRT8EpgcUashE8iJ0xIkKB6No3DOQmH0FQex+MViMxUIFhMQVLFQFIlBy/crZ9n9F9D3BDLslAoFMjLy8PVm9GIiUtEWl4h7r1Nwc6gWwh8kQu/ZEaY7DuVpMCJDA0elShfAfg0mZkwdNoGX/8EDbwTOURkMghOk+Nerhxv3tNILJOimm4IhmSmhyxClZwRHkspp/C0kMbdXBqBiSyuZzLwT5ILjXXy2KsCSuhqFdYxDVWxmhPcmVA9c0Q+UAlDWulVMkElvZslxfUMGuFpNDwFYY1IzbwQvC9mcQiW8AgitUMKK7it23kMbmRSqKZYoWfwOdXzP6JeKhXqgrQsMqIFSGkK76urkVbNIqtOjeuZ5A4m6iyFm0UcEivY2M9agC59DBbvvVOCc6kcHuWTISkZnhXKkFBBI6mMFrQbkl6yKoUgIcsUSsEtkf5tXi2DYikt3C0F9QoklVGCmEb8bkNq+vtGEZryvAopZfVIqpALAZWMKZ5NISmrEgEpavgmqXBCrEaghIN3ohrBKSxCUoh+JBMa+EnlMig5ksv/8zv/I0IjSKMBwzCQ1tejqKxKKC6JbE6kjsI6BQrrGWGkRlKjwNsyBoUUT+acIhp/X+HPor/I90nt0xIyxynH8yIZEkvlguwrKaeEqQXSTCEVrUJN2o0NGg/5t0E+5oTpBs0vI4h/FuKrlSriv2m8LCFjiTLB7wf8EphJQ8cnSYFTYhaXMpUIFhNllkF0NoOUchkK61ihuuaFhf7Xo1QqhSpZzrDCxiOpbyXVkJURvSm+VIZSGYvsDzRYDVAqYzY1NuyfpfkY1z13npUBVYxayOfTq+VCSzG9WopKmkVJPQ0py0KmVAgl/9/f2H/3wd+BF6YfSurIzqdwp5CFv5hCYBIlxCHiyu7nyBCRIcfLIhpplQziiimUUywKauWQsgwoZUP/4N8FuQtU5LNCjXKKFiTwtCqyMeXIqKYgriDDxgqUUgoo1SqVlGGMGhv2T/PDT51nHLueytdzAK1kkF1HMiAlxJVyQffPryXSAoMaRiEsQoN7+RzUwqhiOdVQJRN5wieWxkWJAoFJNM4kkolqRqgF8mqVSK/6xfWpGrIw0iFrOH5dnP17IOehFSykcgo51TKU1DOIL6WEkcqMKrJJZaiiGUhVxGXxTwB8mvzciO/MZ62NktQQLYhD9ge50H16W0IhtYpB7HsiosmFgFpYKxMyjk9ptCtJbq1WQ1JOZkdpnJPUIiRVjoAUBXxIBpXCICSRwaVUkikpkFbFQMlxDQ39P6BBEidDXg3ukP8dJfbPImRSGo0wvUfuuJwaOcQVFHJqWaEAJD2LnBoahXUN8U6mUBHXa9fYoJ/DoC3HQoXv278tkQrpXYSEwq0cChHpUoSJKUHsuplRj2qaXBxpGPxeoCWP8YKbIDHkRRGF1yW0MIBLOlfH31HwSlIJ3wPwT1QhMI1BcAqDuzkUUioYKJUkq/lzEOMTo0sZpXC+91IalIKcl8QsEq/IpvqjRWm4o8hzy6UMKmQ04ooooaB7USRFQnlDqkw6e2RRiuoZVFOkuANqZLJL/7JvvrRo8b1tVPSj6pslwP0cGsdiaUHPOZFEip+GEv94PElTpXicL0O5VA65UiVkMw2LwQnFmpJXI++DFIkVFG5kShEiJvUFjaMJKmGeh2g2p1I4hKYpcTyWfE2JpJ+UMLRbJvuo//w+DUJIw3NISksWoEJG2pQKpJdLhQCdXkUhq1KKMhn5LgKJYUp8oFlQSjUUag6MQvlLp06N0npaaCrFFFF4lk8LkxxhqXI8KaBwOV2KF4X1gs8Xl8uFhhPJCgmsWpWh0VCkH/Cvo13btlM3hL6ovFJBvqtFviZEphx4XM3mcZk021M5+CQyCBazCE6QIq6cpKtSlFEsSomffN9wy4YkSXElg8ahWBank1XCuAqZYAuVEDmCxfEEJULSGBxLINmNHA9yZQ0GUvzRbm3ELzOotTTpJ7NILa+HpJLC26J64T1JD+JqOoVXxWREhsa9HCli38txK0uKR/kMojLlOCeWIzyDgV8Cg4BkBQJTVTgWr8YZMYtTyeRbPDK8LGYRWyxFlZwFCc0aDZ8nlUo/X4b+R7Rq89Ok3RHP8h58AF6WAm9KeSRUchB/4PDiPY9bhQ1q49FYJc5KFAhOoBCVRSEig0JoqlzQao7GsILIRtxMeDrRgzhczNAgTEIqZTUOvWVxPYtBeJoMuTW0IH0wSkaYpP4cSIxh1UoU1DS4jtdFxF3KcT+PxqlEOc5LZAhMkcEnUYHAFAW8EhVCJy4oRSEIg9dy1YjO5/CqWI1npQ0zp3dy1TibqoBPEtGmWNwvUILcn+UU/YJhGOFPVv47MdzsE/7oeRGDfB7IooAcGSCu4hFbqcb9QjXOZwGnJbywW/yIdJCkxKEkDgFpHE4nqXAuQyN8DfVKFo8rOTxCJBz8k9UIIrJFsgyvi1k8LWRRTrMolrJCxqMSgunnLQJxTvUMKyQQadUK3Mtj8KCAgV8iLZyzwQVqEJYBRGRr8LyUR1wVj+x6HmW0BrUsD5laA0oF1Ch4lCuAdzXAhSIg8j1wLqmmPi6vfOcvf9z1P0LbcZPnrPCJuPv6elwhHVumwttK4HUV8PQ9cDkfuFQA+GcCgelAQAbgTb7/mwMEZTT8G5ILhGQBF3MAvzQgJBuIzOMRlc8jrQ6I/8DjgxooZ4BqFSAnRY1CAxKGaziA4kHEceH4s5DoQHZqWj2QKQMu5fCIKgROpAHBmcDFfOD2eyCuFsiSAdUk/W4UeUiFQfMgAwTMpcTSpD1RyXutVu3WaWyg/xStm3/fxsRq7hJX582H1y3Y4bdhsYev27ytvm6uHr5ujtt93eZsbTgcN3u7zdrs6+a40dPNfqOvm91Gb7dJbr5udm7ebhZrvN3sNx91myUcnm5rdh11W7r1sNv2g55um/d7um086O3mcdjbzW2Pp5vHYZ/NWw+f2Lj7iNf6g57eboc9vd18fX0bjhMnhOPE3zlOkv/n6+128oS32+aDnm7bD3u7zdl81M1161G3SeuOutm7eQrXNGurt3Dty3d5C+fd5enrdtjT183b29fNy89v/REvnxW79x2cMcFuGvkjfk1/hLWJJppoookmmmiiiSaaaKKJJppoookmmmiiiSaaaKKJJppoookm/v/G/wOzFQuTa1r+rQAAAABJRU5ErkJggg==';

const BASE_CSS = `
  /* Merged bar: the SoundCloud header IS the top bar (our window controls overlay
     its right side), so no separate titlebar strip to reserve room for. */
  html { padding-top: 0 !important; box-sizing: border-box !important; }
  /* SoundCloud's classic pages run on design tokens (CSS variables: surfaces, text,
     inputs, buttons and every state of them). Its light set sits on :root and
     .theme-light, so anything the rules here don't name fell back to white boxes,
     dark text and SoundCloud orange: a selected or checked state, a hover, a page
     never styled. Here they are SoundCloud's own dark set, with its orange and its
     link blue on our accent and primary buttons in the accent (generated Dec 5 from
     its stylesheet: only the tokens its rules use whose light and dark values differ).
     Specific rules here still win: these only decide what nothing else styles.
     Secondary and tertiary buttons are a light tint, not its flat #303030 / #121212:
     those were grey and black slabs on the cover background (Dec 6). */
  /* our Library tabs (Friends, Fresh) stay on one line */
  .collectionNav .hoq-fl-tab .g-tabs-link { white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important; }
  html:root, html .theme-light, html .theme-dark {
--surface-color: #121212;
    --primary-color: #fff;
    --secondary-color: #999;
    --highlight-color: #303030;
    --link-color: var(--sc-accent);
    --overlay-color: hsla(0,0%,100%,0.4);
    --support-bg-color: #aed581;
    --support-text-color: #33691e;
    --support-hover-bg-color: #dcedc8;
    --background-surface-color: #121212;
    --font-special-color: var(--sc-accent);
    --font-primary-color: #fff;
    --font-secondary-color: #999;
    --font-link-color: var(--sc-accent);
    --button-focused-box-shadow: 0 0 0 2px var(--sc-accent) inset;
    --button-primary-background-color: var(--sc-accent);
    --button-primary-font-color: #fff;
    --button-primary-hover-font-color: rgba(255,255,255,0.7);
    --button-primary-disabled-background-color: color-mix(in srgb, var(--sc-accent) 45%, #303030);
    --button-primary-disabled-font-color: rgba(255,255,255,0.6);
    --button-primary-selected-background-color: #303030;
    --button-primary-selected-font-color: #fff;
    --button-primary-selected-hover-font-color: hsla(0,0%,100%,0.4);
    --button-primary-selected-active-background-color: #303030;
    --button-primary-selected-active-font-color: #fff;
    --button-primary-loading-background-color: var(--sc-accent);
    --button-primary-loading-font-color: rgba(255,255,255,0.6);
    --button-primary-loading-icon-color: #fff;
    --button-primary-active-background-color: color-mix(in srgb, var(--sc-accent) 85%, #000);
    --button-primary-active-font-color: #fff;
    --button-secondary-background-color: rgba(255,255,255,0.1);
    --button-secondary-font-color: #fff;
    --button-secondary-hover-font-color: hsla(0,0%,100%,0.4);
    --button-secondary-disabled-background-color: rgba(255,255,255,0.1);
    --button-secondary-disabled-font-color: #fff;
    --button-secondary-selected-background-color: rgba(255,255,255,0.1);
    --button-secondary-selected-font-color: var(--sc-accent);
    --button-secondary-selected-hover-font-color: color-mix(in srgb, var(--sc-accent) 40%, transparent);
    --button-secondary-selected-active-background-color: rgba(255,255,255,0.1);
    --button-secondary-selected-active-font-color: var(--sc-accent);
    --button-secondary-loading-background-color: rgba(255,255,255,0.1);
    --button-secondary-loading-font-color: hsla(0,0%,100%,0.6);
    --button-secondary-loading-icon-color: #fff;
    --button-secondary-active-background-color: rgba(255,255,255,0.1);
    --button-secondary-active-font-color: #fff;
    --button-tertiary-hover-font-color: hsla(0,0%,100%,0.4);
    --button-tertiary-disabled-background-color: rgba(255,255,255,0.05);
    --button-tertiary-disabled-font-color: #fff;
    --button-tertiary-selected-background-color: rgba(255,255,255,0.05);
    --button-tertiary-selected-font-color: var(--sc-accent);
    --button-tertiary-selected-hover-font-color: color-mix(in srgb, var(--sc-accent) 40%, transparent);
    --button-tertiary-selected-active-background-color: rgba(255,255,255,0.05);
    --button-tertiary-selected-active-font-color: var(--sc-accent);
    --button-tertiary-loading-background-color: rgba(255,255,255,0.05);
    --button-tertiary-loading-font-color: hsla(0,0%,100%,0.6);
    --button-tertiary-loading-icon-color: #fff;
    --button-tertiary-active-background-color: rgba(255,255,255,0.05);
    --button-tertiary-active-font-color: #fff;
    --link-standard-color: var(--sc-accent);
    --link-standard-focus-box-shadow: 0 0 0 2px var(--sc-accent);
    --link-standard-active-color: color-mix(in srgb, var(--sc-accent) 60%, transparent);
    --link-standard-disabled-color: color-mix(in srgb, var(--sc-accent) 60%, transparent);
    --link-primary-color: #fff;
    --link-primary-focus-box-shadow: 0 0 0 2px var(--sc-accent);
    --link-primary-disabled-color: hsla(0,0%,100%,0.6);
    --link-primary-active-color: hsla(0,0%,100%,0.6);
    --link-primary-hover-color: hsla(0,0%,100%,0.4);
    --link-secondary-color: #999;
    --link-secondary-focus-box-shadow: 0 0 0 2px var(--sc-accent);
    --link-secondary-disabled-color: hsla(0,0%,60%,0.6);
    --link-secondary-active-color: hsla(0,0%,60%,0.6);
    --link-secondary-hover-color: hsla(0,0%,60%,0.4);
    --tag-focused-box-shadow: 0 0 0 2px var(--sc-accent) inset;
    --tag-default-background-color: #303030;
    --tag-default-font-color: #fff;
    --tag-default-font-hover-color: hsla(0,0%,100%,0.4);
    --tag-selected-background-color: #fff;
    --tag-selected-font-color: #121212;
    --tag-selected-font-hover-color: rgba(18,18,18,0.4);
    --input-default-background-color: #303030;
    --input-default-font-color: #fff;
    --input-placeholder-font-color: #999;
    --input-focused-border-color: #999;
    --input-disabled-background-color: hsla(0,0%,100%,0.15);
    --toggle-focused-box-shadow: 0 0 0 2px var(--sc-accent);
    --toggle-on-body-color: var(--sc-accent);
    --toggle-on-handle-color: #121212;
    --toggle-on-handle-hover-color: rgba(18,18,18,0.4);
    --toggle-off-body-color: #999;
    --toggle-off-handle-color: #121212;
    --toggle-off-handle-hover-color: rgba(18,18,18,0.4);
    --special-color: var(--sc-accent);
  }

  /* Ambient blurred song-cover background (toggle in palette) */
  #sc-bg {
    position: fixed; inset: -80px; z-index: -2; display: none;
    background-size: cover; background-position: center;
    /* brightness was 0.5, which crushed the art to near-black once the scrim
       below was layered on top — the cover has to actually read as the page.
       blur was 100px, which is past the point where an image is "blurred" and
       into a flat colour field: no shape of the artwork survived it. 52px keeps
       it soft but you can still tell what you're looking at — same reasoning as
       the custom-background rule below. */
    filter: blur(52px) saturate(1.5) brightness(var(--sc-bg-bright, 0.66)); transform: scale(1.18);
    transition: background-image .7s ease, opacity .5s ease; pointer-events: none;
  }
  html.sc-coverbg #sc-bg { display: block; }
  /* custom image/GIF background: lighter blur so it's actually visible */
  html.sc-custombg #sc-bg { filter: blur(16px) brightness(0.55) saturate(1.15) !important; transform: scale(1.1) !important; }
  html.sc-coverbg, html.sc-coverbg body { background: transparent !important; }
  html.sc-coverbg .l-container, html.sc-coverbg #content, html.sc-coverbg .l-content,
  html.sc-coverbg .stream, html.sc-coverbg .l-listen-wrapper, html.sc-coverbg .l-about,
  html.sc-coverbg [class*="l-container"] { background-color: transparent !important; }
  /* soft scrim so text stays readable over the art */
  html.sc-coverbg body::before {
    content: ''; position: fixed; inset: 0; z-index: -1; pointer-events: none;
    /* radial vignette fades the cover-bg into dark at the edges (cleaner) */
    /* Kept deliberately light. setBgBrightness() already normalises the wash to a
       constant level, so a heavy scrim here just cancels it out — that is what
       kept the page reading black however much brightness was added. */
    background:
      radial-gradient(140% 100% at 50% 30%, rgba(10,10,12,0) 48%, rgba(10,10,12,0.34) 100%),
      linear-gradient(180deg, rgba(10,10,12,0.10), rgba(10,10,12,0.26));
  }
  /* ...but only once. Frames from SoundCloud's new app (Home, the new track page)
     get our classes mirrored in, so they drew this scrim AGAIN over the page's
     own: a darker rectangle exactly the size of the frame. */
  html.hoq-webi.sc-coverbg body::before { content: none !important; display: none !important; }
  /* Frosted translucent bars so the top + bottom blend with the cover bg.
     (Titlebar is a transparent overlay merged into the header now — keep it
     see-through; the header itself carries the frosted bg below.) */
  html.sc-coverbg #sc-titlebar { background: transparent !important; border: 0 !important; }
  html.sc-coverbg .header, html.sc-coverbg .l-fixed-top {
    background: rgba(12,12,14,0.32) !important;
    backdrop-filter: blur(20px) saturate(1.3) !important;
  }
  /* The bar's blur lives on a layer BEHIND its contents, not on the bar itself:
     a backdrop-filter on the bar makes it a "backdrop root", so nothing inside
     it (the Next up panel) could blur the page; the queue just showed through. */
  html.sc-coverbg .playControls {
    background: transparent !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    border-top: 1px solid rgba(255,255,255,0.06) !important;
  }
  html.sc-coverbg .playControls::after {
    content: ''; position: absolute; inset: 0; z-index: -1; pointer-events: none;
    visibility: visible;   /* the bar itself is visibility:hidden (only its inner shows) */
    background: rgba(12,12,14,0.5);
    backdrop-filter: blur(24px) saturate(1.4); -webkit-backdrop-filter: blur(24px) saturate(1.4);
  }
  html.sc-coverbg .playControls::before,
  html.sc-coverbg .playControls__inner,
  html.sc-coverbg .playControls__bg { background: transparent !important; }
  /* Panels that sit on the page itself (library sidebar, the hoq tab's cards,
     rows and stats) don't re-blur what's behind them: it's already the blurred
     cover, so a second blur adds nothing you can see, and on some GPUs WebView2
     draws it in tiles with a hard line across the panel. Bars and pop-ups that
     float over moving content (header, player, menus) keep their blur. */
  /* Everything inside the page area, so it covers panels SoundCloud adds later
     too (library tabs, search filters, profile sidebars...). Exceptions float
     over moving content and keep their blur: the sticky profile bar, play
     buttons on artwork, menus and dialogs. */
  html.sc-coverbg #content :not(.dropbar):not(.dropbar__content):not(.playButton):not([role="dialog"]):not([role="menu"]):not(.dropdownMenu):not([class*="odal"]):not([class*="opover"]):not(.conversation__stickyHeader),
  html.sc-coverbg .l-nav .collectionNav.g-tabs,
  html.sc-coverbg #hoq-discord .hoq-dc-card *:not([id$="-modal"]):not(.hoq-pop) {
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }

  /* ===== Scrollbar =====
     Hide EVERY native scrollbar (no reserved gutter on the window edge — that was
     the "thing off to the side"). A custom overlay bar (#hoq-scroll, built in JS)
     floats OVER the content on the right, invisible until you scroll or move to
     the edge, colored in the playing song's accent gradient. */
  * { scrollbar-width: none !important; }
  ::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
  #hoq-scroll {
    position: fixed !important; top: 56px !important; right: 3px !important; bottom: 8px !important;
    width: 12px !important; z-index: 2147483000 !important; pointer-events: none !important;
    opacity: 0 !important; transition: opacity .25s ease !important;
  }
  #hoq-scroll.show { opacity: 1 !important; }
  #hoq-scroll-thumb {
    position: absolute !important; left: 3px !important; width: 6px !important; top: 0 !important;
    border-radius: 6px !important; cursor: grab !important; pointer-events: auto !important;
    background: linear-gradient(180deg, var(--sc-accent,#ff5500),
                color-mix(in srgb, var(--sc-accent,#ff5500) 55%, #000)) !important;
    box-shadow: 0 0 9px color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent) !important;
    transition: width .12s ease, left .12s ease !important;
  }
  #hoq-scroll:not(.show) #hoq-scroll-thumb { pointer-events: none !important; }
  #hoq-scroll:hover #hoq-scroll-thumb, #hoq-scroll-thumb:active { width: 9px !important; left: 1px !important; }

  /* Never allow HORIZONTAL document scrolling. The hero's cover wash bleeds a few
     px past the viewport (blur + scale to feather its edges); clip it here at the
     document level so it can't ever produce a bottom scrollbar. Vertical scroll
     and the hero's soft look are unaffected. */
  html, body { overflow-x: hidden !important; max-width: 100% !important; }

  /* Kill GO MOBILE / get-the-app clutter */
  .mobileApps, .downloadButtons, .m-mobileApps, .mobileHeader,
  .sidebarModule.mobileApps, .smartBanner, .l-mobile-banner,
  a[href*="app-store"], a[href*="play.google"],
  a[href*="itunes.apple"], a[href*="apps.apple"] { display: none !important; }

  /* Kill legal / language footer */
  .footer, .l-footer, .footer__wrapper, .footer__links,
  .sidebarFooter, .footer-links, .footerNav, .footerLinks { display: none !important; }

  /* Auto-kill upsell / promo / cookie popups (the ones with an X) */
  .upsell, [class*="upsell"], .playlistUpsell, .g-branded-box .upsell,
  #onetrust-banner-sdk, #onetrust-consent-sdk, .cookiePolicy,
  .cookieBanner, .smartBanner__button, .interstitial,
  .modal--upsell, [data-testid*="upsell"] { display: none !important; }

  /* Custom touches */
  .sound__artwork .image, .image__full, .sc-artwork,
  .fullHero__artwork .image { border-radius: 10px !important; overflow: hidden !important; }

  /* ---- Accent recolor (driven by the palette) ---- */
  :root { accent-color: var(--sc-accent, #ff5500) !important; }

  /* MUI-based pages (Artist Studio, Insights, track table, checkout) drive all
     their "primary" color off --mui-palette-primary-main (SoundCloud orange).
     Repoint it at the accent so buttons, chips, tab indicators, meters, progress
     rings AND the insights chart bars/fills all recolor in one shot. */
  :root, html, [data-mui-color-scheme], .mui-theme-light, .mui-theme-dark {
    --mui-palette-primary-main: var(--sc-accent, #ff5500) !important;
    --mui-palette-primary-dark: color-mix(in srgb, var(--sc-accent, #ff5500) 78%, #000) !important;
    --mui-palette-primary-light: color-mix(in srgb, var(--sc-accent, #ff5500) 72%, #fff) !important;
    --mui-palette-primary-mainChannel: var(--sc-accent, #ff5500) !important;
    --mui-palette-Chip-defaultBorder: color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent) !important;
    /* New MUI track page waveform: bars are one static tone (light=top, dark=bottom
       of each bar) with a cursor line in contrastText. Repoint all three so the
       whole waveform reads as an accent monochrome with vertical depth. */
    --mui-palette-contrast-light: color-mix(in srgb, var(--sc-accent, #ff5500) 88%, #fff) !important;
    --mui-palette-contrast-dark: color-mix(in srgb, var(--sc-accent, #ff5500) 44%, #000) !important;
    --mui-palette-contrast-contrastText: #ffffff !important;
  }
  /* MUI contained-primary buttons + primary chips: force accent fill (some inline
     styles win over the var, so back it with a direct rule at higher specificity). */
  .MuiButton-containedPrimary, .MuiChip-filledPrimary,
  button.MuiButton-containedPrimary, .MuiChip-colorPrimary.MuiChip-filled {
    background-color: var(--sc-accent, #ff5500) !important;
    background-image: none !important;
  }
  .MuiTabs-indicator { background-color: var(--sc-accent, #ff5500) !important; }
  /* New track page: selected tab label (Fans "Top"/"First") → accent. */
  .MuiTab-root.Mui-selected { color: var(--sc-accent, #ff5500) !important; }
  /* Comment-position slider + any primary slider (track fill + thumb) → accent. */
  .MuiSlider-colorPrimary .MuiSlider-track { background-color: var(--sc-accent, #ff5500) !important; border-color: var(--sc-accent, #ff5500) !important; }
  .MuiSlider-colorPrimary .MuiSlider-thumb { color: var(--sc-accent, #ff5500) !important; }
  /* Track-page timestamp "jump to" chips: accent tint on hover instead of grey. */
  .MuiChip-clickable.MuiChip-colorSecondary:hover {
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 26%, transparent) !important;
    color: var(--sc-accent, #ff5500) !important;
  }
  /* Related-track / playlist title links: accent on hover. */
  a.MuiLink-underlineNone.MuiTypography-h4:hover { color: var(--sc-accent, #ff5500) !important; }

  /* Promo / upsell banners ("Go everywhere: Distribute Now" etc.) → match the app:
     recolor the hard-coded #F50 orange star to the accent, frost the bar, accent link. */
  .banner__UiEvoIcon path[fill="#F50"], .banner__UiEvoIcon path[fill="#f50"] {
    fill: var(--sc-accent, #ff5500) !important;
  }
  .banner.m-promotion, .banner.primary, .banner.m-promotion.primary {
    background: rgba(20,20,24,0.5) !important; background-image: none !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 30%, rgba(255,255,255,0.09)) !important;
    border-radius: 10px !important;
    backdrop-filter: blur(16px) saturate(1.3); -webkit-backdrop-filter: blur(16px) saturate(1.3);
  }
  /* Flat black or grey on the cover background (signed-in pass, Dec 6). */
  /* the empty places in a Library row */
  .badgeList__item [class*="Placeholder"]::before { background: rgba(255,255,255,0.05) !important; border-radius: 12px !important; }
  /* Likes / Following / Followers of someone: the header stays put while the list scrolls
     under it, so it's glass, not clear */
  .l-fixed-top-one-column > .l-top {
    background: rgba(16,16,20,0.55) !important;
    backdrop-filter: blur(24px) saturate(1.3) !important; -webkit-backdrop-filter: blur(24px) saturate(1.3) !important;
    border-radius: 0 0 14px 14px !important;
  }
  .noConversations__writeOne { background: none !important; }
  /* a long description fades out by itself instead of under a black strip */
  .truncatedAudioInfo__wrapper::after { display: none !important; }
  .truncatedAudioInfo.m-collapsed.m-overflow .truncatedAudioInfo__wrapper {
    -webkit-mask-image: linear-gradient(#000 calc(100% - 44px), transparent); mask-image: linear-gradient(#000 calc(100% - 44px), transparent);
  }
  /* "This is your feed" and its like (Stream's intro note): a flat grey slab */
  .featureHeader {
    background: rgba(20,20,24,0.5) !important; border: 1px solid rgba(255,255,255,0.09) !important; border-radius: 12px !important;
    backdrop-filter: blur(16px) saturate(1.3); -webkit-backdrop-filter: blur(16px) saturate(1.3);
  }
  .banner a, .targetedProUpsellBanner__link {
    color: var(--sc-accent, #ff5500) !important; font-weight: 600;
  }

  /* Upload / track-edit tag input tokens (the "Pop" pills) → accent tint. */
  .tagInput__token, .tokenInput__token {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 24%, transparent) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 42%, transparent) !important;
    color: #fff !important;
  }
  .tagInput__input, .tokenInput__input { color: #fff !important; }
  /* Auto-tagger suggestion panel: kill SC's opaque light box, use our frosted glass. */
  .autoTagger__content, .autoTagger {
    background: rgba(255,255,255,0.05) !important;
    background-image: none !important;
    border: 1px solid rgba(255,255,255,0.08) !important;
    border-radius: 12px !important;
  }
  .autoTagger__title { color: #fff !important; }
  .sc-button-cta, .sc-button-primary, .sc-classic .sc-button-cta,
  .g-branded-box .sc-button-cta, button.sc-button-cta,
  .sc-button-small.sc-button-cta, .sc-button-medium.sc-button-cta,
  .sc-button-small.sc-button-primary, .followButton.sc-button-cta {
    background: var(--sc-accent-bg, #ff5500) !important;
    border-color: transparent !important;
    color: #fff !important;
  }
  /* Blue text/links -> accent (gradient-aware via background-clip:text) */
  a.sc-link-primary, .sc-link-primary,
  .trackItem__trackTitle, .audibleTile__title a, .playableTile__mainHeading a,
  .userBadge__usernameLink, a.sc-text-primary, .sc-text-primary,
  .sectionNav__link.active, .g-link-primary, a.g-link-primary {
    background: var(--sc-accent-bg, #ff5500) !important;
    -webkit-background-clip: text !important;
    background-clip: text !important;
    -webkit-text-fill-color: transparent !important;
    color: var(--sc-accent, #ff5500) !important;
  }
  /* The big track-page title: solid WHITE with an accent glow, and NO dark box
     behind it/the uploader (SoundCloud paints one for contrast over artwork). */
  .fullListenHero .soundTitle *, .fullHero .soundTitle *,
  .soundTitle__title, .soundTitle__title *, .fullHero__title, .fullHero__title *,
  .soundTitle__usernameHeroLink, .soundTitle__secondary {
    background: none !important; background-color: transparent !important; box-shadow: none !important;
  }
  .soundTitle__title, .soundTitle__title a, .soundTitle__title span, .fullHero__title {
    color: #fff !important; -webkit-text-fill-color: #fff !important;
    -webkit-background-clip: border-box !important; background-clip: border-box !important;
  }
  /* Kill SoundCloud's heavy .g-dark-txt-shadow (the dark halo that reads as a
     black box on the light cover) and replace with a clean accent glow. */
  .g-dark-txt-shadow, .fullHero__title, .fullHero__title *,
  .soundTitle, .soundTitle *, .sc-link-dark,
  .soundTitle__usernameTitleContainer, .soundTitle__usernameTitleContainer *,
  .soundTitle__username, .soundTitle__secondary {
    text-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 50%, transparent),
                 0 1px 4px rgba(0,0,0,0.5) !important;
    background: none !important; background-color: transparent !important; box-shadow: none !important;
  }
  /* nuke any pseudo-element box behind the title AND the artist/username */
  .fullHero__title::before, .fullHero__title::after,
  .soundTitle::before, .soundTitle::after,
  .soundTitle *::before, .soundTitle *::after {
    content: none !important; display: none !important; background: none !important;
  }

  /* ===== Custom hero play button — gradient accent, rounded, glow ===== */
  .fullHero .sc-button-play, .fullListenHero .sc-button-play, .sound__header .sc-button-play,
  .l-listen-hero .sc-button-play {
    background: linear-gradient(145deg, var(--sc-accent, #ff5500),
                color-mix(in srgb, var(--sc-accent, #ff5500) 65%, #000)) !important;
    border: 0 !important; border-radius: 16px !important;
    box-shadow: 0 10px 26px color-mix(in srgb, var(--sc-accent, #ff5500) 50%, transparent),
                inset 0 1px 0 rgba(255,255,255,0.35) !important;
    transition: transform .15s ease, box-shadow .2s ease !important;
  }
  .fullHero .sc-button-play:hover, .fullListenHero .sc-button-play:hover,
  .sound__header .sc-button-play:hover, .l-listen-hero .sc-button-play:hover {
    transform: scale(1.07) !important;
    box-shadow: 0 14px 34px color-mix(in srgb, var(--sc-accent, #ff5500) 65%, transparent),
                inset 0 1px 0 rgba(255,255,255,0.45) !important;
  }
  /* Sit the title/artist block up next to the play button (top-aligned) instead
     of dropping it to the row's vertical center when the title wraps 2+ lines.
     The play button + the title/username column are siblings inside
     .soundTitle__titleContainer — that's the flex row to align. */
  .soundTitle__titleContainer {
    align-items: flex-start !important;
  }
  .soundTitle__titleContainer .soundTitle__usernameTitleContainer {
    margin-top: 0 !important;
  }
  /* Play buttons: SOLID accent by default (e.g. the track-page play button) */
  .sc-button-play, .sc-button.sc-button-play, .playButton {
    background-color: var(--sc-accent, #ff5500) !important;
    background-image: none !important;
    border-color: transparent !important;
    color: #fff !important;
    transition: background-color .15s ease !important;
  }
  /* ...but TRANSLUCENT only when overlaid on a song cover, so art shows through */
  .sound__artwork .sc-button-play, .audibleTile__artwork .sc-button-play,
  .sound__coverArt .sc-button-play, .fullListenHero__artwork .sc-button-play,
  .listenArtworkWall .sc-button-play, .fullHero__artwork .sc-button-play,
  .playableTile__artwork .sc-button-play, .playableTile__actions .sc-button-play {
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    backdrop-filter: blur(2px) !important;
  }
  .sound__artwork .sc-button-play:hover, .audibleTile__artwork .sc-button-play:hover,
  .sound__coverArt .sc-button-play:hover, .fullListenHero__artwork .sc-button-play:hover,
  .playableTile__artwork .sc-button-play:hover {
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 80%, transparent) !important;
  }
  /* Header buttons (Upload / Create account): SOLID accent, compact + centered */
  .header .sc-button-cta, a.uploadButton, a[href="/upload"] {
    background: var(--sc-accent-bg, #ff5500) !important;
    background-color: var(--sc-accent, #ff5500) !important;
    border-color: transparent !important;
    color: #fff !important;
    border-radius: 7px !important;
    height: 30px !important;
    padding: 0 16px !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    align-self: center !important;
    flex: 0 0 auto !important;
    width: auto !important;
    min-width: 0 !important;
    max-width: max-content !important;
    margin: 0 4px !important;
    line-height: 1 !important;
    font-size: 13px !important;
    font-weight: 700 !important;
  }

  /* Keep the header nav inline so the Discord tab sits next to Library */
  .header__navMenu, .header__nav, ul.header__navMenu, .header nav > ul {
    display: flex !important; flex-wrap: nowrap !important; white-space: nowrap !important;
  }
  .hoq-dc-tab { display: inline-flex !important; align-items: center !important; white-space: nowrap !important; cursor: pointer !important; }
  .hoq-dc-tab.hoq-active { color: #fff !important; font-weight: 700 !important; box-shadow: inset 0 -2px 0 #fff !important; }
  /* Something new in Social/Settings -> Changes: a dot on the way in, until opened */
  html.hoq-chg-new .hoq-dc-tab:not(.hoq-active) { position: relative !important; }
  html.hoq-chg-new .hoq-dc-tab:not(.hoq-active)::before {
    content: '' !important; position: absolute !important; top: 50% !important; right: -11px !important;
    width: 7px !important; height: 7px !important; margin-top: -9px !important; border-radius: 50% !important;
    background: var(--sc-accent, #ff5500) !important; box-shadow: 0 0 8px color-mix(in srgb, var(--sc-accent, #ff5500) 70%, transparent) !important;
    pointer-events: none !important;
  }

  /* Cleaner header that matches the titlebar tone (frosted variant in cover-bg) */
  .header {
    top: 0 !important; /* merged: header is the top bar (window controls overlay it) */
    background: linear-gradient(180deg, #0f0f11 0%, #0b0b0d 100%) !important;
    border-bottom: 1px solid rgba(255,255,255,0.05) !important;
    box-shadow: none !important;
  }
  /* Reserve space on the header's right for our overlaid window controls
     (skip / settings / traffic lights) so SC's usernav never sits under them. */
  .header .header__inner { padding-right: 158px !important; }
  /* Replace SoundCloud's corner logo with the holdonquietly logo + name.
     .header__logo holds two links (icon-only + wordmark); keep icon-only as the
     clickable home link, hide the wordmark, and rebuild it as our brand. */
  .header__logo .header__logoLink-wordmark { display: none !important; }
  .header__logo .header__logoLink-iconOnly svg { display: none !important; }
  .header__logo {
    display: inline-flex !important; align-items: center !important; height: 46px !important;
    padding-left: 6px !important;
  }
  .header__logo .header__logoLink-iconOnly {
    display: inline-flex !important; align-items: center !important; height: 100% !important;
    width: auto !important; text-decoration: none !important;
  }
  .header__logo .header__logoLink-iconOnly::before {
    content: '' !important; flex: none !important; width: 30px !important; height: 30px !important;
    background: url("${HOQ_LOGO}") center/contain no-repeat !important;
    filter: drop-shadow(0 0 4px rgba(90,160,255,0.3)) !important;
  }
  /* Nav labels, renamed the same way. Scoped by data-menu-name so the injected
     Social/Settings tab (no such attribute) is left alone. */
  .header__navMenuItem[data-menu-name="home"],
  .header__navMenuItem[data-menu-name="stream"],
  .header__navMenuItem[data-menu-name="library"] { font-size: 0 !important; }
  .header__navMenuItem[data-menu-name]::after {
    font-size: 14px !important; font-weight: inherit !important; letter-spacing: normal !important;
  }
  .header__navMenuItem[data-menu-name="home"]::after { content: 'Discover' !important; }
  .header__navMenuItem[data-menu-name="stream"]::after { content: 'Stream' !important; }
  .header__navMenuItem[data-menu-name="library"]::after { content: 'Collection' !important; }

  /* SoundCloud's "new items" dot is always its brand orange, and recolorOrange
     only reaches it after the 800ms debounce — long enough to see it flash.
     It's unambiguously an accent dot, so paint it statically from frame one. */
  .newItemBadge { background-color: var(--sc-accent, #ff5500) !important; }

  /* Upsells: hidden for good rather than left in the row to flash on load. */
  .header__upsellWrapper, .header__fanUpsell, .creatorSubscriptionsButton,
  .header__forArtistsButton { display: none !important; }

  /* Vertically center the Upload button with the rest of the header row */
  .header__inner, .header__soundInput, .header__soundInput.left {
    display: flex !important; align-items: center !important;
  }
  a.uploadButton {
    align-self: center !important;
    margin: auto 18px auto 4px !important; /* extra right gap so it isn't crammed against the pfp */
    box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
    transition: box-shadow .18s ease, filter .18s ease !important;
  }
  a.uploadButton:hover { box-shadow: 0 0 18px var(--sc-accent, #ff5500) !important; }
  /* Signed out, SoundCloud wraps Upload in a plain block (.header__upload) so it
     sat at the top of the row, and its label is "secondary" grey text on the
     accent. Center the wrapper; label solid white. */
  .header__upload { display: flex !important; align-items: center !important; align-self: stretch !important; }
  a.uploadButton .uploadButton__title { color: #fff !important; -webkit-text-fill-color: #fff !important; background: none !important; }

  /* Header avatar + icon buttons: subtle accent glow so they don't look plain */
  .header__userNav img, .userNavButton__avatar, .userBadge__image .sc-artwork {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent),
                0 0 10px color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important;
    border-radius: 50% !important;
  }
  .header a[title*="notification" i], .header a[title*="message" i],
  .header .sc-button-icon, .header__userNav .sc-button {
    transition: filter .18s ease, color .18s ease !important;
  }
  .header a[title*="notification" i]:hover, .header a[title*="message" i]:hover,
  .header .sc-button-icon:hover, .header__userNav .sc-button:hover {
    filter: drop-shadow(0 0 6px var(--sc-accent, #ff5500)) !important;
    color: var(--sc-accent, #ff5500) !important;
  }
  /* Search bar to match the app: ONE clean box, compact height */
  .headerSearch, .header__soundInput .headerSearch, .header form.headerSearch {
    background: rgba(255,255,255,0.05) !important;
    border: 1px solid rgba(255,255,255,0.08) !important;
    border-radius: 8px !important; box-shadow: none !important; overflow: hidden !important;
    height: 34px !important; display: flex !important; align-items: center !important;
  }
  .headerSearch__input, .header__soundInput input, .header form input,
  input.headerSearch__input {
    background: transparent !important; border: 0 !important; height: 32px !important;
    box-shadow: none !important; outline: none !important; color: #e4e4e6 !important;
    font-size: 14px !important;
  }
  .headerSearch__input::placeholder, .header__soundInput input::placeholder { color: #8a8a8c !important; }
  .headerSearch:focus-within {
    border-color: var(--sc-accent, #ff5500) !important; background: rgba(255,255,255,0.07) !important;
  }
  .headerSearch__icon, .headerSearch svg { color: #9a9a9c !important; fill: #9a9a9c !important; }
  /* center the magnifier icon/button vertically in the compact bar */
  .headerSearch__icon, .headerSearch button, .headerSearch__submit,
  .headerSearch [type="submit"], .headerSearch a {
    display: flex !important; align-items: center !important; justify-content: center !important;
    height: 32px !important; top: auto !important; margin: 0 !important;
  }

  /* Kill embedded-module + ad iframes (Artist Tools, ad networks).
     NOTE: do NOT block velvetcake/banner — that's the profile header banner. */
  iframe[src*="credit-tracker"],
  iframe[src*="adtrafficquality"], iframe[src*="googlesyndication"],
  iframe[src*="doubleclick"], iframe[src*="/promoted"] { display: none !important; }
  /* Seek bar → animated audio-style visualizer (canvas overlay in .hoq-viz).
     Hide SoundCloud's plain line + handle but keep the wrapper fully clickable
     for seeking; the flowing waveform + playhead are drawn on our canvas. */
  .playbackTimeline__progressBackground,
  .playbackTimeline__progressBar,
  .playControls__progress .sc-slider-progress,
  .sc-slider-progress, .sc-slider-orange .sc-slider-progress,
  .sc-slider-background {
    background: transparent !important;
  }
  .playbackTimeline__progressWrapper, .playControls__progress {
    position: relative !important; overflow: visible !important;
  }
  .playbackTimeline__progressHandle { opacity: 0 !important; } /* invisible but still draggable */
  .hoq-viz {
    position: absolute !important; left: 0 !important; right: 0 !important;
    top: 50% !important; transform: translateY(-50%) !important;
    width: 100% !important; height: 34px !important;
    pointer-events: none !important; z-index: 6 !important;
  }
  /* Visualizer OFF (palette "Song visualizer bar" toggle) → restore SC's plain
     seek bar: dim track, accent played portion, visible handle. */
  html.hoq-noviz .hoq-viz { display: none !important; }
  html.hoq-noviz .playbackTimeline__progressBackground,
  html.hoq-noviz .sc-slider-background { background: rgba(255,255,255,0.14) !important; }
  html.hoq-noviz .playbackTimeline__progressBar,
  html.hoq-noviz .playControls__progress .sc-slider-progress,
  html.hoq-noviz .sc-slider-progress,
  html.hoq-noviz .sc-slider-orange .sc-slider-progress { background: var(--sc-accent-bg, #ff5500) !important; }
  html.hoq-noviz .playbackTimeline__progressHandle { opacity: 1 !important; }

  /* ===== Optional-effect toggles (palette → Effects) ===== */
  /* Speaker glow pulse OFF */
  html.hoq-no-pulse .volume__button, html.hoq-no-pulse .volume > button,
  html.hoq-no-pulse .volume .sc-ico-volume, html.hoq-no-pulse .volume .volumeIcon { animation: none !important; }
  /* Rounded corners OFF → square artwork */
  html.hoq-no-round .image, html.hoq-no-round .sc-artwork, html.hoq-no-round .image__full,
  html.hoq-no-round .fullHero__artwork, html.hoq-no-round .playableTile__image .image,
  html.hoq-no-round .soundBadge__artwork .image { border-radius: 0 !important; }
  /* Row hover highlight OFF */
  html.hoq-no-hover .soundList__item:hover, html.hoq-no-hover .trackList__item:hover,
  html.hoq-no-hover .compactTrackList__item:hover { background: transparent !important; }
  /* Frosted bars OFF → solid */
  html.hoq-no-frost.sc-coverbg .header, html.hoq-no-frost.sc-coverbg .l-fixed-top,
  html.hoq-no-frost.sc-coverbg .playControls, html.hoq-no-frost .dropdownMenu,
  html.hoq-no-frost .linkMenu, html.hoq-no-frost #sc-palette {
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }
  /* UI animations OFF → reduce motion */
  html.hoq-no-anim *, html.hoq-no-anim *::before, html.hoq-no-anim *::after {
    animation: none !important; transition: none !important;
  }
  /* Accent glow OFF → drop the halos/glows on the prominent elements */
  html.hoq-no-glow .sc-button-like.sc-button-selected,
  html.hoq-no-glow .volume__button, html.hoq-no-glow .volume > button { filter: none !important; }
  html.hoq-no-glow .fullHero__title, html.hoq-no-glow .soundTitle__title,
  html.hoq-no-glow .mixedSelectionModule__titleText, html.hoq-no-glow .lazyLoadingList__header,
  html.hoq-no-glow .sectionHead__title { text-shadow: none !important; }
  /* Grayscale covers ON (opt-in) */
  html.hoq-gray .image span, html.hoq-gray .sc-artwork, html.hoq-gray .sound__coverArt span,
  html.hoq-gray .fullHero__artwork span, html.hoq-gray .playableTile__image span { filter: grayscale(1) !important; }

  /* Ambient glow ON (opt-in): a soft bloom of the current track's accent light,
     screen-blended over the UI, drifting up from the player + bottom corners. */
  #hoq-ambient { position: fixed; inset: 0; z-index: 9998; pointer-events: none; opacity: 0;
    transition: opacity .6s ease; mix-blend-mode: screen; }
  html.hoq-ambient #hoq-ambient { opacity: 1; }
  #hoq-ambient::before, #hoq-ambient::after { content: ''; position: absolute; inset: -15%; }
  #hoq-ambient::before {
    background:
      radial-gradient(30% 34% at 8% 104%,  color-mix(in srgb, var(--sc-accent,#ff5500) 85%, transparent), transparent 66%),
      radial-gradient(34% 38% at 92% 104%, color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent), transparent 68%),
      radial-gradient(46% 40% at 50% 116%, color-mix(in srgb, var(--sc-accent,#ff5500) 62%, transparent), transparent 70%);
    filter: blur(50px) saturate(1.4); animation: hoqAmb 15s ease-in-out infinite alternate;
  }
  #hoq-ambient::after {
    background:
      radial-gradient(40% 34% at 10% -8%, color-mix(in srgb, var(--sc-accent,#ff5500) 34%, transparent), transparent 66%),
      radial-gradient(40% 34% at 90% -8%, color-mix(in srgb, var(--sc-accent,#ff5500) 30%, transparent), transparent 66%);
    filter: blur(60px); animation: hoqAmb2 21s ease-in-out infinite alternate;
  }
  html.hoq-no-anim #hoq-ambient::before, html.hoq-no-anim #hoq-ambient::after { animation: none !important; }
  /* switched off it's only see-through: without this its two big blurred layers went on
     moving, unseen, on every frame */
  html:not(.hoq-ambient) #hoq-ambient::before, html:not(.hoq-ambient) #hoq-ambient::after { animation-play-state: paused; }
  html:not(.hoq-ambient) #hoq-ambient { visibility: hidden; transition: opacity .6s ease, visibility 0s .6s; }
  @keyframes hoqAmb  { from { transform: translateY(0) scale(1); } to { transform: translateY(-3%) scale(1.06); } }
  @keyframes hoqAmb2 { from { transform: translate(0,0); }        to { transform: translate(3%,2%); } }

  /* ===== Ambient mode — a big now-playing view (Spotify-ish), toggled from the
     player bar. Sits above the content but leaves the real player bar visible at
     the bottom, and mirrors the current track (art/title/artist/progress) with
     controls wired to the real transport buttons. ===== */
  #hoq-np { position: fixed; inset: 0; z-index: 9990; display: none; overflow: hidden;
    color: #fff; background: #0b0b0e; }
  #hoq-np.on { display: flex; align-items: center; justify-content: center; gap: 64px; }
  /* ambient mode has its own transport (prev/play/next/like/seek), so the real
     player bar is redundant while it's open — hide it. Keep it in layout
     (opacity, NOT display:none) and behind the overlay so the ambient seek can
     still read the real timeline's geometry to scrub. */
  html.hoq-np-open .playControls { opacity: 0 !important; pointer-events: none !important; z-index: 1 !important; }
  /* ===== "Next up" queue panel =====
     The queue's buttons (play/like/more/Clear) read as DEAD — clicks fell right
     through. Root cause: .playControls / .playControls__inner carry
     overflow-x:clip (to hide the bar's h-scroll), which clips the queue's
     HIT-TEST region down to the 49px bar. The panel still PAINTS above the bar
     (it's a composited transform layer), so it looked fine but nothing above the
     bar's height was clickable. While the queue is open, un-clip the bar so the
     panel is hit-testable, lift it above the page, and drop the overlapping
     right sidebar out of hit-testing for good measure. Plus give the flat black
     panel the app's frosted-glass look (it had none). */
  html.hoq-queue-open .playControls,
  html.hoq-queue-open .playControls__inner,
  html:has(.queue.m-visible) .playControls,
  html:has(.queue.m-visible) .playControls__inner { overflow: visible !important; }
  html.hoq-queue-open .playControls,
  html:has(.queue.m-visible) .playControls { z-index: 100000 !important; }
  html.hoq-queue-open .l-sidebar-right,
  html:has(.queue.m-visible) .l-sidebar-right { pointer-events: none !important; }
  /* match the app's own dark-frosted panels (header / dropdowns): a translucent
     dark ground with the same backdrop blur — no shimmer, no glass. */
  /* acrylic: a dark tint over a heavy, saturated blur. The old 50% tint let a
     light page wash it out to flat grey; this keeps it dark but picks up the
     page's colour. */
  .playControls__queue {
    background: linear-gradient(180deg, rgba(255,255,255,0.05), rgba(255,255,255,0) 140px), rgba(14,14,19,0.74) !important;
    border: 1px solid rgba(255,255,255,0.10) !important; border-radius: 14px 14px 0 0 !important; overflow: hidden !important;
    box-shadow: 0 -12px 48px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.06) !important;
    backdrop-filter: blur(34px) saturate(1.8) brightness(0.85) !important;
    -webkit-backdrop-filter: blur(34px) saturate(1.8) brightness(0.85) !important; }
  /* theme the panel chrome to the accent so it matches the rest of the app */
  .playControls__queue .queue__title { color: #fff !important; }
  .playControls__queue .queueItemView.m-playing .queueItemView__title a,
  .playControls__queue .queueItemView.m-active .queueItemView__title a { color: var(--sc-accent, #ff5500) !important; }
  .playControls__queue .queue__clear:hover { color: var(--sc-accent, #ff5500) !important; }
  .playControls__queue .queue,
  .playControls__queue .queue__panel,
  .playControls__queue .queue__scrollable,
  .playControls__queue .queue__scrollableInner,
  .playControls__queue .queue__itemsHeight,
  .playControls__queue .queueFallback { background: transparent !important; }
  /* --- Next up, redone: compact header, clean rows (title over artist, the
     "From related tracks…" line dropped), actions on hover in place of the
     duration, played rows faded, the playing row tinted. Rows must stay 56px:
     SoundCloud positions them in 56px steps. --- */
  .playControls__queue .queue__panel { display: flex !important; align-items: center !important; gap: 6px !important;
    padding: 14px 12px 10px 18px !important; border: 0 !important; }
  .playControls__queue .queue__title { flex: 1 1 auto !important; margin: 0 !important; padding: 0 !important; float: none !important;
    font: 600 15px/1.2 Inter,-apple-system,Arial,sans-serif !important; letter-spacing: 0 !important; }
  .playControls__queue .queue__clear, .playControls__queue .queue__hide { float: none !important; margin: 0 !important; box-shadow: none !important;
    border: 0 !important; background: transparent !important; color: #a6a6b0 !important; -webkit-text-fill-color: currentColor !important;
    transition: background .12s ease, color .12s ease !important; }
  .playControls__queue .queue__clear { height: 28px !important; padding: 0 10px !important; border-radius: 8px !important;
    font: 600 12.5px/28px Inter,-apple-system,Arial,sans-serif !important; }
  .playControls__queue .queue__hide { width: 28px !important; height: 28px !important; padding: 0 !important; border-radius: 50% !important;
    display: inline-flex !important; align-items: center !important; justify-content: center !important; }
  .playControls__queue .queue__hide svg { width: 13px !important; height: 13px !important; }
  .playControls__queue .queue__clear:hover, .playControls__queue .queue__hide:hover { background: rgba(255,255,255,0.08) !important; color: #fff !important; }
  .playControls__queue .queue__itemsHeight { padding: 0 8px !important; background-image: none !important; }
  /* every row sits in a wrapper SoundCloud paints solid (#fff / grey in the dark
     theme): that was the flat grey behind the rows */
  .playControls__queue .queue__itemWrapper { background: transparent !important; background-color: transparent !important; }
  .playControls__queue .queueItemView { height: 56px !important; box-sizing: border-box !important; display: flex !important; align-items: center !important;
    gap: 10px !important; margin: 0 !important; padding: 0 8px 0 4px !important; border: 0 !important; border-radius: 10px !important;
    background: transparent !important; transition: background .12s ease, opacity .12s ease !important; }
  .playControls__queue .queueItemView:hover { background: rgba(255,255,255,0.06) !important; }
  .playControls__queue .queueItemView.m-dimmed { opacity: .45 !important; }
  .playControls__queue .queueItemView.m-dimmed:hover { opacity: 1 !important; }
  .playControls__queue .queueItemView.m-active, .playControls__queue .queueItemView.m-playing {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 14%, transparent) !important;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-accent, #ff5500) 26%, transparent) !important; opacity: 1 !important; }
  .playControls__queue .queueItemView__dragHandle { flex: 0 0 14px !important; width: 14px !important; margin: 0 !important; color: #8e8e99 !important;
    opacity: 0 !important; cursor: grab !important; transition: opacity .12s ease !important; }
  .playControls__queue .queueItemView:hover .queueItemView__dragHandle { opacity: .7 !important; }
  .playControls__queue .queueItemView__dragHandle svg { width: 14px !important; height: 14px !important; display: block !important; }
  .playControls__queue .queueItemView__artwork { flex: 0 0 40px !important; position: relative !important; width: 40px !important; height: 40px !important; }
  .playControls__queue .queueItemView__artworkImage { width: 40px !important; height: 40px !important; margin: 0 !important; border-radius: 6px !important; overflow: hidden !important; }
  .playControls__queue .queueItemView__artworkImage::after { display: none !important; }
  .playControls__queue .queueItemView__artworkImage .sc-artwork { width: 40px !important; height: 40px !important; border-radius: 6px !important; }
  .playControls__queue .queueItemView__playButton { position: absolute !important; inset: 0 !important; display: flex !important; align-items: center !important;
    justify-content: center !important; border-radius: 6px !important; background: rgba(0,0,0,0.5) !important; opacity: 0 !important; transition: opacity .12s ease !important; }
  .playControls__queue .queueItemView:hover .queueItemView__playButton { opacity: 1 !important; }
  .playControls__queue .queueItemView__playButton .sc-button { width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important;
    border: 0 !important; background: none !important; box-shadow: none !important; color: #fff !important; align-items: center !important; justify-content: center !important; }
  .playControls__queue .queueItemView__playButton .sc-button > div { width: 100% !important; height: 100% !important; margin: 0 !important;
    display: flex !important; align-items: center !important; justify-content: center !important; }
  .playControls__queue .queueItemView__playButton svg { display: block !important; width: 16px !important; height: 16px !important; margin: 0 !important; }
  .playControls__queue .queueItemView__details { flex: 1 1 auto !important; min-width: 0 !important; display: flex !important; flex-direction: column-reverse !important;
    justify-content: center !important; gap: 2px !important; margin: 0 !important; }
  .playControls__queue .queueItemView__title, .playControls__queue .queueItemView__meta { min-width: 0 !important; margin: 0 !important; line-height: 1.25 !important; }
  .playControls__queue .queueItemView__title a { font: 600 13px/1.25 Inter,-apple-system,Arial,sans-serif !important; color: #ececf1 !important;
    background: none !important; -webkit-background-clip: border-box !important; background-clip: border-box !important; -webkit-text-fill-color: currentColor !important; }
  .playControls__queue .queueItemView.m-active .queueItemView__title a, .playControls__queue .queueItemView.m-playing .queueItemView__title a {
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #fff) !important; }
  .playControls__queue .queueItemView__meta { display: flex !important; overflow: hidden !important; }
  .playControls__queue .queueItemView__username { font: 500 11.5px/1.25 Inter,-apple-system,Arial,sans-serif !important; color: #8e8e99 !important;
    -webkit-text-fill-color: currentColor !important; background: none !important; max-width: 100% !important; }
  .playControls__queue .queueItemView__username:hover { color: #fff !important; }
  .playControls__queue .queueItemView__context { display: none !important; }
  .playControls__queue .queueItemView__duration { flex: none !important; min-width: 30px !important; margin: 0 !important; text-align: right !important;
    font: 500 11px Inter,-apple-system,Arial,sans-serif !important; color: #7d7d88 !important; font-variant-numeric: tabular-nums !important; }
  .playControls__queue .queueItemView__actions { display: none !important; flex: none !important; align-items: center !important; gap: 0 !important; margin: 0 !important; }
  .playControls__queue .queueItemView:hover .queueItemView__actions { display: flex !important; }
  .playControls__queue .queueItemView:hover .queueItemView__duration { display: none !important; }
  .playControls__queue .queueItemView__actions .sc-button { width: 28px !important; height: 28px !important; min-width: 0 !important; margin: 0 !important; padding: 0 !important;
    border: 0 !important; border-radius: 50% !important; background: transparent !important; box-shadow: none !important; color: #a6a6b0 !important;
    display: inline-flex !important; align-items: center !important; justify-content: center !important; }
  .playControls__queue .queueItemView__actions .sc-button:hover { background: rgba(255,255,255,0.09) !important; color: #fff !important; }
  .playControls__queue .queueItemView__actions .sc-button svg { width: 14px !important; height: 14px !important; }
  .playControls__queue .queueItemView__like.sc-button-selected { color: var(--sc-accent, #ff5500) !important; }
  /* autoplay station card + scrollbar */
  .playControls__queue .queueFallback { margin: 6px 8px !important; padding: 12px 12px 12px 14px !important; box-sizing: border-box !important;
    border-radius: 12px !important; border: 1px solid rgba(255,255,255,0.07) !important; background: rgba(255,255,255,0.035) !important; }
  .playControls__queue .queueFallback__stationMode { display: flex !important; align-items: center !important; gap: 12px !important; padding: 0 !important; }
  .playControls__queue .queueFallback__text { flex: 1 1 auto !important; min-width: 0 !important; }
  .playControls__queue .queueFallback__heading { margin: 0 0 2px !important; font: 600 13px/1.3 Inter,-apple-system,Arial,sans-serif !important; color: #ececf1 !important; }
  .playControls__queue .queueFallback__subheading { font: 400 11.5px/1.35 Inter,-apple-system,Arial,sans-serif !important; color: #8e8e99 !important; }
  .playControls__queue .queueFallback .sc-toggle.sc-toggle-on { background-color: var(--sc-accent, #ff5500) !important; border-color: transparent !important; }
  .playControls__queue .g-scrollbar { width: 4px !important; right: 3px !important; border-radius: 99px !important; background: rgba(255,255,255,0.22) !important; }
  html.hoq-no-frost .playControls__queue {
    background: rgba(14,14,18,0.97) !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
  #hoq-np .np-bg { position: absolute; inset: -10%; background-size: cover; background-position: center;
    filter: blur(72px) saturate(1.7) brightness(.72); transform: scale(1.15); }
  #hoq-np .np-scrim { position: absolute; inset: 0;
    background:
      /* even edge vignette for depth (keeps particles from washing out at the
         borders) + a soft accent bloom rising from the bottom */
      radial-gradient(125% 105% at 50% 48%, transparent 42%, rgba(8,8,11,.5) 100%),
      radial-gradient(50% 55% at 50% 120%, color-mix(in srgb, var(--sc-accent,#ff5500) 34%, transparent), transparent 70%); }
  #hoq-np .np-art { position: relative; width: 380px; height: 380px; border-radius: 20px;
    background-size: cover; background-position: center; background-color: rgba(255,255,255,.04);
    box-shadow: 0 40px 90px rgba(0,0,0,.55),
      0 0 90px color-mix(in srgb, var(--sc-accent,#ff5500) 45%, transparent),
      0 0 0 1px rgba(255,255,255,.1); }
  #hoq-np .np-side { position: relative; width: 460px; max-width: 46vw; }
  #hoq-np .np-eyebrow { font-size: 12px; letter-spacing: .22em; font-weight: 700; text-transform: uppercase;
    color: var(--sc-accent, #ff5500); margin: 0 0 14px; opacity: .95; }
  #hoq-np .np-title { font-size: 40px; font-weight: 800; line-height: 1.12; letter-spacing: -.01em;
    margin: 0 0 10px; }
  #hoq-np .np-artist { font-size: 18px; opacity: .72; margin: 0 0 30px; }
  #hoq-np .np-bar { height: 7px; border-radius: 4px; background: rgba(255,255,255,.16); overflow: hidden; cursor: pointer; }
  #hoq-np .np-bar i { display: block; height: 100%; background: var(--sc-accent, #ff5500); width: 0%;
    box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent); }
  #hoq-np .np-times { display: flex; justify-content: space-between; font-size: 12px; opacity: .7; margin-top: 8px; }
  #hoq-np .np-ctrls { display: flex; align-items: center; gap: 26px; margin-top: 30px; }
  #hoq-np .np-ctrls button { background: none; border: 0; color: #fff; cursor: pointer; opacity: .85; padding: 0; display: flex; }
  #hoq-np .np-ctrls button:hover { opacity: 1; }
  #hoq-np .np-play { width: 62px; height: 62px; border-radius: 50%; background: #fff !important; color: #111 !important;
    align-items: center; justify-content: center; }
  #hoq-np .np-play svg { width: 26px; height: 26px; }
  #hoq-np .np-like { margin-left: 8px; }
  #hoq-np .np-like svg { width: 24px; height: 24px; }
  #hoq-np .np-close { position: absolute; top: 44px; left: 24px; width: 40px; height: 40px; border-radius: 50%;
    background: rgba(255,255,255,.1); border: 0; color: #fff; cursor: pointer; font-size: 20px; line-height: 40px; }
  #hoq-np .np-close:hover { background: rgba(255,255,255,.2); }
  /* trigger button in the player bar — matched to our Discord play/share buttons
     (and SoundCloud's own icon buttons): 26x26 box, 15px icon, secondary grey,
     accent on hover. */
  #hoq-ambient-btn { display: none; }
  .playbackSoundBadge__actions #hoq-ambient-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 30px; height: 30px; margin-left: 10px; padding: 0; background: none; border: 0;
    border-radius: 7px; cursor: pointer; color: #fff; flex: 0 0 auto;
    transition: color .15s ease, background .15s ease; }
  .playbackSoundBadge__actions #hoq-ambient-btn:hover { color: var(--sc-accent, #ff5500); background: rgba(255,255,255,0.09); }
  .playbackSoundBadge__actions #hoq-ambient-btn svg { width: 16px; height: 16px; flex: 0 0 auto; }

  /* ===== Mobile (the userscript build sets html.hoq-mobile — desktop never
     does, so these are phone-only) — adapt this session's features that the
     base mobile stylesheet predates: ambient mode, the feed, and the extra
     player-bar buttons. ===== */
  /* Ambient now-playing: the desktop 380px art + 460px text row overflows a
     390px phone. Stack it, shrink the art, centre the text. */
  html.hoq-mobile #hoq-np.on { flex-direction: column !important; gap: 22px !important; padding: 0 18px !important; }
  html.hoq-mobile #hoq-np .np-art { width: min(64vw, 260px) !important; height: min(64vw, 260px) !important; }
  html.hoq-mobile #hoq-np .np-side { width: 100% !important; max-width: 100% !important; text-align: center !important; }
  html.hoq-mobile #hoq-np .np-ctrls { justify-content: center !important; }
  html.hoq-mobile #hoq-np .np-title { font-size: 25px !important; }
  html.hoq-mobile #hoq-np .np-close { top: 16px !important; left: 16px !important; }
  html.hoq-mobile #hoq-np-gl { display: none !important; } /* skip the WebGL nebula on a phone GPU */
  html.hoq-mobile #hoq-np .np-bg { opacity: .32 !important; }
  /* Player bar: it was fit to Play+Share; the later Ambient button made three,
     which overflows 390px. Shrink all three so the whole set fits. */
  html.hoq-mobile .playbackSoundBadge__actions #hoq-ambient-btn,
  html.hoq-mobile .playbackSoundBadge__actions #hoq-playbtn,
  html.hoq-mobile .playbackSoundBadge__actions #hoq-share {
    width: 26px !important; height: 26px !important; margin-left: 0 !important; }
  html.hoq-mobile .playbackSoundBadge__actions #hoq-ambient-btn svg,
  html.hoq-mobile .playbackSoundBadge__actions #hoq-playbtn svg,
  html.hoq-mobile .playbackSoundBadge__actions #hoq-share svg { width: 15px !important; height: 15px !important; }
  /* Feed composer/list: keep it from overflowing at phone width. */
  html.hoq-mobile #hoq-discord .hoq-feed-crow { flex-wrap: wrap !important; row-gap: 6px !important; }
  html.hoq-mobile #hoq-discord .hoq-feed-post { margin-left: auto !important; }
  html.hoq-mobile #hoq-discord .hoq-feed-avatar { width: 34px !important; height: 34px !important; }
  html.hoq-mobile #hoq-discord .hoq-sub { flex-wrap: wrap !important; }
  /* hoq tab (Social/Feed/Settings) on a phone: the desktop grids are too wide.
     Stats 4-across -> 2x2; top artists/tracks 2-col -> stacked; and the settings
     toggles' 3-column override (a high-specificity rule the base mobile sheet
     can't reach) -> one per row. */
  html.hoq-mobile #hoq-discord .hoq-stat-row { grid-template-columns: 1fr 1fr !important; }
  html.hoq-mobile #hoq-discord .hoq-stat-cols { grid-template-columns: 1fr !important; }
  html.hoq-mobile #hoq-discord .hoq-settings-host #sc-palette .pal-grid { grid-template-columns: 1fr !important; }
  html.hoq-mobile #hoq-discord .hoq-settings-host #sc-palette > .row,
  html.hoq-mobile #hoq-discord .hoq-settings-host #sc-palette > .bgurl,
  html.hoq-mobile #hoq-discord .hoq-settings-host #sc-palette > .pal-note,
  html.hoq-mobile #hoq-discord .hoq-settings-host #sc-palette > .btn-2up { max-width: 100% !important; }
  /* the widened hoq card + activity/discord rows also need to fit 390px */
  html.hoq-mobile #hoq-discord .hoq-dc-card { max-width: 100% !important; padding: 16px 12px !important; }
  html.hoq-mobile #hoq-discord .hoq-dc-quick { flex-wrap: wrap !important; }

  /* Next-up queue on a phone: a full-height sheet opened from the phone player,
     styled in tools/mobile.css with the rest of the phone layout. */

  /* Search autocomplete: the input is full-width on mobile (above), so the
     dropdown has to be too — the desktop popup is a narrow fixed column that
     ran off the right edge. Pin it to both gutters and let width fill. */
  html.hoq-mobile .dropdownMenu:has(.searchAutocomplete),
  html.hoq-mobile .dropdownMenu:has(#searchMenuList) {
    left: 8px !important; right: 8px !important; width: auto !important;
    max-width: calc(100vw - 16px) !important;
  }

  /* Profile dropbar: content is laid out for a wide window. Trim the gutters
     and let the name/title wrap instead of forcing a wide single line. */
  html.hoq-mobile .dropbar__content { padding-left: 12px !important; padding-right: 12px !important; }
  html.hoq-mobile .userDropbar__title,
  html.hoq-mobile .userDropbar__usernameLink {
    white-space: normal !important; overflow-wrap: anywhere !important;
  }

  #hoq-np .np-art { transition: transform .14s ease; }
  html.hoq-no-anim #hoq-np .np-art { transition: none !important; }
  /* WebGL 3D backdrop (Three.js): a rotating accent crystal + starfield behind
     the card. Sits at the back; the cover wash dims when it's live. */
  /* Backdrop layers sit at NEGATIVE z so the card + text are normal-flow content
     above them WITHOUT a stacking context of their own — that's what lets the
     text's blend mode reach the nebula behind it. */
  #hoq-np-gl { position: absolute; inset: 0; z-index: -3; }
  #hoq-np .np-bg { z-index: -2; }
  html.hoq-np-gl #hoq-np .np-bg { opacity: .16 !important; }
  #hoq-np .np-scrim { z-index: -1; }
  #hoq-np .np-art, #hoq-np .np-side, #hoq-np .np-close { position: relative; }
  /* Text legibility over the busy nebula: solid white with a layered dark halo
     (a tight shadow for edge contrast + a wide soft one to lift it off bright
     particles). Reads cleanly on any part of the backdrop — no muddy blend.
     isolation still keeps our layers self-contained. */
  #hoq-np { isolation: isolate; }
  #hoq-np .np-title, #hoq-np .np-artist, #hoq-np .np-times {
    color: #fff !important; -webkit-text-fill-color: #fff !important; opacity: 1 !important;
    text-shadow: 0 1px 2px rgba(0,0,0,.72), 0 4px 26px rgba(0,0,0,.6); }
  #hoq-np .np-eyebrow { text-shadow: 0 1px 10px rgba(0,0,0,.55); }
  #hoq-np .np-artist { opacity: .82 !important; }

  a.sc-link-primary, .sc-link-primary:hover { color: var(--sc-accent, #ff5500) !important; }

  /* Waveform is a <canvas> (orange played + grey unplayed). Hue-rotate just the
     canvas so orange shifts to the accent while grey stays grey. Comment
     avatars are separate <img>s, so they're untouched. Default = 0deg (orange). */
  /* ===== Our own waveform: bars we fully control, overlaid on SC's canvas
     (which we hide but keep beneath for click-to-seek + comments). ===== */
  .waveform.hoq-cw > *:not(.hoq-wave) { opacity: 0 !important; }
  .hoq-wave { position: absolute; inset: 0; z-index: 6; pointer-events: none; perspective: 700px; }
  .hoq-wave .bars {
    position: absolute; inset: 0; display: flex; align-items: center; gap: 2px; box-sizing: border-box;
    /* the waveform's OWN 3D: bars stand up on a plane tilted away from you */
    transform: rotateX(28deg); transform-origin: center 76%;
  }
  .hoq-wave .bars i {
    flex: 1 1 0; min-width: 0; border-radius: 3px; align-self: center;
    transition: transform .12s ease; transform-origin: center; /* smooth cursor-wave */
    /* glossy cylinder shading so each bar reads as a 3D rod */
    box-shadow:
      inset 1.5px 0 1px rgba(255,255,255,0.30),
      inset -1.5px 0 1px rgba(0,0,0,0.30),
      inset 0 2px 0 rgba(255,255,255,0.38),
      0 2px 4px rgba(0,0,0,0.45);
  }
  .hoq-wave .bars.un i { background: rgba(255,255,255,0.26); }
  .hoq-wave .bars.pl i {
    background: var(--wave-color, var(--sc-accent, #ff5500));
    box-shadow: inset 1.5px 0 1px rgba(255,255,255,0.30), inset -1.5px 0 1px rgba(0,0,0,0.28),
                inset 0 2px 0 rgba(255,255,255,0.4), 0 0 3px color-mix(in srgb, var(--wave-color, var(--sc-accent,#ff5500)) 60%, transparent);
  }
  .hoq-wave .bars.pl { clip-path: inset(0 calc(100% - var(--wave-prog, 0%)) 0 0); }

  /* ===== Track page hero: fade into the app bg instead of the grey box ===== */
  .fullHero, .fullListenHero, .l-listen-hero, .listenHero, .sound__header,
  .fullHero__foreground, .fullHero__overlay, .listenHero__inner,
  .l-listen-wrapper > .fullHero, .listenEngagement,
  .fullListenHero > div, .fullListenHero > div > div,
  .missingListenHero, .missingListenHero__foreground {   /* (and a removed track's page: a grey box) */
    background: transparent !important; box-shadow: none !important;
    border: 0 !important; border-radius: 0 !important;
    outline: 0 !important; overflow: visible !important;
  }
  /* the desaturated artwork gradient SoundCloud paints behind the hero */
  .fullHero__background, .listenHero__background, .fullHero__artworkBackground,
  .fullHero__gradient, .listenHero__gradient {
    display: none !important;
  }
  /* The cover-colored hero gradient (SoundCloud's .backgroundGradient) — fade its
     edges into the app so it's a clean blended wash instead of a hard-edged block. */
  .backgroundGradient {
    /* Fade to transparent WELL INSIDE the box on every side so no hard edge is
       left for the container to clip into a rounded-rect outline. */
    -webkit-mask-image: radial-gradient(78% 78% at 50% 30%, #000 0%, rgba(0,0,0,0.45) 46%, transparent 82%) !important;
    mask-image: radial-gradient(78% 78% at 50% 30%, #000 0%, rgba(0,0,0,0.45) 46%, transparent 82%) !important;
    opacity: 0.8 !important;
    filter: blur(38px) !important;         /* feather the edges so it blends in/out */
    transform: scale(1.1) !important;      /* hide the blur's own soft border */
    overflow: visible !important;          /* don't hard-clip the blurred wash */
    border-radius: 0 !important;
  }
  .backgroundGradient, .backgroundGradient__buffer, .backgroundGradient__imageOverlay {
    border-radius: 0 !important;
  }
  .backgroundGradient__imageOverlay { opacity: 0.5 !important; }
  /* drop the dark readability boxes behind the title / uploader / tags; keep a
     soft text-shadow so it stays legible against the app background */
  .fullHero__title, .fullHero__uploader, .soundTitle__title, .soundTitle__info,
  .soundTitle__usernameHeroLink, .fullHero .sc-tagList, .fullHero__tag,
  .soundTitle__additionalContainer, .sc-media-content .soundTitle__title,
  .missingListenHero__titleStuff {
    background: transparent !important; box-shadow: none !important;
    text-shadow: 0 1px 8px rgba(0,0,0,0.55) !important;
  }

  /* Signed-out pages SoundCloud draws light (theme sweep, Dec 5): the landing page's
     white Sign in button, and the Upload page's testimonial cards (.theme-light). */
  .frontHero__loginButton.sc-button {
    background: rgba(255,255,255,0.12) !important; color: #fff !important;
    border: 1px solid rgba(255,255,255,0.32) !important;
    backdrop-filter: blur(10px) !important; -webkit-backdrop-filter: blur(10px) !important;
  }
  .frontHero__loginButton.sc-button .sc-button-label { color: #fff !important; }
  .frontHero__loginButton.sc-button:hover { background: rgba(255,255,255,0.2) !important; }
  .uploadLoggedOut__testimonials, .uploadLoggedOut__testimonials.theme-light { background: transparent !important; }
  .uploadLoggedOut__testimonialListItem {
    background: rgba(255,255,255,0.05) !important;
    border: 1px solid rgba(255,255,255,0.08) !important;
    box-shadow: none !important;
  }

  /* ===== Library "All / Created / Liked" filter dropdown (SoundCloud .select) ===== */
  .collectionSection__filterSelect .select__list,
  .select .select__list, ul.select__list, .select__menu,
  .commentsList__sortSelect .select__list, [class*="sortSelect" i] .select__list,
  .collectionSection__filterSelect [role="listbox"], .select [role="listbox"] {
    background: rgba(14,14,18,0.6) !important;
    border: 1px solid rgba(255,255,255,0.10) !important;
    border-radius: 12px !important;
    box-shadow: 0 16px 44px rgba(0,0,0,0.55) !important;
    backdrop-filter: blur(24px) saturate(1.4) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.4) !important;
    overflow: hidden !important; padding: 5px !important;
  }
  .select__list li, .select__option, .select__list a, .select__list button,
  .collectionSection__filterSelect [role="option"] {
    border-radius: 8px !important; color: #d4d4d7 !important;
    padding: 8px 11px !important; background: transparent !important; border: 0 !important;
  }
  .select__list li:hover, .select__option:hover, .select__list a:hover,
  .collectionSection__filterSelect [role="option"]:hover,
  .collectionSection__filterSelect [role="option"][aria-selected="true"] {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important;
  }

  /* ---- Bottom player: color-only polish (NO layout changes) ---- */
  .playControls {
    background: linear-gradient(180deg, #181818 0%, #0b0b0b 100%) !important;
    border-top: 1px solid rgba(255,255,255,0.06) !important;
  }
  /* Never show a horizontal scrollbar on the bottom player bar. Use overflow-x:
     CLIP (not hidden) — hidden forces overflow-y to compute to auto, which was
     clipping the upward-opening volume popup. clip leaves overflow-y visible. */
  .playControls, .playControls__inner {
    overflow-x: clip !important;
    scrollbar-width: none !important;
    -ms-overflow-style: none !important;
  }
  .playControls::-webkit-scrollbar, .playControls__inner::-webkit-scrollbar {
    display: none !important; width: 0 !important; height: 0 !important;
  }
  /* Text carets match the theme accent (was SoundCloud orange). */
  input, textarea, .sc-input, .headerSearch__input { caret-color: var(--sc-accent, #ff5500) !important; }
  /* Player control buttons: transparent (no boxes) so they blend with the bar */
  .playControls button:not(.playControls__play):not(.sc-button-play),
  .playControls .sc-button:not(.playControls__play):not(.sc-button-play),
  .playbackSoundBadge button, .playbackSoundBadge .sc-button {
    background: transparent !important;
    background-color: transparent !important;
    box-shadow: none !important;
    border-color: transparent !important;
  }
  .playControls button:not(.playControls__play):hover,
  .playbackSoundBadge button:hover {
    background: rgba(255,255,255,0.08) !important;
  }
  /* Soft fade so page content melts into the bar instead of a hard edge */
  .playControls::before {
    content: '' !important;
    position: absolute !important;
    left: 0 !important; right: 0 !important; bottom: 100% !important;
    height: 44px !important;
    background: linear-gradient(to top, rgba(11,11,11,0.95) 0%, rgba(11,11,11,0) 100%) !important;
    pointer-events: none !important;
  }
  /* Play/pause: just tint it the accent + soft glow, keep SoundCloud's shape */
  .playControls__play {
    background-color: var(--sc-accent, #ff5500) !important;
    box-shadow: 0 0 10px -3px var(--sc-accent, #ff5500) !important;
  }
  /* Prev / next / shuffle / repeat: accent on hover/active (color only) */
  .playControls__prev:hover, .playControls__next:hover,
  .shuffleControl.m-shuffling, .repeatControl.m-one, .repeatControl.m-all {
    color: var(--sc-accent, #ff5500) !important;
  }
  /* Rounded now-playing artwork thumbnail */
  /* Now-playing title: the badge is content-sized, so the title link was pinned
     to ~136px inside a 328px badge and truncated titles that had room to spare.
     Let the badge take the slack in the bar and the title take the slack in the
     badge. */
  /* 430 is the balance point: the title roughly doubles its visible length while
     the timeline keeps enough width for the seek-bar visualiser to read. */
  .playControls__soundBadge { flex: 1 1 auto !important; max-width: 430px !important; min-width: 0 !important; }
  .playbackSoundBadge { min-width: 0 !important; }
  .playbackSoundBadge__titleContextContainer,
  .playbackSoundBadge__title { min-width: 0 !important; flex: 1 1 auto !important; }
  .playbackSoundBadge__titleLink { max-width: 100% !important; }
  /* Still too long? Slide it on hover instead of stopping at an ellipsis. The
     parent clips, the link itself slides — no DOM is touched, only styles, so
     React keeps ownership of the markup. Distance is measured into --hoq-mq. */
  .playbackSoundBadge__title { overflow: hidden !important; }
  .playbackSoundBadge:hover .playbackSoundBadge__titleLink.hoq-mq {
    width: max-content !important; max-width: none !important;
    text-overflow: clip !important; will-change: transform;
    animation: hoqMarquee var(--hoq-mq-dur, 8s) ease-in-out infinite alternate;
  }
  @keyframes hoqMarquee {
    0%, 12% { transform: translateX(0); }
    88%, 100% { transform: translateX(var(--hoq-mq, 0px)); }
  }
  html.hoq-no-anim .playbackSoundBadge__titleLink.hoq-mq { animation: none !important; }

  .playbackSoundBadge__avatar .image {
    border-radius: 6px !important; overflow: hidden !important;
  }
  /* Like/heart button turns accent when active */
  .playbackSoundBadge .sc-button-like.sc-button-selected {
    color: var(--sc-accent, #ff5500) !important;
  }

  /* ===== Spotify-style horizontal volume (0-100) ===== */
  .volume__sliderWrapper, .volume__sliderBackground, .volume__sliderProgress,
  .volume .sc-slider, .volume__sliderHandle { display: none !important; }
  .volume { display: flex !important; align-items: center !important; overflow: visible !important;
    width: auto !important; position: relative !important; }
  /* Colored + glowing speaker icon */
  .volume__button, .volume > button, .volume .sc-ico-volume, .volume .volumeIcon,
  .volume__button *, .volume .sc-ico-volume::before {
    color: var(--sc-accent, #ff5500) !important;
    fill: var(--sc-accent, #ff5500) !important;
  }
  .volume__button, .volume > button, .volume .sc-ico-volume, .volume .volumeIcon {
    filter: drop-shadow(0 0 5px color-mix(in srgb, var(--sc-accent, #ff5500) 60%, transparent)) !important;
    transition: filter .2s ease !important;
  }
  .volume:hover .volume__button, .volume:hover > button,
  .volume:hover .sc-ico-volume, .volume:hover .volumeIcon {
    filter: drop-shadow(0 0 10px var(--sc-accent, #ff5500)) !important;
  }
  /* Slider + % sit inline in the player bar, ALWAYS visible (no popup to fight). */
  .hoq-vol-pop {
    position: static !important; transform: none !important;
    display: inline-flex !important; align-items: center; gap: 8px;
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    padding: 0 2px 0 8px !important; white-space: nowrap;
    opacity: 1 !important; visibility: visible !important; pointer-events: auto !important;
    z-index: 2147483000;
  }
  .hoq-vol-pop::after, .hoq-vol-pop::before { display: none !important; content: none !important; }
  .hoq-vol {
    -webkit-appearance: none; appearance: none; width: 92px; height: 5px;
    border-radius: 999px; outline: none; cursor: pointer; margin: 0; padding: 0;
    vertical-align: middle;
    box-shadow: inset 0 0 0 1px rgba(255,255,255,0.05);
  }
  .hoq-vol::-webkit-slider-thumb {
    -webkit-appearance: none; width: 13px; height: 13px; border-radius: 50%;
    background: #fff; cursor: pointer;
    box-shadow: 0 0 7px color-mix(in srgb, var(--sc-accent, #ff5500) 90%, transparent),
                0 0 2px rgba(0,0,0,0.45);
    transition: transform .1s ease, box-shadow .15s ease;
  }
  .hoq-vol:hover::-webkit-slider-thumb {
    transform: scale(1.18);
    box-shadow: 0 0 13px var(--sc-accent, #ff5500),
                0 0 4px color-mix(in srgb, var(--sc-accent, #ff5500) 70%, transparent),
                0 0 2px rgba(0,0,0,0.5);
  }
  /* Always-visible live volume % (updates as you drag/scroll, not on hover) */
  .hoq-vol-pct {
    display: inline-block; min-width: 32px; margin: 0 4px 0 2px;
    font-family: Inter, -apple-system, Arial, sans-serif;
    font-size: 11px; font-weight: 700; color: #c9c9cc; letter-spacing: .2px;
    font-variant-numeric: tabular-nums; text-align: left; vertical-align: middle;
    user-select: none; cursor: default;
  }

  /* =====================  CLEANER UI PASS  ===================== */
  /* Rounded artwork everywhere */
  .image, .sc-artwork, .audibleTile__artwork .image, .badgeList__item .image,
  .systemPlaylistBadge__artwork .image, .compactTrackList .image,
  .sound__coverArt .image, .trackItem__image .image {
    border-radius: 8px !important;
  }
  /* ===== Unique track tiles (rounded, framed, zoom-on-hover) ===== */
  .audibleTile, .badgeList__item, .systemPlaylistBadge, .sound__coverArt,
  .playableTile {
    transition: transform .18s ease !important;
  }
  .audibleTile__artwork, .playableTile__artwork, .sound__coverArt,
  .systemPlaylistBadge__artwork, .badgeList__item .image {
    border-radius: 14px !important; overflow: hidden !important; position: relative !important;
    box-shadow: 0 6px 18px rgba(0,0,0,0.4), inset 0 0 0 1px rgba(255,255,255,0.05) !important;
    transition: transform .2s ease, box-shadow .2s ease !important;
  }
  /* subtle accent sheen from the top corner */
  .audibleTile__artwork::after, .playableTile__artwork::after {
    content: '' !important; position: absolute !important; inset: 0 !important; pointer-events: none !important;
    background: linear-gradient(135deg, color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent), transparent 45%) !important;
    opacity: 0 !important; transition: opacity .2s ease !important; border-radius: 14px !important;
  }
  .audibleTile:hover .audibleTile__artwork, .playableTile:hover .playableTile__artwork,
  .audibleTile:hover .sound__coverArt, .badgeList__item:hover .image {
    transform: translateY(-5px) !important;
    box-shadow: 0 14px 30px rgba(0,0,0,0.55), 0 0 0 2px var(--sc-accent, #ff5500),
                inset 0 0 0 1px rgba(255,255,255,0.08) !important;
  }
  .audibleTile:hover .audibleTile__artwork::after, .playableTile:hover .playableTile__artwork::after { opacity: 1 !important; }
  /* zoom the cover image inside its rounded frame on hover */
  .audibleTile__artwork .image, .playableTile__artwork .image, .sound__coverArt .image {
    transition: transform .35s ease !important;
  }
  .audibleTile:hover .image, .playableTile:hover .image, .sound__coverArt:hover .image {
    transform: scale(1.07) !important;
  }
  /* Consistent rounded buttons */
  .sc-button, .sc-button-small, .sc-button-medium, .sc-button-large {
    border-radius: 6px !important;
  }
  /* Track/list rows: rounded + subtle hover highlight */
  .soundList__item, .trackList__item, .searchList__item, .soundBadgeList__item {
    border-radius: 8px !important;
    transition: background .12s ease !important;
  }
  .soundList__item:hover, .trackList__item:hover, .searchList__item:hover {
    background: rgba(255,255,255,0.035) !important;
  }
  /* Cleaner section headers */
  .soundList__header, .lazyLoadingList__header, .sectionHead, .soundTitle__title,
  h2.soundTitle__title { letter-spacing: .2px !important; }
  /* Tame harsh borders / dividers */
  hr, .divider, .g-hr, .divider--default { opacity: .35 !important; border-color: rgba(255,255,255,0.08) !important; }
  .sound, .sound__body { border: 0 !important; }

  /* User-adjustable song-list zoom (density). Default 1 = normal. */
  .soundList, .trackList, .lazyLoadingList__list, .systemPlaylistTrackList,
  .soundBadgeList, .searchList__results, .stream__list {
    zoom: var(--sc-list-zoom, 1) !important;
  }

  /* SoundCloud's promo strip ("Keep flowing: Skip the ads... Go+") is an ad, and
     with Social/Settings open it showed through on top of that page. Promotions
     go everywhere; any other banner just steps aside while the tab is open. */
  .l-product-banners .banner.m-promotion { display: none !important; }
  /* Messages: the conversation's sticky top bar (name, Block, Report) shipped a
     solid #121212 slab; messages scroll under it, so it keeps a real blur. */
  html.sc-coverbg .conversation__stickyHeader {
    background: rgba(12,12,14,0.5) !important;
    backdrop-filter: blur(24px) saturate(1.4) !important; -webkit-backdrop-filter: blur(24px) saturate(1.4) !important;
    border-bottom: 1px solid rgba(255,255,255,0.06) !important; }
  html.sc-coverbg .conversation__stickyHeader .conversation__actions { background: transparent !important; }
  .conversationActions .sc-button { background: rgba(255,255,255,0.06) !important;
    border: 1px solid rgba(255,255,255,0.1) !important; color: #e4e4e8 !important; }
  .conversationActions .sc-button:hover { background: rgba(255,255,255,0.12) !important; }
  /* A full-screen page from the new SoundCloud app is open (see themeFrames):
     the classic page's header and player sit behind its see-through backdrop. */
  html.hoq-webi-full #app { opacity: 0 !important; pointer-events: none !important; }
  /* "Amplify track" = SoundCloud's paid promotion upsell on your latest upload */
  .latestUploadContainer__soundDetails__amplifyButton { display: none !important; }
  html.hoq-tab .l-product-banners { display: none !important; }

  /* ===== Library: convert horizontal tabs into a vertical SIDE TAB ===== */
  .l-collection:has(.collectionNav) {
    display: flex !important; align-items: flex-start !important; gap: 24px !important;
  }
  .l-collection:has(.collectionNav) .l-nav {
    flex: 0 0 172px !important; width: 172px !important; margin: 0 !important;
    position: sticky !important; top: ${66}px !important; float: none !important;
  }
  .l-collection:has(.collectionNav) .l-main {
    flex: 1 1 auto !important; min-width: 0 !important; margin: 0 !important;
  }
  /* ===== 3D lift on tab bars (profile tabs + library/collection nav) =====
     JS tilts the hovered tab toward the cursor; CSS gives it a lit accent lift.
     Gated by the "3D tab bars" toggle (html.hoq-no-tabtilt) and Low-end mode. */
  .userInfoBar__tabs .profileTabs { perspective: 900px; }
  .userInfoBar__tabs .g-tabs-link, .l-nav .collectionNav.g-tabs .g-tabs-link {
    transform-style: preserve-3d;
    transition: transform .16s cubic-bezier(.2,.7,.2,1), background .14s ease, color .14s ease, box-shadow .18s ease !important; }
  .userInfoBar__tabs .g-tabs-link.hoq-tt, .l-nav .collectionNav.g-tabs .g-tabs-link.hoq-tt {
    position: relative; z-index: 3;
    box-shadow: 0 14px 30px rgba(0,0,0,.5),
      0 0 22px color-mix(in srgb, var(--sc-accent,#ff5500) 34%, transparent) !important; }
  html.hoq-no-tabtilt .userInfoBar__tabs .g-tabs-link,
  html.hoq-no-tabtilt .l-nav .collectionNav.g-tabs .g-tabs-link { transform: none !important; }

  /* ===== Profile dropbar (sticky mini-header on scroll) → themed frost ===== */
  .dropbar.m-active, .dropbar__content {
    background: rgba(12,12,16,0.6) !important;
    border-bottom: 1px solid rgba(255,255,255,0.08) !important;
    box-shadow: 0 14px 34px rgba(0,0,0,0.45) !important;
    backdrop-filter: blur(24px) saturate(1.5) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.5) !important; }
  .userDropbar { border-bottom: 0 !important; }
  .userDropbar__title { color: #fff !important; letter-spacing: -.01em !important; }
  .userDropbar .sc-media-image .image {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent) !important; }
  html.hoq-no-frost .dropbar.m-active, html.hoq-no-frost .dropbar__content {
    background: rgba(14,14,18,0.97) !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }

  /* ===== Low-end mode: strip GPU/CPU-heavy work ===== */
  html.hoq-lowend *, html.hoq-lowend *::before, html.hoq-lowend *::after {
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    animation: none !important; }
  html.hoq-lowend #hoq-np .np-bg { filter: brightness(.55) !important; }
  html.hoq-lowend #hoq-np .np-scrim, html.hoq-lowend #hoq-ambient { display: none !important; }
  html.hoq-lowend .playControls__queue, html.hoq-lowend .collectionNav.g-tabs,
  html.hoq-lowend .dropbar.m-active, html.hoq-lowend .dropbar__content,
  html.hoq-lowend #sc-palette, html.hoq-lowend .dropdownMenu, html.hoq-lowend .linkMenu {
    background: rgba(16,16,20,0.98) !important; }

  /* toggle: scroll long titles (marquee) */
  html.hoq-no-mq .hoq-mq { animation: none !important; transform: none !important; }
  /* toggle: profile banner bottom fade */
  html.hoq-no-herofade .l-user-hero .profileHeaderBackground.m-visualLoaded {
    -webkit-mask-image: none !important; mask-image: none !important; }
  /* settings note line */
  #sc-palette .pal-note { font-size: 11px; color: #8a8a90; line-height: 1.35; margin: 2px 2px 6px; }

  /* ===== Library side nav: quiet list with icons (v1.6.2) =====
     One look for every state: muted text + icon, soft hover, accent-tinted pick.
     No glow, no 3D lift, no frosted box (the page is already the blurred cover). */
  .collectionNav.g-tabs, .l-nav .collectionNav.g-tabs {
    display: flex !important; flex-direction: column !important; align-items: stretch !important; gap: 2px !important;
    background: rgba(255,255,255,0.035) !important; border: 1px solid rgba(255,255,255,0.07) !important;
    border-radius: 14px !important; padding: 6px !important; overflow: visible !important; box-sizing: border-box !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important; box-shadow: none !important; perspective: none !important;
  }
  .collectionNav.g-tabs li, .collectionNav.g-tabs .g-tabs-item {
    display: block !important; width: 100% !important; max-width: 100% !important;
    margin: 0 !important; padding: 0 !important; border: 0 !important; box-sizing: border-box !important;
  }
  /* Overview on its own, then the rest */
  .collectionNav.g-tabs .networkTabs__library { padding-bottom: 6px !important; margin-bottom: 4px !important;
    border-bottom: 1px solid rgba(255,255,255,0.06) !important; }
  .collectionNav.g-tabs a::after, .collectionNav.g-tabs li::before, .collectionNav.g-tabs li::after,
  .collectionNav.g-tabs .active::after { display: none !important; content: none !important; }
  .collectionNav.g-tabs a, .collectionNav.g-tabs a.g-tabs-link {
    display: flex !important; align-items: center !important; gap: 11px !important;
    width: 100% !important; height: 36px !important; padding: 0 12px !important; margin: 0 !important;
    border: 0 !important; border-radius: 9px !important; box-sizing: border-box !important; text-align: left !important;
    color: #a6a6b0 !important; font-size: 13.5px !important; font-weight: 500 !important; letter-spacing: 0 !important;
    background: transparent !important; box-shadow: none !important; text-shadow: none !important; transform: none !important;
    transition: background .14s ease, color .14s ease !important;
  }
  .collectionNav.g-tabs a::before {
    content: '' !important; display: block !important; position: static !important; flex: 0 0 18px !important;
    width: 18px !important; height: 18px !important; border: 0 !important; background: currentColor !important; opacity: .75;
    -webkit-mask: var(--hoq-ni) center / 18px 18px no-repeat; mask: var(--hoq-ni) center / 18px 18px no-repeat;
    transition: opacity .14s ease, background .14s ease !important;
  }
  .collectionNav.g-tabs a:hover { background: rgba(255,255,255,0.06) !important; color: #f2f2f5 !important; box-shadow: none !important; }
  .collectionNav.g-tabs a:hover::before { opacity: 1; }
  .collectionNav.g-tabs .active a, .collectionNav.g-tabs a.active,
  .collectionNav.g-tabs li.active a, .collectionNav.g-tabs [aria-current] a, .collectionNav.g-tabs a[aria-current],
  html.hoq-no-glow .collectionNav.g-tabs .active a, html.hoq-no-glow .collectionNav.g-tabs a.active {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 16%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #ffffff) !important;
    font-weight: 600 !important; border: 0 !important; text-shadow: none !important;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-accent, #ff5500) 30%, transparent) !important;
  }
  .collectionNav.g-tabs a.active::before, .collectionNav.g-tabs .active a::before {
    background: var(--sc-accent, #ff5500) !important; opacity: 1; }
  .collectionNav.g-tabs .networkTabs__library a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Crect%20x%3D%273.5%27%20y%3D%273.5%27%20width%3D%277%27%20height%3D%277%27%20rx%3D%271.6%27%2F%3E%3Crect%20x%3D%2713.5%27%20y%3D%273.5%27%20width%3D%277%27%20height%3D%277%27%20rx%3D%271.6%27%2F%3E%3Crect%20x%3D%273.5%27%20y%3D%2713.5%27%20width%3D%277%27%20height%3D%277%27%20rx%3D%271.6%27%2F%3E%3Crect%20x%3D%2713.5%27%20y%3D%2713.5%27%20width%3D%277%27%20height%3D%277%27%20rx%3D%271.6%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__likes a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M12%2020s-7.5-4.6-7.5-10.2A4.3%204.3%200%200%201%2012%207.2a4.3%204.3%200%200%201%207.5%202.6C19.5%2015.4%2012%2020%2012%2020z%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__sets a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M4%206h11M4%2011h11M4%2016h7%27%2F%3E%3Ccircle%20cx%3D%2716.5%27%20cy%3D%2717%27%20r%3D%272.5%27%2F%3E%3Cpath%20d%3D%27M19%2017V8.5l2%20.8%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__albums a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%278.5%27%2F%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%272.5%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__stations a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%271.8%27%2F%3E%3Cpath%20d%3D%27M8.2%208.2a5.4%205.4%200%200%200%200%207.6M15.8%208.2a5.4%205.4%200%200%201%200%207.6M5.4%205.4a9.3%209.3%200%200%200%200%2013.2M18.6%205.4a9.3%209.3%200%200%201%200%2013.2%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__following a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%279%27%20cy%3D%278%27%20r%3D%273.5%27%2F%3E%3Cpath%20d%3D%27M2.5%2020a6.5%206.5%200%200%201%2013%200M16%204.6a3.5%203.5%200%200%201%200%206.8M18.2%2014.2A6.5%206.5%200%200%201%2021.5%2020%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__purchases a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M5%208h14l-1.2%2012H6.2z%27%2F%3E%3Cpath%20d%3D%27M9%208V6.5a3%203%200%200%201%206%200V8%27%2F%3E%3C%2Fsvg%3E"); }
  .collectionNav.g-tabs .networkTabs__history a { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%278.5%27%2F%3E%3Cpath%20d%3D%27M12%207.5V12l3%202%27%2F%3E%3C%2Fsvg%3E"); }
  html.hoq-lowend .collectionNav.g-tabs { background: rgba(16,16,20,0.98) !important; }

  /* ===== Library "Filter" input — themed field with accent focus glow ===== */
  .textfield__inputWrapper .textfield__input, .collectionSection .textfield__input {
    background: rgba(255,255,255,0.05) !important; border: 1px solid rgba(255,255,255,0.12) !important;
    border-radius: 9px !important; color: #e4e4e6 !important; box-shadow: none !important;
    transition: border-color .12s ease, box-shadow .12s ease !important;
  }
  .textfield__inputWrapper .textfield__input:focus {
    border-color: var(--sc-accent, #ff5500) !important;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent),
                0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 26%, transparent) !important;
  }
  .textfield__inputWrapper .textfield__input::placeholder { color: #8a8a8c !important; }
  .textfield__clear { color: #b7b7ba !important; }
  .textfield__clearContainer:hover .textfield__clear { color: var(--sc-accent, #ff5500) !important; }

  /* ===== Library "View" (Badges / List) toggle — accent selection with glow ===== */
  .listDisplayToggle__title { color: #8a8a8c !important; }
  .listDisplayToggle__options .sc-button {
    background: transparent !important; border: 1px solid rgba(255,255,255,0.10) !important;
    border-radius: 9px !important; color: #b7b7ba !important; box-shadow: none !important;
    transition: background .12s ease, border-color .12s ease, color .12s ease, box-shadow .12s ease !important;
  }
  .listDisplayToggle__options .sc-button:hover {
    background: rgba(255,255,255,0.06) !important; color: #fff !important;
  }
  .listDisplayToggle__options .sc-button.sc-button-selected {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff) !important;   /* lifted: a dark cover's accent disappeared on its own tint */
    box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important;
  }

  /* ===== Library "All / Created / Liked" filter BUTTON — acrylic glass ===== */
  .collectionSection__filterSelect .sc-button-dropdown {
    background: rgba(255,255,255,0.05) !important;
    border: 1px solid rgba(255,255,255,0.12) !important;
    border-radius: 10px !important; color: #d6d6db !important; box-shadow: none !important;
    backdrop-filter: blur(22px) saturate(1.4) !important;
    -webkit-backdrop-filter: blur(22px) saturate(1.4) !important;
    transition: background .15s ease, border-color .15s ease, box-shadow .15s ease, color .15s ease !important;
  }
  .collectionSection__filterSelect .sc-button-dropdown:hover {
    color: #fff !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    box-shadow: 0 0 15px color-mix(in srgb, var(--sc-accent, #ff5500) 30%, transparent) !important;
  }
  .collectionSection__filterSelect .sc-button-dropdown.sc-button-selected,
  .collectionSection__filterSelect .sc-button-dropdown[aria-expanded="true"] {
    color: var(--sc-accent, #ff5500) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 50%, transparent) !important;
    box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent) !important;
  }
  .collectionSection__filterSelect .sc-button-dropdown svg { fill: currentColor !important; }

  /* ===== Profile page (userInfoBar) action buttons → acrylic ===== */
  .userInfoBar__buttons .sc-button {
    background: rgba(255,255,255,0.05) !important;
    border: 1px solid rgba(255,255,255,0.12) !important; border-radius: 10px !important;
    color: #d6d6db !important; box-shadow: none !important;
    backdrop-filter: blur(22px) saturate(1.4) !important; -webkit-backdrop-filter: blur(22px) saturate(1.4) !important;
    transition: background .15s ease, border-color .15s ease, box-shadow .15s ease, color .15s ease !important;
  }
  .userInfoBar__buttons .sc-button:hover {
    color: #fff !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    box-shadow: 0 0 14px color-mix(in srgb, var(--sc-accent, #ff5500) 30%, transparent) !important;
  }
  .userInfoBar__buttons .sc-button-cta, .userInfoBar__buttons .sc-button-insights {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important; border-color: transparent !important;
    box-shadow: 0 0 14px color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent) !important;
  }
  .userInfoBar__buttons .sc-button svg { fill: currentColor !important; }

  /* ===== Profile hero — bottom fade =====
     Full-bleed (width:100vw + negative margins) was destabilising some profiles:
     on open, their content column collapsed to 0 height (a SoundCloud layout
     timing bug the extra reflow tipped over). So keep the banner at its normal
     width and only fade its bottom. Everything is scoped to .m-visualLoaded so
     profiles with no banner — and the brief pre-load state — are left untouched. */
  .l-user-hero .profileHeaderBackground.m-visualLoaded {
    background-color: transparent !important;
    -webkit-mask-image: linear-gradient(180deg,#000 0%,#000 68%,transparent 100%) !important;
    mask-image: linear-gradient(180deg,#000 0%,#000 68%,transparent 100%) !important;
  }
  /* Cover the width — the visual defaults to auto 100%, leaving a small grey gap
     on the right otherwise. */
  .l-user-hero .profileHeaderBackground.m-visualLoaded .profileHeaderBackground__visual {
    background-size: cover !important; background-position: center !important;
  }

  /* ===== Profile tabs (All / Popular tracks / Tracks / …) — accent active + hover glow ===== */
  .profileTabs.g-tabs .g-tabs-link {
    color: #b7b7ba !important; border: 0 !important; box-shadow: none !important;
    transition: color .12s ease, box-shadow .12s ease, text-shadow .12s ease !important;
  }
  .profileTabs.g-tabs .g-tabs-item::after, .profileTabs.g-tabs .g-tabs-link::after { display: none !important; content: none !important; }
  .profileTabs.g-tabs .g-tabs-link:hover {
    color: #fff !important; text-shadow: 0 0 10px color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent) !important;
  }
  .profileTabs.g-tabs .g-tabs-link.active {
    color: var(--sc-accent, #ff5500) !important;
    box-shadow: inset 0 -2px 0 var(--sc-accent, #ff5500) !important;
    text-shadow: 0 0 10px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
  }

  /* ===== Edit Spotlight button group → theme ===== */
  .editSpotlight .sc-button {
    background: rgba(255,255,255,0.05) !important; border: 1px solid rgba(255,255,255,0.12) !important;
    border-radius: 9px !important; color: #d6d6db !important; box-shadow: none !important;
  }
  .editSpotlight .sc-button:hover {
    color: #fff !important; border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 50%, transparent) !important;
  }
  .editSpotlight .sc-button-cta, .editSpotlight__saveButton {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important; border-color: transparent !important;
  }

  /* ===== Search left panel (.l-fixed-left) → real acrylic side panel ===== */
  /* The outer .searchOptions + SC's scroll wrappers get sized to the full
     viewport by SC's JS — so keep them TRANSPARENT and let content flow, then
     put the acrylic box on the nav <ul> itself (it naturally wraps the 6 items). */
  .l-fixed-left .searchOptions,
  .l-fixed-left .searchOptions__scrollable,
  .l-fixed-left .searchOptions__scrollableInner,
  .l-fixed-left .searchOptions__container {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    padding: 0 !important; height: auto !important; max-height: none !important; overflow: visible !important;
  }
  .l-fixed-left .searchOptions__navigation {
    display: flex !important; flex-direction: column !important; gap: 2px !important; margin: 0 !important;
    background: rgba(255,255,255,0.035) !important; border: 1px solid rgba(255,255,255,0.07) !important;
    border-radius: 14px !important; padding: 6px !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }
  /* "Search results for …" title bar — was a solid black block; make it see-through. */
  .l-search .l-fixed-top, .l-search .searchTitle, .l-search .searchTitle__text {
    background: transparent !important; background-color: transparent !important;
    box-shadow: none !important; border: 0 !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }
  .l-search .searchTitle__text { text-shadow: 0 1px 8px rgba(0,0,0,0.55) !important; }

  /* Search filters: same quiet icon list as the Library nav (v1.6.15).
     "Everything" sits on its own above the type filters. */
  .searchOptions__navigationItem { display: block !important; width: 100% !important; max-width: none !important;
    margin: 0 !important; padding: 0 !important; border: 0 !important; box-sizing: border-box !important;
    border-radius: 9px !important; background: transparent !important; box-shadow: none !important; }
  .searchOptions__navigationItem.g-nav-item-search { padding-bottom: 6px !important; margin-bottom: 4px !important;
    border-bottom: 1px solid rgba(255,255,255,0.06) !important; border-radius: 0 !important; }
  .searchOptions__navigationItem .searchOptions__navigationLink {
    display: flex !important; align-items: center !important; gap: 11px !important; height: 36px !important;
    width: 100% !important; padding: 0 12px !important; border-radius: 9px !important; box-sizing: border-box !important;
    background: transparent !important; -webkit-background-clip: border-box !important; background-clip: border-box !important;
    -webkit-text-fill-color: currentColor !important;
    color: #a6a6b0 !important; font-size: 13.5px !important; font-weight: 500 !important; line-height: 1 !important;
    letter-spacing: 0 !important; text-decoration: none !important; white-space: nowrap !important;
    transition: background .14s ease, color .14s ease !important;
  }
  .searchOptions__navigationLink::before {
    content: ''; flex: 0 0 18px; width: 18px; height: 18px; background: currentColor; opacity: .75;
    -webkit-mask: var(--hoq-ni) center / 18px 18px no-repeat; mask: var(--hoq-ni) center / 18px 18px no-repeat;
    transition: opacity .14s ease, background .14s ease;
  }
  .searchOptions__navigationItem:hover .searchOptions__navigationLink { background: rgba(255,255,255,0.06) !important; color: #f2f2f5 !important; }
  .searchOptions__navigationItem:hover .searchOptions__navigationLink::before { opacity: 1; }
  .searchOptions__navigationItem.active .searchOptions__navigationLink {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 16%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #ffffff) !important; font-weight: 600 !important;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-accent, #ff5500) 30%, transparent) !important;
  }
  .searchOptions__navigationItem.active .searchOptions__navigationLink::before { background: var(--sc-accent, #ff5500); opacity: 1; }
  .searchOptions__navigationItem.g-nav-item-search { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2711%27%20cy%3D%2711%27%20r%3D%276.5%27%2F%3E%3Cpath%20d%3D%27M20%2020l-4.2-4.2%27%2F%3E%3C%2Fsvg%3E"); }
  .searchOptions__navigationItem.searchOptions__navigation-high_tier { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M12%203.5l1.8%204.9%204.9%201.8-4.9%201.8L12%2016.9l-1.8-4.9-4.9-1.8%204.9-1.8z%27%2F%3E%3Cpath%20d%3D%27M18.5%2015.5l.7%201.8%201.8.7-1.8.7-.7%201.8-.7-1.8-1.8-.7%201.8-.7z%27%2F%3E%3C%2Fsvg%3E"); }
  .searchOptions__navigationItem.searchOptions__navigation-sounds { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M4%2010v4M8%207v10M12%204v16M16%208v8M20%2011v2%27%2F%3E%3C%2Fsvg%3E"); }
  .searchOptions__navigationItem.searchOptions__navigation-people { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%279%27%20cy%3D%278%27%20r%3D%273.5%27%2F%3E%3Cpath%20d%3D%27M2.5%2020a6.5%206.5%200%200%201%2013%200M16%204.6a3.5%203.5%200%200%201%200%206.8M18.2%2014.2A6.5%206.5%200%200%201%2021.5%2020%27%2F%3E%3C%2Fsvg%3E"); }
  .searchOptions__navigationItem.searchOptions__navigation-albums { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%278.5%27%2F%3E%3Ccircle%20cx%3D%2712%27%20cy%3D%2712%27%20r%3D%272.5%27%2F%3E%3C%2Fsvg%3E"); }
  .searchOptions__navigationItem.searchOptions__navigation-playlists { --hoq-ni: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M4%206h11M4%2011h11M4%2016h7%27%2F%3E%3Ccircle%20cx%3D%2716.5%27%20cy%3D%2717%27%20r%3D%272.5%27%2F%3E%3Cpath%20d%3D%27M19%2017V8.5l2%20.8%27%2F%3E%3C%2Fsvg%3E"); }

  /* ===== Search suggestions dropdown → acrylic, see-through (was solid black) ===== */
  :has(> #searchMenuList), .headerSearch__autosuggests, .searchAutosuggests,
  .autosuggests, .header__search .autocomplete {
    background: rgba(12,12,16,0.5) !important;
    border: 1px solid rgba(255,255,255,0.10) !important; border-radius: 12px !important;
    box-shadow: 0 18px 52px rgba(0,0,0,0.55) !important;
    backdrop-filter: blur(24px) saturate(1.5) !important; -webkit-backdrop-filter: blur(24px) saturate(1.5) !important;
    overflow: hidden !important;
  }
  #searchMenuList, #searchMenuList li, #searchMenuList ul,
  #searchMenuList .lazyLoadingList__list, .autosuggests li,
  /* the newer combobox wraps the list in a SOLID rgb(18,18,18) .searchAutocomplete
     that hid our frosted glass — make it (and its list wrapper) see-through so the
     .dropdownMenu acrylic shows. */
  .dropdownMenu .searchAutocomplete, .dropdownMenu .lazyLoadingList,
  .dropdownMenu .lazyLoadingList__list,
  .dropdownMenu .combox-box-content, .dropdownMenu .searchMenu__searchFor {
    background: transparent !important;
    /* SC draws rgb(48,48,48) grey top/bottom borders + a box-shadow on these —
       those are the stray grey outlines. Remove them for a clean frosted panel. */
    border: 0 !important; box-shadow: none !important;
  }
  /* the auto-highlighted first row -> accent wash instead of SC's solid grey */
  .dropdownMenu .searchMenu__searchFor:hover,
  .dropdownMenu .searchMenu__searchFor.m-active,
  .dropdownMenu [aria-selected="true"] .searchMenu__searchFor {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    border-radius: 8px !important;
  }
  /* SoundCloud's newer "combobox" search list paints its rows with sc-link-primary
     (the RAW accent) on inner spans — unreadable when the accent is a dark colour.
     Force light, readable text across the whole list; reserve the accent for the
     row hover. Covers the "Search for …" item, query suggestions and user rows. */
  #searchMenuList a, #searchMenuList a *, #searchMenuList li, #searchMenuList span,
  #searchMenuList .sc-link-primary, #searchMenuList .searchMenu__searchForText {
    color: #e7e7ed !important; -webkit-text-fill-color: #e7e7ed !important;
  }
  #searchMenuList .searchMenu__searchForText,
  #searchMenuList .searchMenu__searchForText * {
    color: #ffffff !important; -webkit-text-fill-color: #ffffff !important; font-weight: 600 !important;
  }
  #searchMenuList .sc-link-secondary, #searchMenuList .sc-link-light,
  #searchMenuList .sc-link-secondary * {
    color: #a6a6ac !important; -webkit-text-fill-color: #a6a6ac !important;
  }
  #searchMenuList li:hover, #searchMenuList li.selected, #searchMenuList li[aria-selected="true"],
  #searchMenuList [role="option"]:hover, #searchMenuList .sc-media:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    border-radius: 8px !important;
  }
  /* the keyboard/hover selection is a DIV.autocompleteItem.selected which SC fills
     solid grey (rgb(48,48,48)) — that's the grey box left behind on mouse-off.
     Default it transparent and highlight the selected/hovered one in the accent. */
  #searchMenuList .autocompleteItem { background: transparent !important; border-radius: 8px !important; }
  #searchMenuList .autocompleteItem:hover, #searchMenuList .autocompleteItem.selected,
  #searchMenuList .autocompleteItem.m-active {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
  }
  /* keep the accent glow on the search box's own icon/border, not the text */
  #searchMenuList mark, #searchMenuList .g-highlight {
    color: var(--sc-accent, #ff5500) !important; -webkit-text-fill-color: var(--sc-accent, #ff5500) !important;
    background: transparent !important; font-weight: 700 !important;
  }

  /* ===== GO+ tier badge on covers → more visible / legible ===== */
  .tierIndicator__artwork { transform: scale(1.12) !important; z-index: 3 !important; }
  .tierIndicator__artwork svg { filter: drop-shadow(0 1px 4px rgba(0,0,0,0.9)) !important; }

  /* ===== Feed / stream track cards → subtle acrylic + flat themed action buttons ===== */
  .sound.streamContext .soundActions .sc-button, .soundList__item .soundActions .sc-button {
    background: transparent !important; border: 0 !important; box-shadow: none !important; border-radius: 8px !important;
  }
  .sound.streamContext .soundActions .sc-button:hover, .soundList__item .soundActions .sc-button:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 15%, transparent) !important;
  }

  /* ===== Denser track lists (Library / Likes) — more music, less space ===== */
  .soundList__item, .trackList__item, .soundBadgeList__item, .systemPlaylistTrackList__item {
    padding-top: 5px !important; padding-bottom: 5px !important;
    margin-bottom: 4px !important; /* keeps a gap so rows never touch when zoomed out */
    border-radius: 8px !important; transition: background .1s ease !important;
  }
  .soundList__item:hover, .trackList__item:hover { background: rgba(255,255,255,0.04) !important; }
  .soundBadge, .sound__body, .soundBadge__additionalContent { min-height: 0 !important; }
  /* Hide the bulky per-row waveform in list views so rows are compact */
  .soundList__item .waveform, .soundList__item .sound__waveform,
  .trackList__item .waveform, .compactTrackListItem .waveform { display: none !important; }
  .soundList__item .image, .trackList__item .image { border-radius: 6px !important; }

  /* No white wash on artwork hover. The real image (.image__full) fades on hover
     revealing a light placeholder behind it — so keep it fully opaque, drop the
     placeholder background + light outline, and kill any hover overlay. */
  .image__full, .sc-artwork.image__full { opacity: 1 !important; }
  [class*="sc-artwork-placeholder"], .image__lightOutline {
    background-color: transparent !important;
  }
  .image__lightOutline { box-shadow: none !important; }
  .sound__artwork:hover .image, .audibleTile__artwork:hover .image,
  .sound__coverArt:hover .image, .image:hover, .sc-artwork:hover {
    filter: none !important; opacity: 1 !important;
  }
  .image__hover, .image__hoverBox, .imageOverlay, .artwork__overlay,
  .sound__coverArt::after, .sound__coverArt::before,
  .sound__artwork:hover::after, .sound__artwork:hover::before {
    background: none !important; box-shadow: none !important; opacity: 0 !important;
  }
  /* THE actual home-card wash: SoundCloud's .playableTile__imageOverlay */
  .playableTile__imageOverlay,
  .playableTile__artwork:hover .playableTile__imageOverlay,
  .playableTile.m-overlayOpen .playableTile__imageOverlay {
    background: none !important; background-color: transparent !important;
    box-shadow: none !important; opacity: 0 !important;
  }

  /* The "Fans" leaderboard is an <iframe> (webi embedded module) — keep it, make
     it transparent so it blends (JS moves it to the bottom of the sidebar). */
  .sidebarModule__webiEmbeddedModule, .webiEmbeddedModule,
  .webiEmbeddedModuleContainer, .webiEmbeddedModuleIframe {
    background: transparent !important; background-color: transparent !important;
    border: 0 !important; box-shadow: none !important;
  }

  /* Remove the "Insights / X plays / View your Insights" nag everywhere */
  .insightsSidebarModule { display: none !important; }
  /* Same treatment for the "ON TOUR" module — it is an Artist Pro upsell, not a
     tour listing. It is also the one sidebar frame that genuinely cannot be
     themed: artist-events.soundcloud.com is a DIFFERENT ORIGIN, so
     contentDocument is null and themeFrames() can never reach it. ?theme=dark
     makes the child declare color-scheme: dark, so Chromium paints an opaque
     canvas under it (hard rule 7) and it renders as a black rectangle punched
     through the cover background. mix-blend-mode does not rescue it either —
     cross-origin frames composite on their own layer, so the black survives.
     Nothing to theme, so drop the module. */
  .sidebarModule:has(> .sidebarContent > iframe.velvetCakeIframe) {
    display: none !important;
  }
  /* Feed should be just the feed — drop the whole right sidebar there */
  html.hoq-feed .l-sidebar-right { display: none !important; }
  html.hoq-feed .l-fluid-fixed .l-fluid, html.hoq-feed .l-fluid-fixed .stream,
  html.hoq-feed .l-fluid-fixed > div:not(.l-sidebar-right) {
    width: 100% !important; max-width: 100% !important; float: none !important;
  }

  /* ---- Kill Artist Pro / upgrade / creator upsell banners ---- */
  .tierBanner, .artistProUpsell, .upsellBanner, .proUpsell,
  .g-promo, .promoBanner, .creatorSubscriptions__upsell,
  [class*="Upsell"], [class*="upsell"], [data-testid*="upsell"] { display: none !important; }

  /* Onboarding coachmarks / hint bubbles ("Tap the heart…", "OK, got it") */
  [class*="oachmark" i], [class*="ntroBubble" i], [class*="onboardingTip" i],
  .tooltip.onboarding, .g-tooltip--onboarding { display: none !important; }

  /* ---- Kill Artist Tools / Insights / creator clutter (sidebar) ---- */
  .artistTools, .g-artist-tools, .creatorSubscriptions, .artistShortcuts,
  .artistProSection, .userInsights, .insightsModule { display: none !important; }

  /* ---- Kill header promo junk (Get $15, Artist Studio, Go Pro) ---- */
  .header a[href*="refer"], .header a[href*="invite"],
  .header a[href*="/pro"], .header a[href*="artist-studio"],
  .header a[href*="artist.soundcloud"], .header a[href*="creators"],
  .header .header__proLink, .header .header__link--pro { display: none !important; }

  /* ---- Recolor any leftover SoundCloud orange to your accent ---- */
  .sc-text-orange, .g-text-orange, [class*="orange" i] {
    color: var(--sc-accent, #ff5500) !important;
  }

  /* ===== Home polish — accent section headers, matching the library's clean look ===== */
  .lazyLoadingList { margin-bottom: 26px !important; }
  .lazyLoadingList__header, .sectionHead__title,
  .soundList > .soundList__header .soundTitle__title {
    font-weight: 800 !important; letter-spacing: .2px !important; color: #fff !important;
    padding-left: 13px !important; position: relative !important;
  }
  .lazyLoadingList__header::before, .sectionHead__title::before {
    content: '' !important; position: absolute !important; left: 0 !important;
    top: 16% !important; bottom: 16% !important;
    width: 4px !important; border-radius: 3px !important;
    background: var(--sc-accent, #ff5500) !important;
  }
  /* framed home shortcut / mix modules so they read as cards like the library */
  .homeShortcutsModule__item, .mixedSelectionModule__item {
    border-radius: 14px !important;
  }

  /* Lucide (stroke) icons we inject — force outline rendering */
  svg.lucide { fill: none !important; }
  svg.lucide path, svg.lucide circle, svg.lucide line, svg.lucide rect,
  svg.lucide polyline, svg.lucide polygon { fill: none !important; }
  /* Swap SC's header notification (bell) + messages icons via CSS MASK only —
     NO DOM writes (mutating SC's React DOM tore out the header buttons). Hide the
     real svg and paint the holder div in currentColor, masked to the new shape. */
  .notificationIcon.activities > div > svg,
  .notificationIcon.messages > div > svg { display: none !important; }
  .notificationIcon.activities > div,
  .notificationIcon.messages > div {
    display: inline-block !important; width: 22px !important; height: 22px !important;
    background-color: currentColor !important;
    -webkit-mask-repeat: no-repeat !important; mask-repeat: no-repeat !important;
    -webkit-mask-position: center !important; mask-position: center !important;
    -webkit-mask-size: 22px 22px !important; mask-size: 22px 22px !important;
  }
  .notificationIcon.activities > div {
    -webkit-mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M10.268 21a2 2 0 0 0 3.464 0'/><path d='M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326'/></svg>") !important;
    mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M10.268 21a2 2 0 0 0 3.464 0'/><path d='M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326'/></svg>") !important;
  }
  /* plain bubble; the notched one (dot drawn in the notch) only when unread */
  .notificationIcon.messages > div {
    -webkit-mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z'/></svg>") !important;
    mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z'/></svg>") !important;
  }
  .notificationIcon.messages[class*='newItems__'] > div {
    -webkit-mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M12.7 3H4a2 2 0 0 0-2 2v16.286a.71.71 0 0 0 1.212.502l2.202-2.202A2 2 0 0 1 6.828 19H20a2 2 0 0 0 2-2v-4.7'/><circle cx='19' cy='6' r='3'/></svg>") !important;
    mask-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M12.7 3H4a2 2 0 0 0-2 2v16.286a.71.71 0 0 0 1.212.502l2.202-2.202A2 2 0 0 1 6.828 19H20a2 2 0 0 0 2-2v-4.7'/><circle cx='19' cy='6' r='3'/></svg>") !important;
  }

  /* Sidebar related-tracks badges: pop out in 3D on hover */
  .soundBadgeList .soundBadge, .sidebarContent .soundBadge {
    border-radius: 10px !important;
    transition: transform .16s ease, box-shadow .16s ease, background .16s ease !important;
  }
  .soundBadgeList .soundBadge:hover, .sidebarContent .soundBadge:hover {
    transform: translateY(-2px) scale(1.02) !important;
    box-shadow: none !important;
    z-index: 5 !important; position: relative !important;
  }
  /* Flatten the badge's ♥/⋯ action toolbar so it doesn't read as a box inside the
     row (the "double layer"). SoundCloud's CSS loads AFTER ours, so we need HIGHER
     specificity than their .soundActions__small.m-my-controls-active / .sc-button-selected
     rules — hence the extra class qualifiers below. */
  .soundBadge .soundBadge__additional, .soundBadge .soundBadge__actions,
  .soundBadge .soundBadge__actions .soundActions,
  .soundBadge .soundActions.soundActions__small,
  .soundBadge .soundActions.soundActions__small.m-my-controls-active,
  .soundBadge .soundBadge__actions .sc-button-toolbar,
  .soundBadge .soundBadge__actions .sc-button-group {
    background: transparent !important; background-color: transparent !important;
    background-image: none !important; /* kill the 270deg surface-color fade box */
    box-shadow: none !important; border: 0 !important;
  }
  .soundBadge .soundBadge__actions .sc-button.sc-button-secondary,
  .soundBadge .soundBadge__actions .sc-button-group .sc-button {
    background: transparent !important; background-color: transparent !important;
    border: 0 !important; box-shadow: none !important;
    border-radius: 7px !important; transition: background .12s ease, color .12s ease !important;
  }
  .soundBadge .soundBadge__actions .sc-button-group .sc-button:hover,
  .soundBadge .soundBadge__actions .sc-button-group .sc-button.sc-button-selected,
  .soundBadge .soundBadge__actions .sc-button.sc-button-more.sc-button-selected {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent) !important;
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent) !important;
    color: var(--sc-accent, #ff5500) !important;
  }
  /* Kill SoundCloud's own background box on the badge itself (the OUTER layer) —
     our pop-out is shadow-only, so the badge fill must stay transparent in every
     state (hover / m-my-controls-active). */
  .soundBadgeList .soundBadge.compact, .soundBadgeList .soundBadge.m-interactive,
  .soundBadgeList__item .soundBadge, .sidebarContent .soundBadge.compact,
  .soundBadgeList .soundBadge.compact:hover, .soundBadgeList__item:hover .soundBadge {
    background: transparent !important; background-color: transparent !important;
  }
  .soundBadgeList .soundBadge__artwork .image, .sidebarContent .soundBadge__artwork .image {
    border-radius: 9px !important; overflow: hidden !important;
  }

  /* Tags (e.g. "Dance & EDM") — themed accent pill with glow on hover */
  .sc-tag {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 12%, rgba(255,255,255,0.05)) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 30%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #e2e2e5) !important;
    border-radius: 8px !important;
    transition: background .12s ease, border-color .12s ease, color .12s ease, box-shadow .12s ease !important;
  }
  .sc-tag:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    color: #fff !important;
    box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent) !important;
  }

  /* Toggles (Reposts etc.) — accent TRACK (not SoundCloud orange); knob stays white */
  .sc-toggle.sc-toggle-active, .sc-toggle.sc-toggle-on {
    background-color: var(--sc-accent, #ff5500) !important;
    border-color: var(--sc-accent, #ff5500) !important;
    box-shadow: 0 0 8px color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent) !important;
  }
  .sc-toggle.sc-toggle-active::before, .sc-toggle.sc-toggle-on::before {
    background-color: var(--sc-accent, #ff5500) !important;
  }
  .sc-toggle.sc-toggle-active .sc-toggle-handle { background-color: #fff !important; }

  /* Discover tile carousel: snappier tile animation + slightly rounder artwork */
  .tileGallery__sliderPanelSlide .playableTile { transition: transform .12s ease !important; }
  /* carousel forward/back arrows → themed acrylic, accent glow on hover */
  .tileGallery__sliderButton {
    background: rgba(255,255,255,0.06) !important; border: 1px solid rgba(255,255,255,0.12) !important;
    color: #d6d6db !important; box-shadow: none !important; border-radius: 50% !important;
    backdrop-filter: blur(14px) saturate(1.3) !important; -webkit-backdrop-filter: blur(14px) saturate(1.3) !important;
    transition: background .15s ease, color .15s ease, border-color .15s ease, box-shadow .15s ease !important;
  }
  .tileGallery__sliderButton:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    color: #fff !important;
    box-shadow: 0 0 14px color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important;
  }
  .tileGallery__sliderButton svg { fill: currentColor !important; }
  .tileGallery .playableTile__image .image, .playableTile__image .image {
    border-radius: 12px !important; overflow: hidden !important;
  }
  /* Home "More of what you like" (+ similar) headers: a soft accent glow so the
     white text feels part of the themed/blended page instead of a harsh label
     floating over the wash. */
  .mixedSelectionModule__titleText, .mixedSelectionModule__title,
  .selectionTitle__title, .selectionTitle {
    /* dim, but tinted toward the playing song's accent so it feels themed */
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 34%, #b4b4bc) !important;
    text-shadow: 0 0 15px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent),
                 0 1px 3px rgba(0,0,0,0.5) !important;
  }
  /* the descriptive sub-header line under those titles: mute it so it recedes */
  .mixedSelectionModule__subtitle, .mixedSelectionModule__descriptionText,
  .mixedSelectionModule__subtitleText, .selectionTitle__secondary,
  .mixedSelectionModule__secondaryText {
    color: rgba(214,214,220,0.62) !important;
    text-shadow: 0 1px 3px rgba(0,0,0,0.4) !important;
  }
  /* give the existing library-style headers the same gentle glow for consistency */
  .lazyLoadingList__header, .sectionHead__title {
    text-shadow: 0 0 15px color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent),
                 0 1px 3px rgba(0,0,0,0.5) !important;
  }

  /* ===== 3D tilt on home tiles (JS sets a self-contained perspective() per tile,
     so we DON'T set transform-style:preserve-3d on the list — that created a 3D
     context that clipped the tile titles when zoomed out) ===== */
  .playableTile.hoq-tilt, .audibleTile.hoq-tilt,
  .homeShortcutsModule__item.hoq-tilt, .mixedSelectionModule__item.hoq-tilt {
    will-change: transform; position: relative !important; z-index: 20 !important;
  }

  /* ===== Track-page cover: dynamic 3D that follows the mouse (JS sets transform;
     we only ever touch transform/box-shadow so the layout can't break) ===== */
  .fullHero__artwork {
    transition: transform .12s ease, box-shadow .35s ease !important;
    transform-style: preserve-3d !important; will-change: transform;
  }
  .fullHero__artwork:hover { box-shadow: 0 26px 46px rgba(0,0,0,0.45) !important; }

  /* ===== Like state ===== */
  .sc-button-like { transition: transform .12s ease, box-shadow .12s ease, background .12s ease !important; }
  .sc-button-like:not(.sc-button-selected) { opacity: .8 !important; }
  .sc-button-like:not(.sc-button-selected):hover { opacity: 1 !important; }
  /* liked: accent heart with a soft glow (default) */
  .sc-button-like.sc-button-selected {
    color: var(--sc-accent, #ff5500) !important; fill: var(--sc-accent, #ff5500) !important;
    filter: drop-shadow(0 0 2px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent)) !important;
  }
  /* Some hearts (esp. comment likes) hard-code fill="#f50" as a presentation
     attribute on the <path>, which beats CSS fill on the button — override the
     path/svg directly so the heart follows the song accent. */
  .sc-button-like.sc-button-selected svg,
  .sc-button-like.sc-button-selected svg path,
  .sc-button-like.sc-button-selected svg * {
    fill: var(--sc-accent, #ff5500) !important;
  }
  /* strong glow ONLY on the real like TOGGLE (action bar + player bar) */
  .soundActions .sc-button-like.sc-button-selected,
  .sound__soundActions .sc-button-like.sc-button-selected,
  .listenEngagement__actions .sc-button-like.sc-button-selected,
  .playControls .sc-button-like.sc-button-selected,
  .playbackSoundBadge__like.sc-button-selected {
    filter: drop-shadow(0 0 6px var(--sc-accent, #ff5500))
            drop-shadow(0 0 2px var(--sc-accent, #ff5500)) !important;
  }
  /* engagement STAT counts (10.7K / 479 / 20): just color, NEVER a glow/box
     (that double-glow on the count was the bugged red box) */
  .sc-ministats .sc-button-like, [class*="ministat" i] .sc-button-like,
  .listenEngagement__stats .sc-button-like, .soundStats .sc-button-like,
  .sound__footer .sc-ministats, .sound__footer .sc-ministats * {
    filter: none !important; box-shadow: none !important;
    background: transparent !important; border: 0 !important;
  }
  /* tiles: minimal glow */
  .playableTile .sc-button-like.sc-button-selected,
  .audibleTile .sc-button-like.sc-button-selected,
  .sound__coverArt .sc-button-like.sc-button-selected,
  .mixedSelectionModule__item .sc-button-like.sc-button-selected,
  .homeShortcutsModule__item .sc-button-like.sc-button-selected {
    filter: drop-shadow(0 0 1.5px color-mix(in srgb, var(--sc-accent, #ff5500) 40%, transparent)) !important;
  }
  /* Action toolbar (Repost / Share / Copy / Add / More) — flat + clean, accent hover */
  .soundActions .sc-button, .sound__soundActions .sc-button, .listenEngagement__actions .sc-button {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    border-radius: 8px !important; transition: background .12s ease, filter .12s ease !important;
  }
  .soundActions .sc-button:hover, .sound__soundActions .sc-button:hover,
  .listenEngagement__actions .sc-button:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 15%, transparent) !important;
  }

  /* ===== Track-row hover actions (heart / repost / "...") — no dark box, flat ===== */
  .soundActions__small, .soundActions__medium, .trackItem__actions, .trackItem__additional,
  .soundBadge__actions, .compactTrackListItem__additional,
  .sound__soundActions .sc-button-toolbar, .trackItem__actions .sc-button-group {
    background: transparent !important; box-shadow: none !important; border: 0 !important;
  }
  .soundActions__small .sc-button, .soundActions__medium .sc-button,
  .trackItem__actions .sc-button, .soundBadge__actions .sc-button {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    border-radius: 7px !important; transition: background .12s ease !important;
  }
  .soundActions__small .sc-button:hover, .soundActions__medium .sc-button:hover,
  .trackItem__actions .sc-button:hover, .soundBadge__actions .sc-button:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 15%, transparent) !important;
  }

  /* ===== Comments: like button (was a black box) + "Write a comment" bar ===== */
  .commentsList .sc-button-like, .commentItem .sc-button-like, .comment .sc-button-like,
  .commentActions .sc-button, .commentItem__actions .sc-button, .comment__actions .sc-button {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    border-radius: 8px !important;
  }
  .commentsList .sc-button-like:hover, .commentItem .sc-button-like:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 14%, transparent) !important;
  }
  /* Write-a-comment box → match the app. Only the INPUT gets the box; the form
     wrapper stays transparent (styling both = the double layer). */
  .commentForm, .addCommentForm, .commentForm__inner { background: transparent !important; border: 0 !important; box-shadow: none !important; }
  .commentForm__input, .comment__input, .commentInput,
  .commentForm .sc-input, .commentForm textarea,
  .commentForm input[type="text"], .commentForm [contenteditable] {
    background: rgba(255,255,255,0.05) !important;
    border: 1px solid rgba(255,255,255,0.08) !important;
    border-radius: 10px !important; color: #e4e4e6 !important; box-shadow: none !important;
  }
  .commentForm__input:focus, .commentForm .sc-input:focus,
  .commentForm textarea:focus, .commentForm [contenteditable]:focus {
    border-color: var(--sc-accent, #ff5500) !important; outline: none !important;
  }

  /* ===== Clean song-row hover — subtle accent wash + soft glow (not flat black) ===== */
  .soundList__item:hover, .trackList__item:hover, .searchList__item:hover,
  .soundBadgeList__item:hover, .systemPlaylistTrackList__item:hover,
  .trackItem:hover, .queueItemView:hover, .listenNetworkItem:hover,
  .compactTrackListItem:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 8%, rgba(255,255,255,0.02)) !important;
    border-radius: 10px !important;
    box-shadow: none !important;
    transition: background .14s ease !important;
  }
  /* kill SoundCloud's own darker hover layer underneath so ours is the only one */
  .trackList__item:hover .trackItem, .systemPlaylistTrackList__item:hover .trackItem,
  .soundList__item:hover > .sound, .trackList__item:hover > * {
    background: transparent !important;
  }

  /* ===== Frosted "acrylic" header popovers ("..." menu, Notifications, DMs) =====
     Everything lives inside .dropdownMenu; give THAT the single glass pane and
     make SoundCloud's inner solid wrappers transparent so it isn't double-layered. */
  .dropdownMenu {
    background: rgba(12,12,16,0.42) !important;
    border: 1px solid rgba(255,255,255,0.10) !important;
    border-radius: 14px !important;
    box-shadow: 0 18px 52px rgba(0,0,0,0.5) !important;
    backdrop-filter: blur(24px) saturate(1.5) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.5) !important;
    overflow: hidden !important;
  }
  /* clear the inner solid wrappers SoundCloud paints (the "double layer") */
  .dropdownMenu > *, .dropdownMenu .dropdownContent, .dropdownMenu .dropdownContent__container,
  .dropdownMenu .dropdownContent__header, .dropdownMenu .dropdownContent__list,
  .dropdownMenu .moreActions, .dropdownMenu .moreActions__list {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important;
  }
  /* Pop-ups that show on hover: the label on an icon button (#303030 until now) and
     the artist card on the small pictures, e.g. a profile's followers (#121212). The
     newer pages' versions are in MUI_CSS. */
  .tooltip:not(.onboarding), .dialog.sc-border-box {
    background: rgba(14,14,18,0.72) !important; color: #ececf0 !important;
    backdrop-filter: blur(24px) saturate(1.4) !important; -webkit-backdrop-filter: blur(24px) saturate(1.4) !important;
    border: 1px solid rgba(255,255,255,0.10) !important;
  }
  .tooltip:not(.onboarding) { border-radius: 9px !important; box-shadow: 0 10px 30px rgba(0,0,0,0.45) !important; }
  .tooltip:not(.onboarding) .tooltip__content { color: #ececf0 !important; }
  .tooltip:not(.onboarding) .tooltip__arrow, .dialog.sc-border-box .dialog__arrow { display: none !important; }
  .dialog.sc-border-box {
    border-radius: 16px !important; box-shadow: 0 18px 50px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.06) !important; }
  .dialog.sc-border-box .sc-button-follow {
    height: 32px !important; border-radius: 9px !important;
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
    box-shadow: 0 0 14px color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff) !important; }
  .dialog.sc-border-box .sc-button-follow:hover { background: color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent) !important; }
  .dialog.sc-border-box .sc-button-follow.sc-button-selected {
    background: transparent !important; border-color: rgba(255,255,255,0.10) !important; box-shadow: none !important; color: #ececf0 !important; }
  html.hoq-no-frost .tooltip:not(.onboarding), html.hoq-no-frost .dialog.sc-border-box,
  html.hoq-lowend .tooltip:not(.onboarding), html.hoq-lowend .dialog.sc-border-box {
    background: rgba(16,16,20,0.98) !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
  /* the artist bar that slides in on a profile: one pane of glass, not a black slab on it */
  .dropbar .userDropbar { background: transparent !important; border-color: transparent !important; }
  .dropbar.m-active > .dropbar__content:has(> .userDropbar) { background: transparent !important; border-color: transparent !important;
    box-shadow: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
  /* When a dropdownMenu wraps a .linkMenu (comment-sort AND the Library
     "All / Created / Liked" filter), let the .linkMenu be the SINGLE acrylic pane
     — make the outer shell + its scrollable wrappers transparent (no double glass). */
  .dropdownMenu:has(.linkMenu) {
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important; overflow: visible !important;
  }
  .linkMenu .g-scrollable, .linkMenu .g-scrollable-inner, .linkMenu__scrollable {
    background: transparent !important; border: 0 !important;
  }
  /* No scrollbars in these panels (wheel still scrolls) */
  .dropdownMenu, .dropdownMenu * { scrollbar-width: none !important; -ms-overflow-style: none !important; }
  .dropdownMenu::-webkit-scrollbar, .dropdownMenu *::-webkit-scrollbar {
    width: 0 !important; height: 0 !important; display: none !important;
  }
  /* Style ONLY the action-menu rows (Repost / Share / Add to Playlist…). Those
     dropdowns have no .dropdownContent, unlike Notifications/DMs — so this leaves
     the notification + message layouts completely alone. */
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) .sc-button,
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) button,
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) a[role="menuitem"] {
    display: flex !important; align-items: center !important; gap: 10px !important;
    width: 100% !important; justify-content: flex-start !important; text-align: left !important;
    background: transparent !important; border: 0 !important; box-shadow: none !important;
    border-radius: 8px !important; color: #d4d4d7 !important; font-weight: 600 !important;
    padding: 8px 11px !important; transition: background .12s ease, color .12s ease !important;
  }
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) .sc-button:hover,
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) button:hover,
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) a[role="menuitem"]:hover {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important;
  }
  .dropdownMenu:not(:has(.dropdownContent, .dropdownContent__container)) .sc-button:hover * { color: #fff !important; }

  /* ===== Notifications / Messages popovers: same family as the other menus =====
     avatar | who + what + when | action (follow pill or the track's artwork) */
  .dropdownMenu:has(.dropdownContent__container) {
    background: rgba(12,12,16,0.82) !important; border: 1px solid rgba(255,255,255,0.09) !important;
    border-radius: 14px !important; box-shadow: 0 18px 52px rgba(0,0,0,0.55) !important;
  }
  .dropdownContent__container { padding: 6px !important; }
  /* SoundCloud sizes its scroll wrapper wider than the box to tuck a scrollbar
     away; scrollbars are hidden here, so that extra width just pushed the right
     edge (the Follow back pill) out of the frame. Pin everything to the box. */
  .dropdownMenu:has(.dropdownContent__container) .g-scrollable, .dropdownMenu:has(.dropdownContent__container) .g-scrollable-inner,
  .dropdownMenu:has(.dropdownContent__container) [class*="__scrollable"] {
    width: auto !important; max-width: 100% !important; margin-right: 0 !important; padding-right: 0 !important;
    box-sizing: border-box !important; overflow-x: hidden !important; }
  .dropdownMenu .dropdownContent, .dropdownMenu .dropdownContent__container, .dropdownMenu .dropdownContent__list,
  .dropdownMenu .dropdownContent__listItem { max-width: 100% !important; box-sizing: border-box !important; }
  .dropdownContent__header { display: flex !important; align-items: center !important; justify-content: space-between !important;
    padding: 6px 8px 10px !important; border: 0 !important; }
  .dropdownContent__header h2 { font-size: 13px !important; font-weight: 600 !important; color: #ececf1 !important; letter-spacing: 0 !important; margin: 0 !important; }
  .dropdownContent__headerButton { font-size: 12px !important; font-weight: 500 !important; color: #8e8e99 !important; text-decoration: none !important; }
  .dropdownContent__headerButton:hover { color: #fff !important; }
  .dropdownContent__list { margin: 0 !important; padding: 0 !important; }
  .dropdownContent__listItem { margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; }
  .dropdownContent__listItem + .dropdownContent__listItem { margin-top: 2px !important; }
  .notificationBadge__linkContainer { position: relative !important; border-radius: 10px !important; transition: background .12s ease !important; }
  .notificationBadge__linkContainer:hover { background: rgba(255,255,255,0.06) !important; }
  .notificationBadge, .notificationBadge.m-small { background: transparent !important; border: 0 !important; padding: 8px !important; margin: 0 !important;
    width: auto !important; max-width: 100% !important; box-sizing: border-box !important; }
  .notificationBadge__linkContainer, .notificationBadge__row { max-width: 100% !important; box-sizing: border-box !important; }
  .notificationBadge__row { display: flex !important; align-items: center !important; gap: 11px !important; width: 100% !important; }
  .notificationBadge__side { flex: none !important; position: relative !important; z-index: 2 !important; margin: 0 !important; padding: 0 !important; }
  .notificationBadge__side:last-child { margin-left: auto !important; }
  .notificationBadge__main { flex: 1 1 auto !important; min-width: 0 !important; display: flex !important; flex-direction: column !important; gap: 2px !important;
    font-size: 12.5px !important; line-height: 1.35 !important; color: #a6a6b0 !important; }
  .notificationBadge__main .sc-text-secondary { color: #a6a6b0 !important; }
  .notificationBadge__username { font-size: 12.5px !important; font-weight: 600 !important; color: #f0f0f4 !important; margin: 0 4px 0 0 !important; }
  /* the global gradient-text link rule (.sc-text-primary / .sc-link-primary) turns
     names into a muddy cover gradient here: plain solid text in these popovers */
  .dropdownMenu .sc-text-primary, .dropdownMenu .sc-link-primary, .dropdownMenu .notificationBadge__username {
    background: none !important; -webkit-background-clip: border-box !important; background-clip: border-box !important;
    -webkit-text-fill-color: currentColor !important; }
  .dropdownMenu .notificationBadge__username { color: #f0f0f4 !important; }
  .notificationBadge__main .sc-text-h5 { font-size: inherit !important; }
  .notificationBadge .userAvatarBadge__imageContainer, .notificationBadge .userAvatarBadge__image {
    width: 36px !important; height: 36px !important; border-radius: 50% !important; }
  .notificationBadge .activityBadge__artwork { display: block !important; width: 36px !important; height: 36px !important;
    border-radius: 7px !important; background-size: cover !important; }
  .activityBadge__timeIndicator { display: inline-flex !important; align-items: center !important; gap: 4px !important;
    font-size: 11px !important; color: #7d7d88 !important; padding: 0 !important; }
  .activityBadge__icon { width: 11px !important; height: 11px !important; opacity: .8 !important; }
  /* follow pill: "Follow back" = accent tint, "Following" = quiet */
  .notificationBadge .sc-button-follow { height: 26px !important; min-width: 0 !important; padding: 0 11px !important; border-radius: 99px !important;
    font-size: 11.5px !important; font-weight: 600 !important; box-shadow: none !important; border: 0 !important;
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 24%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #fff) !important; }
  .notificationBadge .sc-button-follow:hover { background: color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important; }
  .notificationBadge .sc-button-follow.sc-button-selected { background: rgba(255,255,255,0.07) !important; color: #a6a6b0 !important; }
  .notificationBadge .sc-button-follow.sc-button-selected:hover { background: rgba(255,90,70,0.12) !important; color: #ff8a7a !important; }
  .dropdownContent__footerLink { display: block !important; margin: 6px 0 0 !important; padding: 10px 8px 6px !important; text-align: center !important;
    border-top: 1px solid rgba(255,255,255,0.07) !important; font-size: 12px !important; font-weight: 500 !important;
    color: #a6a6b0 !important; text-decoration: none !important; }
  .dropdownContent__footerLink:hover { color: #fff !important; }

  /* ===== Header "..." menu (.moreMenu): same look as the EQ / output menus ===== */
  .dropdownMenu:has(.moreMenu) {
    background: rgba(12,12,16,0.78) !important; border: 1px solid rgba(255,255,255,0.09) !important;
    border-radius: 14px !important; box-shadow: 0 18px 52px rgba(0,0,0,0.55) !important;
    /* never taller than the window: scroll instead of running off the bottom */
    max-height: calc(100vh - 64px) !important; overflow-y: auto !important; overflow-x: hidden !important; overscroll-behavior: contain;
  }
  .moreMenu, .moreMenu.m-light { width: 220px !important; padding: 6px !important; box-sizing: border-box !important;
    background: transparent !important; border: 0 !important; box-shadow: none !important; }
  .moreMenu .headerMenu__list { margin: 0 !important; padding: 0 !important; border: 0 !important; }
  .moreMenu .headerMenu__list + .headerMenu__list { margin-top: 4px !important; padding-top: 4px !important;
    border-top: 1px solid rgba(255,255,255,0.07) !important; }
  .moreMenu .headerMenu__link, .moreMenu .moreMenu__link {
    display: flex !important; align-items: center !important; height: 30px !important; padding: 0 10px !important;
    border: 0 !important; border-radius: 8px !important; background: transparent !important; box-shadow: none !important;
    color: #d6d6de !important; font-size: 13px !important; font-weight: 500 !important; text-decoration: none !important;
    transition: background .12s ease, color .12s ease !important;
  }
  .moreMenu .headerMenu__link:hover, .moreMenu .moreMenu__link:hover, .moreMenu .headerMenu__link:focus-visible {
    background: rgba(255,255,255,0.07) !important; color: #fff !important;
  }
  /* Go+ upsell: a quiet accent line, not a shout */
  .moreMenu .moreMenu__link.m-highlight { color: color-mix(in srgb, var(--sc-accent, #ff5500) 65%, #fff) !important; }
  .moreMenu .moreMenu__link.m-highlight:hover { background: color-mix(in srgb, var(--sc-accent, #ff5500) 14%, transparent) !important; }
  /* Sign out: muted, warns on hover */
  .moreMenu a[href="/logout"] { color: #9a9aa6 !important; }
  .moreMenu a[href="/logout"]:hover { color: #ff8a7a !important; background: rgba(255,90,70,0.10) !important; }

  /* ===== Comment-sort dropdown (.linkMenu: Newest / Oldest / Track Time) =====
     Same acrylic glass as the header popovers (.dropdownMenu) — low-alpha fill so
     the frost actually shows, slim rows. */
  /* The popover wrapper SoundCloud renders AROUND .linkMenu is solid — clear it
     (and any solid ancestor between it and the page) so the glass pane can
     actually frost the content behind it instead of blurring a solid slab. */
  :has(> .linkMenu) {
    background: transparent !important; background-color: transparent !important;
    box-shadow: none !important; border: 0 !important; backdrop-filter: none !important;
  }
  .linkMenu {
    /* light-topped gradient so it reads as glass even over dark comment area */
    background: linear-gradient(180deg, rgba(46,46,54,0.5) 0%, rgba(18,18,24,0.42) 100%) !important;
    border: 1px solid rgba(255,255,255,0.12) !important;
    border-radius: 14px !important;
    box-shadow: 0 18px 52px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.10) !important;
    backdrop-filter: blur(24px) saturate(1.5) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.5) !important;
    overflow: hidden !important;
    padding: 5px !important;
  }
  /* clear any solid inner wrappers so the single glass pane shows through */
  .linkMenu > *, .linkMenu__list, .linkMenu__group, .linkMenu__item {
    background: transparent !important; border: 0 !important;
    margin: 0 !important; padding: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important;
  }
  /* Rounded, inset pills — the fill lives on the link, not the full-width row, so
     it doesn't bleed to the menu edges as a hard rectangle. Slim padding. */
  .linkMenu__link {
    display: block !important; border-radius: 8px !important;
    padding: 6px 12px !important; margin: 1px 0 !important;
    color: #d4d4d7 !important; font-weight: 600 !important; min-height: 0 !important;
    transition: background .12s ease, color .12s ease !important;
  }
  .linkMenu__item:hover .linkMenu__link {
    background: rgba(255,255,255,0.08) !important; color: #fff !important;
  }
  .linkMenu__activeItem .linkMenu__link {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important;
  }
  /* The "Sorted by: Newest" button that opens the menu — transparent + accent
     glow so it matches the themed dropdown instead of SC's grey pill. */
  .commentsList__sortSelect .select__dropdownButton,
  .commentsList__sortSelect .sc-button-dropdown {
    background: transparent !important; background-color: transparent !important;
    border: 1px solid rgba(255,255,255,0.12) !important; border-radius: 10px !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 30%, #d6d6db) !important;
    box-shadow: none !important;
    text-shadow: 0 0 10px color-mix(in srgb, var(--sc-accent, #ff5500) 35%, transparent) !important;
    transition: border-color .15s ease, box-shadow .15s ease, color .15s ease !important;
  }
  .commentsList__sortSelect .select__dropdownButton:hover,
  .commentsList__sortSelect .sc-button-dropdown:hover {
    color: #fff !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    box-shadow: 0 0 15px color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important;
  }
  .commentsList__sortSelect .select__dropdownButton svg { fill: currentColor !important; }
  /* Profile header: SoundCloud prints the name / city on hard black boxes over
     the banner. Drop the boxes; a soft shadow keeps them readable on any banner. */
  .profileHeaderInfo [class*="g-type-shrinkwrap"] {
    background: none !important; background-color: transparent !important; padding-left: 0 !important; padding-right: 0 !important;
    text-shadow: 0 1px 2px rgba(0,0,0,.7), 0 2px 14px rgba(0,0,0,.55) !important; }
  .profileHeaderInfo__userName { color: #fff !important; -webkit-text-fill-color: #fff !important; }
  .profileHeaderInfo__additional[class*="g-type-shrinkwrap"] { color: rgba(255,255,255,.82) !important; -webkit-text-fill-color: currentColor !important; }
  .profileHeaderInfo__content br { display: none; }
  .profileHeaderInfo__content > h3 { display: block !important; margin-top: 4px !important; }
  /* Notifications page filter ("All notifications ▾"): a quiet pill, same
     family as the menus it opens */
  .activitiesFilterSelect__button.sc-button {
    display: inline-flex !important; align-items: center !important; gap: 6px !important;
    height: 32px !important; padding: 0 10px 0 13px !important; margin-right: 8px !important;
    background: rgba(255,255,255,0.05) !important; border: 1px solid rgba(255,255,255,0.09) !important;
    border-radius: 99px !important; box-shadow: none !important; text-shadow: none !important;
    color: #e4e4ea !important; font-size: 13px !important; font-weight: 600 !important; line-height: 1 !important; letter-spacing: 0 !important;
    -webkit-text-fill-color: currentColor !important; transition: background .12s ease, border-color .12s ease !important;
  }
  .activitiesFilterSelect__button.sc-button:hover, .activitiesFilterSelect__button.sc-button[aria-expanded="true"] {
    background: rgba(255,255,255,0.09) !important; border-color: rgba(255,255,255,0.16) !important; color: #fff !important; }
  .activitiesFilterSelect__button svg { width: 14px !important; height: 14px !important; padding: 0 !important; margin: 0 !important;
    opacity: .65; transition: transform .15s ease, opacity .12s ease; }
  .activitiesFilterSelect__button:hover svg { opacity: 1; }
  .activitiesFilterSelect__button[aria-expanded="true"] svg { transform: rotate(180deg); }

  /* ===== Modals incl. the Share popup — acrylic glass ===== */
  .modal__modal, .g-modal, .shareSheet, .sharePanel, .share__inner,
  [class*="shareModal" i], [class*="ShareModal"], .modal[aria-modal] > div {
    background: rgba(14,14,18,0.72) !important;
    border: 1px solid rgba(255,255,255,0.10) !important;
    border-radius: 16px !important;
    box-shadow: 0 26px 74px rgba(0,0,0,0.62) !important;
    backdrop-filter: blur(24px) saturate(1.45) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.45) !important;
  }
  /* ...one sheet of it: the share panel sits inside SoundCloud's dialog box, and both
     were dressed, so Share showed a box in a box with its content against the edge. */
  .modal__modal :is(.g-modal, .shareSheet, .sharePanel, .share__inner, [class*="shareModal" i]) {
    background: transparent !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }
  /* New playlist, "Add some from your likes": SoundCloud fades long titles out under the
     button with a strip of its flat black, a smudge on glass. Titles stop before it. */
  .createPlaylistSuggestion__addContainer { background: none !important; }
  .createPlaylistSuggestion .soundBadge { max-width: calc(100% - 136px) !important; }
  /* dim + blur the page behind the modal */
  .modal__background, .modalBackground, .g-modal-overlay, .modal__overlay {
    background: rgba(0,0,0,0.5) !important;
    backdrop-filter: blur(5px) !important; -webkit-backdrop-filter: blur(5px) !important;
  }
  /* SoundCloud's own dialog backdrop ("whiteout") is 40% white in its dark set too:
     a pale haze over the whole page. Dimmed only, no blur: the dialog sits inside it,
     and a blur here would take the page away from the dialog's own glass. */
  .modal.modalWhiteout { background: rgba(0,0,0,0.55) !important; }

  /* ===== Header, right side: one tidy grouped row =====
     Upload | output · EQ · mini | notifications · messages · more | avatar.
     .header__userNav becomes display:contents so its buttons line up (and
     reorder) with ours in the one flex row; the avatar goes last. */
  .header__right { display: flex !important; align-items: center !important; gap: 2px !important; }
  .header__userNav { display: contents !important; }
  .header__soundInput, .header__upload { order: 1; margin-right: 10px !important; }
  #hoq-out-btn { order: 2; } #hoq-eq-btn { order: 3; } #hoq-mini-btn, #hoq-upd-btn { order: 4; }
  /* Check for updates: spins while it looks, dotted once an update is ready */
  @keyframes hoq-upd-spin { to { transform: rotate(360deg); } }
  .header #hoq-upd-btn.is-busy svg { animation: hoq-upd-spin .9s linear infinite; }
  .header #hoq-upd-btn.has-upd::after { content: ''; position: absolute; top: 6px; right: 6px; width: 7px; height: 7px;
    border-radius: 50%; background: var(--sc-accent, #ff5500); box-shadow: 0 0 0 2px rgba(13,13,16,.9); }
  .header__loginMenu { order: 5; margin-left: 8px !important; }
  .header__userNavActivitiesButton { order: 6; } .header__userNavMessagesButton { order: 7; }
  .header__right > .header__navMenu { order: 8; margin: 0 !important; }
  .header__userNavUsernameButton { order: 9; }
  .header__right > .header__navMenu li { display: flex !important; }
  /* every icon button: same size, same grey, soft hover tile, no glow */
  .header #hoq-out-btn, .header .hoq-hdr-icon, .header .header__userNavActivitiesButton,
  .header .header__userNavMessagesButton, .header .header__moreButton {
    position: relative !important; display: inline-flex !important; align-items: center !important; justify-content: center !important;
    width: 34px !important; height: 34px !important; margin: 0 !important; padding: 0 !important; border: 0 !important;
    border-radius: 10px !important; background: transparent !important; box-shadow: none !important; filter: none !important;
    color: #a6a6b0 !important; transition: background .12s ease, color .12s ease !important; }
  .header #hoq-out-btn:hover, .header .hoq-hdr-icon:hover, .header .header__userNavActivitiesButton:hover,
  .header .header__userNavMessagesButton:hover, .header .header__moreButton:hover {
    background: rgba(255,255,255,0.08) !important; color: #fff !important; filter: none !important; }
  .header #hoq-out-btn svg, .header .hoq-hdr-icon svg { width: 19px !important; height: 19px !important; }
  .header .header__userNavActivitiesButton svg, .header .header__userNavMessagesButton svg { width: 21px !important; height: 21px !important; }
  .header .header__moreButton svg { width: 17px !important; height: 17px !important; }
  .header .header__userNavActivitiesButton *, .header .header__userNavMessagesButton *, .header .header__moreButton * { color: inherit !important; }
  .header .notificationIcon, .header .header__moreButtonIcon { display: flex !important; align-items: center !important; justify-content: center !important; position: relative !important; }
  /* "on" (output pinned / effects active): a small accent dot, not a whole orange icon */
  .header #hoq-out-btn.on, .header .hoq-hdr-icon.on { color: #a6a6b0 !important; }
  .header #hoq-out-btn.on:hover, .header .hoq-hdr-icon.on:hover { color: #fff !important; }
  .header #hoq-out-btn.on::after, .header .hoq-hdr-icon.on::after { content: ''; position: absolute; top: 6px; right: 6px; width: 6px; height: 6px;
    border-radius: 50%; background: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, #fff); box-shadow: 0 0 0 2px rgba(10,10,14,0.55); }
  /* unread badge: the same small dot, in the same spot */
  /* the glyph box is exactly 22x22, so the dot can sit on a known spot: in the
     message bubble's notch (circle at 19,6 of 24), on the bell's top-right */
  .header .notificationIcon { width: 22px !important; height: 22px !important; }
  .header .notificationIcon__badge { position: absolute !important; margin: 0 !important; padding: 0 !important; line-height: 0 !important; right: auto !important; bottom: auto !important; }
  .header .notificationIcon.messages .notificationIcon__badge { left: 13.4px !important; top: 1.5px !important; }
  .header .notificationIcon.activities .notificationIcon__badge { left: 13px !important; top: 0 !important; }
  .header .notificationIcon__badge .newItemBadge { display: none !important; }
  .header .notificationIcon[class*='newItems__'] .newItemBadge, .header .newItemBadge[class*='newItems__'] {
    display: block !important; position: static !important; margin: 0 !important; width: 8px !important; height: 8px !important; min-width: 0 !important; padding: 0 !important;
    border-radius: 50% !important; background: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, #fff) !important;
    box-shadow: 0 0 0 2px rgba(10,10,14,0.55) !important; font-size: 0 !important; }
  /* group dividers */
  .header #hoq-out-btn { margin-left: 2px !important; }
  .header .header__userNavActivitiesButton { margin-left: 13px !important; }
  .header .header__userNavActivitiesButton::before, .header .header__userNavUsernameButton::before {
    content: ''; position: absolute; left: -8px; top: 9px; bottom: 9px; width: 1px; background: rgba(255,255,255,0.12); }
  /* avatar last: small pill with a quiet chevron */
  .header .header__userNavUsernameButton { position: relative !important; display: inline-flex !important; align-items: center !important; gap: 3px !important;
    height: 34px !important; margin: 0 0 0 13px !important; padding: 0 6px 0 4px !important; border-radius: 99px !important;
    background: transparent !important; transition: background .12s ease !important; }
  .header .header__userNavUsernameButton:hover { background: rgba(255,255,255,0.08) !important; }
  .header .header__userNavAvatar, .header .header__userNavAvatar .sc-artwork {
    width: 26px !important; height: 26px !important; border-radius: 50% !important;
    box-shadow: 0 0 0 1px rgba(255,255,255,0.16) !important; filter: none !important; }
  .header .header__userNavUsernameButtonIcon { margin: 0 !important; color: #8e8e99 !important; display: flex !important; }
  .header .header__userNavUsernameButtonIcon svg { width: 12px !important; height: 12px !important; }
  .header .header__userNavUsernameButtonIcon, .header .header__userNavUsernameButtonIcon > div { display: flex !important; align-items: center !important; height: 34px !important; margin: 0 !important; padding: 0 !important; }
  .header .header__userNavUsernameButtonIcon svg { display: block !important; }
  /* ===== SoundCloud's little notices ("… was saved to your Library") =====
     Same card as the app's own toasts: bottom-right above the player, cover,
     title, a muted line; the × shows on hover. */
  #gritter-notice-wrapper { position: fixed !important; top: auto !important; left: auto !important;
    right: 18px !important; bottom: 96px !important; width: 330px !important; z-index: 2147483500 !important; }
  .gritter-item-wrapper { position: relative !important; margin: 8px 0 0 !important; background: none !important;
    display: block !important; width: auto !important; padding: 0 !important; border: 0 !important; box-shadow: none !important; border-radius: 0 !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    animation: hoqGritIn .32s cubic-bezier(.2,.9,.3,1) both; }
  @keyframes hoqGritIn { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
  .gritter-top, .gritter-bottom { display: none !important; }
  .gritter-item { display: flex !important; align-items: center !important; gap: 12px !important; margin: 0 !important;
    padding: 10px 34px 10px 10px !important; border-radius: 14px !important; min-height: 0 !important;
    background: rgba(20,20,24,0.78) !important; border: 1px solid rgba(255,255,255,0.12) !important;
    box-shadow: 0 12px 40px rgba(0,0,0,0.5) !important; color: #fff !important;
    backdrop-filter: blur(22px) saturate(1.6) !important; -webkit-backdrop-filter: blur(22px) saturate(1.6) !important;
    font: 500 13px/1.35 Inter,-apple-system,Arial,sans-serif !important; }
  .gritter-item > div[style*="clear"] { display: none !important; }
  .gritter-image { float: none !important; flex: none !important; width: 40px !important; height: 40px !important; margin: 0 !important;
    border-radius: 8px !important; object-fit: cover !important; box-shadow: 0 2px 8px rgba(0,0,0,0.35) !important; }
  .gritter-with-image, .gritter-without-image { float: none !important; flex: 1 1 auto !important; min-width: 0 !important; width: auto !important;
    display: flex !important; flex-direction: column !important; gap: 1px !important; padding: 0 !important; margin: 0 !important; }
  .gritter-item p { margin: 0 !important; padding: 0 !important; }
  .gritter-item p:empty { display: none !important; }
  .gritter-title { display: block !important; margin: 0 !important; padding: 0 !important; color: #fff !important; text-shadow: none !important;
    font: 600 13px/1.3 Inter,-apple-system,Arial,sans-serif !important; white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important; }
  .gritter-item .sc-text-secondary { color: #a6a6b0 !important; font-size: 12px !important; }
  .gritter-item a.sc-link-primary { background: none !important; -webkit-background-clip: border-box !important; background-clip: border-box !important;
    -webkit-text-fill-color: currentColor !important; color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #fff) !important; font-weight: 600 !important; }
  .gritter-item a.sc-link-primary:hover { text-decoration: underline !important; }
  .gritter-close { display: flex !important; align-items: center !important; justify-content: center !important;
    position: absolute !important; top: 50% !important; right: 8px !important; left: auto !important; width: 22px !important; height: 22px !important;
    margin: -11px 0 0 !important; border-radius: 50% !important; background: transparent !important; color: #8e8e99 !important;
    opacity: 0 !important; transition: opacity .12s ease, background .12s ease !important; text-indent: 0 !important; }
  .gritter-item-wrapper:hover .gritter-close { opacity: 1 !important; }
  .gritter-close:hover { background: rgba(255,255,255,0.1) !important; color: #fff !important; }
  .gritter-close svg { width: 11px !important; height: 11px !important; }
  /* "Go to playlist" under the Discover / made-for-you rows: slim pill + arrow */
  .selectionModulePlaylistLink .sc-button {
    display: inline-flex !important; align-items: center !important; gap: 7px !important;
    height: 30px !important; padding: 0 12px 0 14px !important; margin: 0 !important; border-radius: 99px !important;
    border: 1px solid rgba(255,255,255,0.12) !important; background: rgba(255,255,255,0.05) !important;
    color: #e4e4ea !important; -webkit-text-fill-color: currentColor !important; box-shadow: none !important; text-shadow: none !important;
    font: 600 12.5px/1 Inter,-apple-system,Arial,sans-serif !important; letter-spacing: 0 !important; white-space: nowrap !important;
    transition: background .14s ease, border-color .14s ease, color .14s ease !important; }
  .selectionModulePlaylistLink .sc-button::after {
    content: ''; width: 12px; height: 12px; flex: none; background: currentColor; opacity: .75;
    -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12h14M13 6l6 6-6 6'/%3E%3C/svg%3E") center / contain no-repeat;
            mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12h14M13 6l6 6-6 6'/%3E%3C/svg%3E") center / contain no-repeat;
    transition: transform .16s ease, opacity .14s ease; }
  .selectionModulePlaylistLink .sc-button:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 20%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important; color: #fff !important; }
  .selectionModulePlaylistLink .sc-button:hover::after { transform: translateX(2px); opacity: 1; }
  /* ===== Player bar: cleaned up =====
     Times, volume and the song text are quiet (no orange paint); the play
     button carries the accent on its own; the right-side actions are even
     tiles with a hover, like the header. */
  .playControls .playbackTimeline__timePassed, .playControls .playbackTimeline__duration,
  .playControls .playbackTimeline__timePassed *, .playControls .playbackTimeline__duration * {
    background: none !important; -webkit-background-clip: border-box !important; background-clip: border-box !important;
    -webkit-text-fill-color: currentColor !important; color: #8e8e99 !important; border-color: transparent !important;
    font-family: Inter,-apple-system,Arial,sans-serif !important; font-size: 11.5px !important; font-weight: 500 !important; font-variant-numeric: tabular-nums !important; }
  .playControls .playbackTimeline__timePassed span[aria-hidden], .playControls .playbackTimeline__timePassed > span:last-child { color: #c9c9d2 !important; }
  .playControls .volume__button, .playControls .volume__button * { color: #a6a6b0 !important; fill: currentColor !important; background: transparent !important; border-color: transparent !important; }
  .playControls .volume__button:hover, .playControls .volume__button:hover * { color: #fff !important; }
  .playControls .hoq-vol-pct { color: #8e8e99 !important; font: 500 11px Inter,-apple-system,Arial,sans-serif !important; font-variant-numeric: tabular-nums !important; }
  .playControls .playControls__play { border-radius: 10px !important; box-shadow: none !important; color: #fff !important;
    background-color: var(--sc-accent, #ff5500) !important; transition: filter .12s ease, transform .1s ease !important; }
  .playControls .playControls__play:hover { filter: brightness(1.1) !important; }
  .playControls .playControls__play:active { transform: scale(.95) !important; }
  .playControls .playControls__play svg { color: #fff !important; fill: #fff !important; }
  .playbackSoundBadge .playbackSoundBadge__titleLink, .playbackSoundBadge .playbackSoundBadge__titleLink span {
    background: none !important; -webkit-background-clip: border-box !important; background-clip: border-box !important;
    -webkit-text-fill-color: currentColor !important; color: #ececf1 !important; font-weight: 600 !important; text-shadow: none !important; }
  .playbackSoundBadge .playbackSoundBadge__lightLink { color: #8e8e99 !important; -webkit-text-fill-color: currentColor !important; background: none !important; }
  .playbackSoundBadge .playbackSoundBadge__titleLink:hover, .playbackSoundBadge .playbackSoundBadge__lightLink:hover { color: #fff !important; }
  .playbackSoundBadge__actions { display: flex !important; align-items: center !important; gap: 2px !important; }
  .playbackSoundBadge__actions > .sc-button, .playbackSoundBadge__actions > #hoq-ambient-btn,
  .playbackSoundBadge__actions > #hoq-playbtn, .playbackSoundBadge__actions > #hoq-share {
    display: inline-flex !important; align-items: center !important; justify-content: center !important;
    width: 32px !important; height: 32px !important; min-width: 0 !important; margin: 0 !important; padding: 0 !important;
    border: 0 !important; border-radius: 9px !important; background: transparent !important; box-shadow: none !important;
    color: #a6a6b0 !important; filter: none !important; transition: background .12s ease, color .12s ease !important; }
  .playbackSoundBadge__actions > .sc-button:hover, .playbackSoundBadge__actions > #hoq-ambient-btn:hover,
  .playbackSoundBadge__actions > #hoq-playbtn:hover, .playbackSoundBadge__actions > #hoq-share:hover {
    background: rgba(255,255,255,0.08) !important; color: #fff !important; }
  .playbackSoundBadge__actions > .sc-button svg, .playbackSoundBadge__actions > button svg { width: 16px !important; height: 16px !important; }
  .playbackSoundBadge__actions > .sc-button-like.sc-button-selected,
  .playbackSoundBadge__actions > .sc-button-follow.sc-button-selected { color: var(--sc-accent, #ff5500) !important; }
  .playbackSoundBadge__actions > #hoq-playbtn:hover { color: #7d86ff !important; }
  .playbackSoundBadge__actions > #hoq-playbtn.done { color: var(--sc-accent, #ff5500) !important; }
  /* hairline between SoundCloud's actions and ours (Discord) */
  .playbackSoundBadge__actions > #hoq-playbtn { position: relative !important; margin-left: 13px !important; }
  .playbackSoundBadge__actions > #hoq-playbtn::before { content: ''; position: absolute; left: -7px; top: 8px; bottom: 8px; width: 1px; background: rgba(255,255,255,0.12); }
  /* Upload: calm pill, no glow */
  .header a.uploadButton { height: 30px !important; padding: 0 14px !important; border-radius: 9px !important; margin: 0 !important;
    box-shadow: none !important; font-weight: 600 !important; transition: filter .12s ease !important; }
  .header a.uploadButton:hover { box-shadow: none !important; filter: brightness(1.12) !important; }
`;

// ---------------------------------------------------------------------------
// NEW ("webi V2") track page. It renders inside a same-origin iframe
// (soundcloud.com/n/<user>/<track>?v2_layout=true, class .webiIframeV2Layout)
// and is built entirely from MUI components, so none of the BEM selectors above
// reach it. Everything here is token-first: MUI reads its own CSS variables, so
// repointing the tokens themes whole component families at once.
// ---------------------------------------------------------------------------
const MUI_CSS = `
  /* --- design tokens -------------------------------------------------------
     SoundCloud ships these as a near-white ramp (#FAFAFA, then 0.6 / 0.16
     alphas). Repoint the whole ramp at the accent and every MUI surface that
     consumes it follows: buttons, chips, tabs, sliders, the waveform. */
  :root, html, [data-mui-color-scheme] {
    --mui-palette-primary-main: var(--sc-accent, #ff5500) !important;
    --mui-palette-primary-dark: color-mix(in srgb, var(--sc-accent, #ff5500) 78%, #000) !important;
    --mui-palette-primary-light: color-mix(in srgb, var(--sc-accent, #ff5500) 72%, #fff) !important;
    --mui-palette-primary-mainChannel: var(--sc-accent-ch, 255 85 0) !important;
    --mui-palette-primary-contrastText: #fff !important;

  }

  /* The track waveform is an <svg> of <rect>s painted straight from the
     "contrast" palette:
         contrastText -> played bars (and the playhead line)
         light        -> unplayed bars
         dark         -> the mirrored reflection under the centre line
     contrastTextChannel is consumed as rgba(var(--...) / .5) for the centre
     rule, so it MUST be space-separated channels — a hex can't satisfy it
     (applyAccent keeps --sc-accent-ch in sync).

     These have to stay SCOPED TO THE WAVEFORM. MUI paints the track header's
     text out of contrast-contrastText as well — the title, the artist/tag/date
     caption, the elapsed time, the like count — so repointing it on :root
     turned the whole header monochrome accent instead of white. The slider
     element wraps the bars AND both presentation rules (centre line, playhead),
     so scoping it here still reaches everything the waveform draws. */
  [aria-label="Waveform"] {
    --mui-palette-contrast-contrastText: var(--sc-accent, #ff5500) !important;
    --mui-palette-contrast-contrastTextChannel: var(--sc-accent-ch, 255 85 0) !important;
    --mui-palette-contrast-light: color-mix(in srgb, var(--sc-accent, #ff5500) 52%, transparent) !important;
    --mui-palette-contrast-dark: color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent) !important;
  }

  /* Top-frame side of the same fix: the <iframe> element itself must not paint
     an opaque box over #sc-bg either. */
  .webiIframe, .webiIframeV2Layout { background: transparent !important; }
  /* SoundCloud's new Home (and other pages) now render inside these frames too;
     whatever wraps one in the main column must not lay its own grey shade over
     the cover background (it read as a lighter panel behind the whole Home page). */
  html:not(.hoq-webi) .l-main :has(> iframe[class*="webi"]),
  html:not(.hoq-webi) .l-main :has(iframe[class*="webiIframe"]):not(.l-main) {
    background: transparent !important; background-image: none !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important; border-color: transparent !important;
  }
  /* light, not normal: the frame's root is normal (see html.hoq-webi) and the two
     must match or the browser paints an opaque canvas under the frame. Normal on
     the element resolves to the PAGE's scheme, and the phone site declares dark
     (a meta tag), which turned Home's sections white there. Light is what normal
     already meant in the desktop app, which declares no scheme. */
  html:not(.hoq-webi) iframe[class*="webi"] { background: transparent !important; color-scheme: light !important; }

  /* --- buttons ------------------------------------------------------------- */
  .MuiButton-contained.MuiButton-colorPrimary {
    background: var(--sc-accent-bg, #ff5500) !important;
    background-color: var(--sc-accent, #ff5500) !important;
    color: #fff !important;
  }
  .MuiButton-contained.MuiButton-colorPrimary:hover { filter: brightness(1.12); }
  /* Hero play button: outlined + colorContrast. Fill it so it reads as the
     primary action the way the old .sc-button-play did. */
  .MuiButton-outlined.MuiButton-colorContrast {
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    color: var(--sc-accent, #ff5500) !important;
  }
  .MuiButton-outlined.MuiButton-colorContrast:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 16%, transparent) !important;
    border-color: var(--sc-accent, #ff5500) !important;
  }
  .MuiButton-text.MuiButton-colorPrimary { color: var(--sc-accent, #ff5500) !important; }

  /* --- icon buttons (share / link / repost / add / more / like) ------------- */
  .MuiIconButton-colorContrast {
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 26%, rgba(255,255,255,0.10)) !important;
  }
  .MuiIconButton-colorContrast:hover {
    color: var(--sc-accent, #ff5500) !important;
    border-color: var(--sc-accent, #ff5500) !important;
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 14%, transparent) !important;
  }
  .MuiIconButton-colorPrimary:hover { color: var(--sc-accent, #ff5500) !important; }

  /* --- chips: comment timestamps + tag pills -------------------------------- */
  .MuiChip-filled.MuiChip-colorSecondary {
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 20%, transparent) !important;
    color: var(--sc-accent, #ff5500) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent) !important;
  }
  .MuiChip-filled.MuiChip-colorSecondary:hover {
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 34%, transparent) !important;
  }
  .MuiChip-filled.MuiChip-colorSecondary .MuiChip-label,
  .MuiChip-filled.MuiChip-colorSecondary .MuiTypography-root { color: inherit !important; }

  /* --- your stats (Insights): cards in the app's own surface, the Artist Pro
     teasers in the accent instead of SoundCloud's gold (hoqInsightsTidy marks
     them .hoq-proteaser and takes the blur off their cards) ---------------------- */
  html.hoq-insights .MuiCard-root {
    background: rgba(14,14,16,0.62) !important; background-image: none !important; color: #ececf0 !important;
    border: 1px solid rgba(255,255,255,0.07) !important; border-radius: 14px !important; box-shadow: none !important;
  }
  html.hoq-insights .hoq-proteaser {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 9%, rgba(255,255,255,0.03)) !important; background-image: none !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 24%, transparent) !important; border-radius: 12px !important;
    box-shadow: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
  }
  html.hoq-insights .hoq-proteaser .MuiTypography-root { color: #e6e6ea !important; }
  /* (not "upsell" in the class name: BASE_CSS hides anything called that) and the
     wrapper SoundCloud paints gold goes plain */
  html.hoq-insights :has(> .hoq-proteaser) { background: transparent !important; background-image: none !important; box-shadow: none !important; }
  html.hoq-insights .hoq-proteaser button, html.hoq-insights .hoq-proteaser .MuiButton-contained {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 24%, transparent) !important; background-image: none !important;
    color: #fff !important; border: 0 !important; border-radius: 99px !important;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
  }
  html.hoq-insights .hoq-proteaser button:hover { background: color-mix(in srgb, var(--sc-accent, #ff5500) 38%, transparent) !important; }
  html.hoq-insights .hoq-proteaser button .MuiTypography-root { color: #fff !important; }
  html.hoq-insights svg path[fill="#CFB25D"] { fill: var(--sc-accent, #ff5500) !important; }   /* the gold Artist Pro star */
  html.hoq-insights .MuiLinearProgress-bar { background: var(--sc-accent, #ff5500) !important; }

  /* --- menus (Insights' date range, and every other MUI menu) --------------- */
  .MuiMenu-paper, .MuiPopover-paper {
    background: rgba(14,14,18,0.72) !important; background-image: none !important; color: #ececf0 !important;
    backdrop-filter: blur(24px) saturate(1.4) !important; -webkit-backdrop-filter: blur(24px) saturate(1.4) !important;
    border: 1px solid rgba(255,255,255,0.10) !important; border-radius: 14px !important; box-shadow: 0 18px 50px rgba(0,0,0,0.55) !important;
  }
  .MuiMenu-list .MuiMenuItem-root { margin: 2px 6px !important; border-radius: 8px !important; }
  .MuiMenu-list .MuiMenuItem-root:hover { background: rgba(255,255,255,0.07) !important; }
  .MuiMenu-list .MuiMenuItem-root.Mui-selected { background: color-mix(in srgb, var(--sc-accent, #ff5500) 16%, transparent) !important; color: #fff !important; }
  .MuiMenu-list .MuiMenuItem-root.Mui-selected svg { color: var(--sc-accent, #ff5500) !important; fill: var(--sc-accent, #ff5500) !important; }

  /* --- pop-ups that show on hover ------------------------------------------
     All of them are MUI tooltips, painted #121212 with a 4px corner: plain
     labels, the artist card (an artist's name under Related tracks) and the
     comment card (the faces on the waveform). They get the dialogs' glass. The
     blur only reaches what's inside the frame; the cover background outside it
     is already soft, so it just tints through. */
  .MuiTooltip-tooltip {
    background: rgba(14,14,18,0.72) !important; background-image: none !important;
    backdrop-filter: blur(24px) saturate(1.4) !important; -webkit-backdrop-filter: blur(24px) saturate(1.4) !important;
    border: 1px solid rgba(255,255,255,0.10) !important; border-radius: 10px !important;
    box-shadow: 0 10px 30px rgba(0,0,0,0.45) !important; color: #ececf0 !important;
  }
  .MuiTooltip-tooltip :is(a, h3) { color: color-mix(in srgb, var(--sc-accent, #ff5500) 72%, #fff) !important; }
  .MuiTooltip-tooltip span.MuiTypography-caption { color: rgba(255,255,255,0.62) !important; }
  .MuiTooltip-tooltip .MuiTooltip-arrow { color: rgba(14,14,18,0.72) !important; }
  .MuiTooltip-tooltip .MuiTooltip-arrow::before { border: 1px solid rgba(255,255,255,0.10) !important; }
  /* the cards: the ones with buttons in them */
  .MuiTooltip-tooltip:has(.MuiButton-root) {
    border-radius: 16px !important; padding: 10px 12px !important;
    box-shadow: 0 18px 50px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.06) !important;
  }
  .MuiTooltip-tooltip:has(.MuiButton-root) img { box-shadow: 0 0 0 1px rgba(255,255,255,0.10) !important; }
  /* Follow and Message take the outlined shape of Play all / Shuffle. The comment
     card's Reply and Like are text buttons and stay plain text. */
  .MuiTooltip-tooltip :is(.MuiButton-contained, .MuiButton-outlined) {
    border-radius: 9px !important; height: 32px !important; box-shadow: none !important; filter: none !important;
    background: transparent !important; background-image: none !important;
    border: 1px solid rgba(255,255,255,0.10) !important; color: #ececf0 !important;
    transition: background .15s ease, border-color .15s ease !important;
  }
  .MuiTooltip-tooltip :is(.MuiButton-contained, .MuiButton-outlined):hover { background: rgba(255,255,255,0.06) !important; border-color: rgba(255,255,255,0.18) !important; }
  .MuiTooltip-tooltip .MuiButton-contained.MuiButton-colorPrimary {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
    box-shadow: 0 0 14px color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff) !important;
  }
  .MuiTooltip-tooltip .MuiButton-contained.MuiButton-colorPrimary:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 65%, transparent) !important;
  }
  .MuiTooltip-tooltip .MuiButton-text { background: transparent !important; color: color-mix(in srgb, var(--sc-accent, #ff5500) 72%, #fff) !important; }
  .MuiTooltip-tooltip .MuiButton-text:hover { color: #fff !important; }
  /* the comment card is one line: a long name is cut short, not the comment or Reply / Like */
  .MuiTooltip-tooltip:has(.MuiButton-text) { max-width: min(560px, 92vw) !important; }
  .MuiTooltip-tooltip:has(.MuiButton-text) .MuiStack-root > a { flex: 0 1 auto !important; max-width: 200px !important; min-width: 0 !important; overflow: hidden !important; }
  .MuiTooltip-tooltip:has(.MuiButton-text) .MuiStack-root > a > span { display: block !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; }

  /* --- song and playlist cards in the new pages ----------------------------- */
  .MuiCard-root:has(.entity__stretched-link), html.hoq-insights .MuiCard-root:has(.entity__stretched-link) {
    background: transparent !important; border: 0 !important; border-radius: 12px !important; box-shadow: none !important;
    padding: 6px !important; transition: background .15s ease !important;
  }
  .MuiCard-root:has(.entity__stretched-link):hover { background: rgba(255,255,255,0.05) !important; }
  .MuiCard-root:has(.entity__stretched-link) img { border-radius: 9px !important; }
  .entity-card__play-button .MuiButton-contained {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important; box-shadow: 0 6px 18px rgba(0,0,0,0.45) !important;
  }

  /* --- tabs (Fans "Top" / "First") ------------------------------------------ */
  .MuiTab-root.Mui-selected { color: var(--sc-accent, #ff5500) !important; }
  .MuiTabs-indicator { background-color: var(--sc-accent, #ff5500) !important; }

  /* --- sliders (comment-position handle over the waveform) ------------------ */
  .MuiSlider-colorPrimary .MuiSlider-track {
    background-color: var(--sc-accent, #ff5500) !important;
    border-color: var(--sc-accent, #ff5500) !important;
  }
  .MuiSlider-colorPrimary .MuiSlider-thumb { color: var(--sc-accent, #ff5500) !important; }

  /* --- links ---------------------------------------------------------------- */
  .MuiLink-root:hover { color: var(--sc-accent, #ff5500) !important; }
  /* Links inside track descriptions / comment bodies are plain <a>, not MuiLink,
     so they keep MUI's default blue unless we claim them here. */
  .MuiTypography-body a, .MuiTypography-body2 a, .MuiTypography-caption a[href] {
    color: var(--sc-accent, #ff5500) !important;
  }

  /* --- comment box ---------------------------------------------------------- */
  .MuiOutlinedInput-root .MuiOutlinedInput-notchedOutline {
    border-color: rgba(255,255,255,0.10) !important;
  }
  .MuiOutlinedInput-root:hover .MuiOutlinedInput-notchedOutline {
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
  }
  .MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline {
    border-color: var(--sc-accent, #ff5500) !important; border-width: 1px !important;
  }
  .MuiInputBase-input { caret-color: var(--sc-accent, #ff5500) !important; }

  /* --- surfaces: cards + dividers match the app's frosted look -------------- */
  .MuiCard-root, .MuiPaper-contained {
    background: rgba(255,255,255,0.035) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 16%, rgba(255,255,255,0.07)) !important;
    border-radius: 12px !important; background-image: none !important;
  }
  .MuiDivider-root { border-color: rgba(255,255,255,0.08) !important; }

  /* --- per-row "Play in Discord" (addQueueButtons) --------------------------
     Lives in both documents, so it is defined outside the .hoq-webi scope. */
  .hoq-q:not(.hoq-q-in) {
    position: absolute; top: 8px; right: 8px; z-index: 20;
    height: 26px; min-width: 26px; padding: 0 6px; box-sizing: border-box; border-radius: 999px;
    display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid rgba(255,255,255,0.12) !important; background: rgba(14,14,18,0.86) !important;
    color: #c9c9d2 !important; -webkit-text-fill-color: currentColor !important; cursor: pointer;
    font: 600 11.5px/1 Inter,-apple-system,Arial,sans-serif; white-space: nowrap;
    box-shadow: 0 2px 10px rgba(0,0,0,0.35);
    opacity: 0; transform: translateY(-2px);
    transition: opacity .15s ease, transform .15s ease, background .15s ease, color .15s ease, border-color .15s ease;
  }
  *:hover > .hoq-q:not(.hoq-q-in), .hoq-q:not(.hoq-q-in):focus-visible { opacity: 1; transform: none; }
  .hoq-q:not(.hoq-q-in) svg { width: 13px; height: 13px; flex: none; fill: currentColor; }
  .hoq-q:not(.hoq-q-in) span { max-width: 0; overflow: hidden; transition: max-width .2s ease, margin .2s ease; }
  .hoq-q:not(.hoq-q-in):hover { background: #5865f2 !important; border-color: transparent !important; color: #fff !important; }
  .hoq-q:not(.hoq-q-in):hover span, .hoq-q:not(.hoq-q-in).done span { max-width: 110px; margin-left: 6px; }
  .hoq-q:not(.hoq-q-in).done {
    background: var(--sc-accent, #ff5500) !important; color: #fff !important; opacity: 1;
    transform: none; border-color: transparent !important; cursor: default;
  }
  .hoq-q:not(.hoq-q-in).done svg { fill: none; }
  /* in the tile's action row: one more of SoundCloud's icon buttons */
  .hoq-q.hoq-q-in svg { width: 16px; height: 16px; fill: currentColor; }
  .hoq-q.hoq-q-in span { display: none !important; }
  .hoq-q.hoq-q-in:hover { color: #7d86ff !important; -webkit-text-fill-color: currentColor !important; }
  .hoq-q.hoq-q-in.done { color: var(--sc-accent, #ff5500) !important; cursor: default; }
  .hoq-q.hoq-q-in.done svg { fill: none; }
  /* --- per-row "Add to Jam" while in a jam (addJamButtons): same shapes,
     floating one sits left of the Discord one, accent instead of blurple */
  .hoq-jq:not(.hoq-jq-in) {
    position: absolute; top: 8px; right: 40px; z-index: 20;
    height: 26px; min-width: 26px; padding: 0 6px; box-sizing: border-box; border-radius: 999px;
    display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid rgba(255,255,255,0.12) !important; background: rgba(14,14,18,0.86) !important;
    color: #c9c9d2 !important; -webkit-text-fill-color: currentColor !important; cursor: pointer;
    font: 600 11.5px/1 Inter,-apple-system,Arial,sans-serif; white-space: nowrap;
    box-shadow: 0 2px 10px rgba(0,0,0,0.35);
    opacity: 0; transform: translateY(-2px);
    transition: opacity .15s ease, transform .15s ease, background .15s ease, color .15s ease, border-color .15s ease;
  }
  *:hover > .hoq-jq:not(.hoq-jq-in), .hoq-jq:not(.hoq-jq-in):focus-visible, .hoq-jq:not(.hoq-jq-in).done { opacity: 1; transform: none; }
  .hoq-jq:not(.hoq-jq-in) svg { width: 13px; height: 13px; flex: none; }
  .hoq-jq:not(.hoq-jq-in) span { max-width: 0; overflow: hidden; transition: max-width .2s ease, margin .2s ease; }
  .hoq-jq:not(.hoq-jq-in):hover { background: var(--sc-accent, #ff5500) !important; border-color: transparent !important; color: #fff !important; }
  .hoq-jq:not(.hoq-jq-in):hover span, .hoq-jq:not(.hoq-jq-in).done span { max-width: 110px; margin-left: 6px; }
  .hoq-jq:not(.hoq-jq-in).done { background: var(--sc-accent, #ff5500) !important; color: #fff !important; border-color: transparent !important; cursor: default; }
  .hoq-jq.hoq-jq-in svg { width: 16px; height: 16px; }
  .hoq-jq.hoq-jq-in span { display: none !important; }
  .hoq-jq.hoq-jq-in:hover { color: var(--sc-accent, #ff5500) !important; -webkit-text-fill-color: currentColor !important; }
  .hoq-jq.hoq-jq-in.done { color: var(--sc-accent, #ff5500) !important; cursor: default; }

  /* --- webi V2 frame only --------------------------------------------------
     themeFrames() tags the iframe's document with .hoq-webi so these can't leak
     into the top frame (which paints its own background and would go see-through). */

  /* The iframe paints an opaque canvas over #sc-bg, which is why the cover
     background never showed behind the new page. Make it see-through so the
     frosted panels below have something to actually blur. */
  html.hoq-webi, html.hoq-webi body,
  html.hoq-webi #navigation-shell-right-side-container, html.hoq-webi #main {
    background: transparent !important; background-image: none !important;
  }
  /* THE reason the frame stayed black. With color-scheme:dark on an iframe's
     ROOT element, Chromium paints its own opaque dark canvas underneath the
     document — transparent backgrounds on html/body do not defeat it. Clearing
     it on the root lets #sc-bg show through; re-declaring it on <body> keeps
     form controls and scrollbars dark, since that only needs an ancestor. */
  html.hoq-webi { color-scheme: normal !important; }
  /* Insights with nothing uploaded: a black square behind the round Upload button. */
  html.hoq-webi .MuiBox-root:has(> a.MuiButton-outlined.MuiButton-fullWidth:only-child) { background: transparent !important; }
  /* A removed track: the same panel as a real one, but SoundCloud gives it no "Track
     header" to find it by. Its dead play button is the way to it. */
  html.hoq-webi .MuiStack-root:has(> .MuiStack-root > .MuiStack-root > .MuiStack-root > .MuiStack-root > button.MuiButton-contained.Mui-disabled) {
    background: rgba(16,16,20,0.45) !important; border: 1px solid rgba(255,255,255,0.08) !important;
  }
  html.hoq-webi body { color-scheme: dark; }


  /* ===== New Home page (SoundCloud's MUI rewrite) — matched to the classic theme =====
     SoundCloud moved Home onto the new app; the generic card rule above boxed
     every tile in a tinted border. Here: shelf tiles are bare rounded artwork
     (like the classic tiles), the rest are soft panels, headings and tile titles
     take the accent the classic pages use, genre chips use the tag style. */
  html.hoq-webi [aria-label="Home"] h2.MuiTypography-root {
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff) !important;
    font-size: 20px !important; font-weight: 700 !important; letter-spacing: -0.01em !important;
    text-shadow: 0 0 18px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent) !important;
  }
  /* every Home card: a soft panel (no accent border, no frost) */
  html.hoq-webi [aria-label="Home"] .MuiCard-root {
    background: rgba(255,255,255,0.04) !important; border: 1px solid rgba(255,255,255,0.06) !important;
    border-radius: 12px !important; box-shadow: none !important;
    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
    transition: background .14s ease, border-color .14s ease !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiCard-root:hover { background: rgba(255,255,255,0.075) !important; border-color: rgba(255,255,255,0.1) !important; }
  /* shelf tiles (big artwork): no box at all, rounded art that lifts on hover */
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]) {
    background: transparent !important; border: 0 !important; border-radius: 0 !important; overflow: visible !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]):hover { background: transparent !important; }
  /* round + shadow + hover lift go on the box that holds BOTH the cover and the
     play overlay. Lifting only the image left the overlay behind, and its bottom
     3px stuck out under the cover as a dark strip. */
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]) div:has(> img[sizes*="200px"]) {
    border-radius: 10px !important; overflow: hidden !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]) div:has(> .entity-card__play-overlay) {
    border-radius: 10px !important; overflow: hidden !important;
    box-shadow: 0 6px 18px rgba(0,0,0,0.35) !important; transition: transform .18s ease, box-shadow .18s ease !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]):hover div:has(> .entity-card__play-overlay) {
    transform: translateY(-3px); box-shadow: 0 10px 24px rgba(0,0,0,0.45) !important;
  }
  html.hoq-webi [aria-label="Home"] .entity-card__play-overlay { border-radius: 10px !important; }
  html.hoq-webi [aria-label="Home"] img[sizes*="200px"] { border-radius: 10px !important; }
  /* tile titles take the accent (like "Buzzing Mexico" on the classic pages); captions stay grey */
  html.hoq-webi [aria-label="Home"] .MuiCard-root:has(img[sizes*="200px"]) .MuiTypography-h4 {
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 65%, #fff) !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiCard-root .MuiTypography-body,
  html.hoq-webi [aria-label="Home"] .MuiCard-root a.MuiLink-root { color: #a6a6b0 !important; }
  html.hoq-webi [aria-label="Home"] .MuiCard-root a.MuiLink-root:hover { color: #fff !important; }
  /* "Your likes" and other card headings: white, not the accent */
  html.hoq-webi [aria-label="Home"] p.MuiTypography-h3 { color: #fff !important; }
  /* compact track rows (Trending by genre, Liked by people you follow): SoundCloud
     lays them out as a 3-row grid with 16px between columns but 0 between rows,
     so the cards touched. Same breathing room both ways. */
  html.hoq-webi [aria-label="Home"] ul:has(> li > .MuiCard-root img[sizes="48px"]) { row-gap: 10px !important; }
  /* compact rows + feature cards: round art */
  html.hoq-webi [aria-label="Home"] img[sizes="48px"], html.hoq-webi [aria-label="Home"] img[sizes="64px"],
  html.hoq-webi [aria-label="Home"] img[sizes="104px"], html.hoq-webi [aria-label="Home"] img[sizes="120px"],
  html.hoq-webi [aria-label="Home"] img[sizes="128px"] { border-radius: 8px !important; }
  /* genre chips: the tag look ("# Trap"), solid accent when picked */
  html.hoq-webi [aria-label="Home"] .MuiChip-root {
    height: 30px !important; border-radius: 8px !important;
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 14%, transparent) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 35%, transparent) !important;
    color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, #fff) !important;
    transition: background .12s ease, border-color .12s ease, color .12s ease !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiChip-root:hover {
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 24%, transparent) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important; color: #fff !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiChip-filled {
    background: var(--sc-accent, #ff5500) !important; border-color: transparent !important; color: #fff !important;
  }
  html.hoq-webi [aria-label="Home"] .MuiChip-label { color: inherit !important; font-weight: 600 !important; font-size: 12.5px !important;
    text-transform: none !important; letter-spacing: 0 !important; padding: 0 12px !important; }
  /* hover on a tile: SoundCloud dims the whole cover and floats a big washed-out
     play disc in the middle. Classic look instead: the art stays bright (a light
     gradient at the bottom only) and a small solid accent play button sits in
     the bottom-right corner. */
  html.hoq-webi .entity-card__play-overlay {
    background: linear-gradient(to top, rgba(0,0,0,0.42), rgba(0,0,0,0) 55%) !important;
    display: flex !important; align-items: flex-end !important; justify-content: flex-end !important;
    padding: 10px !important; box-sizing: border-box !important; backdrop-filter: none !important;
  }
  /* pinned to the cover's bottom-right corner; SoundCloud's own hover motion on
     these wrappers (it slides the button in) is cancelled, or the button ended
     up half below the cover's edge */
  html.hoq-webi .entity-card__play-overlay { transform: none !important; }
  html.hoq-webi .entity-card__play-overlay > span {
    display: block !important; position: absolute !important; right: 10px !important; bottom: 10px !important;
    top: auto !important; left: auto !important; margin: 0 !important; transform: none !important; translate: none !important;
  }
  html.hoq-webi .entity-card__play-button {
    position: static !important; width: 40px !important; height: 40px !important; min-width: 0 !important; margin: 0 !important;
    border-radius: 50% !important; background: transparent !important; opacity: 1 !important;
    transform: none !important; translate: none !important;
  }
  html.hoq-webi .entity-card__play-button > span { display: block !important; transform: none !important; translate: none !important; }
  html.hoq-webi .entity-card__play-button button.MuiButton-root {
    width: 40px !important; height: 40px !important; min-width: 0 !important; padding: 0 !important;
    border-radius: 50% !important; background: var(--sc-accent-bg, var(--sc-accent, #ff5500)) !important; color: #fff !important;
    box-shadow: 0 4px 14px rgba(0,0,0,0.45) !important; opacity: 1 !important;   /* same gradient as the classic tiles' play buttons */
  }
  html.hoq-webi .entity-card__play-button button.MuiButton-root:hover { filter: brightness(1.12) !important; }
  html.hoq-webi .entity-card__play-button button.MuiButton-root svg { width: 18px !important; height: 18px !important; color: #fff !important; fill: #fff !important; }
  /* "Latest from artists you follow": SoundCloud paints an orange-pink-purple brand
     gradient frame (the card's last layer); take the accent instead */
  html.hoq-webi [aria-label="Home"] li:has(img[sizes="320px"]) > div > div:last-child {
    background: linear-gradient(135deg, var(--sc-accent, #ff5500), color-mix(in srgb, var(--sc-accent, #ff5500) 55%, #fff)) !important;
  }

  /* Panels pick up the same acrylic as the rest of the app. */
  html.hoq-webi.sc-coverbg section[aria-label="Track header"],
  html.hoq-webi.sc-coverbg aside[aria-label="Track sidebar"] .MuiCard-root,
  html.hoq-webi.sc-coverbg aside[aria-label="Track sidebar"] .MuiPaper-contained {
    background: rgba(12,12,14,0.3) !important;
    backdrop-filter: blur(24px) saturate(1.35) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.35) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 16%, rgba(255,255,255,0.08)) !important;
    border-radius: 14px !important;
  }
  /* Full-page pop-ups from the new SoundCloud app (Upload, ...): see-through
     backdrop so the blurred cover shows, frosted cards, and the header kept
     clear of the app's window buttons in the top-right corner.
     .hoq-fullpage / .hoq-surf are tagged by tagFullPage(). */
  html.hoq-webi.sc-coverbg .MuiModal-root.hoq-fullpage { background: rgba(10,10,12,0.42) !important; }
  html.hoq-webi.sc-coverbg .hoq-clear { background: transparent !important; }
  html.hoq-webi .MuiModal-root.hoq-fullpage header { background: transparent !important; padding-right: 150px !important; }
  html.hoq-webi.sc-coverbg .MuiModal-root.hoq-fullpage .hoq-surf {
    background: rgba(12,12,14,0.55) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 16%, rgba(255,255,255,0.08)) !important;
  }
  /* Inner wrappers ship their own solid fills that would sit on top of the blur. */
  html.hoq-webi section[aria-label="Track header"] > .MuiStack-root,
  html.hoq-webi section[aria-label="Track header"] .MuiStack-root > .MuiStack-root {
    background: transparent !important; background-image: none !important;
  }

  /* --- waveform: SVG <rect>s, not the legacy <canvas> ----------------------
     buildCustomWave() can't reach these (it reads canvas pixels), so instead of
     replacing the bars we restyle them to read like .hoq-wave: capsule caps and
     an accent glow. Keeping SC's own SVG means seeking and the comment markers
     keep working. The glow goes on the parent <g>, not per-rect — there are 500+
     rects and a filter on each one is a separate composite. */
  html.hoq-webi [aria-label="Waveform"] rect {
    rx: 1.2px; ry: 1.2px;
    /* fill-box so the hover ripple's scaleY pivots on each bar's own centre */
    transform-box: fill-box; transform-origin: center;
    transition: transform .12s ease;
  }
  html.hoq-webi [aria-label="Waveform"] svg > g {
    filter: drop-shadow(0 0 2.5px color-mix(in srgb, var(--sc-accent, #ff5500) 42%, transparent));
  }
  html.hoq-no-wave [aria-label="Waveform"] rect { transform: none !important; }

  /* --- hero play button: the same moulded accent lozenge as the legacy page --- */
  html.hoq-webi section[aria-label="Track header"] .MuiButton-outlined.MuiButton-colorContrast {
    background: linear-gradient(145deg, var(--sc-accent, #ff5500),
                color-mix(in srgb, var(--sc-accent, #ff5500) 65%, #000)) !important;
    border: 0 !important; border-radius: 16px !important; color: #fff !important;
    box-shadow: 0 10px 26px color-mix(in srgb, var(--sc-accent, #ff5500) 50%, transparent),
                inset 0 1px 0 rgba(255,255,255,0.35) !important;
    transition: transform .14s ease, box-shadow .14s ease !important;
  }
  html.hoq-webi section[aria-label="Track header"] .MuiButton-outlined.MuiButton-colorContrast:hover {
    transform: scale(1.07) !important;
    box-shadow: 0 14px 34px color-mix(in srgb, var(--sc-accent, #ff5500) 65%, transparent),
                inset 0 1px 0 rgba(255,255,255,0.45) !important;
  }

  /* --- section headings: accent rule + glow, matching .sectionHead__title ----- */
  html.hoq-webi h2.MuiTypography-h5 {
    font-weight: 800 !important; letter-spacing: .2px !important; color: #fff !important;
    padding-left: 13px !important; position: relative !important;
    text-shadow: 0 0 18px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent);
  }
  html.hoq-webi h2.MuiTypography-h5::before {
    content: '' !important; position: absolute !important; left: 0 !important;
    top: 16% !important; bottom: 16% !important;
    width: 4px !important; border-radius: 3px !important;
    background: var(--sc-accent, #ff5500) !important;
  }
  html.hoq-no-glow h2.MuiTypography-h5 { text-shadow: none !important; }

  /* --- sidebar: stat numbers + support heading carry the accent -------------- */
  html.hoq-webi aside[aria-label="Track sidebar"] .MuiTypography-h2 {
    color: var(--sc-accent, #ff5500) !important;
  }

  /* --- rows lift toward the cursor like the legacy sound badges -------------- */
  html.hoq-webi [role="listitem"] {
    border-radius: 12px !important;
    transition: transform .14s ease, background-color .14s ease !important;
  }
  html.hoq-webi:not(.hoq-no-hover) [role="listitem"]:hover {
    transform: translateY(-2px) !important;
    background-color: color-mix(in srgb, var(--sc-accent, #ff5500) 10%, transparent) !important;
  }

  /* --- cover wash: bleed the artwork's colour into the hero, radially masked
         so it fades out instead of ending on a hard rounded edge --------------- */
  html.hoq-webi.sc-coverbg section[aria-label="Track header"] { position: relative !important; }
  html.hoq-webi.sc-coverbg section[aria-label="Track header"]::before {
    content: ''; position: absolute; inset: 0; pointer-events: none; z-index: 0;
    border-radius: inherit;
    background: radial-gradient(78% 78% at 50% 30%,
      color-mix(in srgb, var(--sc-accent, #ff5500) 26%, transparent), transparent 70%);
  }
  html.hoq-webi section[aria-label="Track header"] > * { position: relative; z-index: 1; }

  /* --- track header polish -------------------------------------------------
     Anchored on aria-label and MUI's stable API classes; the mui-xxxxx hashes
     are emotion-generated and already changed once between SoundCloud builds. */
  html.hoq-webi section[aria-label="Track header"] {
    border-radius: 16px !important;
    padding: 20px 22px !important;
  }
  /* The frame begins flush under the app's top bar, so the header card's top
     edge and border collided with the chrome. Gap it off, matching the 20px the
     layout already leaves down each side. #main sits inside the scroll
     container, so the gap scrolls away with the content.
     SoundCloud is migrating more pages into these frames, so the gap is keyed
     to a header actually being there. The bounded "> * >" keeps the :has() off
     a whole-subtree scan. */
  html.hoq-webi #main:has(> * > section[aria-label="Track header"]) {
    padding-top: 16px !important;
  }
  html.hoq-webi section[aria-label="Track header"] h1.MuiTypography-h1 {
    line-height: 1.14 !important;
    letter-spacing: -0.2px !important;
    text-shadow: 0 2px 16px rgba(0,0,0,0.5);
  }
  /* The comment markers sit right under the waveform; give the pair room so the
     header doesn't read as one cramped block. */
  html.hoq-webi section[aria-label="Track header"] [aria-label="Waveform"] {
    margin-top: 4px !important;
  }
  /* Comment box: match the pill shape of the action buttons beside it. */
  html.hoq-webi section[aria-label="Track header"] .MuiOutlinedInput-root {
    border-radius: 999px !important;
    background: rgba(255,255,255,0.05) !important;
  }
  /* Give the like count and action circles a consistent weight. */
  html.hoq-webi section[aria-label="Track header"] .MuiIconButton-colorContrast {
    background: rgba(255,255,255,0.04) !important;
  }

  /* --- artwork: let the 3D tilt actually show ------------------------------
     The wrapper chain clips and flattens by default, so the rotate would be
     sheared off at the card edge. overflow:visible has to go on the GRANDparent
     — putting it on the frame that holds the <img> is what let the artwork
     spill past its own rounded corners. */
  html.hoq-webi section[aria-label="Track header"] .MuiBox-root:has(> .MuiBox-root > img[src*="artworks-"]) {
    overflow: visible !important;
  }
  /* The frame itself keeps clipping; the shadow still paints outside it. */
  html.hoq-webi section[aria-label="Track header"] .MuiBox-root:has(> img[src*="artworks-"]) {
    overflow: hidden !important; border-radius: 12px;
    transform-style: preserve-3d; will-change: transform;
    box-shadow: 0 18px 44px rgba(0,0,0,0.55),
                0 0 0 1px color-mix(in srgb, var(--sc-accent, #ff5500) 22%, transparent);
  }
  html.hoq-webi section[aria-label="Track header"] img[src*="artworks-"] {
    border-radius: 12px; cursor: pointer;
  }

  /* --- track sidebar panels ------------------------------------------------
     The artist card and the three stat tiles are plain MuiStack/MuiBox, NOT
     MuiCard/MuiPaper, so the acrylic rule further up never reached them: they
     stayed on SoundCloud's flat #212121 while the header went frosted. Anchor
     on what each panel actually contains. The 64px on the avatar is load
     bearing — without it the same shape also matches the "N others like this"
     row, which is transparent by design and should stay that way. */
  html.hoq-webi.sc-coverbg aside[aria-label="Track sidebar"] .MuiStack-root:has(> .MuiStack-root > a > img[sizes="64px"]),
  html.hoq-webi.sc-coverbg aside[aria-label="Track sidebar"] .MuiStack-root:has(> .MuiTypography-h2) {
    background: rgba(12,12,14,0.3) !important;
    backdrop-filter: blur(24px) saturate(1.35) !important;
    -webkit-backdrop-filter: blur(24px) saturate(1.35) !important;
    border: 1px solid color-mix(in srgb, var(--sc-accent, #ff5500) 16%, rgba(255,255,255,0.08)) !important;
    border-radius: 14px !important;
  }

  /* --- track header action row ---------------------------------------------
     Like / comment field / share / copy / repost / playlist / more. The circles
     are 42px with a 1px accent edge, but MUI draws the comment field's border
     on its <fieldset>, not on the input root — so the field rendered 40px tall
     and apparently borderless beside them. Two pixels out and one missing edge
     reads as a mistake rather than a choice; put the row on one height and one
     edge. */
  html.hoq-webi section[aria-label="Track header"] .MuiOutlinedInput-root {
    min-height: 42px !important;
  }
  html.hoq-webi section[aria-label="Track header"] .MuiOutlinedInput-notchedOutline {
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 26%, rgba(255,255,255,0.10)) !important;
  }
  /* Liked reads as accent, the way the player bar's heart already does. */
  html.hoq-webi section[aria-label="Track header"] button[aria-label="Unlike"] {
    color: var(--sc-accent, #ff5500) !important;
    border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) !important;
    background: color-mix(in srgb, var(--sc-accent, #ff5500) 12%, transparent) !important;
  }
`;

function injectBaseCSS() {
  if (document.getElementById('sc-desktop-style')) return;
  const style = document.createElement('style');
  style.id = 'sc-desktop-style';
  style.textContent = BASE_CSS + MUI_CSS;
  (document.head || document.documentElement).appendChild(style);
}

// The legacy waveform's signature hover ripple, ported onto the SVG bars. Only
// the bars inside the ripple window get written to — there are 500+ rects, so
// transforming all of them every frame would be pure waste — and the previous
// window is cleared as the cursor moves on. Bars come in top/bottom pairs, so
// adjacent indices scale together, which is exactly the mirrored look we want.
function attachWaveRipple(d) {
  if (d.__hoqRipple) return;
  d.__hoqRipple = true;
  const view = d.defaultView || window;
  const W = 0.08; // ripple reaches ~8% of the waveform either side of the cursor
  let raf = 0, mx = -1, prev = null;
  const run = () => {
    raf = 0;
    const svg = d.querySelector('[aria-label="Waveform"] svg');
    if (!svg) return;
    const rects = svg.querySelectorAll('rect');
    const N = rects.length;
    if (!N) return;
    const clear = (r) => { if (r) for (let i = r[0]; i <= r[1] && i < N; i++) rects[i].style.transform = ''; };
    if (mx < 0 || !effectOn('wave')) { clear(prev); prev = null; return; }
    const lo = Math.max(0, Math.floor((mx - W) * N));
    const hi = Math.min(N - 1, Math.ceil((mx + W) * N));
    clear(prev);
    for (let i = lo; i <= hi; i++) {
      const boost = 1 - Math.min(1, Math.abs(i / N - mx) / W);
      rects[i].style.transform = boost > 0 ? 'scaleY(' + (1 + boost * 0.5).toFixed(3) + ')' : '';
    }
    prev = [lo, hi];
  };
  const schedule = () => { if (!raf) raf = view.requestAnimationFrame(run); };
  d.addEventListener('mousemove', (e) => {
    const wf = d.querySelector('[aria-label="Waveform"]');
    if (!wf) { if (mx !== -1) { mx = -1; schedule(); } return; }
    const r = wf.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right &&
                   e.clientY >= r.top && e.clientY <= r.bottom;
    const nx = inside ? (e.clientX - r.left) / r.width : -1;
    if (nx !== mx) { mx = nx; schedule(); }
  }, { passive: true });
  d.addEventListener('mouseleave', () => { mx = -1; schedule(); }, { passive: true });
}

// setupCoverTilt() only listens in the top frame and only knows the legacy
// .fullHero__artwork, so the new page's cover sat there inert. Same 3D follow,
// re-bound inside the frame and hung off the artwork's wrapper so the whole card
// tilts rather than just the <img>.
function attachCoverTilt(d) {
  if (d.__hoqTilt) return;
  d.__hoqTilt = true;
  const view = d.defaultView || window;
  let art = null, px = 0, py = 0, raf = 0;
  const apply = () => {
    raf = 0;
    if (art) {
      art.style.transform =
        'perspective(1000px) rotateY(' + (px * 17).toFixed(2) + 'deg) rotateX(' +
        (-py * 12).toFixed(2) + 'deg) scale(1.02)';
    }
  };
  d.addEventListener('mousemove', (e) => {
    if (!effectOn('tilt')) {
      if (art) { art.style.transition = 'transform .4s ease'; art.style.transform = ''; art = null; }
      return;
    }
    const img = e.target.closest && e.target.closest(
      'section[aria-label="Track header"] img[fetchpriority="high"][crossorigin], ' +
      'section[aria-label="Track header"] img[src*="artworks-"]');
    const a = img ? img.parentElement : null;
    if (a !== art) {
      if (art) { art.style.transition = 'transform .4s ease'; art.style.transform = ''; }
      art = a;
      if (art) { art.style.transition = 'transform .1s ease'; art.style.willChange = 'transform'; }
    }
    if (!art) return;
    const r = art.getBoundingClientRect();
    px = (e.clientX - r.left) / r.width - 0.5;
    py = (e.clientY - r.top) / r.height - 0.5;
    if (!raf) raf = view.requestAnimationFrame(apply);
  }, { passive: true });
  d.addEventListener('mouseleave', () => {
    if (art) { art.style.transition = 'transform .4s ease'; art.style.transform = ''; art = null; }
  }, { passive: true });
}

// The webi V2 iframe does not reliably receive the injected preload, and even
// when it does it reads the SAVED accent from localStorage — so cover-match
// never reaches it. Pushing the stylesheet and the live accent vars in from the
// top frame fixes both at once, and survives the iframe re-navigating.
function themeFrames() {
  if (window.top !== window) return;
  const cs = getComputedStyle(document.documentElement);
  const vars = ['--sc-accent', '--sc-accent-bg', '--sc-accent-ch', '--wave-color'];
  let fullPage = false;   // a full-screen page from the new app is open (Upload...)
  document.querySelectorAll('iframe').forEach((f) => {
    let d = null;
    try { d = f.contentDocument; } catch (e) { return; } // cross-origin: not ours
    if (!d || !d.documentElement) return;
    try {
      if (!d.getElementById('sc-desktop-style')) {
        const st = d.createElement('style');
        st.id = 'sc-desktop-style';
        st.textContent = BASE_CSS + MUI_CSS;
        (d.head || d.documentElement).appendChild(st);
      }
      vars.forEach((v) => {
        const val = cs.getPropertyValue(v);
        if (val) d.documentElement.style.setProperty(v, val.trim(), 'important');
      });
      // Mirror OUR html classes across. The frosted-glass rules are gated on
      // .sc-coverbg and the optional effects on .hoq-*, and the iframe's own
      // <html> never gets them — which is why the new page stayed unfrosted.
      // Only our own tokens move; SoundCloud's classes on that element stay put.
      const mine = [...document.documentElement.classList].filter((c) => /^(sc-|hoq-)/.test(c));
      [...d.documentElement.classList].forEach((c) => {
        if (/^(sc-|hoq-)/.test(c) && c !== 'hoq-webi' && c !== 'hoq-insights' && !mine.includes(c)) {
          d.documentElement.classList.remove(c);
        }
      });
      mine.forEach((c) => d.documentElement.classList.add(c));
      d.documentElement.classList.add('hoq-webi'); // scopes the frame-only rules
      // your stats (Insights): its own rules, and the Artist Pro teasers tidied
      let ins = false;
      try { ins = /\/insights(\/|$)/.test(d.location.pathname); } catch (e) {}
      d.documentElement.classList.toggle('hoq-insights', ins);
      if (ins) hoqInsightsTidy(d);
      attachWaveRipple(d);
      attachCoverTilt(d);
      addQueueButtons(d);
      addJamButtons(d);
      attachFrameContextMenu(d, f);
      attachGoPress(d);   // a play press in the new app's pages that opens the Go+ page
      attachScLinkGuard(d);   // phone site: its soundcloud.com links stay in the app
      // only while that frame is actually on screen (it stays loaded, hidden, on other pages)
      const fr = f.getBoundingClientRect();
      if (tagFullPage(d) && fr.width > 0 && fr.height > 0 && getComputedStyle(f).visibility !== 'hidden' && getComputedStyle(f).opacity !== '0') fullPage = true;
    } catch (e) {}
  });
  // Its see-through backdrop would show our header and player as ghosts behind it.
  document.documentElement.classList.toggle('hoq-webi-full', fullPage);
}

// SoundCloud's stats pages (Insights, the new app in a frame): each Artist Pro
// teaser blurs part of its card (some of it your own numbers: the cities past the
// top few, where your plays come from) and sits in a gold box of its own. The
// blur comes off inside those cards only, and the teaser boxes get a class the
// theme styles (MUI_CSS, html.hoq-insights).
function hoqInsightsTidy(d) {
  const w = d.defaultView;
  if (!w) return;
  d.querySelectorAll('p.MuiTypography-root').forEach((p) => {
    if (p.__hoqUp || !/Artist Pro|Artist or Artist Pro|unlimited uploads/i.test(p.textContent || '')) return;
    p.__hoqUp = true;
    // the teaser box: the nearest wrapper that also holds its button
    let box = p.parentElement;
    for (let i = 0; i < 4 && box && !box.querySelector('button'); i++) box = box.parentElement;
    if (box && box !== d.body) box.classList.add('hoq-proteaser');
  });
  d.querySelectorAll('.hoq-proteaser').forEach((u) => {
    const card = u.closest('.MuiCard-root, .MuiPaper-root') || (u.parentElement && u.parentElement.parentElement);
    if (!card || card === d.body || (card.__hoqClearAt && Date.now() - card.__hoqClearAt < 3000)) return;
    card.__hoqClearAt = Date.now();
    for (const el of card.querySelectorAll('*')) {
      const cs = w.getComputedStyle(el);
      if (/blur\(/.test(cs.filter)) el.style.setProperty('filter', 'none', 'important');
      if (/blur\(/.test(cs.backdropFilter || cs.webkitBackdropFilter || '')) {
        el.style.setProperty('backdrop-filter', 'none', 'important');
        el.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Accent (color / gradient) — persisted in localStorage
// ---------------------------------------------------------------------------
const DEFAULT_ACCENT = { c1: '#ff5500', c2: '#ff8800', grad: false };

const ACCENT_VAR = 'var(--sc-accent, #ff5500)';

// Elements already repainted (so we don't re-scan them every tick). NOT permanent:
// SoundCloud is an SPA and its newer MUI surfaces resolve their theme tokens AFTER
// hydration, so an element can turn orange long after we first walked past it. We
// forget the whole cache on navigation, and forget individual elements when their
// class/style changes (see the attribute observer below).
let _seenOrange = new WeakSet();
let _seenPath = location.pathname;

// Is a computed value SoundCloud-orange? (matches #ff5500/#ff3300/#ff7700-ish, but
// not the red close button, reds, or ambers/yellows.) Scans EVERY color in the
// string, not just the first — gradients and box-shadows carry several.
//   b <= 90 (was 30) picks up the newer MUI tokens and color-mix() results whose
//   blue channel drifts up, while g - b > 35 is what keeps red out: SC orange has
//   green well above blue (#ff5500 -> 85), the red close button does not
//   (#ff5f57 -> 8).
function isOrange(str) {
  const re = /rgba?\((\d+),\s*(\d+),\s*(\d+)/g;
  let m;
  while ((m = re.exec(str || ''))) {
    const r = +m[1], g = +m[2], b = +m[3];
    if (r >= 235 && g >= 30 && g <= 140 && b <= 90 && g - b > 35) return true;
  }
  return false;
}

// Map one orange stop onto the accent while PRESERVING its lightness relative to
// SoundCloud's base #ff5500. Without this a two-tone orange gradient collapses to
// one flat accent and the badge/pill loses its depth.
function accentStop(r, g, b, a) {
  const lum = (rr, gg, bb) => (0.2126 * rr + 0.7152 * gg + 0.0722 * bb) / 255;
  const d = lum(r, g, b) - lum(255, 85, 0);
  let col = ACCENT_VAR;
  if (d > 0.04) col = 'color-mix(in srgb, ' + ACCENT_VAR + ' ' + Math.max(35, Math.round(100 - d * 160)) + '%, #fff)';
  else if (d < -0.04) col = 'color-mix(in srgb, ' + ACCENT_VAR + ' ' + Math.max(35, Math.round(100 + d * 160)) + '%, #000)';
  // Keep any alpha the original stop carried (shadows lean on it heavily).
  if (a != null && a < 1) col = 'color-mix(in srgb, ' + col + ' ' + Math.round(a * 100) + '%, transparent)';
  return col;
}

// Swap only the orange stops of a gradient/shadow, keeping its shape intact.
function accentize(value) {
  return value.replace(/rgba?\(([^)]*)\)/g, (whole, inner) => {
    if (!isOrange(whole)) return whole;
    const p = inner.split(',').map((n) => parseFloat(n));
    return accentStop(p[0], p[1], p[2], p.length > 3 ? p[3] : null);
  });
}

// Repaint any orange badge/dot/text to the current accent.
function recolorOrange() {
  if (_seenPath !== location.pathname) { _seenPath = location.pathname; _seenOrange = new WeakSet(); }
  const els = document.querySelectorAll('*');
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    // The phone UI's own elements (#hoq-tabs ...) are painted from the accent
    // already; repainting them inline froze their on/off states (a tab stayed lit).
    // Share > Embed's colour choices are the colours themselves.
    if (_seenOrange.has(el) || el.id === 'sc-titlebar' || el.closest('#sc-titlebar, #sc-palette, #hoq-discord, .widgetCustomizationColor__colorList, #hoq-fl, .hoq-ta, .hoq-lt, #hoq-recap, .header__upsellWrapper, .header__forArtistsButton, .hoq-q, #hoq-pf-tools, #hoq-pf-you, #hoq-out-btn, .hoq-hdr-icon, .notificationIcon__badge, .playbackTimeline__timePassed, .playbackTimeline__duration, .volume__button, .playControls__play, .playbackSoundBadge, .hoq-vol-pop, #hoq-tabs, #hoq-pill, #hoq-mnp, #hoq-acts, #hoq-mtoast, #hoq-signin-cta, #hoq-signin-sheet')) {
      continue;
    }
    _seenOrange.add(el);
    const cs = getComputedStyle(el);
    let painted = false;
    const paint = (prop, val) => { el.style.setProperty(prop, val, 'important'); painted = true; };
    if (isOrange(cs.backgroundColor)) paint('background-color', ACCENT_VAR);
    if (isOrange(cs.color)) paint('color', ACCENT_VAR);
    if (isOrange(cs.borderTopColor)) paint('border-color', ACCENT_VAR);
    // SVG icons: SoundCloud paints a lot of them with an inline fill="#f50", which
    // no stylesheet rule of ours reaches without a bespoke per-icon selector.
    if (isOrange(cs.fill)) paint('fill', ACCENT_VAR);
    if (isOrange(cs.stroke)) paint('stroke', ACCENT_VAR);
    // Gradients live in background-image, so background-color never sees them —
    // this is what left the Go+ tier badge (.tierIndicator__*) orange.
    if (cs.backgroundImage && cs.backgroundImage !== 'none' && isOrange(cs.backgroundImage)) {
      paint('background-image', accentize(cs.backgroundImage));
    }
    if (isOrange(cs.boxShadow)) paint('box-shadow', accentize(cs.boxShadow));
    if (painted) el.dataset.hoqPaint = '1';
  }
}

// Re-queue elements whose class/style changed so a late theme pass can't leave
// orange behind. Our own repaint writes to style, so ignore those or an element
// we just painted would loop back in forever. Top frame only — recolorOrange()
// runs from removeClutter(), which boot() skips in subframes.
if (window.top === window) {
  try {
    new MutationObserver((muts) => {
      for (let i = 0; i < muts.length; i++) {
        const t = muts[i].target;
        if (!t || t.nodeType !== 1) continue;
        if (muts[i].attributeName === 'style' && t.dataset && t.dataset.hoqPaint) continue;
        _seenOrange.delete(t);
      }
    }).observe(document.documentElement, {
      attributes: true, subtree: true, attributeFilter: ['class', 'style'],
    });
  } catch (e) {}
}

function readAccent() {
  try {
    return { ...DEFAULT_ACCENT, ...JSON.parse(localStorage.getItem('scAccent')) };
  } catch {
    return { ...DEFAULT_ACCENT };
  }
}

// Hue (degrees) of a hex color — used to hue-rotate the canvas waveform.
function hexToHue(hex) {
  let h = (hex || '').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (!d) return 0;
  let hue;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  hue *= 60;
  return hue < 0 ? hue + 360 : hue;
}

function applyAccent(a, dontSave) {
  const bg = a.grad ? `linear-gradient(135deg, ${a.c1}, ${a.c2})` : a.c1;
  const root = document.documentElement;
  root.style.setProperty('--sc-accent', a.c1);
  root.style.setProperty('--sc-accent-bg', bg);
  // MUI's newer tokens are consumed as rgba(var(--...Channel) / alpha), which a
  // hex value cannot satisfy — keep space-separated channels alongside.
  try { root.style.setProperty('--sc-accent-ch', _hexToRgb(a.c1).join(' ')); } catch (e) {}
  if (!dontSave) localStorage.setItem('scAccent', JSON.stringify(a));
  try { themeFrames(); } catch (e) {}
}

// The waveform's played color follows the CURRENTLY PLAYING song's cover (not the
// selected accent) — hue-rotate SoundCloud's ~19° orange toward the cover's hue.
function setWaveHue(hex) {
  // our waveform's played bars follow the current cover color
  if (hex) document.documentElement.style.setProperty('--wave-color', hex);
}

// Build our OWN waveform: read the bar shape from SoundCloud's canvas, render our
// own bars over it (colored by the accent), and hide SC's canvas (kept beneath so
// clicks still seek). Rebuilds on track change; progress updates on a tick.
function buildCustomWave() {
  // The main track-page waveform on ANY layout (newer "webi" or classic A/B group):
  // pick the widest .waveform that isn't a comment/modal/dropdown/share popup.
  const wf = document.querySelector('.fullListenHero .waveform, .fullHero .waveform') ||
    Array.from(document.querySelectorAll('.waveform'))
      .filter((w) => !w.closest('.modal, .dropdownMenu, .commentPopover, [class*="share" i]') &&
        w.getBoundingClientRect().width > 400)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
  if (!wf) return;
  if (wf.getBoundingClientRect().width < 300) return;
  const canvas = wf.querySelector('canvas');
  if (!canvas || !canvas.width) return;
  const existing = wf.querySelector(':scope > .hoq-wave');

  // While a new song loads, SoundCloud first paints a PLACEHOLDER (a flat line
  // with a bump in the middle) and only adds .loaded once the real waveform is
  // drawn. Copying the placeholder left a flat waveform that never updated, so
  // until then drop our copy and let SoundCloud's own loading state show.
  if (!wf.classList.contains('loaded')) {
    if (existing) existing.remove();
    wf.classList.remove('hoq-cw');
    return;
  }
  // canvas identity in the key: a re-rendered waveform gets a new canvas
  if (!canvas.__hoqId) canvas.__hoqId = Math.random().toString(36).slice(2, 8);
  const key = (currentCoverUrl() || location.pathname) + ':' + canvas.width + ':' + canvas.__hoqId;
  if (existing && existing.dataset.key === key) { updateWaveProgress(); return; }

  let heights;
  try {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height, half = h / 2;
    const data = ctx.getImageData(0, 0, w, h).data;
    const N = Math.min(220, Math.max(64, Math.floor(wf.getBoundingClientRect().width / 4)));
    heights = [];
    const step = w / N;
    for (let i = 0; i < N; i++) {
      const x = Math.min(w - 1, Math.floor(i * step + step / 2));
      let top = half;
      for (let y = 0; y < half; y++) { if (data[(y * w + x) * 4 + 3] > 24) { top = y; break; } }
      heights.push(Math.max(0.08, (half - top) / half));
    }
  } catch (e) { return; } // canvas not ready / unreadable → leave SC's waveform visible
  // a blank or not-yet-painted canvas reads as all-flat: try again next tick
  // instead of locking in a flat line
  const tall = heights.filter((a) => a > 0.2).length;
  if (tall < heights.length * 0.15) return;

  const barsHtml = heights.map((a) => '<i style="height:' + (a * 100).toFixed(1) + '%"></i>').join('');
  if (existing) existing.remove();
  const el = document.createElement('div');
  el.className = 'hoq-wave';
  el.dataset.key = key;
  el.innerHTML = '<div class="bars un">' + barsHtml + '</div><div class="bars pl">' + barsHtml + '</div>';
  wf.appendChild(el);
  wf.classList.add('hoq-cw');
  updateWaveProgress();
}

function updateWaveProgress() {
  const el = document.querySelector('.hoq-wave');
  if (!el) return;
  const pr = playerProgress();
  const frac = pr.dur > 0 ? Math.min(1, Math.max(0, pr.pos / pr.dur)) : 0;
  el.style.setProperty('--wave-prog', (frac * 100).toFixed(2) + '%');
}

// ---------------------------------------------------------------------------
// Bottom-player VISUALIZER — the seek bar rendered as a flowing glow waveform
// that REACTS to the actual audio (oscilloscope of the live signal) when SC is
// playing via MSE (a same-origin blob: audio element — safe to tap with Web
// Audio). Falls back to a procedural flowing line for the rarer cross-origin
// progressive streams (tapping those would mute playback). Played portion glows
// in the song accent; ends taper to the midline so they aren't cut off. Canvas
// is pointer-events:none so SoundCloud's seek/drag still works.
// ---------------------------------------------------------------------------
// Optional visual effects, toggled from the palette. Default ON (return true
// unless explicitly saved '0'). Effects: 'viz' (song bar), 'tilt' (3D tilt),
// 'wave' (interactive waveform).
function lowEndOn() { try { return localStorage.getItem('scFx_lowend') === '1'; } catch (e) { return false; } }
// Under Low-end mode the GPU/CPU-heavy effects are forced off regardless of their
// own switch (backdrop blur + the WebGL nebula are the big RAM/GPU spenders).
const HOQ_HEAVY = ['viz', 'wave', 'tilt', 'pulse', 'anim', 'frost', 'tabtilt'];
function effectOn(name) {
  if (lowEndOn() && HOQ_HEAVY.indexOf(name) !== -1) return false;
  return localStorage.getItem('scFx_' + name) !== '0';
}
function applyVizState() {
  const on = effectOn('viz');
  window.__hoqVizOn = on;
  document.documentElement.classList.toggle('hoq-noviz', !on);
}
// CSS-gated optional effects. Default-ON ones: OFF adds html.hoq-no-<name> to
// revert. Opt-in ones (default OFF): ON adds html.hoq-<name> to apply.
const HOQ_CSS_FX = ['pulse', 'round', 'hover', 'anim', 'frost', 'glow', 'mq', 'herofade', 'tabtilt'];
const HOQ_OPTIN_FX = ['gray', 'ambient', 'lowend'];
function applyFxClasses() {
  HOQ_CSS_FX.forEach((n) => document.documentElement.classList.toggle('hoq-no-' + n, !effectOn(n)));
  HOQ_OPTIN_FX.forEach((n) => document.documentElement.classList.toggle('hoq-' + n, localStorage.getItem('scFx_' + n) === '1'));
}

function startPlayerViz() {
  if (window.__hoqViz) return;
  window.__hoqViz = true;
  let canvas = null, ctx = null, wrap = null, amp = 0, accent = '#ff5500', accentTick = 0;
  // Real reactivity: the tap hung off SoundCloud's own source near the top of this
  // file (window.__hoqAudioAnalyser, which ambient mode reads too). SoundCloud's
  // media element is detached, so looking for an <audio>/<video> in the page found
  // nothing and the bar always drew the stand-in wave. No tap yet → procedural.
  let analyser = null, td = null;
  function ensureAnalyser() {
    const a = window.__hoqAudioAnalyser || null;
    if (a !== analyser) { analyser = a; td = a ? new Uint8Array(a.fftSize) : null; }
    return analyser;
  }

  let ensureN = 0;
  function ensure() {
    // the bar's own elements stay put between songs: look them up again only every
    // couple of seconds, or when one was taken out (each lookup is a page search)
    if (wrap && wrap.isConnected && canvas && canvas.isConnected && canvas.parentElement === wrap && (ensureN++ % 120)) return true;
    wrap = document.querySelector('.playbackTimeline__progressWrapper') ||
           document.querySelector('.playControls__progress');
    if (!wrap) { canvas = ctx = null; return false; }
    if (!canvas || !canvas.isConnected || canvas.parentElement !== wrap) {
      canvas = wrap.querySelector(':scope > .hoq-viz');
      if (!canvas) { canvas = document.createElement('canvas'); canvas.className = 'hoq-viz'; wrap.appendChild(canvas); }
      ctx = canvas.getContext('2d');
    }
    return true;
  }

  // Measuring the bar makes the browser work out the whole page's styles again, and it
  // was measured twice a frame, at the monitor's full rate: the biggest part of the CPU
  // the app used while playing. Its width now comes from a ResizeObserver, and the
  // played part is read 10 times a second (it moves less than a pixel between), or every
  // frame while the bar is being dragged.
  let barW = 0, ro = null, roEl = null, frac = 0, fracAt = -1e9, held = false;
  const watchWidth = () => {
    if (roEl === wrap) return;
    roEl = wrap; barW = wrap.getBoundingClientRect().width;
    if (ro) ro.disconnect();
    ro = new ResizeObserver((es) => { const b = es[es.length - 1].borderBoxSize; barW = b && b[0] ? b[0].inlineSize : wrap.getBoundingClientRect().width; fracAt = -1e9; });
    ro.observe(wrap);
  };
  window.addEventListener('pointerdown', (e) => { if (wrap && e.target && e.target.nodeType && wrap.contains(e.target)) held = true; }, true);
  ['pointerup', 'pointercancel', 'blur'].forEach((ev) => window.addEventListener(ev, () => { if (held) { held = false; fracAt = -1e9; } }, true));

  let lastDraw = 0, prAt = -1e9, prNow = { pos: 0, dur: 0, paused: true };
  // Asking for every frame of a 100 or 144 Hz screen made the browser redo its frame work
  // that often, drawn or not. The wait before asking gives 50 to 72 a second there (60 on
  // a 60 Hz screen), and next to nothing while paused or switched off.
  const again = (ms) => setTimeout(() => requestAnimationFrame(frame), ms);
  function frame(t) {
    let wait = 12;
    try {
      if (window.__hoqVizOn === false) { wait = 500; return; } // disabled via palette → SC's plain bar shows
      // Paused, the line has settled almost flat: a few frames a second look the
      // same and spare the page 60 layouts a second (this loop was most of the
      // app's idle CPU). The play state is read 5 times a second, not every frame.
      if (t - prAt > 200) { prNow = playerProgress(); prAt = t; }
      if (prNow.paused && amp < 0.06) {
        if (!held) wait = 100;
        if (t - lastDraw < 250) return;
      }
      lastDraw = t;
      if (!ensure()) return;
      watchWidth();
      if (barW < 24) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(barW), H = 34;
      if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
        canvas.width = W * dpr; canvas.height = H * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // refresh the song accent occasionally (cheap-ish getComputedStyle)
      if (!(accentTick++ % 30)) {
        const c = getComputedStyle(document.documentElement).getPropertyValue('--sc-accent').trim();
        if (c) accent = c;
      }
      // played fraction straight from SC's own progress (follows the track exactly)
      if (held || t - fracAt > 100) {
        fracAt = t;
        const bar = document.querySelector('.playbackTimeline__progressBar');
        frac = bar ? bar.getBoundingClientRect().width / barW : 0;
        if (!isFinite(frac)) frac = 0;
        frac = Math.min(1, Math.max(0, frac));
      }

      const pr = prNow;
      const an = ensureAnalyser();
      let live = false;
      // (a Go+ song from YouTube isn't in SoundCloud's audio: the stand-in wave then)
      if (an && !pr.paused && !_yt) { an.getByteTimeDomainData(td); live = true; }
      amp += ((pr.paused ? 0.04 : 1) - amp) * 0.08; // ease in/out (flat when paused)

      const pad = 3, IW = Math.max(1, W - pad * 2), midY = H / 2, maxA = H * 0.40;
      // taper: 0 at both ends → the line meets the midline cleanly (no cut edges)
      const win = (nx) => Math.pow(Math.sin(Math.PI * Math.min(1, Math.max(0, nx))), 0.7);
      const sample = (nx) => live
        ? ((td[Math.min(td.length - 1, Math.round(nx * (td.length - 1)))] - 128) / 128) * 1.5
        : (Math.sin(nx * 6.3 + t * 0.0016) * 0.60 +
           Math.sin(nx * 13.1 - t * 0.0023) * 0.28 +
           Math.sin(nx * 21.0 + t * 0.0034) * 0.16);
      const yAt = (x) => {
        const nx = (x - pad) / IW;
        let v = sample(nx) * win(nx) * amp * maxA;
        if (v > maxA) v = maxA; else if (v < -maxA) v = -maxA;
        return midY + v;
      };
      const path = () => {
        ctx.beginPath();
        for (let x = pad; x <= W - pad; x += 2) { const y = yAt(x); x === pad ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
      };
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';

      // unplayed: dim, full span
      path();
      ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,0.20)'; ctx.shadowBlur = 0; ctx.stroke();

      // played: bright accent + glow, clipped to the progress region
      const pplayed = pad + frac * IW;
      if (frac > 0.001) {
        ctx.save();
        ctx.beginPath(); ctx.rect(0, 0, pplayed, H); ctx.clip();
        path();
        ctx.lineWidth = 2.4; ctx.strokeStyle = accent;
        ctx.shadowColor = accent; ctx.shadowBlur = 9; ctx.stroke();
        ctx.restore();
      }
      // playhead dot sitting on the line
      const py = yAt(pplayed);
      ctx.beginPath(); ctx.arc(pplayed, py, 3.4, 0, 6.2832);
      ctx.fillStyle = '#fff'; ctx.shadowColor = accent; ctx.shadowBlur = 11; ctx.fill();
    } catch (e) { /* keep the loop alive */ } finally { again(wait); }
  }
  requestAnimationFrame(frame);
}

// Interactive waveform: bars near the cursor rise up (a wave that follows the
// mouse). Overlay is pointer-events:none, so this never affects click-to-seek.
function setupWaveInteract() {
  let mx = -1, raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(apply); };
  function apply() {
    raf = 0;
    if (!effectOn('wave')) { document.querySelectorAll('.hoq-wave .bars i').forEach((b) => b.style.transform = ''); return; }
    document.querySelectorAll('.hoq-wave .bars').forEach((layer) => {
      const bars = layer.children, N = bars.length;
      for (let i = 0; i < N; i++) {
        if (mx < 0) { bars[i].style.transform = ''; continue; }
        const d = Math.abs(i / N - mx);
        const boost = d < 0.08 ? (1 - d / 0.08) : 0;   // ripple within ~8% of the cursor
        // LIFT the bars toward the cursor (a travelling crest) instead of scaling
        // their height — scaling made tall bars clip into a solid block.
        bars[i].style.transform = boost > 0 ? 'translateY(' + (-boost * 13).toFixed(1) + 'px)' : '';
      }
    });
  }
  document.addEventListener('mousemove', (e) => {
    const w = document.querySelector('.fullListenHero .waveform, .fullHero .waveform');
    if (!w) { if (mx !== -1) { mx = -1; schedule(); } return; }
    const r = w.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    const nx = inside ? (e.clientX - r.left) / r.width : -1;
    if (nx !== mx) { mx = nx; schedule(); }
  }, { passive: true });
}

function readZoom() { const z = parseFloat(localStorage.getItem('scZoom')); return isNaN(z) ? 1 : z; }
function applyZoom(z) {
  const v = Math.max(0.6, Math.min(1.4, Math.round(z * 20) / 20));
  document.documentElement.style.setProperty('--sc-list-zoom', v);
  localStorage.setItem('scZoom', String(v));
  const lbl = document.getElementById('sc-zoomval');
  if (lbl) lbl.textContent = Math.round(v * 100) + '%';
  return v;
}

// ---------------------------------------------------------------------------
// "Match song cover": pull the two dominant colors from the now-playing artwork
// and use them as the accent gradient, updating on each track change.
// ---------------------------------------------------------------------------
const _toHex = (c) => '#' + [c.r, c.g, c.b].map((x) => ('0' + Math.round(x).toString(16)).slice(-2)).join('');

// HSL helpers (hexToHue above only ever needed the hue).
function _hexToRgb(h) {
  h = (h || '').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function _rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h < 0 ? h + 360 : h, s, l];
}
function _hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
  return _toHex({ r: (seg[0] + m) * 255, g: (seg[1] + m) * 255, b: (seg[2] + m) * 255 });
}

// Greyscale artwork (pencil sketches, b&w photos) has no pixel that clears the
// chroma gate above, so extraction falls back to the flat image average — that is
// what washed the whole app grey and collapsed the gradient into one repeated
// stop. Lift weak colors to a saturation floor so they still read as a tint, keep
// the two stops apart so the gradient keeps its depth, and for genuinely
// achromatic art fall back to the accent the user actually picked rather than
// inventing a hue that isn't in the image.
const COVER_MIN_SAT = 0.42, COVER_MIN_L = 0.34, COVER_MAX_L = 0.72;
// The cover IS the page background, so a fixed brightness() is wrong: dark art
// blurs down to black and bright art washes out to haze. Aim the wash at a
// constant perceived lightness by dividing the target by the artwork's own
// luminance, so every cover lands in the same readable band.
function setBgBrightness(hex) {
  try {
    const rgb = _hexToRgb(hex);
    const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    const v = Math.max(0.5, Math.min(2.0, 0.36 / Math.max(0.06, lum)));
    document.documentElement.style.setProperty('--sc-bg-bright', v.toFixed(2));
  } catch (e) {}
}

function normalizeCoverColors(c1, c2) {
  const [h1, s1, l1] = _rgbToHsl(..._hexToRgb(c1));
  if (s1 < 0.06) {
    const saved = readAccent();
    return { c1: saved.c1, c2: saved.c2, grad: saved.grad };
  }
  const clampL = (l) => Math.min(COVER_MAX_L, Math.max(COVER_MIN_L, l));
  const a1 = _hslToHex(h1, Math.max(s1, COVER_MIN_SAT), clampL(l1));
  const [h2, s2, l2] = _rgbToHsl(..._hexToRgb(c2 || c1));
  let dh = Math.abs(h2 - h1);
  if (dh > 180) dh = 360 - dh;
  const a2 = (dh < 12 && Math.abs(l2 - l1) < 0.1)
    ? _hslToHex(h1 + 28, Math.max(s1, COVER_MIN_SAT), clampL(l1 + 0.14))
    : _hslToHex(h2, Math.max(s2, COVER_MIN_SAT * 0.8), clampL(l2));
  return { c1: a1, c2: a2, grad: true };
}

function coverColors(url, cb) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const S = 28;
      const cv = document.createElement('canvas');
      cv.width = S; cv.height = S;
      // willReadFrequently keeps this one off the graphics card. Reading it back from there
      // waits for everything the card still has to draw: 0.3 s of a frozen page at every new
      // song, 2 s at worst.
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, S, S);
      const d = ctx.getImageData(0, 0, S, S).data; // throws if CORS-tainted
      const buckets = {};
      let avg = { r: 0, g: 0, b: 0, n: 0 };
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (a < 200) continue;
        avg.r += r; avg.g += g; avg.b += b; avg.n++;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const sat = mx - mn, light = (mx + mn) / 2;
        if (sat < 42 || light < 28 || light > 235) continue; // skip greys / extremes
        const key = (r >> 5) + '_' + (g >> 5) + '_' + (b >> 5);
        const bk = buckets[key] || (buckets[key] = { r: 0, g: 0, b: 0, n: 0, sat: 0 });
        bk.r += r; bk.g += g; bk.b += b; bk.n++; bk.sat += sat;
      }
      const arr = Object.values(buckets).map((bk) => ({
        r: bk.r / bk.n, g: bk.g / bk.n, b: bk.b / bk.n, score: bk.sat,
      })).sort((x, y) => y.score - x.score);
      if (arr.length === 0) {
        if (avg.n) { const c = { r: avg.r / avg.n, g: avg.g / avg.n, b: avg.b / avg.n }; cb({ c1: _toHex(c), c2: _toHex(c), avg: _toHex(c) }); }
        else cb(null);
        return;
      }
      // `avg` is every pixel, not just the chromatic ones — it's the honest
      // measure of how dark the artwork actually is, which is what the blurred
      // background needs (the dominant colour is picked for chroma, not lightness).
      const avgHex = avg.n ? _toHex({ r: avg.r / avg.n, g: avg.g / avg.n, b: avg.b / avg.n }) : null;
      cb({ c1: _toHex(arr[0]), c2: _toHex(arr[1] || arr[0]), avg: avgHex });
    } catch (e) { cb(null); } // CORS-tainted canvas
  };
  img.onerror = () => cb(null);
  img.src = url;
}

// The cover of the track page you are LOOKING at, which is not necessarily the
// one playing — opening a song should hand the whole app that song's colors even
// before you hit play. On the new webi V2 page the hero artwork lives inside the
// same-origin iframe, so we have to reach in for it; the legacy hero is a plain
// background-image on a span.
const NOT_A_TRACK = /^(you|discover|feed|search|stream|library|upload|settings|pages|tags|n|messages|notifications)$/i;
function pageCoverUrl() {
  const seg = location.pathname.split('/').filter(Boolean);
  if (seg.length !== 2 || NOT_A_TRACK.test(seg[0]) || seg[1] === 'sets') return null;
  const big = (u) => u.replace(/-t\d+x\d+\./, '-t500x500.').replace(/-large\./, '-t500x500.');
  // Order matters: the track header also holds the commenter avatars pinned over
  // the waveform and the comment-box avatar, and both sit BEFORE the artwork in
  // DOM order. The artwork is the one SoundCloud marks high-priority and loads
  // with crossorigin (it feeds their own colour sampling); "artworks-" in the
  // path is the fallback tell.
  const HERO = [
    'section[aria-label="Track header"] img[fetchpriority="high"][crossorigin]',
    'section[aria-label="Track header"] img[src*="artworks-"]',
    'img[fetchpriority="high"][crossorigin][src*="sndcdn"]',
  ];
  for (const f of document.querySelectorAll('iframe')) {
    let d = null;
    try { d = f.contentDocument; } catch (e) { continue; } // cross-origin
    if (!d) continue;
    for (const sel of HERO) {
      const img = d.querySelector(sel);
      if (img && img.src) return big(img.src);
    }
  }
  const hero = document.querySelector(
    '.fullHero__artwork span, .fullListenHero .image__full span, .listenArtworkWall span');
  if (hero) {
    const m = (getComputedStyle(hero).backgroundImage || '').match(/url\(["']?(https?:[^"')]+)/);
    if (m) return big(m[1]);
  }
  return null;
}

function currentCoverUrl(raw) {
  const scope = document.querySelector('.playbackSoundBadge, .playControls');
  if (!scope) return null;
  // the cover says its address itself; asking every element in the bar for its style is slow
  const art = scope.querySelector('.playbackSoundBadge .sc-artwork[style*="url("]');
  const own = art && (art.style.backgroundImage || '').match(/url\(["']?(https?:[^"')]+)["']?\)/);
  if (own) return raw ? own[1] : own[1].replace(/-t\d+x\d+\./, '-t200x200.').replace(/-large\./, '-t200x200.');
  const els = scope.querySelectorAll('span, div, a, .sc-artwork, .image');
  for (const el of els) {
    const bg = getComputedStyle(el).backgroundImage || '';
    const m = bg.match(/url\(["']?(https?:[^"')]+)["']?\)/);
    if (m) return raw ? m[1] : m[1].replace(/-t\d+x\d+\./, '-t200x200.').replace(/-large\./, '-t200x200.');
  }
  return null;
}

// The C# host delivers colors here when JS can't read the pixels (CORS).
window.__scCoverColors = function (c1, c2) {
  setBgBrightness(c1);                 // raw colour: reflects the actual artwork
  const n = normalizeCoverColors(c1, c2);
  setWaveHue(n.c1); // waveform always tracks the cover
  if (localStorage.getItem('scMatchCover') === '1') {
    applyAccent(n, true);
  }
};

function ensureBg() {
  let bg = document.getElementById('sc-bg');
  if (!bg) { bg = document.createElement('div'); bg.id = 'sc-bg'; document.body.appendChild(bg); }
  return bg;
}

function applyCoverBgState() {
  const custom = localStorage.getItem('scCustomBg');
  const coverOn = localStorage.getItem('scCoverBg') === '1';
  const on = coverOn || !!custom;
  document.documentElement.classList.toggle('sc-coverbg', on);
  document.documentElement.classList.toggle('sc-custombg', !!custom);
  const bg = ensureBg();
  if (custom) bg.style.backgroundImage = 'url("' + custom + '")';
}

// Set (or clear) a custom image/GIF background.
function setCustomBg(val) {
  if (val) {
    try { localStorage.setItem('scCustomBg', val); } catch (e) { /* too big to persist */ }
    document.documentElement.classList.add('sc-coverbg', 'sc-custombg');
    ensureBg().style.backgroundImage = 'url("' + val + '")';
  } else {
    localStorage.removeItem('scCustomBg');
    document.documentElement.classList.remove('sc-custombg');
    applyCoverBgState();
    _lastCover = null; matchTick();
  }
}

let _lastCover = null;
function matchTick() {
  const matchOn = localStorage.getItem('scMatchCover') === '1';
  const bgOn = localStorage.getItem('scCoverBg') === '1';
  // What's PLAYING owns the accent — clicking into a song shouldn't repaint the
  // app away from the track you're actually listening to. Only when nothing is
  // playing does the page you're looking at decide the colours.
  const url = currentCoverUrl() || pageCoverUrl();
  if (!url || url === _lastCover) return;
  _lastCover = url;
  if (bgOn && !localStorage.getItem('scCustomBg')) {
    const bg = document.getElementById('sc-bg');
    if (bg) bg.style.backgroundImage = 'url("' + url + '")'; // CSS bg = no CORS issue
  }
  // Always sample the cover: drives the waveform hue, and the accent too when
  // match-cover mode is on. (CORS-tainted → C# host samples + calls __scCoverColors.)
  // The colours come from the copy the player bar already shows (cached, and
  // 28px is all the sampler needs): fetching the 200px one first made the
  // accent trail the song by seconds on the phone, where it loads via the proxy.
  const sample = (currentCoverUrl() === url && currentCoverUrl(true)) || url;
  coverColors(sample, (cols) => {
    if (cols) {
      setBgBrightness(cols.avg || cols.c1);   // whole-image average when we have it
      const n = normalizeCoverColors(cols.c1, cols.c2);
      setWaveHue(n.c1);
      if (matchOn) applyAccent(n, true);
    } else {
      scPost('cover:' + url);
    }
  });
}

// ---------------------------------------------------------------------------
// Audio-ad UI. The actual muting/fast-forwarding runs in the injected page-world
// __scAdKiller script (it can reach SoundCloud's detached media objects — there
// are no <audio> elements in the DOM). Here we just create the badge it toggles
// and let the manual button signal it via a shared-DOM CustomEvent.
// ---------------------------------------------------------------------------
function ensureAdBadge() {
  let b = document.getElementById('sc-ad-badge');
  if (b) return b;
  b = document.createElement('div');
  b.id = 'sc-ad-badge';
  b.textContent = '⏩ Skipping ad…';
  b.style.cssText =
    'position:fixed;bottom:72px;left:50%;transform:translateX(-50%);' +
    'z-index:2147483646;background:var(--sc-accent,#ff5500);color:#fff;' +
    'font:600 12px Inter,Arial,sans-serif;padding:6px 13px;border-radius:20px;' +
    'box-shadow:0 4px 16px rgba(0,0,0,.5);display:none;pointer-events:none;';
  document.body.appendChild(b);
  return b;
}

// Manual "kill the ad now" — signals the page-world killer to force mute + 16x.
function skipAdManual() {
  document.dispatchEvent(new CustomEvent('sc-kill-ad'));
}

// localStorage keys that are the app's own (everything else is SoundCloud's):
// hoq*, the scFx_* effect switches, and the sc* look/volume settings.
const HOQ_OWN_KEY = /^(hoq|scFx_|sc(Accent|MatchCover|CoverBg|CustomBg|Zoom|Vol)$)/;

// ---------------------------------------------------------------------------
// Custom titlebar + palette panel
// ---------------------------------------------------------------------------
function buildTitlebar() {
  if (document.getElementById('sc-titlebar')) return;

  const bar = document.createElement('div');
  bar.id = 'sc-titlebar';
  bar.innerHTML = `
    <style>
      /* Merged with the SC header: transparent overlay, only our controls are
         visible + clickable; the rest lets header clicks through. */
      #sc-titlebar {
        position: fixed; top: 0; left: 0; right: 0; height: 48px;
        background: transparent; border: 0;
        display: flex; align-items: center; z-index: 2147483647; pointer-events: none;
        font-family: Inter, -apple-system, Segoe UI, Arial, sans-serif; color: #ddd;
        user-select: none;
      }
      #sc-titlebar .sc-tb-btn, #sc-titlebar .sc-tb-lights,
      #sc-titlebar .sc-tb-lights .sc-light { pointer-events: auto; }
      #sc-titlebar .sc-tb-brand { display: none; } /* SC logo is the brand now */
      #sc-titlebar .sc-tb-logo {
        width: 22px; height: 22px; object-fit: contain; display: block;
        filter: drop-shadow(0 0 5px rgba(90,160,255,0.4));
      }
      #sc-titlebar .sc-tb-spacer { flex: 1; }
      /* same tile as the header's icon buttons (34px, grey, soft hover tile) */
      #sc-titlebar .sc-tb-btn {
        width: 34px; height: 34px; padding: 0; margin: 0 2px; border-radius: 10px;
        display: flex; align-items: center; justify-content: center;
        background: transparent; border: 0; color: #a6a6b0; cursor: pointer;
        transition: background .12s ease, color .12s ease;
      }
      #sc-titlebar .sc-tb-btn svg { width: 16px; height: 16px; display: block; }
      #sc-titlebar .sc-tb-btn:hover { background: rgba(255,255,255,0.08); color: #fff; }
      #sc-titlebar .sc-tb-skipad:hover { color: var(--sc-accent, #ff5500); }
      #sc-titlebar .sc-tb-accentdot { fill: var(--sc-accent, #ff5500); }
      /* macOS-style window controls, calm like the rest of the header: soft grey
         dots at rest (like an inactive Mac window); hovering the group brings
         back red / yellow / green with their glyphs. A hairline sets them apart
         from the header's icon groups. */
      #sc-titlebar .sc-tb-lights { position: relative; display: flex; align-items: center; gap: 8px; height: 34px;
        margin-left: 10px; padding: 0 14px 0 12px; }
      #sc-titlebar .sc-tb-lights::before { content: ''; position: absolute; left: 0; top: 9px; bottom: 9px; width: 1px; background: rgba(255,255,255,0.12); }
      #sc-titlebar .sc-light {
        width: 12px; height: 12px; border-radius: 50%; border: 0; padding: 0; cursor: pointer;
        display: flex; align-items: center; justify-content: center; position: relative;
        background: rgba(255,255,255,0.2); box-shadow: inset 0 0 0 0.5px rgba(255,255,255,0.08);
        transition: background .14s ease, box-shadow .14s ease, transform .12s ease;
      }
      #sc-titlebar .sc-tb-lights:hover .sc-tb-close.sc-light { background: #ff5f57; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.2); }
      #sc-titlebar .sc-tb-lights:hover .sc-tb-min.sc-light { background: #febc2e; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.2); }
      #sc-titlebar .sc-tb-lights:hover .sc-tb-max.sc-light { background: #28c840; box-shadow: inset 0 0 0 0.5px rgba(0,0,0,0.2); }
      #sc-titlebar .sc-light:active { transform: scale(.9); }
      #sc-titlebar .sc-light span {
        font-size: 9px; line-height: 0; font-weight: 800; color: rgba(0,0,0,0.6);
        display: flex; align-items: center; justify-content: center;
        opacity: 0; transition: opacity .1s ease;
      }
      #sc-titlebar .sc-light span svg { width: 8px; height: 8px; display: block; }
      #sc-titlebar .sc-tb-lights:hover .sc-light span { opacity: 1; }

      #sc-palette {
        position: fixed; top: 52px; right: 12px; z-index: 2147483647;
        background: rgba(14,14,18,0.55);
        backdrop-filter: blur(24px) saturate(1.5); -webkit-backdrop-filter: blur(24px) saturate(1.5);
        border: 1px solid rgba(255,255,255,0.10); border-radius: 16px;
        padding: 12px 14px; width: 470px; display: none;
        max-height: calc(100vh - 66px); overflow-y: auto; overscroll-behavior: contain;
        scrollbar-width: thin !important;
        scrollbar-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) transparent !important;
        box-shadow: 0 22px 60px rgba(0,0,0,.6);
        font-family: Inter, -apple-system, Arial, sans-serif; color: #e8e8ea; font-size: 12px;
        -webkit-app-region: no-drag;
        animation: scPalIn .16s ease;
      }
      @keyframes scPalIn { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
      #sc-palette.open { display: block; }
      /* Rows carry padding + a 1px border; without border-box each one renders
         wider than its grid track and bleeds into the neighbouring column. */
      #sc-palette, #sc-palette *, #sc-palette *::before, #sc-palette *::after {
        box-sizing: border-box;
      }

      /* --- Palette adopted by the Social/Settings tab ---------------------
         Same element, same handlers; it just stops being a floating popup and
         becomes an inline block that can breathe. The tab scrolls, so none of
         the popup's height clamping is needed (that was what clipped rows). */
      #hoq-discord .hoq-settings-host #sc-palette {
        position: static !important; display: block !important;
        width: auto !important; max-width: none !important;
        max-height: none !important; overflow: visible !important;
        background: transparent !important;
        backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
        border: 0 !important; border-radius: 0 !important;
        box-shadow: none !important; padding: 0 !important;
        animation: none !important; font-size: 12px;
      }
      /* The card already has a "Settings" label above it. */
      #hoq-discord .hoq-settings-host #sc-palette > h4 { display: none !important; }
      #hoq-discord .hoq-settings-host #sc-palette .section-label {
        margin: 16px 0 7px !important;
        /* The tab sits on the cover wash, which can be light — the popup's mid
           grey vanished on bright artwork, so lift it and anchor it with a shadow. */
        font-size: 10px !important;
        color: rgba(255,255,255,0.74) !important;
        text-shadow: 0 1px 3px rgba(0,0,0,0.55) !important;
      }
      #hoq-discord .hoq-settings-host #sc-palette .section-label:first-of-type { margin-top: 2px !important; }
      /* Fill the tab's width instead of forcing two cramped columns. */
      #hoq-discord .hoq-settings-host #sc-palette .pal-grid {
        grid-template-columns: repeat(3, 1fr) !important;
        gap: 8px 18px !important;
      }
      #hoq-discord .hoq-settings-host #sc-palette .row {
        padding: 7px 11px !important;
      }
      #hoq-discord .hoq-settings-host #sc-palette .pal-grid .row { margin: 0 !important; }
      /* Keep the full-width singles on the same column rhythm as the grids
         (2 cols = 232+232+18) instead of stretching across the whole tab. */
      #hoq-discord .hoq-settings-host #sc-palette > .row,
      #hoq-discord .hoq-settings-host #sc-palette > .bgurl,
      #hoq-discord .hoq-settings-host #sc-palette > .pal-note,
      #hoq-discord .hoq-settings-host #sc-palette > .btn-2up { max-width: calc(66.667% - 6px); }
      #sc-palette h4 {
        margin: 1px 0 8px; font-size: 10.5px; font-weight: 700; color: #fff;
        letter-spacing: 1.3px; text-transform: uppercase; display: flex; align-items: center; gap: 7px;
      }
      #sc-palette h4::before {
        content: ''; width: 7px; height: 7px; border-radius: 50%;
        background: var(--sc-accent, #ff5500); box-shadow: 0 0 8px var(--sc-accent, #ff5500);
      }
      #sc-palette .row {
        display: flex; align-items: center; justify-content: space-between;
        margin: 4px 0; padding: 8px 12px; background: rgba(255,255,255,0.045);
        border: 1px solid rgba(255,255,255,0.07);
        border-radius: 10px; font-weight: 500; font-size: 12px; color: #e9e9ee;
        transition: background .14s ease, border-color .14s ease;
      }
      #sc-palette .row:hover { background: rgba(255,255,255,0.075); border-color: rgba(255,255,255,0.12); }
      /* multi-column grid for the toggles */
      #sc-palette .pal-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 16px; }
      #sc-palette .pal-grid .row { margin: 0; gap: 10px; padding: 8px 12px; }
      #sc-palette .pal-grid .row span {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
      }
      #sc-palette input[type=color] {
        width: 34px; height: 24px; border: 1px solid rgba(255,255,255,0.15);
        border-radius: 6px; background: none; cursor: pointer; padding: 0;
      }
      #sc-palette input[type=color]::-webkit-color-swatch { border: 0; border-radius: 5px; }
      #sc-palette input[type=color]::-webkit-color-swatch-wrapper { padding: 2px; }
      #sc-palette label { display: flex; align-items: center; gap: 7px; cursor: pointer; }
      #sc-palette label { justify-content: space-between; width: 100%; }
      /* ===== toggle: a hollow OUTLINED pill when OFF (dim recessed dot) that snaps
         to a clean SOLID accent when ON (the dot grows into a bright white knob).
         No glow bloom — reads crisp against the frosted rows. ===== */
      #sc-palette input[type=checkbox] {
        appearance: none; -webkit-appearance: none; flex: none; cursor: pointer;
        box-sizing: border-box; width: 42px; height: 23px; border-radius: 23px;
        position: relative; margin: 0; background: rgba(255,255,255,0.04);
        border: 1.5px solid rgba(255,255,255,0.24);
        transition: background .2s ease, border-color .2s ease;
      }
      #sc-palette input[type=checkbox]:hover { border-color: rgba(255,255,255,0.44); background: rgba(255,255,255,0.07); }
      #sc-palette input[type=checkbox]::after {
        content: ''; position: absolute; top: 4px; left: 4px; width: 11px; height: 11px;
        border-radius: 50%; background: rgba(255,255,255,0.5);
        transition: transform .26s cubic-bezier(.34,1.55,.64,1),
          width .16s ease, height .16s ease, top .16s ease, left .16s ease, background .2s ease;
      }
      #sc-palette input[type=checkbox]:checked {
        background: var(--sc-accent, #ff5500);
        border-color: var(--sc-accent, #ff5500);
        box-shadow: 0 0 10px color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent);
      }
      #sc-palette input[type=checkbox]:checked::after {
        width: 16px; height: 16px; top: 2px; left: 2px; background: #fff;
        box-shadow: 0 1px 3px rgba(0,0,0,0.5);
        transform: translateX(19px);
      }
      #sc-palette input[type=checkbox]:focus-visible {
        outline: 2px solid color-mix(in srgb, var(--sc-accent, #ff5500) 70%, transparent); outline-offset: 2px;
      }
      #sc-palette .swatches {
        display: grid; grid-template-columns: repeat(8, 1fr); gap: 7px; margin: 14px 2px 6px;
      }
      #sc-palette .sw {
        width: 20px; height: 20px; border-radius: 50%; cursor: pointer;
        border: 2px solid transparent; box-shadow: 0 0 0 1px rgba(255,255,255,0.12);
        transition: transform .12s ease, box-shadow .12s ease;
      }
      #sc-palette .sw:hover { transform: scale(1.18); }
      #sc-palette .sw.sel { border-color: #fff; box-shadow: 0 0 0 2px var(--sc-accent, #ff5500); }
      #sc-palette .bgurl {
        width: 100%; box-sizing: border-box; margin: 3px 0 0; padding: 7px 10px;
        border-radius: 8px; border: 1px solid rgba(255,255,255,0.1);
        background: rgba(255,255,255,0.05); color: #e4e4e6; font-size: 12px; outline: none;
      }
      #sc-palette .bgurl:focus { border-color: var(--sc-accent, #ff5500); }
      /* two buttons side-by-side (background + reset rows) to save vertical space */
      #sc-palette .btn-2up { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 6px; }
      #sc-palette .btn-2up button { width: 100% !important; margin: 0 !important; }
      #sc-palette button.bgpick, #sc-palette button.bgclear {
        width: 100%; padding: 7px 8px; border-radius: 8px; cursor: pointer;
        font-size: 12px; font-weight: 600; border: 1px solid rgba(255,255,255,0.09);
        background: rgba(255,255,255,0.06); color: #ccc; transition: all .12s ease;
      }
      #sc-palette button.bgpick:hover { background: rgba(255,255,255,0.12); color: #fff; }
      #sc-palette button.bgclear { background: rgba(255,90,90,0.08); color: #ff9a9a; border-color: rgba(255,90,90,0.25); }
      #sc-palette button.bgclear:hover { background: rgba(255,90,90,0.18); color: #fff; }
      #sc-palette button.reset, #sc-palette button.fixblock {
        width: 100%; padding: 8px; border-radius: 9px; cursor: pointer;
        font-size: 12px; font-weight: 600; transition: all .12s ease;
      }
      #sc-palette button.reset { background: rgba(255,255,255,0.06); color: #ccc; border: 1px solid rgba(255,255,255,0.09); }
      #sc-palette button.reset:hover { background: rgba(255,255,255,0.11); color: #fff; }
      #sc-palette button.fixblock {
        background: rgba(255,120,40,0.1); color: #ffb37a; border: 1px solid rgba(255,120,40,0.28);
      }
      #sc-palette button.fixblock:hover { background: rgba(255,120,40,0.2); color: #fff; }
      /* Settings → Appearance: cards of rows (a name, one line on what it does, the
         control on the right), the same as Discord Rich Presence and the rest. */
      #sc-palette .hoq-ap { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 26px 26px; align-items: start; font-size: 13px; }
      #sc-palette .hoq-ap-sec.is-wide { grid-column: 1 / -1; }
      #sc-palette .hoq-ap-h { margin: 0 0 11px; font-size: 15px; font-weight: 700; letter-spacing: -.1px; color: #f3f3f5; }
      #sc-palette .hoq-ap-card { padding: 2px 16px; border-radius: 14px; background: rgba(14,14,16,0.62); border: 1px solid rgba(255,255,255,0.07); }
      #sc-palette .hoq-ap-card.is-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); column-gap: 32px; }
      #sc-palette .hoq-ap-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 0; padding: 12px 0;
        border-top: 1px solid rgba(255,255,255,0.06); }
      #sc-palette label.hoq-ap-row { cursor: pointer; }
      #sc-palette .hoq-ap-card > .hoq-ap-row:first-child,
      #sc-palette .hoq-ap-card.is-grid > .hoq-ap-row:nth-child(2) { border-top: 0; }
      #sc-palette .hoq-ap-row > span:first-child { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      #sc-palette .hoq-ap-row b { color: #f1f1f3; font-size: 13.5px; font-weight: 600; }
      #sc-palette .hoq-ap-row em { font-style: normal; color: #9b9ba3; font-size: 12px; line-height: 1.4; }
      #sc-palette .hoq-ap-row.is-stack { flex-direction: column; align-items: stretch; gap: 10px; }
      #sc-palette .hoq-ap-ctl { display: flex; align-items: center; gap: 7px; flex: none; }
      #sc-palette .hoq-ap .sw { padding: 0; }
      #sc-palette .hoq-ap-bg { display: flex; gap: 8px; }
      #sc-palette .hoq-ap .bgurl { flex: 1 1 auto; min-width: 0; width: auto; height: 32px; margin: 0; padding: 0 11px; font-size: 13px; }
      #sc-palette .hoq-ap button.bgpick, #sc-palette .hoq-ap button.bgclear, #sc-palette .hoq-ap button.reset, #sc-palette .hoq-ap button.fixblock {
        width: auto; flex: none; height: 32px; padding: 0 14px; border: 0; border-radius: 8px; background: rgba(255,255,255,0.08); color: #f1f1f3;
        font: 600 12.5px Inter,-apple-system,"Segoe UI",Arial,sans-serif; white-space: nowrap; }
      #sc-palette .hoq-ap button.bgpick:hover, #sc-palette .hoq-ap button.reset:hover, #sc-palette .hoq-ap button.fixblock:hover { background: rgba(255,255,255,0.14); color: #fff; }
      #sc-palette .hoq-ap button.bgclear { background: transparent; color: #ff9b9b; }
      #sc-palette .hoq-ap button.bgclear:hover, #sc-palette .hoq-ap button.fixblock.is-armed { background: rgba(255,90,90,0.14); color: #ffb3b3; }
      #sc-palette .hoq-ap .zoomctl b { min-width: 46px; text-align: center; color: #fff; font-variant-numeric: tabular-nums; }
      #sc-palette .hoq-ap .zmb { width: 32px; height: 32px; border: 0; border-radius: 8px; background: rgba(255,255,255,0.08); font-size: 16px; }
      #sc-palette .hoq-ap .zmb:hover { background: rgba(255,255,255,0.14); color: #fff; }
      @media (max-width: 900px) {
        #sc-palette .hoq-ap, #sc-palette .hoq-ap-card.is-grid { grid-template-columns: minmax(0, 1fr); }
        #sc-palette .hoq-ap-card.is-grid > .hoq-ap-row:nth-child(2) { border-top: 1px solid rgba(255,255,255,0.06); }
      }
      html.hoq-mobile #sc-palette .hoq-ap, html.hoq-mobile #sc-palette .hoq-ap-card.is-grid { grid-template-columns: minmax(0, 1fr); }
      /* a phone: the control goes under its words when both don't fit on one line */
      html.hoq-mobile #sc-palette .hoq-ap-row { flex-wrap: wrap; row-gap: 10px; }
      html.hoq-mobile #sc-palette .hoq-ap-row:not(.is-stack) > span:first-child { flex: 1 1 180px; }
      html.hoq-mobile #sc-palette .hoq-ap-bg { flex-wrap: wrap; }
      html.hoq-mobile #sc-palette .hoq-ap .bgurl { flex: 1 1 100%; }
      html.hoq-mobile #sc-palette .hoq-ap-card.is-grid > .hoq-ap-row:nth-child(2) { border-top: 1px solid rgba(255,255,255,0.06); }
      html.hoq-mobile #sc-palette .hoq-ap-row .hoq-ap-ctl { flex-wrap: wrap; justify-content: flex-end; }
      #sc-palette .zoomctl { display: flex; align-items: center; gap: 8px; }
      #sc-palette .zmb {
        width: 24px; height: 24px; border-radius: 6px; cursor: pointer; font-size: 14px;
        border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.06); color: #ddd;
        display: flex; align-items: center; justify-content: center; line-height: 1;
      }
      #sc-palette .zmb:hover { background: rgba(255,255,255,0.15); color: #fff; }
      #sc-palette #sc-zoomval { min-width: 42px; text-align: center; font-size: 12px; font-weight: 600; }
      #sc-palette .gradctl { display: flex; align-items: center; gap: 10px; }
      #sc-palette .section-label {
        font-size: 9.5px; text-transform: uppercase; letter-spacing: 1.4px;
        color: #7a7a7c; margin: 9px 2px 5px; font-weight: 700;
      }
      #sc-palette .section-label:first-of-type { margin-top: 4px; }
    </style>
    <div class="sc-tb-brand">holdonquietly</div>
    <div class="sc-tb-spacer"></div>
    <button class="sc-tb-btn sc-tb-skipad" title="Kill current ad (mute + fast-forward)">
      <svg class="lucide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 4v16"/><path d="M6.029 4.285A2 2 0 0 0 3 6v12a2 2 0 0 0 3.029 1.715l9.997-5.998a2 2 0 0 0 .003-3.432z"/></svg></button>
    <div class="sc-tb-lights">
      <button class="sc-light sc-tb-close" title="Close"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></span></button>
      <button class="sc-light sc-tb-min" title="Minimize"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg></span></button>
      <button class="sc-light sc-tb-max" title="Maximize"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3"/></svg></span></button>
    </div>
  `;
  document.body.appendChild(bar);

  const panel = document.createElement('div');
  panel.id = 'sc-palette';
  const presets = ['#ff5500', '#1db954', '#3b82f6', '#a855f7', '#ef4444', '#eab308', '#ec4899', '#14b8a6'];
  panel.innerHTML = `
    <h4>Appearance</h4>
    <div class="hoq-ap">
      <section class="hoq-ap-sec">
        <div class="hoq-ap-h">Colour</div>
        <div class="hoq-ap-card">
          <div class="hoq-ap-row"><span><b>Accent</b><em>Buttons, links, the progress bar and highlights.</em></span>
            <span class="hoq-ap-ctl">${presets.map((c) => '<button type="button" class="sw" data-c="' + c + '" style="background:' + c + '" title="' + c + '"></button>').join('')}<input type="color" id="sc-c1" title="Any colour"></span></div>
          <div class="hoq-ap-row"><span><b>Gradient</b><em>Blends a second colour into the accent.</em></span>
            <span class="hoq-ap-ctl gradctl"><input type="color" id="sc-c2" title="Second colour"><input type="checkbox" id="sc-grad"></span></div>
          <label class="hoq-ap-row"><span><b>Match song cover</b><em>The accent follows the colours of what's playing.</em></span><input type="checkbox" id="sc-match"></label>
        </div>
      </section>
      <section class="hoq-ap-sec">
        <div class="hoq-ap-h">Background</div>
        <div class="hoq-ap-card">
          <label class="hoq-ap-row"><span><b>Blurred cover</b><em>The song's artwork, blurred, behind everything.</em></span><input type="checkbox" id="sc-coverbg"></label>
          <div class="hoq-ap-row is-stack"><span><b>Your own picture</b><em>An image or GIF instead: paste a link, or choose one from your PC.</em></span>
            <div class="hoq-ap-bg"><input type="text" id="sc-bgurl" class="bgurl" placeholder="https://… image or GIF link" spellcheck="false">
              <button type="button" class="bgpick">Choose…</button><button type="button" class="bgclear">Remove</button></div></div>
        </div>
      </section>
      <section class="hoq-ap-sec is-wide">
        <div class="hoq-ap-h">Effects</div>
        <div class="hoq-ap-card is-grid">
          <label class="hoq-ap-row"><span><b>Visualizer</b><em>Bars that move with the music.</em></span><input type="checkbox" id="sc-fx-viz"></label>
          <label class="hoq-ap-row"><span><b>Interactive waveform</b><em>The waveform lights up under your mouse.</em></span><input type="checkbox" id="sc-fx-wave"></label>
          <label class="hoq-ap-row"><span><b>3D covers</b><em>Covers tilt toward your mouse.</em></span><input type="checkbox" id="sc-fx-tilt"></label>
          <label class="hoq-ap-row"><span><b>3D tabs</b><em>Profile and Library tabs lift toward your mouse.</em></span><input type="checkbox" id="sc-fx-tabtilt"></label>
          <label class="hoq-ap-row"><span><b>Speaker pulse</b><em>The volume button glows with the beat.</em></span><input type="checkbox" id="sc-fx-pulse"></label>
          <label class="hoq-ap-row"><span><b>Animations</b><em>Smooth fades and slides around the app.</em></span><input type="checkbox" id="sc-fx-anim"></label>
          <label class="hoq-ap-row"><span><b>Scroll long titles</b><em>A title too long for the player slides so you can read it.</em></span><input type="checkbox" id="sc-fx-mq"></label>
          <label class="hoq-ap-row"><span><b>Accent glow</b><em>A soft glow in your colour on headings and buttons.</em></span><input type="checkbox" id="sc-fx-glow"></label>
          <label class="hoq-ap-row"><span><b>Rounded corners</b><em>On covers and cards.</em></span><input type="checkbox" id="sc-fx-round"></label>
          <label class="hoq-ap-row"><span><b>Row highlight</b><em>Lights up the song row under your mouse.</em></span><input type="checkbox" id="sc-fx-hover"></label>
          <label class="hoq-ap-row"><span><b>Frosted bars</b><em>See-through, blurred header and player.</em></span><input type="checkbox" id="sc-fx-frost"></label>
          <label class="hoq-ap-row"><span><b>Banner fade</b><em>Profile banners fade into the page.</em></span><input type="checkbox" id="sc-fx-herofade"></label>
          <label class="hoq-ap-row"><span><b>Room glow</b><em>Your colour glows softly in from the edges.</em></span><input type="checkbox" id="sc-fx-ambient"></label>
          <label class="hoq-ap-row"><span><b>Black and white covers</b><em>All artwork in greyscale.</em></span><input type="checkbox" id="sc-fx-gray"></label>
        </div>
      </section>
      <section class="hoq-ap-sec">
        <div class="hoq-ap-h">Size and speed</div>
        <div class="hoq-ap-card">
          <div class="hoq-ap-row"><span><b>Song list size</b><em>Bigger or smaller rows in song lists.</em></span><span class="hoq-ap-ctl zoomctl">
            <button type="button" class="zmb" data-z="-1" title="Smaller">&minus;</button><b id="sc-zoomval">100%</b><button type="button" class="zmb" data-z="1" title="Bigger">+</button></span></div>
          <label class="hoq-ap-row"><span><b>Low-end mode</b><em>Turns off the moving background, blur, visualizer and animations to save your graphics card and memory.</em></span><input type="checkbox" id="sc-fx-lowend"></label>
        </div>
      </section>
      <section class="hoq-ap-sec">
        <div class="hoq-ap-h">Fix problems</div>
        <div class="hoq-ap-card">
          <div class="hoq-ap-row"><span><b>Reset colour</b><em>Back to SoundCloud orange, no gradient.</em></span><button type="button" class="reset">Reset</button></div>
          <div class="hoq-ap-row"><span><b>SoundCloud says you're blocked</b><em>Clears SoundCloud's cookies and cache, then reloads. Your settings and stats stay; you'll need to sign in again.</em></span><button type="button" class="fixblock">Fix</button></div>
        </div>
      </section>
    </div>
  `;
  document.body.appendChild(panel);

  // Manual ad-kill
  bar.querySelector('.sc-tb-skipad').addEventListener('click', () => skipAdManual());

  // Drag the frameless window by the titlebar (WebView2 has no app-region drag).
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.sc-tb-btn, .sc-light, #sc-palette')) return; // not on buttons
    scPost('win:drag');
  });
  bar.addEventListener('dblclick', (e) => {
    if (e.target.closest('.sc-tb-btn, .sc-light, #sc-palette')) return;
    window.scDesktop.maximize();
  });
  // Merged bar: drag / maximize by empty areas of the SC header too (event
  // listeners only — never mutate SC's React DOM).
  const hdrNoDrag = 'a, button, input, textarea, select, [role="button"], .headerSearch, .header__userNav, #sc-titlebar, #sc-palette';
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !e.target.closest('.header')) return;
    if (e.target.closest(hdrNoDrag)) return;
    scPost('win:drag');
  });
  document.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.header') || e.target.closest(hdrNoDrag)) return;
    window.scDesktop.maximize();
  });

  // Window controls
  bar.querySelector('.sc-tb-min').addEventListener('click', () => window.scDesktop.minimize());
  bar.querySelector('.sc-tb-max').addEventListener('click', () => window.scDesktop.maximize());
  bar.querySelector('.sc-tb-close').addEventListener('click', () => window.scDesktop.close());
  // Settings live in the Social/Settings tab now, so the gear is just a shortcut
  // to it rather than a second place the same controls can appear.
  // No titlebar gear any more — the Social/Settings tab is the single entry
  // point, so the palette is never a floating panel and needs no dismiss logic.

  // Palette wiring
  const c1 = panel.querySelector('#sc-c1');
  const c2 = panel.querySelector('#sc-c2');
  const grad = panel.querySelector('#sc-grad');
  const state = readAccent();
  c1.value = state.c1;
  c2.value = state.c2;
  grad.checked = state.grad;

  const match = panel.querySelector('#sc-match');
  match.checked = localStorage.getItem('scMatchCover') === '1';

  const markSel = () => panel.querySelectorAll('.sw').forEach((sw) =>
    sw.classList.toggle('sel', sw.dataset.c.toLowerCase() === c1.value.toLowerCase()));
  // Manual change -> turn OFF match-cover mode.
  const push = () => {
    if (match.checked) { match.checked = false; localStorage.setItem('scMatchCover', '0'); }
    applyAccent({ c1: c1.value, c2: c2.value, grad: grad.checked });
    markSel();
  };
  c1.addEventListener('input', push);
  c2.addEventListener('input', push);
  grad.addEventListener('change', push);
  panel.querySelectorAll('.sw').forEach((sw) =>
    sw.addEventListener('click', () => {
      c1.value = sw.dataset.c;
      push();
    })
  );
  markSel();

  // Match-song-cover toggle.
  match.addEventListener('change', () => {
    localStorage.setItem('scMatchCover', match.checked ? '1' : '0');
    if (match.checked) { _lastCover = null; matchTick(); }
    else applyAccent(readAccent()); // restore saved manual color
  });

  // Blurred-cover-background toggle.
  const coverbg = panel.querySelector('#sc-coverbg');
  coverbg.checked = localStorage.getItem('scCoverBg') === '1';
  coverbg.addEventListener('change', () => {
    localStorage.setItem('scCoverBg', coverbg.checked ? '1' : '0');
    applyCoverBgState();
    _lastCover = null; matchTick();
  });

  // Optional-effects toggles. viz/tilt/wave are JS-gated; the rest are CSS-gated
  // via html.hoq-no-<name> (see applyFxClasses).
  [['viz', 'sc-fx-viz'], ['tilt', 'sc-fx-tilt'], ['wave', 'sc-fx-wave'],
   ['pulse', 'sc-fx-pulse'], ['round', 'sc-fx-round'], ['hover', 'sc-fx-hover'],
   ['anim', 'sc-fx-anim'], ['frost', 'sc-fx-frost'], ['glow', 'sc-fx-glow'],
   ['mq', 'sc-fx-mq'], ['herofade', 'sc-fx-herofade'], ['tabtilt', 'sc-fx-tabtilt'],
   ['gray', 'sc-fx-gray'], ['ambient', 'sc-fx-ambient'], ['lowend', 'sc-fx-lowend']].forEach(([name, id]) => {
    const cb = panel.querySelector('#' + id);
    if (!cb) return;
    // opt-in effects default OFF; everything else defaults ON.
    cb.checked = HOQ_OPTIN_FX.includes(name) ? (localStorage.getItem('scFx_' + name) === '1') : effectOn(name);
    cb.addEventListener('change', () => {
      localStorage.setItem('scFx_' + name, cb.checked ? '1' : '0');
      // Low-end mode flips the heavy effects, so re-sync everything that reads them.
      if (name === 'viz' || name === 'lowend') applyVizState();
      if (name === 'wave' && !cb.checked) document.querySelectorAll('.hoq-wave .bars i').forEach((b) => b.style.transform = '');
      applyFxClasses();
    });
  });

  panel.querySelector('.reset').addEventListener('click', () => {
    match.checked = false; localStorage.setItem('scMatchCover', '0');
    c1.value = DEFAULT_ACCENT.c1;
    c2.value = DEFAULT_ACCENT.c2;
    grad.checked = false;
    push();
  });
  panel.querySelector('.fixblock').addEventListener('click', (e) => {
    // It signs you out of SoundCloud, so it asks once more first.
    const fb = e.currentTarget;
    if (!fb.classList.contains('is-armed')) {
      fb.classList.add('is-armed'); fb.textContent = 'Sign out and fix';
      clearTimeout(fb._t);
      fb._t = setTimeout(() => { fb.classList.remove('is-armed'); fb.textContent = 'Fix'; }, 6000);
      return;
    }
    clearTimeout(fb._t);
    // SoundCloud's own saved state goes (its block flags can live there too); ours
    // stays. The listening stats and every setting exist only in localStorage, and
    // the host clears cookies and caches but never localStorage.
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && !HOQ_OWN_KEY.test(k)) localStorage.removeItem(k);
      }
    } catch (e) {}
    window.scDesktop.reset();
  });

  // Song-list zoom buttons.
  applyZoom(readZoom()); // sets the label
  panel.querySelectorAll('.zmb').forEach((b) =>
    b.addEventListener('click', () => applyZoom(readZoom() + parseInt(b.dataset.z, 10) * 0.05)));

  // Custom background (image / GIF via URL or file).
  const bgurl = panel.querySelector('#sc-bgurl');
  const savedBg = localStorage.getItem('scCustomBg') || '';
  bgurl.value = savedBg.startsWith('data:') ? '' : savedBg;
  bgurl.addEventListener('change', () => setCustomBg(bgurl.value.trim()));
  const fileInput = document.createElement('input');
  fileInput.type = 'file'; fileInput.accept = 'image/*'; fileInput.style.display = 'none';
  panel.appendChild(fileInput);
  panel.querySelector('.bgpick').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => setCustomBg(r.result);
    r.readAsDataURL(f);
  });
  panel.querySelector('.bgclear').addEventListener('click', () => { bgurl.value = ''; setCustomBg(''); });
}

// ---------------------------------------------------------------------------
// Discord tab: a hub next to Library — your live listening-activity card, a
// display-name setting, and a link to the server. (Rich Presence to friends
// wires up in the C# host once a public Client ID is provided.)
// ---------------------------------------------------------------------------
const HOQ_SERVER = '795316631655546900';

function cleanNP(s) {
  s = (s || '').replace(/[⠀]/g, '').replace(/^current track:\s*/i, '').trim();
  // SoundCloud duplicates the text (visible + a11y) — collapse exact doubles.
  const h = Math.floor(s.length / 2);
  if (s.length % 2 === 0 && s.slice(0, h).trim() === s.slice(h).trim()) s = s.slice(0, h);
  return s.trim();
}

// The current song's link: the player bar's, or a Go+ song YouTube plays on its own.
function hoqNowHref() {
  const s = hoqYtSolo();
  if (s) return s.url;
  const a = document.querySelector('.playbackSoundBadge__titleLink');
  return (a && a.getAttribute('href')) || '';
}

function currentNowPlaying() {
  // a Go+ song SoundCloud wouldn't play at all, on YouTube: SoundCloud's bar doesn't have it
  const s = hoqYtSolo();
  if (s) return { title: s.title, artist: s.artist, cover: s.cover };
  const t = document.querySelector('.playbackSoundBadge__titleLink');
  const a = document.querySelector('.playbackSoundBadge__lightLink, .playbackSoundBadge__usernameLink');
  return {
    title: cleanNP(t && (t.getAttribute('title') || t.textContent)),
    artist: cleanNP(a && (a.getAttribute('title') || a.textContent)),
    cover: currentCoverUrl() || '',
  };
}

// (The community Feed tab is gone: nobody used it. The server keeps /feed for
// older apps.)

function buildDiscordTab() {
  if (document.querySelector('.hoq-dc-tab')) return;
  const lib = Array.from(document.querySelectorAll('.header__navMenuItem'))
    .find((a) => (a.textContent || '').trim() === 'Library' || a.getAttribute('href') === '/you/library');
  if (!lib) return;
  const libLi = lib.closest('li') || lib.parentElement;
  if (!libLi || !libLi.parentElement) return;
  // Give Discord its OWN <li> wrapper (matching Library's) so it sits inline.
  const li = libLi.cloneNode(false); // empty <li> with the same class
  const tab = document.createElement('a');
  tab.className = (lib.className || '').toString().replace(/\b(selected|active|m-selected)\b/g, '').trim() + ' hoq-dc-tab';
  tab.textContent = 'Social/Settings';
  tab.style.cursor = 'pointer';
  tab.addEventListener('click', (e) => { e.preventDefault(); toggleDiscord(); });
  li.appendChild(tab);
  libLi.insertAdjacentElement('afterend', li);
}

// Social/Settings -> Changes: what changed, newest first. Same list on the PC
// and the phone. When something ships, add it at the top (a new `id` puts the
// dot on the tab for everyone who hasn't opened it since).
// Each item: [kind, where, text]: kind 'new' | 'fix', where 'phone' | 'pc' | ''.
const HOQ_CHANGES = [
  { id: 'v1.6.56', title: 'v1.6.56: songs start when they should', when: 'Dec 25, 2026', items: [
    ['fix', '', 'Opening a song from a jam, search or a pop-up starts it every time.'],
    ['fix', '', 'The play button on a song page you’d been on before could get stuck on Pause, or resume a different song.'],
    ['fix', 'pc', 'A song that hangs at 0:00 is asked for again, then skipped. Before, the music could stay stuck for hours.'],
    ['fix', 'pc', 'Joining a jam puts you where the host is, not a few seconds behind.'],
    ['fix', '', 'Skipping songs is smooth again: the short freeze at each new song is gone.'],
    ['fix', '', 'Every song left up to 5 MB behind in memory when it ended. It doesn’t any more.'],
    ['fix', 'pc', 'The app could close without a word if it was opened while the last one was still closing. It waits now, and an unexpected error no longer closes it.'],
  ] },
  { id: 'v1.6.55', title: 'v1.6.55: ListenBrainz fixed, and a lighter app', when: 'Dec 23, 2026', items: [
    ['fix', 'pc', 'ListenBrainz no longer stops after one song. If your account there can’t take plays yet (its email isn’t verified, or it’s paused), the app says so, keeps your plays, and sends them all once it can.'],
    ['fix', 'pc', 'Memory no longer grows with every song you play. After a long night it could reach 2 GB and reload the page.'],
    ['fix', '', 'Less work for your computer or phone: effects that are switched off no longer keep running unseen. On our test PC, playing a song takes about 40% less CPU.'],
    ['fix', 'pc', 'Closing the app for an update could crash it. It closes cleanly now.'],
    ['fix', 'pc', 'Songs named with a single emoji show on Discord.'],
  ] },
  { id: 'v1.6.54', title: 'v1.6.54: your phone as a remote, and more from your likes', when: 'Dec 21, 2026', items: [
    ['new', '', 'Phone remote: play, pause, skip, seek and set the volume on your PC from the phone site (Social → Your PC). Switch it on in the PC app under Settings → Phone. Both need the same SoundCloud account.'],
    ['new', 'pc', 'Forgotten, on your Likes page: shuffles your likes with the songs you haven’t played in months first.'],
    ['new', 'pc', 'Dead songs, on your Likes page: likes that went Go+ only, aren’t in your country, or were deleted. Each one can play from YouTube. Deleted songs are noticed from now on.'],
    ['new', 'pc', 'Radio, on the Friends tab: an endless mix from what the people you follow like.'],
    ['new', 'pc', 'Pass the aux: the host of a jam can make someone else the host. They need this version too.'],
    ['new', 'pc', 'When a jam ends, you can save what it played as a private SoundCloud playlist.'],
    ['fix', 'pc', 'Pressing your Like shortcut a few times quickly no longer stacks up “saved” and “something went wrong” messages.'],
  ] },
  { id: 'v1.6.53', title: 'v1.6.53: a better right-click menu, and themed pop-ups', when: 'Dec 15, 2026', items: [
    ['new', 'pc', 'The right-click menu has a new look: the song that’s on with its cover, play, next and like in one row, then whatever you right-clicked.'],
    ['fix', 'pc', 'The right-click menu closes when you click anywhere else. On song pages it used to stay open.'],
    ['fix', '', 'Pop-ups that show when you hover follow your theme: the artist card, the comment card on the waveform, the labels on buttons, and SoundCloud’s menus.'],
    ['fix', '', 'The artist bar that slides in as you scroll a profile is glass, not a black slab.'],
    ['new', 'pc', 'Settings → Windows → your own shortcuts has a number pad preset: Alt with 5 plays and pauses, 4 and 6 change the song, 8 and 2 the volume.'],
  ] },
  { id: 'v1.6.52', title: 'v1.6.52: at home in Windows, and a cleaner theme', when: 'Dec 6, 2026', items: [
    ['new', 'pc', 'Windows’ media controls (the volume pop-up, the lock screen) show holdonquietly with the cover, the artist and a seek bar that works.'],
    ['new', 'pc', 'Right-click the app on the taskbar for your recent songs, Likes, the compact player and Start a jam. The tray icon’s menu has the song, play, next, like and the volume.'],
    ['new', 'pc', 'Settings → Windows, all off until you switch them on: start with Windows, song progress on the taskbar icon, pause when you lock the PC or your headphones disconnect, and your own shortcuts that work anywhere.'],
    ['new', 'pc', 'The window opens where and how you left it, and opening the app twice brings up the one that’s open. If SoundCloud crashes inside it, it comes back by itself and carries on with the song.'],
    ['new', 'pc', 'Friends and Fresh (were Friends’ likes and Fresh from favorites) look like your Likes page: covers or a list, and a filter.'],
    ['fix', 'pc', 'Links to other sites (an artist’s page, Buy, a share button) open in your browser. They used to load over SoundCloud and stop the song.'],
    ['fix', 'pc', 'Continue with Google opens Google’s sign-in window. It used to leave a blank app.'],
    ['fix', '', 'Pop-ups dim the page instead of covering it in a white haze, Share is one clean panel, and our Discord button no longer sits on Add to playlist.'],
    ['fix', '', 'White, black and grey boxes and leftover orange across SoundCloud’s pages follow your theme: buttons, the feed note, empty Library places, the Likes and Following headers, long descriptions, removed songs.'],
    ['fix', 'phone', 'Share works when you’re signed out.'],
    ['fix', 'phone', 'Your picture fills its ring in the top bar, playlist pages no longer print the track count over the tag, and the message on a removed song fits the screen.'],
    ['new', 'phone', 'A phone signed in with the code from your PC renews its sign-in from that PC. Already signed in? Scan the code once more to turn it on.'],
  ] },
  { id: 'v1.6.51', title: 'v1.6.51: lyrics, mix tracklists, Fresh from favorites', when: 'Dec 5, 2026', items: [
    ['new', 'pc', 'Lyrics: a mic button by the player shows the song’s lyrics, the line that’s on lit up when they’re timed (from LRCLIB, an open lyrics site). Off unless you switch it on (Settings → Desktop).'],
    ['new', 'pc', 'Mix tracklists: a long mix that lists its songs with times in its description shows the one that’s on above the player, with previous, next and the whole list, and on Discord. It can also scrobble those songs instead of the mix. Off unless you switch it on (Settings → Desktop).'],
    ['new', 'pc', 'Fresh from favorites: a new tab in your Library with what the artists you play most posted lately that you haven’t played or liked yet.'],
    ['new', 'pc', 'Love what you like: liking a song on SoundCloud loves it on Last.fm and ListenBrainz too, and taking the like back unloves it (Settings → Scrobbling).'],
    ['new', 'pc', 'Discord: with Join my jam on, friends who have the app get Discord’s own Join button and land in your jam in one click.'],
    ['new', 'pc', 'Timed comments float up over the page as the song reaches them, and a pop-up tells you when someone you follow posts a song (click it to play). Both off unless you switch them on (Settings → Desktop).'],
    ['fix', 'pc', 'Scrobbles count the time you actually listen: a song you skip into, or one that picks up where you left it, isn’t scrobbled seconds in, and 30-second previews aren’t scrobbled.'],
    ['fix', '', 'Your phone’s listening reaches your PC again, for Discord and your account’s stats: the server was turning most sign-ins away.'],
    ['fix', 'pc', 'The Desktop switches (song pop-up and the rest) moved from Social to Settings.'],
  ] },
  { id: 'v1.6.50', title: 'v1.6.50: jam reactions and vote-skip, ListenBrainz', when: 'Dec 5, 2026', items: [
    ['new', 'pc', 'Jams: tap a reaction under the song (🔥 ❤️ 😂 😮 👏 💀) and everyone in the jam sees it float by. Vote to skip a song: it skips once half the jam agrees (the host needs this version).'],
    ['new', 'pc', 'Discord: a “Join my jam” button on your status while you host a jam, so anyone who sees it can join in one click. Off unless you switch it on (Settings → Discord Rich Presence).'],
    ['new', 'pc', 'ListenBrainz: send everything you play there too (Settings → Scrobbling, paste your user token).'],
    ['fix', 'pc', 'Scrobbles aren’t lost when you’re offline or Last.fm is down: they wait and go out when it answers. If Last.fm stops taking your sign-in, Settings says so and asks you to reconnect.'],
  ] },
  { id: 'v1.6.49', title: 'v1.6.49: updates on slow internet, safer jams', when: 'Dec 4, 2026', items: [
    ['fix', 'pc', 'Updates download on slower connections. The app gave each download 100 seconds, so below about 15 Mbit/s every update failed and the app stayed on its old version. Only a complete download that matches the release gets installed.'],
    ['fix', 'pc', 'An app left open for days still finds new versions: it checks again every few hours, not only when it starts.'],
    ['fix', '', 'Jams: nobody can take over your jam, or take someone’s place in it, by joining under their name.'],
    ['fix', '', 'Song covers on the friends list and in jams only load from SoundCloud. A cover from anywhere else let whoever posted it see who was looking.'],
    ['fix', 'pc', 'Social: a friend’s very long song title or name no longer makes the page wider than the window.'],
    ['fix', 'pc', 'The app no longer piles up connections to Discord each time Discord restarts.'],
  ] },
  { id: 'v1.6.48', title: 'v1.6.48: lighter when idle, and fixes', when: 'Dec 4, 2026', items: [
    ['fix', 'pc', 'Much less work for your PC while nothing plays: the waveform in the player bar was redrawing 60 times a second while paused. It also took away a short freeze now and then.'],
    ['fix', '', 'Friends listening shows straight away when you open Social. On the phone it could say “Checking who’s listening…” for up to a minute.'],
    ['fix', 'pc', 'Friends’ likes: a song that was deleted since the list loaded opens its page instead of starting a different song.'],
    ['fix', 'pc', 'Accounts: if the app can’t tell which account you’re on, adding another one doesn’t sign you out of it.'],
  ] },
  { id: 'v1.6.47', title: 'v1.6.47: Friends’ likes plays in place, and fixes', when: 'Dec 4, 2026', items: [
    ['fix', 'pc', 'Friends’ likes plays like Likes: the song you press plays right there, with the list as your queue (Next, Previous and shuffle work). Play all and Shuffle are at the top; a title opens the song.'],
    ['fix', '', 'The Feed tab is gone.'],
    ['fix', 'pc', 'Accounts always knows which account you’re signed in to. If Your info named another profile, switching could save your sign-in under that account.'],
    ['fix', 'pc', 'Play all and Shuffle only show on Likes (they were over Recently played on Overview too).'],
    ['fix', 'pc', 'A Friends’ likes row, a tile’s heart and other new buttons don’t stay orange after the song or the like changes.'],
  ] },
  { id: 'v1.6.46', title: 'v1.6.46: Social, jams and the Library, redone', when: 'Dec 4, 2026', items: [
    ['new', 'pc', 'Now playing in Social shows the song’s plays, likes, genre and year, and what Discord shows, with the progress bar the full width.'],
    ['new', '', 'Friends listening shows how far each friend is into their song, live, with their SoundCloud picture. Songs and names open right here.'],
    ['new', 'pc', 'Jams: invite a friend who’s on with one click (they get a pop-up with Join), or send an invite link that opens the app straight into the jam. Joining takes a code or a link.'],
    ['new', 'pc', 'Friends’ likes in the Library: songs the people you follow liked lately that you haven’t.'],
    ['new', 'pc', 'Tiles have a small row under the title (like, add to Next up, add to playlist, Play in Discord) instead of buttons over the cover. Likes has Play all and Shuffle.'],
    ['new', 'pc', 'The Recap shows every day of the month, your longest streak, new artists, your favourite weekday and how the month compares.'],
    ['fix', '', 'Settings → Appearance is tidied up, with a line on what each switch does and quick colours.'],
    ['fix', 'pc', 'Accounts: the account you’re on shows first, and adding or switching accounts keeps your current sign-in.'],
    ['fix', 'pc', 'Your stats page (Insights) follows your theme, and the blur over your top cities and stream sources is gone.'],
    ['fix', '', 'Listening stats are safer: Reset asks first, and stats that couldn’t be read are kept aside instead of replaced.'],
  ] },
  { id: 'v1.6.45', title: 'v1.6.45: jams work again', when: 'Dec 4, 2026', items: [
    ['fix', 'pc', 'Jams play again when you\'re signed in: guests start the host\'s song, and the host\'s queue plays. The song opened but never started, because SoundCloud\'s newer song page hides its play button in a frame.'],
    ['fix', 'pc', 'Listen along starts your friend\'s song for the same reason.'],
    ['fix', 'pc', 'A song that doesn\'t start right away gets another try, instead of the jam deciding you went off to play something else.'],
    ['fix', '', 'Songs added to a jam (or queued in Discord) have clean titles: no "Verified" or the artist stuck on the end.'],
    ['fix', 'pc', 'The dot that says something\'s new in Changes shows on the PC too. It only ever showed on the phone.'],
  ] },
  { id: 'phone-beta', title: 'Phone: a beta switch', when: 'Nov 23, 2026', items: [
    ['new', 'phone', 'Settings → Home Screen app → Phone beta: testers get new changes on their phone before everyone else. It needs a beta code.'],
  ] },
  { id: 'phone-noads', title: 'Phone: no pop-up ads, dark Home', when: 'Nov 23, 2026', items: [
    ['fix', 'phone', 'No more full-screen ads popping up on the phone.'],
    ['fix', 'phone', 'Home is dark again: its sections were white boxes on the phone.'],
    ['new', 'phone', 'Settings → Home Screen app → Page details copies how the page is built, for bug reports. No sign-in or personal info.'],
    ['new', 'phone', 'The Discord menu says what each option does: Play in Discord has the bot play it in your voice channel (and posts it), Share to Discord only posts it.'],
  ] },
  { id: 'v1.6.44', title: 'v1.6.44: check for updates, and phone fixes', when: 'Nov 23, 2026', items: [
    ['new', 'pc', 'A Check for updates button in the header, next to the compact player. It finds, downloads and offers the update right then.'],
    ['fix', 'phone', 'Tapping a song stays in holdonquietly instead of opening the SoundCloud app.'],
    ['fix', 'phone', 'Next and the scrubber work on the lock screen.'],
    ['fix', 'phone', 'A song ending while your phone is locked moves on to the next one, instead of waiting until you unlock.'],
    ['fix', 'phone', 'Pressing Next in the full-screen player no longer closes it.'],
    ['new', 'phone', 'Settings has its own button in the bottom bar.'],
    ['fix', 'phone', 'Turned sideways, your phone keeps the phone layout, and Home\'s sections are no longer white boxes on an iPad or a computer.'],
    ['fix', '', 'Match song cover changes the colours as soon as the song does.'],
    ['fix', 'phone', 'The Discord buttons show the real Discord logo.'],
  ] },
  { id: 'v1.6.43', title: 'v1.6.43: sign in with no PC', when: 'Nov 22, 2026', items: [
    ['new', 'phone', 'No PC? Sign in on soundcloud.com and a bookmark brings you back here signed in. Sign in → No PC? has every step. It\'s a stand-in until there\'s a direct way in.'],
    ['new', 'phone', 'Signed in in Safari but not the Home Screen app (or the other way round)? Settings → Home Screen app → Copy link, then paste it into the other one\'s Sign in sheet.'],
    ['fix', '', 'The sign-in code (Settings → Phone → Show code) is much smaller and scans first time. It holds a one-time link now instead of your whole login, so it works once, within 10 minutes.'],
  ] },
  { id: 'v1.6.42', title: 'v1.6.42: scan to sign in', when: 'Nov 22, 2026', items: [
    ['new', 'phone', 'Sign in by scanning: tap Sign in, then Scan the code, and point your phone at the code from the app on your PC (Settings → Phone → Show code). It signs you in right there, in the same tab or Home Screen app.'],
    ['fix', 'phone', 'Your phone stays signed in. iPhone was signing you out every week; the sign-in now lasts a year, and a phone that\'s already signed in moves over by itself.'],
    ['new', 'phone', 'Added to your Home Screen it\'s its own app: holdonquietly name and icon, dark, full screen. Add it again to get the new icon.'],
    ['new', 'phone', 'Bigger buttons, room for the notch in landscape, sheets that move above the keyboard, and Reduce Motion is respected.'],
    ['fix', 'phone', 'The 3D tilt, interactive wave and speaker pulse effects are really off on phones now, and a tapped row no longer stays highlighted.'],
    ['fix', '', 'On an iPad or a computer\'s browser, the "You\'re not signed in" banner no longer hides under the top bar.'],
    ['fix', '', 'Other websites can no longer show sc.holdonquietly.com inside their own page.'],
    ['fix', 'pc', 'Last.fm scrobbles are signed exactly the way Last.fm expects, whatever gets sent.'],
    ['new', '', 'This Changes tab: what\'s new and what\'s fixed, newest first. The dot on it goes away once you\'ve looked.'],
  ] },
  { id: 'v1.6.41', title: 'v1.6.41: bug runs', when: 'Nov 22, 2026', items: [
    ['fix', '', 'A link in a Feed post opens in your browser unless it\'s a SoundCloud link (before, any site could open inside the app).'],
    ['fix', '', 'No more empty box under the Feed\'s post field.'],
    ['fix', 'pc', 'Updates work even when the app isn\'t named holdonquietly.exe (a second download is saved as "holdonquietly (1).exe").'],
    ['fix', 'phone', 'The Feed tab works on the phone (it was stuck on "Loading the feed…").'],
    ['fix', 'phone', 'Search filters scroll to the last one, follower and like lists no longer pin a big header, and the grey strip above the tabs is gone.'],
    ['fix', 'phone', 'Last.fm and Accounts (PC only) no longer show in Settings on the phone, and typing in a field doesn\'t zoom the page.'],
    ['fix', 'phone', 'Smaller phone fixes: SoundCloud\'s full-screen pages, the page scrolling behind a track, its own player bar when ours can\'t show, and double taps zooming in.'],
  ] },
  { id: 'phone-layout', title: 'Phone: rebuilt layout', when: 'Nov 22, 2026', items: [
    ['new', 'phone', 'Laid out like a phone app: a tab bar at the bottom (Home, Feed, Library, Social) and a compact top bar with search, notifications, messages and you.'],
    ['new', 'phone', 'The floating player has previous and next next to like and Discord. Swipe it to skip.'],
    ['new', 'phone', 'Full-screen player (tap the floating one): big cover, a seek bar you can drag, shuffle, repeat, like, Discord, Share and your queue. Swipe down to close.'],
    ['new', 'phone', 'Compact track rows, search filters as chips, and artist pages and track pages fitted to the screen.'],
    ['fix', 'phone', 'Seeking (from the player or the lock screen) no longer jumps back to 0:00.'],
  ] },
  { id: 'v1.6.40', title: 'v1.6.40: Go+ songs in full', when: 'Nov 22, 2026', items: [
    ['new', 'pc', 'Go+ songs play in full: the app finds the same song on YouTube and plays it in a small player (Settings → Desktop to turn it off).'],
    ['fix', 'pc', 'If a jam drops you (say your PC slept), the app gets you back in by itself.'],
  ] },
  { id: 'v1.6.39', title: 'v1.6.39: Jam and better search', when: 'Nov 21, 2026', items: [
    ['new', 'pc', 'Jam, like Spotify\'s: start one and friends join with the code; everyone hears what you play and anyone in it can add songs.'],
    ['new', 'pc', 'Search: Best match puts the song you typed first, and Lyrics finds a song from a line you remember.'],
  ] },
];

// Something new since you last looked: a dot on the way in (CSS: hoq-chg-new).
function hoqChangesLatest() { return (HOQ_CHANGES[0] && HOQ_CHANGES[0].id) || ''; }
try {
  if (window.top === window && localStorage.getItem('hoqChangesSeen') !== hoqChangesLatest()) {
    // The PC app runs this before <html> exists (the phone's script tag runs after
    // it), so the dot never showed on the PC: mark <html> as soon as there is one.
    const mark = () => document.documentElement.classList.add('hoq-chg-new');
    if (document.documentElement) mark();
    else new MutationObserver((_, mo) => { if (document.documentElement) { mo.disconnect(); mark(); } }).observe(document, { childList: true });
  }
} catch (e) {}
function hoqChangesSeen() {
  try { localStorage.setItem('hoqChangesSeen', hoqChangesLatest()); } catch (e) {}
  document.documentElement.classList.remove('hoq-chg-new');
  const dot = document.querySelector('#hoq-discord .hoq-chg-dot');
  if (dot) dot.hidden = true;
}

function hoqChangesHtml() {
  const KIND = { new: 'New', fix: 'Fix' }, WHERE = { phone: 'Phone', pc: 'PC' };
  return HOQ_CHANGES.map((c, i) => '<div class="hoq-chg' + (i === 0 ? ' is-latest' : '') + '">' +
    '<div class="hoq-chg-head"><b>' + hoqEsc(c.title) + '</b><span>' + hoqEsc(c.when) + '</span></div>' +
    '<ul>' + c.items.map(([k, w, t]) => '<li>' +
      '<span class="hoq-chg-tags"><em class="hoq-chg-k is-' + k + '">' + KIND[k] + '</em>' +
      (WHERE[w] ? '<em class="hoq-chg-w">' + WHERE[w] + '</em>' : '') + '</span>' +
      '<span class="hoq-chg-t">' + hoqEsc(t) + '</span></li>').join('') + '</ul></div>').join('');
}

function ensureDiscordPanel() {
  let p = document.getElementById('hoq-discord');
  if (p) return p;
  p = document.createElement('div');
  p.id = 'hoq-discord';
  p.innerHTML = `
    <style>
      /* A PAGE, not a modal: it fills the same region SoundCloud's own content
         occupies — under the header, above the player — so the header stays
         usable and the play controls are never covered. Offsets are measured
         (hoqTabMetrics) because the titlebar is merged into the header and the
         player can be hidden, so 50px/0 were wrong on both edges. */
      #hoq-discord { position: fixed; top: var(--hoq-tab-top, 50px); left: 0; right: 0;
        bottom: var(--hoq-tab-bottom, 0px);
        /* No scrim and no backdrop blur: a scrim is what made this read as a
           modal floating over the page. SoundCloud's own content is hidden while
           the tab is active (rule below), so this sits on the app background
           exactly like Home or Library does. */
        z-index: 30; display: none; background: transparent;
        padding: 30px 24px 48px; overflow-y: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        scrollbar-color: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent) transparent;
        font-family: Inter, -apple-system, Arial, sans-serif; }
      #hoq-discord::-webkit-scrollbar { width: 10px; }
      #hoq-discord::-webkit-scrollbar-thumb {
        background: color-mix(in srgb, var(--sc-accent, #ff5500) 55%, transparent);
        border-radius: 99px; border: 3px solid transparent; background-clip: content-box; }
      #hoq-discord::-webkit-scrollbar-track { background: transparent; }
      #hoq-discord.open { display: block; animation: hoqIn .18s ease; }
      /* Selected-tab styling so "hoq" reads as the current page, like Home/Feed.
         Use SoundCloud's OWN mechanism — .selected draws border-bottom: 2px solid
         — just in the accent, so the underline sits at exactly the same height as
         the other tabs. The previous ::after sat 6px lower and something already
         paints an inset white line on the item, so the two together read as a
         doubled underline. */
      .hoq-dc-tab.hoq-active {
        color: #fff !important;
        border-bottom: 2px solid var(--sc-accent, #ff5500) !important;
        box-shadow: none !important;
      }
      .hoq-dc-tab.hoq-active::after { content: none !important; }
      /* Only one tab can be current. SoundCloud keeps its 'selected' class on whatever route
         is still mounted underneath, which left Home/Feed lit at the same time. */
      html.hoq-tab .header__navMenuItem.selected:not(.hoq-dc-tab) {
        border-bottom-color: transparent !important;
        color: #999 !important;
      }
      @keyframes hoqIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
      /* Page-width, and on a wide window the sections flow in two columns like a
         real settings page instead of one long 540px ribbon. */
      /* Page content, not a dialog — no panel gradient, border or drop shadow.
         The individual sections keep their own surfaces, same as SoundCloud's. */
      #hoq-discord .hoq-dc-card { max-width: min(1320px, 94vw); margin: 0 auto;
        background: transparent; border: 0; border-radius: 0; padding: 0; box-shadow: none; }
      /* While the tab is the current page, SoundCloud's content is not on screen
         (this is what a route swap does); the header and player stay untouched. */
      html.hoq-tab #content,
      html.hoq-tab .l-listen-wrapper,
      html.hoq-tab .webiIframe,
      html.hoq-tab .l-collection,
      html.hoq-tab .stream,
      html.hoq-tab .webAuthContainerWrapper { display: none !important; }
      @media (min-width: 900px) {
        #hoq-discord .hoq-dc-card { padding: 28px 30px; }
        /* minmax(0, ...): a column holds its share even when a friend's song title or name
           is one long word (a 1fr column grows to fit it, and the page grew wider than the window) */
        #hoq-discord .hoq-dc-body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 26px; align-items: start; }
        #hoq-discord .hoq-dc-body > .hoq-dc-sec.hoq-wide { grid-column: 1 / -1; }
      }
      #hoq-discord .hoq-dc-top { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
      /* Page header, not a dialog title bar — a tab has no close button; you
         leave it by picking another tab, the same as Home or Library. */
      #hoq-discord .hoq-dc-logo { width: 42px; height: 42px; object-fit: contain;
        filter: drop-shadow(0 0 8px color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent)); }
      #hoq-discord .hoq-dc-titles { flex: 1; display: flex; flex-direction: column; gap: 2px; }
      #hoq-discord .hoq-dc-top span { font-weight: 800; font-size: 26px; color: #fff; letter-spacing: -.3px;
        text-shadow: 0 2px 14px rgba(0,0,0,0.55); }
      #hoq-discord .hoq-dc-top small { color: #c4c4c8; font-size: 12.5px; text-shadow: 0 1px 6px rgba(0,0,0,0.6); }
      #hoq-discord .hoq-dc-accent { display: flex; gap: 5px; }
      #hoq-discord .hoq-dc-accent i { width: 16px; height: 16px; border-radius: 5px; display: block;
        border: 1px solid rgba(255,255,255,0.18); }
      #hoq-discord .hoq-dc-accent .a1 { background: var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-dc-accent .a2 { background: var(--sc-accent-bg,#ff5500); }

      /* Buttons: one family for the whole tab. Plain (soft fill), primary (accent),
         ghost (no fill) and icon-only; an icon and a word, never a text glyph. */
      #hoq-discord .hoq-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; flex: none;
        height: 32px; padding: 0 13px; box-sizing: border-box; border: 0; border-radius: 8px; cursor: pointer; white-space: nowrap;
        font: 600 12.5px Inter,-apple-system,"Segoe UI",Arial,sans-serif; letter-spacing: normal; text-transform: none;
        color: #f1f1f3; background: rgba(255,255,255,0.08); transition: background .12s ease, color .12s ease, box-shadow .12s ease; }
      #hoq-discord .hoq-btn:hover { background: rgba(255,255,255,0.14); color: #fff; }
      #hoq-discord .hoq-btn .hoq-ic { width: 16px; height: 16px; flex: none; }
      #hoq-discord .hoq-btn.is-primary { background: var(--sc-accent,#ff5500); color: #fff; }
      #hoq-discord .hoq-btn.is-primary:hover { background: color-mix(in srgb, var(--sc-accent,#ff5500) 88%, #fff); }
      #hoq-discord .hoq-btn.is-ghost { background: transparent; color: #c6c6cc; }
      #hoq-discord .hoq-btn.is-ghost:hover { background: rgba(255,255,255,0.08); color: #fff; }
      #hoq-discord .hoq-btn.is-icon { width: 32px; padding: 0; }
      #hoq-discord .hoq-btn.is-small { height: 28px; padding: 0 10px; font-size: 12px; border-radius: 7px; }
      #hoq-discord .hoq-btn.is-small.is-icon { width: 28px; padding: 0; }
      #hoq-discord .hoq-btn.is-danger { background: transparent; color: #ff9b9b; }
      #hoq-discord .hoq-btn.is-danger:hover { background: rgba(255,90,90,0.12); color: #ffbaba; }
      #hoq-discord .hoq-btn.is-on { color: #fff; background: color-mix(in srgb, var(--sc-accent,#ff5500) 22%, transparent);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sc-accent,#ff5500) 60%, transparent); }
      #hoq-discord .hoq-btn.is-done { color: #dfffe6; background: rgba(59,165,93,0.28); }
      #hoq-discord .hoq-btn:disabled { opacity: .45; cursor: default; background: rgba(255,255,255,0.06); }
      #hoq-discord .hoq-ic { display: inline-block; vertical-align: middle; }

      /* Now playing: the cover, the song, its numbers and what Discord shows, with
         the song's own colours behind it and the progress bar the full width. */
      #hoq-discord .hoq-dc-presence { position: relative; overflow: hidden; isolation: isolate; display: grid;
        grid-template-columns: 116px minmax(0, 1fr) auto; grid-template-areas: "cover text act" "cover prog prog";
        column-gap: 20px; row-gap: 12px; align-items: center; padding: 16px 18px 16px 16px; border-radius: 14px;
        background: rgba(14,14,16,0.62); border: 1px solid rgba(255,255,255,0.07); }
      #hoq-discord .hoq-np-bg { position: absolute; inset: -60px; z-index: -2; pointer-events: none;
        background-size: cover; background-position: center; filter: blur(48px) saturate(1.5); opacity: .38; }
      #hoq-discord .hoq-dc-presence::before { content: ''; position: absolute; inset: 0; z-index: -1; pointer-events: none;
        background: linear-gradient(90deg, rgba(14,14,16,0.25) 0%, rgba(14,14,16,0.72) 55%, rgba(14,14,16,0.86) 100%); }
      #hoq-discord .hoq-dc-cover { grid-area: cover; align-self: start; width: 116px; height: 116px; border-radius: 10px;
        object-fit: cover; background: rgba(255,255,255,0.05); box-shadow: 0 10px 28px rgba(0,0,0,0.5); }
      #hoq-discord .hoq-dc-ptext { grid-area: text; display: flex; flex-direction: column; gap: 3px; min-width: 0; align-self: start; }
      #hoq-discord .hoq-np-status { display: inline-flex; align-items: center; gap: 6px; min-width: 0;
        color: #c9c9d0; font-size: 12px; font-weight: 600; }
      #hoq-discord .hoq-np-status span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-np-status .hoq-ic { width: 15px; height: 15px; flex: none; color: #8f98ff; }
      #hoq-discord .hoq-np-status.is-off .hoq-ic { color: #75757c; }
      #hoq-discord .hoq-dc-title { color: #fff; font-weight: 800; font-size: 21px; line-height: 1.25; letter-spacing: -.2px;
        margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-dc-artist { color: #cfcfd5; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-np-meta { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 9px; min-height: 16px;
        color: #a9a9b1; font-size: 12px; font-variant-numeric: tabular-nums; }
      #hoq-discord .hoq-np-meta span { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
      #hoq-discord .hoq-np-meta .hoq-ic { width: 13px; height: 13px; opacity: .8; }
      #hoq-discord .hoq-dc-quick { grid-area: act; align-self: start; display: flex; flex-direction: column; align-items: stretch; gap: 6px; }
      #hoq-discord .hoq-dc-quick .hoq-btn { justify-content: flex-start; background: rgba(255,255,255,0.07); }
      #hoq-discord .hoq-dc-quick .hoq-btn:hover:not(:disabled) { background: rgba(255,255,255,0.14); }
      #hoq-discord .hoq-dc-quick .hoq-btn.is-done { background: rgba(59,165,93,0.28); }
      #hoq-discord .hoq-np-progress { grid-area: prog; display: flex; align-items: center; gap: 10px;
        color: #a9a9b1; font-size: 11.5px; font-variant-numeric: tabular-nums; }
      #hoq-discord .hoq-dc-bar { height: 4px; border-radius: 99px; background: rgba(255,255,255,0.13); overflow: hidden; }
      #hoq-discord .hoq-dc-bar i { display: block; height: 100%; width: 0%; border-radius: 99px;
        background: var(--sc-accent-bg, var(--sc-accent,#ff5500)); transition: width .9s linear; }
      #hoq-discord .hoq-np-progress .hoq-dc-bar { flex: 1; }
      @media (max-width: 760px) {
        #hoq-discord .hoq-dc-presence { grid-template-columns: 84px minmax(0, 1fr); grid-template-areas: "cover text" "prog prog" "act act"; }
        #hoq-discord .hoq-dc-cover { width: 84px; height: 84px; }
        #hoq-discord .hoq-dc-quick { flex-direction: row; flex-wrap: wrap; }
      }

      /* listening stats */
      #hoq-discord .hoq-stat-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
      #hoq-discord .hoq-stat-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      #hoq-discord .hoq-stat-range { display: inline-flex; padding: 2px; border-radius: 999px; background: rgba(255,255,255,0.06);
        border: 1px solid rgba(255,255,255,0.08); letter-spacing: normal; text-transform: none; }
      #hoq-discord .hoq-stat-range button { border: 0; background: none; color: #a9a9b2; font-size: 11px; font-weight: 700;
        padding: 4px 11px; border-radius: 999px; cursor: pointer; }
      #hoq-discord .hoq-stat-range button.hoq-on { background: var(--sc-accent,#ff5500); color: #fff; }
      #hoq-discord .hoq-stat-tools { display: inline-flex; align-items: center; gap: 8px; }
      #hoq-discord .hoq-recap-btn { border: 1px solid color-mix(in srgb, var(--sc-accent,#ff5500) 50%, transparent); border-radius: 999px;
        background: color-mix(in srgb, var(--sc-accent,#ff5500) 18%, transparent); color: #fff; font-size: 11px; font-weight: 800;
        padding: 4px 12px; cursor: pointer; letter-spacing: normal; text-transform: none; }
      #hoq-discord .hoq-recap-btn:hover { background: color-mix(in srgb, var(--sc-accent,#ff5500) 32%, transparent); }
      #hoq-discord .hoq-stat { background: rgba(12,12,14,0.55); backdrop-filter: blur(20px) saturate(1.3);
        border: 1px solid rgba(255,255,255,0.09); border-radius: 12px; padding: 12px 13px;
        display: flex; flex-direction: column; gap: 2px; }
      #hoq-discord .hoq-stat b { color: var(--sc-accent,#ff5500); font-size: 21px; font-weight: 800;
        font-variant-numeric: tabular-nums; }
      #hoq-discord .hoq-stat span { color: #8a8a8c; font-size: 11px; text-transform: uppercase;
        letter-spacing: 1px; font-weight: 700; }
      #hoq-discord .hoq-stat-cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 18px; margin-top: 16px; }
      #hoq-discord .hoq-top { list-style: none; margin: 0; padding: 0; display: flex;
        flex-direction: column; gap: 5px; counter-reset: hoqrank; }
      #hoq-discord .hoq-top li { counter-increment: hoqrank; display: flex; align-items: center; gap: 9px;
        background: rgba(12,12,14,0.5); backdrop-filter: blur(16px);
        border: 1px solid rgba(255,255,255,0.08);
        border-radius: 9px; padding: 7px 10px; color: #e4e4e6; font-size: 12.5px; }
      #hoq-discord .hoq-top li::before { content: counter(hoqrank); color: var(--sc-accent,#ff5500);
        font-weight: 800; font-size: 11px; min-width: 12px; }
      #hoq-discord .hoq-top li em { margin-left: auto; font-style: normal; color: #8a8a8c; font-size: 11px; }
      #hoq-discord .hoq-top li b { flex: 1; font-weight: 500; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-stat-reset { background: none; border: 0; color: #8a8a8c; cursor: pointer;
        text-decoration: underline; font-size: 12px; padding: 0 2px; }
      #hoq-discord .hoq-stat-reset:hover { color: #ff9a9a; }
      #hoq-discord .hoq-stat-reset.is-armed { color: #ff8f8f; font-weight: 700; text-decoration: none; }
      #hoq-discord .hoq-dc-sec { margin-bottom: 26px; }
      /* Section titles read like SoundCloud's own headings: sentence case, not
         small shouty capitals. */
      #hoq-discord .hoq-dc-label { display: flex; align-items: baseline; gap: 8px; margin-bottom: 11px;
        font-size: 15px; font-weight: 700; letter-spacing: -.1px; text-transform: none; color: #f3f3f5; text-shadow: none; }
      #hoq-discord .hoq-dc-count { font-size: 12.5px; font-weight: 600; color: #8e8e96; }
      #hoq-discord .hoq-stat-cols .hoq-dc-label { font-size: 12.5px; font-weight: 600; color: #a7a7af; margin-bottom: 8px; }
      #hoq-discord .hoq-dc-hint { color: #a9a9b0; font-size: 12px; line-height: 1.45; margin-top: 8px; text-shadow: none; }
      /* Social's order on a wide window: Now playing, then friends beside the jam,
         stats, and the two small ones side by side. */
      /* Your PC (the phone remote): phone only; on top while the PC is there, a
         line at the bottom saying how to turn it on while it isn't */
      html:not(.hoq-mobile) #hoq-discord .hoq-pc-sec, #hoq-discord .hoq-pc-sec.is-off { display: none !important; }
      #hoq-discord .hoq-pc-sec { order: 0; }
      #hoq-discord .hoq-pc-sec.is-hint .hoq-dc-label { display: none; }
      #hoq-discord .hoq-pc-hint { display: flex; gap: 10px; align-items: center; color: #a9a9b0; font-size: 12.5px; line-height: 1.45; }
      #hoq-discord .hoq-pc-hint svg { flex: none; width: 18px; height: 18px; }
      #hoq-discord .hoq-pc-card { padding: 12px; border-radius: 16px; background: rgba(12,12,14,0.5); border: 1px solid rgba(255,255,255,0.08); }
      #hoq-discord .hoq-pc-top { display: flex; gap: 12px; align-items: center; }
      #hoq-discord .hoq-pc-top img { width: 56px; height: 56px; border-radius: 10px; object-fit: cover; flex: none; background: rgba(255,255,255,0.06); }
      #hoq-discord .hoq-pc-txt { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
      #hoq-discord .hoq-pc-txt b, #hoq-discord .hoq-pc-txt span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      #hoq-discord .hoq-pc-txt b { color: #fff; font-size: 15px; } #hoq-discord .hoq-pc-txt span { color: #a9a9b0; font-size: 13px; }
      #hoq-discord .hoq-pc-bar { position: relative; height: 22px; margin: 10px 0 0; cursor: pointer; touch-action: none; }
      #hoq-discord .hoq-pc-bar::before, #hoq-discord .hoq-pc-bar i { content: ''; position: absolute; left: 0; top: 9px; height: 4px; border-radius: 2px; }
      #hoq-discord .hoq-pc-bar::before { right: 0; background: rgba(255,255,255,0.14); }
      #hoq-discord .hoq-pc-bar i { width: 0; background: var(--sc-accent, #ff5500); }
      #hoq-discord .hoq-pc-times { display: flex; justify-content: space-between; color: #8e8e96; font-size: 11.5px; font-variant-numeric: tabular-nums; }
      #hoq-discord .hoq-pc-ctl { display: flex; justify-content: center; align-items: center; gap: 22px; margin: 6px 0 4px; }
      #hoq-discord .hoq-pc-ctl button { display: grid; place-items: center; width: 46px; height: 46px; padding: 0; border: 0; border-radius: 50%; background: none; color: #fff; }
      #hoq-discord .hoq-pc-ctl button svg { width: 24px; height: 24px; }
      #hoq-discord .hoq-pc-ctl .hoq-pc-pp { width: 58px; height: 58px; background: var(--sc-accent, #ff5500); }
      #hoq-discord .hoq-pc-ctl .hoq-pc-pp svg { width: 26px; height: 26px; }
      #hoq-discord .hoq-pc-vol { display: flex; align-items: center; gap: 10px; margin-top: 6px; color: #a9a9b0; }
      #hoq-discord .hoq-pc-vol svg { flex: none; width: 18px; height: 18px; }
      #hoq-discord .hoq-pc-vol input { flex: 1; accent-color: var(--sc-accent, #ff5500); }
      #hoq-discord .hoq-jam-done-ic { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: 9px;
        background: rgba(255,255,255,0.06); color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff); }
      #hoq-discord .hoq-jam-done-ic svg { width: 16px; height: 16px; }
      #hoq-discord .hoq-np-sec { order: 1; } #hoq-discord .hoq-friends-sec { order: 2; } #hoq-discord .hoq-jam-sec { order: 3; }
      #hoq-discord .hoq-stat-sec { order: 4; } #hoq-discord .hoq-desk-sec { order: 5; } #hoq-discord .hoq-srv-sec { order: 6; }
      #hoq-discord .hoq-dc-name, #hoq-discord .hoq-dc-sc { width: 100%; box-sizing: border-box; padding: 10px 12px;
        border-radius: 9px; border: 1px solid rgba(255,255,255,0.12); background: rgba(12,12,14,0.55);
        color: #e4e4e6; font-size: 13px; outline: none; }
      #hoq-discord .hoq-dc-name:focus, #hoq-discord .hoq-dc-sc:focus { border-color: var(--sc-accent,#ff5500); }
      /* Track rows (the jam's now-playing and queue) */
      #hoq-discord .hoq-dc-friend { display: flex; gap: 12px; align-items: center; padding: 8px;
        border-radius: 10px; background: rgba(12,12,14,0.5); border: 1px solid rgba(255,255,255,0.08); }
      #hoq-discord .hoq-dc-fcover { width: 42px; height: 42px; border-radius: 8px; object-fit: cover; flex: none; }
      #hoq-discord .hoq-dc-ftext { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
      #hoq-discord .hoq-dc-ftext b { color: #fff; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-dc-ftext span { color: #b7b7ba; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

      /* Friends listening: one card, a row per friend: what they're on and how far
         in, live; their profile; Listen along or Join jam. */
      #hoq-discord .hoq-dc-friends { display: flex; flex-direction: column; border-radius: 14px; overflow: hidden;
        background: rgba(14,14,16,0.62); border: 1px solid rgba(255,255,255,0.07); }
      #hoq-discord .hoq-fr { display: grid; grid-template-columns: 52px minmax(0, 1fr) auto; column-gap: 13px; align-items: center;
        padding: 12px 14px; border-top: 1px solid rgba(255,255,255,0.06); }
      #hoq-discord .hoq-fr:first-child { border-top: 0; }
      #hoq-discord .hoq-fr:hover { background: rgba(255,255,255,0.025); }
      #hoq-discord .hoq-fr-cover { position: relative; width: 52px; height: 52px; border-radius: 8px; overflow: hidden;
        background: rgba(255,255,255,0.06); cursor: pointer; }
      #hoq-discord .hoq-fr-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
      #hoq-discord .hoq-eq { position: absolute; left: 5px; bottom: 5px; display: flex; align-items: flex-end; gap: 2px;
        height: 11px; padding: 3px 4px; border-radius: 5px; background: rgba(0,0,0,0.62); }
      #hoq-discord .hoq-eq i { display: block; width: 2px; height: 3px; border-radius: 1px; background: var(--sc-accent,#ff5500);
        animation: hoqEq .95s ease-in-out infinite; }
      #hoq-discord .hoq-eq i:nth-child(2) { animation-delay: -.35s; }
      #hoq-discord .hoq-eq i:nth-child(3) { animation-delay: -.7s; }
      @keyframes hoqEq { 0%, 100% { height: 3px; } 50% { height: 11px; } }
      #hoq-discord .hoq-fr.is-paused .hoq-eq i { animation: none; height: 3px; background: #a1a1a8; }
      html.hoq-no-anim #hoq-discord .hoq-eq i { animation: none; height: 7px; }
      @media (prefers-reduced-motion: reduce) { #hoq-discord .hoq-eq i { animation: none; height: 7px; } }
      #hoq-discord .hoq-fr-body { min-width: 0; }
      #hoq-discord .hoq-fr-who { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 13px; line-height: 18px; }
      #hoq-discord .hoq-fr-av { width: 18px; height: 18px; border-radius: 50%; object-fit: cover; flex: none; background: rgba(255,255,255,0.1); }
      #hoq-discord .hoq-fr-name { color: #fff; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
      #hoq-discord .hoq-fr-name:hover { text-decoration: underline; }
      #hoq-discord .hoq-fr-state { flex: none; color: #8f8f97; font-size: 12px; white-space: nowrap; }
      #hoq-discord .hoq-fr-jam { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 18px; padding: 0 7px; border-radius: 99px;
        font-size: 11px; font-weight: 700; color: #fff; background: color-mix(in srgb, var(--sc-accent,#ff5500) 32%, transparent); }
      #hoq-discord .hoq-fr-jam .hoq-ic { width: 11px; height: 11px; }
      #hoq-discord .hoq-fr-song { display: block; margin-top: 3px; color: #e2e2e6; font-size: 13px; white-space: nowrap; overflow: hidden;
        text-overflow: ellipsis; cursor: pointer; }
      #hoq-discord .hoq-fr-song i { font-style: normal; color: #9b9ba3; }
      #hoq-discord .hoq-fr-song:hover { color: #fff; }
      #hoq-discord .hoq-fr-prog { display: flex; align-items: center; gap: 9px; margin-top: 8px; max-width: 420px;
        color: #8f8f97; font-size: 11px; font-variant-numeric: tabular-nums; }
      #hoq-discord .hoq-fr-prog .hoq-dc-bar { flex: 1; height: 3px; }
      #hoq-discord .hoq-fr.is-paused .hoq-fr-prog .hoq-dc-bar i { background: #8f8f97; }
      #hoq-discord .hoq-fr-act { display: flex; align-items: center; gap: 6px; }
      #hoq-discord .hoq-fr-note { padding: 11px 14px; border-top: 1px solid rgba(255,255,255,0.06); color: #9a9aa2; font-size: 12px; line-height: 1.45; }
      #hoq-discord .hoq-fr-note:first-child { border-top: 0; }
      #hoq-discord .hoq-fr-note b { color: #e6e6ea; font-weight: 600; }
      #hoq-discord .hoq-fr-note.is-warn { color: #e7c48a; }
      #hoq-discord .hoq-fr-empty { padding: 22px 16px; color: #a2a2aa; font-size: 13px; text-align: center; }
      #hoq-discord .hoq-dc-follow { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px 10px 14px;
        font-size: 12.5px; color: #e2e2e6; background: color-mix(in srgb, var(--sc-accent,#ff5500) 16%, transparent); }
      #hoq-discord .hoq-dc-follow span { display: inline-flex; align-items: center; gap: 8px; }
      #hoq-discord .hoq-dc-follow b { color: #fff; }
      #hoq-discord .hoq-toast-test { margin-left: 8px; height: 22px; padding: 0 9px; border: 0; border-radius: 99px; cursor: pointer; vertical-align: middle;
        background: rgba(255,255,255,0.1); color: #e4e4ea; font: 600 11px Inter,-apple-system,Arial,sans-serif; }
      #hoq-discord .hoq-toast-test:hover { background: rgba(255,255,255,0.18); color: #fff; }
      /* ===== Community feed ===== */
      #hoq-discord .hoq-feed-composer { display: flex; gap: 11px; align-items: flex-start; margin-bottom: 14px; }
      #hoq-discord .hoq-feed-avatar { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; flex: none;
        background: rgba(255,255,255,0.06); box-shadow: 0 0 0 2px color-mix(in srgb, var(--sc-accent,#ff5500) 45%, transparent); }
      #hoq-discord .hoq-feed-cwrap { flex: 1; min-width: 0; }
      #hoq-discord .hoq-feed-input { width: 100%; box-sizing: border-box; resize: none; overflow: hidden;
        background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.09); border-radius: 12px;
        color: #fff; font: 500 13px Inter, system-ui, sans-serif; padding: 10px 12px; min-height: 40px; line-height: 1.4;
        transition: border-color .14s ease, background .14s ease; }
      #hoq-discord .hoq-feed-input:focus { outline: none; border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent);
        background: rgba(255,255,255,0.06); }
      #hoq-discord .hoq-feed-input::placeholder { color: #8a8a90; }
      #hoq-discord .hoq-feed-attached { display: flex; align-items: center; gap: 10px; margin-top: 8px; padding: 7px 9px;
        background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09); border-radius: 10px; position: relative; }
      /* display: flex beat the hidden attribute: an empty box sat under the composer */
      #hoq-discord .hoq-feed-attached[hidden] { display: none; }
      #hoq-discord .hoq-feed-attached img { width: 34px; height: 34px; border-radius: 6px; object-fit: cover; flex: none; }
      #hoq-discord .hoq-feed-attached .fa-t { color: #fff; font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-feed-attached .fa-a { color: #b0b0b6; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-feed-attached .fa-x { margin-left: auto; background: none; border: 0; color: #b0b0b6; cursor: pointer; font-size: 16px; padding: 2px 6px; }
      #hoq-discord .hoq-feed-attached .fa-x:hover { color: #fff; }
      #hoq-discord .hoq-feed-crow { display: flex; align-items: center; gap: 8px; margin-top: 9px; }
      #hoq-discord .hoq-feed-attach { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09);
        color: #cfcfd4; font: 600 12px Inter, system-ui, sans-serif; padding: 7px 12px; border-radius: 9px; cursor: pointer;
        transition: background .14s ease, color .14s ease, border-color .14s ease; }
      #hoq-discord .hoq-feed-attach:hover { color: #fff; border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 40%, transparent); }
      #hoq-discord .hoq-feed-attach.on { color: #fff; background: color-mix(in srgb, var(--sc-accent,#ff5500) 20%, transparent);
        border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 50%, transparent); }
      #hoq-discord .hoq-feed-post { margin-left: auto; background: var(--sc-accent,#ff5500); border: 0; color: #fff;
        font: 700 12.5px Inter, system-ui, sans-serif; padding: 8px 18px; border-radius: 9px; cursor: pointer;
        box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent,#ff5500) 35%, transparent); transition: filter .14s ease, opacity .14s ease; }
      #hoq-discord .hoq-feed-post:hover { filter: brightness(1.08); }
      #hoq-discord .hoq-feed-post:disabled { opacity: .45; cursor: default; box-shadow: none; }
      #hoq-discord .hoq-feed-list { display: flex; flex-direction: column; gap: 10px; }
      #hoq-discord .hoq-feed-item { display: flex; gap: 11px; align-items: flex-start; padding: 11px 12px;
        background: rgba(12,12,14,0.5); border: 1px solid rgba(255,255,255,0.07); border-radius: 12px;
        backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); animation: hoqIn .2s ease; }
      #hoq-discord .hoq-feed-item.sys { border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 28%, transparent);
        background: color-mix(in srgb, var(--sc-accent,#ff5500) 8%, rgba(12,12,14,0.5)); }
      #hoq-discord .hoq-feed-item.pending { opacity: .6; }
      #hoq-discord .hoq-fi-av { width: 38px; height: 38px; border-radius: 50%; object-fit: cover; flex: none; background: rgba(255,255,255,0.06); }
      #hoq-discord .hoq-fi-body { flex: 1; min-width: 0; }
      #hoq-discord .hoq-fi-head { display: flex; align-items: baseline; gap: 8px; }
      #hoq-discord .hoq-fi-name { color: #fff; font-weight: 700; font-size: 13px; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord a.hoq-fi-name:hover { color: var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-fi-time { color: #7f7f86; font-size: 11px; flex: none; margin-left: auto; }
      #hoq-discord .hoq-fi-text { color: #dcdce0; font-size: 13px; line-height: 1.45; margin-top: 3px; white-space: pre-wrap; word-break: break-word; }
      #hoq-discord .hoq-fi-track { display: flex; gap: 10px; align-items: center; margin-top: 8px; padding: 8px 9px;
        background: rgba(255,255,255,0.045); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; cursor: pointer;
        text-decoration: none; transition: background .14s ease; }
      #hoq-discord .hoq-fi-track:hover { background: rgba(255,255,255,0.08); }
      #hoq-discord .hoq-fi-track img { width: 40px; height: 40px; border-radius: 7px; object-fit: cover; flex: none; }
      #hoq-discord .hoq-fi-track .ft-t { color: #fff; font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-fi-track .ft-a { color: #b0b0b6; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-fi-track .ft-play { margin-left: auto; color: var(--sc-accent,#ff5500); flex: none; }
      #hoq-discord .hoq-feed-empty { text-align: center; color: #9a9aa0; font-size: 12.5px; padding: 18px 10px; line-height: 1.5; }
      #hoq-discord .hoq-feed-off { color: #8a8a90; font-size: 11.5px; margin-top: 4px; }
      #hoq-discord .hoq-dc-sclink { color: var(--sc-accent,#ff5500); font-size: 11px; cursor: pointer; text-decoration: none; }
      #hoq-discord .hoq-dc-sclink:hover { text-decoration: underline; }
      #hoq-discord .hoq-dc-open { width: 100%; padding: 11px; border-radius: 10px; cursor: pointer;
        border: 0; background: var(--sc-accent-bg,#5865F2); color: #fff; font-weight: 700; font-size: 14px; }
      #hoq-discord .hoq-dc-open:hover { filter: brightness(1.1); }
      /* Discord server embed */
      #hoq-discord .hoq-dc-embed { display: flex; gap: 13px; align-items: center; margin-bottom: 10px;
        background: rgba(88,101,242,0.10); border: 1px solid rgba(88,101,242,0.35);
        border-radius: 12px; padding: 13px; }
      #hoq-discord .hoq-dc-embed .hoq-dc-eicon { width: 46px; height: 46px; border-radius: 12px; object-fit: cover;
        background: #5865F2; flex: none; }
      #hoq-discord .hoq-dc-embed .hoq-dc-etext { min-width: 0; flex: 1; }
      #hoq-discord .hoq-dc-embed .hoq-dc-ename { color: #fff; font-weight: 800; font-size: 15px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-dc-embed .hoq-dc-eonline { color: #b7f7c0; font-size: 12px; margin-top: 2px; display: flex; align-items: center; gap: 6px; }
      #hoq-discord .hoq-dc-embed .hoq-dc-dot { width: 8px; height: 8px; border-radius: 50%; background: #3ba55d; display: inline-block; }
      /* Last.fm scrobbler */
      #hoq-discord .hoq-lf { display: flex; gap: 14px; align-items: center;
        background: rgba(12,12,14,0.55); backdrop-filter: blur(20px) saturate(1.3);
        border: 1px solid rgba(255,255,255,0.09);
        border-radius: 12px; padding: 14px; }
      #hoq-discord .hoq-lf-logo { width: 44px; height: 44px; border-radius: 12px; flex: none;
        background: linear-gradient(180deg,#e21212,#b40707); display: flex; align-items: center; justify-content: center;
        box-shadow: 0 3px 10px rgba(213,16,7,0.32); }
      #hoq-discord .hoq-lf-logo svg { display: block; }
      #hoq-discord .hoq-lf-text { flex: 1; min-width: 0; }
      #hoq-discord .hoq-lf-state { color: #fff; font-weight: 700; font-size: 14.5px; }
      #hoq-discord .hoq-lf-sub { color: #8a8a8c; font-size: 12px; margin-top: 3px; line-height: 1.4; }
      #hoq-discord .hoq-lf-btn { border: 0; border-radius: 10px; padding: 9px 18px; cursor: pointer;
        font-weight: 700; font-size: 13px; background: #d51007; color: #fff; flex: none;
        transition: filter .12s ease, background .12s ease; }
      #hoq-discord .hoq-lf-btn:hover { filter: brightness(1.12); }
      #hoq-discord .hoq-lf-btn:disabled { opacity: .6; cursor: default; filter: none; }
      #hoq-discord .hoq-lf-state.is-warn { color: #ffb36b; }
      /* ListenBrainz, under Last.fm */
      #hoq-discord .hoq-lb { margin-top: 10px; align-items: flex-start; }
      #hoq-discord .hoq-lb > .hoq-lf-btn { margin-top: 4px; }
      #hoq-discord .hoq-lb-logo { background: linear-gradient(180deg,#eb743b,#c4532a); box-shadow: 0 3px 10px rgba(235,116,59,0.3);
        color: #fff; font: 800 15px/1 Inter,-apple-system,"Segoe UI",Arial,sans-serif; letter-spacing: -.5px; }
      #hoq-discord .hoq-lb-btn { background: #353070; }
      #hoq-discord .hoq-lb-form { display: flex; align-items: center; gap: 10px; margin-top: 9px; flex-wrap: wrap; }
      #hoq-discord .hoq-lb-form[hidden], #hoq-discord .hoq-lb-fix[hidden] { display: none; }
      #hoq-discord .hoq-lb-fix { display: flex; align-items: center; gap: 12px; margin-top: 9px; flex-wrap: wrap; }
      #hoq-discord .hoq-lb-again { border: 1px solid rgba(255,255,255,0.14); border-radius: 8px; padding: 6px 12px; cursor: pointer;
        background: rgba(255,255,255,0.07); color: #fff; font: 600 12.5px Inter,-apple-system,"Segoe UI",Arial,sans-serif; }
      #hoq-discord .hoq-lb-again:hover { background: rgba(255,255,255,0.13); }
      #hoq-discord .hoq-lb-again:disabled { opacity: .6; cursor: default; }
      #hoq-discord .hoq-lb-token { flex: 1 1 200px; min-width: 0; background: rgba(255,255,255,0.06); color: #fff;
        border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; padding: 7px 10px; font: 12.5px ui-monospace,Consolas,monospace; outline: none; }
      #hoq-discord .hoq-lb-token:focus { border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent); }
      #hoq-discord .hoq-lb-link, #hoq-discord .hoq-lb-prof { color: #c9c9d2 !important; font-size: 12px; text-decoration: underline; text-underline-offset: 2px; }
      #hoq-discord .hoq-lb-link:hover, #hoq-discord .hoq-lb-prof:hover { color: #fff !important; }
      #hoq-discord .hoq-love-box { margin-top: 10px; }
      #hoq-discord .hoq-lf-btn.is-off { background: rgba(255,255,255,0.08); color: #d8d8db;
        border: 1px solid rgba(255,255,255,0.12); }
      #hoq-discord .hoq-lf-btn.is-off:hover { background: rgba(255,255,255,0.14); filter: none; }
      /* Discord Rich Presence */
      #hoq-discord .hoq-rp { background: rgba(12,12,14,0.55); backdrop-filter: blur(20px) saturate(1.3);
        border: 1px solid rgba(255,255,255,0.09); border-radius: 12px; padding: 2px 14px; }
      #hoq-discord .hoq-rp-row { display: flex; align-items: center; justify-content: space-between;
        gap: 14px; padding: 11px 0; cursor: pointer; transition: opacity .15s ease; }
      #hoq-discord .hoq-rp-row + .hoq-rp-row { border-top: 1px solid rgba(255,255,255,0.06); }
      #hoq-discord .hoq-rp-static { cursor: default; }
      #hoq-discord .hoq-rp-row > span { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      #hoq-discord .hoq-rp-row b { color: #fff; font-size: 13.5px; font-weight: 700; }
      #hoq-discord .hoq-rp-row em { color: #8a8a8c; font-size: 12px; font-style: normal;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #hoq-discord .hoq-rp-preview { color: var(--sc-accent,#ff5500) !important; font-weight: 600; }
      #hoq-discord .hoq-rp.is-off .hoq-rp-row:not(:first-child) { opacity: .4; pointer-events: none; }
      /* switches: same look as the Settings palette toggles */
      #hoq-discord .hoq-rp-sw { appearance: none; -webkit-appearance: none; flex: none; cursor: pointer;
        box-sizing: border-box; width: 42px; height: 23px; border-radius: 23px; position: relative; margin: 0;
        background: rgba(255,255,255,0.04); border: 1.5px solid rgba(255,255,255,0.24);
        transition: background .2s ease, border-color .2s ease; }
      #hoq-discord .hoq-rp-sw:hover { border-color: rgba(255,255,255,0.44); background: rgba(255,255,255,0.07); }
      #hoq-discord .hoq-rp-sw::after { content: ''; position: absolute; top: 4px; left: 4px; width: 11px; height: 11px;
        border-radius: 50%; background: rgba(255,255,255,0.5);
        transition: transform .26s cubic-bezier(.34,1.55,.64,1), width .16s ease, height .16s ease,
          top .16s ease, left .16s ease, background .2s ease; }
      #hoq-discord .hoq-rp-sw:checked { background: var(--sc-accent,#ff5500); border-color: var(--sc-accent,#ff5500);
        box-shadow: 0 0 10px color-mix(in srgb, var(--sc-accent,#ff5500) 45%, transparent); }
      #hoq-discord .hoq-rp-sw:checked::after { width: 16px; height: 16px; top: 2px; left: 2px; background: #fff;
        box-shadow: 0 1px 3px rgba(0,0,0,0.5); transform: translateX(19px); }
      #hoq-discord .hoq-rp-sw:focus-visible { outline: 2px solid color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent); outline-offset: 2px; }
      /* status-line segmented control */
      #hoq-discord .hoq-rp-seg { display: flex; flex: none; gap: 2px; padding: 3px; border-radius: 10px;
        background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09); }
      #hoq-discord .hoq-rp-seg button { border: 0; border-radius: 7px; padding: 6px 12px; cursor: pointer;
        background: transparent; color: #b9b9bd; font-size: 12.5px; font-weight: 600;
        transition: background .12s ease, color .12s ease; }
      #hoq-discord .hoq-rp-seg button:hover { color: #fff; }
      #hoq-discord .hoq-rp-seg button.on { background: var(--sc-accent,#ff5500); color: #fff; }
      /* your own shortcuts */
      #hoq-discord .hoq-keys { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 28px; padding: 4px 0 14px; border-top: 1px solid rgba(255,255,255,0.06); }
      #hoq-discord .hoq-keys[hidden] { display: none; }
      #hoq-discord .hoq-key { display: flex; align-items: center; gap: 8px; min-height: 40px; min-width: 0; color: #d9d9de; font-size: 13px; }
      #hoq-discord .hoq-key > span { flex: 1; min-width: 0; }
      #hoq-discord .hoq-key-pre { grid-column: 1 / -1; display: flex; align-items: center; gap: 14px; margin-top: 8px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.06); }
      #hoq-discord .hoq-key-pre span { color: #a2a2aa; font-size: 12px; line-height: 17px; }
      #hoq-discord .hoq-key-pre button { flex: none; }
      #hoq-discord .hoq-key button, #hoq-discord .hoq-key-pre button { height: 30px; box-sizing: border-box; padding: 0 12px; border-radius: 8px; cursor: pointer; font-family: inherit; font-size: 12.5px; font-weight: 600;
        border: 1px solid rgba(255,255,255,0.1); background: rgba(255,255,255,0.04); color: #c9c9d2; white-space: nowrap; }
      #hoq-discord .hoq-key button:hover, #hoq-discord .hoq-key-pre button:hover { background: rgba(255,255,255,0.1); color: #fff; }
      #hoq-discord .hoq-key .is-set { color: #fff; }
      #hoq-discord .hoq-key .is-bad { color: #ffb4a8; border-color: rgba(255,120,100,0.45); }
      #hoq-discord .hoq-key .is-rec, #hoq-discord .hoq-key-pre .is-rec { color: #fff; border-color: var(--sc-accent,#ff5500); background: color-mix(in srgb, var(--sc-accent,#ff5500) 18%, transparent); }
      #hoq-discord .hoq-key .hoq-key-x { width: 30px; padding: 0; }
      #hoq-discord .hoq-keys p { grid-column: 1 / -1; margin: 6px 0 0; color: #8a8a8c; font-size: 12px; line-height: 17px; }
      /* Discord webhook */
      #hoq-discord .hoq-hook-state.is-bad { color: #ffb4a8; }
      #hoq-discord .hoq-hook-edit { display: flex; gap: 8px; padding: 0 0 12px; }
      #hoq-discord .hoq-hook-input { flex: 1; min-width: 0; box-sizing: border-box; padding: 9px 12px; border-radius: 9px;
        border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.04); color: #e4e4e6;
        font-size: 13px; outline: none; }
      #hoq-discord .hoq-hook-input:focus { border-color: var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-hook-save { border: 0; border-radius: 9px; padding: 9px 16px; cursor: pointer; flex: none;
        font-weight: 700; font-size: 12px; background: var(--sc-accent,#ff5500); color: #fff; }
      #hoq-discord .hoq-hook-save:disabled { opacity: .6; cursor: default; }
      #hoq-discord .hoq-hook-remove { flex: none; border: 1px solid rgba(255,255,255,0.12); border-radius: 8px;
        padding: 6px 12px; cursor: pointer; background: rgba(255,255,255,0.05); color: #c9c9d2; font-size: 12px; font-weight: 600; }
      #hoq-discord .hoq-hook-remove:hover { background: rgba(255,255,255,0.1); color: #fff; }
      #hoq-discord .hoq-pair-btn { flex: none; border: 0; border-radius: 9px; padding: 9px 16px; cursor: pointer;
        font-weight: 700; font-size: 12px; background: var(--sc-accent,#ff5500); color: #fff; }
      #hoq-discord .hoq-pair-btn:hover { filter: brightness(1.1); }
      #hoq-discord .hoq-hoq-sec > .hoq-dc-label { display: none; }
      /* Account card: picture | who + stats | buttons, profile switches as a
         footer row. One quiet card: no rings, no boxed chips, no glow. */
      #hoq-discord .hoq-hoq-bar { position: relative; overflow: hidden; display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; column-gap: 14px;
        padding: 14px 16px; margin-bottom: 6px; border-radius: 14px;
        background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); }
      #hoq-discord .hoq-hoq-bar > :not(.hoq-hoq-banner) { position: relative; z-index: 1; }
      /* their banner / page background / blurred picture, kept dim so text reads */
      #hoq-discord .hoq-hoq-banner { position: absolute; inset: 0; z-index: 0; opacity: 0; transition: opacity .4s ease;
        background-size: cover; background-position: center; }
      #hoq-discord .hoq-hoq-banner.is-blur { inset: -40px; filter: blur(30px) saturate(1.4); transform: scale(1.15); }
      #hoq-discord .hoq-hoq-banner::after { content: ''; position: absolute; inset: 0;
        background: linear-gradient(90deg, rgba(12,12,15,0.9) 0%, rgba(12,12,15,0.78) 55%, rgba(12,12,15,0.6) 100%); }
      #hoq-discord .hoq-hoq-bar.has-card .hoq-hoq-banner { opacity: 1; }
      #hoq-discord .hoq-hoq-pic { width: 52px; height: 52px; border-radius: 50%; object-fit: cover;
        background: rgba(255,255,255,0.06); box-shadow: 0 4px 14px rgba(0,0,0,.35); }
      #hoq-discord .hoq-hoq-pic.is-logo { object-fit: contain; padding: 9px; box-sizing: border-box; box-shadow: none; }
      #hoq-discord .hoq-hoq-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      #hoq-discord .hoq-hoq-line1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
      #hoq-discord .hoq-hoq-name { font-size: 15px; font-weight: 650; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-hoq-badges { display: flex; gap: 4px; flex: none; }
      #hoq-discord .hoq-hoq-badge { font-size: 10.5px; font-weight: 600; line-height: 17px; padding: 0 6px; border-radius: 5px;
        color: #d4d4dc; background: rgba(255,255,255,0.09); white-space: nowrap; }
      #hoq-discord .hoq-hoq-badge:first-child { color: color-mix(in srgb, var(--sc-accent,#ff5500) 55%, #fff);
        background: color-mix(in srgb, var(--sc-accent,#ff5500) 18%, transparent); }
      #hoq-discord .hoq-hoq-sub { font-style: normal; font-size: 12px; color: #8e8e99; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-hoq-sub.is-bad { color: #ff8a7a; white-space: normal; }
      #hoq-discord .hoq-hoq-bio { font-size: 12.5px; color: #d6d6dc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-hoq-bio[hidden], #hoq-discord .hoq-hoq-mini[hidden], #hoq-discord .hoq-hoq-pub[hidden] { display: none; }
      /* stats: one line of text, numbers bright, dot-separated */
      #hoq-discord .hoq-hoq-mini { display: flex; min-width: 0; margin-top: 2px; font-size: 12px; color: #8e8e99;
        white-space: nowrap; overflow: hidden; }
      #hoq-discord .hoq-hoq-chip { flex: none; }
      #hoq-discord .hoq-hoq-chip:last-child { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-hoq-chip + .hoq-hoq-chip::before { content: '·'; margin: 0 7px; color: #5c5c66; }
      #hoq-discord .hoq-hoq-chip b { color: #f0f0f4; font-weight: 600; }
      #hoq-discord .hoq-hoq-btns { display: flex; gap: 6px; }
      #hoq-discord .hoq-hoq-btns button { height: 30px; padding: 0 13px; border-radius: 8px; font-size: 12px; font-weight: 600; }
      #hoq-discord .hoq-hoq-bar.is-in .hoq-hoq-btn { background: transparent; color: #c9c9d2;
        border: 1px solid rgba(255,255,255,0.14); }
      #hoq-discord .hoq-hoq-bar.is-in .hoq-hoq-btn:hover { color: #fff; border-color: rgba(255,255,255,0.28); filter: none; }
      /* "On my profile" footer: two small toggle pills */
      #hoq-discord .hoq-hoq-pubs { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
        margin-top: 12px; padding-top: 11px; border-top: 1px solid rgba(255,255,255,0.07); font-size: 11.5px; color: #7d7d88; }
      #hoq-discord .hoq-hoq-pubs:not(:has(.hoq-hoq-pub:not([hidden]))) { display: none; }
      #hoq-discord .hoq-hoq-pubs > span { margin-right: 4px; }
      #hoq-discord .hoq-hoq-pub { position: relative; display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px;
        border-radius: 99px; background: rgba(255,255,255,0.06); color: #b4b4be; cursor: pointer; user-select: none;
        transition: background .14s ease, color .14s ease; }
      #hoq-discord .hoq-hoq-pub:hover { background: rgba(255,255,255,0.1); color: #fff; }
      #hoq-discord .hoq-hoq-pub input { position: absolute; opacity: 0; pointer-events: none; }
      #hoq-discord .hoq-hoq-pub::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: #5c5c66; transition: background .14s ease; }
      #hoq-discord .hoq-hoq-pub:has(input:checked) { background: color-mix(in srgb, var(--sc-accent,#ff5500) 16%, transparent);
        color: color-mix(in srgb, var(--sc-accent,#ff5500) 55%, #fff); }
      #hoq-discord .hoq-hoq-pub:has(input:checked)::before { background: var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-hoq-pub:has(input:focus-visible) { outline: 2px solid var(--sc-accent,#ff5500); outline-offset: 2px; }
      #hoq-discord .hoq-hoq-sec { container-type: inline-size; }
      @container (max-width: 520px) { #hoq-discord .hoq-hoq-bar { grid-template-columns: auto minmax(0, 1fr); }
        #hoq-discord .hoq-hoq-btns { grid-column: 1 / -1; margin-top: 10px; } }
      #hoq-discord .hoq-pair-linkbtn { flex: none; border: 1px solid rgba(255,255,255,0.14); border-radius: 9px;
        padding: 8px 15px; cursor: pointer; font-weight: 700; font-size: 12px;
        background: rgba(255,255,255,0.05); color: #e4e4e6; }
      #hoq-discord .hoq-pair-linkbtn:hover { background: rgba(255,255,255,0.1); }
      #hoq-discord .hoq-pair-linkbtn:disabled { opacity: .6; cursor: default; }
      /* Accounts: one card; the account you're on first, then the saved ones */
      #hoq-discord .hoq-acct { border-radius: 14px; background: rgba(14,14,16,0.62); border: 1px solid rgba(255,255,255,0.07); padding: 4px 14px 10px; }
      #hoq-discord .hoq-acct-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.06); }
      #hoq-discord .hoq-acct-av { flex: none; width: 36px; height: 36px; border-radius: 50%; object-fit: cover; display: grid; place-items: center;
        background: rgba(255,255,255,0.08); color: #a9a9b1; }
      #hoq-discord .hoq-acct-av .hoq-ic { width: 18px; height: 18px; }
      #hoq-discord .hoq-acct-row > span:not(.hoq-acct-av):not(.hoq-acct-tag) { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      #hoq-discord .hoq-acct-row b { color: #f1f1f3; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-acct-row em { font-style: normal; color: #9b9ba3; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-acct-row.is-cur .hoq-acct-av { box-shadow: 0 0 0 2px #151517, 0 0 0 4px var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-acct-tag { flex: none; display: inline-flex; align-items: center; gap: 5px; color: #b5f0c6; font-size: 12px; font-weight: 600; }
      #hoq-discord .hoq-acct-tag .hoq-ic { width: 14px; height: 14px; }
      #hoq-discord .hoq-acct-empty { padding: 14px 0; color: #9b9ba3; font-size: 12.5px; }
      #hoq-discord .hoq-acct-new { margin-top: 8px; width: 100%; justify-content: flex-start; color: #e6e6ea; }
      #hoq-discord .hoq-sub {
        display: flex; gap: 4px; margin: 0 0 16px;
        border-bottom: 1px solid rgba(255,255,255,0.09); padding-bottom: 0;
      }
      #hoq-discord .hoq-subtab {
        background: none; border: 0; cursor: pointer;
        padding: 7px 2px; margin-right: 18px;
        font: 700 12.5px/1 Inter, -apple-system, Arial, sans-serif;
        color: #8b8b8f; letter-spacing: .2px;
        border-bottom: 2px solid transparent; margin-bottom: -1px;
      }
      #hoq-discord .hoq-subtab:hover { color: #d2d2d6; }
      #hoq-discord .hoq-subtab.hoq-on {
        color: #fff; border-bottom-color: var(--sc-accent, #ff5500);
      }
      /* One pane at a time; sections are tagged in ensureDiscordPanel(). */
      #hoq-discord[data-pane="social"] .hoq-dc-sec.hoq-pane-set,
      #hoq-discord[data-pane="social"] .hoq-dc-sec.hoq-pane-changes { display: none !important; }
      #hoq-discord[data-pane="settings"] .hoq-dc-sec:not(.hoq-pane-set) { display: none !important; }
      #hoq-discord[data-pane="changes"] .hoq-dc-sec:not(.hoq-pane-changes) { display: none !important; }
      /* Changes: what's new, one card per update, newest first (HOQ_CHANGES) */
      #hoq-discord .hoq-chg-tab { position: relative; }
      #hoq-discord .hoq-chg-dot { position: absolute; top: 2px; right: -9px; width: 7px; height: 7px; border-radius: 50%;
        background: var(--sc-accent, #ff5500); box-shadow: 0 0 8px color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent); }
      #hoq-discord .hoq-chg-dot[hidden] { display: none; }
      #hoq-discord .hoq-pane-changes { background: none; border: 0; padding: 0; box-shadow: none; }
      #hoq-discord .hoq-chg-list { display: flex; flex-direction: column; gap: 14px; }
      #hoq-discord .hoq-chg { padding: 16px 18px 8px; border-radius: 14px; background: rgba(255,255,255,0.035);
        border: 1px solid rgba(255,255,255,0.07); }
      #hoq-discord .hoq-chg.is-latest { border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 45%, transparent);
        background: color-mix(in srgb, var(--sc-accent,#ff5500) 7%, rgba(255,255,255,0.03)); }
      #hoq-discord .hoq-chg-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
      #hoq-discord .hoq-chg-head b { color: #fff; font-size: 15px; font-weight: 800; letter-spacing: -.01em; }
      #hoq-discord .hoq-chg-head span { color: #8e8e99; font-size: 12px; white-space: nowrap; }
      #hoq-discord .hoq-chg ul { margin: 0; padding: 0; list-style: none; }
      #hoq-discord .hoq-chg li { display: flex; gap: 12px; align-items: flex-start; padding: 9px 0;
        border-top: 1px solid rgba(255,255,255,0.05); color: #cfcfd6; font-size: 13px; line-height: 1.5; }
      #hoq-discord .hoq-chg li:first-child { border-top: 0; }
      #hoq-discord .hoq-chg-tags { flex: none; display: flex; gap: 4px; width: 96px; padding-top: 1px; }
      #hoq-discord .hoq-chg-tags em { font-style: normal; font-size: 10.5px; font-weight: 800; letter-spacing: .05em;
        text-transform: uppercase; padding: 2px 6px; border-radius: 6px; line-height: 1.45; }
      #hoq-discord .hoq-chg-k.is-new { color: #fff; background: color-mix(in srgb, var(--sc-accent,#ff5500) 72%, transparent); }
      #hoq-discord .hoq-chg-k.is-fix { color: #a7ebc0; background: rgba(60,190,110,0.17); }
      #hoq-discord .hoq-chg-w { color: #c4c4cc; background: rgba(255,255,255,0.09); }
      #hoq-discord .hoq-chg-t { flex: 1 1 auto; min-width: 0; }
      #hoq-discord .hoq-acct-new:hover { background: color-mix(in srgb, var(--sc-accent,#ff5500) 22%, rgba(12,12,14,0.6)); }
      /* Jam: one card. Idle: start one, or join with a code or an invite link (and
         any invites or friends' jams right there). Live: who's in, the invite, what's
         playing, what's next. */
      #hoq-discord .hoq-jam { border-radius: 14px; background: rgba(14,14,16,0.62); border: 1px solid rgba(255,255,255,0.07); padding: 16px; }
      #hoq-discord .hoq-jam-hero { display: flex; gap: 13px; align-items: flex-start; margin-bottom: 14px; }
      #hoq-discord .hoq-jam-icon { flex: none; width: 40px; height: 40px; border-radius: 10px; display: grid; place-items: center; color: #fff;
        background: color-mix(in srgb, var(--sc-accent,#ff5500) 26%, transparent); }
      #hoq-discord .hoq-jam-icon .hoq-ic { width: 20px; height: 20px; }
      #hoq-discord .hoq-jam-htext b { display: block; color: #fff; font-size: 14px; margin-bottom: 3px; }
      #hoq-discord .hoq-jam-htext span { color: #a9a9b1; font-size: 12.5px; line-height: 1.45; }
      #hoq-discord .hoq-jam-or { display: flex; align-items: center; gap: 10px; margin: 14px 0 10px; color: #7f7f87; font-size: 11.5px; }
      #hoq-discord .hoq-jam-or::before, #hoq-discord .hoq-jam-or::after { content: ''; flex: 1; height: 1px; background: rgba(255,255,255,0.08); }
      #hoq-discord .hoq-jam-joinrow { display: flex; gap: 8px; }
      #hoq-discord .hoq-jam-input { flex: 1 1 auto; min-width: 0; height: 32px; box-sizing: border-box; padding: 0 11px; border-radius: 8px;
        border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.04); color: #fff; outline: none;
        font: 500 13px Inter,-apple-system,"Segoe UI",Arial,sans-serif; }
      #hoq-discord .hoq-jam-input::placeholder { color: #7d7d85; }
      #hoq-discord .hoq-jam-input:focus { border-color: var(--sc-accent,#ff5500); }
      #hoq-discord .hoq-jam-list { display: flex; flex-direction: column; gap: 2px; margin-top: 12px; }
      #hoq-discord .hoq-jam-list > em { font-style: normal; color: #8f8f97; font-size: 11.5px; margin-bottom: 4px; }
      #hoq-discord .hoq-jam-pick { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 9px; }
      #hoq-discord .hoq-jam-pick:hover { background: rgba(255,255,255,0.04); }
      #hoq-discord .hoq-jam-pick.is-invite { background: color-mix(in srgb, var(--sc-accent,#ff5500) 12%, transparent); }
      #hoq-discord .hoq-jam-pick > span:not(.hoq-jam-av) { flex: 1 1 auto; min-width: 0; color: #c8c8ce; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-jam-pick b { color: #fff; font-weight: 700; }
      #hoq-discord .hoq-jam-av { flex: none; width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; overflow: hidden;
        font: 700 11px Inter,-apple-system,Arial,sans-serif; color: #fff; background: hsl(var(--h,20) 45% 38%); }
      #hoq-discord .hoq-jam-av img { width: 100%; height: 100%; object-fit: cover; }
      #hoq-discord .hoq-jam-top { display: flex; align-items: flex-start; gap: 12px; }
      #hoq-discord .hoq-jam-title { flex: 1 1 auto; min-width: 0; }
      #hoq-discord .hoq-jam-title b { display: block; color: #fff; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-jam-title span { display: block; margin-top: 2px; color: #a9a9b1; font-size: 12.5px; }
      #hoq-discord .hoq-jam-back { border: 0; padding: 0; margin-left: 4px; background: none; cursor: pointer;
        color: var(--sc-accent,#ff5500); font: 700 12px Inter,-apple-system,Arial,sans-serif; text-decoration: underline; }
      #hoq-discord .hoq-jam-people { display: flex; align-items: center; margin: 12px 0 2px; }
      #hoq-discord .hoq-jam-people .hoq-jam-av { width: 28px; height: 28px; margin-right: -6px; box-shadow: 0 0 0 2px #151517; }
      #hoq-discord .hoq-jam-people .hoq-jam-av.is-host { box-shadow: 0 0 0 2px #151517, 0 0 0 4px var(--sc-accent,#ff5500); margin-right: -2px; }
      #hoq-discord .hoq-jam-people em { font-style: normal; margin-left: 14px; color: #a9a9b1; font-size: 12px; min-width: 0;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-jam-invite { display: flex; align-items: center; gap: 8px; margin-top: 14px; padding: 8px 8px 8px 12px; border-radius: 10px;
        background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.07); }
      #hoq-discord .hoq-jam-invite > span { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      #hoq-discord .hoq-jam-invite small { color: #8f8f97; font-size: 11px; }
      #hoq-discord .hoq-jam-code { color: #fff; user-select: all; cursor: text; font: 700 15px/1.2 ui-monospace, Consolas, monospace; letter-spacing: 2px; }
      #hoq-discord .hoq-jam-sub { display: flex; align-items: center; justify-content: space-between; margin: 16px 0 6px;
        color: #a7a7af; font-size: 12.5px; font-weight: 600; }
      #hoq-discord .hoq-jam-row { display: flex; align-items: center; gap: 11px; padding: 6px; border-radius: 9px; }
      #hoq-discord .hoq-jam-react { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin: 6px 0 2px; }
      #hoq-discord .hoq-jam-rx { border: 0; background: rgba(255,255,255,0.06); border-radius: 999px; width: 36px; height: 30px;
        font-size: 16px; line-height: 1; cursor: pointer; transition: transform .12s ease, background .12s ease; }
      #hoq-discord .hoq-jam-rx:hover { background: rgba(255,255,255,0.13); transform: translateY(-1px) scale(1.08); }
      #hoq-discord .hoq-jam-rx:active { transform: scale(.94); }
      #hoq-discord .hoq-jam-vote { margin-left: auto; }
      #hoq-discord .hoq-jam-row:hover { background: rgba(255,255,255,0.035); }
      #hoq-discord .hoq-jam-row img { flex: none; width: 40px; height: 40px; border-radius: 7px; object-fit: cover; background: rgba(255,255,255,0.06); }
      #hoq-discord .hoq-jam-row.is-now img { width: 48px; height: 48px; }
      #hoq-discord .hoq-jam-rt { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      #hoq-discord .hoq-jam-row b { color: #fff; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-jam-row small { color: #9b9ba3; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #hoq-discord .hoq-jam-row .hoq-eq { position: static; flex: none; background: none; padding: 0; }
      #hoq-discord .hoq-jam-row.is-paused .hoq-eq i { animation: none; height: 3px; background: #a1a1a8; }
      #hoq-discord .hoq-jam-row .hoq-btn { opacity: .75; }
      #hoq-discord .hoq-jam-row:hover .hoq-btn { opacity: 1; }
      #hoq-discord .hoq-jam-q { display: flex; flex-direction: column; max-height: 300px; overflow-y: auto; }
      #hoq-discord .hoq-jam-empty { padding: 10px 6px; color: #8f8f97; font-size: 12.5px; line-height: 1.45; }
      #hoq-discord .hoq-jam-add { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
      #hoq-discord .hoq-jam-open { display: flex; gap: 10px; align-items: center; justify-content: space-between; margin-top: 14px; padding-top: 12px;
        border-top: 1px solid rgba(255,255,255,0.07); font-size: 12.5px; color: #c4c4ca; cursor: pointer; }
      #hoq-discord .hoq-jam-msg { margin-top: 10px; color: #c9c9cf; font-size: 12px; }
      #hoq-discord .hoq-jam-msg:empty { display: none; }
    </style>
    <div class="hoq-dc-card">
      <div class="hoq-dc-top">
        <img class="hoq-dc-logo" src="${HOQ_LOGO}">
        <div class="hoq-dc-titles"><span>holdonquietly</span></div>
        <div class="hoq-dc-accent" title="Current accent"><i class="a1"></i><i class="a2"></i></div>
      </div>
      <div class="hoq-sub">
        <button class="hoq-subtab hoq-on" data-pane="social">Social</button>
        <button class="hoq-subtab" data-pane="settings">Settings</button>
        <button class="hoq-subtab hoq-chg-tab" data-pane="changes">Changes<i class="hoq-chg-dot" hidden></i></button>
      </div>
      <div class="hoq-dc-body">
      <div class="hoq-dc-sec hoq-wide hoq-pc-sec is-off">
        <div class="hoq-dc-label">Your PC</div>
        <div class="hoq-pc"></div>
      </div>
      <div class="hoq-dc-sec hoq-wide hoq-np-sec">
        <div class="hoq-dc-label">Now playing</div>
        <div class="hoq-dc-presence">
          <div class="hoq-np-bg"></div>
          <img class="hoq-dc-cover" src="${HOQ_LOGO}" alt="">
          <div class="hoq-dc-ptext">
            <b class="hoq-np-status">${hoqIc('discord')}<span>Nothing playing</span></b>
            <span class="hoq-dc-title">Nothing playing</span>
            <span class="hoq-dc-artist"></span>
            <div class="hoq-np-meta"></div>
          </div>
          <div class="hoq-dc-quick">
            <button type="button" class="hoq-btn" data-act="share" title="Post this song to the Discord server">${hoqIc('discord')}<span class="hoq-btn-l">Share to Discord</span></button>
            <button type="button" class="hoq-btn" data-act="play" title="The bot plays it in your voice channel">${hoqIc('play')}<span class="hoq-btn-l">Play in Discord</span></button>
            <button type="button" class="hoq-btn" data-act="copy" title="Copy the song's SoundCloud link">${hoqIc('link')}<span class="hoq-btn-l">Copy link</span></button>
          </div>
          <div class="hoq-np-progress"><span class="hoq-dc-pos">0:00</span><div class="hoq-dc-bar"><i></i></div><span class="hoq-dc-dur">0:00</span></div>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-friends-sec">
        <div class="hoq-dc-label">Friends listening<span class="hoq-dc-count"></span></div>
        <div class="hoq-dc-friends"></div>
      </div>
      <div class="hoq-dc-sec hoq-jam-sec">
        <div class="hoq-dc-label">Jam</div>
        <div class="hoq-jam"></div>
      </div>
      <div class="hoq-dc-sec hoq-hoq-sec hoq-wide">
        <div class="hoq-dc-label">holdonquietly account</div>
        <div class="hoq-hoq-bar">
          <div class="hoq-hoq-banner"></div>
          <img class="hoq-hoq-pic" alt="">
          <div class="hoq-hoq-text">
            <div class="hoq-hoq-line1"><b class="hoq-hoq-name">holdonquietly account</b><span class="hoq-hoq-badges"></span></div>
            <em class="hoq-hoq-sub">Not signed in · keeps your listening stats and settings with you</em>
            <span class="hoq-hoq-bio" hidden></span>
            <span class="hoq-hoq-mini" hidden></span>
          </div>
          <div class="hoq-hoq-btns">
            <button class="hoq-pair-linkbtn hoq-hoq-profile" type="button" hidden>Profile</button>
            <button class="hoq-pair-btn hoq-hoq-btn" type="button">Sign in</button>
          </div>
          <div class="hoq-hoq-pubs"><span>On my profile</span><label class="hoq-hoq-pub" hidden title="Show my listening stats on my profile"><input type="checkbox">Listening stats</label><label class="hoq-hoq-pub hoq-hoq-nowpub" hidden title="Show what I'm playing on my profile"><input type="checkbox">Now playing</label></div>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-lf-sec">
        <div class="hoq-dc-label">Scrobbling</div>
        <div class="hoq-lf">
          <div class="hoq-lf-logo">
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="10.5" width="3.4" height="8.5" rx="1.7" fill="#fff"/>
              <rect x="10.3" y="5" width="3.4" height="14" rx="1.7" fill="#fff"/>
              <rect x="17.6" y="13" width="3.4" height="6" rx="1.7" fill="#fff"/>
            </svg>
          </div>
          <div class="hoq-lf-text">
            <div class="hoq-lf-state">Last.fm</div>
            <div class="hoq-lf-sub">Scrobble everything you play to Last.fm.</div>
          </div>
          <button class="hoq-lf-btn">Connect</button>
        </div>
        <div class="hoq-lf hoq-lb">
          <div class="hoq-lf-logo hoq-lb-logo" aria-hidden="true">LB</div>
          <div class="hoq-lf-text">
            <div class="hoq-lf-state hoq-lb-state">ListenBrainz</div>
            <div class="hoq-lf-sub hoq-lb-sub">Send everything you play to ListenBrainz too.</div>
            <div class="hoq-lb-form">
              <input type="password" class="hoq-lb-token" placeholder="Paste your user token" autocomplete="off" spellcheck="false" aria-label="ListenBrainz user token">
              <a href="#" class="hoq-lb-link">Where's my token?</a>
            </div>
            <div class="hoq-lb-fix" hidden>
              <button type="button" class="hoq-lb-again">Check again</button>
              <a href="#" class="hoq-lb-prof">Open my MetaBrainz profile</a>
            </div>
          </div>
          <button class="hoq-lf-btn hoq-lb-btn">Connect</button>
        </div>
        <div class="hoq-rp hoq-love-box">
          <label class="hoq-rp-row">
            <span><b>Love what you like</b><em>A song you like on SoundCloud is loved on Last.fm and ListenBrainz too, and unloved if you take the like back.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-opt-sw" data-k="hoqLove" data-def="1">
          </label>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-rp-sec">
        <div class="hoq-dc-label">Discord Rich Presence</div>
        <div class="hoq-rp">
          <label class="hoq-rp-row">
            <span><b>Show on Discord</b><em>Your profile shows what you're playing.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqRpOn">
          </label>
          <div class="hoq-rp-row hoq-rp-static">
            <span><b>Status line</b><em class="hoq-rp-preview">Listening to …</em></span>
            <div class="hoq-rp-seg">
              <button type="button" data-v="artist">Artist</button>
              <button type="button" data-v="song">Song</button>
              <button type="button" data-v="app">App</button>
            </div>
          </div>
          <label class="hoq-rp-row">
            <span><b>Buttons</b><em>Listen on SoundCloud · Get holdonquietly</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqRpButtons">
          </label>
          <label class="hoq-rp-row">
            <span><b>Hide when paused</b><em>Steps off Discord after 5 minutes paused.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqRpPauseHide">
          </label>
          <label class="hoq-rp-row hoq-rp-jam">
            <span><b>Join my jam button</b><em>While you host a jam, your status gets a button that opens its invite link, so anyone who sees it can join in one click.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqRpJamBtn">
          </label>
          <label class="hoq-rp-row hoq-rp-jam">
            <span><b>Discord's own Join</b><em>With the Join my jam button on, friends who have holdonquietly get Discord's Join instead and land in your jam in one click. Discord shows no other buttons with it, so the invite link and Listen on SoundCloud step aside while you host.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqRpJoinNative">
          </label>
        </div>
        <div class="hoq-dc-hint">Discord never shows you your own buttons — friends see them. Private (secret-link) tracks never get a link.</div>
      </div>
      <div class="hoq-dc-sec hoq-desk-sec">
        <div class="hoq-dc-label">Desktop</div>
        <div class="hoq-rp">
          <label class="hoq-rp-row">
            <span><b>Song pop-up <button type="button" class="hoq-toast-test">Preview</button></b><em>A small card with the cover and title in the corner of your screen when the song changes, while you're in another app or game.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqToast">
          </label>
          <label class="hoq-rp-row">
            <span><b>Full Go+ songs</b><em>When a song would only play SoundCloud's 30-second Go+ preview, the full song plays in a small player instead.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqGoYT" data-def="1">
          </label>
          <label class="hoq-rp-row">
            <span><b>Timed comments</b><em>Comments left at a moment of the song pop up over the page as it plays there.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqComments">
          </label>
          <label class="hoq-rp-row">
            <span><b>Mix tracklists</b><em>A long mix that lists its songs with times in its description shows the one that's on above the player (with previous and next), and on Discord.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqMixList">
          </label>
          <label class="hoq-rp-row">
            <span><b>Scrobble the songs in mixes</b><em>With Mix tracklists on, Last.fm and ListenBrainz get each song of a mix instead of the mix.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqMixScrobble">
          </label>
          <label class="hoq-rp-row">
            <span><b>Lyrics</b><em>A button by the player shows the song's lyrics, timed when they can be, from LRCLIB (lrclib.net, an open lyrics site). Only the song's name, artist and length go there.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqLyrics">
          </label>
          <label class="hoq-rp-row">
            <span><b>New uploads</b><em>When someone you follow posts a song, it pops up in the corner of your screen. Click it to play it here.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-desk-sw" data-k="hoqUploads">
          </label>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-win-sec">
        <div class="hoq-dc-label">Windows</div>
        <div class="hoq-rp">
          <label class="hoq-rp-row">
            <span><b>Start with Windows</b><em>Opens quietly in the tray when you sign in to your PC.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-sys="startup">
          </label>
          <label class="hoq-rp-row">
            <span><b>Song progress on the taskbar</b><em>The app's taskbar icon fills up as the song plays.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqTaskProg">
          </label>
          <label class="hoq-rp-row">
            <span><b>Pause when I lock my PC</b><em>It stays paused until you press play.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqLockPause">
          </label>
          <label class="hoq-rp-row">
            <span><b>Pause when headphones disconnect</b><em>The song pauses instead of carrying on out of your speakers.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-k="hoqUnplug">
          </label>
          <label class="hoq-rp-row">
            <span><b>My own shortcuts</b><em>Keys that work anywhere, in games too.</em></span>
            <input type="checkbox" class="hoq-rp-sw" data-sys="keys">
          </label>
          <div class="hoq-keys" hidden></div>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-hook-sec">
        <div class="hoq-dc-label">Discord webhook</div>
        <div class="hoq-rp">
          <div class="hoq-rp-row hoq-rp-static">
            <span><b class="hoq-hook-state">Checking…</b><em>Where Share and Play in Discord post to.</em></span>
            <button class="hoq-hook-remove" type="button" hidden>Remove</button>
          </div>
          <div class="hoq-hook-edit">
            <input class="hoq-hook-input" type="password" autocomplete="off" spellcheck="false" placeholder="Paste a Discord webhook URL">
            <button class="hoq-hook-save" type="button">Save</button>
          </div>
        </div>
        <div class="hoq-dc-hint">Saved on this PC by the app, never in the page. In Discord: Server Settings → Integrations → Webhooks → Copy Webhook URL.</div>
      </div>
      <div class="hoq-dc-sec hoq-pair-sec">
        <div class="hoq-dc-label">Phone</div>
        <div class="hoq-rp">
          <div class="hoq-rp-row hoq-rp-static">
            <span><b>Log in on your phone</b><em>Scan a code and holdonquietly opens on your phone, already signed in.</em></span>
            <button class="hoq-pair-btn" type="button">Show code</button>
          </div>
          <div class="hoq-rp-row hoq-rp-static">
            <span><b>Phone not nearby?</b><em class="hoq-pair-linkstate">Copy a link to send yourself. It works once, within 10 minutes.</em></span>
            <button class="hoq-pair-linkbtn" type="button">Copy link</button>
          </div>
          <label class="hoq-rp-row">
            <span><b>Phone remote</b><em>Play, pause, skip and change the volume here from holdonquietly on your phone (Social → Your PC), signed in to the same SoundCloud account. What's playing here goes through holdonquietly's server to get there.</em></span>
            <input type="checkbox" class="hoq-rp-sw hoq-remote-sw" data-k="hoqRemote">
          </label>
        </div>
      </div>
      <div class="hoq-dc-sec hoq-acct-sec">
        <div class="hoq-dc-label">Accounts</div>
        <div class="hoq-acct">
          <div class="hoq-acct-list"></div>
          <button type="button" class="hoq-btn is-ghost hoq-acct-new">${hoqIc('plus')}<span>Add another SoundCloud account</span></button>
        </div>
        <div class="hoq-dc-hint">Switch SoundCloud accounts without signing in again. Each sign-in stays on this PC, locked to your Windows account. Listening stats and settings are the same whichever account is on.</div>
      </div>
      <div class="hoq-dc-sec">
        <div class="hoq-dc-label">Your info</div>
        <input class="hoq-dc-sc" placeholder="SoundCloud profile link  (e.g. soundcloud.com/you)">
        <input class="hoq-dc-name" placeholder="Discord name" style="margin-top:8px">
      </div>
      <div class="hoq-dc-sec hoq-wide">
        <div class="hoq-dc-label">Settings</div>
        <div class="hoq-settings-host"></div>
      </div>
      <div class="hoq-dc-sec hoq-wide hoq-stat-sec">
        <div class="hoq-dc-label hoq-stat-head">Listening stats<span class="hoq-stat-tools"><button type="button" class="hoq-recap-btn">Recap</button><span class="hoq-stat-range"><button type="button" data-r="all">All time</button><button type="button" data-r="30">30 days</button></span></span></div>
        <div class="hoq-stat-row">
          <div class="hoq-stat"><b class="hoq-stat-plays">0</b><span>Tracks played</span></div>
          <div class="hoq-stat"><b class="hoq-stat-time">0m</b><span>Time listened</span></div>
          <div class="hoq-stat"><b class="hoq-stat-uniq">0</b><span>Different tracks</span></div>
          <div class="hoq-stat"><b class="hoq-stat-since">&mdash;</b><span class="hoq-stat-since-l">Counting since</span></div>
        </div>
        <div class="hoq-stat-cols">
          <div><div class="hoq-dc-label">Top artists</div><ol class="hoq-top hoq-top-artists"></ol></div>
          <div><div class="hoq-dc-label">Top tracks</div><ol class="hoq-top hoq-top-tracks"></ol></div>
        </div>
        <div class="hoq-dc-hint">Counted by the app &mdash; SoundCloud has no history to read. An account is optional, not needed. If you log in to holdonquietly.com, your stats stay linked to it, so they come back even if they're ever lost here. <button class="hoq-stat-reset">Reset</button></div>
      </div>
      <div class="hoq-dc-sec hoq-srv-sec">
        <div class="hoq-dc-label">Server</div>
        <div class="hoq-dc-embed" style="display:none">
          <img class="hoq-dc-eicon" src="${HOQ_LOGO}">
          <div class="hoq-dc-etext">
            <div class="hoq-dc-ename">holdonquietly</div>
            <div class="hoq-dc-eonline"><span class="hoq-dc-dot"></span><span class="hoq-dc-count">—</span></div>
          </div>
        </div>
        <button class="hoq-dc-open">Open Discord server</button>
      </div>
      <div class="hoq-dc-sec hoq-wide hoq-pane-changes"><div class="hoq-chg-list"></div></div>
      </div>
    </div>`;
  // Configuration lives behind the Settings sub-tab; everything else is Social.
  // ('desktop' was missing: its switches sat under Social)
  const SET_SECS = ['settings', 'holdonquietly account', 'accounts', 'scrobbling', 'last.fm scrobbling', 'discord rich presence', 'desktop', 'windows', 'discord webhook', 'phone', 'your info'];
  p.querySelectorAll('.hoq-dc-sec').forEach((sec) => {
    const lab = sec.querySelector('.hoq-dc-label');
    const t = lab ? lab.textContent.trim().toLowerCase() : '';
    if (SET_SECS.indexOf(t) !== -1) sec.classList.add('hoq-pane-set');

  });
  // The palette is the point of the Settings pane, so lead with it.
  const setSecs = [...p.querySelectorAll('.hoq-dc-sec.hoq-pane-set')];
  const palSec = setSecs.find((sec) => sec.querySelector('.hoq-settings-host'));
  if (palSec && setSecs[0] && palSec !== setSecs[0]) {
    setSecs[0].parentNode.insertBefore(palSec, setSecs[0]);
  }
  // The sub-tab already reads "Settings"; the card's own label just repeats it.
  if (palSec) {
    const dup = palSec.querySelector('.hoq-dc-label');
    if (dup) dup.remove();
  }
  // Rich Presence needs the desktop host, directly or (phone) through the server;
  // in the plain userscript the section would be dead controls.
  const rpSec = p.querySelector('.hoq-rp-sec');
  if (rpSec) {
    if (!hoqRelaysPresence()) rpSec.remove();
    else {
      if (!hoqHasHost()) {
        const hint = rpSec.querySelector('.hoq-dc-hint');
        if (hint) hint.textContent = 'Shows through the holdonquietly app on your PC — it needs to be open with Discord running. When both play, the PC wins.';
      }
      setupRpSettings(rpSec);
    }
  }
  // Jam goes through the desktop host; the phone builds have none.
  const jamSec = p.querySelector('.hoq-jam-sec');
  if (jamSec) { if (!hoqHasHost()) jamSec.remove(); else hoqJamRender(p); }
  if (!hoqHasHost()) p.querySelectorAll('.hoq-rp-jam').forEach((e) => e.remove());   // a phone hosts no jams
  // Scrobbling runs in the desktop host (it signs Last.fm calls, keeps the queue).
  if (!hoqHasHost()) p.querySelectorAll('.hoq-lf-sec').forEach((e) => e.remove());
  // switches that are only a saved setting (data-def="1": on until switched off)
  p.querySelectorAll('.hoq-opt-sw').forEach((sw) => {
    try { const v = localStorage.getItem(sw.dataset.k); sw.checked = v === null ? sw.dataset.def === '1' : v === '1'; } catch (e) {}
    sw.addEventListener('change', () => { try { localStorage.setItem(sw.dataset.k, sw.checked ? '1' : '0'); } catch (e) {} });
  });
  // Desktop-only switches (the host draws the pop-up), sent along with presence.
  const deskSec = p.querySelector('.hoq-desk-sec');
  if (deskSec) {
    if (!hoqHasHost()) deskSec.remove();
    else deskSec.querySelectorAll('.hoq-desk-sw').forEach((sw) => {
      // data-def="1": on until switched off
      try { const v = localStorage.getItem(sw.dataset.k); sw.checked = v === null ? sw.dataset.def === '1' : v === '1'; } catch (e) {}
      sw.addEventListener('change', () => {
        try { localStorage.setItem(sw.dataset.k, sw.checked ? '1' : '0'); } catch (e) {}
        if (sw.dataset.k === 'hoqGoYT' && !sw.checked && _yt) { _goSkip = _yt.path; hoqYtStop(); }
        _lastRpc = ''; try { rpcTick(); } catch (e) {}
      });
    });
    const tt = deskSec.querySelector('.hoq-toast-test');
    if (tt) tt.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const np = currentNowPlaying();
      scPost('toast:test:' + JSON.stringify({ title: np.title || 'Nothing playing yet', artist: np.artist || 'holdonquietly', cover: np.cover || '' }));
    });
  }
  const winSec = p.querySelector('.hoq-win-sec');
  if (winSec) { if (hoqHasHost()) setupWinSettings(winSec); else winSec.remove(); }
  // Phone remote (off): the host starts or stops it with the next media message, sent now
  const remSw = p.querySelector('.hoq-remote-sw');
  if (remSw) {
    remSw.checked = hoqOn('hoqRemote');
    remSw.addEventListener('change', () => { try { localStorage.setItem('hoqRemote', remSw.checked ? '1' : '0'); } catch (e) {} try { hoqWinTick(); } catch (e) {} });
  }
  const hookSec = p.querySelector('.hoq-hook-sec');
  if (hookSec) { if (hoqHasHost()) setupHookSettings(hookSec); else hookSec.remove(); }
  const hoqSec = p.querySelector('.hoq-hoq-sec');
  if (hoqSec) {
    if (hoqHasHost()) {
      setupHoqAccount(hoqSec);
      // Lead the Settings pane with it — under the (long) palette nobody found it.
      const firstSet = p.querySelector('.hoq-dc-sec.hoq-pane-set');
      if (firstSet && firstSet !== hoqSec) firstSet.parentNode.insertBefore(hoqSec, firstSet);
    } else hoqSec.remove();
  }
  const pairSec = p.querySelector('.hoq-pair-sec');
  if (pairSec) {
    if (hoqHasHost()) setupPairSettings(pairSec);
    else if (window.__hoqProxyBuild) setupAppLinkSettings(pairSec);
    else pairSec.remove();
  }
  p.dataset.pane = 'social';
  // Changes: the list, and a dot on its tab until you've opened it since the
  // newest entry went in (hoqChangesSeen; html.hoq-chg-new also dots the way in).
  const chgList = p.querySelector('.hoq-chg-list');
  if (chgList) chgList.innerHTML = hoqChangesHtml();
  const chgDot = p.querySelector('.hoq-chg-dot');
  if (chgDot) chgDot.hidden = !document.documentElement.classList.contains('hoq-chg-new');
  p.querySelectorAll('.hoq-subtab').forEach((b) => {
    b.addEventListener('click', () => {
      p.dataset.pane = b.dataset.pane;
      p.querySelectorAll('.hoq-subtab').forEach((o) => o.classList.toggle('hoq-on', o === b));
      p.scrollTop = 0;
      if (b.dataset.pane === 'changes') hoqChangesSeen();
    });
  });
  document.body.appendChild(p);

  // Quick actions just drive the controls that already exist, so there's one
  // implementation of each behaviour rather than two.
  p.querySelectorAll('.hoq-dc-quick button').forEach((b) => {
    b.addEventListener('click', () => {
      const act = b.dataset.act;
      const label = b.querySelector('.hoq-btn-l') || b;
      const flash = (txt) => {
        if (b.classList.contains('is-done')) return;
        const was = label.textContent;
        label.textContent = txt; b.classList.add('is-done');
        setTimeout(() => { label.textContent = was; b.classList.remove('is-done'); }, 1400);
      };
      if (act === 'share') { const el = document.getElementById('hoq-share'); if (el) el.click(); flash('Shared'); }
      else if (act === 'play') { const el = document.getElementById('hoq-playbtn'); if (el) el.click(); flash('Sent to the bot'); }
      else if (act === 'copy') {
        const href = hoqNowHref();
        if (href) { hoqCopy(href.startsWith('http') ? href : location.origin + href); flash('Copied'); }
        else flash('Nothing playing');
      }
    });
  });
  const recapBtn = p.querySelector('.hoq-recap-btn');
  if (recapBtn) { if (hoqHasHost()) recapBtn.addEventListener('click', () => hoqRecapOpen()); else recapBtn.remove(); }
  p.querySelectorAll('.hoq-stat-range button').forEach((b) => b.addEventListener('click', () => {
    try { localStorage.setItem('hoqStatsRange', b.dataset.r); } catch (e) {}
    renderHoqStats();
  }));
  const reset = p.querySelector('.hoq-stat-reset');
  if (reset) reset.addEventListener('click', () => {
    // Two clicks, never one: without a holdonquietly account these stats exist only
    // here, and a stray click on a one-word link used to wipe them for good.
    if (!reset.classList.contains('is-armed')) {
      const acct = !!(window.__hoqAccountUser && window.__hoqAccountUser.id);
      reset.classList.add('is-armed');
      reset.textContent = acct ? 'Click again to erase this PC’s stats' : 'Click again to erase them for good (no account to bring them back)';
      clearTimeout(reset._t);
      reset._t = setTimeout(() => { reset.classList.remove('is-armed'); reset.textContent = 'Reset'; }, 6000);
      return;
    }
    clearTimeout(reset._t);
    reset.classList.remove('is-armed'); reset.textContent = 'Reset';
    // Resets THIS PC's count (same device id, so the account copy is zeroed too
    // on the next sync); other PCs and restored stats on the account stay.
    try { localStorage.setItem('hoqStats', JSON.stringify({ device: hoqStatsRead().device })); } catch (e) {}
    _statsTitle = ''; _statsLastTick = 0;
    renderHoqStats();
    hoqCloudPush(true);
  });
  const name = p.querySelector('.hoq-dc-name');
  const sc = p.querySelector('.hoq-dc-sc');
  name.value = localStorage.getItem('hoqDiscord') || '';
  sc.value = localStorage.getItem('hoqSC') || '';
  name.addEventListener('change', () => localStorage.setItem('hoqDiscord', name.value.trim()));
  sc.addEventListener('change', () => localStorage.setItem('hoqSC', sc.value.trim()));
  p.querySelector('.hoq-dc-friends').innerHTML =
    '<div class="hoq-fr-empty">Checking who’s listening…</div>';
  // a list that arrived before the tab existed shows straight away
  if (window.__hoqFriendsLast) setTimeout(() => { try { window.__hoqFriends(window.__hoqFriendsLast, true); } catch (e) {} }, 0);
  p.querySelector('.hoq-dc-open').addEventListener('click', () => scPost('open:https://discord.com/channels/' + HOQ_SERVER));

  // Last.fm connect/disconnect (auth + scrobbling handled in the C# host).
  const lfBtn = p.querySelector('.hoq-lf:not(.hoq-lb) .hoq-lf-btn');   // none on the phone
  if (lfBtn) lfBtn.addEventListener('click', () => {
    if (lfBtn.dataset.connected === '1') { scPost('lastfm:disconnect'); }
    else {
      lfBtn.textContent = 'Waiting…'; lfBtn.disabled = true;
      p.querySelector('.hoq-lf:not(.hoq-lb) .hoq-lf-sub').textContent = 'Approve holdonquietly in the Last.fm tab that just opened…';
      scPost('lastfm:connect');
    }
  });
  scPost('lastfm:status'); // ask the host for the current connection state

  // ListenBrainz: the pasted token goes to the host once (it checks and keeps it,
  // sealed) and never comes back to this page; the field is emptied straight away.
  const lbBtn = p.querySelector('.hoq-lb-btn'), lbTok = p.querySelector('.hoq-lb-token');
  if (lbBtn && lbTok) {
    const lbGo = () => {
      if (lbBtn.dataset.connected === '1') { scPost('lb:disconnect'); return; }
      const t = (lbTok.value || '').trim();
      if (!t) { lbTok.focus(); return; }
      lbTok.value = '';
      lbBtn.disabled = true; lbBtn.textContent = 'Checking…';
      scPost('lb:connect:' + t);
    };
    lbBtn.addEventListener('click', lbGo);
    lbTok.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); lbGo(); } });
    p.querySelector('.hoq-lb-link').addEventListener('click', (e) => { e.preventDefault(); scPost('open:https://listenbrainz.org/settings/'); });
    p.querySelector('.hoq-lb-again').addEventListener('click', (e) => { e.currentTarget.disabled = true; e.currentTarget.textContent = 'Checking…'; scPost('lb:retry'); });
    p.querySelector('.hoq-lb-prof').addEventListener('click', (e) => { e.preventDefault(); scPost('open:https://metabrainz.org/profile'); });
    scPost('lb:status');
  }

  // Accounts: add another (the one you're on is kept first) / switch / remove.
  p.querySelector('.hoq-acct-new').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    const cur = await hoqScAccountSure();
    // signed in, but who as couldn't be found out: don't sign out of a login that
    // can't be kept (it would be gone)
    if (!cur && hoqScSignedIn()) {
      b.disabled = false;
      const hint = b.closest('.hoq-dc-sec') && b.closest('.hoq-dc-sec').querySelector('.hoq-dc-hint');
      if (hint) hint.textContent = 'Couldn’t tell which account you’re signed in to, so nothing was changed. Reload the page (F5) and try again.';
      return;
    }
    scPost('acct:add:' + JSON.stringify(cur || {}));
  });
  scPost('acct:list');

  return p;
}

// The SoundCloud account signed in right now: its profile name (the saved login's
// name), display name, picture and link. null when signed out or not known yet.
// Only from SoundCloud itself (its page data, else its header): never "Your info",
// which is what friends are shown and can name another profile. A login saved
// under the wrong name would overwrite that account's saved sign-in.
let _scMe = null;   // { at, me } from /me, when the page data didn't say
function hoqScSignedIn() { return /(?:^|;\s*)oauth_token=/.test(document.cookie) || !!document.querySelector('.header__userNavAvatar, a.header__userNavUsernameButton'); }
function hoqScAccountNow() {
  if (!hoqScSignedIn()) return null;
  const from = (u) => (u && u.permalink ? { name: String(u.permalink), user: String(u.username || u.permalink), avatar: hoqSafeUrl(u.avatar_url || ''), url: 'https://soundcloud.com/' + u.permalink } : null);
  try {
    const h = (window.__sc_hydration || []).find((x) => x && x.hydratable === 'meUser' && x.data && x.data.permalink);
    if (h) return from(h.data);
  } catch (e) {}
  const a = document.querySelector('a.header__userNavUsernameButton[href^="/"]');
  const slug = a ? decodeURIComponent((a.getAttribute('href') || '').slice(1).split(/[/?#]/)[0]) : '';
  if (slug && slug !== 'you') return { name: slug, user: (a.getAttribute('title') || a.textContent || '').trim() || slug, avatar: hoqSafeUrl(hoqMe().avatar), url: 'https://soundcloud.com/' + slug };
  return _scMe && Date.now() - _scMe.at < 10 * 60 * 1000 ? from(_scMe.me) : null;
}
// The same, asking SoundCloud (/me with the page's sign-in) when nothing on the page says.
async function hoqScAccountSure() {
  const now = hoqScAccountNow();
  if (now || !hoqScSignedIn()) return now;
  try {
    const tok = hoqScAuth(), cid = hoqPfClientId();
    if (!tok || !cid) return null;
    const opts = { headers: { Authorization: 'OAuth ' + tok } };
    try { opts.signal = AbortSignal.timeout(8000); } catch (e) {}
    const r = await fetch('https://api-v2.soundcloud.com/me?client_id=' + cid, opts);
    const me = r.ok ? await r.json() : null;
    if (me && me.permalink) _scMe = { at: Date.now(), me };
  } catch (e) {}
  return hoqScAccountNow();
}

// The host reports the saved logins here: [{ name, user, avatar, url }] (an older
// host sent bare names). The account you're on is first, marked; the rest switch.
window.__hoqAccounts = function (list) {
  const el = document.querySelector('.hoq-acct-list');
  if (!el) return;
  const esc = hoqEsc;
  const saved = (Array.isArray(list) ? list : []).map((a) => (typeof a === 'string' ? { name: a } : a)).filter((a) => a && a.name);
  const cur = hoqScAccountNow();
  const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
  const pic = (a) => (hoqSafeUrl(a.avatar) ? '<img class="hoq-acct-av" src="' + esc(hoqSafeUrl(a.avatar)) + '" alt="">' : '<span class="hoq-acct-av">' + hoqIc('user') + '</span>');
  let html = '';
  if (cur) {
    const kept = saved.some((a) => same(a.name, cur.name));
    html += '<div class="hoq-acct-row is-cur">' + pic(cur) + '<span><b>' + esc(cur.user) + '</b><em>Signed in now' + (kept ? '' : ' · not saved yet') + '</em></span>' +
      (kept ? '<span class="hoq-acct-tag">' + hoqIc('check') + 'Current</span>' : '<button type="button" class="hoq-btn is-small hoq-acct-keep">Save</button>') + '</div>';
  }
  for (const a of saved) {
    if (cur && same(a.name, cur.name)) continue;
    html += '<div class="hoq-acct-row">' + pic(a) + '<span><b>' + esc(a.user || a.name) + '</b><em>' + esc(a.url ? a.url.replace(/^https:\/\//, '') : 'Saved sign-in') + '</em></span>' +
      '<button type="button" class="hoq-btn is-small hoq-acct-sw" data-n="' + esc(a.name) + '">' + hoqIc('swap') + '<span>Switch</span></button>' +
      '<button type="button" class="hoq-btn is-small is-ghost is-icon hoq-acct-rm" data-n="' + esc(a.name) + '" title="Forget this sign-in">' + hoqIc('trash') + '</button></div>';
  }
  if (!html) html = '<div class="hoq-acct-empty">Sign in to SoundCloud and it shows up here; add more accounts to switch between them.</div>';
  el.innerHTML = html;
  const keep = el.querySelector('.hoq-acct-keep');
  if (keep) keep.addEventListener('click', async () => { keep.disabled = true; const c = await hoqScAccountSure(); if (c) scPost('acct:save:' + JSON.stringify(c)); });
  el.querySelectorAll('.hoq-acct-sw').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    scPost('acct:go:' + JSON.stringify({ to: b.dataset.n, cur: (await hoqScAccountSure()) || {} }));
  }));
  // signed in, but the page didn't say as whom: ask, then draw the list again
  if (!cur && hoqScSignedIn() && !_scMe) hoqScAccountSure().then((c) => { if (c) window.__hoqAccounts(list); });
  // forgetting a sign-in asks once more
  el.querySelectorAll('.hoq-acct-rm').forEach((b) => b.addEventListener('click', () => {
    if (!b.classList.contains('is-armed')) {
      b.classList.add('is-armed', 'is-danger'); b.classList.remove('is-icon'); b.innerHTML = '<span>Forget it?</span>';
      clearTimeout(b._t);
      b._t = setTimeout(() => { b.classList.remove('is-armed', 'is-danger'); b.classList.add('is-icon'); b.innerHTML = hoqIc('trash'); }, 5000);
      return;
    }
    scPost('acct:remove:' + b.dataset.n);
  }));
};

const hoqWaiting = (n) => (n === 1 ? '1 play' : n + ' plays');

// The C# host reports Last.fm connection status here. info: { queued, dead }. dead:
// Last.fm refused the saved sign-in (access removed): the plays wait for a reconnect.
window.__hoqLastfm = function (connected, user, info) {
  _love.lf = !!connected && !(info && info.dead);   // for Love what you like (Settings may never open)
  if (connected) hoqScrobTell('lf', info && info.dead ? 'dead' : '', 'Last.fm needs you to reconnect', 'It stopped taking your plays. Reconnect in Social → Settings → Scrobbling.');
  const card = document.querySelector('#hoq-discord .hoq-lf:not(.hoq-lb)');
  if (!card) return;
  const btn = card.querySelector('.hoq-lf-btn');
  const state = card.querySelector('.hoq-lf-state');
  const sub = card.querySelector('.hoq-lf-sub');
  const q = info && +info.queued > 0 ? +info.queued : 0;
  btn.disabled = false;
  state.classList.toggle('is-warn', !!(connected && info && info.dead));
  if (connected && info && info.dead) {
    btn.dataset.connected = '0';   // pressing it signs in again
    btn.textContent = 'Reconnect';
    btn.classList.remove('is-off');
    state.textContent = 'Last.fm needs you to reconnect';
    sub.textContent = 'It stopped taking plays' + (user ? ' for ' + user : '') + ' (access was removed or ran out). ' +
      (q ? hoqWaiting(q) + ' will go once you reconnect.' : 'Reconnect to keep scrobbling.');
  } else if (connected) {
    btn.dataset.connected = '1';
    btn.textContent = 'Disconnect';
    btn.classList.add('is-off');
    state.textContent = 'Last.fm: connected' + (user ? ' as ' + user : '');
    sub.textContent = q ? hoqWaiting(q) + ' waiting to send. They go as soon as Last.fm answers.' : 'Everything you play is scrobbled to your Last.fm.';
  } else {
    btn.dataset.connected = '0';
    btn.textContent = 'Connect';
    btn.classList.remove('is-off');
    state.textContent = 'Last.fm';
    sub.textContent = 'Scrobble everything you play to your Last.fm.';
  }
};

// A scrobbling account that stopped taking plays says so once (and again after 3 days),
// not only in Settings: one sat refused for 10 days with 859 plays waiting, unseen.
// Forgotten as soon as it works again.
function hoqScrobTell(who, why, title, text) {
  try {
    const all = hoqJsonLs('hoqScrobTold', {}), t = all[who];
    if (!why) { if (t) { delete all[who]; localStorage.setItem('hoqScrobTold', JSON.stringify(all)); } return; }
    if (t && t.why === why && Date.now() - t.at < 3 * 86400000) return;
    all[who] = { why, at: Date.now() };
    localStorage.setItem('hoqScrobTold', JSON.stringify(all));
    hoqSay(title, text);
  } catch (e) {}
}

// ListenBrainz state from the host: { connected, user, queued, dead, held, busy, note }.
// held: the token is fine, but the account can't take plays ('email': no verified
// email, 'paused'). The host keeps looking, and sends everything once it can.
window.__hoqLb = function (s) {
  _love.lb = !!(s && s.connected && !s.dead && !s.held);
  if (s && s.connected && !s.busy) {
    const n = +s.queued > 0 ? hoqWaiting(+s.queued) + (+s.queued === 1 ? ' is' : ' are') + ' kept here. ' : '';
    hoqScrobTell('lb', s.held || (s.dead ? 'token' : ''), 'ListenBrainz isn’t taking your plays',
      n + (s.held === 'email' ? 'Verify your email at metabrainz.org/profile and they’ll be sent.' : s.held === 'paused' ? 'It says your account is paused.' : 'It needs a new token: Social → Settings → Scrobbling.'));
  }
  const card = document.querySelector('#hoq-discord .hoq-lb');
  if (!card || !s || typeof s !== 'object') return;
  const btn = card.querySelector('.hoq-lb-btn'), state = card.querySelector('.hoq-lb-state');
  const sub = card.querySelector('.hoq-lb-sub'), form = card.querySelector('.hoq-lb-form');
  const q = +s.queued > 0 ? +s.queued : 0, user = String(s.user || '');
  const on = !!s.connected && !s.dead, held = on ? String(s.held || '') : '';
  const fix = card.querySelector('.hoq-lb-fix'), again = card.querySelector('.hoq-lb-again');
  if (fix) { fix.hidden = !held; again.disabled = !!s.busy; again.textContent = s.busy ? 'Checking…' : 'Check again'; card.querySelector('.hoq-lb-prof').hidden = held !== 'email'; }
  btn.disabled = !!s.busy;
  btn.dataset.connected = on ? '1' : '0';
  btn.textContent = on ? 'Disconnect' : s.busy ? 'Checking…' : 'Connect';
  btn.classList.toggle('is-off', on);
  form.hidden = on;
  state.classList.toggle('is-warn', !!(s.connected && s.dead) || !!held);
  if (s.connected && s.dead) {
    state.textContent = 'ListenBrainz needs a new token';
    sub.textContent = 'It stopped taking your token' + (user ? ' for ' + user : '') + '. Paste a fresh one. ' + (q ? hoqWaiting(q) + ' will go once it works.' : '');
  } else if (held) {
    state.textContent = held === 'email' ? 'ListenBrainz: verify your email' : 'ListenBrainz: your account is paused';
    sub.textContent = (held === 'email' ? 'You’re connected' + (user ? ' as ' + user : '') + ', but ListenBrainz won’t take plays until the account has a verified email. ' : 'ListenBrainz says the account' + (user ? ' ' + user : '') + ' is paused and isn’t taking plays. ') +
      (q ? hoqWaiting(q) + (q === 1 ? ' is' : ' are') + ' kept here and will be sent once it does.' : 'New plays are kept here until it does.');
  } else if (on) {
    state.textContent = 'ListenBrainz: connected' + (user ? ' as ' + user : '');
    sub.textContent = q ? hoqWaiting(q) + ' waiting to send. They go as soon as ListenBrainz answers.' : 'Everything you play is sent to ListenBrainz.';
  } else {
    state.textContent = 'ListenBrainz';
    sub.textContent = s.note ? String(s.note) : 'Send everything you play to ListenBrainz too.';
  }
};

// Auto-updater toasts. The C# host calls this with 'ready' (a new version has been
// downloaded in the background — offer to restart & finish) or 'done' (this launch
// is already running a freshly-applied update). Self-contained: builds its own
// styled toast, our own element so it's safe to mutate.
window.__hoqUpdate = function (state, ver) {
  try {
    if (!document.getElementById('hoq-upd-style')) {
      const st = document.createElement('style');
      st.id = 'hoq-upd-style';
      st.textContent =
        '#hoq-upd{position:fixed;right:18px;bottom:96px;z-index:2147483600;max-width:320px;' +
        'display:flex;gap:12px;align-items:center;padding:13px 15px;border-radius:14px;' +
        'background:rgba(20,20,24,0.72);backdrop-filter:blur(22px) saturate(160%);' +
        '-webkit-backdrop-filter:blur(22px) saturate(160%);border:1px solid rgba(255,255,255,0.12);' +
        'box-shadow:0 12px 40px rgba(0,0,0,0.5);color:#fff;font:500 13px/1.35 system-ui,sans-serif;' +
        'transform:translateY(14px);opacity:0;transition:transform .35s cubic-bezier(.2,.9,.3,1),opacity .35s}' +
        '#hoq-upd.show{transform:translateY(0);opacity:1}' +
        '#hoq-upd .ic{width:30px;height:30px;flex:0 0 auto;border-radius:9px;display:grid;place-items:center;' +
        'background:var(--sc-accent,#ff5500);color:#fff;font-size:16px}' +
        '#hoq-upd .tx{flex:1 1 auto;min-width:0}' +
        '#hoq-upd .tx b{display:block;font-weight:700;font-size:13px;overflow-wrap:anywhere}' +
        '#hoq-upd .tx span{display:block;opacity:.7;font-size:11.5px;margin-top:1px}' +
        '#hoq-upd button{flex:0 0 auto;border:0;cursor:pointer;padding:7px 12px;border-radius:9px;' +
        'background:var(--sc-accent,#ff5500);color:#fff;font:700 12px system-ui;white-space:nowrap}' +
        '#hoq-upd .x{background:transparent;color:rgba(255,255,255,.5);padding:4px 6px;font-size:16px}' +
        '#hoq-upd .ic svg{width:17px;height:17px}';
      document.head.appendChild(st);
    }
    let el = document.getElementById('hoq-upd');
    if (el) el.remove();
    el = document.createElement('div');
    el.id = 'hoq-upd';
    const v = ver ? ('v' + String(ver).replace(/^v/i, '')) : '';
    if (state === 'ready') {
      el.innerHTML = '<div class="ic">↓</div><div class="tx"><b>Update ' + v + ' ready</b>' +
        '<span>Restart to finish installing.</span></div>' +
        '<button class="go">Restart</button><button class="x">×</button>';
      el.querySelector('.go').onclick = () => scPost('update:apply');
      const ub = document.getElementById('hoq-upd-btn');
      if (ub) { ub.classList.remove('is-busy'); ub.classList.add('has-upd'); ub.title = 'Update ' + v + ' ready: restart to install'; }
    } else if (state === 'downloading') {   // the header button found one
      el.innerHTML = '<div class="ic">↓</div><div class="tx"><b>Downloading ' + v + '…</b>' +
        '<span>It’ll ask to restart when it’s ready.</span></div><button class="x">×</button>';
    } else if (state === 'latest') {
      el.innerHTML = '<div class="ic">✓</div><div class="tx"><b>You’re up to date</b>' +
        '<span>' + v + ' is the latest version.</span></div><button class="x">×</button>';
      setTimeout(() => { try { el.classList.remove('show'); setTimeout(() => el.remove(), 400); } catch (e) {} }, 5000);
    } else if (state === 'invite') {   // (state, from, code): a friend asked you into their jam
      const code = arguments[2];
      el.innerHTML = '<div class="ic">' + hoqIc('users') + '</div><div class="tx"><b>' + hoqEsc(ver) + ' invited you to their jam</b>' +
        '<span>Everyone in it hears the same song.</span></div><button class="go">Join</button><button class="x">×</button>';
      el.querySelector('.go').onclick = () => { el.classList.remove('show'); setTimeout(() => el.remove(), 400); hoqJamJoin(code); };
      setTimeout(() => { try { el.classList.remove('show'); setTimeout(() => el.remove(), 400); } catch (e) {} }, 30000);
    } else if (state === 'notice') {   // (state, title, detail): a short heads-up
      el.innerHTML = '<div class="ic">!</div><div class="tx"><b>' + hoqEsc(ver) + '</b>' +
        '<span>' + hoqEsc(arguments[2] || '') + '</span></div><button class="x">×</button>';
      setTimeout(() => { try { el.classList.remove('show'); setTimeout(() => el.remove(), 400); } catch (e) {} }, 9000);
    } else { // 'done'
      el.innerHTML = '<div class="ic">✓</div><div class="tx"><b>Updated to ' + v + '</b>' +
        '<span>You’re on the latest version.</span></div><button class="x">×</button>';
      setTimeout(() => { try { el.classList.remove('show'); setTimeout(() => el.remove(), 400); } catch (e) {} }, 6000);
    }
    el.querySelector('.x').onclick = () => { el.classList.remove('show'); setTimeout(() => el.remove(), 400); };
    document.body.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
  } catch (e) {}
};

// What the header's "Check for updates" found (Updater.cs CheckAsync).
window.__hoqUpdCheck = function (state, ver) {
  try {
    const btn = document.getElementById('hoq-upd-btn');
    if (btn) btn.classList.toggle('is-busy', state === 'checking' || state === 'downloading');
    if (state === 'checking') return;
    if (state === 'downloading' || state === 'ready' || state === 'latest') window.__hoqUpdate(state, ver);
    else if (state === 'dev') window.__hoqUpdate('notice', 'This copy doesn’t update itself', 'It’s a test build. The released app gets its updates from GitHub.');
    else window.__hoqUpdate('notice', 'Couldn’t check for updates', 'Check your connection and try again.');
  } catch (e) {}
};

// Header button: check for an update now (it also checks by itself on launch).
// Desktop app only: the phone site is always the latest copy anyway.
function setupUpdateBtn() {
  if (document.documentElement.classList.contains('hoq-mobile') || !hoqHasHost()) return;
  if (document.getElementById('hoq-upd-btn')) return;
  if (!document.querySelector('.header__userNav') && !document.querySelector('.header__right')) return;
  hoqHdrIconCss();
  const btn = document.createElement('button');
  btn.id = 'hoq-upd-btn'; btn.type = 'button'; btn.className = 'hoq-hdr-icon';
  btn.title = 'Check for updates'; btn.setAttribute('aria-label', 'Check for updates');
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M20.5 3.5v5h-5"/></svg>';
  const mini = document.getElementById('hoq-mini-btn');
  if (mini && mini.parentElement) mini.insertAdjacentElement('afterend', btn);
  else if (!hoqPlaceHdrIcon(btn)) return;
  btn.addEventListener('click', () => {
    if (btn.classList.contains('is-busy')) return;
    btn.classList.add('is-busy');
    scPost('update:check');
    setTimeout(() => btn.classList.remove('is-busy'), 120000);   // a download that never reports back
  });
}

// The C# host delivers the Discord server widget (name + online count) here.
window.__hoqDcWidget = function (data) {
  const p = document.getElementById('hoq-discord');
  if (!p) return;
  const embed = p.querySelector('.hoq-dc-embed');
  if (!embed) return;
  if (!data || !data.name) { embed.style.display = 'none'; return; }
  embed.style.display = 'flex';
  p.querySelector('.hoq-dc-ename').textContent = data.name;
  const n = (data.presence_count != null) ? data.presence_count : (data.members ? data.members.length : 0);
  p.querySelector('.hoq-dc-count').textContent = n + ' online';
};

// Local listening stats. SoundCloud exposes no history API, so the tab keeps its
// own tally: the track-change detection we already run for Rich Presence doubles
// as the counter. Stored in localStorage, so it survives restarts.
function hoqStatsRead() {
  let raw = null;
  try { raw = localStorage.getItem('hoqStats'); } catch (e) {}
  try {
    const s = JSON.parse(raw) || {};
    if (typeof s !== 'object' || Array.isArray(s)) throw new Error('not a tally');
    s.plays = s.plays || 0; s.seconds = s.seconds || 0;
    s.artists = s.artists || {}; s.tracks = s.tracks || {};
    if (!s.since) s.since = Date.now();
    // Which PC this tally is. Lives INSIDE hoqStats on purpose: if the local
    // copy is ever wiped, a fresh id starts and the old tally on the account is
    // never overwritten by a smaller one.
    if (!s.device) s.device = 'd' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return s;
  } catch (e) {
    // A tally that can't be read is never quietly replaced: without a holdonquietly
    // account it's the only copy. It's put aside (the first one only, under a hoq
    // key, so "Fix blocked" keeps it too) and counting goes on from zero.
    try { if (raw && localStorage.getItem('hoqStatsUnreadable') === null) localStorage.setItem('hoqStatsUnreadable', raw); } catch (er) {}
    return { plays: 0, seconds: 0, artists: {}, tracks: {}, since: Date.now(), device: 'd' + Date.now().toString(36) };
  }
}
function hoqStatsWrite(s) {
  try { localStorage.setItem('hoqStats', JSON.stringify(s)); return; } catch (e) {}
  // Storage full (years of song names): the totals and the per-day counts stay, the
  // least-played names make room, and counting carries on instead of quietly stopping.
  const top = (o, n) => Object.fromEntries(Object.entries(o || {}).sort((x, y) => y[1] - x[1]).slice(0, n));
  for (const keep of [4000, 1500, 500]) {
    s.tracks = top(s.tracks, keep); s.artists = top(s.artists, keep);
    try { localStorage.setItem('hoqStats', JSON.stringify(s)); return; } catch (e) {}
  }
}

// ---- stats on the holdonquietly account ----
// Each PC uploads its own tally as "sc-stats:<device>". The app shows this PC's
// tally plus every other one on the account (cached, so it still shows after
// signing out). Listening while signed out is in this PC's tally, so it lands
// on the account at the next sign-in. Nothing is ever counted twice.
function hoqStatsAdd(a, b) {
  const out = { plays: (a.plays || 0) + (b.plays || 0), seconds: (a.seconds || 0) + (b.seconds || 0),
    artists: Object.assign({}, a.artists), tracks: Object.assign({}, a.tracks),
    since: Math.min(a.since || Infinity, b.since || Infinity) };
  // Same name in different capitals is one entry (Last.fm says "Serpuline",
  // SoundCloud "serpuline"); the first spelling seen is the one shown.
  const addInto = (dst, src) => {
    const low = {};
    for (const k in dst) low[k.toLowerCase()] = k;
    for (const k in (src || {})) {
      const key = low[k.toLowerCase()] || (low[k.toLowerCase()] = k);
      dst[key] = (dst[key] || 0) + (+src[k] || 0);
    }
  };
  addInto(out.artists, b.artists);
  addInto(out.tracks, b.tracks);
  // per-day counts, merged day by day (for the 30-day view)
  out.days = {};
  for (const src of [a.days, b.days]) {
    for (const k in (src || {})) {
      const d = src[k] || {};
      const o = out.days[k] || (out.days[k] = { plays: 0, seconds: 0, artists: {}, tracks: {} });
      o.plays += +d.plays || 0; o.seconds += +d.seconds || 0;
      addInto(o.artists, d.artists); addInto(o.tracks, d.tracks);
    }
  }
  if (!isFinite(out.since)) out.since = Date.now();
  return out;
}
// "2026-11-17" in local time
function hoqDayKey(t) { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
// Just the last n days (today included), built from the per-day counts.
function hoqStatsWindow(s, n) {
  const from = hoqDayKey(Date.now() - (n - 1) * 86400000);
  let w = { plays: 0, seconds: 0, artists: {}, tracks: {} };
  for (const k in (s.days || {})) if (k >= from) w = hoqStatsAdd(w, s.days[k]);
  const p = from.split('-');
  w.since = new Date(+p[0], +p[1] - 1, +p[2]).getTime();
  return w;
}
function hoqStatsCloud() { try { return JSON.parse(localStorage.getItem('hoqStatsCloud')) || null; } catch (e) { return null; } }
function hoqStatsShown() {
  const s = hoqStatsRead(), c = hoqStatsCloud(), u = window.__hoqAccountUser;
  return c && c.others && (!u || c.uid === u.id) ? hoqStatsAdd(s, c.others) : s;
}
// Keeps one PC's upload well under the account's 256 KB per key.
function hoqStatsTrim(s) {
  const top = (o, n) => Object.fromEntries(Object.entries(o || {}).sort((x, y) => y[1] - x[1]).slice(0, n).map(([k, v]) => [String(k).slice(0, 200), v]));
  // Shrink until it fits (the account takes 256 KB per entry); counts never change,
  // only how many of the least-played names come along.
  for (const f of [1, 0.6, 0.35, 0.2, 0.1]) {
    const days = {};
    for (const k in (s.days || {})) {
      const d = s.days[k];
      days[k] = { plays: d.plays || 0, seconds: d.seconds || 0, artists: top(d.artists, Math.ceil(60 * f)), tracks: top(d.tracks, Math.ceil(80 * f)) };
    }
    const out = { plays: s.plays, seconds: s.seconds, since: s.since, device: s.device, artists: top(s.artists, Math.ceil(1000 * f)), tracks: top(s.tracks, Math.ceil(1600 * f)), days };
    if (JSON.stringify(out).length < 230000) return out;
  }
  return { plays: s.plays, seconds: s.seconds, since: s.since, device: s.device, artists: top(s.artists, 50), tracks: top(s.tracks, 50), days: {} };
}
function hoqStatsCard(s) {
  const best = (o) => { let b = null; for (const k in o) if (b === null || o[k] > o[b]) b = k; return b; };
  const rows = [
    { label: 'plays', value: s.plays.toLocaleString() },
    { label: 'time listened', value: hoqFmtDur(s.seconds) },
    { label: 'different tracks', value: Object.keys(s.tracks).length.toLocaleString() },
  ];
  const ta = best(s.artists), tt = best(s.tracks);
  if (ta) rows.push({ label: 'top artist', value: ta });
  if (tt) rows.push({ label: 'top track', value: tt });
  rows.push({ label: 'counting since', value: new Date(s.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) });
  return rows;
}
let _cloudSig = '', _cardState = '';
function hoqCloudPush(force) {
  const u = window.__hoqAccountUser;
  if (!u || !u.id || !hoqHasHost()) return;
  const s = hoqStatsRead();
  hoqStatsWrite(s);   // pins the device id before it goes up
  const pub = localStorage.getItem('hoqStatsPublic') === '1';
  const sig = u.id + '|' + s.device + '|' + s.plays + '|' + s.seconds + '|' + pub;
  if (!force && sig === _cloudSig) return;
  _cloudSig = sig;
  const msg = { key: 'sc-stats:' + s.device, data: hoqStatsTrim(s) };
  if (pub) msg.card = hoqStatsCard(hoqStatsShown());
  else if (_cardState !== 'off') msg.card = [];
  _cardState = pub ? 'on' : 'off';
  scPost('hoqacct:stats:' + JSON.stringify(msg));
}
// The host answers 'hoqacct:pull' with everything this app keeps on the account.
window.__hoqCloudStats = function (resp) {
  const u = window.__hoqAccountUser;
  if (!u || !resp || !Array.isArray(resp.items)) return;
  const mine = 'sc-stats:' + hoqStatsRead().device;
  let others = null;
  for (const it of resp.items) {
    if (!it || typeof it.key !== 'string' || it.key.indexOf('sc-stats:') !== 0 || it.key === mine) continue;
    if (!it.data || typeof it.data !== 'object') continue;
    others = hoqStatsAdd(others || {}, it.data);
  }
  try { localStorage.setItem('hoqStatsCloud', JSON.stringify({ uid: u.id, others })); } catch (e) {}
  renderHoqStats();
  hoqCloudPush(true);   // this PC's tally (incl. anything played while signed out) goes up now
  hoqSettingsFromCloud(resp.items.find((it) => it && it.key === 'settings'));
};
setInterval(() => { try { hoqCloudPush(false); } catch (e) {} }, 120000);

// ---- settings follow the account ----
// The look and the switches (accent incl. "match song cover", background, effects,
// EQ, stats switches) live on the account as one "settings" entry; the newest one
// wins. A PC that's behind applies it and reloads once. Per-device things stay
// local: volume, the output device, and custom background pictures over 150 KB.
const HOQ_SYNC_KEYS = ['scAccent', 'scMatchCover', 'scCoverBg', 'scCustomBg', 'scZoom', 'hoqEQ', 'hoqEQOn',
  'hoqStatsRange', 'hoqStatsPublic', 'hoqNowPublic', 'hoqBoost', 'hoqLevel', 'hoqSpace', 'hoqSpaceAmt',
  'hoqMiniLayout', 'hoqMiniPin', 'hoqMiniFade', 'hoqSpeed', 'hoqXfade', 'hoqToast', 'hoqGoYT',
  'hoqLove', 'hoqComments', 'hoqMixList', 'hoqMixScrobble', 'hoqLyrics', 'hoqUploads', 'hoqRpJoinNative'];
function hoqSettingsSnap() {
  const o = {};
  for (const k of HOQ_SYNC_KEYS) {
    const v = localStorage.getItem(k);
    if (v !== null && !(k === 'scCustomBg' && v.length > 150000)) o[k] = v;
  }
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (/^scFx_[a-z]+$/.test(k)) o[k] = localStorage.getItem(k); }
  return o;
}
const hoqSig = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
function hoqSyncState() { try { return JSON.parse(localStorage.getItem('hoqSettingsSync')) || {}; } catch (e) { return {}; } }
let _settingsReady = false;   // wait for the account's copy before sending ours
// Run `fn` once nothing is playing: straight away if nothing has played yet this
// session (the usual case, right after launch), else after half a minute paused.
// A newer job replaces one that is still waiting.
let _idleJob = null, _idleIv = 0;
function hoqWhenIdle(fn) {
  _idleJob = fn;
  if (_idleIv) return;
  let since = 0;
  const tick = () => {
    if (!playerProgress().paused) { since = 0; return; }
    if (!since) since = Date.now();
    if (window.__hoqEverPlayed && Date.now() - since < 30000) return;
    clearInterval(_idleIv); _idleIv = 0;
    const job = _idleJob; _idleJob = null;
    try { if (job) job(); } catch (e) {}
  };
  _idleIv = setInterval(tick, 1000);
  tick();
}
function hoqSettingsFromCloud(item) {
  const st = hoqSyncState(), snap = hoqSettingsSnap(), sig = hoqSig(snap);
  const remote = item && item.data && typeof item.data === 'object' && item.data.values && typeof item.data.values === 'object' ? item.data : null;
  _settingsReady = true;
  if (remote && (remote.ts || 0) > (st.ts || 0) && hoqSig(remote.values) !== sig) {
    // The account has newer settings than this PC: take them. That means a
    // reload, and this also runs on background pulls (the phone's stats
    // arriving), so it waits until nothing is playing instead of cutting a song.
    hoqWhenIdle(() => {
      if ((remote.ts || 0) <= (hoqSyncState().ts || 0)) return;   // changed here meanwhile: this PC is newer now
      const now = hoqSettingsSnap();
      for (const k of Object.keys(now)) if (!(k in remote.values) && !(k === 'scCustomBg' && now[k].length > 150000)) localStorage.removeItem(k);
      for (const [k, v] of Object.entries(remote.values)) if ((HOQ_SYNC_KEYS.includes(k) || /^scFx_[a-z]+$/.test(k)) && typeof v === 'string') localStorage.setItem(k, v);
      localStorage.setItem('hoqSettingsSync', JSON.stringify({ ts: remote.ts, sig: hoqSig(hoqSettingsSnap()) }));
      setTimeout(() => location.reload(), 300);
    });
    return;
  }
  if (remote && hoqSig(remote.values) === sig) { localStorage.setItem('hoqSettingsSync', JSON.stringify({ ts: remote.ts || 0, sig })); return; }
  hoqSettingsPush(true);
}
function hoqSettingsPush(force) {
  if (!window.__hoqAccountUser || !hoqHasHost() || !_settingsReady) return;
  const snap = hoqSettingsSnap(), sig = hoqSig(snap), st = hoqSyncState();
  if (!force && sig === st.sig) return;
  const ts = Date.now();
  localStorage.setItem('hoqSettingsSync', JSON.stringify({ ts, sig }));
  scPost('hoqacct:stats:' + JSON.stringify({ key: 'settings', data: { ts, values: snap } }));
}
setInterval(() => { try { hoqSettingsPush(false); } catch (e) {} }, 20000);

let _statsTitle = '', _statsLastTick = 0, _statsLastPos = 0;
function hoqStatsTick() {
  const np = currentNowPlaying();
  const pr = playerProgress();
  const s = hoqStatsRead();
  const now = Date.now();
  let addSec = 0;
  if (!pr.paused && np.title) {
    // Cap the delta so a backgrounded app or a long pause can't bank hours.
    if (_statsLastTick) addSec = Math.min(15, Math.round((now - _statsLastTick) / 1000));
    s.seconds += addSec;
    _statsLastTick = now;
  } else {
    _statsLastTick = 0;
  }
  // The last counted title is kept with the stats, so a restart or reload with the
  // same song still loaded isn't counted as another play.
  if (!_statsTitle && s.last) _statsTitle = s.last;
  // Per-day counts too (local date), for the "30 days" view and the monthly recap. Only the last 70
  // days are kept; the all-time totals above are separate and never trimmed.
  const dk = hoqDayKey(now);
  if (!s.days) {
    // Stats from before per-day counting: if they all started today, they all
    // belong to today; anything older can't be placed and stays all-time only.
    s.days = {};
    if (s.since && hoqDayKey(s.since) === dk && s.plays) {
      s.days[dk] = { plays: s.plays, seconds: s.seconds, artists: Object.assign({}, s.artists), tracks: Object.assign({}, s.tracks) };
    }
  }
  const day = s.days[dk] || (s.days[dk] = { plays: 0, seconds: 0, artists: {}, tracks: {} });
  day.seconds += addSec;
  // The same track again (repeat-one, or played once more) jumps back to the
  // start after a real listen: that's another play, not the same one.
  const replay = !!np.title && np.title === _statsTitle && _statsLastPos > 30 && pr.pos < 10 && pr.pos + 20 < _statsLastPos;
  _statsLastPos = np.title ? pr.pos : 0;
  if (np.title && (np.title !== _statsTitle || replay)) {
    _statsTitle = np.title;
    s.last = np.title;
    s.plays++;
    s.tracks[np.title] = (s.tracks[np.title] || 0) + 1;
    if (np.artist) s.artists[np.artist] = (s.artists[np.artist] || 0) + 1;
    // first / last time each artist was played (for the "You & <artist>" card)
    if (np.artist) {
      const ak = np.artist.toLowerCase(), af = s.af || (s.af = {});
      // 0 = played before this was tracked, so the first date is unknown
      af[ak] = [af[ak] ? af[ak][0] : (s.artists[np.artist] > 1 ? 0 : now), now];
    }
    day.plays++;
    day.tracks[np.title] = (day.tracks[np.title] || 0) + 1;
    if (np.artist) day.artists[np.artist] = (day.artists[np.artist] || 0) + 1;
  }
  const cutoff = hoqDayKey(now - 70 * 86400000);
  for (const k in s.days) if (k < cutoff) delete s.days[k];
  hoqStatsWrite(s);
}

// ---- monthly recap: a "your month" card from the per-day counts ----
function hoqMonthStats(ym) {
  const all = hoqStatsShown();
  let w = { plays: 0, seconds: 0, artists: {}, tracks: {} }, days = 0, topDay = '', topDayN = 0;
  for (const k in (all.days || {})) {
    if (k.slice(0, 7) !== ym) continue;
    const d = all.days[k];
    w = hoqStatsAdd(w, d);
    if (d.plays) days++;
    if ((d.plays || 0) > topDayN) { topDayN = d.plays; topDay = k; }
  }
  return Object.assign(w, { days, topDay, topDayN });
}
// What the recap says about a month, from the per-day counts: totals, every day's
// plays (for the chart), the longest streak, the favourite weekday, artists heard
// for the first time, and the same stretch of the month before to compare with.
function hoqRecapData(ym) {
  const m = hoqMonthStats(ym);
  const [y, mo] = ym.split('-').map(Number);
  const all = hoqStatsShown();
  const inMonth = new Date(y, mo, 0).getDate();
  const now = new Date();
  const current = now.getFullYear() === y && now.getMonth() + 1 === mo;
  const upTo = current ? now.getDate() : inMonth;            // days of this month so far
  const daily = [];
  let streak = 0, run = 0;
  const wd = [0, 0, 0, 0, 0, 0, 0];
  for (let d = 1; d <= inMonth; d++) {
    const k = ym + '-' + String(d).padStart(2, '0');
    const n = (all.days && all.days[k] && all.days[k].plays) || 0;
    daily.push(n);
    if (n) { run++; streak = Math.max(streak, run); wd[new Date(y, mo - 1, d).getDay()] += n; } else if (d <= upTo) run = 0;
  }
  const best = wd.indexOf(Math.max.apply(null, wd));
  // the month before, over the same days (a whole month against part of one says nothing)
  const prev = new Date(y, mo - 2, 1), pym = prev.getFullYear() + '-' + String(prev.getMonth() + 1).padStart(2, '0');
  let before = 0, beforeKnown = false;
  for (let d = 1; d <= upTo; d++) {
    const k = pym + '-' + String(d).padStart(2, '0');
    if (all.days && all.days[k]) { beforeKnown = true; before += all.days[k].plays || 0; }
  }
  // artists played for the very first time this month (this PC's own first-play dates)
  let newArtists = 0;
  try {
    const af = hoqStatsRead().af || {};
    const from = new Date(y, mo - 1, 1).getTime(), to = new Date(y, mo, 1).getTime();
    for (const k in af) if (af[k] && af[k][0] >= from && af[k][0] < to) newArtists++;
  } catch (e) {}
  return Object.assign(m, { y, mo, inMonth, upTo, current, daily, streak, weekday: wd[best] ? best : -1, before, beforeKnown, pym,
    artistsN: Object.keys(m.artists || {}).length, tracksN: Object.keys(m.tracks || {}).length, newArtists });
}
function hoqRecapDraw(ym) {
  const m = hoqRecapData(ym);
  const monthName = new Date(m.y, m.mo - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const acc = getComputedStyle(document.documentElement).getPropertyValue('--sc-accent').trim() || '#ff5500';
  const u = window.__hoqAccountUser;
  const who = (u && (u.name || u.username)) || (hoqMe().name !== 'Someone' ? hoqMe().name : '');
  const W = 1200, H = 820, P = 56, c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const font = (px, w) => (w || 800) + ' ' + px + 'px Inter, "Segoe UI", Arial, sans-serif';
  const fit = (t, max) => { t = String(t); if (g.measureText(t).width <= max) return t; while (t.length > 1 && g.measureText(t + '…').width > max) t = t.slice(0, -1); return t + '…'; };
  const right = (t, x, yy) => g.fillText(t, x - g.measureText(t).width, yy);
  const box = (x, yy, w, h, r, fill) => { g.fillStyle = fill; g.beginPath(); g.roundRect(x, yy, w, h, r); g.fill(); };
  // background: near-black with the accent glowing in from the top left
  g.fillStyle = '#0c0c0f'; g.fillRect(0, 0, W, H);
  const glow = (x, yy, r, a) => { const rg = g.createRadialGradient(x, yy, 0, x, yy, r); rg.addColorStop(0, acc); rg.addColorStop(1, 'transparent'); g.globalAlpha = a; g.fillStyle = rg; g.fillRect(0, 0, W, H); g.globalAlpha = 1; };
  glow(80, 40, 620, 0.55); glow(W - 60, H - 20, 420, 0.18);
  // header
  g.fillStyle = 'rgba(255,255,255,0.78)'; g.font = font(19, 700);
  g.fillText('holdonquietly · listening recap', P, 78);
  g.fillStyle = '#fff'; g.font = font(54);
  g.fillText(fit((who ? who + '’s ' : 'My ') + monthName, W - 2 * P), P, 140);
  // compared with the month before
  const cmp = (() => {
    if (!m.beforeKnown || !m.before || !m.plays) return '';
    const pct = Math.round((m.plays - m.before) / m.before * 100);
    const name = new Date(m.y, m.mo - 2, 1).toLocaleDateString(undefined, { month: 'long' });
    return (pct >= 0 ? '+' : '') + pct + '% plays vs ' + (m.current ? 'the same days of ' : '') + name;
  })();
  if (cmp) { g.font = font(17, 700); const tw = g.measureText(cmp).width; box(W - P - tw - 28, 52, tw + 28, 36, 18, 'rgba(255,255,255,0.1)'); g.fillStyle = '#fff'; g.fillText(cmp, W - P - tw - 14, 76); }
  // six numbers
  const days = String(m.days) + (m.current ? ' of ' + m.upTo : '');
  const tiles = [
    [m.plays.toLocaleString(), 'plays'], [hoqFmtDur(m.seconds), 'listened'],
    [days, m.days === 1 ? 'day with music' : 'days with music'], [m.streak + (m.streak === 1 ? ' day' : ' days'), 'longest streak'],
    [m.tracksN.toLocaleString(), m.tracksN === 1 ? 'song' : 'different songs'],
    m.newArtists ? [String(m.newArtists), m.newArtists === 1 ? 'new artist' : 'new artists'] : [m.artistsN.toLocaleString(), m.artistsN === 1 ? 'artist' : 'artists'],
  ];
  const tw6 = (W - 2 * P - 5 * 14) / 6;
  tiles.forEach(([v, l], i) => {
    const x = P + i * (tw6 + 14);
    box(x, 176, tw6, 104, 14, 'rgba(255,255,255,0.065)');
    // a long one ("12h 38m") gets smaller rather than cut off
    let px = 34;
    g.font = font(px);
    while (px > 22 && g.measureText(v).width > tw6 - 32) g.font = font(px -= 2);
    g.fillStyle = i < 2 ? acc : '#fff'; g.fillText(fit(v, tw6 - 32), x + 16, 226);
    g.fillStyle = 'rgba(255,255,255,0.66)'; g.font = font(15, 600); g.fillText(fit(l, tw6 - 32), x + 16, 258);
  });
  // every day of the month
  const cy = 312, ch = 118, cw = W - 2 * P;
  g.fillStyle = '#fff'; g.font = font(20); g.fillText('Day by day', P, cy + 6);
  const busiest = m.topDay ? 'Busiest: ' + new Date(m.topDay + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' + m.topDayN + ' plays' : '';
  const wkName = m.weekday >= 0 ? 'Most on ' + new Date(2026, 1, 1 + m.weekday).toLocaleDateString(undefined, { weekday: 'long' }) + 's' : '';
  g.fillStyle = 'rgba(255,255,255,0.6)'; g.font = font(15, 600); right([busiest, wkName].filter(Boolean).join('   ·   '), W - P, cy + 6);
  const maxN = Math.max(1, ...m.daily), bw = cw / m.inMonth, top = cy + 24;
  m.daily.forEach((n, i) => {
    const x = P + i * bw + 2, w = Math.max(2, bw - 4), h = n ? Math.max(4, (n / maxN) * ch) : 3;
    const future = m.current && i + 1 > m.upTo;
    // the busiest day full accent, other days half, quiet days a faint stub
    g.globalAlpha = n && !future ? (n === maxN ? 1 : 0.5) : 1;
    box(x, top + ch - h, w, h, Math.min(3, w / 2), future ? 'rgba(255,255,255,0.05)' : n ? acc : 'rgba(255,255,255,0.1)');
    g.globalAlpha = 1;
  });
  g.fillStyle = 'rgba(255,255,255,0.45)'; g.font = font(12, 600);
  [1, 8, 15, 22, m.inMonth].forEach((d) => g.fillText(String(d), P + (d - 1) * bw + bw / 2 - (d > 9 ? 7 : 3), top + ch + 18));
  // top five of each, with how much of the month each one was
  const top5 = (o) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const ly = 510, colW = (W - 2 * P - 40) / 2;
  [['Top artists', top5(m.artists), P], ['Top songs', top5(m.tracks), P + colW + 40]].forEach(([title, rows, x]) => {
    g.fillStyle = '#fff'; g.font = font(20); g.fillText(title, x, ly);
    if (!rows.length) { g.font = font(16, 600); g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillText('Nothing played yet', x, ly + 40); return; }
    const most = rows[0][1];
    rows.forEach(([name, n], i) => {
      const yy = ly + 22 + i * 46;
      box(x, yy, colW, 38, 10, 'rgba(255,255,255,0.045)');
      g.globalAlpha = i === 0 ? 0.42 : 0.24; box(x, yy, Math.max(10, colW * n / most), 38, 10, acc); g.globalAlpha = 1;
      g.fillStyle = i === 0 ? '#fff' : 'rgba(255,255,255,0.75)'; g.font = font(17); g.fillText(String(i + 1), x + 14, yy + 25);
      g.fillStyle = '#fff'; g.font = font(16, 700); g.fillText(fit(name, colW - 150), x + 40, yy + 25);
      const pct = m.plays ? Math.round(n / m.plays * 100) : 0;
      g.fillStyle = 'rgba(255,255,255,0.7)'; g.font = font(14, 600); right(n + (n === 1 ? ' play' : ' plays') + (pct >= 1 ? ' · ' + pct + '%' : ''), x + colW - 14, yy + 25);
    });
  });
  g.fillStyle = 'rgba(255,255,255,0.42)'; g.font = font(14, 600); g.fillText('holdonquietly SoundCloud', P, H - 26);
  right('counted by the app, on this PC' + (u ? ' and your account' : ''), W - P, H - 26);
  return { png: c.toDataURL('image/png'), monthName, plays: m.plays };
}
function hoqRecapOpen() {
  let ov = document.getElementById('hoq-recap');
  if (ov) ov.remove();
  ov = document.createElement('div');
  ov.id = 'hoq-recap';
  ov.innerHTML = '<style>#hoq-recap{position:fixed;inset:0;z-index:2147483100;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.66);' +
    'font-family:Inter,"Segoe UI",Arial,sans-serif}#hoq-recap .rc{width:min(900px,94vw);background:#141417;border:1px solid rgba(255,255,255,.09);border-radius:16px;padding:16px 18px 18px;' +
    'box-shadow:0 30px 80px rgba(0,0,0,.6);color:#eee}#hoq-recap .hd{display:flex;align-items:center;gap:12px;margin-bottom:14px}#hoq-recap .hd b{font-size:16px;color:#fff;flex:1}' +
    '#hoq-recap img{display:block;max-width:100%;max-height:calc(100vh - 200px);margin:0 auto;border-radius:12px}' +
    '#hoq-recap .row{display:flex;gap:8px;align-items:center;margin-top:14px}#hoq-recap .sp{flex:1}#hoq-recap .st{font-size:12.5px;color:#b5b5bd}' +
    '#hoq-recap button{display:inline-flex;align-items:center;gap:7px;height:34px;border:0;background:rgba(255,255,255,.08);color:#f1f1f3;border-radius:8px;padding:0 14px;' +
    'font:600 13px Inter,"Segoe UI",Arial,sans-serif;cursor:pointer}#hoq-recap button:hover{background:rgba(255,255,255,.14)}#hoq-recap button svg{width:16px;height:16px}' +
    '#hoq-recap .go{background:var(--sc-accent,#ff5500);color:#fff}#hoq-recap .go:hover{background:color-mix(in srgb,var(--sc-accent,#ff5500) 88%,#fff)}' +
    '#hoq-recap .seg{display:inline-flex;padding:3px;border-radius:9px;background:rgba(255,255,255,.06)}#hoq-recap .seg button{height:28px;background:none;color:#b9b9c0;padding:0 12px;border-radius:7px}' +
    '#hoq-recap .seg button.on{background:rgba(255,255,255,.14);color:#fff}#hoq-recap .x{width:34px;padding:0;justify-content:center;background:none;color:#a9a9b0}</style>' +
    '<div class="rc"><div class="hd"><b>Listening recap</b><div class="seg"><button data-m="0">This month</button><button data-m="1">Last month</button></div>' +
    '<button class="x" data-a="close" title="Close">' + hoqIc('x') + '</button></div>' +
    '<img alt="Your listening recap"><div class="row"><span class="st"></span><span class="sp"></span>' +
    '<button data-a="save">' + hoqIc('download') + '<span>Save image</span></button><button class="go" data-a="share">' + hoqIc('discord') + '<span>Share to Discord</span></button></div></div>';
  document.body.appendChild(ov);
  const img = ov.querySelector('img'), st = ov.querySelector('.st');
  let cur = null;
  const show = (back) => {
    const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - back);
    const ym = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    cur = Object.assign(hoqRecapDraw(ym), { ym });
    img.src = cur.png;
    ov.querySelectorAll('[data-m]').forEach((b) => b.classList.toggle('on', b.dataset.m === String(back)));
    st.textContent = cur.plays ? '' : 'No plays counted for ' + cur.monthName + ' yet.';
  };
  window.__hoqRecapResult = (ok, text) => { st.textContent = text; };
  ov.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (e.target === ov) { ov.remove(); return; }
    if (!b) return;
    if (b.dataset.m) show(Number(b.dataset.m));
    else if (b.dataset.a === 'close') ov.remove();
    else if (cur && (b.dataset.a === 'share' || b.dataset.a === 'save')) {
      st.textContent = b.dataset.a === 'share' ? 'Sharing…' : 'Saving…';
      scPost('recap:' + b.dataset.a + ':' + JSON.stringify({ png: cur.png, month: cur.ym, caption: 'my ' + cur.monthName + ' on holdonquietly' }));
    }
  });
  const esc = (e) => { if (e.key === 'Escape') { ov.remove(); document.removeEventListener('keydown', esc, true); } };
  document.addEventListener('keydown', esc, true);
  show(0);
}

function hoqFmtDur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? h + 'h ' + m + 'm' : (m || Math.round(sec / 60)) + 'm';
}

function renderHoqStats() {
  const p = document.getElementById('hoq-discord');
  if (!p || !p.classList.contains('open')) return;
  // "All time" or "30 days" (the switch in the Listening stats header)
  const range = localStorage.getItem('hoqStatsRange') === '30' ? '30' : 'all';
  p.querySelectorAll('.hoq-stat-range button').forEach((b) => b.classList.toggle('hoq-on', b.dataset.r === range));
  const all = hoqStatsShown();
  const s = range === '30' ? hoqStatsWindow(all, 30) : all;
  const set = (sel, v) => { const el = p.querySelector(sel); if (el) el.textContent = v; };
  set('.hoq-stat-since-l', range === '30' ? 'Since' : 'Counting since');
  set('.hoq-stat-plays', s.plays.toLocaleString());
  set('.hoq-stat-time', hoqFmtDur(s.seconds));
  set('.hoq-stat-uniq', Object.keys(s.tracks).length.toLocaleString());
  set('.hoq-stat-since', new Date(s.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const top = (obj, n) => Object.keys(obj).map((k) => [k, obj[k]])
    .sort((a, b) => b[1] - a[1]).slice(0, n);
  const fill = (sel, rows, unit) => {
    const el = p.querySelector(sel);
    if (!el) return;
    el.innerHTML = rows.length
      ? rows.map((r) => '<li><b>' + hoqEsc(r[0]) + '</b><em>' + r[1] + ' ' + unit + (r[1] === 1 ? '' : 's') + '</em></li>').join('')
      : '<li><b style="color:#7a7a7c">Nothing yet — play something.</b></li>';
  };
  fill('.hoq-top-artists', top(s.artists, 5), 'play');
  fill('.hoq-top-tracks', top(s.tracks, 5), 'play');
}

function updateDiscordActivity() {
  const p = document.getElementById('hoq-discord');
  if (!p || !p.classList.contains('open')) return;
  const np = currentNowPlaying();
  const playing = !!np.title;
  // The card's top line reads exactly what Discord's member list shows.
  const relays = hoqRelaysPresence(), rpOn = relays && rpPrefs().on;
  const st = p.querySelector('.hoq-np-status');
  if (st) {
    st.classList.toggle('is-off', !rpOn || !playing);
    st.querySelector('span').textContent = !playing ? (rpOn ? 'Discord shows this while something plays' : 'Nothing playing')
      : rpOn ? 'On Discord: ' + rpStatusLine() : relays ? 'Not showing on Discord' : 'Now playing';
  }
  const prev = p.querySelector('.hoq-rp-preview');
  if (prev && relays) prev.textContent = rpStatusLine();
  p.querySelector('.hoq-dc-title').textContent = np.title || 'Nothing playing';
  p.querySelector('.hoq-dc-artist').textContent = np.artist || (playing ? '' : 'Play something and it shows up here.');
  const cov = p.querySelector('.hoq-dc-cover');
  const src = np.cover || HOQ_LOGO;
  if (cov.getAttribute('src') !== src) {
    cov.src = src;
    const bg = p.querySelector('.hoq-np-bg');
    if (bg) bg.style.backgroundImage = np.cover ? 'url("' + np.cover.replace(/["\\\n]/g, '') + '")' : 'none';
  }
  // the song's numbers, from the lookup the app makes for every song anyway
  const meta = p.querySelector('.hoq-np-meta');
  if (meta) {
    const h = playing ? npPublicUrl('.playbackSoundBadge__titleLink') : '';
    const path = h ? hoqTrackPath(h.split(/[?#]/)[0]) : '';
    const m = hoqTrackMeta(path);
    const key = path + '|' + (m ? 1 : 0);
    if (meta.dataset.k !== key) {
      meta.dataset.k = key;
      const it = (ic, v, t) => (v ? '<span title="' + t + '">' + hoqIc(ic) + hoqEsc(v) + '</span>' : '');
      meta.innerHTML = m ? it('plays', m.plays && hoqNum(m.plays), 'Plays') + it('heart', m.likes && hoqNum(m.likes), 'Likes') +
        it('repost', m.reposts && hoqNum(m.reposts), 'Reposts') + it('comment', m.comments && hoqNum(m.comments), 'Comments') +
        it('tag', m.genre, 'Genre') + it('calendar', m.year, 'Released') : '';
    }
  }
  p.querySelectorAll('.hoq-dc-quick .hoq-btn').forEach((b) => { if (!b.classList.contains('is-done')) b.disabled = !playing; });
  hoqNpProgress(p);
  renderHoqStats();
}
// The card's progress bar, every second while the tab is open.
function hoqNpProgress(p) {
  p = p || document.querySelector('#hoq-discord.open');
  if (!p) return;
  const pr = playerProgress();
  const bar = p.querySelector('.hoq-np-progress .hoq-dc-bar i');
  if (bar) bar.style.width = (pr.dur > 0 ? Math.min(100, (pr.pos / pr.dur) * 100) : 0).toFixed(2) + '%';
  const pos = p.querySelector('.hoq-np-progress .hoq-dc-pos'), dur = p.querySelector('.hoq-np-progress .hoq-dc-dur');
  if (pos) pos.textContent = hoqClock(pr.pos || 0);
  if (dur) dur.textContent = hoqClock(pr.dur || 0);
}

// The tab occupies the same band SoundCloud's own content does — under the
// header, above the player. Both edges are measured rather than assumed: the
// titlebar is merged into the header (so it isn't 50px) and the player can be
// absent (so the bottom isn't always 0), which is what made it sit wrong and
// cover the play controls.
function hoqTabMetrics() {
  // Height is the only reliable signal here: SoundCloud leaves
  // visibility:hidden on the .playControls wrapper and turns a child visible, so
  // testing visibility measured the player as absent and let the tab run over it.
  const vis = (el) =>
    !!el && getComputedStyle(el).display !== 'none' &&
    el.getBoundingClientRect().height > 0;
  const hdr = document.querySelector('.header, .l-fixed-top');
  const ply = document.querySelector('.playControls');
  const top = vis(hdr) ? Math.round(hdr.getBoundingClientRect().bottom) : 50;
  const bot = vis(ply) ? Math.round(ply.getBoundingClientRect().height) : 0;
  const r = document.documentElement.style;
  r.setProperty('--hoq-tab-top', Math.max(0, top) + 'px');
  r.setProperty('--hoq-tab-bottom', Math.max(0, bot) + 'px');
}

function closeDiscord() {
  const p = document.getElementById('hoq-discord');
  const wasOpen = !!(p && p.classList.contains('open'));
  if (p) p.classList.remove('open');
  document.documentElement.classList.remove('hoq-tab');
  const tab = document.querySelector('.hoq-dc-tab');
  if (tab) tab.classList.remove('sc-selected', 'hoq-active');
  void wasOpen;
}

function toggleDiscord() {
  const p = ensureDiscordPanel();
  const opening = !p.classList.contains('open');
  p.classList.toggle('open', opening);
  const tab = document.querySelector('.hoq-dc-tab');
  if (tab) tab.classList.toggle('hoq-active', opening);
  document.documentElement.classList.toggle('hoq-tab', opening);
  if (opening) {
    // Re-parent the settings palette into the tab. appendChild MOVES the node,
    // so every listener wired in buildTitlebar() survives untouched — nothing
    // about the palette's behaviour is duplicated here.
    try {
      const pal = document.getElementById('sc-palette');
      const host = p.querySelector('.hoq-settings-host');
      if (pal && host && pal.parentElement !== host) host.appendChild(pal);
    } catch (e) {}
    hoqTabMetrics();
    // Deliberately NO pushState/hash here. Writing '#hoq' made SoundCloud's own
    // router react and rewrite history state, which fired popstate and closed the
    // tab a moment after it opened. The tab is client-side only.
    scPost('dcwidget');       // refresh the server embed
    scPost('lastfm:status');  // refresh Last.fm state
    scPost('acct:list');      // refresh saved accounts
  }
  updateDiscordActivity();
}

// One delegated listener instead of per-nav-item {once:true} handlers — React
// re-renders the header constantly, and those bindings died with it, which left
// the tab stuck open over whatever page you'd navigated to.
if (window.top === window) {
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#hoq-discord') || t.closest('.hoq-dc-tab')) return;
    // NOTE: not .headerSearch — clicking the search box just focuses it to type;
    // closing the tab there dropped you onto the page underneath (discover). The
    // tab now closes on the actual route change when you submit a search.
    if (t.closest('.header__navMenuItem, .header__logo, a[href^="/"]')) closeDiscord();
  }, true);
  // Any real navigation should drop the tab, whichever way it was triggered.
  // SoundCloud navigates client-side with pushState (which doesn't fire
  // popstate), so patch those too — otherwise submitting a search left the
  // results hidden behind the still-open tab.
  (function () {
    let last = location.pathname + location.search;
    const check = () => {
      const now = location.pathname + location.search;
      if (now !== last) { last = now; if (document.documentElement.classList.contains('hoq-tab')) closeDiscord(); }
    };
    ['pushState', 'replaceState'].forEach((m) => {
      const orig = history[m];
      if (typeof orig === 'function') history[m] = function () { const r = orig.apply(this, arguments); try { check(); } catch (e) {} return r; };
    });
    window.addEventListener('popstate', check);
  })();
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDiscord(); });
  window.addEventListener('resize', () => {
    if (document.documentElement.classList.contains('hoq-tab')) hoqTabMetrics();
  });
}

function myId() {
  let id = localStorage.getItem('hoqId');
  if (!id) { id = 'u' + Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('hoqId', id); }
  return id;
}

// The social identity: the logged-in user's PUBLIC SoundCloud handle + avatar —
// no accounts, no private data (never an email or anything private). Pulled from
// the page and cached; a stable id is derived from the profile slug (or avatar
// token) so posts stay attributed across sessions.
function hoqMe() {
  const av = (typeof findUserAvatar === 'function' ? findUserAvatar() : '') || '';
  let name = '';
  const nb = document.querySelector('.userNav__usernameButton, .header__userNavUsernameButton, .profileMenu__username');
  if (nb) name = (nb.getAttribute('title') || nb.textContent || '').trim();
  // SoundCloud's newer header shows only the avatar (no username text): read the
  // name off the avatar's label ("devuandoru’s avatar"), else the profile link.
  if (!name) {
    const lab = document.querySelector('.header__userNavAvatar [aria-label], .header__userNav [aria-label$="avatar"]');
    const t = lab ? (lab.getAttribute('aria-label') || '') : '';
    name = t.replace(/[’']s avatar$/i, '').trim();
  }
  const navProf = document.querySelector('a.header__userNavUsernameButton[href^="/"]');
  if (!name && navProf) name = decodeURIComponent((navProf.getAttribute('href') || '').slice(1).split(/[/?#]/)[0]);
  if (!name) name = (localStorage.getItem('hoqDiscord') || '').trim();
  if (!name) name = 'Someone';
  let url = (localStorage.getItem('hoqSC') || '').trim();
  if ((!url || /\/you$/.test(url)) && navProf) { const h = navProf.getAttribute('href'); if (h && h !== '/you') url = 'https://soundcloud.com' + h; }
  if (!url || /\/you$/.test(url)) {
    const prof = document.querySelector('.profileMenu a.headerMenu__link[href^="/"]:not([href="/you"])');
    const href = prof ? prof.getAttribute('href') : '';
    if (href) url = 'https://soundcloud.com' + href;
  }
  let id = '';
  const slug = ((url || '').match(/soundcloud\.com\/([^\/?#]+)/) || [])[1];
  if (slug && slug !== 'you') id = 'sc_' + slug;
  if (!id) { const m = av.match(/avatars-([A-Za-z0-9]+)/); if (m) id = 'sc_' + m[1]; }
  if (!id) id = localStorage.getItem('hoqUid') || myId();
  if (id.indexOf('sc_') === 0) localStorage.setItem('hoqUid', id);
  url = (url || '').split('?')[0].split('#')[0]; // drop utm/share query junk
  return { id, name, avatar: av, url };
}

// Real song position / duration / play-state. A Go+ song playing from YouTube
// reports the YouTube player's (SoundCloud's own sits paused on the preview), so
// Discord, Last.fm, stats, jams and the seek bar all follow the music you hear.
function playerProgress() {
  return hoqYtProgress() || hoqScProgress();
}

// SoundCloud's own player, from the player UI.
function hoqScProgress() {
  const parseT = (sel) => {
    const el = document.querySelector(sel);
    // h:mm:ss for anything an hour or longer — a bare /(\d+):(\d+)/ read
    // "1:00:15" as 60 seconds, which broke the Discord progress bar and Last.fm
    // timing on long mixes and radio shows.
    const m = (el && el.textContent || '').trim().match(/(\d+):(\d{2})(?::(\d{2}))?/);
    if (!m) return 0;
    return m[3] !== undefined ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : (+m[1] * 60 + +m[2]);
  };
  const btn = document.querySelector('.playControls__play');
  const title = (btn && btn.getAttribute('title') || '').trim();
  // SoundCloud marks the active state with a `playing` class and flips the title
  // between "Play current" / "Pause current". Read the CLASS first: the title is
  // user-facing English, so matching /^play/i reported "paused" the whole time on
  // any non-English UI — and this flag drives the visualizer, Discord Rich
  // Presence and Last.fm scrobbling, not just the waveform.
  const paused = !btn ? true
    : btn.classList.contains('playing') ? false
    : /^pause/i.test(title) ? false
    : (/^play/i.test(title) || btn.classList.contains('sc-ico-play'));
  return { pos: parseT('.playbackTimeline__timePassed'), dur: parseT('.playbackTimeline__duration'), paused };
}

// Measure how far a too-long now-playing title has to slide so the hover marquee
// travels exactly the overflow and no further. Read-only on SoundCloud's DOM —
// only a class and two custom properties, no children touched (rule 1).
function tuneNowPlayingMarquee() {
  const link = document.querySelector('.playbackSoundBadge__titleLink');
  if (!link) return;
  const over = Math.round(link.scrollWidth - link.clientWidth);
  if (over > 6) {
    link.classList.add('hoq-mq');
    link.style.setProperty('--hoq-mq', (-over - 6) + 'px');
    link.style.setProperty('--hoq-mq-dur', Math.max(5, Math.min(16, over / 22)).toFixed(1) + 's');
  } else if (link.classList.contains('hoq-mq')) {
    link.classList.remove('hoq-mq');
    link.style.removeProperty('--hoq-mq');
    link.style.removeProperty('--hoq-mq-dur');
  }
}

// Discord Rich Presence preferences (Social/Settings → Settings → Discord Rich
// Presence). Sent with every tick; the host decides what Discord shows.
function rpPrefs() {
  const g = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } };
  return {
    on: g('hoqRpOn', '1') === '1',
    status: g('hoqRpStatus', 'artist'),
    buttons: g('hoqRpButtons', '1') === '1',
    pauseHide: g('hoqRpPauseHide', '1') === '1',
    jamBtn: g('hoqRpJamBtn', '0') === '1',   // "Join my jam" while hosting one (off by default)
    joinNative: g('hoqRpJoinNative', '1') === '1',   // ...as Discord's own Join (friends with the app)
    toast: g('hoqToast', '0') === '1',   // desktop song pop-up (off by default)
  };
}

// A now-playing link that's safe to broadcast to everyone who can see your
// profile. The query is dropped ("?in=user/sets/…" names the playlist you're
// playing from, which can be private), and a secret link (…/s-XXXX) is never
// published at all.
// A Go+ song YouTube plays on its own (SoundCloud wouldn't start it, so its bar
// doesn't have it) answers for the bar's title and artist links.
function npPublicUrl(sel) {
  const s = hoqYtSolo();
  if (s) {
    if (sel === '.playbackSoundBadge__titleLink') return s.url;
    if (sel === '.playbackSoundBadge__lightLink') return s.userUrl;
  }
  return hoqBarHref(sel);
}
// The link as it is in SoundCloud's own player bar.
function hoqBarHref(sel) {
  const a = document.querySelector(sel);
  const h = ((a && a.getAttribute('href')) || '').split(/[?#]/)[0];
  if (!h) return '';
  let path = h;
  if (h.startsWith('http')) { try { path = new URL(h).pathname; } catch (e) { return ''; } }
  const seg = path.split('/').filter(Boolean);
  if (seg.length >= 3 && /^s-[A-Za-z0-9]+$/.test(seg[seg.length - 1])) return '';
  return h.startsWith('http') ? h : 'https://soundcloud.com' + h;
}

// What Discord's member list will read, e.g. "Listening to tazparis".
function rpStatusLine() {
  const rp = rpPrefs();
  if (!rp.on) return 'Rich Presence is off';
  const np = currentNowPlaying();
  const what = rp.status === 'app' ? 'holdonquietlySC'
    : rp.status === 'song' ? (np.title || 'a song')
    : (np.artist || np.title || 'an artist');
  return 'Listening to ' + what;
}

// Rich Presence goes through the C# host's Discord pipe; the phone and web
// builds have no host.
function hoqHasHost() {
  try { return !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage); } catch (e) { return false; }
}

// The phone build (the proxy) has no host either, but it relays now-playing
// through the server to the desktop app, which puts it on Discord.
function hoqRelaysPresence() {
  return hoqHasHost() || !!window.__hoqProxyBuild;
}

// Settings → Discord Rich Presence controls.
function setupRpSettings(sec) {
  const box = sec.querySelector('.hoq-rp');
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  const sync = () => {
    const rp = rpPrefs();
    const val = { hoqRpOn: rp.on, hoqRpButtons: rp.buttons, hoqRpPauseHide: rp.pauseHide, hoqRpJamBtn: rp.jamBtn, hoqRpJoinNative: rp.joinNative };
    sec.querySelectorAll('.hoq-rp-sw').forEach((sw) => { sw.checked = !!val[sw.dataset.k]; });
    sec.querySelectorAll('.hoq-rp-seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === rp.status));
    box.classList.toggle('is-off', !rp.on);
    const prev = sec.querySelector('.hoq-rp-preview');
    if (prev) prev.textContent = rpStatusLine();
  };
  // Apply straight away rather than on the next 3-second tick.
  const apply = () => {
    _lastRpc = '';
    try { rpcTick(); } catch (e) {}
    sync();
    try { updateDiscordActivity(); } catch (e) {}
  };
  sec.querySelectorAll('.hoq-rp-sw').forEach((sw) => sw.addEventListener('change', () => {
    store(sw.dataset.k, sw.checked ? '1' : '0'); apply();
  }));
  sec.querySelectorAll('.hoq-rp-seg button').forEach((b) => b.addEventListener('click', () => {
    store('hoqRpStatus', b.dataset.v); apply();
  }));
  sync();
}

// Settings → holdonquietly account: the hoq account (holdonquietly.com), which is
// separate from SoundCloud's sign-in. The host does the whole sign-in and keeps
// the tokens; the page only hears who's signed in (window.__hoqAccount).
// The hoq account state is kept here from the start; the Settings bar only draws
// it. So stats, settings and "listening now" sync even if Settings is never opened.
let _hoqAcct = { signedIn: false, busy: false, note: '' }, _hoqCard = null;
const _hoqAcctViews = [];
const _hoqAcctDraw = () => _hoqAcctViews.forEach((f) => { try { f(); } catch (e) {} });
window.__hoqAccount = (s) => {
  const was = !!window.__hoqAccountUser;
  _hoqAcct = s || _hoqAcct;
  window.__hoqAccountUser = _hoqAcct.signedIn ? (_hoqAcct.user || {}) : null;   // who's signed in, for other features
  // Just signed in (or the app started signed in): fetch the account's stats and
  // settings (which then sends this PC's tally up) and the profile card.
  if (_hoqAcct.signedIn && !was) { scPost('hoqacct:pull'); scPost('hoqacct:card'); }
  if (!_hoqAcct.signedIn) _hoqCard = null;
  _hoqAcctDraw();
};
window.__hoqAccountCard = (c) => { if (c && typeof c === 'object' && _hoqAcct.signedIn) { _hoqCard = c; _hoqAcctDraw(); } };

function setupHoqAccount(sec) {
  const pic = sec.querySelector('.hoq-hoq-pic');
  const name = sec.querySelector('.hoq-hoq-name');
  const sub = sec.querySelector('.hoq-hoq-sub');
  const btn = sec.querySelector('.hoq-hoq-btn');
  const prof = sec.querySelector('.hoq-hoq-profile');
  const pubRow = sec.querySelector('.hoq-hoq-pub');
  const nowRow = sec.querySelector('.hoq-hoq-nowpub');
  const nowBox = nowRow.querySelector('input');
  const pubBox = pubRow.querySelector('input');
  const bar = sec.querySelector('.hoq-hoq-bar');
  const banner = sec.querySelector('.hoq-hoq-banner');
  const badges = sec.querySelector('.hoq-hoq-badges');
  const bio = sec.querySelector('.hoq-hoq-bio');
  const mini = sec.querySelector('.hoq-hoq-mini');
  const blurb = sub.textContent;
  let st = { signedIn: false, busy: false, note: '' };
  let card = null;   // the profile card from holdonquietly.com (GET /me/card)

  // Signed in: banner, badges, a line about them and their listening numbers.
  const fmtMonth = (t) => new Date(t * 1000).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  const best = (o) => { let b = null; for (const k in (o || {})) if (b === null || o[k] > o[b]) b = k; return b; };
  function drawCard() {
    const on = !!(st.signedIn && !st.busy);
    const c = on ? card : null;
    bar.classList.toggle('has-card', !!c);
    // banner: their profile banner, else a wash of their profile colours
    // banner: their profile banner; else their picture, blown up and blurred;
    // else their profile colours; else nothing (the accent wash shows)
    const pic2 = c && (hoqSafeUrl(c.avatar) || hoqSafeUrl((st.user || {}).picture));
    const art = c && (hoqSafeUrl(c.banner) || hoqSafeUrl(c.background));   // banner, else their page background pic
    banner.classList.toggle('is-blur', !!(c && !art && pic2));
    if (art) banner.style.backgroundImage = 'url("' + art + '")';
    else if (pic2) banner.style.backgroundImage = 'url("' + pic2 + '")';
    else if (c && c.colors && /^#[0-9a-f]{6}$/i.test(c.colors.bar || '') && /^#[0-9a-f]{6}$/i.test(c.colors.box || '')) banner.style.backgroundImage = 'linear-gradient(120deg,' + c.colors.bar + ',' + c.colors.box + ')';
    else banner.style.backgroundImage = '';
    badges.innerHTML = c && Array.isArray(c.badges) ? c.badges.slice(0, 6).map((x) => '<span class="hoq-hoq-badge">' + hoqEsc(x && x.label) + '</span>').join('') : '';
    if (c) {
      const u = st.user || {};
      const parts = ['@' + (c.username || u.username || '')];
      if (c.created_at) parts.push('joined ' + fmtMonth(c.created_at));
      if (typeof c.friend_count === 'number') parts.push(c.friend_count + (c.friend_count === 1 ? ' friend' : ' friends'));
      if (typeof c.views === 'number') parts.push(c.views.toLocaleString() + (c.views === 1 ? ' view' : ' views'));
      if (!c.profile_public) parts.push('profile is private');
      sub.textContent = parts.join(' · ');
      const moodTxt = c.mood && c.mood.text ? (c.mood.face ? c.mood.face + ' ' : '') + 'mood: ' + c.mood.text : '';
      const line = c.headline || c.status || c.bio || '';
      bio.textContent = [line, moodTxt].filter(Boolean).join('  ·  ');
      bio.hidden = !bio.textContent;
    } else bio.hidden = true;
    // listening numbers (this PC + the account), always the live ones
    if (on) {
      const all = hoqStatsShown(), m = hoqStatsWindow(all, 30);
      const chip = (n, l) => '<span class="hoq-hoq-chip"><b>' + hoqEsc(n) + '</b> ' + hoqEsc(l) + '</span>';
      const chips = [chip(all.plays.toLocaleString(), 'plays'), chip(hoqFmtDur(all.seconds), 'listened'), chip(m.plays.toLocaleString(), 'this month')];
      // (top artist goes last: it's the one that gets cut short if space runs out)
      const ta = best(m.artists) || best(all.artists);
      if (ta) chips.push(chip(ta, m.plays ? 'top this month' : 'top artist'));
      mini.innerHTML = chips.join('');
      mini.hidden = false;
    } else mini.hidden = true;
  }
  setInterval(() => { if (st.signedIn && document.getElementById('hoq-discord')?.classList.contains('open')) drawCard(); }, 30000);
  pubBox.checked = localStorage.getItem('hoqStatsPublic') === '1';
  pubBox.addEventListener('change', () => {
    try { localStorage.setItem('hoqStatsPublic', pubBox.checked ? '1' : '0'); } catch (e) {}
    hoqCloudPush(true);
  });
  nowBox.checked = localStorage.getItem('hoqNowPublic') === '1';
  nowBox.addEventListener('change', () => {
    try { localStorage.setItem('hoqNowPublic', nowBox.checked ? '1' : '0'); } catch (e) {}
    _nowSent = '__changed';   // re-send straight away (or take it down)
    try { const np = currentNowPlaying(), pr = playerProgress(); hoqNowPush(np.title, np.artist, npPublicUrl('.playbackSoundBadge__titleLink'), np.cover, pr.paused); } catch (e) {}
  });
  const render = () => {
    st = _hoqAcct; card = _hoqCard;
    const u = st.user || {};
    pubRow.hidden = !st.signedIn;
    nowRow.hidden = !st.signedIn;
    if (st.busy) {
      name.textContent = 'Finish signing in in your browser…';
      sub.textContent = 'Waiting for holdonquietly.com.';
      btn.textContent = 'Cancel';
    } else if (st.signedIn) {
      name.textContent = u.name || u.username || 'Signed in';
      sub.textContent = u.username ? '@' + u.username + (u.role && u.role !== 'user' ? ' · ' + u.role : '') : 'Signed in';
      btn.textContent = 'Sign out';
    } else {
      name.textContent = 'holdonquietly account';
      sub.textContent = st.note || blurb;
      btn.textContent = 'Sign in';
    }
    sub.classList.toggle('is-bad', !!st.note && !st.busy && !st.signedIn);
    prof.hidden = !(st.signedIn && u.profile);
    bar.classList.toggle('is-in', !!st.signedIn);
    // Their picture when signed in, else the hoq logo — the bar never has a hole.
    const src = st.signedIn && hoqSafeUrl(u.picture) ? hoqSafeUrl(u.picture) : HOQ_LOGO;
    pic.classList.toggle('is-logo', src === HOQ_LOGO);
    if (pic.getAttribute('src') !== src) pic.src = src;
    drawCard();
  };
  pic.addEventListener('error', () => { if (pic.getAttribute('src') !== HOQ_LOGO) { pic.src = HOQ_LOGO; pic.classList.add('is-logo'); } });
  btn.addEventListener('click', () => scPost(st.busy ? 'hoqacct:cancel' : st.signedIn ? 'hoqacct:signout' : 'hoqacct:signin'));
  prof.addEventListener('click', () => { const u = st.user; if (u && u.profile) scPost('open:' + u.profile); });
  _hoqAcctViews.push(render);
  render();   // the current state (signed out + logo until the host answers)
  scPost('hoqacct:status');
}

// Settings → Discord webhook. The URL goes straight to the host, which keeps
// it on disk; the page only ever learns whether one is set.
function setupHookSettings(sec) {
  const state = sec.querySelector('.hoq-hook-state');
  const input = sec.querySelector('.hoq-hook-input');
  const save = sec.querySelector('.hoq-hook-save');
  const remove = sec.querySelector('.hoq-hook-remove');
  window.__hoqHookStatus = (isSet, err) => {
    state.textContent = err || (isSet ? 'Webhook connected' : 'No webhook set');
    state.classList.toggle('is-bad', !!err || !isSet);
    remove.hidden = !isSet;
    save.textContent = isSet ? 'Replace' : 'Save';
    save.disabled = false;
  };
  save.addEventListener('click', () => {
    const v = input.value.trim();
    if (!v) { input.focus(); return; }
    save.textContent = 'Saving…'; save.disabled = true;
    scPost('hook:set:' + v);
    input.value = '';
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
  remove.addEventListener('click', () => { remove.hidden = true; scPost('hook:clear'); });
  scPost('hook:status');
}

// Settings → Phone → "Log in on your phone". The host makes a QR from this app's
// own SoundCloud login; it shows for a minute and is then wiped from the page.
// The phone site (proxy build): a Home Screen web app keeps its own cookies,
// apart from Safari's, so signing in one doesn't sign in the other. Settings ->
// "Home Screen app" hands the sign-in across with the same one-time link the
// PC's Copy link makes (POST /__hoq/pair, here same-origin), pasted into the
// other one's Sign in sheet. Its login cookies aren't HttpOnly (the pair
// service sets them that way, as SoundCloud does), so the page can read them.
function hoqProxyLogin() {
  const g = (n) => { const m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? m[1] : ''; };
  return { o: g('oauth_token'), s: g('sc_session') };
}
// "Copy page details" (phone site, Settings): how the page and SoundCloud's
// newer-app frames are built and painted, for a layout bug only a signed-in
// phone shows. Structure and colours only: no cookies, tokens, names or
// addresses beyond paths (query strings are dropped).
function hoqPageReport() {
  const cs = (el) => { try { return getComputedStyle(el); } catch (e) { return null; } };
  const bg = (el) => { const c = el && cs(el); return c ? c.backgroundColor + (c.backgroundImage && c.backgroundImage !== 'none' ? ' +img' : '') : '-'; };
  const scheme = (el) => { const c = el && cs(el); return c ? c.colorScheme : '-'; };
  const tag = (el) => el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 4).join('.') : '') : '-';
  const path = (u) => { try { const x = new URL(u, location.href); return x.host + x.pathname; } catch (e) { return String(u || '').slice(0, 80); } };
  const H = document.documentElement;
  const out = {
    v: (HOQ_CHANGES[0] || {}).id + (window.__hoqChannel === 'beta' ? ' (beta ' + (window.__hoqBetaBuilt || '?') + ')' : ''), at: new Date().toISOString(), ua: navigator.userAgent, vw: innerWidth + 'x' + innerHeight,
    standalone: !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)),
    page: location.pathname, html: [...H.classList].filter((c) => /^(sc-|hoq-)/.test(c)).join(' '),
    meta: (document.querySelector('meta[name="color-scheme"]') || {}).content || '', scheme: scheme(H) + ' / ' + scheme(document.body),
    bg: bg(H) + ' / ' + bg(document.body), frames: [],
  };
  document.querySelectorAll('iframe').forEach((f) => {
    const r = f.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return;
    const fi = { el: tag(f), src: path(f.getAttribute('src') || ''), box: Math.round(r.width) + 'x' + Math.round(r.height), scheme: scheme(f), bg: bg(f) };
    let d = null;
    try { d = f.contentDocument; } catch (e) {}
    if (!d || !d.documentElement) { fi.doc = 'cross-origin'; out.frames.push(fi); return; }
    const fh = d.documentElement, fw = f.contentWindow;
    const fcs = (el) => { try { return fw.getComputedStyle(el); } catch (e) { return null; } };
    const fbg = (el) => { const c = el && fcs(el); return c ? c.backgroundColor + (c.backgroundImage && c.backgroundImage !== 'none' ? ' +img' : '') : '-'; };
    fi.doc = path(fw.location.href);
    fi.html = [...fh.classList].join(' ').slice(0, 200);
    fi.themed = !!d.getElementById('sc-desktop-style') + '/' + !!d.getElementById('hoq-mobile-frame-css');
    fi.scheme2 = (fcs(fh) || {}).colorScheme + ' / ' + (d.body ? (fcs(d.body) || {}).colorScheme : '-');
    fi.bg2 = fbg(fh) + ' / ' + fbg(d.body);
    // the largest light-painted boxes inside: what is actually white
    const light = [];
    d.querySelectorAll('body *').forEach((el) => {
      if (light.length > 40) return;
      const c = fcs(el); if (!c) return;
      const m = (c.backgroundColor || '').match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
      if (!m || (m[4] !== undefined && +m[4] < 0.3)) return;
      if ((+m[1] + +m[2] + +m[3]) / 3 < 150) return;
      const b = el.getBoundingClientRect();
      if (b.width * b.height < 4000) return;
      light.push({ el: tag(el), bg: c.backgroundColor, box: Math.round(b.width) + 'x' + Math.round(b.height) });
    });
    light.sort((a, b2) => (+b2.box.split('x')[0] * +b2.box.split('x')[1]) - (+a.box.split('x')[0] * +a.box.split('x')[1]));
    fi.light = light.slice(0, 8);
    out.frames.push(fi);
  });
  return JSON.stringify(out, null, 1);
}

function setupAppLinkSettings(sec) {
  const inApp = !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));
  const hint = inApp
    ? 'Copy a one-time link, open sc.holdonquietly.com in Safari, tap Sign in and paste it. It works once, within 10 minutes.'
    : 'The Home Screen app keeps its own sign-in. Copy a one-time link, open the app, tap Sign in and paste it. It works once, within 10 minutes.';
  sec.querySelector('.hoq-dc-label').textContent = 'Home Screen app';
  sec.querySelector('.hoq-rp').innerHTML =
    '<div class="hoq-rp-row hoq-rp-static">' +
      '<span><b>' + (inApp ? 'Sign in Safari too' : 'Sign in the Home Screen app') + '</b><em class="hoq-applink-state" style="white-space:normal;overflow:visible;text-overflow:clip;"></em></span>' +
      '<button class="hoq-pair-btn hoq-applink-btn" type="button">Copy link</button>' +
    '</div>' +
    '<div class="hoq-rp-row hoq-rp-static">' +
      '<span><b>Page details</b><em class="hoq-diag-state" style="white-space:normal;overflow:visible;text-overflow:clip;">For a bug report: how this page is built and coloured. No sign-in or personal info.</em></span>' +
      '<button class="hoq-pair-btn hoq-diag-btn" type="button">Copy</button>' +
    '</div>' +
    '<div class="hoq-rp-row hoq-rp-static">' +
      '<span><b>Phone beta</b><em class="hoq-beta-state" style="white-space:normal;overflow:visible;text-overflow:clip;"></em></span>' +
      '<button class="hoq-pair-btn hoq-beta-btn" type="button"></button>' +
    '</div>' +
    '<input class="hoq-beta-code" aria-label="Beta code" placeholder="Beta code" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" style="display:none;width:100%;box-sizing:border-box;margin:0 0 12px;' +
      'padding:9px 12px;border-radius:9px;border:1px solid rgba(255,255,255,0.14);background:rgba(255,255,255,0.05);color:#fff;font-size:16px;">' +
    '<input class="hoq-applink-box" readonly aria-label="Sign-in link" style="display:none;width:100%;box-sizing:border-box;margin:0 0 12px;' +
      'padding:9px 12px;border-radius:9px;border:1px solid rgba(255,255,255,0.14);background:rgba(255,255,255,0.05);color:#fff;font-size:16px;">';
  const state = sec.querySelector('.hoq-applink-state'), btn = sec.querySelector('.hoq-applink-btn'), box = sec.querySelector('.hoq-applink-box');
  state.textContent = hint;
  // Signed out there's no sign-in to hand across; the section stays for the rest.
  if (!hoqProxyLogin().o) btn.closest('.hoq-rp-row').remove();
  // Phone beta (proxy/hoq-proxy.conf): with the beta code's cookie, this phone
  // gets /hoq.js from the beta file, which starts by setting window.__hoqChannel.
  // A wrong code is a 404 from the server; Turn off clears the cookie.
  const betaBtn = sec.querySelector('.hoq-beta-btn'), betaState = sec.querySelector('.hoq-beta-state'), betaCode = sec.querySelector('.hoq-beta-code');
  const betaOn = /(?:^|;\s*)hoq_beta=[^;\s]/.test(document.cookie);
  betaBtn.textContent = betaOn ? 'Turn off' : 'Turn on';
  betaState.textContent = !betaOn
    ? 'For testers: new changes on this phone before everyone else. Needs the beta code.'
    : window.__hoqChannel === 'beta'
      ? 'On: this phone runs the test version' + (window.__hoqBetaBuilt ? ' from ' + window.__hoqBetaBuilt : '') + '. Turn it off to go back to the normal one.'
      : 'On, with nothing to test right now: this phone has the normal version.';
  const betaSet = (url) => fetch(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    .then((r) => { if (!r.ok) throw r.status; });
  const betaFail = (s) => { betaBtn.disabled = false; betaState.textContent = s === 404 ? 'That code isn’t right.' : 'Couldn’t reach the server. Try again.'; };
  betaBtn.addEventListener('click', () => {
    if (betaOn) {
      betaBtn.disabled = true;
      betaSet('/__hoq/beta/off').then(() => location.reload(), betaFail);
      return;
    }
    if (betaCode.style.display === 'none') {
      betaCode.style.display = 'block'; betaCode.focus();
      betaState.textContent = 'Type or paste the beta code, then tap Turn on.';
      return;
    }
    const code = betaCode.value.trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(code)) { betaState.textContent = 'That doesn’t look like a beta code.'; return; }
    betaBtn.disabled = true;
    betaSet('/__hoq/beta/' + code).then(() => location.reload(), betaFail);
  });
  betaCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') betaBtn.click(); });
  const diagBtn = sec.querySelector('.hoq-diag-btn'), diagState = sec.querySelector('.hoq-diag-state');
  diagBtn.addEventListener('click', () => {
    let txt = '';
    try { txt = hoqPageReport(); } catch (e) { txt = 'report failed: ' + (e && e.message); }
    const shown = () => { box.style.display = 'block'; box.value = txt; box.focus(); box.setSelectionRange(0, txt.length); diagState.textContent = 'Copy the text in the box (tap it, Select All, Copy) and paste it where you are reporting the bug.'; };
    try { navigator.clipboard.writeText(txt).then(() => { diagState.textContent = 'Copied. Paste it in the chat.'; }, shown); } catch (e) { shown(); }
  });
  let back = 0;
  const done = (text) => {
    btn.disabled = false; btn.textContent = 'Copy link';
    state.textContent = text;
    clearTimeout(back);
    back = setTimeout(() => { state.textContent = hint; }, 20000);
  };
  const make = () => {
    const c = hoqProxyLogin();
    if (!c.o) return Promise.reject('out');
    return fetch('/__hoq/pair', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ o: c.o, s: c.s }),
    }).then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((d) => {
        if (!d || !/^[A-Za-z0-9_-]{16,64}$/.test(d.id || '')) throw new Error('bad id');
        return location.origin + '/__hoq/pair/' + d.id;
      });
  };
  const failed = (s) => done(s === 'out' ? 'You’re not signed in here.'
    : s === 429 ? 'Too many sign-in links are waiting right now. Try again in a few minutes.'
      : 'Couldn’t make a link. Check your connection and try again.');
  const copied = () => { box.style.display = 'none'; done('Copied. Now open ' + (inApp ? 'Safari' : 'the Home Screen app') + ', tap Sign in and paste it. It works once, within 10 minutes.'); };
  // A link copied by hand when the clipboard says no.
  const manual = (link) => {
    box.style.display = 'block'; box.value = link; box.focus(); box.setSelectionRange(0, link.length);
    done('Copy the link in the box (tap it, Select All, Copy). It works once, within 10 minutes.');
  };
  btn.addEventListener('click', () => {
    btn.disabled = true; btn.textContent = 'Making…';
    const p = make();
    p.catch(failed);
    // Safari only copies during the tap itself: hand it the link as a promise
    // (ClipboardItem) so the wait for the server still counts as the tap.
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      let item;
      try { item = new ClipboardItem({ 'text/plain': p.then((l) => new Blob([l], { type: 'text/plain' })) }); } catch (e) { item = null; }
      if (item) {
        navigator.clipboard.write([item]).then(copied, () => p.then(manual, () => {}));
        return;
      }
    }
    p.then((l) => {
      try { navigator.clipboard.writeText(l).then(copied, () => manual(l)); } catch (e) { manual(l); }
    }, () => {});
  });
}

function setupPairSettings(sec) {
  let modal = document.getElementById('hoq-pair-modal');
  if (!modal) {
    const st = document.createElement('style');
    st.id = 'hoq-pair-css';
    st.textContent = `
      #hoq-pair-modal { position: fixed; inset: 0; z-index: 2147483300; display: flex; align-items: center;
        justify-content: center; background: rgba(0,0,0,0.55); backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px); font-family: Inter,-apple-system,Arial,sans-serif; }
      #hoq-pair-modal[hidden] { display: none !important; }
      #hoq-pair-modal .hoq-pair-card { position: relative; width: 340px; max-width: calc(100vw - 32px);
        box-sizing: border-box; padding: 24px 24px 20px; border-radius: 18px; text-align: center; color: #e7e7ed;
        background: rgba(16,16,20,0.82); border: 1px solid rgba(255,255,255,0.10);
        box-shadow: 0 24px 70px rgba(0,0,0,0.6);
        backdrop-filter: blur(24px) saturate(1.5); -webkit-backdrop-filter: blur(24px) saturate(1.5); }
      #hoq-pair-modal .hoq-pair-x { position: absolute; top: 10px; right: 10px; width: 28px; height: 28px;
        border: 0; border-radius: 50%; background: rgba(255,255,255,0.08); color: #c9c9d2;
        font-size: 16px; line-height: 1; cursor: pointer; }
      #hoq-pair-modal .hoq-pair-x:hover { background: rgba(255,255,255,0.16); color: #fff; }
      #hoq-pair-modal .hoq-pair-title { font-size: 17px; font-weight: 800; color: #fff; }
      #hoq-pair-modal .hoq-pair-sub { font-size: 12.5px; color: #9a9aa3; margin-top: 4px; }
      #hoq-pair-modal .hoq-pair-qr { width: 240px; height: 240px; margin: 18px auto 14px; border-radius: 14px;
        background: #fff; display: flex; align-items: center; justify-content: center; overflow: hidden; }
      #hoq-pair-modal .hoq-pair-qr img { width: 100%; height: 100%; display: block; image-rendering: pixelated; }
      #hoq-pair-modal .hoq-pair-qr.is-empty { background: rgba(255,255,255,0.05); }
      #hoq-pair-modal .hoq-pair-qr.is-empty img { display: none; }
      #hoq-pair-modal .hoq-pair-status { display: none; padding: 16px; font-size: 13px; color: #c9c9d2; }
      #hoq-pair-modal .hoq-pair-qr.is-empty .hoq-pair-status { display: block; }
      #hoq-pair-modal .hoq-pair-who { font-size: 13px; color: #c9c9d2; }
      #hoq-pair-modal .hoq-pair-who b { color: var(--sc-accent,#ff5500); }
      #hoq-pair-modal .hoq-pair-warn { margin-top: 10px; font-size: 11.5px; line-height: 1.45; color: #ffb4a8; }
      #hoq-pair-modal .hoq-pair-timer { margin-top: 8px; font-size: 11px; color: #7f7f8a; font-variant-numeric: tabular-nums; }
    `;
    (document.head || document.documentElement).appendChild(st);
    modal = document.createElement('div');
    modal.id = 'hoq-pair-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="hoq-pair-card">' +
        '<button class="hoq-pair-x" type="button" aria-label="Close">×</button>' +
        '<div class="hoq-pair-title">Log in on your phone</div>' +
        '<div class="hoq-pair-sub">On your phone, open sc.holdonquietly.com and tap Sign in → Scan the code.</div>' +
        '<div class="hoq-pair-qr is-empty"><img alt="Login code"><span class="hoq-pair-status"></span></div>' +
        '<div class="hoq-pair-who">Signs in as <b></b></div>' +
        '<div class="hoq-pair-warn">This code is your login. Anyone who scans it gets into your SoundCloud, so don’t screenshot or share it.</div>' +
        '<div class="hoq-pair-timer"></div>' +
      '</div>';
    document.body.appendChild(modal);
  }
  const box = modal.querySelector('.hoq-pair-qr');
  const img = box.querySelector('img');
  const status = box.querySelector('.hoq-pair-status');
  const timer = modal.querySelector('.hoq-pair-timer');
  let tick = null;
  const close = () => {
    modal.hidden = true;
    img.removeAttribute('src');          // the code is a login — don't leave it in the page
    box.classList.add('is-empty');
    clearInterval(tick); tick = null;
  };
  const warn = modal.querySelector('.hoq-pair-warn');
  const WARN_LONG = warn.textContent;
  window.__hoqPairQr = (src, err, once) => {
    if (modal.hidden) return;
    if (err || !src) { status.textContent = err || 'Couldn’t make the code.'; return; }
    // a one-time link (the usual): small code, dead after one scan or 10 minutes
    warn.textContent = once ? 'Works once, within 10 minutes. Until it’s used it signs into your SoundCloud, so don’t screenshot or share it.' : WARN_LONG;
    img.src = src;
    box.classList.remove('is-empty');
    let left = 60;
    timer.textContent = 'Hides in ' + left + 's';
    clearInterval(tick);
    tick = setInterval(() => { left -= 1; timer.textContent = 'Hides in ' + left + 's'; if (left <= 0) close(); }, 1000);
  };
  const linkBtn = sec.querySelector('.hoq-pair-linkbtn');
  const linkState = sec.querySelector('.hoq-pair-linkstate');
  const linkHint = linkState.textContent;
  window.__hoqPairLink = (link, err) => {
    linkBtn.disabled = false;
    linkBtn.textContent = 'Copy link';
    if (err || !link) { linkState.textContent = err || 'Couldn’t make a link.'; return; }
    navigator.clipboard.writeText(link).then(
      () => { linkState.textContent = 'Copied. Send it to yourself — it works once, within 10 minutes.'; },
      () => { linkState.textContent = 'Couldn’t copy it — try again.'; });
    setTimeout(() => { linkState.textContent = linkHint; }, 15000);
  };
  linkBtn.addEventListener('click', () => {
    linkBtn.disabled = true;
    linkBtn.textContent = 'Making…';
    scPost('pair:link');
  });
  sec.querySelector('.hoq-pair-btn').addEventListener('click', () => {
    modal.querySelector('.hoq-pair-who b').textContent = hoqMe().name || 'your account';
    status.textContent = 'Making your code…';
    timer.textContent = '';
    img.removeAttribute('src');
    box.classList.add('is-empty');
    modal.hidden = false;
    scPost('pair:qr');
  });
  if (!modal.dataset.bound) {
    modal.dataset.bound = '1';
    modal.querySelector('.hoq-pair-x').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    window.addEventListener('keydown', (e) => { if (!modal.hidden && e.key === 'Escape') close(); });
  }
}

// ---- Windows (the host's side is WinShell.cs) ----------------------------------
// What's on, for Windows' media controls (volume flyout, lock screen), the taskbar
// icon and the tray. On every change, on a jump in the song, and every 10 s while it
// plays; Windows moves the bar by itself in between.
const hoqOn = (k) => { try { return localStorage.getItem(k) === '1'; } catch (e) { return false; } };
const _win = { key: '', pos: 0, at: 0, rate: 1, paused: true };
function hoqWinTick() {
  if (!hoqHasHost()) return;
  const np = currentNowPlaying(), pr = playerProgress(), m = hoqMediaNow();
  const dur = (m && m.dur > 0 && m.dur) || pr.dur || 0;
  const pos = m && m.dur > 0 ? m.pos : pr.pos || 0;
  let rate = 1; try { rate = hoqFxState().speed || 1; } catch (e) {}
  let path = ''; try { const u = npPublicUrl('.playbackSoundBadge__titleLink'); path = u ? new URL(u).pathname : ''; } catch (e) {}
  const progress = hoqOn('hoqTaskProg'), lockPause = hoqOn('hoqLockPause'), remote = hoqOn('hoqRemote');
  const vol = Math.round(hoqVolume() * 100);
  const key = [np.title, np.artist, np.cover, path, pr.paused, Math.round(dur), rate, progress, lockPause, remote, vol].join('|');
  const t = Date.now(), should = _win.pos + (_win.paused ? 0 : (t - _win.at) / 1000 * _win.rate);
  if (key === _win.key && Math.abs(pos - should) < 1.6 && (pr.paused || t - _win.at < 10000)) return;
  Object.assign(_win, { key, pos, at: t, rate, paused: pr.paused });
  scPost('media:' + JSON.stringify({ title: np.title, artist: np.artist, cover: np.cover, path, pos, dur, rate, paused: pr.paused, progress, lockPause, remote, vol }));
}
// The app's volume, wherever it's changed from, with the slider following.
function hoqSetVolume(v) {
  v = Math.min(1, Math.max(0, v));
  if (window.__scSetVolume) window.__scSetVolume(v);
  const main = document.querySelector('.hoq-vol');
  if (main) {
    main.value = String(Math.round(v * 100)); updateVolFill(main);
    const pct = main.parentElement && main.parentElement.querySelector('.hoq-vol-pct');
    if (pct) pct.textContent = main.value + '%';
  }
}
const hoqVolume = () => (window.__scGetVolume ? window.__scGetVolume() : 1);
// The player bar's own Like. A Go+ song on our own player isn't in that bar.
const hoqBarLike = () => (hoqYtSolo() ? null : document.querySelector('.playbackSoundBadge__like'));
const hoqBarLiked = (b) => !!b && b.classList.contains('sc-button-selected');
// From the taskbar menu, the tray, and your own shortcuts.
window.__hoqCmd = function (c) {
  try {
    c = String(c);
    if (c === 'playpause' || c === 'next' || c === 'prev') window.__hoqMedia(c);
    // from the phone remote: play or pause, whatever it is now (two taps can't cancel out)
    else if (c === 'play' || c === 'pause') { const p = (hoqMediaNow() || {}).playing; if (!!p !== (c === 'play')) window.__hoqMedia('playpause'); }
    else if (c.startsWith('seek:')) hoqSeek(Math.max(0, +c.slice(5) || 0));
    else if (c.startsWith('vol:')) hoqSetVolume((+c.slice(4) || 0) / 100);
    else if (c === 'volup' || c === 'voldown') hoqSetVolume(hoqVolume() + (c === 'volup' ? 0.05 : -0.05));
    else if (c === 'like' || c === 'like:say') {
      const b = hoqBarLike();
      if (!b) return;
      // one like at a time: presses close together (a shortcut, an Alt code) flipped it
      // on and off faster than SoundCloud takes it, and every take-back failed
      if (Date.now() - (window.__hoqLikeAt || 0) < 1500) return;
      window.__hoqLikeAt = Date.now();
      const was = hoqBarLiked(b);
      b.click();
      if (c === 'like:say') setTimeout(() => { const now = hoqBarLiked(hoqBarLike()); if (now !== was) scPost('like:said:' + (now ? '1' : '0')); }, 450);
    } else if (c === 'mini') { const b = document.getElementById('hoq-mini-btn'); if (b) b.click(); }
    else if (c === 'likes') {
      if (document.documentElement.classList.contains('hoq-mini') && window.__hoqExitMini) window.__hoqExitMini();
      if (document.documentElement.classList.contains('hoq-tab')) closeDiscord();
      hoqSoftNav('/you/likes');
    } else if (c === 'jam') {
      if (document.documentElement.classList.contains('hoq-mini') && window.__hoqExitMini) window.__hoqExitMini();
      if (!document.documentElement.classList.contains('hoq-tab')) toggleDiscord();
      const b = document.querySelector('#hoq-discord .hoq-subtab[data-pane="social"]'); if (b) b.click();
      if (!hoqJamSess()) hoqJamStart();
    }
  } catch (e) {}
  setTimeout(() => { try { hoqWinTick(); } catch (e) {} }, 120);
};
// for the tray menu, asked as it opens
window.__hoqWinState = function () {
  const b = hoqBarLike();
  let accent = ''; try { accent = getComputedStyle(document.documentElement).getPropertyValue('--sc-accent').trim(); } catch (e) {}
  return JSON.stringify({ canLike: !!b, liked: hoqBarLiked(b), vol: Math.round(hoqVolume() * 100), accent });
};
// The page is back after the browser crashed: the song that was on, from where it was.
window.__hoqRecover = function (path, pos) {
  if (!/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(String(path || ''))) return;
  setTimeout(() => { if (!window.__hoqMediaEl || window.__hoqMediaEl.paused) hoqPfOpenAndPlay(path, Math.max(0, (+pos || 0) - 2)); }, 1500);
};

// Headphones gone: pause. The output that was in use (the one picked in the header, or
// Windows' default) isn't there any more. Only a device that really leaves counts;
// Windows switching to one you just plugged in doesn't.
let _outs = null;
const hoqOutputs = () => navigator.mediaDevices.enumerateDevices().then((ds) => {
  const all = ds.filter((d) => d.kind === 'audiooutput');
  const real = all.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
  const def = all.find((d) => d.deviceId === 'default');
  const now = (window.__hoqSinkId && real.find((d) => d.deviceId === window.__hoqSinkId)) ||
    (def && real.find((d) => d.groupId === def.groupId && def.label.endsWith(d.label))) || (def && real.find((d) => d.groupId === def.groupId)) || null;
  return { ids: new Set(real.map((d) => d.deviceId)), used: now ? now.deviceId : '' };
});
function hoqWatchOutputs() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const look = () => hoqOutputs().then((o) => {
    const was = _outs; _outs = o;
    if (was && was.used && !o.ids.has(was.used) && o.ids.size && hoqOn('hoqUnplug') && !playerProgress().paused) window.__hoqMedia('pause');
  }).catch(() => {});
  look();
  navigator.mediaDevices.addEventListener('devicechange', look);
  setInterval(look, 60000);   // the output in use can change without the list changing
}
function hoqWinStart() {
  if (!hoqHasHost() || window.top !== window) return;
  setInterval(() => { try { hoqWinTick(); } catch (e) {} }, 500);
  setTimeout(() => { try { hoqWatchOutputs(); } catch (e) {} }, 4000);
}

// Settings → Windows. Starting with Windows and the shortcuts live in the host (they're
// this PC's); the rest are switches here.
const HOQ_KEY_NAMES = [['playpause', 'Play / pause'], ['next', 'Next song'], ['prev', 'Previous song'], ['like', 'Like this song'], ['mini', 'Compact player'], ['showhide', 'Show / hide app'], ['volup', 'Volume up'], ['voldown', 'Volume down']];
// the preset: the number pad as a remote (WinShell.cs, NumpadPreset)
const HOQ_KEY_NUMPAD = { playpause: 5, next: 6, prev: 4, like: 0, mini: 3, showhide: 9, volup: 8, voldown: 2 };
function hoqKeyLabel(e) {
  const c = e.code || '';
  const k = /^Key[A-Z]$/.test(c) ? c.slice(3) : /^Digit\d$/.test(c) ? c.slice(5) : /^F\d{1,2}$/.test(c) ? c : /^Numpad/.test(c) ? 'Num ' + c.slice(6)
    : ({ ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Space: 'Space' })[c] || (e.key && e.key.length === 1 ? e.key.toUpperCase() : e.key || c);
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Win', k].filter(Boolean).join(' + ');
}
function setupWinSettings(sec) {
  sec.querySelectorAll('input[data-k]').forEach((sw) => {
    sw.checked = hoqOn(sw.dataset.k);
    sw.addEventListener('change', () => { try { localStorage.setItem(sw.dataset.k, sw.checked ? '1' : '0'); } catch (e) {} try { hoqWinTick(); } catch (e) {} });
  });
  const up = sec.querySelector('[data-sys="startup"]'), on = sec.querySelector('[data-sys="keys"]'), box = sec.querySelector('.hoq-keys');
  up.addEventListener('change', () => scPost('sys:startup:' + (up.checked ? '1' : '0')));
  on.addEventListener('change', () => { box.hidden = !on.checked; scPost('sys:keys:' + (on.checked ? '1' : '0')); });
  let st = { keys: {} }, rec = '', note = '', sure = false;
  const draw = () => {
    box.innerHTML = HOQ_KEY_NAMES.map(([a, n]) => {
      const k = st.keys[a];
      const cls = rec === a ? 'is-rec' : k ? (k.ok ? 'is-set' : 'is-bad') : '';
      const txt = rec === a ? 'Press the keys…' : k ? k.label : 'Set';
      return '<div class="hoq-key"><span>' + n + '</span><button type="button" data-set="' + a + '" class="' + cls + '"' + (k && !k.ok ? ' title="Windows or another app already uses these keys"' : '') + '>' + hoqEsc(txt) + '</button>' +
        (k && rec !== a ? '<button type="button" class="hoq-key-x" data-clear="' + a + '" title="Remove" aria-label="Remove">×</button>' : '') + '</div>';
    }).join('') + preset() + '<p>' + hoqEsc(note || (Object.values(st.keys).some((k) => !k.ok) ? 'The ones in red are already used by Windows or another app. Pick other keys for them.' : 'Use Ctrl, Alt or the Windows key with another key, or a function key by itself. Esc cancels.')) + '</p>';
  };
  // Offered until it's what you have. With keys of your own set, it asks before replacing them.
  function preset() {
    if (HOQ_KEY_NAMES.every(([a]) => st.keys[a] && st.keys[a].label === 'Alt + Num ' + HOQ_KEY_NUMPAD[a])) return '';
    return '<div class="hoq-key-pre"><button type="button" data-preset="numpad"' + (sure ? ' class="is-rec"' : '') + '>' + (sure ? 'Replace my keys?' : 'Use the number pad') + '</button>' +
      '<span>Hold Alt and the number pad is a remote: 5 plays, 4 and 6 go back and on, 8 and 2 are the volume, 0 likes, 3 is the compact player, 9 shows or hides the app. Num Lock has to be on.</span></div>';
  }
  const stop = () => { if (!rec) return; rec = ''; window.removeEventListener('keydown', key, true); scPost('sys:keys:capture:0'); draw(); };
  const key = (e) => {
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.key === 'Escape') { note = ''; stop(); return; }
    if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(e.key)) return;   // the rest is still coming
    const f = /^F\d{1,2}$/.test(e.code);
    if (!(e.ctrlKey || e.altKey || e.metaKey || f)) { note = 'Add Ctrl or Alt: a key by itself would stop working everywhere else.'; draw(); return; }
    const a = rec; note = ''; rec = '';
    window.removeEventListener('keydown', key, true);
    scPost('sys:keys:set:' + JSON.stringify({ a, vk: e.keyCode, mods: (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.metaKey ? 8 : 0), label: hoqKeyLabel(e) }));
  };
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.preset) {
      stop();
      if (!sure && Object.keys(st.keys).length) { sure = true; draw(); setTimeout(() => { if (sure) { sure = false; if (!rec) draw(); } }, 5000); return; }
      sure = false; scPost('sys:keys:preset:numpad'); return;
    }
    sure = false;
    if (b.dataset.clear) { scPost('sys:keys:clear:' + b.dataset.clear); return; }
    if (rec === b.dataset.set) { stop(); return; }
    if (!rec) { window.addEventListener('keydown', key, true); scPost('sys:keys:capture:1'); }
    rec = b.dataset.set; note = ''; draw();
  });
  window.addEventListener('blur', stop);
  window.__hoqSys = (x) => { st = x && x.keys ? x : { keys: {} }; up.checked = !!st.startup; on.checked = !!st.keysOn; box.hidden = !st.keysOn; if (!rec) draw(); };
  draw();
  scPost('sys:get');
}

// Push now-playing to the C# host (Discord Rich Presence + friends backend).
let _lastRpc = '';
function rpcTick() {
  const np = currentNowPlaying();
  const pr = playerProgress();
  const rp = rpPrefs();
  const url = npPublicUrl('.playbackSoundBadge__titleLink');
  const jam = hoqJamAdvert();
  // how many are in it (Discord's own Join shows it as the party's size)
  const jamSize = jam && _jam && Array.isArray(_jam.members) ? _jam.members.length : 1;
  const mix = hoqMixNow();   // the song inside a mix with a tracklist (Discord shows it, maybe scrobbled)
  const key = [np.title, url, pr.paused, Math.round(pr.pos / 8),
    rp.on, rp.status, rp.buttons, rp.pauseHide, rp.jamBtn, rp.joinNative, rp.toast, jam, jamSize, mix ? mix.i + '/' + mix.n + '/' + mix.scrobble : ''].join('|');
  if (key === _lastRpc) return;
  _lastRpc = key;
  const me = hoqMe(); // SoundCloud name/profile: the fallback when Discord isn't running
  scPost('rpc:' + JSON.stringify({
    id: myId(),
    name: localStorage.getItem('hoqDiscord') || '',
    scName: me.name === 'Someone' ? '' : me.name,
    sc: localStorage.getItem('hoqSC') || me.url || '',
    title: np.title, artist: np.artist, cover: np.cover,
    url, artistUrl: npPublicUrl('.playbackSoundBadge__lightLink'),
    pos: pr.pos, dur: pr.dur, paused: pr.paused, rate: (() => { try { return hoqFxState().speed; } catch (e) { return 1; } })(),
    rp, jam, jamSize, mix, ik: hoqInviteKey(),
  }));
  hoqNowPush(np.title, np.artist, url, np.cover, pr.paused);
}

// "Listening now" on the person's holdonquietly profile (Settings switch). Sent on
// a new song, then every 2 min while it plays (the profile drops it after 6 min
// without one), and taken down on pause.
let _nowSent = '', _nowAt = 0;
function hoqNowPush(title, artist, url, cover, paused) {
  if (!window.__hoqAccountUser || !hoqHasHost()) return;
  const playing = localStorage.getItem('hoqNowPublic') === '1' && !!title && !paused;
  const sig = playing ? title + '|' + url : 'off';
  if (sig === _nowSent && (sig === 'off' || Date.now() - _nowAt < 120000)) return;
  _nowSent = sig; _nowAt = Date.now();
  scPost('hoqacct:now:' + JSON.stringify(playing ? { title, artist, url: hoqSafeUrl(url), cover: hoqSafeUrl(cover) } : { playing: false }));
}

// ---------------------------------------------------------------------------
// "Share to Discord" — a floating button that posts the current track to a
// Discord webhook. The webhook URL is read HOST-SIDE from a local config file
// (%LocalAppData%\SoundCloudApp\webhook.txt), never embedded in the page/repo,
// and the POST is done by the C# host (Discord webhooks don't send CORS headers,
// so a page fetch would be blocked). Our own element → safe to build/mutate.
// ---------------------------------------------------------------------------
// Who is sharing: the display name set in the hub (falls back to the SoundCloud
// username), plus their SoundCloud avatar (a public sndcdn URL Discord can load).
// Pull an image URL from an element (inline style, computed bg, or <img> src).
function _bgUrl(el) {
  if (!el) return '';
  if (el.tagName === 'IMG') return el.getAttribute('src') || el.src || '';
  const raw = (el.getAttribute && el.getAttribute('style')) || '';
  let m = raw.match(/url\(["']?(.*?)["']?\)/);
  if (m && m[1]) return m[1];
  m = (getComputedStyle(el).backgroundImage || '').match(/url\(["']?(.*?)["']?\)/);
  return (m && m[1]) ? m[1] : '';
}

// Find the logged-in user's avatar in the header (SoundCloud changes classes, so
// try several selectors, then fall back to scanning the header for a SoundCloud
// avatar URL — those are public i*.sndcdn.com/avatars-... images Discord can load).
function findUserAvatar() {
  const btn = document.querySelector(
    '.header__userNavButton, .userNav__usernameButton, .header a[href="/you"], .header a[href^="/you/"], .header [class*="userNav" i]'
  );
  if (btn) {
    const inner = btn.querySelector('img, .sc-artwork, [style*="url("], .image__full, span');
    const u = _bgUrl(inner) || _bgUrl(btn);
    if (u) return u;
  }
  const header = document.querySelector('.header') || document.body;
  const img = header.querySelector('img[src*="avatars-"], img[src*="sndcdn"]');
  if (img) return img.getAttribute('src') || img.src || '';
  const els = header.querySelectorAll('.sc-artwork, [style*="avatars-"], [style*="url("]');
  for (const el of els) { const b = _bgUrl(el); if (/avatars-|sndcdn/i.test(b)) return b; }
  return '';
}

function senderInfo() {
  let name = (localStorage.getItem('hoqDiscord') || '').trim();
  let sc = (localStorage.getItem('hoqSC') || '').trim();
  if (!name && sc) name = sc.replace(/[/?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
  let avatar = findUserAvatar();
  // Bump SoundCloud thumbs to a crisp size (only when it's a recognizably sized URL).
  if (avatar && /(?:-|_)(?:t?\d+x\d+|badge|small|large|tiny|mini|original|crop)\.(?:jpe?g|png|webp|gif)/i.test(avatar)) {
    avatar = avatar.replace(/(?:-|_)(?:t?\d+x\d+|badge|small|large|tiny|mini|original|crop)\./i, '-t200x200.');
  }
  return { name, avatar };
}

// The current accent (cover-matched) as a Discord embed color int.
function accentInt() {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--sc-accent').trim();
  const m = v.match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (m) return (+m[1] << 16) + (+m[2] << 8) + (+m[3]);
  const h = v.match(/#([0-9a-f]{6})/i);
  return h ? parseInt(h[1], 16) : null;
}

function shareCurrentSong() {
  const np = currentNowPlaying();
  const h = hoqNowHref();
  const url = h ? (h.startsWith('http') ? h : location.origin + h) : '';
  const s = senderInfo();
  const dur = playerProgress().dur;
  const length = dur > 0 ? (Math.floor(dur / 60) + ':' + String(dur % 60).padStart(2, '0')) : '';
  return { title: np.title, artist: np.artist, cover: np.cover, url, name: s.name, avatar: s.avatar, color: accentInt(), length };
}

// One share per track: once shared, the button locks to a "Shared" state and
// only re-enables when the track changes. In-memory, so it also resets on app
// restart (page reload re-injects preload).
let _hoqLastShared = '';

function startShareButton() {
  if (document.getElementById('hoq-share')) return;
  if (!document.getElementById('hoq-share-style')) {
    const st = document.createElement('style');
    st.id = 'hoq-share-style';
    st.textContent =
      // Lives in the player bar's action cluster, styled like SoundCloud's own
      // icon buttons there. Hidden while unmounted so it can never float loose.
      '#hoq-share{display:none}' +
      '.playbackSoundBadge__actions #hoq-share{display:inline-flex;align-items:center;justify-content:center;' +
      'width:30px;height:30px;margin-left:10px;padding:0;background:none;border:0;' +
      'border-radius:7px;cursor:pointer;color:#fff;flex:0 0 auto;' +
      'transition:color .15s ease,background .15s ease}' +
      '.playbackSoundBadge__actions #hoq-share:hover{color:var(--sc-accent,#ff5500);background:rgba(255,255,255,0.09)}' +
      '.playbackSoundBadge__actions #hoq-share svg{width:16px;height:16px;flex:0 0 auto}' +
      // The label becomes the tooltip once we're icon-only.
      '.playbackSoundBadge__actions #hoq-share span{display:none}' +
      '.playbackSoundBadge__actions #hoq-share.done{color:var(--sc-accent,#ff5500);cursor:default}' +
      '.playbackSoundBadge__actions #hoq-share.done:hover{background:none}';
    document.head.appendChild(st);
  }
  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  const btn = document.createElement('button');
  btn.id = 'hoq-share';

  // Unique-per-track key: the track link, else title|artist.
  const songKey = () => {
    const h = hoqNowHref();
    if (h) return h;
    const np = currentNowPlaying();
    return np.title ? (np.title + '|' + np.artist) : '';
  };
  // Paint the button for the current track's shared state (skips while a
  // transient message like "Nothing playing" is showing). Writes only when the
  // state flips: rewriting it every second kept the page's mutation observer,
  // and so removeClutter's full-page scan, busy for the whole session.
  let painted = '';
  const paint = (html) => { if (html !== painted) { painted = html; btn.innerHTML = html; } };
  const refresh = () => {
    if (btn.dataset.msg) return;
    const k = songKey(), shared = !!(k && k === _hoqLastShared);
    btn.classList.toggle('done', shared);
    paint((shared ? CHECK : ICON) + '<span>' + (shared ? 'Shared' : 'Share to Discord') + '</span>');
  };
  const flash = (txt) => {
    btn.dataset.msg = '1';
    paint(ICON + '<span>' + txt + '</span>');
    setTimeout(() => { delete btn.dataset.msg; refresh(); }, 1600);
  };

  btn.onclick = () => {
    const k = songKey();
    if (!k) { flash('Nothing playing'); return; }
    if (k === _hoqLastShared) return; // already shared this track — locked until it changes / restart
    const payload = shareCurrentSong();
    scPost('DBG share name=' + (payload.name || '(none)') + ' avatar=' + (payload.avatar || '(none)'));
    scPost('webhook:' + JSON.stringify(payload));
    _hoqLastShared = k;
    refresh(); // lock to "Shared" until the track changes
  };

  document.body.appendChild(btn);
  refresh();
  // Re-enables automatically when a new track starts. One timer for whichever
  // copy is current: mountDiscordActions rebuilds the button when React takes
  // the player bar with it, and each rebuild used to leave its old timer running.
  clearInterval(window.__hoqShareIv);
  window.__hoqShareIv = setInterval(refresh, 1000);
}

// "Play in Discord" — same payload as Share, but flagged so the host marks
// it as a play request. Sits above the Share button and shares its styling.
let _hoqLastQueued = '';
let _hoqLastRowBtn = null;   // the per-row queue button last clicked, so a failure can undo it

// The host answers every play request. Both buttons flip to "Queued" the moment
// they're clicked, so a request that never reached Discord (no webhook, Discord
// refused it) used to look like it worked — and the one-per-track lock then
// blocked a retry. A failure undoes the optimistic state and shows it in red.
window.__hoqPlayResult = function (ok, reason) {
  const row = _hoqLastRowBtn;
  _hoqLastRowBtn = null;
  if (ok) return;
  _hoqLastQueued = '';   // let the same track be tried again
  const msg = "Didn't send: " + reason;
  if (row) {
    row.classList.remove('done');
    row.classList.add('fail');
    row.innerHTML = HOQ_Q_PLAY;
    row.title = msg;
    setTimeout(() => { row.classList.remove('fail'); row.title = 'Play in Discord'; }, 4000);
  }
  const bar = document.getElementById('hoq-playbtn');
  if (bar) {
    bar.classList.add('fail');
    if (bar._hoqFlash) bar._hoqFlash(msg);
    setTimeout(() => bar.classList.remove('fail'), 4000);
  }
};

// ---------------------------------------------------------------------------
// Queue ANY track, not just the one playing. The bot resolves from the URL, so
// title/artist/cover here only decide what the embed shows.
// ---------------------------------------------------------------------------
// Discord mark + a label that slides out on hover, so it can't be mistaken for
// SoundCloud's own play button.
const HOQ_Q_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.74 19.74 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.292a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg><span>Play in Discord</span>';
const HOQ_Q_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" ' +
  'stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg><span>Queued</span>';

// One small icon set for the Social panel and the Library extras, so buttons say
// what they do with a picture as well as a word (no ＋ / ♪ / × text glyphs).
const HOQ_IC_FILL = {
  discord: (HOQ_Q_PLAY.match(/<path d="[^"]*"\/>/) || [''])[0],
  play: '<path d="M8 5.7v12.6c0 .8.9 1.3 1.6.9l9.9-6.3c.6-.4.6-1.4 0-1.8L9.6 4.8C8.9 4.4 8 4.9 8 5.7z"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.5"/>',
  more: '<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>',
};
const HOQ_IC_LINE = {
  link: '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>',
  headphones: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>',
  repost: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
  comment: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  plays: '<path d="M8 5v14l11-7z"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z"/><circle cx="7" cy="7" r="1.4"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  leave: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  skip: '<path d="M5 4l10 8-10 8z"/><path d="M19 5v14"/>',
  shuffle: '<path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>',
  queue: '<path d="M3 6h13M3 12h13M3 18h8M18 14v8M14 18h8"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6M10 14 21 3"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  swap: '<path d="M17 3l4 4-4 4"/><path d="M21 7H9a4 4 0 0 0-4 4"/><path d="M7 21l-4-4 4-4"/><path d="M3 17h12a4 4 0 0 0 4-4"/>',
  trash: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
  sparkle: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  prev: '<path d="M19 20 9 12l10-8z"/><path d="M5 19V5"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19.1 4.9a10 10 0 0 1 0 14.2M4.9 19.1a10 10 0 0 1 0-14.2"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  crown: '<path d="M2 18 4 7l5 5 3-7 3 7 5-5 2 11z"/><path d="M4 21h16"/>',
  listplus: '<path d="M3 6h12M3 12h12M3 18h8M18 15v6M15 18h6"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  youtube: '<rect x="2" y="5" width="20" height="14" rx="4"/><path d="m10 9 5 3-5 3z"/>',
};
function hoqIc(name) {
  if (HOQ_IC_FILL[name]) return '<svg class="hoq-ic" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' + HOQ_IC_FILL[name] + '</svg>';
  return '<svg class="hoq-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (HOQ_IC_LINE[name] || '') + '</svg>';
}
// 1234 → "1.2K", 3400000 → "3.4M"
function hoqNum(n) {
  n = +n || 0;
  if (n < 1000) return String(n);
  const [d, s] = n < 1e6 ? [1e3, 'K'] : n < 1e9 ? [1e6, 'M'] : [1e9, 'B'];
  const v = n / d;
  return (v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)) + s;
}
const hoqClock = (n) => { n = Math.max(0, Math.floor(+n || 0)); return (n >= 3600 ? Math.floor(n / 3600) + ':' + String(Math.floor(n % 3600 / 60)).padStart(2, '0') : Math.floor(n / 60)) + ':' + String(n % 60).padStart(2, '0'); };

// A track permalink is exactly /<user>/<track> — two segments, no reserved first
// segment, and not a /sets/ playlist.
// A link's own words: no badge (a Verified badge's SVG has a <title> that reads
// "Verified"), whitespace collapsed (SoundCloud's markup is full of newlines).
function hoqLinkText(el) {
  if (!el) return '';
  let n = el;
  const BADGE = 'svg, .verifiedBadge, [class*="erifiedBadge"]';
  if (el.querySelector && el.querySelector(BADGE)) { n = el.cloneNode(true); n.querySelectorAll(BADGE).forEach((x) => x.remove()); }
  return (n.textContent || '').replace(/\s+/g, ' ').trim();
}

function trackLinkInfo(link) {
  if (!link || !link.getAttribute) return null;
  let href = link.getAttribute('href') || '';
  if (!href) return null;
  if (!href.startsWith('http')) href = location.origin + href;
  let u;
  try { u = new URL(href); } catch (e) { return null; }
  if (!/(^|\.)soundcloud\.com$/i.test(u.hostname)) return null;
  const seg = u.pathname.split('/').filter(Boolean);
  if (seg.length !== 2 || NOT_A_TRACK.test(seg[0]) || seg[1] === 'sets') return null;
  const row = link.closest && link.closest(
    '[role="listitem"], .soundBadge, .trackItem, .soundList__item, .compactTrackListItem, li');
  const title = hoqLinkText(link) || seg[1].replace(/-/g, ' ');
  let artist = seg[0], cover = '';
  if (row) {
    // The uploader link in the same row is the one with a single path segment.
    const prof = [...row.querySelectorAll('a[href]')].find((a) => {
      // Parse it — these hrefs are absolute on the new page, so splitting the raw
      // attribute counted "https:" and the host as path segments.
      let h = a.getAttribute('href') || '';
      if (!h) return false;
      if (!h.startsWith('http')) h = location.origin + h;
      let pu;
      try { pu = new URL(h); } catch (e) { return false; }
      const p = pu.pathname.split('/').filter(Boolean);
      return p.length === 1 && !NOT_A_TRACK.test(p[0]);
    });
    if (prof && hoqLinkText(prof)) artist = hoqLinkText(prof);
    const img = row.querySelector('img[src*="sndcdn"]');
    if (img && img.src) cover = img.src.replace(/-t\d+x\d+\./, '-t500x500.');
  }
  return { url: u.origin + u.pathname, title: title.slice(0, 140), artist, cover };
}

// The track this PAGE is about. When you're looking at a song you aren't playing,
// that's the one "Play in Discord" should queue.
function pageTrackInfo() {
  const seg = location.pathname.split('/').filter(Boolean);
  if (seg.length !== 2 || NOT_A_TRACK.test(seg[0]) || seg[1] === 'sets') return null;
  let title = '', artist = '';
  for (const f of document.querySelectorAll('iframe')) {     // new webi V2 page
    let d = null;
    try { d = f.contentDocument; } catch (e) { continue; }
    if (!d) continue;
    const h = d.querySelector('section[aria-label="Track header"] h1');
    if (!h) continue;
    title = hoqLinkText(h);
    const a = d.querySelector('section[aria-label="Track header"] a[href$="/' + seg[0] + '"]');
    if (a) artist = hoqLinkText(a);
    break;
  }
  if (!title) {                                               // legacy page
    // The title's own span: the whole .fullHero__title also holds the uploader
    // and its Verified badge, and "Add this page's track" queued all of that.
    const h = document.querySelector('.fullHero__title .soundTitle__title') || document.querySelector('.soundTitle__title, .fullHero__title');
    if (h) title = hoqLinkText(h);
    const a = document.querySelector('.fullHero__title .soundTitle__username, .soundTitle__username, .fullHero__uploader a');
    if (a) artist = hoqLinkText(a);
  }
  if (!title) return null;
  return {
    url: location.origin + '/' + seg[0] + '/' + seg[1],
    title: title.slice(0, 140),
    artist: artist || seg[0],
    cover: pageCoverUrl() || '',
  };
}

function queueTrack(info) {
  if (!info || !info.url) return false;
  const s = senderInfo();
  scPost('playreq:' + JSON.stringify({
    title: info.title, artist: info.artist, cover: info.cover, url: info.url,
    name: s.name, avatar: s.avatar, color: accentInt(), length: '',
  }));
  return true;
}

// Drop a hover-reveal queue button on every track row, in whichever document we
// are handed — the new track page's related tracks live in the webi iframe, the
// feed/search/legacy rows live in the top frame.
// Track rows that get the per-row buttons. Search results are their own kind
// (.searchItem__trackItem): left out, they never had a Play in Discord button.
const HOQ_TRACK_ROWS = '[role="listitem"], .soundBadge, .trackItem, .soundList__item, .compactTrackListItem, .searchItem__trackItem';
function addQueueButtons(d) {
  let rows;
  try { rows = d.querySelectorAll(HOQ_TRACK_ROWS); } catch (e) { return; }
  rows.forEach((row) => {
    if (row.querySelector('.hoq-q')) return;
    if (row.closest('.modal')) return;   // a song in a dialog has its own button there (Add to playlist): ours sat on it
    let info = null;
    for (const a of row.querySelectorAll('a[href]')) {
      info = trackLinkInfo(a);
      if (info) break;
    }
    if (!info) return;
    const b = d.createElement('button');
    // In the tile's own action row (like / repost / share / … ) as one more of
    // SoundCloud's icon buttons, so it never sits over the title or date. Rows
    // without that toolbar get the small floating version.
    const group = row.querySelector('.soundActions .sc-button-group');
    b.className = group ? 'hoq-q hoq-q-in sc-button sc-button-secondary sc-button-small sc-button-icon sc-button-responsive' : 'hoq-q';
    b.type = 'button';
    b.title = 'Play in Discord';
    b.innerHTML = HOQ_Q_PLAY;
    if (group) {
      b.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        if (b.classList.contains('done')) return;
        if (queueTrack(info)) { b.classList.add('done'); b.innerHTML = HOQ_Q_CHECK; b.title = 'Queued in Discord'; _hoqLastRowBtn = b; }
      });
      group.insertBefore(b, group.querySelector('.sc-button-more') || null);
      return;
    }
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();   // don't let the row navigate / start playback
      if (b.classList.contains('done')) return;
      if (queueTrack(info)) { b.classList.add('done'); b.innerHTML = HOQ_Q_CHECK; b.title = 'Queued'; _hoqLastRowBtn = b; }
    });
    try { if (d.defaultView.getComputedStyle(row).position === 'static') row.style.position = 'relative'; } catch (e) {}
    row.appendChild(b);
  });
}

// ---- Tiles (Library grid, Discover) ----
// SoundCloud puts like / follow / more on the cover, over the picture, on hover.
// Those go, and a small row under the title does more: like, add to Next up, add
// to playlist, play in Discord, more. The buttons drive SoundCloud's own (like, and
// the items of its More menu), so what they do is what SoundCloud does. PC only:
// the phone has its own tiles.
function addTileActions(d) {
  if (document.documentElement.classList.contains('hoq-mobile') || !hoqHasHost()) return;
  let tiles;
  try { tiles = d.querySelectorAll('.playableTile'); } catch (e) { return; }
  if (!document.getElementById('hoq-ta-style')) {
    const st = document.createElement('style');
    st.id = 'hoq-ta-style';
    st.textContent =
      '.playableTile.hoq-ta-on .playableTile__actions{opacity:0!important;pointer-events:none!important}' +
      '.hoq-ta{display:flex;align-items:center;gap:2px;margin:5px 0 0 -5px}' +
      '.hoq-ta-b{width:26px;height:26px;display:grid;place-items:center;padding:0;border:0;border-radius:6px;background:transparent;color:#9b9ba3;cursor:pointer;' +
      'transition:background .12s ease,color .12s ease}' +
      '.hoq-ta-b:hover{background:rgba(255,255,255,0.09);color:#fff}' +
      '.hoq-ta-b svg{width:15px;height:15px}' +
      '.hoq-ta-b.is-on{color:var(--sc-accent,#ff5500)}.hoq-ta-b.is-on svg{fill:currentColor}' +
      '.hoq-ta-b.is-done{color:#7fd99b}.hoq-ta-b.is-fail{color:#e5484d}';
    document.head.appendChild(st);
  }
  tiles.forEach((t) => {
    if (t.querySelector('.hoq-ta')) { hoqTileSync(t); return; }
    const desc = t.querySelector('.playableTile__description');
    if (!desc || !t.querySelector('.playableTile__actions .sc-button-more')) return;
    let info = null;
    for (const a of t.querySelectorAll('a[href]')) { info = trackLinkInfo(a); if (info) break; }
    const row = d.createElement('div');
    row.className = 'hoq-ta';
    const b = (cls, ic, title) => '<button type="button" class="hoq-ta-b ' + cls + '" title="' + title + '">' + hoqIc(ic) + '</button>';
    row.innerHTML = (t.querySelector('.playableTile__actions .sc-button-like') ? b('hoq-ta-like', 'heart', 'Like') : '') +
      b('hoq-ta-next', 'queue', 'Add to Next up') + (info ? b('hoq-ta-set', 'list', 'Add to playlist') : '') +
      (info ? b('hoq-ta-dc', 'discord', 'Play in Discord') : '') + b('hoq-ta-more', 'more', 'More');
    desc.appendChild(row);
    t.classList.add('hoq-ta-on');
    const flash = (btn, ok, title) => {
      btn.classList.add(ok ? 'is-done' : 'is-fail');
      const was = btn.title; btn.title = title;
      setTimeout(() => { btn.classList.remove('is-done', 'is-fail'); btn.title = was; }, 1600);
    };
    row.addEventListener('click', async (e) => {
      const btn = e.target.closest('.hoq-ta-b');
      if (!btn) return;
      e.preventDefault(); e.stopPropagation();
      const their = (sel) => t.querySelector('.playableTile__actions ' + sel);
      if (btn.classList.contains('hoq-ta-like')) { const l = their('.sc-button-like'); if (l) { l.click(); setTimeout(() => hoqTileSync(t), 300); } }
      else if (btn.classList.contains('hoq-ta-next')) flash(btn, await hoqTileMenu(t, '.addToNextUp, .sc-button-queue'), 'Added to Next up');
      else if (btn.classList.contains('hoq-ta-set')) { if (!await hoqTileMenu(t, '.sc-button-addtoset')) flash(btn, false, 'Sign in to add to a playlist'); }
      else if (btn.classList.contains('hoq-ta-dc')) { if (info && queueTrack(info)) flash(btn, true, 'Queued in Discord'); }
      else if (btn.classList.contains('hoq-ta-more')) { const m = their('.sc-button-more'); if (m) m.click(); }
    });
    hoqTileSync(t);
  });
}
// Our heart follows SoundCloud's.
function hoqTileSync(t) {
  const theirs = t.querySelector('.playableTile__actions .sc-button-like'), ours = t.querySelector('.hoq-ta-like');
  if (theirs && ours) {
    const on = theirs.classList.contains('sc-button-selected');
    ours.classList.toggle('is-on', on);
    ours.title = on ? 'Liked' : 'Like';
  }
}
// Open the tile's More menu and press one of its items. false when it isn't there
// (the menu is closed again).
async function hoqTileMenu(t, sel) {
  const more = t.querySelector('.playableTile__actions .sc-button-more');
  if (!more) return false;
  more.click();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const menu = document.querySelector('.dropdownMenu');
    const item = menu && menu.querySelector(sel);
    if (item) { item.click(); setTimeout(() => { if (document.querySelector('.dropdownMenu')) document.body.click(); }, 60); return true; }
  }
  document.body.click();
  return false;
}

// ---- Library extras (PC) ----
// A "Friends' likes" tab in the Library, and Play all / Shuffle over Likes.
function hoqLibraryExtras() {
  if (window.top !== window || document.documentElement.classList.contains('hoq-mobile') || !hoqHasHost()) return;
  hoqFlTab();
  if (document.getElementById('hoq-fl')) hoqFlSync();
  hoqLikesTools();
}

// Likes: play the list from the top, or shuffled. SoundCloud plays on through the
// list it was started from, so pressing the first song's play is "play all".
function hoqLikesTools() {
  // Likes only (Overview has these headings too, over Recently played and the rest)
  if (!/\/likes\/?$/.test(location.pathname)) return;
  const top = document.querySelector('.collectionSection__top');
  if (!top || top.querySelector('.hoq-lt')) return;
  const head = top.querySelector('.collectionSection__subHeading');
  if (!head) return;
  if (!document.getElementById('hoq-lt-style')) {
    const st = document.createElement('style');
    st.id = 'hoq-lt-style';
    st.textContent = '.hoq-lt{display:inline-flex;gap:8px;margin-left:16px;flex:none}' +
      // the View switch's look (.listDisplayToggle__options): Shuffle as its plain button, Play all as the selected one
      '.hoq-lt-b{display:inline-flex;align-items:center;gap:7px;height:32px;box-sizing:border-box;padding:0 13px;border:1px solid rgba(255,255,255,0.1);border-radius:9px;cursor:pointer;' +
      'font-family:inherit;font-size:13px;font-weight:600;line-height:1;background:transparent;color:#b7b7ba;transition:background .12s ease,border-color .12s ease,color .12s ease}' +
      '.hoq-lt-b:hover{background:rgba(255,255,255,0.06);color:#fff}.hoq-lt-b svg{width:15px;height:15px}' +
      '.hoq-lt-b.is-main{background:color-mix(in srgb,var(--sc-accent,#ff5500) 18%,transparent);border-color:color-mix(in srgb,var(--sc-accent,#ff5500) 45%,transparent);' +
      'color:color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff);box-shadow:0 0 12px color-mix(in srgb,var(--sc-accent,#ff5500) 32%,transparent)}' +
      '.hoq-lt-b.is-main:hover{background:color-mix(in srgb,var(--sc-accent,#ff5500) 28%,transparent);color:#fff}';
    document.head.appendChild(st);
  }
  const box = document.createElement('div');
  box.className = 'hoq-lt';
  box.innerHTML = '<button type="button" class="hoq-lt-b is-main" data-a="play">' + hoqIc('play') + '<span>Play all</span></button>' +
    '<button type="button" class="hoq-lt-b" data-a="shuffle">' + hoqIc('shuffle') + '<span>Shuffle</span></button>' +
    '<button type="button" class="hoq-lt-b" data-a="forgot" title="Shuffle your likes, the ones you haven’t played in months first">' + hoqIc('history') + '<span>Forgotten</span></button>' +
    '<button type="button" class="hoq-lt-b" data-a="dead" title="Liked songs that went Go+ only, aren’t in your country, or are gone from SoundCloud">' + hoqIc('alert') + '<span>Dead songs</span></button>';
  head.after(box);
  setTimeout(hoqDeadQuiet, 4000);   // once a day: notice likes that disappear
  box.addEventListener('click', async (e) => {
    const b = e.target.closest('.hoq-lt-b');
    if (!b) return;
    if (b.dataset.a === 'forgot') return hoqBusy(b, 'Finding…', hoqForgotPlay);
    if (b.dataset.a === 'dead') return hoqFlOpen('dead');
    const scope = top.closest('.collectionSection') || top.closest('.l-main') || document;
    const btns = [...scope.querySelectorAll('.playableTile__playButton .sc-button-play, .soundList__item .sc-button-play, .soundBadge .sc-button-play, .trackItem .sc-button-play')];
    if (!btns.length) return;
    const shuffle = b.dataset.a === 'shuffle';
    const sh = document.querySelector('.playControls .shuffleControl');
    const shOn = () => !!(sh && /m-shuffling|sc-button-selected/.test(sh.className));
    if (!shuffle && shOn()) sh.click();
    const p = shuffle ? btns[Math.floor(Math.random() * btns.length)] : btns[0];
    if (!p.classList.contains('sc-button-pause')) p.click();
    if (shuffle) { await new Promise((r) => setTimeout(r, 400)); if (sh && !shOn()) sh.click(); }
  });
}

// Friends' likes: songs the people you follow liked lately that you haven't, most
// shared first. From SoundCloud's own API with the page's sign-in: who you follow
// (the latest 40), their last 20 likes each, your likes to leave out. Kept for half
// an hour (hoqFlCache); Refresh asks again. A test copy (signed out) can set
// localStorage.hoqFlAs to a profile link to see someone else's.
let _fl = { state: 'idle', items: [] }, _flPath = '', _flWasActive = null;
// Two lists share this view and its player: Friends' likes ('likes') and Fresh from
// favorites ('fresh', hoqFrLoad below).
let _flKind = 'likes', _flFilter = '';
const hoqFlList = () => (_flKind === 'fresh' ? _fr : _flKind === 'dead' ? _dead : _fl);
function hoqFlTab() {
  const nav = document.querySelector('.l-nav .collectionNav');
  const on = document.documentElement.classList.contains('hoq-fl-on');
  if (!nav) { if (on) hoqFlClose(); return; }
  if (on && location.pathname !== _flPath) hoqFlClose();
  if (nav.querySelector('.hoq-fl-tab')) return;
  const tab = (cls, label, icon, kind) => {
    const li = document.createElement('li');
    li.className = 'g-tabs-item hoq-fl-tab' + cls;
    li.innerHTML = '<a class="g-tabs-link" href="/you/library">' + label + '</a>';
    // its icon, the way the other tabs get theirs (--hoq-ni, a mask)
    li.querySelector('a').style.setProperty('--hoq-ni', 'url("data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + HOQ_IC_LINE[icon] + '</svg>') + '")');
    li.querySelector('a').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); hoqFlOpen(kind); }, true);
    return li;
  };
  const likes = nav.querySelector('.networkTabs__likes');
  const fl = tab('', 'Friends', 'sparkle', 'likes');
  nav.insertBefore(fl, likes ? likes.nextSibling : null);
  nav.insertBefore(tab(' hoq-fr-tab', 'Fresh', 'music', 'fresh'), fl.nextSibling);
  // any other tab leaves it (Overview doesn't change the page address, so watch the clicks)
  nav.addEventListener('click', (e) => { const a = e.target.closest('a'); if (a && !a.closest('.hoq-fl-tab')) hoqFlClose(); }, true);
}
function hoqFlOpen(kind) {
  const main = document.querySelector('.l-collection .l-main');
  if (!main) return;
  _flKind = kind === 'fresh' || kind === 'dead' ? kind : 'likes';
  _flPath = location.pathname;
  _flFilter = '';
  if (!document.getElementById('hoq-fl-style')) {
    const st = document.createElement('style');
    st.id = 'hoq-fl-style';
    // Measured off SoundCloud's Likes page (5 across, 180px covers, 28px between), so
    // going from Likes to these two is the same page with other songs on it.
    st.textContent = `
      html.hoq-fl-on .l-collection .l-main > :not(#hoq-fl) { display: none !important; }
      #hoq-fl { padding: 0 16px 48px; color: #fff; font-size: 14px; line-height: 20px; }
      #hoq-fl .hd { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 8px 0; margin-bottom: 16px; }
      /* the accent, lifted towards white: a dark cover's accent couldn't be read on its own background */
      #hoq-fl h2, #hoq-fl .g .t { color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff); text-shadow: 0 1px 3px rgba(0,0,0,0.45); }
      #hoq-fl h2 { margin: 0 10px 0 0; font-size: 17px; font-weight: 600; line-height: 24px; white-space: nowrap; }
      /* every button up here in the View switch's look; Play all is its selected one */
      #hoq-fl .bt, #hoq-fl .vb { display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 32px; box-sizing: border-box; padding: 0 13px;
        border: 1px solid rgba(255,255,255,0.1); border-radius: 9px; cursor: pointer; flex: none; font-family: inherit; font-size: 13px; font-weight: 600; line-height: 1;
        background: transparent; color: #b7b7ba; transition: background .12s ease, border-color .12s ease, color .12s ease; }
      #hoq-fl .bt:hover, #hoq-fl .vb:hover { background: rgba(255,255,255,0.06); color: #fff; }
      #hoq-fl .bt.is-main, #hoq-fl .vb.on { background: color-mix(in srgb, var(--sc-accent, #ff5500) 18%, transparent);
        border-color: color-mix(in srgb, var(--sc-accent, #ff5500) 45%, transparent); color: color-mix(in srgb, var(--sc-accent, #ff5500) 60%, #fff);
        box-shadow: 0 0 12px color-mix(in srgb, var(--sc-accent, #ff5500) 32%, transparent); }
      #hoq-fl .bt.is-main:hover { background: color-mix(in srgb, var(--sc-accent, #ff5500) 28%, transparent); color: #fff; }
      #hoq-fl .bt.is-ic, #hoq-fl .vb { width: 42px; padding: 0; }
      #hoq-fl .bt svg { width: 15px; height: 15px; }
      #hoq-fl .sp { flex: 1; min-width: 8px; }
      #hoq-fl .vw { color: #8a8a8c; margin-right: 1px; }
      #hoq-fl .vb svg { width: 16px; height: 16px; }
      #hoq-fl .fi { width: 220px; height: 36px; box-sizing: border-box; margin-left: 8px; padding: 0 16px; border-radius: 9px; outline: none;
        border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05); color: #fff; font: inherit; }
      #hoq-fl .fi::placeholder { color: #9a9aa2; }
      #hoq-fl .fi:focus { border-color: var(--sc-accent, #ff5500); }
      #hoq-fl .msg { padding: 64px 0; color: #a3a3ab; font-size: 15px; text-align: center; }
      #hoq-fl .nt { display: flex; align-items: center; gap: 8px; margin: 0 0 18px; color: #a3a3ab; font-size: 13px; }
      #hoq-fl .nt.is-after { margin: 26px 0 0; } #hoq-fl .msg + .nt { justify-content: center; margin-top: -40px; }
      #hoq-fl .nt svg { flex: none; width: 15px; height: 15px; }
      #hoq-fl .by.is-gone, #hoq-fl .by.is-blocked { color: #d9a0a0; }
      /* covers */
      #hoq-fl .g { display: grid; grid-template-columns: repeat(auto-fill, minmax(172px, 1fr)); gap: 32px 28px; }
      #hoq-fl .g .it { min-width: 0; }
      #hoq-fl .g .cv { position: relative; aspect-ratio: 1; border-radius: 14px; cursor: pointer; background: rgba(255,255,255,0.06);
        box-shadow: 0 6px 18px rgba(0,0,0,0.4); transition: transform .22s ease, box-shadow .22s ease; }
      #hoq-fl .cv img { width: 100%; height: 100%; display: block; object-fit: cover; border-radius: inherit; }
      #hoq-fl .g .it:hover .cv { transform: translateY(-5px); box-shadow: 0 14px 30px rgba(0,0,0,0.5); }
      #hoq-fl .g .pl { position: absolute; left: 50%; top: 50%; width: 60px; height: 60px; margin: -30px 0 0 -30px; display: grid; place-items: center;
        padding: 0; border: 0; border-radius: 50%; cursor: pointer; opacity: 0; color: #fff; transition: opacity .15s ease, transform .15s ease; transform: scale(.94);
        background: color-mix(in srgb, var(--sc-accent, #ff5500) 82%, transparent); box-shadow: 0 8px 22px rgba(0,0,0,0.45); }
      #hoq-fl .g .it:hover .pl, #hoq-fl .g .it.is-cur .pl, #hoq-fl .g .pl:focus-visible { opacity: 1; transform: none; }
      #hoq-fl .g .pl svg { width: 28px; height: 28px; }
      #hoq-fl .du { position: absolute; right: 8px; bottom: 8px; padding: 1px 6px; border-radius: 6px; background: rgba(0,0,0,0.62); color: #fff;
        font-size: 11.5px; line-height: 17px; font-variant-numeric: tabular-nums; opacity: 0; transition: opacity .15s ease; }
      #hoq-fl .g .it:hover .du { opacity: 1; }
      #hoq-fl .t, #hoq-fl .ar, #hoq-fl .by span { display: block; max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      #hoq-fl .ar, #hoq-fl .by { text-shadow: 0 1px 3px rgba(0,0,0,0.5); }   /* over a bright cover background */
      #hoq-fl .t { font-weight: 600; cursor: pointer; }
      #hoq-fl .g .t { margin-top: 9px; }
      #hoq-fl .t:hover, #hoq-fl .ar:hover { text-decoration: underline; }
      #hoq-fl .ar { width: fit-content; color: #b4b4bc; font-weight: 600; cursor: pointer; }
      #hoq-fl .by { display: flex; align-items: center; gap: 5px; min-width: 0; margin-top: 2px; color: #a5a5ad; font-size: 12.5px; line-height: 18px; }
      #hoq-fl .by svg { flex: none; width: 12px; height: 12px; fill: currentColor; color: var(--sc-accent, #ff5500); }
      #hoq-fl .ac { display: flex; gap: 2px; }
      #hoq-fl .g .ac { margin: 4px 0 0 -5px; }
      #hoq-fl .ac button { width: 26px; height: 26px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px; cursor: pointer;
        background: none; color: #b4b4bc; transition: color .12s ease, background .12s ease; }
      #hoq-fl .ac svg { filter: drop-shadow(0 1px 2px rgba(0,0,0,0.45)); }
      #hoq-fl .ac button:hover { background: rgba(255,255,255,0.1); color: #fff; }
      #hoq-fl .ac svg { width: 15px; height: 15px; }
      #hoq-fl .ac .is-done { color: var(--sc-accent, #ff5500); }
      /* the list view: the same songs, one line each */
      #hoq-fl .l .it { display: grid; grid-template-columns: 48px minmax(0,1.5fr) minmax(0,1fr) 52px auto; align-items: center; gap: 16px; padding: 8px 10px; border-radius: 12px; }
      #hoq-fl .l .it:hover { background: rgba(255,255,255,0.05); }
      #hoq-fl .l .it.is-cur { background: color-mix(in srgb, var(--sc-accent, #ff5500) 12%, transparent); }
      #hoq-fl .l .cv { position: relative; width: 48px; height: 48px; border-radius: 9px; cursor: pointer; background: rgba(255,255,255,0.06); }
      #hoq-fl .l .pl { position: absolute; inset: 0; display: grid; place-items: center; padding: 0; border: 0; border-radius: inherit; cursor: pointer; opacity: 0; color: #fff; background: rgba(0,0,0,0.5); }
      #hoq-fl .l .it:hover .pl, #hoq-fl .l .it.is-cur .pl, #hoq-fl .l .pl:focus-visible { opacity: 1; }
      #hoq-fl .l .pl svg { width: 20px; height: 20px; }
      #hoq-fl .l .t { color: #fff; } #hoq-fl .l .is-cur .t { color: var(--sc-accent, #ff5500); }
      #hoq-fl .l .by { margin: 0; }
      #hoq-fl .l .du { position: static; opacity: 1; padding: 0; background: none; color: #96969e; text-align: right; font-size: 12.5px; }
      /* while it looks: the shape of what's coming */
      #hoq-fl .sk .cv, #hoq-fl .sk i { background: rgba(255,255,255,0.06); box-shadow: none; animation: hoq-fl-sk 1.4s ease-in-out infinite alternate; }
      #hoq-fl .sk i { display: block; height: 11px; margin-top: 12px; border-radius: 6px; width: 80%; } #hoq-fl .sk i + i { margin-top: 9px; width: 50%; }
      @keyframes hoq-fl-sk { to { opacity: .45; } }
      @media (prefers-reduced-motion: reduce) { #hoq-fl .sk .cv, #hoq-fl .sk i { animation: none; } #hoq-fl .cv, #hoq-fl .pl { transition: none !important; } }
    `;
    document.head.appendChild(st);
  }
  // our tab looks current while it's open; the page's own one comes back after
  const links = [...document.querySelectorAll('.collectionNav .g-tabs-link')];
  _flWasActive = links.find((a) => a.classList.contains('active') && !a.closest('.hoq-fl-tab')) || _flWasActive;
  // (Dead songs has no tab of its own: it opens from Likes, and Likes takes you back)
  links.forEach((a) => a.classList.toggle('active', _flKind !== 'dead' && !!a.closest(_flKind === 'fresh' ? '.hoq-fr-tab' : '.hoq-fl-tab:not(.hoq-fr-tab)')));
  document.documentElement.classList.add('hoq-fl-on');
  let box = document.getElementById('hoq-fl');
  if (!box) { box = document.createElement('div'); box.id = 'hoq-fl'; main.prepend(box); }
  hoqFlRender();
  if (_flKind === 'fresh') hoqFrLoad(false); else if (_flKind === 'dead') hoqDeadLoad(false); else hoqFlLoad(false);
}
function hoqFlClose() {
  document.documentElement.classList.remove('hoq-fl-on');
  const box = document.getElementById('hoq-fl');
  if (box) box.remove();
  document.querySelectorAll('.collectionNav .hoq-fl-tab .g-tabs-link').forEach((a) => a.classList.remove('active'));
  if (_flWasActive && _flWasActive.isConnected && !document.querySelector('.collectionNav .g-tabs-link.active')) _flWasActive.classList.add('active');
  _flWasActive = null;
}
async function hoqFlLoad(force) {
  if (_fl.state === 'loading') return;
  if (!force) {
    try {
      const c = JSON.parse(localStorage.getItem('hoqFlCache') || 'null');
      if (c && Array.isArray(c.items) && Date.now() - c.at < 30 * 60 * 1000 && c.as === (localStorage.getItem('hoqFlAs') || '')) { _fl = Object.assign({ state: 'done' }, c); hoqFlRender(); return; }
    } catch (e) {}
  }
  const cid = hoqPfClientId();
  if (!cid) { _fl = { state: 'error', err: 'SoundCloud is still loading. Try again in a moment.', items: [] }; hoqFlRender(); return; }
  _fl = { state: 'loading', items: [] };
  hoqFlRender();
  const tok = hoqScAuth(), as = localStorage.getItem('hoqFlAs') || '';
  const get = (u) => {
    const opts = !as && tok ? { headers: { Authorization: 'OAuth ' + tok } } : {};
    try { opts.signal = AbortSignal.timeout(12000); } catch (e) {}
    return fetch((u.startsWith('http') ? u : 'https://api-v2.soundcloud.com' + u) + (u.includes('?') ? '&' : '?') + 'client_id=' + cid, opts)
      .then((r) => { if (r.status === 429) throw new Error('busy'); return r.ok ? r.json() : null; });
  };
  try {
    const me = as ? await get('/resolve?url=' + encodeURIComponent(as)) : tok ? await get('/me') : null;
    if (!me || !me.id) { _fl = { state: 'signin', items: [] }; hoqFlRender(); return; }
    const fol = await get('/users/' + me.id + '/followings?limit=200');
    const people = ((fol && fol.collection) || []).filter((u) => u && u.id).slice(0, 40);
    // what you've liked already (your latest 1,000)
    const mine = new Set();
    let next = '/users/' + me.id + '/track_likes?limit=200';
    for (let i = 0; i < 5 && next; i++) {
      const p = await get(next);
      for (const it of (p && p.collection) || []) if (it && it.track) mine.add(it.track.id);
      next = p && p.next_href ? p.next_href : '';
    }
    const byId = new Map();
    let k = 0, busy = false;
    const worker = async () => {
      while (k < people.length && !busy) {
        const u = people[k++];
        let p = null;
        try { p = await get('/users/' + u.id + '/track_likes?limit=20'); } catch (e) { if (e.message === 'busy') busy = true; }
        for (const it of (p && p.collection) || []) {
          const t = it && it.track;
          if (!t || !t.id || t.kind !== 'track' || mine.has(t.id) || (t.user && t.user.id === me.id) || !hoqSafeUrl(t.permalink_url)) continue;
          let e = byId.get(t.id);
          if (!e) {
            e = { id: t.id, title: String(t.title || ''), artist: String((t.publisher_metadata && t.publisher_metadata.artist) || (t.user && t.user.username) || ''),
              url: t.permalink_url, cover: hoqSafeUrl(String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t200x200.')),
              dur: Math.round((t.full_duration || t.duration || 0) / 1000), plays: +t.playback_count || 0, by: [], at: 0 };
            byId.set(t.id, e);
          }
          if (!e.by.includes(u.username)) e.by.push(String(u.username || ''));
          e.at = Math.max(e.at, Date.parse(it.created_at) || 0);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const items = [...byId.values()].sort((a, b) => b.by.length - a.by.length || b.at - a.at).slice(0, 120);
    _fl = { state: 'done', items, at: Date.now(), n: people.length, as };
    try { localStorage.setItem('hoqFlCache', JSON.stringify(_fl)); } catch (e) {}
  } catch (e) {
    _fl = { state: 'error', err: 'Couldn’t load it just now. Try again in a minute.', items: [] };
  }
  hoqFlRender();
}
const HOQ_FL_GRID = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/></svg>';
const hoqFlView = () => { try { return localStorage.getItem('hoqFlView') === 'list' ? 'list' : 'grid'; } catch (e) { return 'grid'; } };
function hoqFlRender() {
  const box = document.getElementById('hoq-fl');
  if (!box) return;
  const fresh = _flKind === 'fresh', dead = _flKind === 'dead', F = hoqFlList(), view = hoqFlView();
  const has = F.state === 'done' && F.items.length > 0;
  const min = F.at ? Math.max(0, Math.round((Date.now() - F.at) / 60000)) : 0;
  const ago = min < 1 ? 'just now' : min < 60 ? min + ' min ago' : min < 2880 ? Math.round(min / 60) + ' h ago' : Math.round(min / 1440) + ' days ago';
  const about = dead ? 'Liked songs that went Go+ only, aren’t in your country, or are gone from SoundCloud. Each one can play from YouTube.'
    : fresh ? 'What the artists you play most posted lately that you haven’t played or liked' : 'Songs the people you follow liked lately that you haven’t';
  const info = F.state === 'done' ? (dead ? 'Check again (' + (F.n || 0) + ' likes checked, ' + ago + ')' : 'Refresh (from ' + (F.n || 0) + (fresh ? ' artists, ' : ' people, ') + ago + ')') : dead ? 'Check again' : 'Refresh';
  box.innerHTML = '<div class="hd"><h2 title="' + about + '">' + (dead ? 'Songs that stopped playing:' : fresh ? 'Hear what’s new:' : 'Hear what friends like:') + '</h2>' +
    (has && !dead ? '<button type="button" class="bt is-main" data-a="all">' + hoqIc('play') + '<span>Play all</span></button>' +
      '<button type="button" class="bt" data-a="shuffle">' + hoqIc('shuffle') + '<span>Shuffle</span></button>' : '') +
    (_flKind === 'likes' && F.state !== 'signin' ? '<button type="button" class="bt" data-a="radio" title="An endless mix from everything the people you follow like, the songs you’ve liked too">' + hoqIc('radio') + '<span>Radio</span></button>' : '') +
    '<button type="button" class="bt is-ic" data-a="refresh" title="' + info + '" aria-label="' + info + '">' + hoqIc('repost') + '</button>' +
    '<span class="sp"></span>' +
    (has ? '<span class="vw">View</span>' +
      '<button type="button" class="vb' + (view === 'grid' ? ' on' : '') + '" data-a="v-grid" title="Covers" aria-label="Covers" aria-pressed="' + (view === 'grid') + '">' + HOQ_FL_GRID + '</button>' +
      '<button type="button" class="vb' + (view === 'list' ? ' on' : '') + '" data-a="v-list" title="List" aria-label="List" aria-pressed="' + (view === 'list') + '">' + hoqIc('list') + '</button>' +
      '<input class="fi" type="text" placeholder="Filter" aria-label="Filter" spellcheck="false">' : '') +
    '</div><div class="ls"></div>';
  const fi = box.querySelector('.fi');
  if (fi) { fi.value = _flFilter; fi.addEventListener('input', () => { _flFilter = fi.value; hoqFlItems(); }); }
  box.onclick = hoqFlClick;
  hoqFlItems();
}
// "Adam Beyer - Don't Go" by Adam Beyer is just "Don't Go": the artist is on the line below.
function hoqFlTitle(it) {
  const m = String(it.title || '').match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!m) return it.title;
  const a = hoqNorm(it.artist).split(' ').filter(Boolean), b = hoqNorm(m[1]).split(' ').filter(Boolean);
  if (!a.length || !b.length) return it.title;
  return b.every((w) => a.includes(w)) || a.every((w) => b.includes(w)) ? m[2] : it.title;
}
// The songs themselves (again on every letter typed in Filter; the box stays put).
function hoqFlItems() {
  const ls = document.querySelector('#hoq-fl .ls');
  if (!ls) return;
  const esc = hoqEsc, fresh = _flKind === 'fresh', dead = _flKind === 'dead', F = hoqFlList(), view = hoqFlView();
  const say = (t) => { ls.className = 'ls'; ls.innerHTML = '<div class="msg">' + esc(t) + '</div>'; };
  if (F.state === 'loading' || F.state === 'idle') {
    ls.className = 'ls g';
    ls.innerHTML = ('<div class="it sk"><div class="cv"></div><i></i><i></i></div>').repeat(10);
    return;
  }
  if (F.state === 'signin') return say(dead ? 'Sign in to SoundCloud to check your likes.' : 'Sign in to SoundCloud to see what the people you follow are liking.');
  if (F.state === 'empty') return say('Play some songs first: this list comes from the artists you play most.');
  if (F.state === 'error') return say(F.err);
  // the first check can't know what was deleted before it: say so
  const firstNote = dead && F.first ? '<div class="nt">' + hoqIc('history') + '<span>Songs deleted from SoundCloud show up here from now on: the app keeps a list of your likes to notice when one goes.</span></div>' : '';
  if (!F.items.length) {
    if (dead) { say('All ' + (F.n || 0) + ' of your likes still play.'); if (firstNote) ls.insertAdjacentHTML('beforeend', firstNote); return; }
    return say(fresh ? 'Nothing new from your favorite artists in the last two months.' : 'Nothing new right now: you’ve liked everything the people you follow liked lately.');
  }
  const q = hoqNorm(_flFilter), inJam = !!hoqJamSess();
  const age = (t) => { const d = Math.floor((Date.now() - t) / 86400000); return d < 1 ? 'Today' : d === 1 ? 'Yesterday' : d < 14 ? d + ' days ago' : Math.round(d / 7) + ' weeks ago'; };
  const out = [];
  F.items.forEach((it, i) => {
    if (q && !hoqNorm(it.title + ' ' + it.artist + ' ' + (it.by || []).join(' ')).includes(q)) return;
    const by = it.by || [];
    const note = dead ? '<div class="by is-' + esc(it.why) + '"><span>' + esc(HOQ_DEAD_WHY[it.why] || '') + '</span></div>'
      : fresh ? '<div class="by"><span>' + age(it.at) + '</span></div>'
      : '<div class="by" title="Liked by ' + esc(by.join(', ')) + '">' + hoqIc('heart') + '<span>' + esc(by[0] || '') + (by.length > 1 ? ' +' + (by.length - 1) : '') + '</span></div>';
    const cover = '<div class="cv" data-a="play"><img src="' + (esc(String(it.cover || '').replace('-t200x200.', '-t300x300.')) || HOQ_LOGO) + '" alt="" loading="lazy">' +
      '<button type="button" class="pl" data-a="play" title="' + (dead ? 'Play from YouTube' : 'Play') + '" aria-label="Play">' + hoqIc('play') + '</button>' +
      (view === 'grid' && it.dur ? '<span class="du">' + hoqClock(it.dur) + '</span>' : '') + '</div>';
    const name = '<div class="t" data-a="open" title="' + esc(it.title) + '">' + esc(hoqFlTitle(it)) + '</div><div class="ar" data-a="artist" title="' + esc(it.artist) + '">' + esc(it.artist) + '</div>';
    const acts = dead ? '<div class="ac"><button type="button" data-a="ytopen" title="Look for it on YouTube" aria-label="Look for it on YouTube">' + hoqIc('youtube') + '</button>' +
      (it.why !== 'gone' && it.url ? '<button type="button" data-a="copy" title="Copy link" aria-label="Copy link">' + hoqIc('link') + '</button>' : '') +
      (it.why === 'gone' ? '<button type="button" data-a="hide" title="Take it off this list" aria-label="Take it off this list">' + hoqIc('x') + '</button>' : '') + '</div>'
      : '<div class="ac"><button type="button" data-a="dc" title="Play in Discord" aria-label="Play in Discord">' + hoqIc('discord') + '</button>' +
      (inJam ? '<button type="button" data-a="jam" title="Add to the jam" aria-label="Add to the jam">' + hoqIc('plus') + '</button>' : '') +
      '<button type="button" data-a="copy" title="Copy link" aria-label="Copy link">' + hoqIc('link') + '</button></div>';
    out.push('<div class="it" data-i="' + i + '">' + (view === 'grid' ? cover + name + note + acts
      : cover + '<div style="min-width:0">' + name + '</div>' + note + '<span class="du">' + (it.dur ? hoqClock(it.dur) : '') + '</span>' + acts) + '</div>');
  });
  if (!out.length) return say('No song here matches “' + _flFilter.trim() + '”.');
  ls.className = 'ls ' + (view === 'grid' ? 'g' : 'l');
  ls.innerHTML = out.join('');
  if (firstNote) ls.insertAdjacentHTML('afterend', firstNote.replace('class="nt"', 'class="nt is-after"'));
  hoqFlSync();
}
// Both lists' buttons (the one that's showing).
function hoqFlClick(e) {
  const F = hoqFlList();
  const b = e.target.closest('[data-a]'), row = e.target.closest('.it');
  const a = b ? b.dataset.a : '';
  if (a === 'refresh') { if (_flKind === 'fresh') hoqFrLoad(true); else if (_flKind === 'dead') hoqDeadLoad(true); else hoqFlLoad(true); return; }
  if (a === 'radio') { hoqBusy(b, 'Tuning in…', () => hoqRadioBatch(true)); return; }
  if (a === 'v-grid' || a === 'v-list') { try { localStorage.setItem('hoqFlView', a.slice(2)); } catch (er) {} hoqFlRender(); return; }
  if (a === 'all') { hoqFlPlay(0, false); return; }
  if (a === 'shuffle') { hoqFlPlay(Math.floor(Math.random() * F.items.length), true); return; }
  const i = row ? +row.dataset.i : -1, it = F.items[i];
  if (!it) return;
  const info = { url: it.url, title: it.title, artist: it.artist, cover: it.cover, dur: it.dur };
  if (_flKind === 'dead') {
    if (a === 'play') { hoqDeadPlay(it); setTimeout(hoqFlSync, 300); }
    else if (a === 'ytopen') scPost('open:https://www.youtube.com/results?search_query=' + encodeURIComponent((it.artist ? it.artist + ' ' : '') + it.title));
    else if (a === 'hide') hoqDeadHide(it.id);
    else if (a === 'copy') { hoqCopy(it.url); b.classList.add('is-done'); b.title = 'Copied'; }
    else if (a === 'open' && it.why !== 'gone') { try { hoqSoftNav(new URL(it.url).pathname); } catch (er) {} }
    else if (a === 'artist' && it.url) { try { hoqSoftNav('/' + new URL(it.url).pathname.split('/')[1]); } catch (er) {} }
    return;
  }
  if (a === 'play') hoqFlPlay(i, null);
  else if (a === 'open') { try { hoqSoftNav(new URL(it.url).pathname); } catch (er) {} }
  else if (a === 'artist') { try { hoqSoftNav('/' + new URL(it.url).pathname.split('/')[1]); } catch (er) {} }   // whoever posted it
  else if (a === 'copy') { hoqCopy(it.url); b.classList.add('is-done'); b.title = 'Copied'; }
  else if (a === 'dc') { if (queueTrack(info)) b.classList.add('is-done'); }
  else if (a === 'jam') hoqJamAdd(info).then((ok) => { if (ok) b.classList.add('is-done'); });
}

// Fresh from favorites: what the artists you play most posted lately (60 days) that
// you haven't liked or played. Your top 20 artists come from this app's own counts
// (the last 30 days, all time when that's thin) and are found on SoundCloud among
// the people you follow and the uploaders of your likes, else by a search for that
// exact name. Kept for a week (hoqFrCache); Refresh asks again.
let _fr = { state: 'idle', items: [] };
async function hoqFrLoad(force) {
  if (_fr.state === 'loading') return;
  if (!force) {
    try {
      const c = JSON.parse(localStorage.getItem('hoqFrCache') || 'null');
      if (c && Array.isArray(c.items) && Date.now() - c.at < 7 * 86400000) { _fr = Object.assign({ state: 'done' }, c); hoqFlRender(); return; }
    } catch (e) {}
  }
  if (!hoqPfClientId()) { _fr = { state: 'error', err: 'SoundCloud is still loading. Try again in a moment.', items: [] }; hoqFlRender(); return; }
  _fr = { state: 'loading', items: [] };
  hoqFlRender();
  try {
    const s = hoqStatsShown(), tally = {};
    for (const k in (s.days || {})) for (const [a, n] of Object.entries((s.days[k] && s.days[k].artists) || {})) tally[a] = (tally[a] || 0) + n;
    if (Object.keys(tally).length < 8) for (const [a, n] of Object.entries(s.artists || {})) tally[a] = (tally[a] || 0) + n;
    const top = Object.entries(tally).filter(([a]) => a && a.trim()).sort((x, y) => y[1] - x[1]).slice(0, 20).map(([a]) => a.trim());
    if (!top.length) { _fr = { state: 'empty', items: [] }; hoqFlRender(); return; }
    const me = hoqScAuth() ? await hoqScApi('/me', true) : null;
    const known = new Map(), liked = new Set();
    const note = (u) => { if (u && u.id && u.username) { const k = String(u.username).toLowerCase(); if (!known.has(k)) known.set(k, u); } };
    if (me && me.id) {
      const fol = await hoqScApi('/users/' + me.id + '/followings?limit=200', true);
      for (const u of (fol && fol.collection) || []) note(u);
      let next = '/users/' + me.id + '/track_likes?limit=200';
      for (let i = 0; i < 3 && next; i++) {
        const p = await hoqScApi(next, true);
        for (const it of (p && p.collection) || []) if (it && it.track) { liked.add(it.track.id); note(it.track.user); }
        next = p && p.next_href ? p.next_href : '';
      }
    }
    const users = [];
    for (const name of top) {
      let u = known.get(name.toLowerCase());
      if (!u) {
        const r = await hoqScApi('/search/users?q=' + encodeURIComponent(name) + '&limit=5', true);
        u = ((r && r.collection) || []).find((x) => x && String(x.username || '').toLowerCase() === name.toLowerCase());
      }
      if (u && u.id && !(me && u.id === me.id) && !users.some((x) => x.id === u.id)) users.push(u);
    }
    const played = new Set(Object.keys(s.tracks || {}).map((t) => t.toLowerCase()));
    const cut = Date.now() - 60 * 86400000, items = [];
    let k = 0;
    const worker = async () => {
      while (k < users.length) {
        const u = users[k++];
        const p = await hoqScApi('/users/' + u.id + '/tracks?limit=10', true);
        for (const t of (p && p.collection) || []) {
          const at = Date.parse(t && t.created_at) || 0;
          if (!t || !t.id || t.kind !== 'track' || at < cut || liked.has(t.id) || played.has(String(t.title || '').toLowerCase()) || !hoqSafeUrl(t.permalink_url)) continue;
          items.push({ id: t.id, title: String(t.title || ''), artist: String((t.user && t.user.username) || u.username || ''), url: t.permalink_url,
            cover: hoqSafeUrl(String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t200x200.')),
            dur: Math.round((t.full_duration || t.duration || 0) / 1000), plays: +t.playback_count || 0, at });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    items.sort((a, b) => b.at - a.at);
    _fr = { state: 'done', items: items.slice(0, 100), at: Date.now(), n: users.length };
    try { localStorage.setItem('hoqFrCache', JSON.stringify(_fr)); } catch (e) {}
  } catch (e) {
    _fr = { state: 'error', err: 'Couldn’t load it just now. Try again in a minute.', items: [] };
  }
  hoqFlRender();
}
// ---- SoundCloud's own player, from inside the page ----
// SoundCloud's web app keeps its player in its own modules (webpack). Reaching
// them is what lets a list of ours play the way SoundCloud's lists do: in place,
// with the list as the queue (Next, Previous, shuffle, the queue panel). They're
// found by what they export, not by number: the numbers change with every
// SoundCloud build. null when they can't be found (the song's page opens instead).
let _scReq = null;
const _scMods = {};
function hoqScRequire() {
  if (_scReq) return _scReq;
  try {
    const id = 'hoq' + Date.now();
    window.webpackJsonp.push([[id], { [id]: (m, e, r) => { _scReq = r; } }, [[id]]]);
  } catch (e) {}
  return _scReq;
}
const _scMiss = {};
function hoqScFind(name, test) {
  if (_scMods[name]) return _scMods[name];
  // not there last time: SoundCloud changed. Look again only every half minute,
  // not on every call (the tab checks the player every second).
  if (_scMiss[name] && Date.now() - _scMiss[name] < 30000) return null;
  const r = hoqScRequire();
  if (!r || !r.c) return null;
  for (const k in r.c) {
    const ex = r.c[k] && r.c[k].exports;
    if (!ex) continue;
    try { if (test(ex)) return (_scMods[name] = ex); } catch (e) {}
  }
  _scMiss[name] = Date.now();
  return null;
}
const hoqScPlayer = () => hoqScFind('player', (ex) => typeof ex.playSource === 'function' && typeof ex.toggleCurrent === 'function' && typeof ex.getCurrentSound === 'function');
// the playlist model: makes its own songs from track data, and plays like any playlist
const hoqScPlaylistModel = () => hoqScFind('playlist', (ex) => {
  if (typeof ex !== 'function' || !ex.prototype) return false;
  const has = { prepareSounds: 0, saveFormat: 0, getQueueMetadataAt: 0, isStation: 0 };
  for (let p = ex.prototype, i = 0; p && i < 6; p = Object.getPrototypeOf(p), i++) for (const k in has) if (Object.prototype.hasOwnProperty.call(p, k)) has[k] = 1;
  return has.prepareSounds && has.saveFormat && has.getQueueMetadataAt && !has.isStation;
});

// ---- Old songs' audio, let go (desktop) ----
// SoundCloud frees a song's player only once nothing points at the song any more, and
// everything in the queue is pointed at. So each song played kept its audio (up to
// 100 MB of it) and a timer going every second until a restart: after a night of
// playing the page was at 2 GB and most of a CPU core, and it ran out of memory (Dec
// 23). disposePlayer is SoundCloud's own clean-up; the song gets a new player if it's
// played again. The last two songs stay ready. A song left part-way keeps its player,
// and so its place, for the 8 newest of those.
const _oldSongs = [];   // songs that were on, oldest first
let _oldPm = null;
function hoqNoteSong() {
  const cur = _oldPm && _oldPm.getCurrentSound();
  if (!cur || _oldSongs[_oldSongs.length - 1] === cur) return;
  const i = _oldSongs.indexOf(cur);
  if (i >= 0) _oldSongs.splice(i, 1);
  _oldSongs.push(cur);
}
function hoqFreeOldSongs() {
  const pm = hoqScPlayer();
  if (pm && pm !== _oldPm) {
    _oldPm = pm;
    // every song, as it comes on: looking every 5 s missed the ones skipped in between
    if (typeof pm.on === 'function') pm.on('change:currentSound', () => { try { hoqNoteSong(); } catch (e) {} });
  }
  if (!pm || !pm.getCurrentSound()) return;
  hoqNoteSong();
  let partway = 0;
  for (let i = _oldSongs.length - 3; i >= 0; i--) {
    const s = _oldSongs[i], pl = s.player;
    try {
      if (pl && typeof s.disposePlayer === 'function') {
        if (s._preloadingCounter > 0 || pl.isPlaying()) continue;   // coming up next, or fading out
        if (pl.getPosition() > 0 && ++partway <= 8) continue;
        s.disposePlayer();
      }
    } catch (e) {}
    _oldSongs.splice(i, 1);
  }
}

// ---- A song that never starts, or stops arriving (desktop) ----
// SoundCloud waits for ever on a song that doesn't come: the bar said "playing" at 0:00
// and the music was over (Dec 23: for three hours, on a copy-protected song; its key has
// a time limit now, near the top). For whatever else hangs: after 20 s with nothing moving
// and nothing arriving, the song gets a new player, which asks again; 20 s more and the
// next song plays. After 3 skips in a row it's SoundCloud or the connection, not the songs: it
// stays on that one and tries once a minute. In someone else's jam it never skips.
let _stuck = { s: null, skips: 0 };
function hoqStuckTick() {
  const pm = hoqScPlayer(), s = pm && pm.getCurrentSound(), pl = s && s.player;
  if (_stuck.s !== s) _stuck = { s, n: 0, pos: -1, high: 0, bar: -1, got: -1, clock: -1, tries: 0, skips: _stuck.skips };
  const k = _stuck, bar = hoqScProgress(), el = window.__hoqMediaEl, ac = window.__hoqSCAC;
  if (!pl || _yt || bar.paused || navigator.onLine === false) { k.n = 0; return; }
  const pos = pl.getPosition(), got = el && el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0, clock = ac ? ac.currentTime : 0;
  // (a clock that stands still is the output device: the watchdog up top has that one)
  const same = pos === k.pos && bar.pos === k.bar && got === k.got && !(ac && clock === k.clock);
  if (pos > k.high + 500 && k.pos >= 0) { k.high = pos; k.tries = k.skips = 0; }
  k.pos = pos; k.bar = bar.pos; k.got = got; k.clock = clock;
  k.n = same ? k.n + 1 : 0;
  if (k.n < (k.skips < 3 ? 4 : 12)) return;
  k.n = 0;
  const jam = hoqJamSess(), title = cleanNP(s.get('title') || '');
  if (k.tries && k.skips < 3 && !(jam && !jam.host) && pm.hasNextSound()) {
    k.skips++;
    scPost('stuck:skipped');
    hoqSay('Skipped a song', (title || 'It') + ' wouldn’t load from SoundCloud.');
    pm.playNext();
    return;
  }
  k.tries++; k.high = Math.max(k.high, pos);
  scPost('stuck:trying again at ' + Math.round(pos / 1000) + ' s');
  s.disposePlayer();
  pm.playCurrent();
  if (pos > 1500) s.seek(pos);
}

// Friends' likes plays like Likes: the song you press plays right here, and the
// rest of the list follows. The list is handed to SoundCloud's player as a playlist
// that exists only in this page (never saved to the account), with fresh track
// data (stream permission in it expires, so it's asked for again for each list).
let _flPl = null, _flBusy = false;
async function hoqFlFullTracks(ids) {
  const cid = hoqPfClientId(), tok = localStorage.getItem('hoqFlAs') ? '' : hoqScAuth();
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const opts = tok ? { headers: { Authorization: 'OAuth ' + tok } } : {};
    try { opts.signal = AbortSignal.timeout(12000); } catch (e) {}
    const r = await fetch('https://api-v2.soundcloud.com/tracks?ids=' + ids.slice(i, i + 50).join(',') + '&client_id=' + cid, opts);
    const arr = r.ok ? await r.json() : [];
    for (const t of Array.isArray(arr) ? arr : ((arr && arr.collection) || [])) if (t && t.id) byId.set(t.id, t);
  }
  return byId;
}
// shuffle: true (on), false (off), null (as it is)
async function hoqFlPlay(i, shuffle) {
  const fresh = _flKind === 'fresh', F = hoqFlList(), it = F.items[i];
  if (!it || _flBusy) return;
  const path = (() => { try { return new URL(it.url).pathname; } catch (e) { return ''; } })();
  const pm = hoqScPlayer(), P = hoqScPlaylistModel();
  if (!pm || !P) { if (path) hoqPfOpenAndPlay(path, 0); return; }
  // the song that's on already: play / pause, like SoundCloud's own button
  const cur = pm.getCurrentSound();
  if (shuffle == null && _flPl && cur && +cur.id === +it.id && pm.isSourceActive(_flPl.pl)) { pm.toggleCurrent(); setTimeout(hoqFlSync, 150); return; }
  _flBusy = true;
  try {
    const key = (fresh ? 'fresh:' : 'likes:') + F.at + ':' + F.items.length;
    if (!_flPl || _flPl.key !== key) {
      const full = await hoqFlFullTracks(F.items.map((x) => x.id));
      const tracks = F.items.map((x) => full.get(x.id)).filter(Boolean);
      if (!tracks.length) throw new Error('no tracks');
      const name = fresh ? 'Fresh' : 'Friends';
      const pl = new P({ id: -((fresh ? 425200000 : 424200000) + (F.at % 100000)), kind: 'playlist', title: name, permalink: fresh ? 'fresh-from-favorites' : 'friends-likes',
        permalink_url: location.origin + location.pathname, tracks, track_count: tracks.length, sharing: 'public', is_album: false, set_type: '',
        user: { id: -1, kind: 'user', username: name, permalink: 'you', avatar_url: '' },
        duration: tracks.reduce((n, t) => n + (t.duration || 0), 0) }, { parse: true });
      _flPl = { key, pl };
    }
    const sc = _flPl.pl.soundsCollection || (_flPl.pl.getSoundsCollection && _flPl.pl.getSoundsCollection());
    // the song pressed, exactly (one deleted or made private since the list loaded
    // isn't in it: its own page opens instead); Play all and Shuffle take any
    const start = (sc && sc.find && sc.find((s) => +s.id === +it.id)) || (shuffle != null && sc && sc.at && sc.at(0));
    if (!start) throw new Error('no start');
    const sh = document.querySelector('.playControls .shuffleControl');
    const shOn = () => !!(sh && /m-shuffling|sc-button-selected/.test(sh.className));
    if (shuffle === false && shOn()) sh.click();
    pm.playSource(_flPl.pl, start, { restoreUrl: location.pathname, sourceInfo: { type: 'playlist' } }, {});
    if (shuffle === true) { await new Promise((r) => setTimeout(r, 400)); if (sh && !shOn()) sh.click(); }
  } catch (e) {
    if (path) hoqPfOpenAndPlay(path, 0);   // the old way, when SoundCloud's player can't take it
  } finally {
    _flBusy = false;
    setTimeout(hoqFlSync, 300);
  }
}
// The row that's playing shows it, with pause on its button (checked every second or so).
function hoqFlSync() {
  const box = document.getElementById('hoq-fl');
  if (!box) return;
  const pm = hoqScPlayer();
  let curId = 0, playing = false;
  try { const c = pm && pm.getCurrentSound(); curId = c ? +c.id : 0; playing = !!(pm && pm.isPlaying()); } catch (e) {}
  const F = hoqFlList(), dead = _flKind === 'dead';
  // a dead song plays on the YouTube stand-in, not SoundCloud's player
  if (dead) { const m = _yt && hoqMediaNow(); playing = !!(m && m.playing); }
  const ytPath = dead && _yt ? _yt.path : '';
  box.querySelectorAll('.it[data-i]').forEach((r) => {
    const it = F.items[+r.dataset.i];
    let on = !!(it && +it.id === curId);
    if (dead) { on = false; try { on = !!(it && ytPath && hoqSamePath(new URL(it.url).pathname, ytPath)); } catch (e) {} }
    r.classList.toggle('is-cur', on);
    const b = r.querySelector('.pl'), want = on && playing ? 'pause' : 'play';
    if (b && b.dataset.ic !== want) { b.dataset.ic = want; b.innerHTML = hoqIc(want); b.title = want === 'pause' ? 'Pause' : 'Play'; }
  });
}

// ---- More lists of our own: Forgotten likes, Friends' radio, Dead songs ----
// Each hands SoundCloud's player a playlist that exists only in this page, the way
// Friends' likes does (hoqFlPlay): Next, Previous, the queue panel and the bar all
// work as with any list. Never saved to the account.
const HOQ_OWN_IDS = { forgot: 426200000, radio: 427200000 };
const _own = {};   // name → { pl, ids }
async function hoqPlayOwn(name, ids, title) {
  const pm = hoqScPlayer(), P = hoqScPlaylistModel();
  if (!pm || !P || !ids.length) return false;
  const full = await hoqFlFullTracks(ids);
  const tracks = ids.map((id) => full.get(id)).filter(Boolean);
  if (!tracks.length) return false;
  const pl = new P({ id: -(HOQ_OWN_IDS[name] + (Date.now() % 100000)), kind: 'playlist', title, permalink: name, permalink_url: location.origin + location.pathname,
    tracks, track_count: tracks.length, sharing: 'public', is_album: false, set_type: '',
    user: { id: -1, kind: 'user', username: title, permalink: 'you', avatar_url: '' },
    duration: tracks.reduce((n, t) => n + (t.duration || 0), 0) }, { parse: true });
  const sc = pl.soundsCollection || (pl.getSoundsCollection && pl.getSoundsCollection());
  const start = sc && sc.at && sc.at(0);
  if (!start) return false;
  _own[name] = { pl, ids: tracks.map((t) => +t.id) };
  // the order is ours already: SoundCloud's shuffle would undo it
  const sh = document.querySelector('.playControls .shuffleControl');
  if (sh && /m-shuffling|sc-button-selected/.test(sh.className)) sh.click();
  pm.playSource(pl, start, { restoreUrl: location.pathname, sourceInfo: { type: 'playlist' } }, {});
  return true;
}
const hoqOwnActive = (name) => { const L = _own[name], pm = hoqScPlayer(); try { return !!(L && pm && pm.isSourceActive(L.pl)); } catch (e) { return false; } };
// Weighted shuffle: a song of weight 3 tends to come before one of weight 1, but any can come first.
const hoqWeighted = (list, w) => list.map((x) => ({ x, k: Math.pow(Math.random(), 1 / Math.max(0.001, w(x))) })).sort((a, b) => b.k - a.k).map((r) => r.x);
function hoqSay(title, text) { try { window.__hoqUpdate && window.__hoqUpdate('notice', title, text || ''); } catch (e) {} }
// A button that's working on something: says so, and can't be pressed twice.
async function hoqBusy(btn, label, fn) {
  if (!btn || btn.dataset.busy) return;
  const span = btn.querySelector('span'), was = span ? span.textContent : '';
  btn.dataset.busy = '1'; btn.disabled = true;
  if (span) span.textContent = label;
  try { return await fn(); } finally { delete btn.dataset.busy; btn.disabled = false; if (span) span.textContent = was; }
}

// Your liked tracks, newest first (at most `max`). null when SoundCloud didn't answer.
// complete: every like was read (no page failed, none left over).
async function hoqMyLikes(max) {
  const me = hoqScAuth() ? await hoqScApi('/me', true) : null;
  if (!me || !me.id) return null;
  const likes = [];
  let next = '/users/' + me.id + '/track_likes?limit=200', complete = true;
  for (let i = 0; next; i++) {
    if (likes.length >= max) { complete = false; break; }
    const p = await hoqScApi(next, true);
    if (!p) { if (!likes.length) return null; complete = false; break; }
    for (const it of p.collection || []) if (it && it.track && it.track.id) likes.push({ t: it.track, at: Date.parse(it.created_at) || 0 });
    next = p.next_href || '';
  }
  return { me, likes, complete };
}
// How many days ago this app last played a song, by its title (the stats count by
// title): from the per-day counts (70 days kept). 999: played, but before that.
// -1: never played in this app.
function hoqPlayedAgo() {
  const s = hoqStatsShown(), last = {}, ever = {};
  for (const k in (s.days || {})) for (const t in ((s.days[k] && s.days[k].tracks) || {})) { const lk = t.toLowerCase(); if (!last[lk] || k > last[lk]) last[lk] = k; }
  for (const t in (s.tracks || {})) ever[t.toLowerCase()] = 1;
  const today = Date.parse(hoqDayKey(Date.now()));
  return (title) => {
    const lk = String(title || '').toLowerCase();
    if (last[lk]) return Math.max(0, Math.round((today - Date.parse(last[lk])) / 86400000));
    return ever[lk] ? 999 : -1;
  };
}

// Forgotten likes: all your likes shuffled, the ones you haven't played in months
// up front. A song played this week can still turn up, just rarely.
async function hoqForgotPlay() {
  const L = await hoqMyLikes(3000);
  if (!L) return hoqSay('Couldn’t read your likes', 'SoundCloud didn’t answer. Try again in a moment.');
  if (!L.likes.length) return hoqSay('No likes yet', 'Like some songs first.');
  const ago = hoqPlayedAgo();
  const weight = (x) => { const d = ago(x.t.title); return d < 0 || d >= 70 ? 1 : d < 7 ? 0.03 : d < 21 ? 0.12 : d < 45 ? 0.35 : 0.7; };
  const order = hoqWeighted(L.likes, weight).slice(0, 300);
  if (!(await hoqPlayOwn('forgot', order.map((x) => +x.t.id), 'Forgotten likes'))) hoqSay('Couldn’t start it', 'SoundCloud’s player isn’t ready. Try again in a moment.');
}

// Friends' radio: an endless mix from what the people you follow like. The pool is
// their latest 40 likes each (60 people at most), shuffled so songs more of them
// liked come up sooner; 150 at a time, and the next 150 as the last one ends.
let _radio = null;   // { pool: [{ id, n }], at, played }
let _radioTurning = false, _radioAsked = 0;
async function hoqRadioPool() {
  const me = hoqScAuth() ? await hoqScApi('/me', true) : null;
  if (!me || !me.id) return null;
  const fol = await hoqScApi('/users/' + me.id + '/followings?limit=200', true);
  const people = ((fol && fol.collection) || []).filter((u) => u && u.id).slice(0, 60);
  const byId = new Map();
  let k = 0;
  const worker = async () => {
    while (k < people.length) {
      const p = await hoqScApi('/users/' + people[k++].id + '/track_likes?limit=40', true);
      for (const it of (p && p.collection) || []) {
        const t = it && it.track;
        if (!t || !t.id || t.kind !== 'track' || (t.user && t.user.id === me.id) || t.policy === 'BLOCK') continue;
        byId.set(+t.id, (byId.get(+t.id) || 0) + 1);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return [...byId].map(([id, n]) => ({ id, n }));
}
async function hoqRadioBatch(fresh) {
  if (fresh || !_radio) {
    const pool = await hoqRadioPool();
    if (!pool) return hoqSay('Couldn’t start the radio', 'SoundCloud didn’t answer. Try again in a moment.'), false;
    if (!pool.length) return hoqSay('Nothing for the radio yet', 'Follow some people who like songs, and their likes make the mix.'), false;
    _radio = { pool, at: Date.now(), played: new Set() };
  }
  // what hasn't come up yet this round; a new round once everything has
  let left = _radio.pool.filter((x) => !_radio.played.has(x.id));
  if (left.length < 20) { _radio.played = new Set(); left = _radio.pool; }
  const batch = hoqWeighted(left, (x) => x.n).slice(0, 150).map((x) => x.id);
  // a new round never opens with the song that just ended
  const pm = hoqScPlayer();
  let cur = 0; try { const c = pm && pm.getCurrentSound(); cur = c ? +c.id : 0; } catch (e) {}
  if (batch.length > 1 && batch[0] === cur) batch.push(batch.shift());
  batch.forEach((id) => _radio.played.add(id));
  return hoqPlayOwn('radio', batch, 'Friends’ radio');
}
// The last song of a batch is ending: the next batch, so the radio never runs out.
setInterval(() => {
  if (!_radio || !_own.radio || window.top !== window || _radioTurning || !hoqOwnActive('radio')) return;
  // the pool is asked for again after 6 h, while a song plays (no gap), and the old
  // one stays when SoundCloud doesn't answer (tried again in 10 min)
  if (Date.now() - _radio.at > 6 * 3600 * 1000 && Date.now() - _radioAsked > 600000) {
    _radioAsked = Date.now();
    hoqRadioPool().then((pool) => { if (pool && pool.length && _radio) { _radio.pool = pool; _radio.at = Date.now(); } }).catch(() => {});
  }
  const pm = hoqScPlayer(), m = hoqMediaNow();
  let cur = 0; try { const c = pm.getCurrentSound(); cur = c ? +c.id : 0; } catch (e) {}
  const ids = _own.radio.ids;
  if (!cur || cur !== ids[ids.length - 1] || !m || !m.playing || !(m.dur > 0) || m.pos < m.dur - 1.5) return;
  _radioTurning = true;
  hoqRadioBatch(false).catch(() => {}).finally(() => { _radioTurning = false; });
}, 700);

// For tests and DevTools: the radio's state; last: true puts on the batch's last song.
window.__hoqRadioInfo = (last) => {
  const L = _own.radio, pm = hoqScPlayer();
  if (last && L && pm) { try { const sc = L.pl.soundsCollection || L.pl.getSoundsCollection(); pm.playSource(L.pl, sc.at(sc.length - 1), { restoreUrl: location.pathname, sourceInfo: { type: 'playlist' } }, {}); } catch (e) {} }
  let cur = 0; try { const c = pm && pm.getCurrentSound(); cur = c ? +c.id : 0; } catch (e) {}
  return L ? { batch: L.ids.length, at: L.ids.indexOf(cur), first: L.ids[0], pool: _radio ? _radio.pool.length : 0, played: _radio ? _radio.played.size : 0, active: hoqOwnActive('radio') } : null;
};

// Dead songs: liked songs that stopped playing. Go+ only now (a 30 s preview), not
// in your country, or gone from SoundCloud (deleted or made private). The first two
// SoundCloud says itself. Gone ones vanish from your likes without a word, so the
// app keeps a list of your likes (hoqLikeSnap: title, artist, link, length) and
// notices one that's missing and that SoundCloud no longer has. Those stay listed
// (hoqLikeGone) until you take them off. Each one can play from YouTube.
let _dead = { state: 'idle', items: [] };
const HOQ_DEAD_WHY = { goplus: 'Go+ only now', blocked: 'Not in your country', nostream: 'Can’t be streamed', gone: 'Deleted or made private' };
function hoqDeadRow(t, why) {
  return { id: +t.id, title: String(t.title || ''), artist: String((t.publisher_metadata && t.publisher_metadata.artist) || (t.user && t.user.username) || ''),
    up: String((t.user && t.user.username) || ''), url: hoqSafeUrl(t.permalink_url) || '',
    cover: hoqSafeUrl(String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t200x200.')),
    dur: Math.round((t.full_duration || t.duration || 0) / 1000), why };
}
// Which of these track ids SoundCloud still has (for you): null unless every ask was answered.
async function hoqTracksThere(ids) {
  const have = new Set();
  for (let i = 0; i < ids.length; i += 50) {
    const arr = await hoqScApi('/tracks?ids=' + ids.slice(i, i + 50).join(','), true);
    if (!arr) return null;
    for (const t of Array.isArray(arr) ? arr : ((arr && arr.collection) || [])) if (t && t.id) have.add(+t.id);
  }
  return have;
}
const hoqJsonLs = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; } };
async function hoqDeadLoad(force) {
  if (_dead.state === 'loading') return;
  if (!force) {
    const c = hoqJsonLs('hoqDeadCache', null);
    if (c && Array.isArray(c.items) && Date.now() - c.at < 6 * 3600 * 1000) { _dead = Object.assign({ state: 'done' }, c); hoqFlRender(); return; }
  }
  _dead = { state: 'loading', items: [] };
  hoqFlRender();
  try {
    const L = await hoqMyLikes(5000);
    if (!L) { _dead = { state: hoqScAuth() ? 'error' : 'signin', err: 'Couldn’t read your likes just now. Try again in a minute.', items: [] }; hoqFlRender(); return; }
    const uid = +L.me.id, items = [];
    for (const { t } of L.likes) {
      const why = t.policy === 'SNIP' ? 'goplus' : t.policy === 'BLOCK' ? 'blocked' : t.streamable === false ? 'nostream' : '';
      if (why) items.push(hoqDeadRow(t, why));
    }
    // gone since the last look: in the list then, not in your likes now, and not on SoundCloud
    const snap = hoqJsonLs('hoqLikeSnap', null);
    const first = !snap || snap.uid !== uid;
    const gone = snap && snap.uid !== uid ? {} : hoqJsonLs('hoqLikeGone', {});   // another account's aren't yours
    const keep = {};   // on the old list, not in your likes, and not settled yet: stays on the list
    if (!first) {
      const now = new Set(L.likes.map((x) => +x.t.id));
      for (const id in gone) if (now.has(+id)) delete gone[id];   // it came back
      for (const id in snap.ids || {}) if (!now.has(+id) && !gone[id]) keep[id] = snap.ids[id];
      const oldest = L.likes.length ? L.likes[L.likes.length - 1].at : 0;
      // with likes left unread, only songs liked since the oldest one read can be told apart
      const missing = Object.keys(snap.ids || {}).map(Number).filter((id) => !now.has(id) && !gone[id] && (L.complete || (snap.ids[id][4] || 0) >= oldest)).slice(0, 300);
      if (missing.length) {
        const still = await hoqTracksThere(missing);
        // SoundCloud still has it: you took the like back, nothing died. (null: it
        // didn't answer every ask, so nothing is called gone this time.)
        if (still) for (const id of missing) {
          delete keep[id];
          if (!still.has(id)) { const e = snap.ids[id]; gone[id] = [e[0], e[1], e[2], e[3], Date.now()]; }
        }
      }
    }
    const ids = keep;
    for (const { t, at } of L.likes.slice(0, 5000)) {
      let path = ''; try { path = new URL(t.permalink_url).pathname; } catch (e) {}
      ids[+t.id] = [String(t.title || '').slice(0, 200), String((t.user && t.user.username) || '').slice(0, 100), path, Math.round((t.full_duration || t.duration || 0) / 1000), at];
    }
    try { localStorage.setItem('hoqLikeSnap', JSON.stringify({ uid, at: Date.now(), ids })); localStorage.setItem('hoqLikeGone', JSON.stringify(gone)); } catch (e) {}
    for (const id in gone) {
      const g = gone[id];
      items.push({ id: +id, title: g[0], artist: g[1], up: g[1], url: g[2] ? 'https://soundcloud.com' + g[2] : '', cover: '', dur: g[3], why: 'gone', at: g[4] });
    }
    _dead = { state: 'done', items, at: Date.now(), n: L.likes.length, first };
    try { localStorage.setItem('hoqDeadCache', JSON.stringify(_dead)); } catch (e) {}
  } catch (e) {
    _dead = { state: 'error', err: 'Couldn’t check just now. Try again in a minute.', items: [] };
  }
  hoqFlRender();
}
// The likes list stays current without opening Dead songs: looked at once a day,
// quietly, when you're on your Likes (a song deleted in between is caught then).
function hoqDeadQuiet() {
  const snap = hoqJsonLs('hoqLikeSnap', null);
  if (snap && Date.now() - snap.at < 86400000) return;
  if (_dead.state !== 'loading') { try { localStorage.removeItem('hoqDeadCache'); } catch (e) {} hoqDeadLoad(true); }
}
// A dead song from YouTube, in full (Go+ from YouTube's player, started by hand).
function hoqDeadPlay(it) {
  let path = ''; try { path = new URL(it.url).pathname; } catch (e) {}
  const want = hoqGoWant({ title: it.title, publisher_metadata: { artist: it.artist }, user: { username: it.up || it.artist }, artwork_url: it.cover, duration: (it.dur || 0) * 1000 });
  if (!hoqGoOn() || !path) { scPost('open:https://www.youtube.com/results?search_query=' + encodeURIComponent(want.q)); return; }
  if (_yt && hoqSamePath(_yt.path, path)) { hoqYtToggle(); return; }
  if (_yt) hoqYtStop();
  hoqYtStart(path, want);
  if (_yt) { _yt.manual = true; _yt.barAt = hoqGoPath(); _yt.btn = null; hoqYtPaint(); }
}
function hoqDeadHide(id) {
  const gone = hoqJsonLs('hoqLikeGone', {});
  delete gone[id];
  try { localStorage.setItem('hoqLikeGone', JSON.stringify(gone)); } catch (e) {}
  _dead.items = _dead.items.filter((x) => !(x.why === 'gone' && x.id === id));
  try { localStorage.setItem('hoqDeadCache', JSON.stringify(_dead)); } catch (e) {}
  hoqFlItems();
}

// The Discord actions belong beside the other now-playing actions, not floating
// over the page — as fixed FABs they parked on top of whatever sat bottom-right
// (the Reposts stat on the new track page). appendChild MOVES them, so their
// handlers survive. The player bar unmounts with playback and React re-renders
// it, so this re-mounts (and rebuilds, if React took the container with it).
function mountDiscordActions() {
  const host = document.querySelector('.playbackSoundBadge__actions');
  if (!host) return;
  if (!document.getElementById('hoq-playbtn')) { try { startPlayButton(); } catch (e) {} }
  if (!document.getElementById('hoq-share')) { try { startShareButton(); } catch (e) {} }
  for (const id of ['hoq-playbtn', 'hoq-share']) {
    const b = document.getElementById(id);
    if (!b) continue;
    if (b.parentElement !== host) host.appendChild(b);
    // Keep the tooltip in step with the button's own label (Share/Shared, …).
    const label = b.querySelector('span');
    if (label) b.title = label.textContent.trim();
  }
}

function startPlayButton() {
  if (document.getElementById('hoq-playbtn')) return;
  if (!document.getElementById('hoq-playbtn-style')) {
    const st = document.createElement('style');
    st.id = 'hoq-playbtn-style';
    st.textContent =
      // Lives in the player bar's action cluster, styled like SoundCloud's own
      // icon buttons there. Hidden while unmounted so it can never float loose.
      '#hoq-playbtn{display:none}' +
      '.playbackSoundBadge__actions #hoq-playbtn{display:inline-flex;align-items:center;justify-content:center;' +
      'width:30px;height:30px;margin-left:10px;padding:0;background:none;border:0;' +
      'border-radius:7px;cursor:pointer;color:#fff;flex:0 0 auto;' +
      'transition:color .15s ease,background .15s ease}' +
      '.playbackSoundBadge__actions #hoq-playbtn:hover{color:var(--sc-accent,#ff5500);background:rgba(255,255,255,0.09)}' +
      // Hairline before the pair so the Discord actions read as ours rather than
      // as two more of SoundCloud's own buttons.
      '.playbackSoundBadge__actions #hoq-playbtn{position:relative;margin-left:17px}' +
      '.playbackSoundBadge__actions #hoq-playbtn::before{content:"";position:absolute;left:-9px;' +
      'top:5px;bottom:5px;width:1px;background:rgba(255,255,255,0.15)}' +
      '.playbackSoundBadge__actions #hoq-playbtn svg{width:16px;height:16px;flex:0 0 auto}' +
      // The label becomes the tooltip once we're icon-only.
      '.playbackSoundBadge__actions #hoq-playbtn span{display:none}' +
      '.playbackSoundBadge__actions #hoq-playbtn.done{color:var(--sc-accent,#ff5500);cursor:default}' +
      '.playbackSoundBadge__actions #hoq-playbtn.done:hover{background:none}' +
      // Set by __hoqPlayResult when a request didn't reach Discord.
      '#hoq-playbtn.fail,.hoq-q.fail{color:#e5484d !important}';
    document.head.appendChild(st);
  }

  // the Discord mark (same as the track rows), so it never reads as a second play button
  const PLAY  = HOQ_Q_PLAY.slice(0, HOQ_Q_PLAY.indexOf('<span>'));
  const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

  const btn = document.createElement('button');
  btn.id = 'hoq-playbtn';

  // Viewing a track wins over what's playing, so this queues the song on screen
  // rather than whatever happens to be loaded in the player.
  const songKey = () => {
    const pt = pageTrackInfo();
    if (pt) return pt.url;
    const h = hoqNowHref();
    if (h) return h;
    const np = currentNowPlaying();
    return np.title ? (np.title + '|' + np.artist) : '';
  };

  // Writes only when the state flips (see startShareButton).
  let painted = '';
  const paint = (html) => { if (html !== painted) { painted = html; btn.innerHTML = html; } };
  const refresh = () => {
    if (btn.dataset.msg) return;
    const k = songKey(), queued = !!(k && k === _hoqLastQueued);
    btn.classList.toggle('done', queued);
    paint((queued ? CHECK : PLAY) + '<span>' + (queued ? 'Queued' : 'Play in Discord') + '</span>');
  };
  const flash = (txt) => {
    btn.dataset.msg = '1';
    paint(PLAY + '<span>' + txt + '</span>');
    setTimeout(() => { delete btn.dataset.msg; refresh(); }, 1600);
  };

  btn.onclick = () => {
    const k = songKey();
    if (!k) { flash('Nothing playing'); return; }
    // On a track page, queue THAT track; elsewhere fall back to now-playing.
    const pt = pageTrackInfo();
    let payload;
    if (pt) {
      const s = senderInfo();
      payload = {
        title: pt.title, artist: pt.artist, cover: pt.cover, url: pt.url,
        name: s.name, avatar: s.avatar, color: accentInt(), length: '',
      };
    } else {
      payload = shareCurrentSong();
    }
    // The bot needs a real track link to resolve; a title alone is no use.
    if (!payload.url) { flash('No track link'); return; }
    if (k === _hoqLastQueued) return;   // one request per track
    _hoqLastRowBtn = null;              // this request is the bar's, not a row's
    scPost('playreq:' + JSON.stringify(payload));
    // Optimistic: __hoqPlayResult undoes this if the host reports a failure.
    _hoqLastQueued = k;
    refresh();
  };
  btn._hoqFlash = flash;   // __hoqPlayResult shows the failure reason through this

  document.body.appendChild(btn);
  refresh();
  clearInterval(window.__hoqPlayIv);   // one timer, whichever copy is current (see startShareButton)
  window.__hoqPlayIv = setInterval(refresh, 1000);   // re-enables when the track changes
}

// Links/images that came from other people (feed, friends): plain https only, so a
// javascript: or data: URL can never run here (this page can command the app).
function hoqSafeUrl(u) { const t = String(u == null ? '' : u).trim(); return /^https:\/\/[^\s"'<>\\]+$/i.test(t) ? t : ''; }
function hoqEsc(s) { return String(s == null ? '' : s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])); }
// Cover art other people send (friends, jams): SoundCloud's image servers only. Any
// https image let whoever posted it learn the address of everyone whose app showed it.
function hoqScImg(u) { const t = hoqSafeUrl(u); return /^https:\/\/[a-z0-9-]+\.sndcdn\.com\//i.test(t) ? t : ''; }

// The C# host delivers everyone's presence here → render the friends feed.
// replay: drawing the list kept from before (the tab opening, a button changing),
// so its positions stay timed from when it arrived.
window.__hoqFriends = function (list, replay) {
  // Kept even when the tab hasn't been built yet: the phone asks once a minute, and
  // a list that came before Social first opened used to be dropped, leaving
  // "Checking who's listening…" for up to a minute (15 s on the PC).
  if (!replay) { window.__hoqFriendsLast = list; window.__hoqFriendsAt = Date.now(); }   // positions are "as of then": the 1 s tick moves them on
  const el = document.querySelector('.hoq-dc-friends');
  if (!el) return;
  const me = myId();
  const all = (Array.isArray(list) ? list : []).filter((f) => f.title);
  const others = all.filter((f) => f.id !== me);
  const mine = all.find((f) => f.id === me);
  // Rebuilt from scratch every poll. This used to `+=` onto whatever was there,
  // so with anyone else listening the whole list stacked up again every 15 s.
  if (!replay) hoqFollowTick(others);
  const fol = window.__hoqFollow, jamS = hoqJamSess();
  const esc = hoqEsc;
  const sec = el.closest('.hoq-dc-sec');
  const count = sec && sec.querySelector('.hoq-dc-count');
  if (count) count.textContent = others.length ? String(others.length) : '';
  const row = (f) => {
    const path = hoqTrackPath(f.url), prof = hoqSafeUrl(f.sc);
    const u = prof ? hoqScUser(prof, hoqFriendsAvatars) : null;
    const dur = +f.dur || 0;
    const inJam = !!(jamS && jamS.code === f.jam), along = !!(fol && fol.id === f.id);
    // Hosting a jam: join it. Otherwise listen along (needs their track link from
    // the server; not while you're in a jam, which already decides what plays).
    const act = f.jam
      ? '<button type="button" class="hoq-btn is-small hoq-dc-along hoq-dc-jamjoin' + (inJam ? ' is-on' : ' is-primary') + '" data-code="' + esc(f.jam) + '">' +
        hoqIc('users') + '<span>' + (inJam ? 'In their jam' : 'Join jam') + '</span></button>'
      : !jamS && path
        ? '<button type="button" class="hoq-btn is-small hoq-dc-along' + (along ? ' is-on' : '') + '" data-id="' + esc(f.id) + '" title="' +
          (along ? 'Stop listening along' : 'Play what ' + esc(f.name || 'they') + ' plays, in sync, until you pick something else') + '">' +
          hoqIc('headphones') + '<span>' + (along ? 'Listening' : 'Listen along') + '</span></button>'
        : '';
    return '<div class="hoq-fr' + (f.paused ? ' is-paused' : '') + '" data-id="' + esc(f.id) + '" data-pos="' + (+f.pos || 0) + '" data-age="' + (+f.age || 0) +
      '" data-rate="' + (+f.rate || 1) + '" data-dur="' + dur + '"' + (prof ? ' data-sc="' + esc(prof) + '"' : '') + '>' +
      '<div class="hoq-fr-cover"' + (path ? ' data-path="' + esc(path) + '" title="Open the song"' : '') + '><img src="' + (esc(hoqScImg(f.cover)) || HOQ_LOGO) + '" alt="">' +
      '<span class="hoq-eq"><i></i><i></i><i></i></span></div>' +
      '<div class="hoq-fr-body"><div class="hoq-fr-who"><img class="hoq-fr-av" alt=""' + (u && u.avatar ? ' src="' + esc(u.avatar) + '"' : ' hidden') + '>' +
      '<span class="hoq-fr-name"' + (prof ? ' data-url="' + esc(prof) + '" title="Open their SoundCloud profile"' : '') + '>' + esc(f.name || 'Someone') + '</span>' +
      '<span class="hoq-fr-state">' + (f.jam ? 'Hosting a jam' : f.paused ? 'Paused' : 'Listening') + '</span></div>' +
      '<div class="hoq-fr-song"' + (path ? ' data-path="' + esc(path) + '" title="Open the song"' : '') + '>' + esc(f.title) + (f.artist ? '<i> · ' + esc(f.artist) + '</i>' : '') + '</div>' +
      (dur > 0 ? '<div class="hoq-fr-prog"><span class="hoq-fr-pos">0:00</span><div class="hoq-dc-bar"><i></i></div><span>' + hoqClock(dur) + '</span></div>' : '') +
      '</div><div class="hoq-fr-act">' + act + '</div></div>';
  };
  // Your own line last: "nobody's listening" on its own looks just like the list
  // being broken, and seeing yourself in it proves presence is live.
  const you = mine && !mine.name
    ? '<div class="hoq-fr-note is-warn">Friends see you as “Someone”: sign in to SoundCloud, open Discord, or set a name in Settings → Your info.</div>'
    : mine ? '<div class="hoq-fr-note">Friends see you listening to <b>' + esc(mine.title) + '</b> as <b>' + esc(mine.name) + '</b>.</div>'
      : '<div class="hoq-fr-note">Friends see what you play here, while it plays.</div>';
  el.innerHTML = (fol ? '<div class="hoq-dc-follow"><span>' + hoqIc('headphones') + 'Listening along with <b>' + esc(fol.name) + '</b></span>' +
      '<button type="button" class="hoq-btn is-small hoq-dc-unfollow">' + hoqIc('stop') + '<span>Stop</span></button></div>' : '') +
    (others.length ? others.map(row).join('') : '<div class="hoq-fr-empty">Nobody else is listening right now.</div>') + you;
  el.querySelectorAll('.hoq-fr-name[data-url]').forEach((a) => a.addEventListener('click', () => hoqOpenSc(a.dataset.url)));
  el.querySelectorAll('[data-path]').forEach((a) => a.addEventListener('click', () => hoqOpenSc('https://soundcloud.com' + a.dataset.path)));
  el.querySelectorAll('.hoq-dc-jamjoin').forEach((b) => b.addEventListener('click', () => {
    const s = hoqJamSess();
    if (!s || s.code !== b.dataset.code) hoqJamJoin(b.dataset.code);
  }));
  el.querySelectorAll('.hoq-dc-along:not(.hoq-dc-jamjoin)').forEach((b) => b.addEventListener('click', () => {
    const f = others.find((x) => x.id === b.dataset.id);
    if (!f) return;
    if (window.__hoqFollow && window.__hoqFollow.id === f.id) hoqFollowStop(''); else hoqFollowStart(f);
    window.__hoqFriends(window.__hoqFriendsLast || list, true);
  }));
  const un = el.querySelector('.hoq-dc-unfollow');
  if (un) un.addEventListener('click', () => { hoqFollowStop(''); window.__hoqFriends(window.__hoqFriendsLast || list, true); });
  hoqFriendsTick();
  try { hoqJamRender(); } catch (e) {}   // the Jam card lists friends' jams and who to invite
};

// Friends' positions between polls (every 15 s), so their bars move like yours.
function hoqFriendsTick() {
  const el = document.querySelector('#hoq-discord.open .hoq-dc-friends');
  if (!el) return;
  const since = Date.now() - (window.__hoqFriendsAt || Date.now());
  el.querySelectorAll('.hoq-fr[data-dur]').forEach((r) => {
    const dur = +r.dataset.dur;
    if (!(dur > 0)) return;
    const moving = !r.classList.contains('is-paused');
    const pos = Math.min(dur, Math.max(0, +r.dataset.pos + (moving ? (+r.dataset.age + since) / 1000 * (+r.dataset.rate || 1) : 0)));
    const bar = r.querySelector('.hoq-fr-prog .hoq-dc-bar i'), t = r.querySelector('.hoq-fr-pos');
    if (bar) bar.style.width = (pos / dur * 100).toFixed(2) + '%';
    if (t) t.textContent = hoqClock(pos);
  });
}
// A friend's avatar arrived (hoqScUser): put it on their rows.
function hoqFriendsAvatars() {
  document.querySelectorAll('#hoq-discord .hoq-fr[data-sc]').forEach((r) => {
    const u = _scUsers.get(hoqSafeUrl(r.dataset.sc).replace(/\/+$/, ''));
    const img = r.querySelector('.hoq-fr-av');
    if (u && u !== 'wait' && u.avatar && img && img.hidden) { img.src = u.avatar; img.hidden = false; }
  });
}
// A soundcloud.com link from the Social tab opens in the app, the way SoundCloud's
// own links do (the tab closes); anything else goes to the browser.
function hoqOpenSc(url) {
  const p = hoqScPath(url);
  if (p == null) { scPost('open:' + url); return; }
  closeDiscord();
  hoqSoftNav(p);
}

// ---- Listen along ------------------------------------------------------------
// Follow a friend: play what they're playing, where they are in it, and keep
// following their next songs (checked each time the friends list refreshes, every
// 15 s). Changing the track yourself, or them going quiet, stops it.
function hoqTrackPath(u) {
  const t = hoqSafeUrl(u);
  if (!t) return '';
  try { const x = new URL(t); return /(^|\.)soundcloud\.com$/i.test(x.hostname) && x.pathname.split('/').filter(Boolean).length >= 2 ? x.pathname : ''; } catch (e) { return ''; }
}
function hoqFriendPos(f) {
  if (typeof f.pos !== 'number') return 0;
  return f.pos + (f.paused ? 0 : Math.max(0, +f.age || 0) / 1000 * (+f.rate || 1));
}
function hoqFollowStart(f) {
  window.__hoqFollow = { id: f.id, name: f.name || 'Someone', path: '' };
  try { window.__hoqUpdate && window.__hoqUpdate('notice', 'Listening along with ' + (f.name || 'Someone'), 'Their songs play here as they change. Change the track yourself to stop.'); } catch (e) {}
  hoqFollowTick([f]);
}
function hoqFollowStop(why) {
  const f = window.__hoqFollow; window.__hoqFollow = null;
  if (f && why) { try { window.__hoqUpdate && window.__hoqUpdate('notice', 'Stopped listening along', why); } catch (e) {} }
}
function hoqFollowTick(list) {
  const fol = window.__hoqFollow;
  if (!fol) return;
  const f = (list || []).find((x) => x.id === fol.id);
  // Gone from the list: stop. (This used to skip the stop whenever exactly one
  // other person was on, so following carried on after they'd left.)
  if (!f) { if (list) hoqFollowStop(fol.name + ' stopped listening.'); return; }
  const path = hoqTrackPath(f.url);
  if (!path) return;
  const mine = (() => { try { const h = npPublicUrl('.playbackSoundBadge__titleLink'); return h ? new URL(h).pathname : ''; } catch (e) { return ''; } })();
  const same = (a, b) => decodeURIComponent(a || '').toLowerCase() === decodeURIComponent(b || '').toLowerCase();
  // we'd already put their song on, and now something else is playing that they
  // aren't on: you picked a different track yourself
  if (fol.path && same(fol.path, path) && mine && !same(mine, path) && Date.now() - (fol.at || 0) > 20000) {
    hoqFollowStop('You changed the track.'); return;
  }
  if (!same(mine, path)) {
    fol.path = path; fol.at = Date.now();
    hoqPfOpenAndPlay(path, hoqFriendPos(f));
    return;
  }
  fol.path = path;
  // same song: pull our position back in line if it drifted
  const m = hoqMediaNow(), want = hoqFriendPos(f);
  if (m && m.playing && typeof f.pos === 'number' && Math.abs(m.pos - want) > 6 && m.dur > 0 && want < m.dur - 3) {
    hoqSeek(want);
  }
}

// ---- Jam ---------------------------------------------------------------------
// A shared listening session, like Spotify's Jam (server: proxy/friends-server.js
// /jam/*, reached through the host app, so desktop only). The host's app plays;
// everyone who joined follows its track, play/pause and seeks. Anyone in the jam
// adds songs to a shared queue, which the host's app plays in order as songs end.
// Joined with a 6-character code, or from Friends listening.
const HOQ_JQ_ADD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg><span>Add to Jam</span>';
const HOQ_JQ_DONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg><span>In the jam</span>';
let _jam = null, _jamAt = 0;                  // the jam's latest state, and when it arrived
let _jamRid = 0, _jamMsg = null, _jamRejoinAt = 0;
const _jamWait = new Map();
let _jamHost = { sent: '', sentAt: 0, adv: '', playingAt: 0, pending: null };
let _jamGuest = { applied: null, following: true, at: 0, fixAt: 0 };

function hoqJamSess() { try { const s = JSON.parse(localStorage.getItem('hoqJam')); return s && s.code && s.key ? s : null; } catch (e) { return null; } }
function hoqJamSave(s) { try { if (s) localStorage.setItem('hoqJam', JSON.stringify(s)); else localStorage.removeItem('hoqJam'); } catch (e) {} }
const hoqJamAuth = (s) => ({ code: s.code, id: s.id, key: s.key });
function hoqJamMe() {
  const me = hoqMe();
  // caps: this app can take the jam over (Pass the aux): older apps can't, and never get it
  return { id: myId(), name: (localStorage.getItem('hoqDiscord') || '').trim() || me.name || 'Someone', sc: hoqSafeUrl(localStorage.getItem('hoqSC') || me.url || ''), caps: ['aux'] };
}
// What friends see on your row: the jam you host, unless you've closed it to the list.
function hoqJamAdvert() { const s = hoqJamSess(); return s && s.host && localStorage.getItem('hoqJamOpen') !== '0' ? s.code : ''; }
const hoqSamePath = (a, b) => { try { return decodeURIComponent(a || '').toLowerCase() === decodeURIComponent(b || '').toLowerCase(); } catch (e) { return a === b; } };
function hoqJamMyUrl() { try { const h = npPublicUrl('.playbackSoundBadge__titleLink'); return h ? h.split(/[?#]/)[0] : ''; } catch (e) { return ''; } }
// Where the host is in the song right now: their report, plus how old it is.
function hoqJamWant(n) {
  if (!n || typeof n.pos !== 'number') return 0;
  return n.paused ? n.pos : n.pos + ((+n.age || 0) + (Date.now() - _jamAt)) / 1000 * (+n.rate || 1);
}

function hoqJamCall(op, body) {
  return new Promise((resolve) => {
    if (!hoqHasHost()) return resolve({ status: 0, body: null });
    const rid = 'j' + (++_jamRid);
    _jamWait.set(rid, resolve);
    setTimeout(() => { if (_jamWait.delete(rid)) resolve({ status: 0, body: null }); }, 15000);
    scPost('jam:req:' + JSON.stringify({ rid, op, body }));
  });
}
window.__hoqJamRes = function (rid, status, body) {
  const done = _jamWait.get(rid);
  if (done) { _jamWait.delete(rid); done({ status, body }); }
};

function hoqJamNote(msg, toast) {
  _jamMsg = msg ? { text: msg, until: Date.now() + 7000 } : null;
  const el = document.querySelector('#hoq-discord .hoq-jam-msg');
  if (el) el.textContent = msg || '';
  if (toast && msg) { try { window.__hoqUpdate && window.__hoqUpdate('notice', msg, typeof toast === 'string' ? toast : ''); } catch (e) {} }
}

async function hoqJamStart() {
  const old = hoqJamSess();
  if (old) await hoqJamLeave();
  const r = await hoqJamCall('start', hoqJamMe());
  if (r.status !== 200 || !r.body || !r.body.code) {
    return hoqJamNote(r.status === 429 ? 'Too many jams started just now. Try again in a few minutes.' : 'Couldn’t start a jam. Check your connection.');
  }
  hoqJamBegin({ code: r.body.code, key: r.body.key, id: myId(), host: true }, r.body.state);
}
// A jam code out of whatever was pasted: the code, an invite link
// (…/jam/ABC234, holdonquietly://jam/ABC234) or a whole invite message.
function hoqJamCodeFrom(t) {
  t = String(t || '').trim();
  const m = t.match(/jam[\/=:\s]+([A-Za-z0-9]{6})(?![A-Za-z0-9])/i) || t.match(/(?:^|[^A-Za-z0-9])([A-HJ-NP-Za-hj-np-z2-9]{6})(?![A-Za-z0-9])/);
  return (m ? m[1] : t).toUpperCase().replace(/[^A-Z0-9]/g, '');
}
// The link an invite carries: it opens a page that hands the jam to the app.
const hoqJamLink = (code) => 'https://sc.holdonquietly.com/jam/' + code;

// ---- Reactions and vote-skip ----
// Anyone in a jam can tap a reaction (a fixed few, the server checks) that floats by
// on everyone's screen, or vote to skip the song that's on; the host's app skips once
// half the jam agrees (hoqJamHostTick). The host's app says it can (caps), so guests
// of a host on an older app don't get a button that does nothing.
const HOQ_JAM_REACTS = ['🔥', '❤️', '😂', '😮', '👏', '💀'];
const HOQ_JAM_CAPS = ['skip', 'react'];
let _jamRxCode = '', _jamRxSeen = 0, _jamRxAt = 0;

function hoqJamFxCss() {
  if (document.getElementById('hoq-jam-fx-css')) return;
  const st = document.createElement('style');
  st.id = 'hoq-jam-fx-css';
  st.textContent =
    '#hoq-jam-fx{position:fixed;right:24px;bottom:170px;z-index:2147483500;pointer-events:none;display:flex;flex-direction:column;align-items:flex-end;gap:6px}' +
    '#hoq-jam-fx .hoq-jam-bub{display:flex;align-items:center;gap:7px;max-width:260px;padding:5px 12px 5px 7px;border-radius:999px;' +
    'background:rgba(20,20,24,.8);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.12);' +
    'box-shadow:0 8px 24px rgba(0,0,0,.4);color:#fff;font:600 12.5px/1.2 Inter,-apple-system,"Segoe UI",Arial,sans-serif;animation:hoqJamBub 2.8s ease-out forwards}' +
    '#hoq-jam-fx .hoq-jam-bub .e{font-size:21px;line-height:1}' +
    '#hoq-jam-fx .hoq-jam-bub .n{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '@keyframes hoqJamBub{0%{opacity:0;transform:translate(var(--x,0),14px) scale(.85)}12%{opacity:1;transform:translate(var(--x,0),0) scale(1)}' +
    '75%{opacity:1;transform:translate(var(--x,0),-24px)}100%{opacity:0;transform:translate(var(--x,0),-38px)}}' +
    '@media (prefers-reduced-motion:reduce){#hoq-jam-fx .hoq-jam-bub{animation:hoqJamBubFade 2.8s linear forwards}}' +
    '@keyframes hoqJamBubFade{0%,80%{opacity:1}100%{opacity:0}}';
  (document.head || document.documentElement).appendChild(st);
}

// One reaction floating up over the player, then gone.
function hoqJamBubble(e, who) {
  if (window.top !== window || !document.body) return;
  hoqJamFxCss();
  let box = document.getElementById('hoq-jam-fx');
  if (!box) { box = document.createElement('div'); box.id = 'hoq-jam-fx'; document.body.appendChild(box); }
  while (box.children.length >= 6) box.firstChild.remove();
  const b = document.createElement('div');
  b.className = 'hoq-jam-bub';
  b.style.setProperty('--x', Math.round(Math.random() * 30 - 15) + 'px');
  const em = document.createElement('span'); em.className = 'e'; em.textContent = e;
  const nm = document.createElement('span'); nm.className = 'n'; nm.textContent = who;
  b.append(em, nm);
  box.appendChild(b);
  setTimeout(() => b.remove(), 2900);
}

// New reactions in a jam state: each once. On joining (or a new jam) the ones already
// there are skipped, and your own showed when you tapped.
function hoqJamReactsShow(st) {
  const list = Array.isArray(st && st.reacts) ? st.reacts : [];
  const newest = list.reduce((m, r) => Math.max(m, +r.n || 0), 0);
  if (_jamRxCode !== st.code) { _jamRxCode = st.code; _jamRxSeen = newest; return; }
  const me = myId();
  for (const r of list) {
    if (!(+r.n > _jamRxSeen)) continue;
    if (r.byId !== me && +r.age < 6000 && HOQ_JAM_REACTS.indexOf(r.e) !== -1) hoqJamBubble(r.e, String(r.by || 'Someone'));
  }
  _jamRxSeen = Math.max(_jamRxSeen, newest);
}

async function hoqJamReact(e) {
  const s = hoqJamSess();
  if (!s || HOQ_JAM_REACTS.indexOf(e) === -1 || Date.now() - _jamRxAt < 650) return;
  _jamRxAt = Date.now();
  hoqJamBubble(e, 'You');
  const r = await hoqJamCall('react', Object.assign(hoqJamAuth(s), { e }));
  if (r.status !== 200 && r.status !== 429) hoqJamNote('Couldn’t send that reaction.');
}

// on: true votes to skip the song that's on, false takes the vote back.
async function hoqJamVote(on) {
  const s = hoqJamSess();
  if (!s) return;
  const r = await hoqJamCall('skip', Object.assign(hoqJamAuth(s), { on }));
  if (r.status === 200 && r.body && r.body.code === s.code) { _jam = r.body; _jamAt = Date.now(); hoqJamRender(null, true); return; }
  hoqJamNote(r.status === 409 ? 'Nothing’s playing to skip.' : 'Couldn’t vote right now.');
}

// ---- Invites ----
// Anyone in a jam can invite a friend who's on now (Jam card → Invite). The friend's
// app collects its invites every 20 s with a private key it sends along with its
// presence (hoqIk), shows a heads-up with Join, and lists them in the Jam card.
let _jamInvites = [];                 // [{ code, from, sc, at }] waiting for this app
const _jamInvSeen = new Set();        // codes already announced
const _jamInvGone = new Set();        // codes dismissed
const _jamInvited = new Set();        // code|friend id: invites this app sent
function hoqInviteKey() {
  let k = '';
  try { k = localStorage.getItem('hoqIk') || ''; } catch (e) {}
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(k)) {
    const a = new Uint8Array(18);
    crypto.getRandomValues(a);
    k = Array.from(a, (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b & 63]).join('');
    try { localStorage.setItem('hoqIk', k); } catch (e) {}
  }
  return k;
}
async function hoqJamInvitesPoll() {
  if (!hoqHasHost() || window.top !== window) return;
  if (hoqJamSess()) { if (_jamInvites.length) { _jamInvites = []; hoqJamRender(); } return; }
  const r = await hoqJamCall('invites', { id: myId(), ik: hoqInviteKey() });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.invites)) return;
  const next = r.body.invites.filter((iv) => iv && /^[A-HJ-NP-Z2-9]{6}$/.test(iv.code) && !_jamInvGone.has(iv.code)).slice(0, 5);
  const was = _jamInvites.map((x) => x.code).join();
  _jamInvites = next;
  for (const iv of next) {
    if (_jamInvSeen.has(iv.code)) continue;
    _jamInvSeen.add(iv.code);
    try { window.__hoqUpdate && window.__hoqUpdate('invite', iv.from || 'A friend', iv.code); } catch (e) {}
  }
  if (next.map((x) => x.code).join() !== was) hoqJamRender();
}
setInterval(() => { hoqJamInvitesPoll().catch(() => {}); }, 20000);   // async: a try here would catch nothing

// A holdonquietly:// link reached the app (Program.cs OpenLink): join the jam. A
// guest goes straight to the host's song, so a heads-up says where you are.
window.__hoqOpenLink = async function (kind, code) {
  if (kind !== 'jam' || !/^[A-HJ-NP-Z2-9]{6}$/.test(String(code || ''))) return;
  const was = hoqJamSess();
  if (was && was.code === code) return;
  await hoqJamJoin(code);
  const s = hoqJamSess();
  const host = _jam && (_jam.members || []).find((m) => m.host);
  try {
    if (s && s.code === code) window.__hoqUpdate('notice', 'You’re in ' + (host && !s.host ? host.name + '’s' : 'the') + ' jam', 'Everyone in it hears the same song. Social → Jam shows who’s in and what’s next.');
    else window.__hoqUpdate('notice', 'Couldn’t join that jam', (_jamMsg && _jamMsg.text) || 'It may have ended.');
  } catch (e) {}
};

// Jams this app could join right now: invites first, then friends hosting one.
function hoqJamOffers() {
  const me = myId(), seen = new Set(), out = [];
  for (const iv of _jamInvites) if (!seen.has(iv.code)) { seen.add(iv.code); out.push({ code: iv.code, name: iv.from || 'A friend', sc: iv.sc, invite: true }); }
  for (const f of (window.__hoqFriendsLast || [])) {
    if (f && f.jam && f.id !== me && !seen.has(f.jam)) { seen.add(f.jam); out.push({ code: f.jam, name: f.name || 'Someone', sc: f.sc, title: f.title }); }
  }
  return out;
}
// A person's round picture: their SoundCloud avatar once known, else their initial.
function hoqJamAvatar(name, sc, cls) {
  const n = String(name || '?').trim() || '?';
  let h = 0;
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const u = sc ? hoqScUser(sc, () => hoqJamRender(null, true)) : null;
  return '<span class="hoq-jam-av' + (cls ? ' ' + cls : '') + '" style="--h:' + h + '" title="' + hoqEsc(n) + '">' +
    (u && u.avatar ? '<img src="' + hoqEsc(u.avatar) + '" alt="">' : hoqEsc(n.slice(0, 1).toUpperCase())) + '</span>';
}

async function hoqJamJoin(code, quiet) {
  code = hoqJamCodeFrom(code);
  if (code.length !== 6) { if (!quiet) hoqJamNote('A jam code is 6 letters and numbers.'); return; }
  const old = hoqJamSess();
  if (old && old.code !== code) await hoqJamLeave();
  // Already in this one: the server lets an id that's in back in only with its key.
  const r = await hoqJamCall('join', Object.assign({ code }, hoqJamMe(), old && old.code === code ? { key: old.key } : {}));
  if (r.status !== 200 || !r.body || !r.body.key) {
    const inUse = r.status === 409 && r.body && r.body.error === 'already in';
    if (quiet) return hoqJamClear(inUse ? 'This app is in the jam from somewhere else.' : 'The jam ended.', true);
    return hoqJamNote(r.status === 404 ? 'No jam with that code. It may have ended.' : inUse ? 'You’re already in that jam from another window or PC. Try again in a minute or two.' : r.status === 409 ? 'That jam is full.' : r.status === 429 ? 'Slow down a sec, then try again.' : 'Couldn’t join. Check your connection.');
  }
  const st = r.body.state;
  hoqJamBegin({ code: r.body.code, key: r.body.key, id: myId(), host: !!(st && st.host === myId()) }, st);
}
function hoqJamBegin(sess, state) {
  if (window.__hoqFollow) hoqFollowStop('');   // a jam takes over from listening along
  hoqJamSave(sess);
  const log = hoqJsonLs('hoqJamLog', null);
  if (!log || log.code !== sess.code) { hoqJamLogDone(); try { localStorage.setItem('hoqJamLog', JSON.stringify({ code: sess.code, at: Date.now(), host: '', items: [] })); } catch (e) {} }
  hoqJamLogNow(state);
  _jam = state || null; _jamAt = Date.now();
  _jamHost = { sent: '', sentAt: 0, adv: '', playingAt: 0, pending: null };
  _jamGuest = { applied: null, following: true, at: 0, fixAt: 0 };
  scPost('jam:watch:' + JSON.stringify(hoqJamAuth(sess)));
  _lastRpc = '';   // friends see the jam on your row with the next presence update
  hoqJamRender();
  if (!sess.host) hoqJamFollow(true);
}
async function hoqJamLeave() {
  const s = hoqJamSess();
  if (!s) return;
  hoqJamClear('');
  await hoqJamCall(s.host ? 'end' : 'leave', hoqJamAuth(s));
}
function hoqJamClear(msg, toast) {
  hoqJamLogDone();
  hoqJamSave(null);
  _jam = null;
  scPost('jam:unwatch');
  _lastRpc = '';
  hoqJamRender();
  if (msg) hoqJamNote(msg, toast);
}

// The host app's long-poll hands every change here.
window.__hoqJam = function (st) {
  const s = hoqJamSess();
  if (!s || !st || typeof st !== 'object') return;
  if (st.ended) {
    // Dropped while the PC slept past the guest timeout: try to get back in. At most
    // once in 5 minutes: the same account in the jam on two PCs knocks the other
    // out with every join, and a rejoin each time kept them at it forever.
    if (st.why === 'removed' && Date.now() - _jamRejoinAt > 5 * 60 * 1000) { _jamRejoinAt = Date.now(); hoqJamJoin(s.code, true); return; }
    return hoqJamClear(st.why === 'removed' ? 'You were dropped from the jam.' : s.host ? 'Your jam ended.' : 'The jam ended.', true);
  }
  if (st.code !== s.code) return;
  // an answer that was overtaken on the way (it could flip the host back)
  if (_jam && _jam.code === st.code && st.v < _jam.v) return;
  // Pass the aux: the host changed, to this app or from it
  const hostNow = st.host === s.id;
  if (hostNow !== !!s.host) {
    s.host = hostNow;
    hoqJamSave(s);
    _jamHost = { sent: '', sentAt: 0, adv: '', playingAt: Date.now(), pending: null };
    _jamGuest = { applied: null, following: true, at: 0, fixAt: 0 };
    _jamAuxOpen = false;
    _lastRpc = '';   // friends see the jam on the new host's row
    const hm = (st.members || []).find((m) => m.host);
    hoqJamNote(hostNow ? 'You’re the host now. The jam plays what you play.' : (hm ? hm.name : 'Someone') + ' is the host now.', true);
  }
  _jam = st; _jamAt = Date.now();
  hoqJamLogNow(st);
  try { hoqJamReactsShow(st); } catch (e) {}
  hoqJamRender();
  hoqJamFollow(false);
};

// ---- Phone: a remote for the PC ----
// The PC app (Settings → Phone → Phone remote) reports what it plays to the proxy;
// here, on the phone site's Social page, that shows with play / pause, previous,
// next, a seek bar and the volume, which go back the same way (proxy/pair-server.js,
// /__hoq/pc). Asked only while Social is on screen.
let _pc = { v: -1, st: null, at: 0, age: 0, loop: false, seen: false, err: 0, volAt: 0 };
const hoqPcSees = () => {
  const p = document.getElementById('hoq-discord'), H = document.documentElement;
  return !!p && H.classList.contains('hoq-mobile') && H.classList.contains('hoq-tab') && p.dataset.pane === 'social' && !document.hidden && hoqOnProxy();
};
async function hoqPcLoop() {
  if (_pc.loop) return;
  _pc.loop = true;
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    while (hoqPcSees()) {
      if (document.cookie.indexOf('oauth_token=') < 0) { _pc.err = 401; hoqPcRender(); await nap(5000); continue; }
      let r = null;
      try { r = await fetch('/__hoq/pc?v=' + _pc.v, { credentials: 'same-origin', signal: AbortSignal.timeout(40000) }); } catch (e) {}
      const d = r && r.ok ? await r.json().catch(() => null) : null;
      if (!d) { _pc.err = r ? r.status : 0; hoqPcRender(); await nap(r && r.status === 401 ? 30000 : 5000); continue; }
      Object.assign(_pc, { v: d.v, st: d.pc, at: Date.now(), age: +d.age || 0, err: 0 });
      if (d.pc) _pc.seen = true;
      hoqPcRender();
    }
  } finally { _pc.loop = false; }
}
function hoqPcPos() {
  const st = _pc.st;
  if (!st) return 0;
  const p = st.paused ? st.pos : st.pos + _pc.age + (Date.now() - _pc.at) / 1000;
  return Math.max(0, st.dur > 0 ? Math.min(st.dur, p) : p);
}
async function hoqPcCmd(c) {
  const st = _pc.st;
  // shown at once; the PC's own report follows
  if (st && (c === 'play' || c === 'pause')) { st.pos = hoqPcPos(); _pc.age = 0; _pc.at = Date.now(); st.paused = c === 'pause'; hoqPcRender(); }
  try {
    const r = await fetch('/__hoq/pc/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ c }), credentials: 'same-origin' });
    const d = r.ok ? await r.json().catch(() => null) : null;
    if (d && d.pc === false) { _pc.st = null; hoqPcRender(); }
  } catch (e) {}
}
function hoqPcRender() {
  const sec = document.querySelector('#hoq-discord .hoq-pc-sec'), box = sec && sec.querySelector('.hoq-pc');
  if (!box) return;
  const st = _pc.st, esc = hoqEsc;
  sec.classList.toggle('is-off', _pc.err === 401);
  sec.classList.toggle('is-hint', !st);
  // the card goes first, the hint last (the phone's page is one plain column: no order)
  const body = sec.parentElement;
  if (body && (st ? body.firstElementChild !== sec : body.lastElementChild !== sec)) { if (st) body.prepend(sec); else body.appendChild(sec); }
  if (!st) {
    if (box.dataset.k !== 'hint' + _pc.seen) {
      box.dataset.k = 'hint' + _pc.seen;
      box.innerHTML = '<div class="hoq-pc-hint">' + hoqIc('monitor') + '<span>' + (_pc.seen ? 'Your PC isn’t playing through holdonquietly right now.'
        : 'Control the music on your PC from here: in holdonquietly on your PC, turn on Settings → Phone → Phone remote.') + '</span></div>';
    }
    return;
  }
  if (!box.querySelector('.hoq-pc-card')) {
    box.dataset.k = 'card';
    box.innerHTML = '<div class="hoq-pc-card"><div class="hoq-pc-top"><img alt=""><div class="hoq-pc-txt"><b></b><span></span></div></div>' +
      '<div class="hoq-pc-bar" role="slider" aria-label="Seek"><i></i></div><div class="hoq-pc-times"><span class="a">0:00</span><span class="b">0:00</span></div>' +
      '<div class="hoq-pc-ctl"><button type="button" data-c="prev" aria-label="Previous">' + hoqIc('prev') + '</button>' +
      '<button type="button" class="hoq-pc-pp" aria-label="Play"></button>' +
      '<button type="button" data-c="next" aria-label="Next">' + hoqIc('skip') + '</button></div>' +
      '<label class="hoq-pc-vol">' + hoqIc('headphones') + '<input type="range" min="0" max="100" step="1" aria-label="Volume on your PC"></label></div>';
    box.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => hoqPcCmd(b.dataset.c)));
    box.querySelector('.hoq-pc-pp').addEventListener('click', () => { const s = _pc.st; if (s) hoqPcCmd(s.paused ? 'play' : 'pause'); });
    const bar = box.querySelector('.hoq-pc-bar');
    bar.addEventListener('click', (e) => {
      const s = _pc.st, r = bar.getBoundingClientRect();
      if (!s || !(s.dur > 0) || !r.width) return;
      const at = Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * s.dur);
      s.pos = at; _pc.age = 0; _pc.at = Date.now(); hoqPcPaint();
      hoqPcCmd('seek:' + at);
    });
    const vol = box.querySelector('.hoq-pc-vol input');
    let vt = 0;
    vol.addEventListener('input', () => {
      _pc.volAt = Date.now();   // while you drag, the PC's reports don't move it back
      clearTimeout(vt);
      vt = setTimeout(() => hoqPcCmd('vol:' + vol.value), 200);
    });
  }
  box.querySelector('img').src = hoqScImg(st.cover) || HOQ_LOGO;
  box.querySelector('.hoq-pc-txt b').textContent = st.title || 'Nothing playing';
  box.querySelector('.hoq-pc-txt span').textContent = st.title ? st.artist || '' : 'Play something on your PC';
  const pp = box.querySelector('.hoq-pc-pp'), want = st.paused || !st.title ? 'play' : 'pause';
  if (pp.dataset.ic !== want) { pp.dataset.ic = want; pp.innerHTML = hoqIc(want); pp.setAttribute('aria-label', want === 'play' ? 'Play' : 'Pause'); }
  const vol = box.querySelector('.hoq-pc-vol');
  vol.style.display = st.vol >= 0 ? '' : 'none';   // (its display: flex would beat `hidden`)
  if (st.vol >= 0 && Date.now() - _pc.volAt > 2500) vol.querySelector('input').value = String(st.vol);
  hoqPcPaint();
}
function hoqPcPaint() {
  const box = document.querySelector('#hoq-discord .hoq-pc-card'), st = _pc.st;
  if (!box || !st) return;
  const pos = hoqPcPos();
  box.querySelector('.hoq-pc-bar i').style.width = (st.dur > 0 ? Math.min(100, pos / st.dur * 100) : 0) + '%';
  box.querySelector('.hoq-pc-times .a').textContent = hoqClock(pos);
  box.querySelector('.hoq-pc-times .b').textContent = st.dur > 0 ? hoqClock(st.dur) : '';
}
if (window.top === window) setInterval(() => { if (hoqPcSees()) { hoqPcLoop(); hoqPcPaint(); } }, 1000);

// ---- What a jam played, to keep as a playlist once it's over ----
// Every app in a jam writes down the songs it saw play (hoqJamLog). When the jam
// ends or you leave, that list waits on the Jam card (hoqJamDone, a week) with
// "Save as a playlist": a private SoundCloud playlist, made the way SoundCloud's own
// "Create playlist" makes one (its playlist model's save).
function hoqJamLogNow(st) {
  const n = st && st.now;
  const log = hoqJsonLs('hoqJamLog', null);
  if (!log || !st || log.code !== st.code) return;
  const hm = (st.members || []).find((m) => m.host);
  if (hm && !log.host) log.host = hm.name;
  if (n && n.url && hoqTrackPath(n.url) && !log.items.some((x) => hoqSamePath(hoqTrackPath(x.url), hoqTrackPath(n.url)))) {
    if (log.items.length >= 300) return;
    log.items.push({ url: n.url, title: String(n.title || ''), artist: String(n.artist || ''), cover: n.cover || '' });
  } else if (!hm || log.host === hm.name) return;
  try { localStorage.setItem('hoqJamLog', JSON.stringify(log)); } catch (e) {}
}
function hoqJamLogDone() {
  const log = hoqJsonLs('hoqJamLog', null);
  try { localStorage.removeItem('hoqJamLog'); } catch (e) {}
  if (log && log.items && log.items.length >= 2) { try { localStorage.setItem('hoqJamDone', JSON.stringify(Object.assign(log, { ended: Date.now() }))); } catch (e) {} }
}
function hoqJamDoneNow() {
  const d = hoqJsonLs('hoqJamDone', null);
  return d && Array.isArray(d.items) && d.items.length && Date.now() - (d.ended || 0) < 7 * 86400000 ? d : null;
}
let _jamSaving = false;
async function hoqJamSavePlaylist() {
  const d = hoqJamDoneNow(), P = hoqScPlaylistModel();
  if (!d || _jamSaving) return;
  if (!hoqScAuth()) return hoqJamNote('Sign in to SoundCloud to save it.');
  if (!P) return hoqJamNote('SoundCloud isn’t ready yet. Try again in a moment.');
  _jamSaving = true; hoqJamRender(null, true);
  try {
    const tracks = [];
    let k = 0;
    const items = d.items.slice(0, 200);
    const got = new Array(items.length);
    const worker = async () => { while (k < items.length) { const i = k++; got[i] = await hoqScApi('/resolve?url=' + encodeURIComponent(items[i].url), true); } };
    await Promise.all([worker(), worker(), worker()]);
    for (const t of got) if (t && t.kind === 'track' && t.id && !tracks.some((x) => x.id === t.id)) tracks.push(t);
    if (!tracks.length) throw new Error('none');
    const day = new Date(d.at || d.ended).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const title = ('Jam' + (d.host ? ' with ' + d.host : '') + ' · ' + day).slice(0, 100);
    const pl = new P({ title, sharing: 'private', tracks }, { parse: true });
    await new Promise((res, rej) => {
      setTimeout(() => rej(new Error('slow')), 30000);   // a request that never answers
      const x = pl.save(null, { success: res, error: () => rej(new Error('refused')) });
      if (x && x.fail) x.fail(() => rej(new Error('refused')));
    });
    const url = hoqSafeUrl(pl.get('permalink_url') || '');
    try { localStorage.setItem('hoqJamDone', JSON.stringify(Object.assign(d, { saved: url || 'yes', savedTitle: title }))); } catch (e) {}
    hoqJamNote('Saved as “' + title + '” (private), ' + tracks.length + (tracks.length === 1 ? ' song.' : ' songs.'), true);
  } catch (e) {
    hoqJamNote(e.message === 'none' ? 'None of those songs are on SoundCloud any more.' : e.message === 'slow' ? 'SoundCloud didn’t answer. Check your playlists before trying again.' : 'SoundCloud didn’t take it. Try again in a moment.', true);
  } finally { _jamSaving = false; hoqJamRender(null, true); }
}

// ---- Pass the aux: the host hands the jam to someone in it ----
let _jamAuxOpen = false;
async function hoqJamPass(to) {
  const s = hoqJamSess();
  if (!s || !s.host) return;
  const r = await hoqJamCall('pass', Object.assign(hoqJamAuth(s), { to }));
  if (r.status === 200 && r.body && r.body.code) { window.__hoqJam(r.body); return; }
  hoqJamNote(r.status === 409 ? 'Their app can’t host yet. They need to update holdonquietly first.' : r.status === 404 ? 'They’ve left the jam.' : 'Couldn’t pass it. Check your connection.', true);
}

async function hoqJamAdd(info) {
  const s = hoqJamSess();
  if (!s || !info || !info.url) return false;
  const r = await hoqJamCall('add', Object.assign(hoqJamAuth(s), {
    track: { url: info.url, title: info.title, artist: info.artist, cover: info.cover, dur: info.dur || 0 },
  }));
  if (r.status === 200 && r.body && r.body.code) {
    _jam = r.body; _jamAt = Date.now();
    hoqJamNote('Added “' + info.title + '” to the jam.');
    hoqJamRender();
    return true;
  }
  hoqJamNote(r.status === 409 ? 'The jam’s queue is full.' : r.status === 400 ? 'That one can’t go in the jam (only public SoundCloud tracks).' : 'Couldn’t add that one. Check your connection.', true);
  return false;
}
async function hoqJamRemove(qid) {
  const s = hoqJamSess();
  if (!s) return;
  const r = await hoqJamCall('remove', Object.assign(hoqJamAuth(s), { qid }));
  if (r.status === 200 && r.body && r.body.code) { _jam = r.body; _jamAt = Date.now(); hoqJamRender(); }
}
function hoqJamNowInfo() {
  const np = currentNowPlaying(), url = hoqJamMyUrl();
  return np.title && url ? { url, title: np.title, artist: np.artist, cover: np.cover, dur: playerProgress().dur } : null;
}

// Host: start a song from the jam's queue for everyone.
function hoqJamPlay(item) {
  const s = hoqJamSess(), path = item && hoqTrackPath(item.url);
  if (!s || !s.host || !path) return;
  _jamHost.pending = { url: item.url, until: Date.now() + 15000 };
  _jamHost.sent = ''; _jamHost.adv = '';
  hoqPfOpenAndPlay(path, 0);
  hoqJamCall('now', Object.assign(hoqJamAuth(s), {
    qid: item.qid, now: { url: item.url, title: item.title, artist: item.artist, cover: item.cover, pos: 0, dur: item.dur || 0, paused: false, rate: 1 },
    caps: HOQ_JAM_CAPS,
  }));
}

// Host, every second: tell the jam what's playing (on any change, and every 8 s),
// and as a song ends, start the next one from the queue.
function hoqJamHostTick(s) {
  const H = _jamHost, now = Date.now();
  const np = currentNowPlaying(), pr = playerProgress(), url = hoqJamMyUrl();
  if (!pr.paused) H.playingAt = now;
  if (pr.pos < 5) H.adv = '';
  // a queued song we just started: wait for it, or the old one would be reported back
  if (H.pending) {
    if (url && hoqSamePath(hoqTrackPath(url), hoqTrackPath(H.pending.url))) H.pending = null;
    else if (now < H.pending.until) return;
    else if (!H.pending.retried) {
      // it didn't start: once more, before going back to reporting what plays
      H.pending.retried = true; H.pending.until = now + 15000;
      hoqPfOpenAndPlay(hoqTrackPath(H.pending.url), 0);
      return;
    } else H.pending = null;
  }
  const q = (_jam && _jam.queue) || [];
  // Half the jam voted to skip the song that's on: the next queued one, else
  // SoundCloud's own next song. Once per song.
  const sk = _jam && _jam.skip, cur = _jam && _jam.now;
  // the jam has moved on from the song it skipped (its votes are gone with it): that
  // song can be voted off again if it comes round later
  if (H.skipped && cur && cur.url !== H.skipped) H.skipped = '';
  if (sk && cur && url && Array.isArray(sk.votes) && sk.votes.length >= (+sk.need || 1) && H.skipped !== cur.url &&
      hoqSamePath(hoqTrackPath(url), hoqTrackPath(cur.url))) {
    H.skipped = cur.url;
    hoqJamBubble('⏭', 'Skipped by vote');
    if (q.length) return hoqJamPlay(q[0]);
    const nb = document.querySelector('.playControls__next, .skipControl__next');
    if (nb) nb.click();
    return;
  }
  if (q.length && url && pr.dur > 0 && pr.pos >= pr.dur - 3 && now - H.playingAt < 5000 && H.adv !== url) {
    H.adv = url;
    return hoqJamPlay(q[0]);
  }
  let rate = 1;
  try { rate = hoqFxState().speed || 1; } catch (e) {}
  const sig = url && np.title ? [url, pr.paused, rate].join('|') : 'none';
  if (sig === H.sent && now - H.sentAt < 8000) return;
  H.sent = sig; H.sentAt = now;
  hoqJamCall('now', Object.assign(hoqJamAuth(s), {
    now: sig === 'none' ? null : { url, title: np.title, artist: np.artist, cover: np.cover, pos: pr.pos, dur: pr.dur, paused: pr.paused, rate },
    caps: HOQ_JAM_CAPS,
  }));
}

// Guest: act on what the host changed (another song, play/pause, a seek), once
// per change, so pausing or adjusting on your side isn't fought every second.
function hoqJamFollow(force) {
  const s = hoqJamSess();
  if (!s || s.host || !_jam) return;
  const G = _jamGuest, n = _jam.now;
  if (force) { G.following = true; G.applied = null; }
  if (!G.following || !n || !n.url) return;
  const path = hoqTrackPath(n.url);
  if (!path) return;
  const want = hoqJamWant(n), anchor = Date.now() - want * 1000 / (+n.rate || 1);
  const mine = hoqJamMyUrl(), onIt = !!mine && hoqSamePath(hoqTrackPath(mine), path);
  const pr = playerProgress();
  let A = G.applied;
  if (!A || A.url !== n.url || (!A.open && !n.paused)) {
    if (!onIt) {
      if (n.paused) { G.applied = { url: n.url, paused: true, anchor, open: false }; return; }   // starts when they press play
      G.before = mine; G.tries = 0;   // what was on, to tell "it didn't start" from "you changed it"
      hoqPfOpenAndPlay(path, want); G.at = Date.now();
      G.applied = { url: n.url, paused: false, anchor, open: true };
      return;
    }
    // already on that song (joining, or back to the jam): line up play/pause and position
    A = { url: n.url, paused: pr.paused, anchor: Infinity, open: true };
  }
  if (!onIt) return;
  if (n.paused !== A.paused) {
    if (pr.paused !== n.paused) { const b = document.querySelector('.playControls__play'); if (b) b.click(); }
  } else if (!n.paused && Math.abs(anchor - A.anchor) > 5000) {
    const m = hoqMediaNow();   // the host jumped within the song
    if (m && m.playing && m.dur > 0 && want < m.dur - 3) hoqSeek(want);
  }
  G.applied = { url: n.url, paused: n.paused, anchor, open: true };
}

// Guest, every second: notice when you've gone off on your own, and pull a
// drifting position back in line now and then.
function hoqJamGuestTick() {
  const G = _jamGuest, A = G.applied;
  if (!G.following || !A || !A.open || !_jam || !_jam.now) return;
  const since = Date.now() - G.at;
  if (since < 12000) return;   // we only just put this song on
  const mine = hoqJamMyUrl();
  // Still on what was playing before (or nothing), not the jam's song: it didn't
  // start. Put it on again, twice at most, rather than deciding you'd gone off
  // on your own and dropping you out of the jam.
  // (Not while a Go+ song is being found on YouTube: opening it again starts that over.)
  if (!_jam.now.paused && (G.tries || 0) < 2 && (!mine || hoqSamePath(hoqTrackPath(mine), hoqTrackPath(G.before || '')))
      && !(mine && hoqSamePath(hoqTrackPath(mine), hoqTrackPath(A.url)))
      && !(_yt && hoqSamePath(_yt.path, hoqTrackPath(A.url)))) {
    G.tries = (G.tries || 0) + 1; G.at = Date.now();
    const path = hoqTrackPath(A.url);
    if (path) hoqPfOpenAndPlay(path, hoqJamWant(_jam.now));
    return;
  }
  if (since < 20000) return;
  // Off on your own for 8 s straight. Shorter, and your own autoplay at the end
  // of a song (before the host's next one lands) looked like leaving.
  if (mine && !hoqSamePath(hoqTrackPath(mine), hoqTrackPath(A.url))) {
    if (!G.offSince) G.offSince = Date.now();
    if (Date.now() - G.offSince > 8000) { G.following = false; G.offSince = 0; hoqJamRender(); }
    return;
  }
  G.offSince = 0;
  const n = _jam.now, m = hoqMediaNow();
  if (!mine || n.paused || !m || !m.playing || Date.now() - G.fixAt < 30000) return;
  const want = hoqJamWant(n);
  if (Math.abs(m.pos - want) > 8 && m.dur > 0 && want < m.dur - 3) { G.fixAt = Date.now(); hoqSeek(want); }
}

function hoqJamTick() {
  const s = hoqJamSess();
  if (!s || !_jam) return;
  if (s.host) hoqJamHostTick(s); else hoqJamGuestTick();
}

// The jam you were last in, on the idle card: save what it played, or let it go.
function hoqJamDoneHtml() {
  const d = hoqJamDoneNow();
  if (!d) return '';
  const n = d.items.length, esc = hoqEsc;
  return '<div class="hoq-jam-list hoq-jam-done"><em>Your last jam' + (d.host ? ' (' + esc(d.host) + ' hosting)' : '') + '</em>' +
    '<div class="hoq-jam-pick"><span class="hoq-jam-done-ic">' + hoqIc('music') + '</span><span><b>' + n + ' songs</b> · ' +
    esc(d.items.slice(0, 3).map((x) => x.title).join(', ')) + (n > 3 ? '…' : '') + '</span>' +
    (d.saved ? '<button type="button" class="hoq-btn is-small is-done hoq-jam-saved"' + (d.saved === 'yes' ? ' disabled' : '') + '>' + hoqIc('check') + '<span>Saved</span></button>'
      : '<button type="button" class="hoq-btn is-small is-primary hoq-jam-save"' + (_jamSaving ? ' disabled' : '') + '>' + hoqIc('listplus') + '<span>' + (_jamSaving ? 'Saving…' : 'Save as a playlist') + '</span></button>') +
    '<button type="button" class="hoq-btn is-small is-ghost is-icon hoq-jam-forget" title="' + (d.saved ? 'Hide' : 'Don’t save it') + '">' + hoqIc('x') + '</button></div></div>';
}

// The Jam card in Social. `root`: the panel while it's still being built (not in
// the page yet, so a page-wide lookup finds nothing).
function hoqJamRender(root, force) {
  const box = (root || document).querySelector('.hoq-jam-sec .hoq-jam');
  if (!box) return;
  const s = hoqJamSess(), esc = hoqEsc;
  const msg = _jamMsg && Date.now() < _jamMsg.until ? _jamMsg.text : '';
  const on = (sel, fn) => box.querySelectorAll(sel).forEach((b) => b.addEventListener('click', fn));
  if (!s) {
    // Idle: start one, or join with a code or a link; invites and friends' jams below.
    const offers = hoqJamOffers();
    const done = hoqJamDoneNow();
    const key = 'idle|' + offers.map((o) => o.code + (o.invite ? 'i' : '')).join(',') + '|' + (done ? done.code + (done.saved ? 's' : '') + _jamSaving : '');
    if (force || box.dataset.k !== key || !box.querySelector('.hoq-jam-idle')) {
      const old = box.querySelector('.hoq-jam-input'), typed = old ? old.value : '';
      box.dataset.k = key;
      box.innerHTML = '<div class="hoq-jam-idle">' +
        '<div class="hoq-jam-hero"><div class="hoq-jam-icon">' + hoqIc('users') + '</div><div class="hoq-jam-htext"><b>Listen together</b>' +
        '<span>Start a jam and friends who join hear what you play, in sync. Anyone in it can add songs.</span></div></div>' +
        '<button type="button" class="hoq-btn is-primary hoq-jam-start">' + hoqIc('play') + '<span>Start a jam</span></button>' +
        '<div class="hoq-jam-or">or join one</div>' +
        '<div class="hoq-jam-joinrow"><input class="hoq-jam-input" placeholder="Jam code or invite link" spellcheck="false" autocomplete="off">' +
        '<button type="button" class="hoq-btn hoq-jam-join">Join</button></div>' +
        (offers.length ? '<div class="hoq-jam-list"><em>Jams you can join</em>' + offers.map((o) =>
          '<div class="hoq-jam-pick' + (o.invite ? ' is-invite' : '') + '">' + hoqJamAvatar(o.name, o.sc) +
          '<span><b>' + esc(o.name) + '</b> ' + (o.invite ? 'invited you' : 'is hosting' + (o.title ? ' · ' + esc(o.title) : '')) + '</span>' +
          '<button type="button" class="hoq-btn is-small is-primary hoq-jam-pickjoin" data-code="' + esc(o.code) + '">Join</button>' +
          (o.invite ? '<button type="button" class="hoq-btn is-small is-ghost is-icon hoq-jam-dismiss" data-code="' + esc(o.code) + '" title="Dismiss the invite">' + hoqIc('x') + '</button>' : '') +
          '</div>').join('') + '</div>' : '') +
        hoqJamDoneHtml() +
        '<div class="hoq-jam-msg"></div></div>';
      const inp = box.querySelector('.hoq-jam-input');
      inp.value = typed;
      on('.hoq-jam-start', () => hoqJamStart());
      on('.hoq-jam-join', () => hoqJamJoin(inp.value));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') hoqJamJoin(inp.value); });
      on('.hoq-jam-pickjoin', (e) => hoqJamJoin(e.currentTarget.dataset.code));
      on('.hoq-jam-save', () => hoqJamSavePlaylist());
      on('.hoq-jam-saved', () => { const d = hoqJamDoneNow(); if (d && d.saved && d.saved !== 'yes') { try { hoqSoftNav(new URL(d.saved).pathname); } catch (e) {} } });
      on('.hoq-jam-forget', () => { try { localStorage.removeItem('hoqJamDone'); } catch (e) {} hoqJamRender(null, true); });
      on('.hoq-jam-dismiss', (e) => {
        const c = e.currentTarget.dataset.code;
        _jamInvGone.add(c);
        _jamInvites = _jamInvites.filter((x) => x.code !== c);
        hoqJamRender();
      });
    }
    box.querySelector('.hoq-jam-msg').textContent = msg;
    return;
  }
  if (!_jam) {
    box.dataset.k = '';
    box.innerHTML = '<div class="hoq-jam-top"><div class="hoq-jam-title"><b>Jam ' + esc(s.code) + '</b><span>Connecting…</span></div>' +
      '<button type="button" class="hoq-btn is-small is-danger hoq-jam-leave">' + hoqIc('leave') + '<span>' + (s.host ? 'End jam' : 'Leave') + '</span></button></div>';
    on('.hoq-jam-leave', () => hoqJamLeave());
    return;
  }
  const me = myId(), J = _jam, members = J.members || [], queue = J.queue || [], n = J.now;
  const hostM = members.find((m) => m.host) || { name: 'Someone' };
  const others = members.length - 1;
  const quiet = (+J.hostAge || 0) > 45000;
  let status;
  if (s.host) status = others ? (others === 1 ? '1 person is listening with you' : others + ' people are listening with you') : 'Invite friends to listen with you';
  else if (quiet) status = esc(hostM.name) + ' hasn’t been heard from in a bit…';
  else if (!_jamGuest.following) status = 'You’re playing something else. <button type="button" class="hoq-jam-back">Back to the jam</button>';
  else status = n ? (n.paused ? esc(hostM.name) + ' paused' : 'Listening with ' + esc(hostM.name)) : 'Waiting for ' + esc(hostM.name) + ' to play something';
  // friends who are on now and not in it yet: one click invites them
  const inIt = new Set(members.map((m) => m.id));
  const canInvite = (window.__hoqFriendsLast || []).filter((f) => f && f.title && f.id !== me && !inIt.has(f.id)).slice(0, 6);
  const page = pageTrackInfo(), mineNow = hoqJamNowInfo();
  const canTake = members.filter((m) => m.id !== me && m.aux);
  const key = [J.code, J.v, quiet, _jamGuest.following, msg, _jamAuxOpen, canTake.length, canInvite.map((f) => f.id + (_jamInvited.has(J.code + '|' + f.id) ? '+' : '')).join(','),
    page ? page.url : '', mineNow ? mineNow.url : ''].join('|');
  if (!force && box.dataset.k === key) return;
  box.dataset.k = key;
  const cover = (u) => esc(hoqScImg(u)) || HOQ_LOGO;
  const nowRow = n
    ? '<div class="hoq-jam-row is-now' + (n.paused ? ' is-paused' : '') + '"><img src="' + cover(n.cover) + '" alt=""><div class="hoq-jam-rt"><b>' + esc(n.title) + '</b><small>' + esc(n.artist) + '</small></div>' +
      '<span class="hoq-eq" title="' + (n.paused ? 'Paused' : 'Playing') + '"><i></i><i></i><i></i></span></div>'
    : '<div class="hoq-jam-empty">' + (s.host ? 'Play something and everyone in the jam hears it.' : 'Waiting for ' + esc(hostM.name) + ' to play something.') + '</div>';
  const qRow = (q) => '<div class="hoq-jam-row"><img src="' + cover(q.cover) + '" alt=""><div class="hoq-jam-rt"><b>' + esc(q.title) + '</b><small>' +
    esc(q.artist) + ' · added by ' + (q.byId === me ? 'you' : esc(q.by)) + '</small></div>' +
    (s.host ? '<button type="button" class="hoq-btn is-small is-ghost is-icon hoq-jam-playq" data-qid="' + (+q.qid) + '" title="Play it now">' + hoqIc('play') + '</button>' : '') +
    (s.host || q.byId === me ? '<button type="button" class="hoq-btn is-small is-ghost is-icon hoq-jam-x" data-qid="' + (+q.qid) + '" title="Take it out">' + hoqIc('x') + '</button>' : '') + '</div>';
  // under the song: reactions, and a vote to skip it (when the host's app can act on votes)
  const sk = J.skip, votes = sk && Array.isArray(sk.votes) ? sk.votes : [], voted = votes.indexOf(me) !== -1;
  const reactBar = n
    ? '<div class="hoq-jam-react">' + HOQ_JAM_REACTS.map((e) => '<button type="button" class="hoq-jam-rx" data-e="' + e + '" title="React with ' + e + '">' + e + '</button>').join('') +
      (sk && sk.on ? '<button type="button" class="hoq-btn is-small hoq-jam-vote' + (voted ? ' is-done' : ' is-ghost') + '" title="' +
        (voted ? 'Take back your vote' : 'Skips once half the jam votes') + '">' + hoqIc('skip') + '<span>' + (voted ? 'Voted to skip' : 'Vote to skip') +
        ' · ' + votes.length + '/' + (+sk.need || 1) + '</span></button>' : '') + '</div>'
    : '';
  box.innerHTML =
    '<div class="hoq-jam-top"><div class="hoq-jam-title"><b>' + (s.host ? 'Your jam' : esc(hostM.name) + '’s jam') + '</b><span>' + status + '</span></div>' +
    '<button type="button" class="hoq-btn is-small is-danger hoq-jam-leave">' + hoqIc('leave') + '<span>' + (s.host ? 'End jam' : 'Leave') + '</span></button></div>' +
    '<div class="hoq-jam-people">' + members.map((m) => hoqJamAvatar(m.id === me ? 'You' : m.name, m.sc, m.host ? 'is-host' : '')).join('') +
    '<em>' + esc(members.map((m) => (m.id === me ? 'You' : m.name) + (m.host ? ' (host)' : '')).join(', ')) + '</em>' +
    (s.host && others ? '<button type="button" class="hoq-btn is-small is-ghost hoq-jam-aux' + (_jamAuxOpen ? ' is-done' : '') + '" title="Make someone else the host">' + hoqIc('crown') + '<span>Pass the aux</span></button>' : '') + '</div>' +
    (s.host && _jamAuxOpen ? '<div class="hoq-jam-list hoq-jam-auxlist"><em>Who plays next? They become the host, and you listen along.</em>' +
      members.filter((m) => m.id !== me).map((m) => '<div class="hoq-jam-pick">' + hoqJamAvatar(m.name, m.sc) + '<span><b>' + esc(m.name) + '</b>' + (m.aux ? '' : ' · needs to update the app') + '</span>' +
        '<button type="button" class="hoq-btn is-small' + (m.aux ? ' is-primary' : '') + ' hoq-jam-passto" data-id="' + esc(m.id) + '"' + (m.aux ? '' : ' disabled') + '>' + hoqIc('crown') + '<span>Make host</span></button></div>').join('') + '</div>' : '') +
    '<div class="hoq-jam-invite"><span><small>Code</small><b class="hoq-jam-code">' + esc(J.code) + '</b></span>' +
    '<button type="button" class="hoq-btn is-small hoq-jam-copy" title="Copy a link friends click to join">' + hoqIc('link') + '<span>Copy invite link</span></button></div>' +
    (canInvite.length ? '<div class="hoq-jam-list"><em>Friends on now</em>' + canInvite.map((f) => {
      const sent = _jamInvited.has(J.code + '|' + f.id);
      return '<div class="hoq-jam-pick">' + hoqJamAvatar(f.name || 'Someone', f.sc) + '<span><b>' + esc(f.name || 'Someone') + '</b>' + (f.title ? ' · ' + esc(f.title) : '') + '</span>' +
        '<button type="button" class="hoq-btn is-small hoq-jam-inv' + (sent ? ' is-done' : '') + '" data-id="' + esc(f.id) + '"' + (sent ? ' disabled' : '') + '>' +
        (sent ? hoqIc('check') + '<span>Invited</span>' : hoqIc('send') + '<span>Invite</span>') + '</button></div>';
    }).join('') + '</div>' : '') +
    '<div class="hoq-jam-sub"><span>Now playing</span></div>' + nowRow + reactBar +
    '<div class="hoq-jam-sub"><span>Up next' + (queue.length ? ' · ' + queue.length : '') + '</span>' +
    (s.host && queue.length ? '<button type="button" class="hoq-btn is-small is-ghost hoq-jam-skip">' + hoqIc('skip') + '<span>Play next now</span></button>' : '') + '</div>' +
    '<div class="hoq-jam-q">' + (queue.length ? queue.map(qRow).join('') : '<div class="hoq-jam-empty">Nothing queued yet. Add songs with the + on any track, or right-click one.</div>') + '</div>' +
    '<div class="hoq-jam-add">' + (mineNow ? '<button type="button" class="hoq-btn is-small hoq-jam-addnow">' + hoqIc('plus') + '<span>Add what’s playing</span></button>' : '') +
    (page && (!mineNow || page.url !== mineNow.url) ? '<button type="button" class="hoq-btn is-small hoq-jam-addpage">' + hoqIc('plus') + '<span>Add this page’s track</span></button>' : '') + '</div>' +
    (s.host ? '<label class="hoq-jam-open"><span>Friends can see it and join from Friends listening</span><input type="checkbox" class="hoq-rp-sw"' + (localStorage.getItem('hoqJamOpen') !== '0' ? ' checked' : '') + '></label>' : '') +
    '<div class="hoq-jam-msg">' + esc(msg) + '</div>';
  on('.hoq-jam-copy', () => {
    hoqCopy('Join my jam on holdonquietly: ' + hoqJamLink(J.code) + '\n(or in the app: Social → Jam → code ' + J.code + ')');
    hoqJamNote('Invite link copied. Paste it to your friends.');
  });
  on('.hoq-jam-inv', async (e) => {
    const b = e.currentTarget, to = b.dataset.id;
    b.disabled = true;
    const r = await hoqJamCall('invite', Object.assign(hoqJamAuth(s), { to }));
    if (r.status === 200) { _jamInvited.add(J.code + '|' + to); hoqJamRender(null, true); return; }
    b.disabled = false;
    hoqJamNote(r.status === 404 ? 'They’re not on right now.' : r.status === 429 ? 'Slow down a sec, then try again.' : 'Couldn’t send the invite.');
  });
  on('.hoq-jam-leave', () => hoqJamLeave());
  on('.hoq-jam-aux', () => { _jamAuxOpen = !_jamAuxOpen; hoqJamRender(null, true); });
  on('.hoq-jam-passto', (e) => { const b = e.currentTarget; b.disabled = true; hoqJamPass(b.dataset.id); });
  on('.hoq-jam-skip', () => { if (queue[0]) hoqJamPlay(queue[0]); });
  on('.hoq-jam-playq', (e) => { const q = queue.find((x) => x.qid === +e.currentTarget.dataset.qid); if (q) hoqJamPlay(q); });
  on('.hoq-jam-x', (e) => hoqJamRemove(+e.currentTarget.dataset.qid));
  on('.hoq-jam-addnow', () => hoqJamAdd(hoqJamNowInfo()));
  on('.hoq-jam-addpage', () => hoqJamAdd(pageTrackInfo()));
  on('.hoq-jam-back', () => { hoqJamFollow(true); hoqJamRender(); });
  on('.hoq-jam-rx', (e) => hoqJamReact(e.currentTarget.dataset.e));
  on('.hoq-jam-vote', () => hoqJamVote(!voted));
  const open = box.querySelector('.hoq-jam-open input');
  if (open) open.addEventListener('change', () => { try { localStorage.setItem('hoqJamOpen', open.checked ? '1' : '0'); } catch (e) {} _lastRpc = ''; });
}

// "+" on every track row while you're in a jam (gone again when you aren't).
function addJamButtons(d) {
  if (!hoqJamSess()) { d.querySelectorAll('.hoq-jq').forEach((b) => b.remove()); return; }
  let rows;
  try { rows = d.querySelectorAll(HOQ_TRACK_ROWS); } catch (e) { return; }
  rows.forEach((row) => {
    if (row.querySelector('.hoq-jq') || row.closest('.modal')) return;
    let info = null;
    for (const a of row.querySelectorAll('a[href]')) { info = trackLinkInfo(a); if (info) break; }
    if (!info) return;
    const b = d.createElement('button');
    const group = row.querySelector('.soundActions .sc-button-group');
    b.className = group ? 'hoq-jq hoq-jq-in sc-button sc-button-secondary sc-button-small sc-button-icon sc-button-responsive' : 'hoq-jq';
    b.type = 'button';
    b.title = 'Add to Jam';
    b.innerHTML = HOQ_JQ_ADD;
    b.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();   // don't let the row navigate or start playing
      if (b.classList.contains('done')) return;
      b.classList.add('done');
      if (await hoqJamAdd(info)) { b.innerHTML = HOQ_JQ_DONE; b.title = 'In the jam'; } else b.classList.remove('done');
    });
    if (group) { group.insertBefore(b, group.querySelector('.hoq-q') || group.querySelector('.sc-button-more') || null); return; }
    try { if (d.defaultView.getComputedStyle(row).position === 'static') row.style.position = 'relative'; } catch (e) {}
    row.appendChild(b);
  });
}

// ---------------------------------------------------------------------------
// Spotify-style horizontal volume slider (0-100), replacing SoundCloud's
// vertical hover popup. Drives every media element's volume directly.
// ---------------------------------------------------------------------------
function updateVolFill(sl) {
  sl.style.background = 'linear-gradient(to right, var(--sc-accent, #ff5500) ' +
    sl.value + '%, rgba(255,255,255,0.22) ' + sl.value + '%)';
}
function buildVolume() {
  const v = document.querySelector('.volume');
  if (!v || v.querySelector('.hoq-vol')) return;
  const sl = document.createElement('input');
  sl.type = 'range'; sl.className = 'hoq-vol'; sl.min = '0'; sl.max = '100'; sl.step = '1';
  sl.value = String(Math.round((window.__scGetVolume ? window.__scGetVolume() : 1) * 100));

  // Live percent readout — always visible, updates as you move (no hover needed).
  const pct = document.createElement('span');
  pct.className = 'hoq-vol-pct';
  pct.textContent = sl.value + '%';

  // Popup that appears from the speaker icon; holds the slider + live percent.
  const pop = document.createElement('div');
  pop.className = 'hoq-vol-pop';
  pop.appendChild(sl);
  pop.appendChild(pct);

  const apply = () => {
    if (window.__scSetVolume) window.__scSetVolume(sl.value / 100);
    pct.textContent = sl.value + '%';
    updateVolFill(sl);
  };
  updateVolFill(sl);
  sl.addEventListener('input', apply);

  // Keep the popup open while dragging even if the cursor slips out of the icon.
  sl.addEventListener('pointerdown', () => pop.classList.add('hoq-show'));
  window.addEventListener('pointerup', () => pop.classList.remove('hoq-show'));

  // Scroll anywhere over the volume control (icon or popup) to nudge it, and
  // briefly flash the popup so you can see the %.
  let hideT;
  const flash = () => { pop.classList.add('hoq-show'); clearTimeout(hideT); hideT = setTimeout(() => pop.classList.remove('hoq-show'), 1000); };
  const wheel = (e) => {
    e.preventDefault();
    sl.value = String(Math.max(0, Math.min(100, +sl.value + (e.deltaY < 0 ? 3 : -3))));
    apply();
    flash();
  };
  v.addEventListener('wheel', wheel, { passive: false });

  // Grace period so the popup doesn't vanish the instant the cursor leaves the
  // icon on its way up to the slider (pure CSS :hover was too twitchy).
  let leaveT;
  const showPop = () => { clearTimeout(leaveT); pop.classList.add('hoq-show'); };
  const hidePop = () => { clearTimeout(leaveT); leaveT = setTimeout(() => pop.classList.remove('hoq-show'), 550); };
  v.addEventListener('mouseenter', showPop);
  v.addEventListener('mouseleave', hidePop);
  pop.addEventListener('mouseenter', showPop);
  pop.addEventListener('mouseleave', hidePop);

  v.appendChild(pop);
}

// ---------------------------------------------------------------------------
// Text/DOM fallbacks for clutter whose class names are randomized
// ---------------------------------------------------------------------------
function removeClutter() {
  try { buildDiscordTab(); } catch (e) {}
  try { setupOutputPicker(); } catch (e) {}
  try { setupEqPicker(); } catch (e) {}
  try { setupMiniMode(); } catch (e) {}
  try { setupUpdateBtn(); } catch (e) {}
  try { setupProfileExtras(); } catch (e) {}
  try { buildVolume(); } catch (e) {}
  try { moveFans(); } catch (e) {}
  document.documentElement.classList.toggle('hoq-feed', /\/feed/i.test(location.pathname));
  // GO MOBILE heading
  document
    .querySelectorAll('h1,h2,h3,h4,.sidebarHeader__title,.sc-type-h5')
    .forEach((h) => {
      const t = (h.textContent || '').trim().toLowerCase();
      if (t === 'go mobile' || t === 'get the app') {
        const box = h.closest('.sidebarModule, section') || h.parentElement;
        if (box) box.style.display = 'none';
      }
    });
  // Footer legal links
  const legal = Array.from(document.querySelectorAll('a')).find(
    (a) => (a.textContent || '').trim().toLowerCase() === 'legal'
  );
  if (legal) {
    const foot = legal.closest('footer, .footer, nav, ul') || legal.parentElement;
    if (foot) foot.style.display = 'none';
  }

  // Run each removal isolated so one failure can't stop the others.
  const safe = (fn) => { try { fn(); } catch (e) {} };
  // Structural containers we must NEVER hide (hiding these breaks whole pages,
  // e.g. the profile header lives in an .l-container).
  const STRUCT_SEL =
    '.l-container, .l-content, #content, main, .header, .l-fixed-top, ' +
    '.l-listen-wrapper, .l-about, .l-user, .userInfoBar, ' +
    '.l-user-hero, .profileHeader, .profileHeaderBackground, .profileHeaderInfo';
  const isStruct = (el) => !!(el && el.matches && el.matches(STRUCT_SEL));
  // A user's own "Artist Pro" / "Next Pro" BADGE is not an upsell. The text
  // match below used to hit it and climb up to the profile header's name block
  // (name, city, badge all gone). Never hide anything that is, sits inside, or
  // holds a profile header / creator badge / user card.
  const PROTECT_IN = '.l-user-hero, .profileHeader, .creatorBadge, .sc-status-label, .userBadge, .userBadgeListItem, .soundTitle, .userInfoBar';
  const PROTECT_HAS = '.creatorBadge, .sc-status-label, .profileHeaderInfo__userName, .userBadge__usernameLink';
  const isProtected = (el) => !!(el.closest(PROTECT_IN) || el.querySelector(PROTECT_HAS));
  // undo earlier hides that hit protected things
  document.querySelectorAll('[data-schid]').forEach((el) => {
    if (isProtected(el)) { el.style.display = ''; el.removeAttribute('data-schid'); }
  });
  // Hide + tag so diagnostics can tell OUR hides from SoundCloud's own.
  const kill = (el) => {
    if (!el || isStruct(el) || isProtected(el)) return;
    el.style.display = 'none';
    el.setAttribute('data-schid', '1');
  };

  // Repaint leftover SoundCloud-orange badges/dots/text to the accent color.
  safe(recolorOrange);

  // 0) Kill embedded-module + ad IFRAMES (Artist Tools = the "credit-tracker"
  //    iframe; ad banners = velvetcake / google). Our code can't reach inside a
  //    cross-origin iframe, but we CAN hide the iframe element + its wrapper.
  safe(() => {
    // NOTE: velvetcake/banner? is the PROFILE HEADER banner — never block it.
    const KILL_FRAMES = [
      'credit-tracker', 'adtrafficquality',
      'googlesyndication', 'doubleclick', '/promoted',
    ];
    document.querySelectorAll('iframe').forEach((f) => {
      const src = f.src || '';
      if (!KILL_FRAMES.some((k) => src.includes(k))) return;
      // Climb up through wrappers that exist only to hold this iframe.
      let n = f;
      while (
        n.parentElement &&
        n.parentElement !== document.body &&
        n.parentElement.children.length === 1
      ) {
        n = n.parentElement;
      }
      kill(n);
      kill(f);
    });
  });

  // Leaf-ish elements whose trimmed text includes any phrase (<= maxLen chars).
  const findByText = (phrases, maxLen) =>
    Array.from(
      document.querySelectorAll('a,button,span,strong,div,h1,h2,h3,h4,li,p')
    ).filter((el) => {
      const t = (el.textContent || '').trim().toLowerCase();
      return t && t.length <= maxLen && phrases.some((p) => t.includes(p));
    });

  // Climb up while the container stays "just this thing" (text stays short),
  // so we hide the whole banner/module box without swallowing the sidebar.
  const hideBox = (el, limit) => {
    let n = el;
    for (let i = 0; i < 6 && n.parentElement; i++) {
      const p = n.parentElement;
      if (p === document.body || isStruct(p)) break; // never climb into page structure
      if ((p.textContent || '').trim().length > limit) break;
      n = p;
    }
    kill(n);
  };

  // 1) ARTIST TOOLS module (label shares its row with an "in 15 days" pill, so
  //    match by "includes" then climb until the block also contains the tools).
  safe(() => {
    const label = findByText(['artist tools', 'artist shortcuts'], 30)[0];
    if (!label) return;
    let n = label;
    for (let i = 0; i < 9 && n.parentElement; i++) {
      n = n.parentElement;
      const tt = (n.textContent || '').toLowerCase();
      if (tt.includes('distribute') && tt.includes('master')) {
        kill(n);
        return;
      }
    }
    hideBox(label, 80); // fallback
  });

  // 2) Artist Pro / upgrade / creator upsell banners (sidebar + inline).
  safe(() => {
    findByText(
      ['artist pro', 'go pro', 'upgrade now', 'fuel your growth',
       'creator benefits', 'get unlimited access', 'unlimited access with',
       'climb the leaderboard', 'complete the steps'],
      90
    ).forEach((el) => hideBox(el, 160));
  });

  // 3) Full-width promo/notification bars near the very top (incl. their X),
  //    and any empty leftover bar with just a close button.
  safe(() => {
    document.querySelectorAll('div,section,aside').forEach((el) => {
      if (el.id === 'sc-titlebar') return;
      const r = el.getBoundingClientRect();
      if (r.top > 150 || r.width < window.innerWidth * 0.5) return;
      if (r.height < 20 || r.height > 130) return;
      if (el.querySelector('input')) return; // never touch the search bar
      const hasClose = el.querySelector(
        'button[aria-label*="lose" i], [title*="lose" i], .g-icon-close, .close'
      );
      if (!hasClose) return;
      const txt = (el.textContent || '').replace(/\s/g, '').toLowerCase();
      const isPromo = /upgrade|artistpro|fuelyourgrowth|get\$|creatorbenefits|unlimited/.test(txt);
      if (isPromo) kill(el); // only clear promo bars, never blank ones
    });
  });

  // 5) Onboarding coachmark bubbles ("Tap the heart…", "OK, got it").
  safe(() => {
    const btn = Array.from(document.querySelectorAll('button, a')).find((b) => {
      const t = (b.textContent || '').trim().toLowerCase();
      return t === 'ok, got it' || t === 'got it' || t === 'ok got it';
    });
    if (btn) hideBox(btn, 160);
    findByText(['tap the heart', 'tap the button to'], 90).forEach((el) => hideBox(el, 160));
  });

  // 6) "Connect with artists in your scene" collaborator-promo module.
  safe(() => {
    const label = findByText(
      ['connect with artists in your scene', 'exchange feedback and find'], 60
    )[0];
    if (!label) return;
    let n = label;
    for (let i = 0; i < 7 && n.parentElement; i++) {
      n = n.parentElement;
      if (/module|section|lazyLoad|lazyLoadingList/i.test(n.className || '')) {
        kill(n);
        return;
      }
    }
    hideBox(label, 200);
  });

  // 4) Header promo links: "Get $15", "Artist Studio", "Go Pro".
  safe(() => {
    document
      .querySelectorAll('.header a, .header button, header a, header button, nav a')
      .forEach((a) => {
        const t = (a.textContent || '').trim().toLowerCase();
        if (t.startsWith('get $') || t === 'artist studio' || t === 'go pro' || t === 'try artist pro') {
          kill(a);
        }
      });
  });
  // Push SoundCloud's fixed top bar below our titlebar so nothing (e.g. the
  // Upload button) tucks under it. Detect ANY fixed, full-width, top-anchored
  // bar — not just .header — but never our own injected UI.
  safe(() => {
    document.querySelectorAll('header, nav, div').forEach((el) => {
      // (our own UI too: the compact player's Bar/Name layouts are exactly a
      // short full-width fixed bar and got shoved 34px down)
      if (el.closest('#sc-titlebar, #sc-palette, #sc-ad-badge, [id^="hoq-"]')) return;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed') return;
      const r = el.getBoundingClientRect();
      if (r.top < TITLEBAR_H && r.width > window.innerWidth * 0.8 &&
          r.height > 30 && r.height < 90) {
        el.style.top = TITLEBAR_H + 'px';
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 3D tilt: home tiles lean toward the cursor for a "3D site" feel.
// Event-delegated (tiles load lazily) + only on the home/discover pages.
// ---------------------------------------------------------------------------
// Ctrl+Shift+C forwards to the host, which opens the real DevTools and turns on
// its element inspector (Overlay.setInspectMode) so hover/click selects nodes in
// the Elements panel. (Ctrl+Shift+E was dropped — it's AMD ReLive's record key.)
function setupInspectKey() {
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === 'C' || e.key === 'c')) {
      e.preventDefault(); e.stopPropagation(); scPost('inspect');
    }
  }, true);
}

// Header "play SoundCloud out of <device>" picker. Routes the whole app's audio
// to a chosen output (e.g. your headphones) via setSinkId on SoundCloud's own
// AudioContext — independent of the Windows default device. Listing devices by
// name needs a one-time audio permission (a Chromium rule); the mic stream is
// requested only to unlock the labels and stopped immediately, never read.
function setupOutputPicker() {
  const supported = !!(window.AudioContext && window.AudioContext.prototype &&
    typeof window.AudioContext.prototype.setSinkId === 'function');
  if (!supported) return;                                   // no sink switching here
  if (document.documentElement.classList.contains('hoq-mobile')) return; // phones route at the OS level
  if (document.getElementById('hoq-out-btn')) return;       // idempotent

  const nav = document.querySelector('.header__userNav');
  const anchor = nav || document.querySelector('.header__right');
  if (!anchor) return;                                      // header not ready yet — caller retries

  if (!document.getElementById('hoq-out-css')) {
    const st = document.createElement('style');
    st.id = 'hoq-out-css';
    st.textContent = `
      /* Sized + coloured to match SoundCloud's own header icons (notifications /
         messages): 38x46, rgb(153,153,153), 22px glyph, recolour-only on hover
         (no hover box), so it reads as native. Accent when a device is pinned. */
      #hoq-out-btn { display:inline-flex; align-items:center; justify-content:center;
        width:38px; height:46px; margin:0; padding:0; border:0;
        background:transparent; color:rgb(153,153,153); cursor:pointer;
        transition:color .14s ease; }
      #hoq-out-btn:hover { color:#fff; }
      #hoq-out-btn.on { color:var(--sc-accent,#ff5500); }
      #hoq-out-btn svg { width:22px; height:22px; }
      #hoq-out-menu { position:fixed; z-index:2147483000; width:310px; max-height:calc(100vh - 80px); overflow-y:auto;
        padding:6px; border-radius:14px; box-sizing:border-box;
        background:rgba(12,12,16,0.78); border:1px solid rgba(255,255,255,0.09);
        box-shadow:0 18px 52px rgba(0,0,0,0.55);
        backdrop-filter:blur(24px) saturate(1.5); -webkit-backdrop-filter:blur(24px) saturate(1.5);
        color:#e7e7ed; font-family:Inter,-apple-system,Arial,sans-serif;
        opacity:0; transform:translateY(-6px) scale(.98); pointer-events:none;
        transition:opacity .13s ease, transform .13s ease; }
      #hoq-out-menu.show { opacity:1; transform:none; pointer-events:auto; }
      #hoq-out-menu button { font-family:inherit; }
      .hoq-out-head { padding:8px 10px 8px; font-size:13px; font-weight:600; color:#ececf1; }
      .hoq-out-group { padding:10px 10px 4px; font-size:11px; font-weight:500; color:#7d7d88; }
      .hoq-out-sep { height:1px; margin:4px 6px; background:rgba(255,255,255,0.07); }
      .hoq-out-item { display:flex; align-items:center; gap:10px; width:100%; box-sizing:border-box; min-height:44px;
        padding:6px 10px 6px 7px; border:0; border-radius:9px; background:transparent; color:#e2e2e8;
        text-align:left; cursor:pointer; transition:background .12s ease; }
      .hoq-out-item:hover { background:rgba(255,255,255,0.06); }
      .hoq-out-ic { flex:0 0 30px; width:30px; height:30px; border-radius:8px; display:grid; place-items:center;
        background:rgba(255,255,255,0.06); color:#a6a6b0; transition:background .12s ease, color .12s ease; }
      .hoq-out-ic svg { width:16px; height:16px; }
      .hoq-out-txt { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:1px; }
      .hoq-out-txt b, .hoq-out-txt small { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .hoq-out-txt b { font-size:13px; font-weight:500; color:#ececf1; }
      .hoq-out-txt small { font-size:11px; color:#7d7d88; }
      .hoq-out-item .tick { width:14px; height:14px; flex:0 0 14px; color:var(--sc-accent,#ff5500); opacity:0; }
      .hoq-out-item.sel { background:color-mix(in srgb, var(--sc-accent,#ff5500) 13%, transparent); }
      .hoq-out-item.sel .tick { opacity:1; }
      .hoq-out-item.sel .hoq-out-txt b { color:#fff; font-weight:600; }
      .hoq-out-item.sel .hoq-out-ic { background:color-mix(in srgb, var(--sc-accent,#ff5500) 22%, transparent); color:var(--sc-accent,#ff5500); }
      .hoq-out-locked { padding:6px 10px 4px; }
      .hoq-out-enable { display:inline-flex; align-items:center; height:30px; padding:0 13px; border:0; border-radius:8px;
        cursor:pointer; font-size:12.5px; font-weight:600; color:#fff; background:var(--sc-accent,#ff5500); }
      .hoq-out-note { padding:8px 10px 6px; font-size:11px; line-height:1.45; color:#7d7d88; }
      .hoq-out-msg { padding:6px 10px 4px; font-size:11.5px; color:color-mix(in srgb, var(--sc-accent,#ff5500) 60%, #fff); }
      .hoq-out-msg:empty { display:none; }
      html.hoq-lowend #hoq-out-menu, html.hoq-no-frost #hoq-out-menu {
        background:rgba(16,16,20,0.98); backdrop-filter:none; -webkit-backdrop-filter:none; }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  const TICK = '<svg class="tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

  const btn = document.createElement('button');
  btn.id = 'hoq-out-btn';
  btn.type = 'button';
  btn.title = 'Audio output device';
  btn.setAttribute('aria-label', 'Choose audio output device');
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14v-3a8 8 0 0 1 16 0v3"/><rect x="2.5" y="13.5" width="4" height="6.5" rx="1.6"/><rect x="17.5" y="13.5" width="4" height="6.5" rx="1.6"/></svg>';
  // Group it with SoundCloud's own header icons (notifications / messages) so it
  // reads as native. Falls back to the right cluster if the nav shape changes.
  const beforeIcon = nav && (nav.querySelector('.header__userNavActivitiesButton') ||
                             nav.querySelector('.header__userNavItem'));
  if (nav && beforeIcon) nav.insertBefore(btn, beforeIcon);
  else anchor.insertBefore(btn, anchor.firstChild);

  let menu = document.getElementById('hoq-out-menu');
  if (!menu) { menu = document.createElement('div'); menu.id = 'hoq-out-menu'; document.body.appendChild(menu); }

  const reflectBtn = () => { btn.classList.toggle('on', !!(window.__hoqSinkId)); };
  reflectBtn();

  const msg = (t) => {
    let m = menu.querySelector('.hoq-out-msg');
    if (!m) { m = document.createElement('div'); m.className = 'hoq-out-msg'; menu.appendChild(m); }
    m.textContent = t || '';
  };

  const select = async (id, label) => {
    window.__hoqSinkId = id || '';
    try { localStorage.setItem('hoqSinkId', window.__hoqSinkId); } catch (e) {}
    reflectBtn();
    const hadCtx = !!window.__hoqSCAC;
    const ok = await window.__hoqApplySink();
    if (id && hadCtx && !ok) {
      // The device is gone or refused — don't leave the app silently misrouted.
      window.__hoqSinkId = ''; try { localStorage.setItem('hoqSinkId', ''); } catch (e) {}
      await window.__hoqApplySink(); reflectBtn(); render(); msg('Could not switch to ' + (label || 'that device') + '.');
      return;
    }
    render();
    msg(id && !hadCtx ? 'Set — starts when you play a track.' : '');
    if (ok || !id) setTimeout(close, 650);
  };

  const unlock = async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());          // labels are unlocked now; drop the stream
      await render();
    } catch (e) { msg('Audio permission is needed to list device names.'); }
  };

  // "Speakers (2- Focusrite USB Audio)" -> { name: 'Speakers', sub: 'Focusrite USB Audio' }
  const splitLabel = (label) => {
    const m = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(label || '');
    const name = (m ? m[1] : label || '').trim(), sub = m ? m[2].replace(/^\d+\s*-\s*/, '').trim() : '';
    return name ? { name, sub } : { name: sub || label || 'Device', sub: '' };
  };
  const IC = {
    speaker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><circle cx="12" cy="14.5" r="3.5"/><circle cx="12" cy="7" r="1"/></svg>',
    display: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="12.5" rx="2"/><path d="M8.5 20.5h7M12 16.5v4"/></svg>',
    phones: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="2.5" y="14" width="4.5" height="7" rx="1.8"/><rect x="17" y="14" width="4.5" height="7" rx="1.8"/></svg>',
    virtual: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7V3M15 7V3"/><path d="M6.5 7h11v4a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5V21"/></svg>',
    system: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M7 20h10"/><path d="M9.5 10.5 11.5 12.5 15 8.5"/></svg>',
  };
  const kindOf = (label) => {
    if (/VB-Audio|Virtual|\bCABLE\b|Voicemeeter|Steam Streaming|NVIDIA Broadcast|Voicemod|SteelSeries Sonar/i.test(label)) return 'virtual';
    if (/High Definition Audio Device|HDMI|DisplayPort|Display Audio|NVIDIA High Definition|Intel.*Display/i.test(label)) return 'display';
    if (/head(phone|set)|earbuds?|airpods|buds|arctis|hyperx|wh-1000|bluetooth/i.test(label)) return 'phones';
    return 'speaker';
  };

  async function render() {
    let outs = [];
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      outs = devs.filter((d) => d.kind === 'audiooutput');
    } catch (e) {}
    // Labels are blank until an audio permission is granted once.
    const named = outs.filter((d) => d.deviceId && d.label);
    const locked = named.length === 0;
    const cur = window.__hoqSinkId || '';
    // "default" / "communications" are Windows aliases of real devices: show the
    // default's name under "System default" and drop the duplicates.
    const defDev = named.find((d) => d.deviceId === 'default');
    const defLbl = defDev ? splitLabel(defDev.label.replace(/^Default\s*-\s*/i, '')) : null;
    const real = named.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');

    const row = (id, kind, name, sub) =>
      `<button class="hoq-out-item${(cur === id) ? ' sel' : ''}" data-id="${id.replace(/"/g, '&quot;')}" title="${hoqEsc(sub ? name + ' (' + sub + ')' : name)}">` +
      `<span class="hoq-out-ic">${IC[kind]}</span><span class="hoq-out-txt"><b>${hoqEsc(name)}</b>${sub ? '<small>' + hoqEsc(sub) + '</small>' : ''}</span>${TICK}</button>`;
    let html = '<div class="hoq-out-head">Play SoundCloud out of</div>';
    html += row('', 'system', 'System default', defLbl ? 'Now: ' + defLbl.name + (defLbl.sub ? ' · ' + defLbl.sub : '') : 'Follows Windows');
    const devRows = real.filter((d) => kindOf(d.label) !== 'virtual');
    const virt = real.filter((d) => kindOf(d.label) === 'virtual');
    if (devRows.length) html += '<div class="hoq-out-sep"></div>';
    devRows.forEach((d) => { const l = splitLabel(d.label); html += row(d.deviceId, kindOf(d.label), l.name, l.sub); });
    if (virt.length) {
      html += '<div class="hoq-out-group">Virtual</div>';
      virt.forEach((d) => { const l = splitLabel(d.label); html += row(d.deviceId, 'virtual', l.name, l.sub); });
    }
    if (locked) {
      html += '<div class="hoq-out-locked">' +
        '<button class="hoq-out-enable" type="button">Show my devices</button></div>' +
        '<div class="hoq-out-note">Windows only shares device names after a one-time audio permission. Nothing is recorded: the mic opens to unlock the list and closes straight away.</div>';
    }
    menu.innerHTML = html;
    menu.querySelectorAll('.hoq-out-item').forEach((el) => {
      el.addEventListener('click', () => select(el.getAttribute('data-id'), el.querySelector('.hoq-out-txt b').textContent));
    });
    const en = menu.querySelector('.hoq-out-enable');
    if (en) en.addEventListener('click', unlock);
  }

  const place = () => {
    const b = document.getElementById('hoq-out-btn'); if (!b) return;
    const r = b.getBoundingClientRect();
    menu.style.top = (r.bottom + 8) + 'px';
    // right-align to the button, clamped to the viewport
    menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    menu.style.left = 'auto';
  };
  const isOpen = () => menu.classList.contains('show');
  // one header menu at a time (the buttons stop their click, so the other menu's
  // click-outside never fires)
  const show = async () => { document.querySelectorAll('#hoq-out-menu.show, #hoq-eq-menu.show').forEach((m) => { if (m !== menu) m.classList.remove('show'); }); place(); await render(); menu.classList.add('show'); };
  const close = () => { menu.classList.remove('show'); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); isOpen() ? close() : show(); });
  // Global listeners survive header re-renders (which can drop + re-add the button),
  // so bind them exactly once and drive open-state off the menu's own class.
  if (!window.__hoqOutBound) {
    window.__hoqOutBound = true;
    document.addEventListener('click', (e) => {
      const b = document.getElementById('hoq-out-btn');
      const p = e.composedPath ? e.composedPath() : [e.target];   // the menu re-renders on pick: target may be detached
      if (isOpen() && !p.includes(menu) && (!b || !p.includes(b))) close();
    });
    window.addEventListener('keydown', (e) => { if (isOpen() && e.key === 'Escape') close(); });
    window.addEventListener('resize', () => { if (isOpen()) place(); });
    try { navigator.mediaDevices.addEventListener('devicechange', () => { if (isOpen()) render(); }); } catch (e) {}
  }
}

// Shared CSS for our header icon buttons (output / EQ / mini), matched to
// SoundCloud's native header icons: 38x46, rgb(153,153,153), 22px glyph, recolour
// on hover only, accent when active. Injected once.
function hoqHdrIconCss() {
  if (document.getElementById('hoq-hdr-icon-css')) return;
  const st = document.createElement('style');
  st.id = 'hoq-hdr-icon-css';
  st.textContent = `
    .hoq-hdr-icon { display:inline-flex; align-items:center; justify-content:center;
      width:38px; height:46px; margin:0; padding:0; border:0; background:transparent;
      color:rgb(153,153,153); cursor:pointer; transition:color .14s ease; }
    .hoq-hdr-icon:hover { color:#fff; }
    .hoq-hdr-icon.on { color:var(--sc-accent,#ff5500); }
    .hoq-hdr-icon svg { width:22px; height:22px; }
    .hoq-pop { position:fixed; z-index:2147483000; padding:10px; border-radius:14px;
      background:rgba(12,12,16,0.72); border:1px solid rgba(255,255,255,0.10);
      box-shadow:0 18px 52px rgba(0,0,0,0.55);
      backdrop-filter:blur(24px) saturate(1.5); -webkit-backdrop-filter:blur(24px) saturate(1.5);
      color:#e7e7ed; font-family:Inter,-apple-system,Arial,sans-serif;
      opacity:0; transform:translateY(-6px) scale(.98); pointer-events:none;
      transition:opacity .13s ease, transform .13s ease; }
    .hoq-pop.show { opacity:1; transform:none; pointer-events:auto; }
    html.hoq-lowend .hoq-pop, html.hoq-no-frost .hoq-pop {
      background:rgba(16,16,20,0.98); backdrop-filter:none; -webkit-backdrop-filter:none; }
  `;
  (document.head || document.documentElement).appendChild(st);
}
// Insert one of our header icon buttons into the userNav cluster, grouped just
// after the output-device button (falling back sensibly if the nav shape shifts).
function hoqPlaceHdrIcon(btn) {
  const out = document.getElementById('hoq-out-btn');
  const eq = document.getElementById('hoq-eq-btn');
  const nav = document.querySelector('.header__userNav');
  const after = eq || out;                                   // keep our icons together, in order
  if (after && after.parentElement) { after.insertAdjacentElement('afterend', btn); return true; }
  if (nav) {
    const bell = nav.querySelector('.header__userNavActivitiesButton') || nav.querySelector('.header__userNavItem');
    if (bell) nav.insertBefore(btn, bell); else nav.appendChild(btn);
    return true;
  }
  const right = document.querySelector('.header__right');
  if (right) { right.insertBefore(btn, right.firstChild); return true; }
  return false;
}

// Header equalizer: a 6-band graphic EQ with presets, wired to the audio chain
// spliced in near the top of this file (window.__hoqEQ).
function setupEqPicker() {
  if (!window.AudioContext) return;
  if (document.documentElement.classList.contains('hoq-mobile')) return;
  if (document.getElementById('hoq-eq-btn')) return;
  if (!document.querySelector('.header__userNav') && !document.querySelector('.header__right')) return;
  hoqHdrIconCss();

  if (!document.getElementById('hoq-eq-css')) {
    const st = document.createElement('style');
    st.id = 'hoq-eq-css';
    st.textContent = `
      #hoq-eq-menu { width:300px; padding:8px; max-height:calc(100vh - 90px); overflow-y:auto; overflow-x:hidden;
        --eq-a: var(--sc-accent,#ff5500); --eq-tint: color-mix(in srgb, var(--eq-a) 20%, transparent);
        --eq-on: color-mix(in srgb, var(--eq-a) 65%, #fff); --eq-track: rgba(255,255,255,0.12); }
      #hoq-eq-menu button { font-family:inherit; }
      .hoq-eq-tabs { display:flex; padding:2px; margin:0 0 10px; border-radius:9px; background:rgba(255,255,255,0.06); }
      .hoq-eq-tab { flex:1 1 0; position:relative; height:26px; border:0; border-radius:7px; background:transparent;
        color:#9a9aa6; font-size:12px; font-weight:500; cursor:pointer; transition:background .15s ease, color .15s ease; }
      .hoq-eq-tab:hover { color:#e6e6ec; }
      .hoq-eq-tab.sel { background:rgba(255,255,255,0.11); color:#fff; box-shadow:0 1px 2px rgba(0,0,0,.25); }
      .hoq-eq-tab i { display:inline-block; vertical-align:middle; margin:-2px 0 0 6px; width:5px; height:5px; border-radius:50%; background:var(--eq-a); }
      .hoq-eq-sec { padding:4px 6px; }
      .hoq-eq-sec + .hoq-eq-sec { margin-top:6px; padding-top:12px; border-top:1px solid rgba(255,255,255,0.07); }
      .hoq-eq-h { display:flex; align-items:center; justify-content:space-between; gap:10px; min-height:22px; margin-bottom:10px;
        font-size:13px; font-weight:600; color:#ececf1; }
      .hoq-eq-h b { font-weight:500; color:#9a9aa6; font-variant-numeric:tabular-nums; }
      .hoq-eq-h small { display:block; margin-top:2px; font-size:11px; font-weight:400; color:#7d7d88; }
      .hoq-eq-sec > .hoq-eq-h:last-child { margin-bottom:0; }
      .hoq-eq-sw { position:relative; width:34px; height:20px; flex:0 0 34px; border-radius:99px; cursor:pointer;
        background:rgba(255,255,255,0.14); transition:background .18s ease; }
      .hoq-eq-sw::after { content:''; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%;
        background:#fff; box-shadow:0 1px 3px rgba(0,0,0,.35); transition:transform .2s cubic-bezier(.3,1.4,.6,1); }
      .hoq-eq-sw.on { background:var(--eq-a); }
      .hoq-eq-sw.on::after { transform:translateX(14px); }
      /* chips: quiet by default, tinted (not solid) when picked */
      .hoq-eq-chips { display:grid; grid-template-columns:repeat(4, 1fr); gap:4px; }
      .hoq-eq-chips.c3 { grid-template-columns:repeat(3, 1fr); }
      .hoq-eq-chips.c2 { grid-template-columns:repeat(2, 1fr); }
      .hoq-eq-preset, .hoq-eq-space { height:28px; padding:0 4px; border:0; border-radius:7px; background:rgba(255,255,255,0.05);
        color:#b9b9c3; font-size:12px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
        transition:background .12s ease, color .12s ease; }
      .hoq-eq-preset:hover, .hoq-eq-space:hover { background:rgba(255,255,255,0.10); color:#fff; }
      .hoq-eq-preset.sel, .hoq-eq-space.sel { background:var(--eq-tint); color:var(--eq-on);
        box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--eq-a) 40%, transparent); }
      /* segmented steps (boost) */
      .hoq-eq-seg { display:flex; margin-top:12px; padding:2px; border-radius:8px; background:rgba(255,255,255,0.05); }
      .hoq-eq-seg .hoq-eq-preset { flex:1 1 0; height:24px; background:transparent; font-size:11.5px; font-variant-numeric:tabular-nums; }
      .hoq-eq-seg .hoq-eq-preset.sel { background:rgba(255,255,255,0.11); color:#fff; box-shadow:none; }
      /* sliders: thin filled track + white thumb */
      #hoq-eq-menu input[type=range] { -webkit-appearance:none; appearance:none; margin:0; outline:none; cursor:pointer;
        height:4px; border-radius:99px; background:linear-gradient(to right, var(--eq-a) var(--p,0%), var(--eq-track) var(--p,0%)); }
      #hoq-eq-menu input[type=range]::-webkit-slider-thumb { -webkit-appearance:none; appearance:none; width:14px; height:14px;
        border-radius:50%; background:#fff; box-shadow:0 1px 4px rgba(0,0,0,.45); transition:transform .1s ease; }
      #hoq-eq-menu input[type=range]:active::-webkit-slider-thumb { transform:scale(1.15); }
      #hoq-eq-menu input[type=range]:disabled { opacity:.35; cursor:default; }
      .hoq-eq-line { display:flex; align-items:center; gap:10px; }
      .hoq-eq-line input { flex:1 1 auto; }
      .hoq-eq-line span { font-size:11px; color:#7d7d88; font-variant-numeric:tabular-nums; min-width:30px; text-align:right; }
      /* EQ faders: vertical, filled from the 0 dB centre line */
      .hoq-eq-faders { position:relative; display:grid; grid-template-columns:repeat(6, 1fr); padding:2px 0 0; margin-bottom:12px; }
      .hoq-eq-faders::before { content:''; position:absolute; left:8px; right:8px; top:75px; height:1px; background:rgba(255,255,255,0.08); }
      .hoq-eq-fader { display:flex; flex-direction:column; align-items:center; gap:6px; }
      .hoq-eq-fader .v { height:12px; font-size:10.5px; color:#9a9aa6; font-variant-numeric:tabular-nums; }
      .hoq-eq-fader .f { font-size:10.5px; color:#7d7d88; }
      #hoq-eq-menu .hoq-eq-fader input[type=range] { writing-mode:vertical-lr; direction:rtl; width:4px; height:110px;
        background:linear-gradient(to top, var(--eq-track) min(50%, var(--p,50%)), var(--eq-a) min(50%, var(--p,50%)),
          var(--eq-a) max(50%, var(--p,50%)), var(--eq-track) max(50%, var(--p,50%))); }
      .hoq-eq-off .hoq-eq-faders { opacity:.45; }
      .hoq-eq-tip { margin-top:10px; font-size:11px; color:#7d7d88; line-height:1.4; }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  const btn = document.createElement('button');
  btn.id = 'hoq-eq-btn'; btn.type = 'button'; btn.title = 'Equalizer'; btn.className = 'hoq-hdr-icon';
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="6" y1="4" x2="6" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="18" y1="4" x2="18" y2="20"/><circle cx="6" cy="9" r="2.4" fill="currentColor" stroke="none"/><circle cx="12" cy="15" r="2.4" fill="currentColor" stroke="none"/><circle cx="18" cy="8" r="2.4" fill="currentColor" stroke="none"/></svg>';
  if (!hoqPlaceHdrIcon(btn)) return;

  let menu = document.getElementById('hoq-eq-menu');
  if (!menu) { menu = document.createElement('div'); menu.id = 'hoq-eq-menu'; menu.className = 'hoq-pop'; document.body.appendChild(menu); }

  const PRESETS = {
    Flat: [0, 0, 0, 0, 0, 0],
    Bass: [7, 5, 2, 0, 0, 0],
    Warm: [4, 3, 1, 0, -1, -2],
    Vocal: [-2, -1, 2, 4, 3, 1],
    Treble: [0, 0, 0, 2, 4, 6],
    Punch: [5, 2, -1, 0, 2, 4],
    // tiny/old PC speakers can't move air below ~100 Hz: cut it (it only distorts)
    // and lift the upper-bass + presence instead so it still sounds full and loud
    'Old PC': [-6, 5, 3, 1, 3, 2],
    Night: [-3, -1, 1, 2, 1, -2],
  };
  const FX = window.__hoqFX;
  const reflectBtn = () => btn.classList.toggle('on', window.__hoqEQ.isOn() || (FX && FX.active()));
  let tab = 'eq'; try { tab = localStorage.getItem('hoqEqTab') || 'eq'; } catch (e) {}
  if (!FX && tab !== 'eq') tab = 'eq';

  function tabsHtml() {
    if (!FX) return '';
    const s = FX.get();
    const dot = { eq: window.__hoqEQ.isOn(), vol: s.boost > 0 || s.level || s.xfade > 0, space: !!s.space, speed: s.speed !== 1 };
    return '<div class="hoq-eq-tabs">' + [['eq', 'EQ'], ['vol', 'Volume'], ['space', 'Space'], ['speed', 'Speed']].map(([k, l]) =>
      '<button class="hoq-eq-tab' + (tab === k ? ' sel' : '') + '" data-t="' + k + '">' + l + (dot[k] ? '<i></i>' : '') + '</button>').join('') + '</div>';
  }
  function bindTabs() {
    menu.querySelectorAll('.hoq-eq-tab').forEach((el) => el.addEventListener('click', (e) => {
      e.stopPropagation(); tab = el.getAttribute('data-t'); try { localStorage.setItem('hoqEqTab', tab); } catch (er) {} render(); place();
    }));
  }
  // range fill: --p = how far along the track the value sits
  const fill = (el) => { const mn = +el.min, mx = +el.max; el.style.setProperty('--p', ((+el.value - mn) / (mx - mn) * 100) + '%'); };
  const dbTxt = (v) => (v > 0 ? '+' : '') + v;

  function renderVol() {
    const s = FX.get();
    let h = tabsHtml();
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h">Boost<b class="hoq-eq-big">' + (s.boost > 0 ? '+' + s.boost + ' dB' : 'Off') + '</b></div>';
    h += '<div class="hoq-eq-line"><input type="range" class="hoq-boost" min="0" max="12" step="1" value="' + s.boost + '"></div>';
    h += '<div class="hoq-eq-seg">' + [0, 3, 6, 9, 12].map((v) =>
      '<button class="hoq-eq-preset' + (s.boost === v ? ' sel' : '') + '" data-b="' + v + '">' + (v ? '+' + v : 'Off') + '</button>').join('') + '</div></div>';
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h"><div>Even out volume<small>Every song plays at the same loudness</small></div>' +
      '<div class="hoq-eq-sw hoq-lvl' + (s.level ? ' on' : '') + '" role="switch" aria-checked="' + s.level + '"></div></div></div>';
    h += '<div class="hoq-eq-sec hoq-eq-tip" style="border:0;margin:0;padding-top:0">For quiet tracks or weak speakers. A limiter keeps it from crackling.</div>';
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h"><div>Crossfade<small>Each song fades out into the next</small></div><b class="hoq-xf-v">' + (s.xfade ? s.xfade + ' s' : 'Off') + '</b></div>' +
      '<div class="hoq-eq-line"><input type="range" class="hoq-xf" min="0" max="8" step="1" value="' + s.xfade + '"></div></div>';
    menu.innerHTML = h; bindTabs();
    const xr = menu.querySelector('.hoq-xf'), xv = menu.querySelector('.hoq-xf-v'); fill(xr);
    xr.addEventListener('input', () => { fill(xr); FX.set({ xfade: +xr.value }); xv.textContent = +xr.value ? xr.value + ' s' : 'Off'; reflectBtn(); });
    const big = menu.querySelector('.hoq-eq-big');
    const r = menu.querySelector('.hoq-boost'); fill(r);
    r.addEventListener('input', () => {
      fill(r); FX.set({ boost: +r.value }); big.textContent = +r.value > 0 ? '+' + r.value + ' dB' : 'Off'; reflectBtn();
      menu.querySelectorAll('[data-b]').forEach((p) => p.classList.toggle('sel', +p.getAttribute('data-b') === +r.value));
    });
    r.addEventListener('change', () => render());
    menu.querySelectorAll('[data-b]').forEach((el) => el.addEventListener('click', () => { FX.set({ boost: +el.getAttribute('data-b') }); reflectBtn(); render(); }));
    menu.querySelector('.hoq-lvl').addEventListener('click', () => { FX.set({ level: !FX.get().level }); reflectBtn(); render(); });
  }
  function renderSpace() {
    const s = FX.get(), sp = FX.spaces;
    let h = tabsHtml();
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h">Space<b>' + (s.space ? hoqEsc(sp[s.space].label) : 'Off') + '</b></div>';
    h += '<div class="hoq-eq-chips c3"><button class="hoq-eq-space' + (!s.space ? ' sel' : '') + '" data-s="">Off</button>' +
      Object.keys(sp).map((k) => '<button class="hoq-eq-space' + (s.space === k ? ' sel' : '') + '" data-s="' + k + '" title="' + hoqEsc(sp[k].tip || '') + '">' + hoqEsc(sp[k].label) + '</button>').join('') + '</div>';
    h += '<div class="hoq-eq-tip">' + (s.space ? hoqEsc(sp[s.space].tip || '') : 'Put the music somewhere. Stacks with the EQ.') + '</div></div>';
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h">Amount<b class="hoq-amt-v">' + (s.space ? s.amount + '%' : '–') + '</b></div>' +
      '<div class="hoq-eq-line"><input type="range" class="hoq-amt" min="0" max="100" step="5" value="' + s.amount + '"' + (s.space ? '' : ' disabled') + '></div></div>';
    menu.innerHTML = h; bindTabs();
    menu.querySelectorAll('.hoq-eq-space').forEach((el) => el.addEventListener('click', () => { FX.set({ space: el.getAttribute('data-s') }); reflectBtn(); render(); }));
    const r = menu.querySelector('.hoq-amt'), v = menu.querySelector('.hoq-amt-v'); fill(r);
    r.addEventListener('input', () => { fill(r); FX.set({ amount: +r.value }); v.textContent = r.value + '%'; });
  }

  // Speed: speed + pitch together (a resample, like a record), with the usual presets
  const SPEEDS = [['Normal', 1, ''], ['Slowed', 0.85, ''], ['Slowed + reverb', 0.85, 'hall'], ['Daycore', 0.75, ''], ['Sped up', 1.15, ''], ['Nightcore', 1.25, '']];
  function renderSpeed() {
    const s = FX.get();
    const semi = (r) => { const v = Math.round(12 * Math.log2(r) * 10) / 10; return (v > 0 ? '+' : '') + v; };
    const pick = SPEEDS.find(([, r, sp]) => Math.abs(r - s.speed) < 0.001 && (sp ? s.space === sp : !(r === 0.85 && s.space === 'hall')));
    let h = tabsHtml();
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-h">Speed<b class="hoq-sp-v">' + s.speed.toFixed(2) + '×' + (s.speed !== 1 ? ' · ' + semi(s.speed) + ' st' : '') + '</b></div>';
    h += '<div class="hoq-eq-chips c2">' + SPEEDS.map(([l], i) => '<button class="hoq-eq-preset' + (pick && pick[0] === l ? ' sel' : '') + '" data-sp="' + i + '">' + l + '</button>').join('') + '</div></div>';
    h += '<div class="hoq-eq-sec"><div class="hoq-eq-line"><input type="range" class="hoq-sp" min="0.5" max="1.5" step="0.01" value="' + s.speed + '"></div>' +
      '<div class="hoq-eq-tip">Speed and pitch move together, like speeding up a record: no warble. Slowed + reverb also turns on Concert hall in Space.</div></div>';
    menu.innerHTML = h; bindTabs();
    const r = menu.querySelector('.hoq-sp'), v = menu.querySelector('.hoq-sp-v'); fill(r);
    r.addEventListener('input', () => { fill(r); FX.set({ speed: +r.value }); v.textContent = (+r.value).toFixed(2) + '×' + (+r.value !== 1 ? ' · ' + semi(+r.value) + ' st' : ''); reflectBtn(); });
    r.addEventListener('change', () => render());
    menu.querySelectorAll('[data-sp]').forEach((el) => el.addEventListener('click', () => {
      const [, rate, sp] = SPEEDS[+el.getAttribute('data-sp')];
      const patch = { speed: rate };
      if (sp) { patch.space = sp; patch.amount = 60; }
      else if (FX.get().space === 'hall' && FX.get().speed === 0.85) patch.space = '';   // leaving Slowed + reverb takes its reverb with it
      FX.set(patch); reflectBtn(); render();
    }));
  }

  function render() {
    if (tab === 'vol') return renderVol();
    if (tab === 'space') return renderSpace();
    if (tab === 'speed') return renderSpeed();
    const gains = window.__hoqEQ.get();
    const on = window.__hoqEQ.isOn();
    const presetName = Object.keys(PRESETS).find((k) => PRESETS[k].every((v, i) => v === (gains[i] || 0)));
    let h = tabsHtml() + '<div class="hoq-eq-sec' + (on ? '' : ' hoq-eq-off') + '"><div class="hoq-eq-h">Equalizer<div class="hoq-eq-sw' + (on ? ' on' : '') + '" role="switch" aria-checked="' + on + '"></div></div>';
    h += '<div class="hoq-eq-faders">' + window.__hoqEQ.freqs.map((f, i) =>
      '<div class="hoq-eq-fader"><span class="v" data-v="' + i + '">' + dbTxt(gains[i] || 0) + '</span>' +
      '<input type="range" min="-12" max="12" step="1" value="' + (gains[i] || 0) + '" data-i="' + i + '" title="' + window.__hoqEQ.labels[i] + ' Hz">' +
      '<span class="f">' + window.__hoqEQ.labels[i] + '</span></div>').join('') + '</div>';
    h += '<div class="hoq-eq-chips">' + Object.keys(PRESETS).map((k) =>
      '<button class="hoq-eq-preset' + (presetName === k ? ' sel' : '') + '" data-p="' + k + '">' + k + '</button>').join('') + '</div></div>';
    menu.innerHTML = h; bindTabs();
    menu.querySelector('.hoq-eq-sw').addEventListener('click', () => { window.__hoqEQ.set(window.__hoqEQ.get(), !window.__hoqEQ.isOn()); reflectBtn(); render(); });
    menu.querySelectorAll('.hoq-eq-preset').forEach((el) => el.addEventListener('click', () => {
      window.__hoqEQ.set(PRESETS[el.getAttribute('data-p')].slice(), true); reflectBtn(); render();
    }));
    menu.querySelectorAll('.hoq-eq-fader input[type=range]').forEach((el) => {
      fill(el);
      el.addEventListener('input', () => {
        fill(el);
        const g = window.__hoqEQ.get(); g[+el.getAttribute('data-i')] = +el.value;
        window.__hoqEQ.set(g, true);
        const v = menu.querySelector('.v[data-v="' + el.getAttribute('data-i') + '"]'); if (v) v.textContent = dbTxt(+el.value);
        reflectBtn();
        menu.querySelector('.hoq-eq-sec').classList.remove('hoq-eq-off');
        const sw = menu.querySelector('.hoq-eq-sw'); if (sw) sw.classList.add('on');
        // update preset highlight without a full re-render (keeps slider focus)
        const gg = window.__hoqEQ.get(); const pn = Object.keys(PRESETS).find((k) => PRESETS[k].every((vv, i) => vv === (gg[i] || 0)));
        menu.querySelectorAll('.hoq-eq-preset').forEach((p) => p.classList.toggle('sel', p.getAttribute('data-p') === pn));
      });
    });
  }
  const place = () => { const b = document.getElementById('hoq-eq-btn'); if (!b) return; const r = b.getBoundingClientRect(); menu.style.top = (r.bottom + 8) + 'px'; menu.style.right = Math.max(8, window.innerWidth - r.right) + 'px'; menu.style.left = 'auto'; };
  const isOpen = () => menu.classList.contains('show');
  const show = () => { document.querySelectorAll('#hoq-out-menu.show, #hoq-eq-menu.show').forEach((m) => { if (m !== menu) m.classList.remove('show'); }); render(); place(); menu.classList.add('show'); };
  const close = () => menu.classList.remove('show');
  reflectBtn();
  btn.addEventListener('click', (e) => { e.stopPropagation(); isOpen() ? close() : show(); });
  if (!window.__hoqEqBound) {
    window.__hoqEqBound = true;
    // composedPath, not contains(): clicking a chip re-renders the menu, so the
    // target is already detached by the time this runs.
    document.addEventListener('click', (e) => { const b = document.getElementById('hoq-eq-btn'); const p = e.composedPath ? e.composedPath() : [e.target]; if (isOpen() && !p.includes(menu) && (!b || !p.includes(b))) close(); });
    window.addEventListener('keydown', (e) => { if (isOpen() && e.key === 'Escape') close(); });
    window.addEventListener('resize', () => { if (isOpen()) place(); });
  }
}

// Compact / mini player mode: shrinks the window to a small always-on-top widget
// (handled host-side on mini:on/off) and swaps the page to a minimal now-playing
// card with transport controls.
function setupMiniMode() {
  if (document.documentElement.classList.contains('hoq-mobile')) return;
  // Mini mode shrinks the OS window, which only the C# host can do. On the web
  // proxy (no host) the widget would just fill the browser tab, so hide it there.
  try { if (!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage)) return; } catch (e) { return; }
  if (document.getElementById('hoq-mini-btn')) return;
  if (!document.querySelector('.header__userNav') && !document.querySelector('.header__right')) return;
  hoqHdrIconCss();

  if (!document.getElementById('hoq-mini-css')) {
    const st = document.createElement('style');
    st.id = 'hoq-mini-css';
    st.textContent = `
      html.hoq-mini, html.hoq-mini body { overflow:hidden !important; background:#0b0b0e !important; }
      html.hoq-mini body > *:not(#hoq-mini):not(#hoq-discord):not(script):not(style) { display:none !important; }
      html.hoq-mini #hoq-discord { display:none !important; }
      /* Compact player. Three layouts (data-layout): player 380x112, bar 340x56,
         name 290x34. A tools pill (layout / pin / fade / back) appears on hover;
         the host fades the whole window when the mouse is away (overlay style). */
      #hoq-mini { position:fixed; inset:0; z-index:2147483200; display:none; align-items:center;
        box-sizing:border-box; background:#0d0d10; color:#ececf1; overflow:hidden;
        font-family:Inter,-apple-system,Arial,sans-serif; -webkit-user-select:none; user-select:none; }
      html.hoq-mini #hoq-mini { display:flex; }
      #hoq-mini .mn-bg { position:absolute; inset:-30px; z-index:0; background-size:cover; background-position:center;
        filter:blur(30px) saturate(1.3) brightness(.4); transform:scale(1.1); }
      #hoq-mini .mn-bg::after { content:''; position:absolute; inset:0; background:rgba(10,10,13,.35); }
      #hoq-mini > :not(.mn-bg) { position:relative; z-index:1; }
      #hoq-mini .mn-art { flex:none; border-radius:8px; background:#1c1c22 center/cover no-repeat; cursor:pointer;
        box-shadow:0 4px 14px rgba(0,0,0,.4); transition:filter .15s ease; }
      #hoq-mini .mn-art:hover { filter:brightness(1.1); }
      #hoq-mini .mn-body { flex:1 1 auto; min-width:0; height:100%; display:flex; flex-direction:column; justify-content:center; gap:6px; }
      #hoq-mini .mn-head { display:flex; align-items:center; gap:4px; min-width:0; }
      #hoq-mini .mn-meta { flex:1 1 auto; min-width:0; }
      #hoq-mini .mn-title, #hoq-mini .mn-artist, #hoq-mini .mn-line { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      #hoq-mini .mn-title { font-size:13px; font-weight:600; color:#fff; }
      #hoq-mini .mn-artist { margin-top:1px; font-size:11.5px; color:#a6a6b0; }
      #hoq-mini .mn-line { flex:1 1 auto; min-width:0; font-size:12.5px; color:#fff; font-weight:600; }
      #hoq-mini .mn-line span { color:#a6a6b0; font-weight:400; }
      /* sliders: thin track, near-white fill (an accent from a dark cover can be as
         dark as the track itself), thumb only on hover */
      #hoq-mini input.mn-range { -webkit-appearance:none; appearance:none; display:block; margin:0; height:3px; border-radius:99px; outline:none; cursor:pointer;
        background:linear-gradient(to right, rgba(255,255,255,.88) var(--p,0%), rgba(255,255,255,.16) var(--p,0%)); }
      #hoq-mini input.mn-range::-webkit-slider-thumb { -webkit-appearance:none; appearance:none; width:10px; height:10px; border-radius:50%;
        background:#fff; box-shadow:0 1px 3px rgba(0,0,0,.5); opacity:0; transition:opacity .12s ease; }
      #hoq-mini input.mn-range:hover::-webkit-slider-thumb, #hoq-mini input.mn-range:active::-webkit-slider-thumb { opacity:1; }
      #hoq-mini input.mn-range:disabled { opacity:.4; cursor:default; }
      #hoq-mini .mn-seek { display:flex; align-items:center; gap:7px; font-size:10px; color:#8e8e99; font-variant-numeric:tabular-nums; }
      #hoq-mini .mn-seek input { flex:1 1 auto; min-width:0; }
      #hoq-mini .mn-ctrls { display:flex; align-items:center; gap:0; margin-left:-5px; }
      #hoq-mini .mn-btn { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; position:relative;
        width:26px; height:26px; padding:0; border:0; border-radius:7px; background:transparent; color:#c9c9d2; cursor:pointer;
        transition:background .12s ease, color .12s ease; }
      #hoq-mini .mn-btn:hover { background:rgba(255,255,255,.1); color:#fff; }
      #hoq-mini .mn-btn svg { width:15px; height:15px; }
      #hoq-mini .mn-btn.on { color:var(--sc-accent,#ff5500); }
      #hoq-mini .mn-play { width:30px; height:30px; margin:0 2px; border-radius:50%; background:#fff !important; color:#0d0d10 !important; }
      #hoq-mini .mn-play svg { width:14px; height:14px; }
      #hoq-mini .mn-like svg { fill:none; stroke:currentColor; }
      #hoq-mini .mn-like.on { color:var(--sc-accent,#ff5500); }
      #hoq-mini .mn-like.on svg { fill:currentColor; }
      #hoq-mini .mn-repeat.one::after { content:'1'; position:absolute; top:2px; right:2px; font-size:8px; font-weight:800; line-height:1; }
      #hoq-mini .mn-vol { display:flex; align-items:center; gap:5px; margin-left:auto; color:#8e8e99; }
      #hoq-mini .mn-vol svg { width:14px; height:14px; flex:none; }
      #hoq-mini input.mn-volrange { width:48px; }
      /* hover tools pill (top-right) */
      /* tools sit in the title row (left of like) and only show on hover: they
         take room from the title, never cover a control */
      #hoq-mini .mn-tools { display:none; flex:none; gap:0; padding:1px; margin-right:2px; border-radius:8px; background:rgba(255,255,255,.07); }
      #hoq-mini:hover .mn-tools { display:flex; }
      #hoq-mini .mn-tools .mn-btn { width:22px; height:22px; color:#a6a6b0; }
      #hoq-mini .mn-tools .mn-btn svg { width:13px; height:13px; }
      #hoq-mini .mn-tools .mn-btn.on { color:var(--sc-accent,#ff5500); }
      #hoq-mini .mn-flash { position:absolute; left:10px; bottom:10px; z-index:4; padding:3px 9px; border-radius:99px; max-width:calc(100% - 20px); overflow:hidden; text-overflow:ellipsis;
        background:rgba(14,14,18,.9); font-size:11px; color:#fff; white-space:nowrap; opacity:0; transition:opacity .15s ease; pointer-events:none; }
      #hoq-mini .mn-flash.show { opacity:1; }
      /* layouts */
      #hoq-mini[data-layout="player"] { padding:12px; gap:12px; }
      #hoq-mini[data-layout="player"] .mn-art { width:88px; height:88px; }
      #hoq-mini[data-layout="bar"] { padding:8px 10px 8px 8px; gap:10px; }
      #hoq-mini[data-layout="bar"] .mn-art { width:40px; height:40px; border-radius:6px; }
      #hoq-mini[data-layout="name"] { padding:5px 8px 5px 5px; gap:8px; }
      #hoq-mini[data-layout="name"] .mn-art { width:24px; height:24px; border-radius:5px; box-shadow:none; }
      #hoq-mini:not([data-layout="player"]) .mn-flash { bottom:auto; top:50%; left:6px; transform:translateY(-50%); }
      #hoq-mini[data-layout="name"] .mn-tools .mn-btn { width:20px; height:20px; }
      #hoq-mini:not([data-layout="player"]) .mn-body > :not(.mn-head) { display:none; }
      #hoq-mini:not([data-layout="player"]) .mn-head .mn-mini-ctrls { display:flex; }
      #hoq-mini .mn-mini-ctrls { display:none; align-items:center; }
      #hoq-mini[data-layout="name"] .mn-mini-ctrls, #hoq-mini[data-layout="name"] .mn-meta { display:none !important; }
      #hoq-mini:not([data-layout="name"]) .mn-line { display:none; }
      #hoq-mini[data-layout="name"] .mn-like { width:22px; height:22px; }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  const btn = document.createElement('button');
  btn.id = 'hoq-mini-btn'; btn.type = 'button'; btn.title = 'Compact player'; btn.className = 'hoq-hdr-icon';
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><rect x="12" y="12" width="7" height="5" rx="1.2" fill="currentColor" stroke="none"/></svg>';
  if (!hoqPlaceHdrIcon(btn)) return;

  const SVG = {
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    shuffle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M3 4l5 5"/></svg>',
    repeat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
    like: '<svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>',
    vol: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9v6h4l5 5V4L8 9H4z"/><path d="M16 8.5a4 4 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    exit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
    layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 15v6"/></svg>',
    fade: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/></svg>',
  };
  const fmt = (s) => { if (!isFinite(s) || s < 0) s = 0; s = Math.floor(s); const m = Math.floor(s / 60); const ss = s % 60; return m + ':' + (ss < 10 ? '0' : '') + ss; };
  const fillR = (r) => r.style.setProperty('--p', (r.value - r.min) / (r.max - r.min) * 100 + '%');
  let scrubbing = false, adjustingVol = false;

  // Settings (synced with the account like the rest): layout, always on top,
  // and how see-through the window gets while the mouse is away.
  const LAYOUTS = { player: [380, 112], bar: [340, 56], name: [290, 34] };
  const LAYOUT_NAMES = { player: 'Player', bar: 'Bar', name: 'Name only' };
  const FADES = [100, 70, 50, 30];
  const pref = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
  const setPref = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (e) {} };
  const layout = () => { const l = pref('hoqMiniLayout', 'player'); return LAYOUTS[l] ? l : 'player'; };
  const pinned = () => pref('hoqMiniPin', '1') !== '0';
  const fade = () => { const f = +pref('hoqMiniFade', '100'); return FADES.includes(f) ? f : 100; };

  let widget = document.getElementById('hoq-mini');
  if (!widget) {
    widget = document.createElement('div');
    widget.id = 'hoq-mini';
    widget.innerHTML =
      '<div class="mn-bg"></div>' +
      '<div class="mn-art" title="Back to full app"></div>' +
      '<div class="mn-body">' +
        '<div class="mn-head">' +
          '<div class="mn-meta"><div class="mn-title">Not playing</div><div class="mn-artist"></div></div>' +
          '<div class="mn-line"></div>' +
          '<span class="mn-mini-ctrls">' +
            '<button class="mn-btn mn-play" title="Play/pause">' + SVG.play + '</button>' +
            '<button class="mn-btn mn-next" title="Next">' + SVG.next + '</button>' +
          '</span>' +
          '<span class="mn-tools">' +
            '<button class="mn-btn mn-t-layout" title="Layout">' + SVG.layout + '</button>' +
            '<button class="mn-btn mn-t-pin" title="Keep on top">' + SVG.pin + '</button>' +
            '<button class="mn-btn mn-t-fade" title="Fade when the mouse is away">' + SVG.fade + '</button>' +
            '<button class="mn-btn mn-t-exit" title="Back to full app">' + SVG.exit + '</button>' +
          '</span>' +
          '<button class="mn-btn mn-like" title="Like">' + SVG.like + '</button>' +
        '</div>' +
        '<div class="mn-seek"><span class="mn-t0">0:00</span><input type="range" class="mn-range mn-prog" min="0" max="1000" value="0"><span class="mn-t1">0:00</span></div>' +
        '<div class="mn-ctrls">' +
          '<button class="mn-btn mn-shuffle" title="Shuffle">' + SVG.shuffle + '</button>' +
          '<button class="mn-btn mn-prev" title="Previous">' + SVG.prev + '</button>' +
          '<button class="mn-btn mn-play" title="Play/pause">' + SVG.play + '</button>' +
          '<button class="mn-btn mn-next" title="Next">' + SVG.next + '</button>' +
          '<button class="mn-btn mn-repeat" title="Repeat">' + SVG.repeat + '</button>' +
          '<span class="mn-vol" title="Volume (or scroll anywhere)">' + SVG.vol + '<input type="range" class="mn-range mn-volrange" min="0" max="100" value="100"></span>' +
        '</div>' +
      '</div>' +
      '<div class="mn-flash"></div>';
    document.body.appendChild(widget);
    // Dragging the card body moves the OS window (frameless), except on controls
    // and the cover art (which is a click target — "back to full app").
    widget.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, .mn-art')) return;
      scPost('win:drag');
    });
    const clickSc = (sel) => { const el = document.querySelector(sel); if (el) el.click(); setTimeout(update, 60); };
    const on = (sel, fn) => widget.querySelectorAll(sel).forEach((b) => b.addEventListener('click', fn));
    on('.mn-prev', () => window.__hoqMedia('prev'));
    on('.mn-next', () => window.__hoqMedia('next'));
    on('.mn-play', () => { window.__hoqMedia('playpause'); setTimeout(update, 80); });
    on('.mn-shuffle', () => clickSc('.shuffleControl'));
    on('.mn-repeat', () => clickSc('.repeatControl'));
    on('.mn-like', () => clickSc('.playbackSoundBadge__like'));
    on('.mn-art', () => exitMini());
    on('.mn-t-exit', () => exitMini());
    let flashT = 0;
    const flash = (t) => { const f = widget.querySelector('.mn-flash'); f.textContent = t; f.classList.add('show'); clearTimeout(flashT); flashT = setTimeout(() => f.classList.remove('show'), 1300); };
    on('.mn-t-layout', () => {
      const keys = Object.keys(LAYOUTS), next = keys[(keys.indexOf(layout()) + 1) % keys.length];
      setPref('hoqMiniLayout', next); applyLayout(true); flash(LAYOUT_NAMES[next]);
    });
    on('.mn-t-pin', () => { setPref('hoqMiniPin', pinned() ? '0' : '1'); scPost('mini:pin:' + (pinned() ? '1' : '0')); reflectTools(); flash(pinned() ? 'Kept on top' : 'Not on top'); });
    on('.mn-t-fade', () => {
      const next = FADES[(FADES.indexOf(fade()) + 1) % FADES.length];
      setPref('hoqMiniFade', next); reflectTools(); flash(next === 100 ? 'Fade off' : 'Fades to ' + next + '% when the mouse is away');
    });
    // Overlay fade: see-through while the mouse is away, solid on hover.
    document.documentElement.addEventListener('mouseleave', () => { if (miniOn() && fade() < 100) scPost('mini:alpha:' + fade()); });
    document.documentElement.addEventListener('mouseenter', () => { if (miniOn()) scPost('mini:alpha:100'); });
    const prog = widget.querySelector('.mn-prog');
    const durNow = () => { const m = hoqMediaNow(); return m && m.dur > 0 ? m.dur : 0; };   // SoundCloud's audio, or a Go+ song's YouTube player
    prog.addEventListener('input', () => { scrubbing = true; fillR(prog); const d = durNow(); if (d) widget.querySelector('.mn-t0').textContent = fmt(prog.value / 1000 * d); });
    prog.addEventListener('change', () => { const d = durNow(); if (d) hoqSeek(prog.value / 1000 * d); scrubbing = false; });
    const vol = widget.querySelector('.mn-volrange');
    // Through the app's own volume, like the main slider: setting the element
    // alone was undone by the next play() (which re-applies the saved level) and
    // left the main slider showing the old one.
    const setVol = () => {
      fillR(vol);
      const v = Math.min(1, Math.max(0, vol.value / 100));
      if (window.__scSetVolume) window.__scSetVolume(v);
      else { const el = window.__hoqMediaEl; if (el) { try { el.muted = false; el.volume = v; } catch (e) {} } }
      const main = document.querySelector('.hoq-vol');
      if (main) {
        main.value = String(Math.round(v * 100)); updateVolFill(main);
        const pct = main.parentElement && main.parentElement.querySelector('.hoq-vol-pct');
        if (pct) pct.textContent = main.value + '%';
      }
    };
    vol.addEventListener('input', () => { adjustingVol = true; setVol(); });
    vol.addEventListener('change', () => { adjustingVol = false; });
    // scroll anywhere on the player = volume
    widget.addEventListener('wheel', (e) => { e.preventDefault(); vol.value = Math.max(0, Math.min(100, +vol.value + (e.deltaY < 0 ? 5 : -5))); setVol(); flash('Volume ' + vol.value + '%'); }, { passive: false });
  }
  const miniOn = () => document.documentElement.classList.contains('hoq-mini');
  function reflectTools() {
    widget.querySelector('.mn-t-pin').classList.toggle('on', pinned());
    widget.querySelector('.mn-t-fade').classList.toggle('on', fade() < 100);
  }
  function applyLayout(resize) {
    const l = layout();
    widget.setAttribute('data-layout', l);
    if (resize && miniOn()) scPost('mini:size:' + LAYOUTS[l][0] + 'x' + LAYOUTS[l][1]);
    reflectTools();
  }

  function np() {
    const g = (s) => document.querySelector(s);
    const t = g('.playbackSoundBadge__titleLink');
    const a = g('.playbackSoundBadge__lightLink');
    let cover = '';
    const art = g('.playControls .playbackSoundBadge__avatar span.sc-artwork, .playControls .playbackSoundBadge span.sc-artwork, .playControls__soundBadge span.sc-artwork');
    if (art) { const bg = getComputedStyle(art).backgroundImage; if (bg && bg !== 'none') cover = bg; }
    const playBtn = g('.playControls__play');
    // aria-label is the real play state ("Pause current" = playing); the class is
    // a permanent style hook, not a state flag.
    const yt = hoqYtProgress();   // a Go+ song playing from YouTube
    const paused = yt ? yt.paused : playBtn ? (playBtn.getAttribute('aria-label') || '').toLowerCase().indexOf('play') === 0 : true;
    // The link's text has a visually-hidden "Current track: …" duplicate; its
    // title attribute is the clean value.
    let title = '';
    if (t) {
      title = t.getAttribute('title') || '';
      if (!title) { const vis = [...t.children].find((c) => !c.classList.contains('sc-visuallyhidden')); title = vis ? vis.textContent.trim() : t.textContent.replace(/^\s*Current track:\s*/i, '').trim(); }
    }
    let artist = a ? (a.getAttribute('title') || a.textContent.trim()) : '';
    // a Go+ song YouTube plays on its own isn't in SoundCloud's bar
    const solo = hoqYtSolo();
    if (solo) { title = solo.title; artist = solo.artist; cover = solo.cover ? 'url("' + solo.cover + '")' : cover; }
    const like = g('.playbackSoundBadge__like');
    const liked = like ? (like.getAttribute('aria-label') || '').toLowerCase() === 'unlike' : false;
    const sh = g('.shuffleControl'); const rp = g('.repeatControl');
    const shuffling = !!(sh && sh.classList.contains('m-shuffling'));
    const repeat = rp ? (rp.classList.contains('m-one') ? 'one' : rp.classList.contains('m-all') ? 'all' : 'none') : 'none';
    return { title, artist, cover, paused, liked, shuffling, repeat };
  }
  function update() {
    if (!miniOn()) return;
    const s = np();
    const set = (sel, txt) => { const el = widget.querySelector(sel); if (el && el.textContent !== txt) el.textContent = txt; };
    set('.mn-title', s.title || 'Not playing');
    set('.mn-artist', s.artist || '');
    const line = widget.querySelector('.mn-line');
    const lineHtml = hoqEsc(s.title || 'Not playing') + (s.artist ? ' <span>· ' + hoqEsc(s.artist) + '</span>' : '');
    if (line.innerHTML !== lineHtml) line.innerHTML = lineHtml;
    const art = widget.querySelector('.mn-art'); const bg = widget.querySelector('.mn-bg');
    // the player badge only carries a 50px thumbnail: ask for the 500px one
    const big = s.cover ? s.cover.replace(/-(t\d+x\d+|large|small|badge|tiny)\.(jpg|png|jpeg)/i, '-t500x500.$2') : '';
    if (big && art.style.backgroundImage !== big) { art.style.backgroundImage = big; bg.style.backgroundImage = big; }
    widget.querySelectorAll('.mn-play').forEach((pb) => { const h = s.paused ? SVG.play : SVG.pause; if (pb.innerHTML !== h) pb.innerHTML = h; });
    widget.querySelector('.mn-like').classList.toggle('on', s.liked);
    widget.querySelector('.mn-shuffle').classList.toggle('on', s.shuffling);
    const rpBtn = widget.querySelector('.mn-repeat');
    rpBtn.classList.toggle('on', s.repeat !== 'none');
    rpBtn.classList.toggle('one', s.repeat === 'one');
    // progress + time + volume from the actual audio element
    const el = window.__hoqMediaEl, m = hoqMediaNow();
    const prog = widget.querySelector('.mn-prog'); const vol = widget.querySelector('.mn-volrange');
    const dur = m ? m.dur : 0;
    const cur = m ? m.pos : 0;
    prog.disabled = !dur;
    if (!scrubbing) { prog.value = dur ? Math.round(cur / dur * 1000) : 0; fillR(prog); set('.mn-t0', fmt(cur)); set('.mn-t1', fmt(dur)); }
    if (!adjustingVol && el) { vol.value = Math.round((el.muted ? 0 : el.volume) * 100); fillR(vol); }
  }
  function enterMini() {
    document.documentElement.classList.add('hoq-mini');
    applyLayout(false);
    const sz = LAYOUTS[layout()];
    scPost('mini:on:' + sz[0] + 'x' + sz[1] + ':' + (pinned() ? '1' : '0'));
    update();
    // Tighter cadence so the progress bar moves smoothly.
    if (!window.__hoqMiniTimer) window.__hoqMiniTimer = setInterval(update, 500);
  }
  function exitMini() {
    document.documentElement.classList.remove('hoq-mini');
    scPost('mini:off');
    if (window.__hoqMiniTimer) { clearInterval(window.__hoqMiniTimer); window.__hoqMiniTimer = null; }
  }
  window.__hoqExitMini = exitMini;   // let the host force-exit if needed
  btn.addEventListener('click', () => { miniOn() ? exitMini() : enterMini(); });
}

// ---- Profile extras -------------------------------------------------------
// On any artist profile: Play all / Shuffle, a "Find a track" box that searches
// their whole catalogue, a "You & <artist>" card from the local listening stats,
// and "New" tags on tracks posted since you last opened their page. The track
// list comes from SoundCloud's own API (same client_id the page itself uses),
// fetched once per profile per session.
const __hoqPf = { cache: {}, prev: {}, slug: '', cid: '' };
function hoqPfClientId() {
  if (__hoqPf.cid) return __hoqPf.cid;
  const n = performance.getEntriesByType('resource').map((e) => e.name).reverse().find((x) => /[?&]client_id=/.test(x));
  __hoqPf.cid = n ? ((n.match(/client_id=([^&]+)/) || [])[1] || '') : '';
  return __hoqPf.cid;
}
function hoqPfData(slug) {
  if (__hoqPf.cache[slug]) return __hoqPf.cache[slug];
  const p = (async () => {
    const cid = hoqPfClientId();
    if (!cid) throw new Error('no client id yet');
    const api = 'https://api-v2.soundcloud.com';
    const u = await fetch(api + '/resolve?url=' + encodeURIComponent('https://soundcloud.com/' + slug) + '&client_id=' + cid).then((r) => r.json());
    if (!u || u.kind !== 'user') throw new Error('not a user');
    const tracks = [];
    let next = api + '/users/' + u.id + '/tracks?limit=200&linked_partitioning=1&client_id=' + cid;
    for (let i = 0; next && i < 8; i++) {
      const j = await fetch(next).then((r) => r.json());
      (j.collection || []).forEach((t) => {
        if (!t || t.kind !== 'track') return;
        tracks.push({
          title: t.title || '', path: (t.permalink_url || '').replace(/^https?:\/\/[^/]+/, ''),
          date: Date.parse(t.display_date || t.created_at || '') || 0, dur: t.duration || 0, plays: t.playback_count || 0,
          art: (t.artwork_url || (u.avatar_url || '')).replace('-large.', '-t50x50.'),
        });
      });
      next = j.next_href ? j.next_href + (/[?&]client_id=/.test(j.next_href) ? '' : '&client_id=' + cid) : '';
    }
    return { user: u, tracks };
  })();
  __hoqPf.cache[slug] = p;
  p.catch(() => { delete __hoqPf.cache[slug]; });
  return p;
}
const hoqPfDate = (t) => {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
};
const hoqPfDur = (ms) => { const s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const hoqPfSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Open a track page through SoundCloud's own router (the player keeps going),
// then press its play button once it shows up. Listen along and jams start every
// song this way.
function hoqPfOpenAndPlay(path, seek) {
  try { sessionStorage.setItem('hoqPfAuto', JSON.stringify({ path, t: Date.now(), seek: seek > 0 ? seek : 0 })); } catch (e) {}
  // a Go+ song that ends up playing from YouTube starts there too (listen along, jams)
  window.__hoqWantPos = seek > 0 ? { path, sec: seek, t: Date.now() } : null;
  const a = document.createElement('a');
  a.href = path; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  hoqPfAutoWatch();
}
// Keep looking for the play button until it's pressed or the job runs out.
// Signed in, someone else's song page is SoundCloud's newer app in a frame, and
// that frame's changes never reach the page's own observer, which is what used
// to call hoqPfAutoPlay: the button turned up and nothing pressed it.
let _pfAutoTimer = 0, _pfGoNoted = '';
function hoqPfAutoWatch() {
  clearInterval(_pfAutoTimer);
  _pfAutoTimer = setInterval(() => {
    if (!sessionStorage.getItem('hoqPfAuto')) { clearInterval(_pfAutoTimer); return; }
    try { hoqPfAutoPlay(); } catch (e) {}
  }, 400);
}
// The play control of SoundCloud's newer song page (/n/<user>/<track> in a frame),
// for this song only: in its Track header, not the related tracks' below. The page
// draws two headers, desktop and phone, and hides one, so each is looked in, the
// one on screen first. The control's label (from SoundCloud's own code) is "Play",
// "Pause", "Loading", "Unavailable", or, on a Go+ song for an account without Go+,
// "Listen with Go+": a greyed-out link to the checkout, which nothing can play.
// Answers { el, kind }: kind 'play', 'playing' or 'go'; null while it isn't ready.
const HOQ_WEBI_PLAY_SEL = 'button[aria-label="Play"], button[aria-label="Pause"], button[aria-label="Loading"], button[aria-label="Unavailable"], ' +
  '[role="button"][aria-label="Play"], [role="button"][aria-label="Pause"], a[aria-label^="Listen with"], button[aria-label^="Listen with"]';
function hoqWebiHeroPlay(path) {
  for (const f of document.querySelectorAll('iframe')) {
    let d = null, p = '';
    try { d = f.contentDocument; p = f.contentWindow.location.pathname; } catch (e) { continue; }
    if (!d || !hoqSamePath(p.replace(/\/+$/, ''), '/n' + path)) continue;
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? 1 : 0; };
    const heads = [...d.querySelectorAll('section[aria-label="Track header"]')].sort((a, b) => shown(b) - shown(a));
    for (const head of heads) {
      const b = head.querySelector(HOQ_WEBI_PLAY_SEL);
      if (!b) continue;
      const label = b.getAttribute('aria-label') || '';
      if (label === 'Loading') return null;
      if (/^Listen with/i.test(label) || label === 'Unavailable' || b.disabled || b.getAttribute('aria-disabled') === 'true') return { el: b, kind: 'go' };
      return { el: b, kind: label === 'Pause' ? 'playing' : 'play' };
    }
    return null;
  }
  return null;
}
// SoundCloud's newer song page brings a page you've been on before back the way you left it.
// One that was playing then still says "Pause", and pressing that does nothing; or it takes
// its own song for the one that's on, and Play resumes the other song instead. The page around
// it knows better, so it's told again whenever a song page comes up, in the same two messages
// SoundCloud sends. A song SoundCloud told it about is repeated as it was (`source` says
// which playlist it's from).
const _frameTold = new WeakMap();   // frame's window -> the last track SoundCloud told it about
function hoqFrameTell(win) {
  let path = '';
  try { path = win.location.pathname; } catch (e) { return; }
  const pm = hoqScPlayer(), c = pm && pm.getCurrentSound();
  if (!c || !c.id || _yt || !/^\/n\/[^/]+\/[^/]+\/?$/.test(path)) return;
  const urn = 'soundcloud:tracks:' + c.id, was = _frameTold.get(win), u = c.get('user') || {}, on = !!document.querySelector('.playControls__play.playing');
  win.postMessage(was && was.track.urn === urn ? was : { kind: 'set-current-track', source: null, track: {
    urn, fullDuration: c.get('full_duration') || c.get('duration'), permalinkUrl: c.get('permalink_url'), title: c.get('title'),
    artworkUrl: c.get('artwork_url') || null, user: { username: u.username, permalinkUrl: u.permalink_url } } }, location.origin);
  win.postMessage({ kind: 'sync-playback-state', playbackState: { isPlayable: true, isLoading: false, isPlaying: on, isActuallyPlaying: on,
    playbackPosition: c.player ? c.player.getPosition() : 0, isMuted: false, volume: 1, lastUpdate: Date.now() } }, location.origin);
}
function hoqFrameWatch() {
  window.addEventListener('message', (e) => {
    const d = e.data, w = e.source;
    if (!d || d.kind !== 'route-change' || e.origin !== location.origin || !w || w === window) return;
    try {
      if (!w.__hoqTold) {
        w.__hoqTold = true;
        w.addEventListener('message', (m) => { const t = m.data; if (t && t.kind === 'set-current-track' && t.track && t.track.urn) _frameTold.set(w, t); });
      }
    } catch (x) { return; }
    for (const ms of [0, 300, 1000]) setTimeout(() => { try { hoqFrameTell(w); } catch (x) {} }, ms);
  });
}
function hoqPfAutoPlay() {
  let job = null; try { job = JSON.parse(sessionStorage.getItem('hoqPfAuto')); } catch (e) {}
  if (!job) return;
  if (Date.now() - job.t > 15000) { sessionStorage.removeItem('hoqPfAuto'); return; }
  if (decodeURIComponent(location.pathname).toLowerCase() !== decodeURIComponent(job.path).toLowerCase()) return;
  const hero = document.querySelector('.fullHero__title .soundTitle__playButton .sc-button-play, .fullListenHero .sc-button-play');
  const w = hero ? null : hoqWebiHeroPlay(job.path);
  const b = hero || (w && w.el);
  if (!b) return;
  const on = b.classList.contains('sc-button-pause') || /^pause/i.test(b.getAttribute('aria-label') || '');
  const itsOn = hoqSamePath(hoqGoPath(), job.path) && !!document.querySelector('.playControls__play.playing');
  if (!(w && w.kind === 'go')) {
    if (!itsOn) {
      if (Date.now() - (job.pressed || 0) < 1500) return;   // give it a moment
      // the page's button can be wrong (hoqFrameTell): put it right, then press
      if (on && w) { hoqFrameTell(w.el.ownerDocument.defaultView); return; }
      if ((job.tries || 0) >= 3) { sessionStorage.removeItem('hoqPfAuto'); return; }
      if (job.tries && w) hoqFrameTell(w.el.ownerDocument.defaultView);
      job.tries = (job.tries || 0) + 1; job.pressed = Date.now();
      try { sessionStorage.setItem('hoqPfAuto', JSON.stringify(job)); } catch (e) {}
      if (!on) b.click();
      return;
    }
  }
  sessionStorage.removeItem('hoqPfAuto');
  // A Go+ song SoundCloud won't play here: from YouTube, as a press on it would
  // (it starts at __hoqWantPos, so listen along and jams land in the right place).
  if (w && w.kind === 'go') {
    if (hoqGoOn() && hoqHasHost()) hoqGoManual(job.path, b, true);
    else if (!hoqSamePath(_pfGoNoted, job.path)) {   // once a song: jams try again
      _pfGoNoted = job.path;
      try { window.__hoqUpdate && window.__hoqUpdate('notice', 'That song needs Go+', 'SoundCloud only plays it with Go+.' + (hoqHasHost() ? ' Turn on Full Go+ songs in Settings → Desktop to hear it anyway.' : '')); } catch (e) {}
    }
    return;
  }
  if (job.seek > 0) {
    // once this track is actually playing, jump to the position (listen along)
    // (counted from when it was asked for: the page can take 5 s to open, and that
    // was how far behind the host a jam guest started)
    const t0 = Date.now(), want = () => job.seek + (Date.now() - job.t) / 1000 + 0.3;
    const iv = setInterval(() => {
      const el = window.__hoqMediaEl;
      if (Date.now() - t0 > 20000) { clearInterval(iv); return; }
      if (el && !el.paused && el.currentTime > 4 && el.readyState >= 3 && isFinite(el.duration) && want() < el.duration - 3) {
        clearInterval(iv); hoqSeek(want());
      }
    }, 250);
  }
}

// Play the artist's Tracks tab from the top, or a random track with shuffle on.
async function hoqPfPlayAll(slug, shuffle) {
  const onTracks = () => new RegExp('^/' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/tracks/?$', 'i').test(location.pathname);
  if (!onTracks()) {
    const a = document.querySelector('.userInfoBar__tabs a[href$="/tracks"]');
    if (a) a.click(); else return;
  }
  let btns = [];
  for (let i = 0; i < 50; i++) {
    btns = onTracks() ? [...document.querySelectorAll('.soundList__item .soundTitle__playButton .sc-button-play')] : [];
    if (btns.length) break;
    await hoqPfSleep(150);
  }
  if (!btns.length) return;
  const sh = document.querySelector('.playControls .shuffleControl');
  const shOn = () => !!(sh && /m-shuffling|sc-button-selected/.test(sh.className));
  if (!shuffle && shOn()) sh.click();
  const b = shuffle ? btns[Math.floor(Math.random() * btns.length)] : btns[0];
  if (!b.classList.contains('sc-button-pause')) b.click();
  if (shuffle) { await hoqPfSleep(400); if (sh && !shOn()) sh.click(); }
}

// ---- Search: Best match + Lyrics ----------------------------------------------
// SoundCloud's ranking often puts a stranger's upload or a profile above the song
// you typed. Two switches in the search sidebar put a ranked block on top of its
// results. Its own list stays below: a hidden lazy list keeps loading forever.
//   Best match: its tracks for what you typed, re-ranked so the title you typed
//     comes first (the exact title, then the whole phrase, then all the words;
//     plays break ties).
//   Lyrics: type a line you remember. Genius names the song (through the host
//     app), and its best SoundCloud upload is found the same way.
// A switch stays on for later searches until it's turned off.
const hoqNorm = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const HOQ_OTHER_VERSION = /\b(remix|sped up|speed up|slowed|reverb|nightcore|cover|bootleg|instrumental|8d|mashup|type beat)\b/;
function hoqMatchScore(t, q) {
  const title = hoqNorm(t.title);
  const bare = String(t.title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');   // without (feat …) and [tags]
  const full = hoqNorm(bare);                                                 // "Artist - Song" kept
  const core = hoqNorm(bare.replace(/^[^-–—]*\s[-–—]\s/, ''));                // and without the "Artist - "
  const user = hoqNorm(t.user && t.user.username);
  const who = user + ' ' + hoqNorm(t.publisher_metadata && t.publisher_metadata.artist);
  const words = q.split(' ').filter(Boolean), hay = ' ' + title + ' ' + who + ' ';
  let s = 0;
  if (q && (core === q || full === q || title === q || (user && user + ' ' + core === q))) s += 160;
  else if (q && (' ' + full + ' ').includes(' ' + q + ' ')) s += 120;
  else if (q && (' ' + title + ' ').includes(' ' + q + ' ')) s += 100;
  const found = words.filter((w) => hay.includes(' ' + w + ' ')).length;
  if (words.length) s += 60 * found / words.length + (found === words.length ? 20 : 0);
  // a remix, sped-up, cover… of it, unless that's what was typed
  if (HOQ_OTHER_VERSION.test(String(t.title || '').toLowerCase()) && !HOQ_OTHER_VERSION.test(q)) s -= 30;
  return s + Math.log10((t.playback_count || 0) + 1) * 4;
}
const _hoqSrchCache = new Map();
function hoqScTracks(q, limit) {
  const key = limit + '|' + q;
  if (_hoqSrchCache.has(key)) return _hoqSrchCache.get(key);
  const cid = hoqPfClientId();
  if (!cid) return Promise.reject(new Error('no client id yet'));
  const p = fetch('https://api-v2.soundcloud.com/search/tracks?q=' + encodeURIComponent(q) + '&limit=' + limit + '&client_id=' + cid)
    .then((r) => { if (!r.ok) throw new Error('search answered ' + r.status); return r.json(); })
    .then((j) => (j.collection || []).filter((t) => t && t.kind === 'track' && t.permalink_url));
  _hoqSrchCache.set(key, p);
  p.catch(() => _hoqSrchCache.delete(key));
  if (_hoqSrchCache.size > 80) _hoqSrchCache.delete(_hoqSrchCache.keys().next().value);
  return p;
}
let _lyrRid = 0;
const _lyrWait = new Map();
function hoqLyricsSongs(q) {
  return new Promise((resolve) => {
    if (!hoqHasHost()) return resolve(null);
    const rid = 'l' + (++_lyrRid);
    _lyrWait.set(rid, resolve);
    setTimeout(() => { if (_lyrWait.delete(rid)) resolve(null); }, 15000);
    scPost('lyrics:search:' + JSON.stringify({ rid, q }));
  });
}
window.__hoqLyricsRes = function (rid, list) {
  const done = _lyrWait.get(rid);
  if (done) { _lyrWait.delete(rid); done(Array.isArray(list) ? list : null); }
};
const hoqPlays = (n) => !n ? '' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M plays' : n >= 1e3 ? Math.round(n / 1e3) + 'K plays' : n + ' plays';
// One result. `extra` is HTML the caller has already escaped.
function hoqSrchRow(t, extra) {
  const path = String(t.permalink_url || '').replace(/^https?:\/\/[^/]+/, '');
  const art = hoqSafeUrl(String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t200x200.'));
  const meta = [hoqPlays(t.playback_count), t.duration ? hoqPfDur(t.duration) : ''].filter(Boolean).join(' · ');
  return '<div class="hoq-srch-row" data-path="' + hoqEsc(path) + '" title="Play">' +
    '<span class="hoq-srch-art"' + (art ? ' style="background-image:url(' + hoqEsc(JSON.stringify(art)) + ')"' : '') + '><i>▶</i></span>' +
    '<span class="hoq-srch-t"><b>' + hoqEsc(t.title) + '</b><span>' + hoqEsc((t.user && t.user.username) || '') + (extra ? ' · ' + extra : '') + '</span></span>' +
    (t.policy === 'SNIP' ? '<em class="hoq-srch-go">Go+ preview</em>' : '') +
    '<span class="hoq-srch-meta">' + hoqEsc(meta) + '</span></div>';
}
function hoqSrchBind(box) {
  box.querySelectorAll('.hoq-srch-row[data-path]').forEach((r) => r.addEventListener('click', () => { if (r.dataset.path) hoqPfOpenAndPlay(r.dataset.path, 0); }));
  box.querySelectorAll('.hoq-srch-find').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const a = document.createElement('a');
    a.href = '/search/sounds?q=' + encodeURIComponent(b.dataset.q);
    document.body.appendChild(a); a.click(); a.remove();
  }));
  const off = box.querySelector('.hoq-srch-off');
  if (off) off.addEventListener('click', () => { try { localStorage.removeItem('hoqSearchMode'); } catch (e) {} hoqSearchTick(); });
  const more = box.querySelector('.hoq-srch-more');
  if (more) more.addEventListener('click', () => { box.classList.add('all'); more.remove(); });
}
// A failed search is tried again on a later tick, not every 0.7 s.
function hoqSrchFailed(box, key, head, msg) {
  box.innerHTML = head + '<div class="hoq-srch-msg">' + msg + '</div>';
  hoqSrchBind(box);
  box.dataset.key = key + '|failed';
  setTimeout(() => { if (box.dataset.key === key + '|failed') box.dataset.key = ''; }, 6000);
}
const hoqSrchHead = (title, sub) => '<div class="hoq-srch-head"><b>' + title + '</b><span>' + sub + '</span><button type="button" class="hoq-srch-off" title="Turn off">×</button></div>';
async function hoqRenderBest(box, q, key) {
  const head = hoqSrchHead('Best match', 'The track called what you typed comes first');
  box.innerHTML = head + '<div class="hoq-srch-msg">Looking…</div>';
  let list = null;
  try { list = await hoqScTracks(q, 50); } catch (e) {}
  if (box.dataset.key !== key) return;   // the search changed meanwhile
  if (!list) return hoqSrchFailed(box, key, head, 'Couldn’t search right now. Trying again in a moment…');
  const nq = hoqNorm(q);
  const ranked = list.map((t) => ({ t, s: hoqMatchScore(t, nq) })).sort((a, b) => b.s - a.s).slice(0, 20);
  box.innerHTML = head + (ranked.length
    ? '<div class="hoq-srch-list">' + ranked.map((r, i) => hoqSrchRow(r.t, i === 0 && r.s >= 100 ? '<em class="hoq-srch-top">Top match</em>' : '')).join('') + '</div>' +
      (ranked.length > 5 ? '<button type="button" class="hoq-srch-more">Show more</button>' : '')
    : '<div class="hoq-srch-msg">No tracks called that.</div>');
  hoqSrchBind(box);
}
async function hoqRenderLyrics(box, q, key) {
  const head = hoqSrchHead('Lyrics', 'Songs with that line in them (found on Genius), on SoundCloud');
  box.innerHTML = head + '<div class="hoq-srch-msg">Looking…</div>';
  const songs = await hoqLyricsSongs(q);
  if (box.dataset.key !== key) return;
  if (!songs) return hoqSrchFailed(box, key, head, 'Couldn’t reach the lyrics search right now. Trying again in a moment…');
  if (!songs.length) { box.innerHTML = head + '<div class="hoq-srch-msg">No song with that line.</div>'; return hoqSrchBind(box); }
  const rows = await Promise.all(songs.slice(0, 5).map(async (g) => {
    let list = [];
    try { list = await hoqScTracks(g.title + ' ' + g.artist, 15); } catch (e) {}
    const nt = hoqNorm(g.title), aw = hoqNorm(g.artist).split(' ').filter((w) => w.length >= 3);
    const best = list.map((t) => {
      const hay = ' ' + hoqNorm((t.user && t.user.username) + ' ' + t.title + ' ' + ((t.publisher_metadata && t.publisher_metadata.artist) || '')) + ' ';
      return { t, s: hoqMatchScore(t, nt) + (aw.some((w) => hay.includes(' ' + w + ' ')) ? 40 : 0) };
    }).sort((a, b) => b.s - a.s)[0];
    return { g, t: best && best.s >= 100 ? best.t : null };
  }));
  if (box.dataset.key !== key) return;
  box.innerHTML = head + '<div class="hoq-srch-list">' + rows.map((r) => r.t
    ? hoqSrchRow(r.t, '<em class="hoq-srch-lyr">“' + hoqEsc(r.g.title) + '” by ' + hoqEsc(r.g.artist) + '</em>')
    : '<div class="hoq-srch-row off"><span class="hoq-srch-art"></span><span class="hoq-srch-t"><b>' + hoqEsc(r.g.title) + '</b><span>' + hoqEsc(r.g.artist) +
      ' · not found on SoundCloud</span></span><button type="button" class="hoq-srch-find" data-q="' + hoqEsc(r.g.title + ' ' + r.g.artist) + '">Search for it</button></div>').join('') + '</div>';
  hoqSrchBind(box);
}

const HOQ_SRCH_ROUTES = /^\/search(\/sounds|\/go)?\/?$/;   // Everything, Tracks, Go+ (not people, albums, playlists)
const _srchNavs = new WeakSet();
function hoqSearchTick() {
  // Desktop only: the phone builds run on the proxy's domain, which SoundCloud's
  // API doesn't answer cross-origin, and Lyrics needs the host app anyway.
  if (!hoqHasHost()) return;
  const nav = /^\/search/.test(location.pathname) && document.querySelector('.searchOptions__navigation');
  const box0 = document.getElementById('hoq-srch');
  if (!nav) { if (box0) box0.remove(); return; }
  if (!document.getElementById('hoq-srch-css')) {
    const icon = (svg) => 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
    const st = document.createElement('style');
    st.id = 'hoq-srch-css';
    st.textContent =
      '.hoq-snav.hoq-snav-best { --hoq-ni: ' + icon("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2'><circle cx='12' cy='12' r='8'/><circle cx='12' cy='12' r='4'/><circle cx='12' cy='12' r='1' fill='black'/></svg>") + '; }' +
      '.hoq-snav.hoq-snav-lyrics { --hoq-ni: ' + icon("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M4 6h10M4 11h10M4 16h6'/><path d='M17.5 17.5V8l3.5-1'/><circle cx='15.5' cy='17.5' r='2'/></svg>") + '; }' +
      '.hoq-snav .searchOptions__navigationLink { cursor: pointer; }' +
      '.hoq-snav.active .searchOptions__navigationLink::after { content: "On"; margin-left: auto; padding: 3px 7px; border-radius: 99px; font-size: 10.5px; font-weight: 700; line-height: 1; background: var(--sc-accent, #ff5500); color: #fff; -webkit-text-fill-color: #fff; }' +
      '#hoq-srch { margin: 0 0 18px; padding: 14px; border-radius: 14px; background: rgba(20,20,24,0.55); border: 1px solid rgba(255,255,255,0.08); }' +
      '#hoq-srch .hoq-srch-head { display: flex; align-items: baseline; gap: 10px; margin: 0 4px 8px; }' +
      '#hoq-srch .hoq-srch-head b { color: #fff; font-size: 15px; }' +
      '#hoq-srch .hoq-srch-head span { color: #9a9aa2; font-size: 12px; flex: 1 1 auto; }' +
      '#hoq-srch .hoq-srch-off { border: 0; background: none; color: #9a9aa2; font-size: 18px; line-height: 1; cursor: pointer; }' +
      '#hoq-srch .hoq-srch-off:hover { color: #fff; }' +
      '#hoq-srch .hoq-srch-row { display: flex; align-items: center; gap: 12px; padding: 7px 8px; border-radius: 10px; cursor: pointer; }' +
      '#hoq-srch .hoq-srch-row:hover { background: rgba(255,255,255,0.06); }' +
      '#hoq-srch:not(.all) .hoq-srch-row:nth-child(n+6) { display: none; }' +
      '#hoq-srch .hoq-srch-art { position: relative; flex: none; width: 44px; height: 44px; border-radius: 8px; background: rgba(255,255,255,0.08) center / cover no-repeat; }' +
      '#hoq-srch .hoq-srch-art i { position: absolute; inset: 0; display: grid; place-items: center; font-style: normal; color: #fff; background: rgba(0,0,0,0.45); border-radius: 8px; opacity: 0; transition: opacity .12s; }' +
      '#hoq-srch .hoq-srch-row:not(.off):hover .hoq-srch-art i { opacity: 1; }' +
      '#hoq-srch .hoq-srch-t { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }' +
      '#hoq-srch .hoq-srch-t b { color: #fff; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }' +
      '#hoq-srch .hoq-srch-t span { color: #a8a8b0; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }' +
      '#hoq-srch .hoq-srch-meta { flex: none; color: #8d8d94; font-size: 12px; }' +
      '#hoq-srch .hoq-srch-top, #hoq-srch .hoq-srch-lyr { font-style: normal; color: var(--sc-accent, #ff5500); font-weight: 600; }' +
      '#hoq-srch .hoq-srch-go { flex: none; font-style: normal; font-size: 11px; color: #d6b04a; }' +
      '#hoq-srch .hoq-srch-msg { color: #a8a8b0; font-size: 13px; padding: 8px; }' +
      '#hoq-srch .hoq-srch-more, #hoq-srch .hoq-srch-find { flex: none; margin-top: 6px; border: 1px solid rgba(255,255,255,0.14); background: transparent; color: #ddd; border-radius: 9px; padding: 6px 12px; cursor: pointer; font: 600 12px system-ui, sans-serif; }' +
      '#hoq-srch .hoq-srch-find { margin-top: 0; }' +
      '#hoq-srch .hoq-srch-row.off { cursor: default; }';
    (document.head || document.documentElement).appendChild(st);
  }
  let mode = '';
  try { mode = localStorage.getItem('hoqSearchMode') || ''; } catch (e) {}
  if (!nav.querySelector('.hoq-snav')) {
    const mk = (m, label, tip) => '<li class="g-nav-item searchOptions__navigationItem hoq-snav hoq-snav-' + m + '" data-mode="' + m + '" title="' + tip + '">' +
      '<a class="g-nav-link sc-link-primary searchOptions__navigationLink sc-text-h4" role="button" tabindex="0">' + label + '</a></li>';
    const html = mk('best', 'Best match', 'Put the track called what you typed on top') + mk('lyrics', 'Lyrics', 'Find a song from a line of its lyrics');
    const first = nav.firstElementChild;
    if (first) first.insertAdjacentHTML('afterend', html); else nav.insertAdjacentHTML('afterbegin', html);
  }
  if (!_srchNavs.has(nav)) {
    _srchNavs.add(nav);
    nav.addEventListener('click', (e) => {
      const li = e.target.closest && e.target.closest('.hoq-snav');
      if (!li) return;
      e.preventDefault(); e.stopPropagation();
      let cur = '';
      try { cur = localStorage.getItem('hoqSearchMode') || ''; } catch (e2) {}
      try { if (cur === li.dataset.mode) localStorage.removeItem('hoqSearchMode'); else localStorage.setItem('hoqSearchMode', li.dataset.mode); } catch (e2) {}
      hoqSearchTick();
    }, true);
  }
  nav.querySelectorAll('.hoq-snav').forEach((li) => li.classList.toggle('active', li.dataset.mode === mode));
  const q = (new URLSearchParams(location.search).get('q') || '').trim();
  const wrap = document.querySelector('.search__listWrapper');
  if (!mode || !q || !wrap || !HOQ_SRCH_ROUTES.test(location.pathname)) { if (box0) box0.remove(); return; }
  let box = box0;
  if (!box || box.parentElement !== wrap) {
    if (box) box.remove();
    box = document.createElement('div');
    box.id = 'hoq-srch';
    wrap.insertBefore(box, wrap.firstChild);
  }
  const key = mode + '|' + q;
  if (box.dataset.key === key || box.dataset.key === key + '|failed') return;
  box.dataset.key = key;
  box.classList.remove('all');
  (mode === 'lyrics' ? hoqRenderLyrics : hoqRenderBest)(box, q, key);
}

// ---- Go+ songs from YouTube -------------------------------------------------------
// Without Go+, SoundCloud plays only a 30-second preview of a Go+ track. When one
// starts, the app finds the same recording on YouTube (the host fetches YouTube's
// results page with a plain HTTPS request: through the WebView, as Lyrics does it,
// YouTube answers "No results found") and plays it in YouTube's embedded
// player, in a small card while it plays: YouTube's rules want its player on screen,
// at least 200x200, never a hidden background one. SoundCloud keeps the track and
// the queue. Its play button, Space, the media keys, the seek bar and the compact
// player work the YouTube player; Discord, Last.fm, stats and jams read its progress
// (playerProgress); when the video ends SoundCloud moves on. Nothing is pulled out
// of either site: SoundCloud's preview sits paused, YouTube's player plays YouTube's
// video. A Go+ subscriber gets full streams and never sees any of it.
// Desktop only (the search needs the host). Switch: Social → Settings → Desktop.
// `var`, not `let`: playerProgress() and the media keys reach these from code above.
var _yt = null;          // the YouTube stand-in for the current Go+ track (hoqYtStart)
var _ytBypass = false;   // our own presses on SoundCloud's play button go through
var _goSkip = '';        // a track whose YouTube card was closed: SoundCloud's preview it is
var _goNoAuth = false;   // SoundCloud refused the signed-in ask once: ask anonymously
var _goNoPathSince = 0;  // when the player bar last lost its song link
var _scPressAt = 0, _ytRid = 0, _ytVarRule = null;
const HOQ_YT_HOST = 'https://www.youtube-nocookie.com';
const _goInfo = new Map();   // track path → { snip, want } | null (not a track) | 'wait'
const _trackMeta = new Map(); // track path → { plays, likes, reposts, comments, genre, year } (same lookup)
const _ytWait = new Map();

// Plays, likes and the rest for a track, from the lookup hoqGoLookup makes anyway
// (asked here if nothing has asked yet). null until it's known.
function hoqTrackMeta(path) {
  if (!path || !hoqHasHost()) return null;
  const m = _trackMeta.get(path);
  if (m) return m;
  if (_goInfo.get(path) === undefined) { try { hoqGoLookup(path); } catch (e) {} }
  return null;
}

// A SoundCloud profile's avatar and name, for Friends listening (friends send only
// their profile link). Asked once per profile; null until known.
const _scUsers = new Map();   // profile url → { avatar, name } | null | 'wait'
function hoqScUser(url, then) {
  // the PC only: SoundCloud's API doesn't answer the phone site's address
  if (!hoqHasHost()) return null;
  const u = hoqSafeUrl(url).replace(/\/+$/, '');
  if (!/^https:\/\/(www\.)?soundcloud\.com\/[^/?#]+$/i.test(u)) return null;
  const v = _scUsers.get(u);
  if (v !== undefined) return v === 'wait' ? null : v;
  const cid = hoqPfClientId();
  if (!cid) return null;
  _scUsers.set(u, 'wait');
  const opts = {};
  try { opts.signal = AbortSignal.timeout(10000); } catch (e) {}
  fetch('https://api-v2.soundcloud.com/resolve?url=' + encodeURIComponent(u) + '&client_id=' + cid, opts)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      const res = j && j.kind === 'user' ? { avatar: hoqSafeUrl(j.avatar_url || ''), name: String(j.username || '') } : null;
      _scUsers.set(u, res);
      if (res && then) then(res);
    })
    .catch(() => _scUsers.set(u, null));
  return null;
}

function hoqGoOn() { try { return localStorage.getItem('hoqGoYT') !== '0'; } catch (e) { return true; } }
// The song in SoundCloud's own bar (npPublicUrl would answer with a refused Go+ song
// playing from YouTube, and then a song you start yourself would go unnoticed).
function hoqGoPath() { try { const h = hoqBarHref('.playbackSoundBadge__titleLink'); return h ? hoqTrackPath(h.split(/[?#]/)[0]) : ''; } catch (e) { return ''; } }
function hoqScAuth() {
  if (_goNoAuth) return '';
  try { const m = document.cookie.match(/(?:^|;\s*)oauth_token=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
}

// Is this track only a preview for whoever is signed in? Its streams say so: all of
// them "snipped" (a Go+ subscriber gets full ones for the same track). Asked with the
// page's own sign-in, the way SoundCloud's page asks. undefined: not known yet.
function hoqGoLookup(path) {
  const v = _goInfo.get(path);
  if (v !== undefined) return v === 'wait' ? undefined : v;
  const cid = hoqPfClientId();
  if (!cid) return undefined;
  _goInfo.set(path, 'wait');
  const tok = hoqScAuth();
  const opts = tok ? { headers: { Authorization: 'OAuth ' + tok } } : {};
  // a stalled request would leave this song on 'wait' for the whole session
  try { opts.signal = AbortSignal.timeout(10000); } catch (e) {}
  fetch('https://api-v2.soundcloud.com/resolve?url=' + encodeURIComponent('https://soundcloud.com' + path) + '&client_id=' + cid, opts)
    .then((r) => {
      if (r.status === 401 && tok) { _goNoAuth = true; _goInfo.delete(path); throw new Error('sign-in refused'); }
      if (!r.ok) throw new Error('resolve answered ' + r.status);
      return r.json();
    })
    .then((t) => {
      let res = null;
      if (t && t.kind === 'track') {
        const tc = (t.media && t.media.transcodings) || [];
        res = { snip: tc.length ? tc.every((x) => x && x.snipped) : t.policy === 'SNIP', want: hoqGoWant(t) };
        // the same answer has what the Social tab's Now playing card shows under the title
        _trackMeta.set(path, {
          plays: +t.playback_count || 0, likes: +t.likes_count || 0, reposts: +t.reposts_count || 0, comments: +t.comment_count || 0,
          genre: String(t.genre || '').trim().slice(0, 40),
          year: String(t.release_date || t.display_date || t.created_at || '').slice(0, 4),
        });
        if (_trackMeta.size > 300) _trackMeta.delete(_trackMeta.keys().next().value);
      }
      _goInfo.set(path, res);
      if (_goInfo.size > 300) _goInfo.delete(_goInfo.keys().next().value);
    })
    .catch(() => setTimeout(() => { if (_goInfo.get(path) === 'wait') _goInfo.delete(path); }, 15000));
  return undefined;
}

// "Snooze (Acoustic) [feat. Justin Bieber]" by SZA → what to search YouTube for, the
// song's own name, which version it is, and how long the full song runs.
const HOQ_YT_VERS = /\b(acoustic|remix|live|sped up|speed up|slowed|reverb|nightcore|instrumental|acapella|a cappella|demo|unplugged|reprise|extended|remaster|remastered|cover|clean|8d|bass boosted|karaoke|mashup|bootleg|radio edit|version|session)\b/g;
const hoqYtVers = (s) => new Set((hoqNorm(s).match(HOQ_YT_VERS) || []).map((w) => w === 'remastered' ? 'remaster' : w === 'speed up' ? 'sped up' : w === 'a cappella' ? 'acapella' : w));
function hoqGoWant(t) {
  const pm = t.publisher_metadata || {};
  const artist = String(pm.artist || (t.user && t.user.username) || '').trim();
  const title = String(t.title || '').trim();
  const an = hoqNorm(artist);
  // what to type into YouTube: no producer tags, the artist in front unless it's there already
  const clean = title.replace(/[(\[]\s*(prod|produced)\b[^)\]]*[)\]]/ig, ' ').replace(/\s+/g, ' ').trim();
  const q = (an && !(' ' + hoqNorm(clean) + ' ').includes(' ' + an + ' ') ? artist + ' ' : '') + clean;
  // the song's own name: no (feat …) or [tags], and no "Artist - " in front
  let core = title.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  const dash = core.match(/^\s*(.+?)\s[-–—]\s(.+)$/);
  if (dash) { const pre = hoqNorm(dash[1]); core = !an || !pre || pre.includes(an) || an.includes(pre) ? dash[2] : dash[1]; }
  // and no "feat. X" outside brackets: YouTube writes it ft., (feat. …) or not at all.
  // ("with" stays: it's in too many real titles, like "Stay With Me".)
  const coreN = (hoqNorm(core) || hoqNorm(title)).replace(/ (feat|ft|featuring) .*$/, '').trim();
  const artRaw = String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t300x300.');
  const art = hoqSafeUrl(artRaw);   // plain https only (it goes into a CSS url())
  const userUrl = hoqSafeUrl(String((t.user && t.user.permalink_url) || ''));   // the uploader, for Discord's artist link
  return { q: q.slice(0, 150), title, artist, an, art, userUrl, core: coreN || hoqNorm(title), vers: hoqYtVers(title),
    sec: Math.round((t.full_duration || t.duration || 0) / 1000) };
}

// How surely a YouTube result is this recording. The length counts most (a music
// video with a long intro drops back behind the plain audio); then the title, the
// artist's own channel, and no remix / live take / sped-up… unless that's the track.
function hoqYtScore(v, w) {
  const vt = hoqNorm(v.t), ch = hoqNorm(v.ch), hay = ' ' + vt + ' ' + ch + ' ';
  const words = w.core.split(' ').filter(Boolean);
  const found = words.filter((x) => hay.includes(' ' + x + ' ')).length;
  if (words.length && found / words.length < 0.75) return -1;   // another song
  let s = words.length ? 50 * found / words.length : 0;
  if (w.core && (' ' + vt + ' ').includes(' ' + w.core + ' ')) s += 25;
  const a = w.an, aw = a.split(' ').filter((x) => x.length > 1);
  if (a && (ch === a || ch === a + ' topic' || ch.replace(/ (vevo|official|music|records)$/, '') === a || ch.replace(/vevo$/, '') === a.replace(/ /g, ''))) s += 40;
  else if (aw.length && aw.every((x) => hay.includes(' ' + x + ' '))) s += 20;
  if (v.art) s += 15; else if (v.ver) s += 5;
  if (w.sec && v.sec) { const d = Math.abs(v.sec - w.sec); s += d <= 3 ? 45 : d <= 8 ? 30 : d <= 20 ? 5 : d <= 60 ? -25 : -60; }
  const vv = hoqYtVers(v.t);
  vv.forEach((x) => { if (!w.vers.has(x)) s -= 45; });   // a version this track isn't
  w.vers.forEach((x) => { if (!vv.has(x)) s -= 30; });   // or not the version it is
  if (/\blyrics?\b/.test(vt)) s -= 8;                     // fan lyric videos last among equals
  return s + Math.log10((+v.views || 0) + 1) * 2;
}

function hoqYtSearch(q) {
  return new Promise((resolve) => {
    if (!hoqHasHost()) return resolve(null);
    const rid = 'y' + (++_ytRid);
    _ytWait.set(rid, resolve);
    setTimeout(() => { if (_ytWait.delete(rid)) resolve(null); }, 20000);
    scPost('yt:search:' + JSON.stringify({ rid, q }));
  });
}
window.__hoqYtRes = function (rid, list) {
  const done = _ytWait.get(rid);
  if (done) { _ytWait.delete(rid); done(Array.isArray(list) ? list : null); }
};

function hoqYtStart(path, want) {
  // listen along / a jam opened it partway through: start there
  const h = window.__hoqWantPos;
  const startAt = h && hoqSamePath(h.path, path) && Date.now() - h.t < 30000 ? h.sec + (Date.now() - h.t) / 1000 : 0;
  const y = _yt = { path, want, cands: null, idx: -1, vid: '', wid: 0, frame: null, heard: false, ready: false, state: -1,
    pos: startAt, at: Date.now(), dur: want.sec || 0, wantPlay: true, t0: Date.now(), startAt, loadAt: 0, vol: -1,
    endedFor: '', advancing: false, real: null };
  hoqScPause();
  hoqYtCard();
  hoqYtPaint();
  const ask = (tries) => hoqYtSearch(want.q).then((list) => {
    if (_yt !== y) return;
    if ((!list || !list.length) && tries < 1) return ask(tries + 1);   // YouTube's answer varies request to request: once more
    y.cands = (list || []).map((v) => ({ v, s: hoqYtScore(v, want) })).filter((r) => r.s >= 60)
      .sort((a, b) => b.s - a.s).slice(0, 6).map((r) => r.v);
    if (!y.cands.length) return hoqYtGiveUp(list ? 'Couldn’t find the full song.' : 'Couldn’t look for the full song right now.');
    hoqYtLoad(0);
  });
  ask(0);
}

// Put match i in the card: YouTube's own embed, controlled the way its IFrame API
// script does it (postMessage: "listening", then commands; it answers with its state).
function hoqYtLoad(i) {
  const y = _yt;
  if (!y || !y.cands) return;
  if (i >= y.cands.length) return hoqYtGiveUp(y.cands.length > 1 ? 'None of the versions found would play here.' : 'The version found won’t play here.');
  const v = y.cands[i];
  Object.assign(y, { idx: i, vid: v.id, wid: y.wid + 1, heard: false, ready: false, state: -1, pos: y.startAt, at: Date.now(),
    dur: v.sec || y.want.sec || 0, loadAt: Date.now(), vol: -1, endedFor: '', real: null, seekOnReady: null });
  const box = hoqYtCard(), holder = box.querySelector('.hoq-yt-vid');
  if (y.frame) y.frame.remove();
  const f = document.createElement('iframe');
  f.title = 'Video player';
  f.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
  f.setAttribute('allowfullscreen', '');
  f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');   // YouTube refuses an embed that sends no referrer
  f.src = HOQ_YT_HOST + '/embed/' + encodeURIComponent(v.id) + '?enablejsapi=1&playsinline=1&rel=0&iv_load_policy=3&controls=0&disablekb=1&fs=0' +
    '&autoplay=' + (y.wantPlay ? 1 : 0) + (y.startAt >= 1 ? '&start=' + Math.floor(y.startAt) : '') +
    '&origin=' + encodeURIComponent(location.origin) + '&widgetid=' + y.wid;
  const wid = y.wid;
  f.addEventListener('load', () => {
    let n = 0;
    const iv = setInterval(() => {
      if (_yt !== y || y.wid !== wid || y.heard || ++n > 40) { clearInterval(iv); return; }
      hoqYtListen(y);
    }, 250);
  });
  holder.appendChild(f);
  y.frame = f;
  hoqYtRenderHead();
}
// "Someone is listening": after that the player sends its events and state.
function hoqYtListen(y) {
  try { y.frame.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: y.wid, channel: 'widget' }), HOQ_YT_HOST); } catch (e) {}
}

function hoqYtCmd(func, args) {
  const y = _yt;
  if (!y || !y.frame || !y.frame.contentWindow) return;
  try { y.frame.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args: args || [], id: y.wid, channel: 'widget' }), HOQ_YT_HOST); } catch (e) {}
}

function hoqYtOnMsg(e) {
  const y = _yt;
  if (!y || !y.frame || e.source !== y.frame.contentWindow || e.origin !== HOQ_YT_HOST) return;
  let d = e.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (x) { return; } }
  if (!d || typeof d !== 'object') return;
  // The player says when it can hear us; a "listening" sent before that is lost.
  if (d.event === 'readyToListen') { hoqYtListen(y); return; }
  if (!y.heard) { y.heard = true; hoqYtCmd('addEventListener', ['onStateChange']); hoqYtCmd('addEventListener', ['onError']); }
  if (d.event === 'onReady') {
    y.ready = true; y.vol = -1; hoqYtVolume();
    // a seek that came while it loaded (its start= was already set)
    if (y.seekOnReady != null) { hoqYtCmd('seekTo', [y.seekOnReady, true]); y.pos = y.seekOnReady; y.at = Date.now(); y.seekOnReady = null; }
    hoqYtCmd(y.wantPlay ? 'playVideo' : 'pauseVideo');
  } else if (d.event === 'infoDelivery' || d.event === 'initialDelivery') {
    const i = d.info;
    if (!i || typeof i !== 'object') return;
    if (typeof i.currentTime === 'number') { y.pos = i.currentTime; y.at = Date.now(); }
    if (typeof i.duration === 'number' && i.duration > 0) y.dur = i.duration;
    if (i.videoData && typeof i.videoData === 'object' && i.videoData.title) y.real = { title: String(i.videoData.title), author: String(i.videoData.author || '') };
    if (typeof i.playerState === 'number') hoqYtState(y, i.playerState);
  } else if (d.event === 'onStateChange') {
    if (typeof d.info === 'number') hoqYtState(y, d.info);
  } else if (d.event === 'onError') {
    // 100: gone; 101/150: its owner keeps it off other apps; 2/5/152/153: it won't load here. The next match.
    hoqYtLoad(y.idx + 1);
  }
}

// YouTube's states: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued.
function hoqYtState(y, st) {
  if (st === y.state) return;
  const was = y.state;
  y.state = st;
  if (st === 1 || st === 3) {
    y.ready = true;
    if (st === 1) window.__hoqEverPlayed = true;   // hoqWhenIdle: music has played, so wait for a real pause
    // it autoplayed after you'd paused from the bar while it loaded; later, you pressed play on the video
    if (!y.wantPlay) { if (Date.now() - y.loadAt < 15000) hoqYtCmd('pauseVideo'); else y.wantPlay = true; }
  } else if (st === 2 && (was === 1 || was === 3)) y.wantPlay = false;   // paused on the video itself
  else if (st === 0) hoqYtEnded(y);
  hoqYtPaint();
  hoqYtRenderHead();
}

function hoqYtEnded(y) {
  if (y.endedFor === y.vid) return;
  y.endedFor = y.vid;
  const rp = document.querySelector('.playControls .repeatControl');
  if (rp && rp.classList.contains('m-one')) { y.endedFor = ''; y.wantPlay = true; hoqYtCmd('seekTo', [0, true]); hoqYtCmd('playVideo'); return; }
  y.wantPlay = false;
  if (hoqYtJamDrives()) return;   // the jam's queue says what plays next
  if (y.manual) {
    // SoundCloud's queue never had this song: go on down the list it was pressed in
    // (another Go+ song comes back here; anything else SoundCloud plays itself)
    const nb = hoqGoNextBtn(y.btn);
    if (nb) { y.advancing = true; nb.click(); }
    return;
  }
  const nx = document.querySelector('.playControls__next, .skipControl__next');
  if (nx) { y.advancing = true; nx.click(); }
}
// The play button after this one in the same page (the next row of the list).
function hoqGoNextBtn(btn) {
  if (!btn || !btn.isConnected) return null;
  const me = btn.matches('.sc-button-play') ? btn : btn.querySelector('.sc-button-play');
  if (!me) return null;
  const all = [...btn.ownerDocument.querySelectorAll('.sc-button-play')].filter((b) => !b.closest('.playControls, #hoq-yt'));
  const i = all.indexOf(me);
  return i >= 0 ? all[i + 1] || null : null;
}
function hoqYtJamDrives() {
  try { const s = hoqJamSess(); return !!(s && _jam && (s.host ? (_jam.queue || []).length > 0 : _jamGuest.following)); } catch (e) { return false; }
}

// A Go+ song SoundCloud refused outright (pressed, never in its player bar, which may
// still show the song before): what's playing is ours to say, for Discord, Last.fm,
// stats, jams, the compact player and the player bar. null otherwise.
function hoqYtSolo() {
  const y = _yt;
  if (!y || !y.manual || !y.want) return null;
  const w = y.want;
  return { url: 'https://soundcloud.com' + y.path, title: w.title || '', artist: w.artist || '', cover: w.art || '', userUrl: w.userUrl || '' };
}

function hoqYtPos() {
  const y = _yt;
  if (!y) return 0;
  const p = y.pos + (y.state === 1 ? (Date.now() - y.at) / 1000 : 0);
  return y.dur > 0 ? Math.min(y.dur, p) : p;
}
// playerProgress() for a Go+ song on YouTube (null otherwise).
function hoqYtProgress() {
  const y = _yt;
  if (!y) return null;
  // still finding or loading it counts as playing, so a jam or Discord doesn't flicker to paused
  const starting = !y.ready && Date.now() - y.t0 < 12000;
  return { pos: Math.floor(hoqYtPos()), dur: Math.round(y.dur || 0), paused: !y.wantPlay || !(y.state === 1 || y.state === 3 || starting) };
}
// Whatever is actually playing, from whichever player has it.
function hoqMediaNow() {
  if (_yt) { const p = hoqYtProgress(); return { playing: !p.paused && _yt.ready, pos: hoqYtPos(), dur: _yt.dur || 0 }; }
  const el = window.__hoqMediaEl;
  return el ? { playing: !el.paused, pos: el.currentTime || 0, dur: isFinite(el.duration) ? el.duration : 0 } : null;
}

function hoqYtPlay() {
  const y = _yt;
  if (!y) return;
  y.wantPlay = true;
  if (y.state === 0) { y.endedFor = ''; hoqYtCmd('seekTo', [0, true]); }
  hoqYtCmd('playVideo');
  hoqYtPaint();
}
function hoqYtPause() { const y = _yt; if (!y) return; y.wantPlay = false; hoqYtCmd('pauseVideo'); hoqYtPaint(); }
function hoqYtToggle() { const p = hoqYtProgress(); if (!p) return; if (p.paused) hoqYtPlay(); else hoqYtPause(); }
// window.__hoqMedia (media keys, compact player): true when the YouTube player took it.
function hoqYtMedia(action) {
  if (!_yt) return false;
  if (action === 'next' || action === 'prev') return false;   // SoundCloud's queue
  if (action === 'stop' || action === 'pause') hoqYtPause();
  else if (action === 'play') hoqYtPlay();
  else hoqYtToggle();
  return true;
}
// hoqSeek(): true when the YouTube player took it.
function hoqYtSeek(sec) {
  const y = _yt;
  if (!y) return false;
  if (!(sec >= 0)) return true;
  if (y.ready) { hoqYtCmd('seekTo', [sec, true]); y.pos = sec; y.at = Date.now(); hoqYtPaint(); }
  else {
    // still finding it: it starts there. Already loading: there once it's ready.
    y.startAt = sec; y.pos = sec;
    if (y.frame) y.seekOnReady = sec;
  }
  return true;
}
// The app's own volume (the slider, the compact player) on the YouTube player too.
function hoqYtVolume() {
  const y = _yt;
  if (!y || !y.ready) return;
  let v = 1;
  try { if (window.__scGetVolume) v = window.__scGetVolume(); } catch (e) {}
  const want = Math.round(Math.max(0, Math.min(1, +v || 0)) * 100);
  if (want === y.vol) return;
  y.vol = want;
  hoqYtCmd('setVolume', [want]);
  hoqYtCmd(want === 0 ? 'mute' : 'unMute');
}

// Our presses on SoundCloud's own play button (pause its preview, play the next song).
function hoqScPress() {
  const b = document.querySelector('.playControls__play');
  if (!b) return;
  _scPressAt = Date.now();
  _ytBypass = true;
  try { b.click(); } finally { _ytBypass = false; }
}
// once per 1.5 s: the button's state lags a press, and a second press would undo it
function hoqScPause() { if (Date.now() - _scPressAt > 1500 && !hoqScProgress().paused) hoqScPress(); }
function hoqScPlay() { if (Date.now() - _scPressAt > 1500 && hoqScProgress().paused) hoqScPress(); }

function hoqYtStop(keepCard) {
  const y = _yt;
  _yt = null;
  if (y && y.frame) { try { y.frame.remove(); } catch (e) {} }
  const box = document.getElementById('hoq-yt');
  if (box && !keepCard) box.remove();
  hoqYtPaint();
}
// Nothing on YouTube would do: say so for a moment, and SoundCloud's preview plays.
function hoqYtGiveUp(msg) {
  const y = _yt;
  if (!y) return;
  _goSkip = y.path;
  const resume = y.wantPlay, path = y.path;
  hoqYtStop(true);
  const box = document.getElementById('hoq-yt');
  if (box) {
    box.classList.add('gone');
    box.querySelector('.hoq-yt-sub').textContent = 'The 30-second preview plays instead';
    box.querySelector('.hoq-yt-vid').innerHTML = '<div class="hoq-yt-msg">' + hoqEsc(msg) + '</div>';
    box.querySelectorAll('.hoq-yt-next').forEach((b) => { b.hidden = true; });
    setTimeout(() => { if (!_yt && box.isConnected) box.remove(); }, 7000);
  }
  // (still this song: you may have moved on, or paused something else, meanwhile)
  if (resume) setTimeout(() => { if (!_yt && hoqSamePath(hoqGoPath(), path)) hoqScPlay(); }, 1600);
}

// The card: our own little player around the video. The song's cover, title and
// artist (SoundCloud's), our play / seek controls in the accent, "wrong song" and
// close. The video itself stays fully on screen, uncovered (the embed's terms want
// that), with its own controls hidden in favour of ours. Dragged by its top row;
// where you leave it is kept.
const HOQ_YT_IC = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.7v12.6c0 .8.9 1.3 1.6.9l9.9-6.3c.6-.4.6-1.4 0-1.8L9.6 4.8C8.9 4.4 8 4.9 8 5.7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3l4 4-4 4"/><path d="M21 7H9a4 4 0 0 0-4 4"/><path d="M7 21l-4-4 4-4"/><path d="M3 17h12a4 4 0 0 0 4-4"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};
function hoqYtCard() {
  let box = document.getElementById('hoq-yt');
  if (box && box.classList.contains('gone')) { box.remove(); box = null; }
  if (!box) {
    hoqYtCss();
    box = document.createElement('div');
    box.id = 'hoq-yt';
    box.innerHTML =
      '<div class="hoq-yt-vid"><div class="hoq-yt-msg">Finding the full song…</div></div>' +
      '<div class="hoq-yt-top" title="Drag to move">' +
        '<i class="hoq-yt-art"></i>' +
        '<span class="hoq-yt-t"><b class="hoq-yt-title">Full song</b><span class="hoq-yt-sub">Finding it…</span></span>' +
        '<button type="button" class="hoq-yt-btn hoq-yt-next" title="Not this song? Try the next one" hidden>' + HOQ_YT_IC.swap + '</button>' +
        '<button type="button" class="hoq-yt-btn hoq-yt-x" title="Close (back to the 30-second preview)">' + HOQ_YT_IC.x + '</button>' +
      '</div>' +
      '<div class="hoq-yt-ctl">' +
        '<button type="button" class="hoq-yt-pp" title="Play / pause"><span class="i-play">' + HOQ_YT_IC.play + '</span><span class="i-pause">' + HOQ_YT_IC.pause + '</span></button>' +
        '<span class="hoq-yt-t0"></span>' +
        '<div class="hoq-yt-seek"><div class="hoq-yt-fill"></div><div class="hoq-yt-knob"></div></div>' +
        '<span class="hoq-yt-t1"></span>' +
      '</div>';
    document.body.appendChild(box);
    box.querySelector('.hoq-yt-next').addEventListener('click', () => { if (_yt && _yt.cands) { _yt.startAt = 0; hoqYtLoad(_yt.idx + 1); } });
    box.querySelector('.hoq-yt-x').addEventListener('click', () => { if (_yt) { _goSkip = _yt.path; hoqYtStop(); } else box.remove(); });
    box.querySelector('.hoq-yt-pp').addEventListener('click', () => hoqYtToggle());
    // seek: press or drag along the bar
    const seek = box.querySelector('.hoq-yt-seek');
    const seekAt = (x) => { const r = seek.getBoundingClientRect(); if (_yt && _yt.dur > 0 && r.width > 0) hoqYtSeek(Math.max(0, Math.min(1, (x - r.left) / r.width)) * _yt.dur); };
    seek.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      seekAt(e.clientX);
      box.classList.add('drag');
      const mv = (ev) => seekAt(ev.clientX);
      const up = () => { window.removeEventListener('mousemove', mv, true); window.removeEventListener('mouseup', up, true); box.classList.remove('drag'); };
      window.addEventListener('mousemove', mv, true);
      window.addEventListener('mouseup', up, true);
    });
    hoqYtDrag(box);
  }
  hoqYtPlace(box);
  return box;
}
function hoqYtPlace(box) {
  let p = null;
  try { p = JSON.parse(localStorage.getItem('hoqYtPos') || 'null'); } catch (e) {}
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return;   // bottom left, above the player bar
  const w = box.offsetWidth || 372, h = box.offsetHeight || 300;
  box.style.left = Math.round(Math.max(0, Math.min(innerWidth - w, p.x))) + 'px';
  box.style.top = Math.round(Math.max(40, Math.min(innerHeight - h - 4, p.y))) + 'px';
  box.style.bottom = 'auto';
}
function hoqYtDrag(box) {
  box.querySelector('.hoq-yt-top').addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    const r = box.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    box.classList.add('drag');   // the video can't swallow the mouse halfway
    const move = (ev) => {
      box.style.left = Math.round(Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx))) + 'px';
      box.style.top = Math.round(Math.max(40, Math.min(innerHeight - r.height - 4, ev.clientY - dy))) + 'px';
      box.style.bottom = 'auto';
    };
    const up = () => {
      window.removeEventListener('mousemove', move, true);
      window.removeEventListener('mouseup', up, true);
      box.classList.remove('drag');
      try { localStorage.setItem('hoqYtPos', JSON.stringify({ x: parseFloat(box.style.left) || 0, y: parseFloat(box.style.top) || 0 })); } catch (e2) {}
    };
    window.addEventListener('mousemove', move, true);
    window.addEventListener('mouseup', up, true);
  });
}
function hoqYtRenderHead() {
  const y = _yt, box = document.getElementById('hoq-yt');
  if (!y || !box) return;
  const w = y.want || {};
  const title = w.title || 'Full song', artist = w.artist || '';
  const tEl = box.querySelector('.hoq-yt-title');
  if (tEl.textContent !== title) { tEl.textContent = title; tEl.title = title; }
  let sub = artist;
  const v = y.cands && y.cands[y.idx];
  if (!v) sub = 'Finding the full song…';
  // the browser held back autoplay (no click in the app yet this session)
  else if (y.ready && y.wantPlay && (y.state === -1 || y.state === 5) && Date.now() - y.loadAt > 8000) sub = 'Press play to start';
  const sEl = box.querySelector('.hoq-yt-sub');
  if (sEl.textContent !== sub) sEl.textContent = sub;
  const art = box.querySelector('.hoq-yt-art'), au = w.art ? 'url("' + w.art + '")' : '';
  if (art.style.backgroundImage !== au) art.style.backgroundImage = au;
  const nx = box.querySelector('.hoq-yt-next'), more = !!(y.cands && y.idx + 1 < y.cands.length);
  if (nx.hidden === more) nx.hidden = !more;
  const msg = box.querySelector('.hoq-yt-msg');
  if (msg && msg.hidden !== !!y.frame) msg.hidden = !!y.frame;
}

const hoqYtFmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + x : m + ':' + x;
};
// SoundCloud's bar shows the YouTube player's time and play state. The numbers go
// through a stylesheet rule (CSSOM): no DOM writes, so no page observer wakes 4×/s.
function hoqYtVars() {
  const sh = _ytVarRule && _ytVarRule.parentStyleSheet;
  if (sh && sh.ownerNode && sh.ownerNode.isConnected) return _ytVarRule.style;
  hoqYtCss();
  const st = document.getElementById('hoq-yt-css');
  if (!st || !st.sheet) return null;
  _ytVarRule = st.sheet.cssRules[st.sheet.insertRule(':root {}', st.sheet.cssRules.length)];
  return _ytVarRule.style;
}
function hoqYtPaint() {
  const de = document.documentElement, y = _yt, p = y ? hoqYtProgress() : null;
  const solo = hoqYtSolo();
  de.classList.toggle('hoq-yt-on', !!y);
  de.classList.toggle('hoq-yt-playing', !!(p && !p.paused));
  de.classList.toggle('hoq-yt-solo', !!solo);
  const vs = (y || _ytVarRule) ? hoqYtVars() : null;
  if (!vs) return;
  if (!y) { ['--hoq-yt-p', '--hoq-yt-t0', '--hoq-yt-t1', '--hoq-yt-cover', '--hoq-yt-label'].forEach((k) => vs.removeProperty(k)); return; }
  const pos = hoqYtPos(), dur = y.dur || 0;
  vs.setProperty('--hoq-yt-p', dur > 0 ? Math.min(1, pos / dur).toFixed(4) : '0');
  vs.setProperty('--hoq-yt-t0', JSON.stringify(hoqYtFmt(pos)));
  vs.setProperty('--hoq-yt-t1', JSON.stringify(hoqYtFmt(dur)));
  // a song SoundCloud refused: its bar may still show the song before, so it shows this one
  if (solo) {
    const label = JSON.stringify(solo.title) + ' "\\A " ' + JSON.stringify(solo.artist);
    if (vs.getPropertyValue('--hoq-yt-label') !== label) vs.setProperty('--hoq-yt-label', label);
    const cov = solo.cover ? 'url(' + JSON.stringify(solo.cover) + ')' : 'none';
    if (vs.getPropertyValue('--hoq-yt-cover') !== cov) vs.setProperty('--hoq-yt-cover', cov);
  }
}

function hoqYtCss() {
  if (document.getElementById('hoq-yt-css')) return;
  const st = document.createElement('style');
  st.id = 'hoq-yt-css';
  st.textContent = `
    #hoq-yt { position: fixed; left: 16px; bottom: 66px; z-index: 99990; width: 372px; box-sizing: border-box; padding: 8px;
      border-radius: 16px; overflow: hidden; color: #ececf1;
      background: linear-gradient(180deg, rgba(255,255,255,0.05), rgba(255,255,255,0) 120px), rgba(14,14,19,0.84);
      border: 1px solid rgba(255,255,255,0.1); box-shadow: 0 16px 44px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.06);
      backdrop-filter: blur(30px) saturate(1.7); -webkit-backdrop-filter: blur(30px) saturate(1.7);
      font: 500 12px Inter,-apple-system,"Segoe UI",Arial,sans-serif; }
    #hoq-yt .hoq-yt-vid { position: relative; width: 356px; height: 200px; border-radius: 10px; overflow: hidden; background: #000; }
    #hoq-yt .hoq-yt-vid iframe { display: block; width: 356px; height: 200px; border: 0; }
    #hoq-yt.drag iframe { pointer-events: none; }
    #hoq-yt .hoq-yt-msg { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 0 28px;
      text-align: center; color: #a8a8b2; font-size: 12.5px; line-height: 1.4;
      background: radial-gradient(120% 90% at 50% 40%, color-mix(in srgb, var(--sc-accent, #ff5500) 22%, #0d0d10), #0b0b0e); }
    #hoq-yt .hoq-yt-msg[hidden] { display: none; }
    #hoq-yt .hoq-yt-top { display: flex; align-items: center; gap: 10px; padding: 10px 2px 2px 2px; cursor: move; user-select: none; }
    #hoq-yt .hoq-yt-art { flex: none; width: 40px; height: 40px; border-radius: 8px; background: #22222a center / cover no-repeat;
      box-shadow: 0 2px 8px rgba(0,0,0,0.35); }
    #hoq-yt .hoq-yt-t { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; line-height: 1.25; }
    #hoq-yt .hoq-yt-title { color: #fff; font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #hoq-yt .hoq-yt-sub { color: #9a9aa6; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #hoq-yt .hoq-yt-btn { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0;
      border: 0; border-radius: 9px; background: transparent; color: #a6a6b0; cursor: pointer; transition: background .12s ease, color .12s ease; }
    #hoq-yt .hoq-yt-btn:hover { background: rgba(255,255,255,0.09); color: #fff; }
    #hoq-yt .hoq-yt-btn svg { width: 15px; height: 15px; }
    #hoq-yt .hoq-yt-btn[hidden] { display: none; }
    #hoq-yt .hoq-yt-ctl { display: flex; align-items: center; gap: 10px; padding: 8px 4px 2px 2px; }
    #hoq-yt .hoq-yt-pp { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; padding: 0;
      border: 0; border-radius: 50%; cursor: pointer; color: #fff;
      background: var(--sc-accent-bg, var(--sc-accent, #ff5500)); box-shadow: 0 3px 10px rgba(0,0,0,0.4); transition: filter .12s ease, transform .1s ease; }
    #hoq-yt .hoq-yt-pp:hover { filter: brightness(1.1); }
    #hoq-yt .hoq-yt-pp:active { transform: scale(.94); }
    #hoq-yt .hoq-yt-pp svg { width: 15px; height: 15px; display: block; }
    #hoq-yt .hoq-yt-pp .i-pause { display: none; }
    html.hoq-yt-playing #hoq-yt .hoq-yt-pp .i-play { display: none; }
    html.hoq-yt-playing #hoq-yt .hoq-yt-pp .i-pause { display: block; }
    #hoq-yt .hoq-yt-t0, #hoq-yt .hoq-yt-t1 { flex: none; min-width: 30px; font-size: 11px; color: #8e8e99; font-variant-numeric: tabular-nums; }
    #hoq-yt .hoq-yt-t1 { text-align: right; }
    #hoq-yt .hoq-yt-t0::after { content: var(--hoq-yt-t0, "0:00"); color: #c9c9d2; }
    #hoq-yt .hoq-yt-t1::after { content: var(--hoq-yt-t1, "0:00"); }
    #hoq-yt .hoq-yt-seek { position: relative; flex: 1 1 auto; height: 16px; cursor: pointer; }
    #hoq-yt .hoq-yt-seek::before { content: ''; position: absolute; left: 0; right: 0; top: 6px; height: 4px; border-radius: 99px; background: rgba(255,255,255,0.14); }
    #hoq-yt .hoq-yt-fill { position: absolute; left: 0; top: 6px; height: 4px; border-radius: 99px; width: calc(var(--hoq-yt-p, 0) * 100%);
      background: var(--sc-accent-bg, var(--sc-accent, #ff5500)); }
    #hoq-yt .hoq-yt-knob { position: absolute; top: 3px; left: calc(var(--hoq-yt-p, 0) * 100%); width: 10px; height: 10px; margin-left: -5px;
      border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,0.5); opacity: 0; transition: opacity .12s ease; }
    #hoq-yt .hoq-yt-seek:hover .hoq-yt-knob, #hoq-yt.drag .hoq-yt-knob { opacity: 1; }
    #hoq-yt.gone .hoq-yt-vid { height: auto; background: none; }
    #hoq-yt.gone .hoq-yt-msg { position: static; padding: 14px 12px; background: none; justify-content: flex-start; text-align: left; }
    #hoq-yt.gone .hoq-yt-ctl { display: none; }
    html.hoq-yt-on .playControls .playbackTimeline__progressBar { width: calc(var(--hoq-yt-p, 0) * 100%) !important; transition: none !important; }
    html.hoq-yt-on .playControls .playbackTimeline__progressHandle { left: calc(var(--hoq-yt-p, 0) * 100%) !important; transition: none !important; }
    html.hoq-yt-on .playControls .playbackTimeline__timePassed > *, html.hoq-yt-on .playControls .playbackTimeline__duration > * { display: none !important; }
    html.hoq-yt-on .playControls .playbackTimeline__timePassed::after { content: var(--hoq-yt-t0, ""); color: #c9c9d2; }
    html.hoq-yt-on .playControls .playbackTimeline__duration::after { content: var(--hoq-yt-t1, ""); }
    html.hoq-yt-playing .playControls .playControls__play { background-image: none !important; position: relative !important; }
    html.hoq-yt-playing .playControls .playControls__play svg { visibility: hidden !important; }
    html.hoq-yt-playing .playControls .playControls__play::after { content: ''; position: absolute; left: 50%; top: 50%; width: 11px; height: 12px;
      transform: translate(-50%, -50%); box-sizing: border-box; border-left: 4px solid #fff; border-right: 4px solid #fff; pointer-events: none; }
    /* a song SoundCloud refused isn't in its bar: the bar's song slot shows it instead
       of whatever was there before (that one's links can't be clicked meanwhile) */
    html.hoq-yt-solo .playControls .playbackSoundBadge { position: relative !important; }
    html.hoq-yt-solo .playControls .playbackSoundBadge > * { visibility: hidden !important; }
    html.hoq-yt-solo .playControls .playbackSoundBadge::before { content: ''; position: absolute; left: 0; top: 50%; width: 30px; height: 30px;
      transform: translateY(-50%); border-radius: 4px; background: #22222a var(--hoq-yt-cover, none) center / cover no-repeat; visibility: visible; }
    html.hoq-yt-solo .playControls .playbackSoundBadge::after { content: var(--hoq-yt-label, ""); position: absolute; left: 40px; right: 4px; top: 50%;
      transform: translateY(-50%); white-space: pre; overflow: hidden; text-overflow: ellipsis; visibility: visible;
      font: 600 12px/1.4 Inter,-apple-system,"Segoe UI",Arial,sans-serif; color: #ececf1; }
  `;
  (document.head || document.documentElement).appendChild(st);
}

// Each tick while YouTube has the song: a player that never answered gets the next
// match, the app's volume follows, the card's text stays current.
function hoqYtKeep() {
  const y = _yt;
  if (!y) return;
  if (y.frame && !y.heard && Date.now() - y.loadAt > 15000) hoqYtLoad(y.idx + 1);
  hoqYtVolume();
  hoqYtRenderHead();
}

// Every half second: a Go+ preview just started → YouTube; the song changed → back to SoundCloud.
function hoqGoTick() {
  if (!hoqHasHost() || window.top !== window) return;
  const path = hoqGoPath();
  // No song in the bar: SoundCloud redrawing it, most likely. Only a bar that stays
  // empty ends the YouTube song; a blink mustn't stop it or forget a closed card.
  if (!path) {
    if (!_goNoPathSince) _goNoPathSince = Date.now();
    if (_yt && !_yt.manual && Date.now() - _goNoPathSince > 5000) hoqYtStop();
    // a song SoundCloud refused never reaches its bar: an empty bar is normal then,
    // and the player still needs looking after
    if (_yt && _yt.manual) hoqYtKeep();
    return;
  }
  _goNoPathSince = 0;
  const y = _yt;
  if (y && !hoqSamePath(path, y.path) && !(y.manual && hoqSamePath(path, y.barAt))) {
    // you moved on (Next, another song): that one plays, even after a paused preview
    const go = y.wantPlay || y.advancing;
    hoqYtStop();
    if (go) setTimeout(() => { if (!_yt && hoqSamePath(hoqGoPath(), path)) hoqScPlay(); }, 900);
  }
  if (_goSkip && !hoqSamePath(path, _goSkip)) _goSkip = '';
  const scOn = !hoqScProgress().paused;
  if (_yt) {
    // SoundCloud's preview started up again (a play button we don't catch): the video plays instead
    if (scOn) { hoqScPause(); hoqYtPlay(); }
    hoqYtKeep();
    return;
  }
  if (!hoqGoOn() || (_goSkip && hoqSamePath(path, _goSkip))) return;
  const info = hoqGoLookup(path);   // asked once a song is in the bar, so it's known by the time it plays
  if (!scOn || !info || !info.snip) return;
  // SoundCloud is playing it in full after all (a Go+ account whose sign-in the page
  // couldn't read): leave it. A preview's stream is 30 s long.
  const el = window.__hoqMediaEl;
  if (el && !el.paused && isFinite(el.duration) && el.duration > 45) return;
  hoqYtStart(path, info.want);
}

// ---- Phone site: soundcloud.com links stay in the app -------------------------
// On sc.holdonquietly.com a link to soundcloud.com itself (the new app's frames
// build some from SoundCloud's own data, and our own rows link the public page)
// left the site, and from the Home Screen app iOS hands soundcloud.com to the
// SoundCloud app. On the proxy such a link goes through this page's own router
// instead: a relative link clicked in the top page, which SoundCloud's app
// navigates to without a reload, so the music keeps playing.
const HOQ_SC_HOST = /^(www\.|m\.)?soundcloud\.com$/i;
const hoqOnProxy = () => /(^|\.)holdonquietly\.com$/i.test(location.hostname);
function hoqScPath(href) {
  try {
    const u = new URL(href, location.href);
    return HOQ_SC_HOST.test(u.hostname) ? (u.pathname + u.search + u.hash) || '/' : null;
  } catch (e) { return null; }
}
function hoqSoftNav(path) {
  try {
    const d = window.top.document;
    const a = d.createElement('a');
    a.href = path;
    a.style.display = 'none';
    d.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) { try { window.top.location.assign(path); } catch (er) {} }
}
function attachScLinkGuard(doc) {
  if (!hoqOnProxy() || !doc || doc.__hoqScGuard) return;
  doc.__hoqScGuard = true;
  const w = doc.defaultView || window;
  w.addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    const p = hoqScPath(a.getAttribute('href'));
    if (p == null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    hoqSoftNav(p);
  }, true);
  if (typeof w.open === 'function' && !w.open.__hoq) {
    const open0 = w.open;
    const open1 = function (u) {
      const p = hoqScPath(String(u || ''));
      if (p != null) { hoqSoftNav(p); return null; }
      return open0.apply(this, arguments);
    };
    open1.__hoq = true;
    w.open = open1;
  }
}
if (window.top === window) attachScLinkGuard(document);

// ---- A play press that SoundCloud answers with its Go+ sales page ----------------
// A track only Go+ can play doesn't even get a 30-second preview: pressing play
// opens SoundCloud's Go+ checkout instead (the host stops that page loading and
// calls __hoqGoAd). So nothing ever reaches the player bar for hoqGoTick to catch.
// Remember which track's play button was just pressed (in the page and in the
// new-app frames: Home, the new track page) and play that one in full here.
var _goPress = null;   // { path, t }
const HOQ_NOT_TRACK = /^\/(discover|search|you|stream|feed|charts|tags|pages|upload|settings|messages|notifications|people|terms-of-use|imprint)(\/|$)/;
function hoqPressedPath(btn, doc) {
  const row = btn.closest('.soundList__item, .soundBadge, .trackItem, .compactTrackListItem, .queueItemView, [role="listitem"], .MuiCard-root, .sound, li, article');
  for (const a of (row ? row.querySelectorAll('a[href]') : [])) {
    const p = hoqTrackPath(a.href || '');
    if (p && p.split('/').filter(Boolean).length === 2 && !HOQ_NOT_TRACK.test(p)) return p;
  }
  // the big play button on a track's own page
  if (btn.closest('.fullHero, .fullListenHero, .listenHero, section[aria-label="Track header"]')) {
    const p = (doc.defaultView || window).location.pathname.replace(/^\/n\//, '/');
    if (p.split('/').filter(Boolean).length === 2 && !HOQ_NOT_TRACK.test(p)) return p;
  }
  return '';
}
function attachGoPress(doc) {
  if (!doc || doc.__hoqGoPress) return;
  doc.__hoqGoPress = true;
  // on the window, capturing: SoundCloud stops a press on a Go+ play button there,
  // before it ever reaches the document
  (doc.defaultView || window).addEventListener('click', (e) => {
    if (_ytBypass) return;
    const b = e.target && e.target.closest && e.target.closest('.sc-button-play, .playButton, .soundTitle__playButton, .entity-card__play-button, button[aria-label="Play"], [role="button"][aria-label="Play"], a[aria-label^="Listen with"], button[aria-label^="Listen with"]');
    if (!b) return;
    const path = hoqPressedPath(b, doc);
    if (!path) return;
    _goPress = { path, t: Date.now(), btn: b };
    // Signed out (and on some pages signed in) SoundCloud greys the button out
    // ("Unavailable") and a press does nothing at all, not even the sales page.
    // The newer pages' Go+ songs have "Listen with Go+" there instead: a link to the
    // checkout. Either press is ours: play it right away.
    if (hoqGoOn() && hoqHasHost() && (b.matches('.sc-button-disabled, [aria-label^="Listen with"]') || b.querySelector('.sc-button-disabled'))) {
      e.preventDefault(); e.stopImmediatePropagation();
      _goPress = null;
      hoqGoManual(path, b, true);
    }
  }, true);
}
window.__hoqGoAd = function (url) {
  const p = _goPress;
  _goPress = null;
  if (!p || Date.now() - p.t > 6000) return;
  hoqGoManual(p.path, p.btn, false);
};
// Play a track SoundCloud refused outright, in full from YouTube. `press`: straight
// from its play button, so pressing it again while it plays pauses / plays it.
var _goManualFor = '';
function hoqGoManual(path, btn, press) {
  if (!hoqGoOn() || !hoqHasHost()) return;
  if (_yt && hoqSamePath(_yt.path, path)) { if (press) hoqYtToggle(); return; }
  if (hoqSamePath(_goManualFor, path)) return;   // already being looked up
  _goManualFor = path;
  _goSkip = '';
  let n = 0;
  const go = () => {
    const info = hoqGoLookup(path);
    if (info === undefined && ++n < 40) { setTimeout(go, 250); return; }
    _goManualFor = '';
    if (!info || !info.want) {
      try { window.__hoqUpdate && window.__hoqUpdate('notice', 'Couldn’t play that one', 'SoundCloud didn’t answer about it. Try again in a moment.'); } catch (e) {}
      return;
    }
    if (_yt) hoqYtStop();
    hoqYtStart(path, info.want);
    // The player bar never got this track (SoundCloud refused it): it may still show
    // the song before. That isn't "you moved on", so the tick leaves this one be.
    if (_yt) { _yt.manual = true; _yt.barAt = hoqGoPath(); _yt.btn = btn || null; hoqYtPaint(); }
  };
  go();
}
if (window.top === window) attachGoPress(document);

// While YouTube has the song: SoundCloud's play button (and the song's own big one on
// its page), its seek bar and Space work the YouTube player. Capture on window, ahead
// of every listener SoundCloud has; our own presses (_ytBypass) go through.
if (window.top === window) {
  window.addEventListener('message', hoqYtOnMsg);
  window.addEventListener('click', (e) => {
    if (!_yt || _ytBypass) return;
    const t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    let hit = !!t.closest('.playControls__play');
    if (!hit && t.closest('.fullHero .sc-button-play, .fullListenHero .sc-button-play, .listenHero .sc-button-play')) hit = hoqSamePath(location.pathname, _yt.path);
    if (hit) { e.preventDefault(); e.stopImmediatePropagation(); hoqYtToggle(); return; }
    if (t.closest('.playControls .playbackTimeline__progressWrapper')) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener('mousedown', (e) => {
    if (!_yt || _ytBypass || e.button !== 0) return;
    const w = e.target && e.target.closest && e.target.closest('.playControls .playbackTimeline__progressWrapper');
    if (!w) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const r = w.getBoundingClientRect();
    if (r.width > 0 && _yt.dur > 0) hoqYtSeek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * _yt.dur);
  }, true);
  window.addEventListener('keydown', (e) => {
    if (!_yt || e.repeat || e.ctrlKey || e.metaKey || e.altKey || (e.code !== 'Space' && e.key !== ' ')) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName || ''))) return;
    e.preventDefault(); e.stopImmediatePropagation();
    hoqYtToggle();
  }, true);
  window.addEventListener('resize', () => { const b = document.getElementById('hoq-yt'); if (b) hoqYtPlace(b); });
}
// For tests and DevTools: what the YouTube stand-in is doing.
window.__hoqYtInfo = () => (_yt ? {
  path: _yt.path, q: _yt.want.q, vid: _yt.vid, idx: _yt.idx, state: _yt.state, ready: _yt.ready, heard: _yt.heard,
  wantPlay: _yt.wantPlay, pos: Math.round(hoqYtPos()), dur: Math.round(_yt.dur), real: _yt.real, manual: !!_yt.manual, solo: hoqYtSolo(),
  cands: (_yt.cands || []).map((c) => c.id + ' ' + c.sec + 's ' + c.t + ' / ' + c.ch),
} : null);

function setupProfileExtras() {
  hoqPfAutoPlay();
  const bar = document.querySelector('.l-user-hero') && document.querySelector('.userInfoBar__buttons');
  if (!bar) { const r = document.getElementById('hoq-pf-res'); if (r) r.remove(); return; }
  const slug = (location.pathname.split('/')[1] || '').toLowerCase();
  if (!slug || /^(you|discover|search|stream|feed|charts|upload|settings|messages|notifications|pages|terms-of-use|people)$/.test(slug)) return;

  // When did you last open this profile? Kept per profile; this visit's "since"
  // stays fixed until the app restarts, so the New tags don't vanish on a re-render.
  if (!(slug in __hoqPf.prev)) {
    let seen = {}; try { seen = JSON.parse(localStorage.getItem('hoqProfSeen')) || {}; } catch (e) {}
    __hoqPf.prev[slug] = seen[slug] || 0;
    seen[slug] = Date.now();
    const keys = Object.keys(seen);
    if (keys.length > 600) keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - 600).forEach((k) => delete seen[k]);
    try { localStorage.setItem('hoqProfSeen', JSON.stringify(seen)); } catch (e) {}
  }
  const prev = __hoqPf.prev[slug];

  if (!document.getElementById('hoq-pf-css')) {
    const st = document.createElement('style');
    st.id = 'hoq-pf-css';
    st.textContent = `
      /* on the banner's bottom-right (empty space), not in the tab bar: there it
         pushed the tabs and SoundCloud's own buttons onto a second line */
      .profileHeader { position:relative !important; }
      #hoq-pf-tools { position:absolute; right:20px; bottom:20px; z-index:5; display:flex; align-items:center; gap:8px;
        padding:6px; border-radius:14px; background:rgba(12,12,16,.55); border:1px solid rgba(255,255,255,.1);
        box-shadow:0 8px 28px rgba(0,0,0,.35); backdrop-filter:blur(18px) saturate(1.4); -webkit-backdrop-filter:blur(18px) saturate(1.4); }
      /* some artists have SoundCloud's "Featured profiles" down there, and the bar
         sat on top of it: top-right on those banners */
      .profileHeader:has(.featuredProfiles) #hoq-pf-tools { bottom:auto; top:20px; }
      #hoq-pf-tools .hoq-pf-btn, #hoq-pf-tools .hoq-pf-find { height:32px; }
      /* tabs stay on one line (scroll sideways if they ever run out of room) */
      .userInfoBar__tabs { min-width:0 !important; overflow-x:auto !important; scrollbar-width:none !important; }
      .userInfoBar__tabs .g-tabs { flex-wrap:nowrap !important; white-space:nowrap !important; }
      .userInfoBar__buttons .sc-button-group { flex-wrap:nowrap !important; }
      #hoq-pf-tools .hoq-pf-btn { display:inline-flex; align-items:center; gap:7px; height:34px; padding:0 13px; border-radius:10px;
        border:1px solid rgba(255,255,255,.14); background:rgba(255,255,255,.04); color:#e8e8ee; font:600 13px/1 Inter,-apple-system,Arial,sans-serif;
        cursor:pointer; transition:background .12s ease, border-color .12s ease; white-space:nowrap; }
      #hoq-pf-tools .hoq-pf-btn:hover { background:rgba(255,255,255,.09); border-color:rgba(255,255,255,.22); color:#fff; }
      #hoq-pf-tools .hoq-pf-btn svg { width:14px; height:14px; flex:none; }
      #hoq-pf-tools .hoq-pf-play { background:color-mix(in srgb, var(--sc-accent,#ff5500) 22%, transparent); border-color:color-mix(in srgb, var(--sc-accent,#ff5500) 40%, transparent); }
      #hoq-pf-tools .hoq-pf-play:hover { background:color-mix(in srgb, var(--sc-accent,#ff5500) 34%, transparent); }
      #hoq-pf-tools .hoq-pf-shuf { width:34px; padding:0; justify-content:center; }
      .hoq-pf-find { position:relative; display:flex; align-items:center; height:34px; width:190px; padding:0 10px; box-sizing:border-box;
        border-radius:10px; border:1px solid rgba(255,255,255,.12); background:rgba(255,255,255,.04); color:#8e8e99; transition:border-color .12s ease, width .18s ease; }
      .hoq-pf-find:focus-within { border-color:color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent); width:240px; }
      .hoq-pf-find svg { width:14px; height:14px; flex:none; }
      .hoq-pf-find input { flex:1; min-width:0; height:100%; margin:0 0 0 7px; padding:0; border:0 !important; outline:0 !important; background:none !important;
        box-shadow:none !important; color:#ececf1; font:500 13px Inter,-apple-system,Arial,sans-serif; }
      .hoq-pf-find input::placeholder { color:#7d7d88; }
      .hoq-pf-res { position:fixed; top:0; left:0; z-index:2147483000; width:380px; max-height:420px; overflow-y:auto; padding:6px;
        box-sizing:border-box; border-radius:14px; border:1px solid rgba(255,255,255,.09) !important; background:#141418 !important; opacity:1 !important; backdrop-filter:none !important;
        box-shadow:0 18px 52px rgba(0,0,0,.55); display:none; scrollbar-width:none; }
      .hoq-pf-res.show { display:block; }
      .hoq-pf-r { display:flex; align-items:center; gap:10px; padding:6px 8px; border-radius:9px; color:#ececf1 !important; text-decoration:none !important; cursor:pointer; }
      .hoq-pf-r:hover, .hoq-pf-r.sel { background:rgba(255,255,255,.07); }
      .hoq-pf-r i { flex:none; width:36px; height:36px; border-radius:6px; background:#1c1c22 center/cover no-repeat; }
      .hoq-pf-r div { flex:1; min-width:0; }
      .hoq-pf-r b { display:block; font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:#ececf1; }
      .hoq-pf-r b mark { background:none; color:color-mix(in srgb, var(--sc-accent,#ff5500) 60%, #fff); }
      .hoq-pf-r span { display:block; margin-top:2px; font-size:11.5px; color:#8e8e99; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .hoq-pf-msg { padding:14px 10px; font-size:12.5px; color:#8e8e99; text-align:center; }
      /* You & <artist> */
      #hoq-pf-you { margin:0 0 18px; padding:14px; border-radius:14px; border:1px solid rgba(255,255,255,.07); background:rgba(255,255,255,.035);
        font-family:Inter,-apple-system,Arial,sans-serif; color:#ececf1; }
      #hoq-pf-you .hd { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:12px; font-size:13px; font-weight:600; }
      #hoq-pf-you .hd span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      #hoq-pf-you .new { flex:none; font-style:normal; padding:3px 9px; border-radius:99px; font-size:11px; font-weight:700; cursor:pointer; white-space:nowrap;
        background:color-mix(in srgb, var(--sc-accent,#ff5500) 22%, transparent); color:color-mix(in srgb, var(--sc-accent,#ff5500) 55%, #fff); }
      #hoq-pf-you .nums { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; }
      #hoq-pf-you .nums div { padding:9px 10px; border-radius:10px; background:rgba(255,255,255,.04); min-width:0; }
      #hoq-pf-you .nums b { display:block; font-size:17px; font-weight:700; color:#fff; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      #hoq-pf-you .nums span { display:block; margin-top:2px; font-size:10.5px; color:#8e8e99; }
      #hoq-pf-you .lbl { margin:14px 0 6px; font-size:11px; font-weight:600; color:#8e8e99; }
      #hoq-pf-you ol { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:2px; }
      #hoq-pf-you ol .hoq-pf-r { padding:5px 6px; }
      #hoq-pf-you ol .hoq-pf-r i { width:30px; height:30px; border-radius:5px; }
      #hoq-pf-you .foot, #hoq-pf-you .empty { margin-top:12px; font-size:11.5px; color:#7d7d88; }
      #hoq-pf-you .empty { margin-top:0; font-size:12.5px; color:#a6a6b0; }
      /* New since your last visit */
      .soundList__item .hoq-pf-newtag { display:inline-flex !important; align-items:center; height:18px; padding:0 7px !important; margin-left:8px; border-radius:99px; vertical-align:middle;
        background:var(--sc-accent,#ff5500) !important; color:#fff !important; -webkit-text-fill-color:#fff !important; font:700 10.5px/1 Inter,-apple-system,Arial,sans-serif !important; letter-spacing:.02em; text-shadow:none !important; }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  // --- toolbar: Find a track · Play all · Shuffle ---
  let tools = document.getElementById('hoq-pf-tools');
  if (tools && tools.dataset.slug !== slug) { tools.remove(); tools = null; }
  if (!tools) {
    tools = document.createElement('div');
    tools.id = 'hoq-pf-tools';
    tools.dataset.slug = slug;
    tools.innerHTML =
      '<label class="hoq-pf-find"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>' +
      '<input type="text" placeholder="Find a track" spellcheck="false" autocomplete="off"></label>' +
      '<button type="button" class="hoq-pf-btn hoq-pf-play" title="Play their tracks from the newest"><svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 2.8v10.4a.6.6 0 0 0 .9.5l8.3-5.2a.6.6 0 0 0 0-1L5.4 2.3a.6.6 0 0 0-.9.5z"/></svg>Play all</button>' +
      '<button type="button" class="hoq-pf-btn hoq-pf-shuf" title="Shuffle their tracks"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h4v4M4 20L20 4M20 16v4h-4M15 15l5 5M4 4l5 5"/></svg></button>';
    (document.querySelector('.l-user-hero .profileHeader') || bar).appendChild(tools);
    tools.querySelector('.hoq-pf-play').addEventListener('click', () => hoqPfPlayAll(slug, false));
    tools.querySelector('.hoq-pf-shuf').addEventListener('click', () => hoqPfPlayAll(slug, true));

    const inp = tools.querySelector('input');
    // results live on <body>: the banner clips its children, and the tools' blur
    // would trap a fixed-position child inside it
    const old = document.getElementById('hoq-pf-res'); if (old) old.remove();   // one per toolbar (fresh handlers)
    const res = document.createElement('div'); res.id = 'hoq-pf-res'; res.className = 'hoq-pf-res'; document.body.appendChild(res);
    const place = () => { const r = inp.closest('.hoq-pf-find').getBoundingClientRect(); res.style.top = (r.bottom + 8) + 'px'; res.style.left = Math.max(8, Math.min(r.right - 380, window.innerWidth - 388)) + 'px'; };
    // gone with its toolbar: left on, each one kept a whole profile header in memory
    const onScroll = () => { if (!res.isConnected || !inp.isConnected) return window.removeEventListener('scroll', onScroll); if (res.classList.contains('show')) place(); };
    window.addEventListener('scroll', onScroll, { passive: true });
    let sel = 0, hits = [];
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const mark = (t, q) => { const i = t.toLowerCase().indexOf(q); return i < 0 ? esc(t) : esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length)); };
    const render = async () => {
      const q = inp.value.trim().toLowerCase();
      place(); res.classList.add('show');
      let data;
      try { data = await hoqPfData(slug); } catch (e) { res.innerHTML = '<div class="hoq-pf-msg">Couldn’t load their tracks. Try again in a moment.</div>'; return; }
      if (inp.value.trim().toLowerCase() !== q) return;   // typed on meanwhile
      hits = (q ? data.tracks.filter((t) => t.title.toLowerCase().includes(q)) : data.tracks).slice(0, 40);
      sel = 0;
      if (!hits.length) { res.innerHTML = '<div class="hoq-pf-msg">' + (q ? 'No track called “' + esc(inp.value.trim()) + '”' : 'No tracks yet') + '</div>'; return; }
      res.innerHTML = hits.map((t, i) => '<a class="hoq-pf-r' + (i === 0 ? ' sel' : '') + '" data-i="' + i + '"><i style="background-image:url(' + esc(JSON.stringify(t.art)) + ')"></i><div><b>' + mark(t.title, q) + '</b><span>' +
        [hoqPfDate(t.date), hoqPfDur(t.dur), t.plays ? t.plays.toLocaleString() + ' plays' : ''].filter(Boolean).join(' · ') + '</span></div></a>').join('') +
        (q ? '' : '<div class="hoq-pf-msg">' + data.tracks.length + ' tracks · type to search them all</div>');
    };
    const pick = (i) => { const t = hits[i]; if (!t) return; res.classList.remove('show'); inp.value = ''; inp.blur(); hoqPfOpenAndPlay(t.path); };
    let deb = 0;
    inp.addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(render, 90); });
    inp.addEventListener('focus', render);
    inp.addEventListener('keydown', (e) => {
      const rows = res.querySelectorAll('.hoq-pf-r');
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); if (!rows.length) return;
        sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows.forEach((r, i) => r.classList.toggle('sel', i === sel)); rows[sel].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
      else if (e.key === 'Escape') { res.classList.remove('show'); inp.blur(); }
    });
    res.addEventListener('mousedown', (e) => { const r = e.target.closest('.hoq-pf-r'); if (r) { e.preventDefault(); pick(+r.dataset.i); } });
    inp.addEventListener('blur', () => setTimeout(() => res.classList.remove('show'), 120));
  }

  // --- "You & <artist>" card at the top of the sidebar ---
  const side = document.querySelector('.userSidebar');
  let card = document.getElementById('hoq-pf-you');
  if (card && card.dataset.slug !== slug) { card.remove(); card = null; }
  if (side && !card) {
    card = document.createElement('section');
    card.id = 'hoq-pf-you';
    card.dataset.slug = slug;
    side.insertBefore(card, side.querySelector('.infoStats') || side.firstChild);
    hoqPfData(slug).then((data) => {
      if (!card.isConnected) return;
      const name = data.user.username || slug, nl = name.toLowerCase();
      const s = hoqStatsShown(), local = hoqStatsRead();
      const cnt = (o) => { let n = 0; for (const k in (o || {})) if (k.toLowerCase() === nl) n += +o[k] || 0; return n; };
      const plays = cnt(s.artists);
      const ym = hoqDayKey(Date.now()).slice(0, 7);
      let month = 0, lastDay = '';
      for (const k in (s.days || {})) { const n = cnt(s.days[k].artists); if (!n) continue; if (k.slice(0, 7) === ym) month += n; if (k > lastDay) lastDay = k; }
      const af = (local.af || {})[nl];
      const last = af ? af[1] : (lastDay ? new Date(+lastDay.slice(0, 4), +lastDay.slice(5, 7) - 1, +lastDay.slice(8, 10)).getTime() : 0);
      const first = af && af[0] ? af[0] : 0;
      // your most-played tracks of theirs: your per-title counts matched to their catalogue
      const byTitle = {};
      for (const k in (s.tracks || {})) byTitle[k.toLowerCase()] = (byTitle[k.toLowerCase()] || 0) + (+s.tracks[k] || 0);
      const top = data.tracks.map((t) => ({ t, n: byTitle[t.title.toLowerCase()] || 0 })).filter((x) => x.n).sort((a, b) => b.n - a.n).slice(0, 3);
      const fresh = prev ? data.tracks.filter((t) => t.date > prev).length : 0;
      const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      card.innerHTML = '<div class="hd"><span>You &amp; ' + esc(name) + '</span>' +
        (fresh ? '<em class="new" title="Posted since you last opened this page (' + esc(hoqPfDate(prev)) + ')">' + fresh + ' new</em>' : '') + '</div>' +
        (plays ? '<div class="nums"><div><b>' + plays.toLocaleString() + '</b><span>plays</span></div><div><b>' + month + '</b><span>this month</span></div>' +
          '<div><b>' + (last ? esc(hoqPfDate(last)) : '—') + '</b><span>last played</span></div></div>' +
          (top.length ? '<div class="lbl">Your most played</div><ol>' + top.map(({ t, n }) => '<li class="hoq-pf-r" data-path="' + esc(t.path) + '"><i style="background-image:url(' + esc(JSON.stringify(t.art)) + ')"></i><div><b>' + esc(t.title) + '</b><span>' + n + (n === 1 ? ' play' : ' plays') + '</span></div></li>').join('') + '</ol>' : '') +
          (first ? '<div class="foot">First played ' + esc(hoqPfDate(first)) + '</div>' : '')
          : '<div class="empty">You haven’t played ' + esc(name) + ' in the app yet.</div>');
      card.querySelectorAll('li.hoq-pf-r').forEach((li) => li.addEventListener('click', () => hoqPfOpenAndPlay(li.dataset.path)));
      const nw = card.querySelector('.new');
      if (nw) nw.addEventListener('click', () => { const a = document.querySelector('.userInfoBar__tabs a[href$="/tracks"]'); if (a) a.click(); });
    }).catch(() => { if (card.isConnected) card.remove(); });
  }

  // --- "New" tag on their tracks posted since your last visit ---
  if (prev) {
    document.querySelectorAll('.soundList__item').forEach((it) => {
      if (it.dataset.hoqNv === slug) return;
      it.dataset.hoqNv = slug;
      const by = it.querySelector('.soundTitle__username');
      if (!by || (by.getAttribute('href') || '').toLowerCase() !== '/' + slug) return;
      const tm = it.querySelector('time[datetime]');
      if (!tm || Date.parse(tm.getAttribute('datetime')) <= prev) return;
      const title = it.querySelector('.soundTitle__title');
      if (title && !it.querySelector('.hoq-pf-newtag')) title.insertAdjacentHTML('afterend', '<span class="hoq-pf-newtag" title="Posted since you last opened this page">New</span>');
    });
  }
}

// The profile-tab bar and the library/collection nav lean toward the cursor
// with a lit accent lift. Same resilient closest()-based pattern as setupTilt so
// it survives SoundCloud's re-renders; gated by the "3D tab bars" toggle.
function setupTabTilt() {
  const SEL = '.userInfoBar__tabs .g-tabs-link';
  const MAX_Y = 12, MAX_X = 7, LIFT = 12;
  let cur = null, px = 0, py = 0, raf = 0;
  const reset = (t) => { if (!t) return; t.style.transform = ''; t.style.transition = 'transform .3s ease'; t.classList.remove('hoq-tt'); };
  const apply = () => {
    raf = 0; if (!cur) return;
    cur.style.transform = 'perspective(700px) rotateX(' + (-py * MAX_X).toFixed(2) + 'deg) rotateY(' +
      (px * MAX_Y).toFixed(2) + 'deg) translateZ(' + LIFT + 'px)';
  };
  document.addEventListener('mousemove', (e) => {
    if (!effectOn('tabtilt')) { if (cur) { reset(cur); cur = null; } return; }
    const t = e.target.closest && e.target.closest(SEL);
    if (t !== cur) { reset(cur); cur = t; if (cur) { cur.classList.add('hoq-tt'); cur.style.transition = 'transform .05s linear'; } }
    if (!cur) return;
    const r = cur.getBoundingClientRect(); if (!r.width) return;
    px = (e.clientX - r.left) / r.width - 0.5;
    py = (e.clientY - r.top) / r.height - 0.5;
    if (!raf) raf = requestAnimationFrame(apply);
  }, { passive: true });
  document.addEventListener('mouseleave', () => { if (cur) { reset(cur); cur = null; } if (raf) { cancelAnimationFrame(raf); raf = 0; } }, true);
}
function setupTilt() {
  const SEL = '.playableTile, .audibleTile, .homeShortcutsModule__item, .mixedSelectionModule__item';
  const MAX_Y = 20; // strong left/right lean (very visible, doesn't overflow the top)
  const MAX_X = 7;  // gentle up/down (kept small so tiles don't poke over the row above)
  const onHome = () => /^\/(discover|stream|home)?$/.test(location.pathname) || location.pathname === '/';
  let cur = null, px = 0, py = 0, raf = 0;
  const reset = (t) => { if (!t) return; t.style.transform = ''; t.style.transition = 'transform .35s ease'; t.classList.remove('hoq-tilt'); };
  // Write the transform at most once per frame. The old code set it synchronously
  // on every mousemove event (dozens/sec), thrashing layout+paint on the whole
  // tile subtree — that was the lag. rAF coalesces it to one write per frame.
  const apply = () => {
    raf = 0;
    if (!cur) return;
    cur.style.transform =
      'perspective(700px) rotateX(' + (-py * MAX_X).toFixed(2) + 'deg) rotateY(' +
      (px * MAX_Y).toFixed(2) + 'deg)';
  };

  document.addEventListener('mousemove', (e) => {
    if (!effectOn('tilt')) { if (cur) { reset(cur); cur = null; } return; }
    if (!onHome()) { if (cur) { reset(cur); cur = null; } return; }
    const tile = e.target.closest && e.target.closest(SEL);
    if (tile !== cur) {
      reset(cur);
      cur = tile;
      // Class + transition change only when the hovered tile changes, not every move.
      if (cur) { cur.classList.add('hoq-tilt'); cur.style.transition = 'transform .05s linear'; }
    }
    if (!cur) return;
    const r = cur.getBoundingClientRect();
    if (!r.width) return;
    px = (e.clientX - r.left) / r.width - 0.5;
    py = (e.clientY - r.top) / r.height - 0.5;
    if (!raf) raf = requestAnimationFrame(apply);
  }, { passive: true });

  document.addEventListener('mouseleave', () => {
    if (cur) { reset(cur); cur = null; }
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }, true);
}

// Track-page cover: follows the mouse in 3D. Only sets transform/transition — no
// position or z-index changes (those broke the layout last time).
function setupCoverTilt() {
  let art = null, px = 0, py = 0, raf = 0;
  const apply = () => {
    raf = 0;
    if (art) art.style.transform =
      'perspective(1000px) rotateY(' + (px * 17).toFixed(2) + 'deg) rotateX(' + (-py * 12).toFixed(2) + 'deg)';
  };
  document.addEventListener('mousemove', (e) => {
    if (!effectOn('tilt')) { if (art) { art.style.transition = 'transform .4s ease'; art.style.transform = ''; art = null; } return; }
    const a = e.target.closest && e.target.closest('.fullHero__artwork');
    if (a !== art) {
      if (art) { art.style.transition = 'transform .4s ease'; art.style.transform = ''; }
      art = a;
      if (art) art.style.transition = 'transform .1s ease';
    }
    if (!art) return;
    const r = art.getBoundingClientRect();
    px = (e.clientX - r.left) / r.width - 0.5;
    py = (e.clientY - r.top) / r.height - 0.5;
    if (!raf) raf = requestAnimationFrame(apply);
  }, { passive: true });
}

// Ambient mode: a big Spotify-style now-playing view. Reads the current track
// from the real player bar and mirrors it; controls call the real transport
// buttons so we never touch playback state directly. Toggled by a button we add
// into the player bar (and Esc to close).
function setupAmbientMode() {
  if (window.__hoqNp) return;
  window.__hoqNp = true;
  const big = (u) => u ? u.replace(/-t\d+x\d+\./, '-t500x500.') : '';
  const artUrl = () => {
    const el = document.querySelector('.playbackSoundBadge__avatar span.sc-artwork')
            || document.querySelector('.playControls .playbackSoundBadge__avatar span')
            || document.querySelector('.playControls .sc-artwork span');
    if (!el) return '';
    const bi = getComputedStyle(el).backgroundImage || '';
    const m = bi.match(/url\(["']?(.*?)["']?\)/);
    return m ? m[1] : '';
  };
  const txt = (sel, attr) => { const e = document.querySelector(sel); return e ? (attr ? (e.getAttribute(attr) || '') : e.textContent || '') : ''; };

  const np = document.createElement('div');
  np.id = 'hoq-np';
  np.innerHTML =
    '<canvas id="hoq-np-gl"></canvas>' +
    '<div class="np-bg"></div><div class="np-scrim"></div>' +
    '<button class="np-close" title="Close (Esc)">✕</button>' +
    '<div class="np-art"></div>' +
    '<div class="np-side"><div class="np-eyebrow">Now playing</div><h1 class="np-title"></h1><div class="np-artist"></div>' +
    '<div class="np-bar"><i></i></div><div class="np-times"><span class="np-cur">0:00</span><span class="np-dur">0:00</span></div>' +
    '<div class="np-ctrls">' +
      '<button class="np-prev" title="Previous"><svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg></button>' +
      '<button class="np-play" title="Play/Pause"></button>' +
      '<button class="np-next" title="Next"><svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg></button>' +
      '<button class="np-like" title="Like"><svg viewBox="0 0 16 16" width="24" height="24" fill="currentColor"><path d="M7.978 5c.653-1.334 1.644-2 2.972-2 1.992 0 3.405 1.657 2.971 4-.289 1.561-2.27 3.895-5.943 7C4.19 10.895 2.21 8.561 2.035 7c-.26-2.343.947-4 2.972-4 1.35 0 2.34.666 2.971 2z"/></svg></button>' +
    '</div></div>';
  (document.body || document.documentElement).appendChild(np);

  let lastArt = '';
  const sync = () => {
    const solo = hoqYtSolo();   // a Go+ song YouTube plays on its own
    const u = solo ? solo.cover : big(artUrl());
    if (u && u !== lastArt) { lastArt = u; np.querySelector('.np-art').style.backgroundImage = 'url("' + u + '")'; np.querySelector('.np-bg').style.backgroundImage = 'url("' + u + '")'; }
    np.querySelector('.np-title').textContent = solo ? solo.title : (txt('.playbackSoundBadge__titleLink', 'title') || txt('.playbackSoundBadge__titleLink')).trim();
    np.querySelector('.np-artist').textContent = solo ? solo.artist : (txt('.playbackSoundBadge__lightLink', 'title') || txt('.playbackSoundBadge__lightLink')).trim();
    const ytp = hoqYtProgress();   // a Go+ song on YouTube: its time, not SoundCloud's paused preview
    np.querySelector('.np-bar i').style.width = ytp ? (ytp.dur > 0 ? Math.min(100, ytp.pos / ytp.dur * 100).toFixed(2) + '%' : '0%')
      : (document.querySelector('.playbackTimeline__progressBar') || {}).style && document.querySelector('.playbackTimeline__progressBar').style.width || '0%';
    np.querySelector('.np-cur').textContent = ytp ? hoqYtFmt(ytp.pos) : txt('.playbackTimeline__timePassed span[aria-hidden]');
    np.querySelector('.np-dur').textContent = ytp ? hoqYtFmt(ytp.dur) : txt('.playbackTimeline__duration span[aria-hidden]');
    const playing = ytp ? !ytp.paused : !!document.querySelector('.playControls__play.playing');
    np.querySelector('.np-play').innerHTML = playing
      ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zm6 0h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    // reflect like state: accent + full opacity when the track is liked
    const liked = !!document.querySelector('.playbackSoundBadge__like.sc-button-selected');
    const lk = np.querySelector('.np-like');
    lk.style.color = liked ? 'var(--sc-accent, #ff5500)' : '#fff';
    lk.style.opacity = liked ? '1' : '.85';
    // match the real Like button's accent glow when liked
    lk.style.filter = liked ? 'drop-shadow(0 0 5px color-mix(in srgb, var(--sc-accent,#ff5500) 55%, transparent))' : 'none';
  };
  const click = (sel) => { const b = document.querySelector(sel); if (b) b.click(); setTimeout(sync, 120); };
  np.querySelector('.np-play').onclick = () => click('.playControls__play');
  np.querySelector('.np-prev').onclick = () => click('.skipControl__previous');
  np.querySelector('.np-next').onclick = () => click('.skipControl__next');
  np.querySelector('.np-like').onclick = () => click('.playbackSoundBadge__like');
  np.querySelector('.np-close').onclick = () => close();
  // click the empty backdrop (not the art/controls) to close
  np.querySelector('.np-scrim').onclick = () => close();
  np.querySelector('.np-bg').onclick = () => close();
  // seek: click the overlay bar → click the same fraction on the real timeline
  np.querySelector('.np-bar').onclick = (e) => {
    const wrap = document.querySelector('.playbackTimeline__progressWrapper');
    if (!wrap) return;
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const wr = wrap.getBoundingClientRect();
    wrap.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: wr.left + frac * wr.width, clientY: wr.top + wr.height / 2 }));
    wrap.dispatchEvent(new MouseEvent('mouseup',   { bubbles: true, clientX: wr.left + frac * wr.width, clientY: wr.top + wr.height / 2 }));
    setTimeout(sync, 150);
  };

  // Subtle 3D: the art tilts toward the cursor and the blurred background
  // parallaxes the other way for depth. rAF-throttled; honours the tilt effect.
  let tpx = 0, tpy = 0, traf = 0;
  const tiltApply = () => {
    traf = 0;
    const art = np.querySelector('.np-art'), bg = np.querySelector('.np-bg');
    if (art) art.style.transform = 'perspective(900px) rotateY(' + (tpx * 14).toFixed(1) + 'deg) rotateX(' + (-tpy * 10).toFixed(1) + 'deg)';
    if (bg) bg.style.transform = 'scale(1.15) translate(' + (-tpx * 2.4).toFixed(1) + '%,' + (-tpy * 2.4).toFixed(1) + '%)';
  };
  np.addEventListener('mousemove', (e) => {
    if (typeof effectOn === 'function' && !effectOn('tilt')) return;
    const r = np.getBoundingClientRect();
    tpx = (e.clientX - r.left) / r.width - 0.5;
    tpy = (e.clientY - r.top) / r.height - 0.5;
    if (!traf) traf = requestAnimationFrame(tiltApply);
  }, { passive: true });
  np.addEventListener('mouseleave', () => { const art = np.querySelector('.np-art'); if (art) art.style.transform = ''; });

  // --- WebGL 3D backdrop (Three.js, lazy-loaded on first open) -----------------
  // A flowing particle nebula in the track's accent colour: a soft cloud of
  // additive-blended points that breathe and drift, over a faint far starfield,
  // with the camera parallaxing to the cursor. If Three.js can't load, the
  // blurred-cover background stays and nothing breaks.
  let gl = null, glRaf = 0, glAccent = '', glBusy = false;
  const loadThree = () => new Promise((res) => {
    if (window.THREE) return res(true);
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
    s.onload = () => res(!!window.THREE); s.onerror = () => res(false);
    document.head.appendChild(s);
  });
  const accentColor = () => (getComputedStyle(document.documentElement).getPropertyValue('--sc-accent') || '#ff5500').trim() || '#ff5500';
  const recolorGL = () => {
    if (!gl) return; const acc = accentColor(); if (acc === glAccent) return; glAccent = acc;
    const T = gl.T; let col; try { col = new T.Color(acc); } catch (e) { return; }
    const hsl = {}; col.getHSL(hsl);
    gl.cloudMat.color = col.clone();
    gl.coreMat.color = new T.Color().setHSL(hsl.h, Math.min(1, hsl.s + 0.1), Math.min(0.85, hsl.l + 0.35));
    gl.starMat.color = new T.Color().setHSL(hsl.h, 0.4, 0.7);
  };
  const buildGL = () => {
    const T = window.THREE, cv = np.querySelector('#hoq-np-gl');
    const renderer = new T.WebGLRenderer({ canvas: cv, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.setSize(np.clientWidth, np.clientHeight);
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(55, np.clientWidth / np.clientHeight, 0.1, 100); camera.position.z = 4.6;
    // soft round glowing dot texture so particles read as a nebula, not squares
    const dc = document.createElement('canvas'); dc.width = dc.height = 64;
    const dx = dc.getContext('2d'); const rg = dx.createRadialGradient(32, 32, 0, 32, 32, 32);
    rg.addColorStop(0, 'rgba(255,255,255,1)'); rg.addColorStop(0.35, 'rgba(255,255,255,0.55)'); rg.addColorStop(1, 'rgba(255,255,255,0)');
    dx.fillStyle = rg; dx.fillRect(0, 0, 64, 64);
    const dot = new T.CanvasTexture(dc);
    // nebula: N particles in a soft flattened cloud; keep base positions to flow from
    const N = 3600, pos = new Float32Array(N * 3), base = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      const r = Math.pow(Math.random(), 0.55) * 2.9;
      const th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
      const x = r * Math.sin(ph) * Math.cos(th), y = r * Math.sin(ph) * Math.sin(th) * 0.62, z = r * Math.cos(ph);
      pos[i*3] = base[i*3] = x; pos[i*3+1] = base[i*3+1] = y; pos[i*3+2] = base[i*3+2] = z;
    }
    const cg = new T.BufferGeometry(); cg.setAttribute('position', new T.BufferAttribute(pos, 3));
    const cloudMat = new T.PointsMaterial({ size: 0.13, map: dot, transparent: true, opacity: 0.85, blending: T.AdditiveBlending, depthWrite: false });
    const cloud = new T.Points(cg, cloudMat); scene.add(cloud);
    // a small bright core for a glowing centre
    const coreMat = new T.PointsMaterial({ size: 0.3, map: dot, transparent: true, opacity: 0.8, blending: T.AdditiveBlending, depthWrite: false });
    const coreN = 300, cpos = new Float32Array(coreN * 3);
    for (let i = 0; i < coreN * 3; i++) cpos[i] = (Math.random() - 0.5) * 1.1;
    const coreG = new T.BufferGeometry(); coreG.setAttribute('position', new T.BufferAttribute(cpos, 3));
    const core = new T.Points(coreG, coreMat); scene.add(core);
    // faint far starfield for depth
    const sN = 600, spos = new Float32Array(sN * 3); for (let i = 0; i < sN * 3; i++) spos[i] = (Math.random() - 0.5) * 44;
    const sg = new T.BufferGeometry(); sg.setAttribute('position', new T.BufferAttribute(spos, 3));
    const starMat = new T.PointsMaterial({ size: 0.12, map: dot, transparent: true, opacity: 0.5, blending: T.AdditiveBlending, depthWrite: false });
    const stars = new T.Points(sg, starMat); scene.add(stars);
    gl = { renderer, scene, camera, cloud, cloudMat, core, coreMat, base, stars, starMat, clock: new T.Clock(), T };
    recolorGL();
    addEventListener('resize', () => { if (!gl) return; gl.camera.aspect = np.clientWidth / np.clientHeight; gl.camera.updateProjectionMatrix(); gl.renderer.setSize(np.clientWidth, np.clientHeight); });
  };
  const glFrame = () => {
    if (!gl) return; const t = gl.clock.getElapsedTime();
    // real audio: bass energy drives the pulse; smoothed, with a gentle idle
    // fallback when there's no analyser yet.
    let bass = 0, lvl = 0;
    const an = window.__hoqAudioAnalyser;
    if (an) {
      if (!gl.freq) gl.freq = new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(gl.freq);
      let bs = 0; for (let i = 1; i < 10; i++) bs += gl.freq[i]; bass = bs / (9 * 255);
      let s = 0; for (let i = 0; i < gl.freq.length; i++) s += gl.freq[i]; lvl = s / (gl.freq.length * 255);
    }
    gl.bass = (gl.bass || 0) + (bass - (gl.bass || 0)) * 0.25;      // fast attack
    gl.lvl  = (gl.lvl  || 0) + (lvl  - (gl.lvl  || 0)) * 0.1;
    const beat = an ? gl.bass : (0.35 + Math.sin(t * 1.4) * 0.12);   // idle pulse w/o audio
    const spread = 0.14 + beat * 0.34;
    // flow: displace each particle from its base along a drifting field, pushed
    // outward on the beat
    const p = gl.cloud.geometry.attributes.position.array, b = gl.base, n = b.length / 3;
    for (let i = 0; i < n; i++) {
      const bx = b[i*3], by = b[i*3+1], bz = b[i*3+2];
      p[i*3]   = bx * (1 + beat * 0.16) + Math.sin(t * 0.5 + by * 1.5) * spread;
      p[i*3+1] = by * (1 + beat * 0.16) + Math.cos(t * 0.4 + bx * 1.5) * spread;
      p[i*3+2] = bz * (1 + beat * 0.16) + Math.sin(t * 0.45 + bx * 1.2 + by * 0.8) * spread;
    }
    gl.cloud.geometry.attributes.position.needsUpdate = true;
    gl.cloud.rotation.y = t * 0.05;
    gl.cloudMat.opacity = 0.7 + Math.min(0.3, (an ? gl.lvl : 0.2) * 0.9);
    gl.core.rotation.y = -t * 0.15;
    gl.core.scale.setScalar(1 + beat * 0.9);
    gl.coreMat.opacity = 0.55 + beat * 0.45;
    gl.camera.position.x += (tpx * 0.9 - gl.camera.position.x) * 0.05;
    gl.camera.position.y += (-tpy * 0.9 - gl.camera.position.y) * 0.05;
    gl.camera.lookAt(0, 0, 0);
    gl.stars.rotation.y = t * 0.015;
    gl.renderer.render(gl.scene, gl.camera);
  };
  const ensureGL = async () => {
    if (gl || glBusy) return;
    if (typeof lowEndOn === 'function' && lowEndOn()) return; // no WebGL nebula on low-end
    glBusy = true;
    const ok = await loadThree();
    if (ok) { try {
      buildGL(); document.documentElement.classList.add('hoq-np-gl');
      const loop = () => { if (np.classList.contains('on') && !document.documentElement.classList.contains('hoq-no-anim')) glFrame(); glRaf = requestAnimationFrame(loop); };
      loop();
    } catch (e) {} }
    glBusy = false;
  };

  let iv = 0;
  const open = () => { sync(); np.classList.add('on'); document.documentElement.classList.add('hoq-np-open'); ensureGL(); if (!iv) iv = setInterval(() => { if (np.classList.contains('on')) { sync(); recolorGL(); } }, 500); };
  const close = () => { np.classList.remove('on'); document.documentElement.classList.remove('hoq-np-open'); };
  window.__hoqNpToggle = () => (np.classList.contains('on') ? close() : open());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && np.classList.contains('on')) close(); });

  // Add the trigger button into the player bar; re-add on the interval since the
  // badge re-renders per track.
  const addBtn = () => {
    const actions = document.querySelector('.playbackSoundBadge__actions');
    if (!actions || actions.querySelector('#hoq-ambient-btn')) return;
    const b = document.createElement('button');
    b.id = 'hoq-ambient-btn'; b.title = 'Ambient mode';
    b.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M4 4h7v2H6v5H4V4zm9 0h7v7h-2V6h-5V4zM6 13v5h5v2H4v-7h2zm12 0h2v7h-7v-2h5v-5z"/></svg>';
    b.onclick = () => window.__hoqNpToggle();
    actions.appendChild(b);
  };
  addBtn();
  setInterval(addBtn, 1200);
}

// Push the "FANS / leaderboard" module to the BOTTOM of the right sidebar (under
// Related Tracks / In Playlists / Reposts) so it's out of the way.

// ---------------------------------------------------------------------------
// Custom right-click menu (the native browser one is disabled in the host).
// Context-aware: link / image / selection actions + Back / Forward / Reload.
// ---------------------------------------------------------------------------
function hoqCopy(t) {
  try { navigator.clipboard.writeText(t); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e2) {}
    ta.remove();
  }
}

// Inspect: show the clicked element's ancestor chain + each one's background /
// box-shadow / text-shadow (so we can find boxes fast), and log it to the host.
function hoqInspect(el) {
  if (!el) return;
  const lines = [];
  let n = el;
  for (let i = 0; i < 8 && n && n !== document.body; i++) {
    const cls = n.className ? '.' + String(n.className).trim().replace(/\s+/g, '.') : '';
    const cs = getComputedStyle(n);
    lines.push(n.tagName.toLowerCase() + cls +
      '\n    bg:' + cs.backgroundColor +
      ' | box:' + (cs.boxShadow === 'none' ? 'none' : cs.boxShadow.slice(0, 44)) +
      ' | txt-sh:' + (cs.textShadow === 'none' ? 'none' : cs.textShadow.slice(0, 44)));
    n = n.parentElement;
  }
  const text = lines.join('\n');
  scPost('DBG INSPECT:\n' + text);

  let p = document.getElementById('hoq-inspect');
  if (!p) {
    p = document.createElement('div');
    p.id = 'hoq-inspect';
    p.style.cssText = 'position:fixed;top:56px;right:18px;z-index:2147483600;max-width:540px;max-height:70vh;overflow:auto;' +
      'background:rgba(14,14,18,0.98);color:#e4e4e6;border:1px solid rgba(255,255,255,0.15);border-radius:12px;padding:14px;' +
      'font:11.5px/1.55 ui-monospace,Consolas,monospace;box-shadow:0 22px 66px rgba(0,0,0,0.65);white-space:pre-wrap;word-break:break-all;backdrop-filter:blur(20px);';
    document.body.appendChild(p);
  }
  p.textContent = '';
  const pre = document.createElement('div');
  pre.textContent = text;
  const row = document.createElement('div');
  row.style.cssText = 'margin-top:11px;display:flex;gap:8px;';
  const copy = document.createElement('button');
  copy.textContent = 'Copy';
  copy.style.cssText = 'padding:6px 14px;border:0;border-radius:7px;background:var(--sc-accent,#ff5500);color:#fff;font-weight:700;cursor:pointer;';
  copy.onclick = () => { hoqCopy(text); copy.textContent = 'Copied!'; };
  const close = document.createElement('button');
  close.textContent = 'Close';
  close.style.cssText = 'padding:6px 14px;border:0;border-radius:7px;background:rgba(255,255,255,0.1);color:#ccc;cursor:pointer;';
  close.onclick = () => p.remove();
  row.appendChild(copy); row.appendChild(close);
  p.appendChild(pre); p.appendChild(row);
}

function buildContextMenu() {
  if (document.getElementById('hoq-ctx')) return;
  const st = document.createElement('style');
  st.textContent = `
    #hoq-ctx { position: fixed; z-index: 2147483000; width: 224px; box-sizing: border-box; display: none; padding: 6px;
      background: rgba(12,12,16,0.58); backdrop-filter: blur(24px) saturate(1.5); -webkit-backdrop-filter: blur(24px) saturate(1.5);
      border: 1px solid rgba(255,255,255,0.10); border-radius: 14px;
      box-shadow: 0 18px 52px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.06); font-family: Inter,-apple-system,Arial,sans-serif;
      user-select: none; -webkit-user-select: none; }
    html.hoq-no-frost #hoq-ctx, html.hoq-lowend #hoq-ctx { background: rgba(16,16,20,0.98); backdrop-filter: none; -webkit-backdrop-filter: none; }
    #hoq-ctx.open { display: block; animation: hoqCtx .12s ease; }
    @keyframes hoqCtx { from { opacity: 0; transform: scale(.97); } to { opacity: 1; transform: none; } }
    #hoq-ctx button { all: unset; box-sizing: border-box; cursor: pointer; }
    #hoq-ctx svg { width: 16px; height: 16px; flex: none; display: block; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    #hoq-ctx svg.f { fill: currentColor; }
    #hoq-ctx .hoq-cnow { display: flex; align-items: center; gap: 10px; width: 100%; padding: 6px; border-radius: 10px; }
    #hoq-ctx .hoq-cnow img { width: 38px; height: 38px; border-radius: 8px; object-fit: cover; flex: none; box-shadow: 0 0 0 1px rgba(255,255,255,0.10); }
    #hoq-ctx .hoq-cnow span { min-width: 0; display: block; }
    #hoq-ctx .hoq-cnow b, #hoq-ctx .hoq-cnow i { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-style: normal; }
    #hoq-ctx .hoq-cnow b { font-size: 12.5px; font-weight: 600; color: #fff; line-height: 17px; }
    #hoq-ctx .hoq-cnow i { font-size: 11.5px; color: rgba(255,255,255,0.6); line-height: 16px; }
    #hoq-ctx .hoq-cbar { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 6px; padding: 4px 6px 6px; }
    #hoq-ctx .hoq-cbar button { height: 32px; display: flex; align-items: center; justify-content: center; border-radius: 9px;
      border: 1px solid rgba(255,255,255,0.10); color: #ececf0; transition: background .15s ease, border-color .15s ease; }
    #hoq-ctx .hoq-cbar button:hover { background: rgba(255,255,255,0.07); border-color: rgba(255,255,255,0.18); }
    #hoq-ctx .hoq-cbar button.on { color: color-mix(in srgb, var(--sc-accent,#ff5500) 60%, #fff);
      background: color-mix(in srgb, var(--sc-accent,#ff5500) 18%, transparent); border-color: color-mix(in srgb, var(--sc-accent,#ff5500) 45%, transparent); }
    #hoq-ctx .hoq-ci { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px;
      border-radius: 9px; color: #dcdce0; font-size: 12.5px; line-height: 18px; white-space: nowrap; }
    #hoq-ctx .hoq-ci svg { color: rgba(255,255,255,0.6); }
    #hoq-ctx .hoq-cnow:hover, #hoq-ctx .hoq-ci:hover { background: rgba(255,255,255,0.07); color: #fff; }
    #hoq-ctx .hoq-ci:hover svg { color: color-mix(in srgb, var(--sc-accent,#ff5500) 75%, #fff); }
    #hoq-ctx button:focus-visible { box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--sc-accent,#ff5500) 70%, transparent); }
    #hoq-ctx .hoq-sep { height: 1px; margin: 5px 8px; background: rgba(255,255,255,0.08); }
  `;
  (document.head || document.documentElement).appendChild(st);
  const menu = document.createElement('div');
  menu.id = 'hoq-ctx';
  document.body.appendChild(menu);

  menu.setAttribute('role', 'menu');
  // Any press outside closes it. Capturing: parts of the page stop the event before it
  // gets back up to the window. A press inside a frame never gets here at all, so
  // attachFrameContextMenu closes it from there.
  const hide = () => menu.classList.remove('open');
  window.__hoqCloseCtx = hide;
  const outside = (e) => { if (!menu.contains(e.target)) hide(); };
  for (const t of ['pointerdown', 'mousedown', 'wheel']) window.addEventListener(t, outside, { capture: true, passive: true });
  window.addEventListener('scroll', (e) => { if (e.target === document) hide(); }, true);
  window.addEventListener('blur', () => { if (!menu.contains(document.activeElement)) hide(); });
  window.addEventListener('resize', hide);
  const keys = window.__hoqCtxKey = (e) => {
    if (!menu.classList.contains('open')) return;
    if (e.key === 'Escape') { hide(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault(); e.stopPropagation();
    const b = [...menu.querySelectorAll('button')], i = b.indexOf(document.activeElement);
    b[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + b.length) % b.length].focus();
  };
  window.addEventListener('keydown', keys, true);
  const I = {
    prev: '<svg class="f" viewBox="0 0 24 24"><path d="M19 6v12l-9-6zM6 6v12"/></svg>',
    next: '<svg class="f" viewBox="0 0 24 24"><path d="M5 6v12l9-6zM18 6v12"/></svg>',
    play: '<svg class="f" viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z"/></svg>',
    pause: '<svg class="f" viewBox="0 0 24 24"><path d="M8 6v12M16 6v12" stroke-width="4"/></svg>',
    like: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.2 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M15 5.5A1.5 1.5 0 0 0 13.5 4h-8A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3.1-3.1a4 4 0 0 0-5.7-5.7L12 6.3M14 10a4 4 0 0 0-5.7 0l-3.1 3.1a4 4 0 0 0 5.7 5.7l1.1-1.1"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    image: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14"/></svg>',
    reload: '<svg viewBox="0 0 24 24"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9M19.5 4v5h-5"/></svg>',
    inspect: '<svg viewBox="0 0 24 24"><path d="M8.5 7.5 4 12l4.5 4.5M15.5 7.5 20 12l-4.5 4.5"/></svg>',
  };

  // Extracted from the listener so the SAME menu can be opened from inside the
  // webi iframe: contextmenu events raised in a child document never reach this
  // one, which is why right-click did nothing on the new track page.
  // `doc` is the document the target belongs to; the player controls it drives
  // always live in the top frame.
  window.__hoqOpenCtx = (t, clientX, clientY, doc) => {
    doc = doc || document;
    const view = doc.defaultView || window;
    // Right-clicking dead space can target the document itself, and
    // getComputedStyle() throws on a non-element — fall back to <body>.
    if (!t || t.nodeType !== 1) t = doc.body;
    if (!t || menu.contains(t)) return;
    const link = t.closest && t.closest('a[href]');
    const sel = ((view.getSelection && String(view.getSelection())) || '').trim();
    const pr = playerProgress(), np = currentNowPlaying(), like = hoqBarLike(), liked = hoqBarLiked(like);

    // The song that's on, and its controls. Then what was right-clicked, then the app.
    const items = [], top = [];
    if (np.title) {
      let path = ''; try { const u = npPublicUrl('.playbackSoundBadge__titleLink'); path = u ? new URL(u).pathname : ''; } catch (e) {}
      items.push({ now: np, act: () => { if (path) hoqSoftNav(path); } });
      top.push({ ico: I.prev, label: 'Previous', act: () => window.__hoqCmd('prev') });
      top.push({ ico: pr.paused ? I.play : I.pause, label: pr.paused ? 'Play' : 'Pause', act: () => window.__hoqCmd('playpause') });
      top.push({ ico: I.next, label: 'Next', act: () => window.__hoqCmd('next') });
      if (like) top.push({ ico: liked ? I.like.replace('<svg', '<svg class="f"') : I.like, label: liked ? 'Unlike' : 'Like', on: liked, act: () => window.__hoqCmd('like') });
      items.push({ bar: top });
    }
    // Image under the cursor: a real <img>, or an element with a CSS background
    // image (SoundCloud draws artwork that way).
    let imgUrl = '';
    const imgEl = t.closest && t.closest('img[src]');
    if (imgEl) imgUrl = imgEl.src;
    else {
      let n = t;
      for (let i = 0; i < 4 && n; i++) {
        const m = (view.getComputedStyle(n).backgroundImage || '').match(/url\(["']?(https?:[^"')]+)["']?\)/);
        if (m) { imgUrl = m[1]; break; }
        n = n.parentElement;
      }
    }
    if (imgUrl) imgUrl = imgUrl.replace(/-t\d+x\d+\./, '-t500x500.'); // bump SC thumbs to a bigger size

    if (sel || link || imgUrl) {
      if (items.length) items.push({ sep: true });
      if (sel) items.push({ ico: I.copy, label: 'Copy', act: () => hoqCopy(sel) });
      const qInfo = trackLinkInfo(link);
      if (qInfo) items.push({ ico: I.play, label: 'Play in Discord', act: () => queueTrack(qInfo) });
      if (qInfo && hoqJamSess()) items.push({ ico: I.plus, label: 'Add to Jam', act: () => hoqJamAdd(qInfo) });
      if (link) items.push({ ico: I.link, label: 'Copy link', act: () => hoqCopy(link.href) });
      if (imgUrl) items.push({ ico: I.image, label: 'Save image', act: () => scPost('saveimg:' + imgUrl) });
    }
    if (items.length) items.push({ sep: true });
    items.push({ ico: I.reload, label: 'Reload', act: () => location.reload() });
    items.push({ ico: I.inspect, label: 'Inspect element', act: () => scPost('opendevtools') });

    const acts = [], btn = (cls, it, html) => '<button type="button" role="menuitem" class="' + cls + '" data-i="' + (acts.push(it.act) - 1) + '"' + (it.ico && cls !== 'hoq-ci' ? ' title="' + it.label + '" aria-label="' + it.label + '"' : '') + '>' + html + '</button>';
    menu.innerHTML = items.map((it) => it.sep ? '<div class="hoq-sep"></div>'
      : it.now ? btn('hoq-cnow', it, (it.now.cover ? '<img alt="" src="' + hoqEsc(it.now.cover) + '">' : '') + '<span><b>' + hoqEsc(it.now.title) + '</b><i>' + hoqEsc(it.now.artist) + '</i></span>')
        : it.bar ? '<div class="hoq-cbar">' + it.bar.map((b) => btn(b.on ? 'on' : '', b, b.ico)).join('') + '</div>'
          : btn('hoq-ci', it, it.ico + '<span>' + it.label + '</span>')).join('');
    menu.querySelectorAll('button').forEach((el) => {
      el.addEventListener('click', (ev) => { ev.stopPropagation(); hide(); try { acts[+el.dataset.i](); } catch (er) {} });
    });

    menu.style.left = '-9999px'; menu.style.top = '0';
    menu.classList.add('open');
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let x = clientX, y = clientY;
    if (x + mw > window.innerWidth - 8) x = window.innerWidth - mw - 8;
    if (y + mh > window.innerHeight - 8) y = window.innerHeight - mh - 8;
    menu.style.left = Math.max(8, x) + 'px';
    menu.style.top = Math.max(8, y) + 'px';
  };

  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.__hoqOpenCtx(e.target, e.clientX, e.clientY, document);
  });
}

// Full-screen pop-ups in the new SoundCloud app (the Upload page is one) come
// with hashed class names, so they're recognised by shape: a MUI modal that
// fills the window with a solid fill. Its #212121 cards get the frosted look.
function tagFullPage(d) {
  const w = d.defaultView;
  // Page-sized boxes painted SoundCloud's flat #121212 hide the blurred cover.
  d.querySelectorAll('.MuiBox-root:not(.hoq-clear)').forEach((e) => {
    const r = e.getBoundingClientRect();
    if (r.width < w.innerWidth * 0.9 || r.height < w.innerHeight * 0.6) return;
    if (w.getComputedStyle(e).backgroundColor === 'rgb(18, 18, 18)') e.classList.add('hoq-clear');
  });
  d.querySelectorAll('.MuiModal-root').forEach((m) => {
    if (!m.classList.contains('hoq-fullpage')) {
      const r = m.getBoundingClientRect();
      if (r.width < w.innerWidth - 4 || r.height < w.innerHeight - 4) return;
      if (w.getComputedStyle(m).backgroundColor === 'rgba(0, 0, 0, 0)') return;
      m.classList.add('hoq-fullpage');
    }
    m.querySelectorAll('div:not(.hoq-surf), section:not(.hoq-surf)').forEach((e) => {
      if (w.getComputedStyle(e).backgroundColor === 'rgb(33, 33, 33)') e.classList.add('hoq-surf');
    });
  });
  return !!d.querySelector('.MuiModal-root.hoq-fullpage');
}

// Right-click inside the webi iframe: reuse the top frame's menu, shifting the
// coordinates by the iframe's position so it lands under the cursor.
function attachFrameContextMenu(d, frameEl) {
  if (d.__hoqCtx) return;
  d.__hoqCtx = true;
  d.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (typeof window.__hoqOpenCtx !== 'function') return;
    const r = frameEl.getBoundingClientRect();
    window.__hoqOpenCtx(e.target, e.clientX + r.left, e.clientY + r.top, d);
  });
  // ...and close it: the top page never hears of a press, a scroll or a key in here
  const close = () => { if (window.__hoqCloseCtx) window.__hoqCloseCtx(); };
  for (const t of ['pointerdown', 'mousedown', 'wheel']) d.addEventListener(t, close, { capture: true, passive: true });
  d.addEventListener('keydown', (e) => { if (window.__hoqCtxKey) window.__hoqCtxKey(e); }, true);
}

// TEMP (4 min): as the user browses, log the class chains of every popover /
// modal / dropdown / notable section so we can style them precisely afterward.
function DBGwalk() {
  const seen = new Set();
  const post = (tag, s) => { const m = 'DBG ' + tag + ': ' + s; if (s && !seen.has(m)) { seen.add(m); scPost(m); } };
  const sig = (el, depth) => {
    let n = el, chain = [];
    for (let i = 0; i < (depth || 5) && n && n !== document.body; i++) {
      const c = (n.className || '').toString().trim().replace(/\s+/g, '.').slice(0, 150);
      chain.push(n.tagName.toLowerCase() + (c ? '.' + c : ''));
      n = n.parentElement;
    }
    return chain.join(' > ');
  };
  const OVERLAY = '[role="dialog"],[role="listbox"],[role="menu"],[role="tooltip"],'
    + '.modal,[class*="modal" i],[class*="dialog" i],[class*="popover" i],'
    + '[class*="dropdown" i],[class*="shareSheet" i],[class*="share" i],[class*="select__" i]';
  const TEXT = ['Climb the leaderboard', 'Fans who have played', 'FANS', 'Top', 'Share', 'Related tracks'];
  const scan = () => {
    try {
      // one-off state + hero/fans element capture
      post('STATE', 'html=' + document.documentElement.className.slice(0, 50) +
        ' | body=' + getComputedStyle(document.body).backgroundColor +
        ' | scbg=' + (document.getElementById('sc-bg') ? getComputedStyle(document.getElementById('sc-bg')).display : 'na'));
      document.querySelectorAll('.fullHero,.fullHero__background,.listenArtworkWall,.listenHero,.l-listen,[class*="artworkWall" i]').forEach((el) => {
        const cs = getComputedStyle(el);
        post('HERO2', (el.className || el.tagName).toString().slice(0, 70) + ' :: img=' + cs.backgroundImage.slice(0, 45) + ' col=' + cs.backgroundColor);
      });
      // the big square cover on the right of the hero — capture its class for tilt
      document.querySelectorAll('.fullListenHero *, .fullHero *').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width > 180 && r.width < 520 && Math.abs(r.width - r.height) < 55 && r.top < 430)
          post('ART', (el.className || el.tagName).toString().slice(0, 90));
      });
      const fansH = Array.from(document.querySelectorAll('h1,h2,h3,h4,span,div')).find((e) => /^FANS\b/.test((e.textContent || '').trim()) && (e.textContent || '').trim().length < 12 && e.offsetParent);
      if (fansH) {
        post('FANSSEC', sig(fansH, 7));
        let n = fansH;
        for (let i = 0; i < 6 && n; i++) { const cs = getComputedStyle(n); if (cs.backgroundColor && !/rgba\(0, 0, 0, 0\)/.test(cs.backgroundColor)) post('FANSBG', (n.className || n.tagName).toString().slice(0, 70) + ' col=' + cs.backgroundColor); n = n.parentElement; }
      }
      document.querySelectorAll(OVERLAY).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 24) return;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') return;
        post('OVL', sig(el));
      });
      TEXT.forEach((t) => {
        const el = Array.from(document.querySelectorAll('h1,h2,h3,h4,span,div,a,button'))
          .find((e) => (e.textContent || '').trim().toLowerCase().startsWith(t.toLowerCase()) && e.offsetParent);
        if (el) post('TXT[' + t + ']', sig(el, 6));
      });
      // Big BACKGROUND FILLS anywhere in the content (the reddish hero) — skip
      // gradient-text elements (background-clip:text) which aren't real fills.
      document.querySelectorAll('.l-listen-wrapper div, .l-listen-wrapper section, .l-listen-wrapper header, .l-listen-wrapper aside').forEach((el) => {
        const cs = getComputedStyle(el);
        if ((cs.backgroundClip || cs.webkitBackgroundClip) === 'text') return;
        const hasImg = cs.backgroundImage && cs.backgroundImage !== 'none';
        const hasCol = cs.backgroundColor && !/rgba\(0, 0, 0, 0\)/.test(cs.backgroundColor);
        if (!hasImg && !hasCol) return;
        const r = el.getBoundingClientRect();
        if (r.width < window.innerWidth * 0.35 || r.height < 110) return;
        post('FILL', (el.className || el.tagName).toString().slice(0, 85) +
          ' :: img=' + cs.backgroundImage.slice(0, 38) + ' col=' + cs.backgroundColor);
      });
    } catch (e) {}
  };
  const iv = setInterval(scan, 900);
  setTimeout(() => { clearInterval(iv); scPost('DBG PROBE DONE'); }, 4 * 60 * 1000);
}

// Move the "Fans" embedded iframe to the BOTTOM of the .listenNetworkSidebar
// (below Related Tracks / In Playlists / Likes / Reposts).
function moveFans() {
  const sidebar = document.querySelector('.listenNetworkSidebar');
  if (sidebar) {
    const embed = sidebar.querySelector('.sidebarModule__webiEmbeddedModule');
    if (embed) {
      let node = embed;
      while (node.parentElement && node.parentElement !== sidebar) node = node.parentElement;
      if (node.parentElement === sidebar && sidebar.lastElementChild !== node) sidebar.appendChild(node);
    }
  }
  styleFansIframe();
}

// The Fans widget lives in a same-origin <iframe>, so reach into its document
// and make the MUI cards/paper transparent (can't be done from the top-frame CSS).
function styleFansIframe() {
  document.querySelectorAll('iframe.webiEmbeddedModuleIframe, iframe[src*="right-hand-rail"]').forEach((f) => {
    try {
      const doc = f.contentDocument;
      if (!doc || doc.getElementById('hoq-fans-style')) return;
      const s = doc.createElement('style');
      s.id = 'hoq-fans-style';
      s.textContent =
        'html,body{background:transparent!important;background-color:transparent!important}' +
        '.MuiPaper-root,.MuiCard-root{background:transparent!important;background-color:transparent!important;box-shadow:none!important}' +
        '.MuiCard-root{border:1px solid rgba(255,255,255,0.12)!important}';
      (doc.head || doc.documentElement).appendChild(s);
    } catch (e) {}
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
// ===========================================================================
// Dec 5 picks. Love what you like, timed comments, mix tracklists, lyrics and new
// uploads are here; Fresh from favorites lives with Friends' likes, and Discord's own
// Join in rpcTick and the host. PC only: they need the host, or SoundCloud's API with
// the page's sign-in, which the phone site can't reach (see hoqScUser).
// ===========================================================================
function hoqOptOn(k, def) {
  try { const v = localStorage.getItem(k); return v === null ? !!def : v === '1'; } catch (e) { return !!def; }
}
// SoundCloud's API, asked the way its own page asks: its client_id, and the page's
// sign-in when `auth`. null for anything but a straight answer.
function hoqScApi(u, auth) {
  const cid = hoqPfClientId();
  if (!cid) return Promise.resolve(null);
  const o = {}, tok = auth ? hoqScAuth() : '';
  if (tok) o.headers = { Authorization: 'OAuth ' + tok };
  try { o.signal = AbortSignal.timeout(12000); } catch (e) {}
  return fetch((u.startsWith('http') ? u : 'https://api-v2.soundcloud.com' + u) + (u.includes('?') ? '&' : '?') + 'client_id=' + cid, o)
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
}
// The song in SoundCloud's bar: { id, path, data } (data: the track as the API has
// it, description included). From the player's own copy when that's the whole
// thing, else asked for once. null until known.
const _curTrack = new Map();   // path → track | { wait: true } | { fail: time }
function hoqCurTrack() {
  const path = hoqTrackPath(npPublicUrl('.playbackSoundBadge__titleLink'));
  if (!path) return null;
  const v = _curTrack.get(path);
  if (v && v.id) return { id: v.id, path, data: v };
  try {
    const pm = hoqScPlayer(), s = pm && pm.getCurrentSound(), a = s && s.attributes;
    if (a && a.id && typeof a.description === 'string' && hoqSamePath(hoqTrackPath(a.permalink_url || ''), path)) return { id: a.id, path, data: a };
  } catch (e) {}
  if (v && (v.wait || Date.now() - v.fail < 60000)) return null;
  _curTrack.set(path, { wait: true });
  hoqScApi('/resolve?url=' + encodeURIComponent('https://soundcloud.com' + path), true).then((j) => {
    if (_curTrack.size > 60) _curTrack.clear();
    _curTrack.set(path, j && j.kind === 'track' && j.id ? j : { fail: Date.now() });
  });
  return null;
}
// Where the song is between the player's whole seconds (lyrics lines are timed finer).
const _posSeen = { pos: -1, at: 0 };
function hoqPosSmooth(pr) {
  const now = Date.now();
  if (pr.pos !== _posSeen.pos) { _posSeen.pos = pr.pos; _posSeen.at = now; }
  return pr.paused ? pr.pos : pr.pos + Math.min(0.99, (now - _posSeen.at) / 1000);
}
function hoqExtrasCss() {
  if (document.getElementById('hoq-x-css')) return;
  const st = document.createElement('style');
  st.id = 'hoq-x-css';
  const glass = 'background:rgba(18,18,22,.86);backdrop-filter:blur(16px) saturate(1.3);-webkit-backdrop-filter:blur(16px) saturate(1.3);' +
    'border:1px solid rgba(255,255,255,.1);box-shadow:0 10px 30px rgba(0,0,0,.45);color:#fff;font-family:Inter,-apple-system,"Segoe UI",Arial,sans-serif;';
  st.textContent =
    // timed comments, bottom left over the page
    '#hoq-cm{position:fixed;left:24px;bottom:104px;z-index:2147483400;pointer-events:none;display:flex;flex-direction:column;align-items:flex-start;gap:6px;max-width:min(440px,46vw)}' +
    '#hoq-cm .hoq-cm-bub{display:flex;gap:9px;align-items:flex-start;padding:7px 12px 7px 7px;border-radius:14px;' + glass + 'font-size:12.5px;line-height:1.35;animation:hoqCmIn 6s ease-out forwards}' +
    '#hoq-cm img{width:24px;height:24px;border-radius:50%;object-fit:cover;flex:none;background:rgba(255,255,255,.08)}' +
    '#hoq-cm b{display:block;font-weight:700;font-size:11.5px;color:#c9c9d2;margin-bottom:1px}' +
    '#hoq-cm span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}' +
    '@keyframes hoqCmIn{0%{opacity:0;transform:translateY(8px)}6%{opacity:1;transform:none}88%{opacity:1}100%{opacity:0;transform:translateY(-6px)}}' +
    '@media (prefers-reduced-motion:reduce){#hoq-cm .hoq-cm-bub{animation:hoqCmFade 6s linear forwards}}@keyframes hoqCmFade{0%,85%{opacity:1}100%{opacity:0}}' +
    // mix tracklist: a bar above the player, bottom left, and its list
    '#hoq-mix{position:fixed;left:16px;bottom:58px;z-index:2147483450;max-width:min(520px,60vw);font-size:12.5px}' +
    '#hoq-mix .bar{display:flex;align-items:center;gap:4px;padding:4px 6px;border-radius:12px;' + glass + '}' +
    '#hoq-mix button{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:8px;background:transparent;color:#b8b8c0;cursor:pointer;flex:none}' +
    '#hoq-mix button:hover{background:rgba(255,255,255,.1);color:#fff}#hoq-mix button svg{width:14px;height:14px}' +
    '#hoq-mix .now{min-width:0;flex:1;display:flex;align-items:baseline;gap:7px;padding:0 4px;cursor:pointer;border-radius:7px}' +
    '#hoq-mix .now:hover{background:rgba(255,255,255,.06)}' +
    '#hoq-mix .now em{font-style:normal;color:var(--sc-accent,#ff5500);font-weight:700;font-size:11px;flex:none;font-variant-numeric:tabular-nums}' +
    '#hoq-mix .now b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#hoq-mix .lst{margin-bottom:6px;max-height:min(46vh,420px);overflow-y:auto;padding:6px;border-radius:12px;' + glass + '}' +
    '#hoq-mix .row{display:flex;gap:10px;align-items:baseline;padding:5px 8px;border-radius:8px;cursor:pointer;color:#c9c9d2}' +
    '#hoq-mix .row:hover{background:rgba(255,255,255,.07);color:#fff}#hoq-mix .row.is-cur{color:var(--sc-accent,#ff5500);font-weight:600}' +
    '#hoq-mix .row i{font-style:normal;color:#8d8d95;font-variant-numeric:tabular-nums;flex:none;min-width:44px}' +
    // lyrics: its button in the player's actions, and the panel bottom right
    '.playbackSoundBadge__actions > #hoq-lyr-btn{display:inline-flex!important;align-items:center;justify-content:center;width:32px;height:32px;margin:0;padding:0;border:0;' +
    'border-radius:9px;background:transparent;color:#a6a6b0;cursor:pointer;transition:background .12s ease,color .12s ease}' +
    '.playbackSoundBadge__actions > #hoq-lyr-btn:hover{background:rgba(255,255,255,.08);color:#fff}' +
    '.playbackSoundBadge__actions > #hoq-lyr-btn.on{color:var(--sc-accent,#ff5500)}.playbackSoundBadge__actions > #hoq-lyr-btn svg{width:16px;height:16px}' +
    '#hoq-lyr{position:fixed;right:16px;bottom:64px;z-index:2147483450;width:min(380px,40vw);max-height:min(56vh,560px);display:flex;flex-direction:column;border-radius:16px;' + glass + '}' +
    '#hoq-lyr .hd{display:flex;align-items:center;gap:8px;padding:10px 10px 8px 14px;border-bottom:1px solid rgba(255,255,255,.07)}' +
    '#hoq-lyr .hd div{flex:1;min-width:0}#hoq-lyr .hd b{display:block;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#hoq-lyr .hd small{display:block;color:#8d8d95;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#hoq-lyr .hd button{width:28px;height:28px;display:grid;place-items:center;border:0;border-radius:8px;background:transparent;color:#b8b8c0;cursor:pointer}' +
    '#hoq-lyr .hd button:hover{background:rgba(255,255,255,.1);color:#fff}#hoq-lyr .hd svg{width:15px;height:15px}' +
    '#hoq-lyr .bd{overflow-y:auto;padding:12px 16px 16px;font-size:15px;line-height:1.5}' +
    '#hoq-lyr .ln{padding:3px 0;color:#7d7d86;transition:color .2s ease,transform .2s ease;transform-origin:left center}' +
    '#hoq-lyr .ln.on{color:#fff;font-weight:700;transform:scale(1.03)}#hoq-lyr .ln.gap{min-height:12px}' +
    '#hoq-lyr .plain{white-space:pre-wrap;color:#d6d6dc}#hoq-lyr .msg{color:#a3a3ab;font-size:13px;padding:8px 0}' +
    '#hoq-lyr .ft{padding:6px 14px 10px;color:#6f6f78;font-size:10.5px}';
  (document.head || document.documentElement).appendChild(st);
}

// ---- Love what you like (Settings → Scrobbling, on by default) ----
// A song you like on SoundCloud (here, on the phone or on soundcloud.com) is loved on
// Last.fm and ListenBrainz too, and unloved when you take the like back. Your newest
// 50 likes are looked at every 3 minutes, and a few seconds after you press a like
// button here. The first look only notes where things are: older likes aren't loved.
const _love = { lf: false, lb: false, busy: false, uid: 0 };
async function hoqLoveCheck() {
  if (_love.busy || !hoqOptOn('hoqLove', true) || !(_love.lf || _love.lb) || !hoqScAuth()) return;
  _love.busy = true;
  try {
    if (!_love.uid) { const me = await hoqScApi('/me', true); if (!me || !me.id) return; _love.uid = me.id; }
    const page = await hoqScApi('/users/' + _love.uid + '/track_likes?limit=50', true);
    if (!page || !Array.isArray(page.collection)) return;
    const now = page.collection.filter((it) => it && it.track && it.track.id)
      .map((it) => ({ id: it.track.id, at: Date.parse(it.created_at) || 0, a: String((it.track.user && it.track.user.username) || ''), t: String(it.track.title || '') }));
    let st = null;
    try { st = JSON.parse(localStorage.getItem('hoqLoveSeen') || 'null'); } catch (e) {}
    try { localStorage.setItem('hoqLoveSeen', JSON.stringify({ uid: _love.uid, list: now })); } catch (e) {}
    if (!st || st.uid !== _love.uid || !Array.isArray(st.list)) return;   // the first look
    const was = new Set(st.list.map((x) => x.id)), is = new Set(now.map((x) => x.id));
    // New likes are newer than any seen before. (A like taken back lets an older one
    // slide up into the 50: that's not a new like.)
    const newest = st.list.reduce((m, x) => Math.max(m, x.at || 0), 0);
    const added = now.filter((x) => !was.has(x.id) && x.at > newest);
    // new likes push the oldest out of the 50: only the ones still in range were taken back
    const gone = st.list.slice(0, Math.max(0, 50 - added.length)).filter((x) => !is.has(x.id));
    // (the names as the player bar shows them, which is what was scrobbled)
    for (const x of added.slice(0, 10)) if (x.a && x.t) scPost('love:' + JSON.stringify({ artist: x.a, track: x.t, on: true }));
    for (const x of gone.slice(0, 10)) if (x.a && x.t) scPost('love:' + JSON.stringify({ artist: x.a, track: x.t, on: false }));
  } catch (e) {} finally { _love.busy = false; }
}

// ---- Timed comments (Settings → Desktop, off by default) ----
// Comments left at a moment of the song float up over the page as playback gets
// there, a few at a time. The song's comments are asked for once (up to 200); a seek
// skips what it jumps over, and nothing shows while paused.
const _cm = { path: '', list: null, last: -1 };
function hoqCommentsTick() {
  if (!hoqOptOn('hoqComments', false)) { _cm.path = ''; _cm.list = null; return; }
  const t = hoqCurTrack();
  if (!t) return;
  const pr = playerProgress();
  if (t.path !== _cm.path) {
    _cm.path = t.path; _cm.list = null; _cm.last = pr.pos;
    const path = t.path;
    hoqScApi('/tracks/' + t.id + '/comments?threaded=0&filter_replies=1&limit=200&offset=0&linked_partitioning=1', true).then((j) => {
      if (_cm.path !== path) return;
      _cm.list = ((j && j.collection) || []).filter((c) => c && c.timestamp != null && typeof c.body === 'string' && c.body.trim())
        .map((c) => ({ t: +c.timestamp / 1000, body: c.body.trim().replace(/\s+/g, ' ').slice(0, 180),
          who: String((c.user && c.user.username) || 'Someone'), av: hoqSafeUrl(String((c.user && c.user.avatar_url) || '')) }))
        .sort((a, b) => a.t - b.t);
    });
    return;
  }
  if (pr.paused || !_cm.list) { _cm.last = pr.pos; return; }
  const moved = pr.pos - _cm.last;
  if (moved > 0 && moved <= 3) {
    let n = 0;
    for (const c of _cm.list) if (c.t >= _cm.last && c.t < pr.pos && n++ < 3) hoqCommentBubble(c);
  }
  _cm.last = pr.pos;
}
function hoqCommentBubble(c) {
  if (!document.body) return;
  hoqExtrasCss();
  let box = document.getElementById('hoq-cm');
  if (!box) { box = document.createElement('div'); box.id = 'hoq-cm'; document.body.appendChild(box); }
  while (box.children.length >= 3) box.firstChild.remove();
  const b = document.createElement('div');
  b.className = 'hoq-cm-bub';
  const img = document.createElement('img');
  img.alt = '';
  if (c.av) img.src = c.av; else img.style.visibility = 'hidden';
  const tx = document.createElement('div'), who = document.createElement('b'), body = document.createElement('span');
  who.textContent = c.who; body.textContent = c.body;
  tx.append(who, body); b.append(img, tx); box.appendChild(b);
  setTimeout(() => b.remove(), 6100);
}

// ---- Mix tracklists (Settings → Desktop, off by default) ----
// A long mix (10 min+) whose description lists its songs with times ("12:34 Artist -
// Song") shows the one that's on in a bar above the player, with previous / next
// and the whole list. Discord shows that song too, and with "Scrobble the songs in
// mixes" Last.fm and ListenBrainz get those songs instead of the mix (rpcTick → host).
const _mx = { path: '', list: undefined, i: -1, open: false };
// [{ t, artist, title }] when the description reads as a tracklist, else null: 3+
// lines with a time, times going up, the first within 10 minutes, all inside the mix.
function hoqMixParse(desc, dur) {
  const T = '(\\d{1,2}:\\d{2}(?::\\d{2})?)';
  const lead = new RegExp('^(?:\\d{1,3}[.)\\]]\\s*)?[\\[(]?' + T + '[\\])]?\\s*(?:[-–—:|.]\\s*)?(.+)$');
  const tail = new RegExp('^(?:\\d{1,3}[.)\\]]\\s*)?(.+?)\\s*[-–—|]?\\s*[\\[(]' + T + '[\\])]$');
  const sec = (s) => s.split(':').reduce((a, b) => a * 60 + +b, 0);
  const out = [];
  for (const raw of String(desc || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length > 220) continue;
    let m = line.match(lead), t, text;
    if (m) { t = sec(m[1]); text = m[2]; }
    else if ((m = line.match(tail))) { t = sec(m[2]); text = m[1]; }
    else continue;
    text = text.replace(/^[-–—:|.\s]+/, '').trim();
    if (!text || /^https?:\/\//i.test(text)) continue;
    const parts = text.split(/\s+[-–—]\s+/);
    out.push({ t, artist: parts.length > 1 ? parts[0].trim().slice(0, 120) : '', title: (parts.length > 1 ? parts.slice(1).join(' - ') : text).trim().slice(0, 160) });
  }
  if (out.length < 3 || out[0].t > 600 || (dur > 0 && out[out.length - 1].t >= dur)) return null;
  for (let k = 1; k < out.length; k++) if (out[k].t <= out[k - 1].t) return null;
  return out;
}
// The song inside the mix that's on, for rpcTick (Discord, scrobbling); null if none.
function hoqMixNow() {
  if (!_mx.list || _mx.i < 0 || !hoqOptOn('hoqMixList', false)) return null;
  const L = _mx.list, e = L[_mx.i], dur = playerProgress().dur;
  return { title: e.title, artist: e.artist, start: e.t, end: _mx.i + 1 < L.length ? L[_mx.i + 1].t : dur,
    i: _mx.i + 1, n: L.length, scrobble: hoqOptOn('hoqMixScrobble', false) };
}
function hoqMixTick() {
  const pr = playerProgress();
  const t = hoqOptOn('hoqMixList', false) && pr.dur >= 600 ? hoqCurTrack() : null;
  if (!t) {
    if (_mx.path || _mx.list) { _mx.path = ''; _mx.list = undefined; _mx.i = -1; _mx.open = false; hoqMixPaint(); _lastRpc = ''; }
    return;
  }
  if (t.path !== _mx.path) { _mx.path = t.path; _mx.list = undefined; _mx.i = -1; _mx.open = false; }
  if (_mx.list === undefined) { _mx.list = hoqMixParse(t.data.description, pr.dur); hoqMixPaint(); }
  if (!_mx.list) return;
  let i = -1;
  for (let k = 0; k < _mx.list.length; k++) if (_mx.list[k].t <= pr.pos) i = k;
  if (i !== _mx.i) { _mx.i = i; hoqMixPaint(); _lastRpc = ''; }
}
function hoqMixGo(i) {
  const e = _mx.list && _mx.list[i];
  if (e) hoqSeek(e.t + 0.4);
}
function hoqMixPaint() {
  let el = document.getElementById('hoq-mix');
  const L = _mx.list;
  if (!L) { if (el) el.remove(); return; }
  hoqExtrasCss();
  if (!el) {
    el = document.createElement('div');
    el.id = 'hoq-mix';
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-a]');
      if (!b || !_mx.list) return;
      const a = b.dataset.a, cur = _mx.list[_mx.i];
      if (a === 'next') hoqMixGo(Math.min(_mx.list.length - 1, _mx.i + 1));
      // back: to the start of this song, or the one before if it only just began
      else if (a === 'prev') hoqMixGo(cur && playerProgress().pos - cur.t > 5 ? _mx.i : Math.max(0, _mx.i - 1));
      else if (a === 'list') { _mx.open = !_mx.open; hoqMixPaint(); }
      else if (a === 'go') { hoqMixGo(+b.dataset.i); _mx.open = false; hoqMixPaint(); }
    });
  }
  const esc = hoqEsc, cur = L[_mx.i];
  const name = (x) => (x.artist ? esc(x.artist) + ' – ' : '') + esc(x.title);
  el.innerHTML = (_mx.open ? '<div class="lst">' + L.map((x, k) => '<div class="row' + (k === _mx.i ? ' is-cur' : '') + '" data-a="go" data-i="' + k + '"><i>' + hoqClock(x.t) + '</i><span>' + name(x) + '</span></div>').join('') + '</div>' : '') +
    '<div class="bar"><button type="button" data-a="prev" title="Previous song in the mix">' + hoqIc('prev') + '</button>' +
    '<div class="now" data-a="list" title="The mix’s tracklist"><em>' + (cur ? (_mx.i + 1) + '/' + L.length : L.length + ' songs') + '</em><b>' + (cur ? name(cur) : 'Tracklist') + '</b></div>' +
    '<button type="button" data-a="next" title="Next song in the mix">' + hoqIc('skip') + '</button>' +
    '<button type="button" data-a="list" title="The mix’s tracklist">' + hoqIc('list') + '</button></div>';
  if (_mx.open) { const r = el.querySelector('.row.is-cur'); if (r) r.scrollIntoView({ block: 'center' }); }
}

// ---- Lyrics (Settings → Desktop, off by default) ----
// A button in the player's actions opens a panel with the song's lyrics from LRCLIB
// (lrclib.net, an open lyrics database), the line that's on lit up when they're
// timed. Asked only while the panel is open: the host asks LRCLIB with the song's
// name, artist and length, nothing else. SoundCloud uploads often read "Artist -
// Song (Free Download)"; the ask uses the song's own name and artist.
const _ly = { key: '', rid: 0, state: 'idle', lines: null, plain: '', src: '', open: false, cur: -1, scrolledAt: 0 };
function hoqLyricsNames(np) {
  let artist = String(np.artist || ''), title = String(np.title || '');
  const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m) { artist = m[1]; title = m[2]; }
  title = title.replace(/\s*[\[(](?:free\s*(?:dl|download)|out now|official[^\])]*|prod\.?[^\])]*|(?:ft|feat|featuring)\.?\s[^\])]*|lyrics?|audio|visuali[sz]er|video|hq|hd|explicit|clean|remaster(?:ed)?[^\])]*)[\])]/gi, '')
    .replace(/\s+(?:ft|feat)\.?\s.+$/i, '').trim();
  artist = artist.replace(/\s+(?:ft|feat)\.?\s.+$/i, '').trim();
  return { artist, title };
}
function hoqLrcParse(s) {
  const out = [];
  for (const line of String(s || '').split(/\r?\n/)) {
    const tags = [...line.matchAll(/\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\]/g)];
    if (!tags.length) continue;
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of tags) out.push({ t: +m[1] * 60 + +m[2], text });
  }
  return out.sort((a, b) => a.t - b.t);
}
window.__hoqLyricsGot = (rid, res) => {
  if (String(rid) !== String(_ly.rid)) return;
  if (!res || typeof res !== 'object') { _ly.state = 'none'; }
  else {
    const lines = res.synced ? hoqLrcParse(res.synced) : [];
    _ly.lines = lines.length ? lines : null;
    _ly.plain = String(res.plain || '');
    _ly.src = [res.artist, res.title].filter(Boolean).join(' – ');
    _ly.state = _ly.lines ? 'synced' : _ly.plain ? 'plain' : 'none';
  }
  _ly.cur = -1;
  hoqLyricsPaint();
};
function hoqLyricsTick() {
  const on = hoqOptOn('hoqLyrics', false);
  // its button sits with SoundCloud's own actions (React redraws that bar: put it back)
  const host = document.querySelector('.playbackSoundBadge__actions');
  let btn = document.getElementById('hoq-lyr-btn');
  if (!on) { if (btn) btn.remove(); if (_ly.open) { _ly.open = false; hoqLyricsPaint(); } return; }
  if (host && (!btn || btn.parentElement !== host)) {
    hoqExtrasCss();
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button'; btn.id = 'hoq-lyr-btn'; btn.title = 'Lyrics'; btn.innerHTML = hoqIc('mic');
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); _ly.open = !_ly.open; _ly.key = ''; hoqLyricsPaint(); hoqLyricsTick(); });
    }
    host.appendChild(btn);
  }
  if (btn) btn.classList.toggle('on', _ly.open);
  if (!_ly.open) return;
  const np = currentNowPlaying(), pr = playerProgress();
  if (!np.title) return;
  const key = np.title + '\u001f' + np.artist;
  if (key !== _ly.key) {
    _ly.key = key; _ly.state = 'loading'; _ly.lines = null; _ly.plain = ''; _ly.src = ''; _ly.cur = -1; _ly.rid++;
    const n = hoqLyricsNames(np);
    scPost('lyrics:get:' + JSON.stringify({ rid: String(_ly.rid), artist: n.artist, title: n.title, dur: pr.dur }));
    hoqLyricsPaint();
    return;
  }
  if (_ly.lines) {
    const p = hoqPosSmooth(pr);
    let c = -1;
    for (let k = 0; k < _ly.lines.length; k++) if (_ly.lines[k].t <= p + 0.15) c = k;
    if (c !== _ly.cur) { _ly.cur = c; hoqLyricsLight(); }
  }
}
function hoqLyricsLight() {
  const bd = document.querySelector('#hoq-lyr .bd');
  if (!bd) return;
  bd.querySelectorAll('.ln.on').forEach((x) => x.classList.remove('on'));
  const ln = bd.querySelector('.ln[data-i="' + _ly.cur + '"]');
  if (!ln) return;
  ln.classList.add('on');
  // keep the line that's on in the middle, unless you just scrolled to read on
  if (Date.now() - _ly.scrolledAt > 4000) bd.scrollTo({ top: ln.offsetTop - bd.clientHeight / 2 + ln.offsetHeight / 2, behavior: 'smooth' });
}
function hoqLyricsPaint() {
  let el = document.getElementById('hoq-lyr');
  if (!_ly.open) { if (el) el.remove(); return; }
  hoqExtrasCss();
  if (!el) {
    el = document.createElement('div');
    el.id = 'hoq-lyr';
    document.body.appendChild(el);
    el.addEventListener('click', (e) => { if (e.target.closest('[data-a="x"]')) { _ly.open = false; hoqLyricsPaint(); hoqLyricsTick(); } });
    el.addEventListener('wheel', () => { _ly.scrolledAt = Date.now(); }, { passive: true });
  }
  const esc = hoqEsc, np = currentNowPlaying();
  let body;
  if (_ly.state === 'loading' || _ly.state === 'idle') body = '<div class="msg">Looking for the lyrics…</div>';
  else if (_ly.state === 'none') body = '<div class="msg">No lyrics found for this one.</div>';
  else if (_ly.state === 'plain') body = '<div class="plain">' + esc(_ly.plain) + '</div>';
  else body = _ly.lines.map((l, i) => '<div class="ln' + (l.text ? '' : ' gap') + '" data-i="' + i + '">' + esc(l.text) + '</div>').join('');
  el.innerHTML = '<div class="hd"><div><b>' + esc(np.title || 'Lyrics') + '</b><small>' + esc(_ly.src || np.artist || '') + '</small></div>' +
    '<button type="button" data-a="x" title="Close">' + hoqIc('x') + '</button></div><div class="bd">' + body + '</div>' +
    (_ly.state === 'synced' || _ly.state === 'plain' ? '<div class="ft">Lyrics from LRCLIB (lrclib.net)</div>' : '');
  if (_ly.cur >= 0) hoqLyricsLight();
}

// ---- New uploads from people you follow (Settings → Desktop, off by default) ----
// SoundCloud's stream is looked at every 10 minutes; a song someone you follow
// posted since the last look pops up in the corner of the screen (click it: it plays
// here). At most 3 a look, from the last two days. The first look only notes the
// newest post.
let _upBusy = false;
async function hoqUploadsCheck() {
  if (_upBusy || !hoqOptOn('hoqUploads', false) || !hoqScAuth()) return;
  _upBusy = true;
  try {
    const j = await hoqScApi('/stream?limit=40&offset=0&linked_partitioning=1', true);
    if (!j || !Array.isArray(j.collection)) return;
    const posts = j.collection.filter((it) => it && it.type === 'track' && it.track && it.track.id && Date.parse(it.created_at) > 0)
      .map((it) => ({ at: Date.parse(it.created_at), t: it.track }));
    const newest = posts.reduce((m, p) => Math.max(m, p.at), 0);
    let seen = 0;
    try { seen = +localStorage.getItem('hoqUpSeen') || 0; } catch (e) {}
    if (newest > seen) try { localStorage.setItem('hoqUpSeen', String(newest)); } catch (e) {}
    if (!seen) return;   // the first look
    const fresh = posts.filter((p) => p.at > seen && Date.now() - p.at < 2 * 86400000 && !(_love.uid && p.t.user && p.t.user.id === _love.uid))
      .sort((a, b) => a.at - b.at).slice(-3);
    for (const p of fresh) {
      const path = hoqTrackPath(p.t.permalink_url || '');
      if (!path) continue;
      scPost('upload:toast:' + JSON.stringify({ title: String(p.t.title || ''), artist: String((p.t.user && p.t.user.username) || ''),
        cover: hoqSafeUrl(String(p.t.artwork_url || (p.t.user && p.t.user.avatar_url) || '')), path }));
    }
  } catch (e) {} finally { _upBusy = false; }
}
// the host: a new-upload pop-up was clicked
window.__hoqPlayPath = (path) => { if (typeof path === 'string' && /^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(path)) hoqPfOpenAndPlay(path, 0); };

function hoqExtrasStart() {
  if (!hoqHasHost()) return;
  // which scrobblers are connected (for Love what you like): the host answers these
  setTimeout(() => { scPost('lastfm:status'); scPost('lb:status'); }, 2500);
  setInterval(() => { try { hoqLoveCheck(); } catch (e) {} }, 3 * 60 * 1000);
  setTimeout(() => { try { hoqLoveCheck(); } catch (e) {} }, 20000);
  // a like pressed here: look a few seconds later (SoundCloud saves it first)
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('.sc-button-like')) { setTimeout(hoqLoveCheck, 3000); setTimeout(hoqLoveCheck, 12000); }
  }, true);
  setInterval(() => { try { hoqFreeOldSongs(); } catch (e) {} }, 5000);
  setInterval(() => { try { hoqStuckTick(); } catch (e) {} }, 5000);
  setInterval(() => { try { hoqCommentsTick(); } catch (e) {} }, 500);
  setInterval(() => { try { hoqMixTick(); } catch (e) {} }, 1000);
  setInterval(() => { try { hoqLyricsTick(); } catch (e) {} }, 250);
  setInterval(() => { try { hoqUploadsCheck(); } catch (e) {} }, 10 * 60 * 1000);
  setTimeout(() => { try { hoqUploadsCheck(); } catch (e) {} }, 30000);
}

function boot() {
  // Inject theming + apply the accent in EVERY frame. SoundCloud's Artist Studio /
  // Insights are a separate "webi" (Next.js/MUI) app that renders in an iframe, so
  // top-frame-only injection left those pages un-themed. CSS is cheap + its selectors
  // simply don't match in unrelated frames, so this is safe. localStorage is shared
  // for same-origin frames, so the saved accent carries over.
  try { injectBaseCSS(); } catch (e) {}
  try { applyAccent(readAccent()); } catch (e) {}
  // The titlebar, interactions, panels and context menu are top-frame ONLY.
  if (window.top !== window) return;
  // The browser's own "can't reach this page": no storage, and nothing of SoundCloud's
  // to dress. It needs the window buttons and edge resizing only (the titlebar's palette
  // reads settings and throws there, which used to take the resizing with it).
  try { void localStorage.length; } catch (e) { try { buildTitlebar(); } catch (er) {} setupResize(); return; }
  buildTitlebar();
  setupResize();
  applyCoverBgState(); // create #sc-bg + apply saved cover-background state
  ensureAdBadge(); // the page-world __scAdKiller toggles this
  buildContextMenu();   // custom right-click menu (native one is off)
  setupTilt();          // 3D tilt on home tiles
  setupTabTilt();       // 3D lift on profile/library tab bars
  setupInspectKey();    // Ctrl+Shift+C -> real DevTools element inspector
  setupWaveInteract();  // waveform bars rise toward the cursor
  setupCoverTilt();     // track cover follows the mouse in 3D
  setupAmbientMode();   // big now-playing view (button in the player bar)
  removeClutter();
  // Debounced + on a gentle interval instead of firing on every mutation — a
  // constant stream of DOM writes looks like bot activity to SoundCloud.
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    // Lazily mounted tiles land with SoundCloud's orange still on them, and at
    // the gentle cadence that stayed visible for ~2s on a cold start. React fast
    // while the page is settling, then back off to the slow cadence.
    setTimeout(() => {
      pending = false;
      removeClutter();
    }, performance.now() < 5000 ? 150 : 800);
  };
  // The "Next up" queue is a plain class toggle on SC's side; mirror it onto
  // <html> so our CSS can lift the player bar above the page while it's open
  // (the right sidebar otherwise overlaps the queue and steals its clicks).
  const syncQueueOpen = () => { try { document.documentElement.classList.toggle('hoq-queue-open', !!document.querySelector('.queue.m-visible')); } catch (e) {} };
  // The queue shows/hides by toggling `m-visible` on the existing .queue node —
  // an attribute change, which a childList observer misses. Attach a narrow
  // attribute observer to the queue container once it mounts.
  let queueAttrObs = null;
  const watchQueue = () => {
    const q = document.querySelector('.playControls__queue');
    if (q && !queueAttrObs) {
      queueAttrObs = new MutationObserver(syncQueueOpen);
      queueAttrObs.observe(q, { attributes: true, attributeFilter: ['class'], subtree: true });
      syncQueueOpen();
    }
  };
  // Changes inside the app's own UI, and the player's ticking clock, can't bring
  // clutter. Counting them kept removeClutter's full-page scan running every
  // 0.8 s for the whole session, playing or idle.
  const QUIET = '[id^="hoq-"], #sc-titlebar, #sc-palette, .hoq-wave, .playbackTimeline__timePassed, .playbackTimeline__duration';
  const obs = new MutationObserver((recs) => {
    watchQueue(); syncQueueOpen();
    for (let i = 0; i < recs.length; i++) {
      const t = recs[i].target;
      if (!(t && t.nodeType === 1 && t.closest(QUIET))) { schedule(); return; }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  watchQueue(); syncQueueOpen();
  // Cold load shows a burst of SoundCloud orange (follow buttons, badges) before
  // the first debounced pass lands. These few extra early passes close that window
  // without turning into the sustained write stream the debounce exists to avoid.
  [120, 350, 700, 1400, 2500].forEach((ms) => {
    setTimeout(() => { try { removeClutter(); } catch (e) {} }, ms);
  });
  // Watch the now-playing cover for the "Match song cover" theme mode.
  setInterval(matchTick, 500);   // cheap when nothing changed: it stops at the same URL
  // Keep the webi V2 track-page iframe themed: it mounts late and re-navigates
  // on every track, so a one-shot push at boot would miss it.
  themeFrames();
  setInterval(() => { try { themeFrames(); } catch (e) {} }, 1000);
  // Same cadence for the top frame's own rows (feed, search, library, legacy pages).
  addQueueButtons(document);
  setInterval(() => { try { addQueueButtons(document); addJamButtons(document); addTileActions(document); hoqLibraryExtras(); } catch (e) {} }, 1200);
  setInterval(() => { try { tuneNowPlayingMarquee(); } catch (e) {} }, 1500);
  setInterval(() => { try { hoqStatsTick(); } catch (e) {} }, 4000);
  // ask who's signed in to the hoq account at boot (the Settings bar may never open)
  if (hoqHasHost()) setTimeout(() => scPost('hoqacct:status'), 1200);
  // and for any update toast: the host can't show one before this page exists
  if (hoqHasHost()) setTimeout(() => scPost('update:status'), 1500);
  // Back into the jam this app was in (a reload or restart): the first state
  // either picks it up or says it ended.
  if (hoqHasHost()) setTimeout(() => { const s = hoqJamSess(); if (s) scPost('jam:watch:' + JSON.stringify(hoqJamAuth(s))); }, 1400);
  setInterval(() => { try { hoqJamTick(); } catch (e) {} }, 1000);
  // a song that was being opened when the page reloaded: keep pressing for it
  hoqFrameWatch();
  try { if (sessionStorage.getItem('hoqPfAuto')) hoqPfAutoWatch(); } catch (e) {}
  setInterval(() => { try { hoqSearchTick(); } catch (e) {} }, 700);   // Best match / Lyrics in search
  setInterval(() => { try { hoqGoTick(); } catch (e) {} }, 500);       // Go+ songs from YouTube
  setInterval(() => { try { if (_yt) hoqYtPaint(); } catch (e) {} }, 250);   // its time on SoundCloud's bar
  // The player bar appears/disappears with playback, so keep the tab's bottom
  // edge honest while it's open.
  setInterval(() => {
    try { if (document.documentElement.classList.contains('hoq-tab')) hoqTabMetrics(); } catch (e) {}
  }, 1000);
  setInterval(() => { try { buildCustomWave(); } catch (e) {} }, 600); // our waveform + playhead
  applyVizState();  // apply saved "song visualizer bar" on/off before it draws
  // Ambient-glow layer (opt-in effect): one fixed div the CSS lights up when
  // html.hoq-ambient is set. Created once; the accent it uses is the live var.
  if (!document.getElementById('hoq-ambient')) {
    const amb = document.createElement('div'); amb.id = 'hoq-ambient';
    (document.body || document.documentElement).appendChild(amb);
  }
  applyFxClasses(); // apply saved CSS-gated optional effects
  startPlayerViz(); // bottom-player seek bar → flowing bouncy accent visualizer
  startOverlayScrollbar(); // custom floating accent scrollbar (no side gutter)
  startShareButton(); // "Share to Discord" → posts the current track to the webhook
  startPlayButton(); // "Play in Discord" → asks the bot to queue it
  mountDiscordActions();
  setInterval(() => { try { mountDiscordActions(); } catch (e) {} }, 1000);
  // Discord Rich Presence + live activity-card updates.
  setInterval(() => { try { rpcTick(); updateDiscordActivity(); } catch (e) {} }, 3000);
  hoqWinStart();
  try { hoqExtrasStart(); } catch (e) {}   // love, timed comments, tracklists, lyrics, new uploads
  // the Social tab's progress bars (yours and friends'), only while it's open
  setInterval(() => { try { if (document.querySelector('#hoq-discord.open')) { hoqNpProgress(); hoqFriendsTick(); } } catch (e) {} }, 1000);
}

// ---------------------------------------------------------------------------
// Custom OVERLAY scrollbar — floats over the content on the right (no reserved
// gutter), invisible until you scroll or move to the edge, accent-gradient,
// draggable. Native bars are hidden in CSS. Handles the main window scroll.
// ---------------------------------------------------------------------------
function startOverlayScrollbar() {
  if (window.__hoqSB) return; window.__hoqSB = true;
  const bar = document.createElement('div'); bar.id = 'hoq-scroll';
  const thumb = document.createElement('div'); thumb.id = 'hoq-scroll-thumb';
  bar.appendChild(thumb);
  const se = () => document.scrollingElement || document.documentElement;
  const host = () => document.body || document.documentElement;
  host().appendChild(bar);

  let hideTO = 0, dragging = false, startY = 0, startScroll = 0;
  const geom = () => {
    const s = se(), vh = window.innerHeight, sh = s.scrollHeight;
    const trackH = bar.clientHeight || (vh - 52); // actual track height (matches CSS offsets)
    const th = Math.max(30, trackH * vh / sh), maxTop = Math.max(0, trackH - th);
    return { s, vh, sh, trackH, th, maxTop, scrollable: sh > vh + 4 };
  };
  let scrollable = false;
  function layout() {
    if (!bar.isConnected) host().appendChild(bar);
    const g = geom();
    scrollable = g.scrollable;
    if (!g.scrollable) { bar.classList.remove('show'); thumb.style.height = '0'; return; }
    thumb.style.height = g.th + 'px';
    thumb.style.transform = 'translateY(' + (g.maxTop * (g.s.scrollTop / (g.sh - g.vh))) + 'px)';
  }
  const hide = () => { if (!dragging && !bar.matches(':hover')) bar.classList.remove('show'); };
  function reveal() { layout(); if (!scrollable) return; bar.classList.add('show'); clearTimeout(hideTO); hideTO = setTimeout(hide, 1200); }

  window.addEventListener('scroll', reveal, { passive: true, capture: true });
  // Reading the page's height makes the browser lay the whole page out there and then, so
  // it's measured when the bar comes up and while it shows, not at every change to the page.
  window.addEventListener('resize', () => { if (bar.classList.contains('show')) layout(); });
  thumb.addEventListener('mousedown', (e) => { dragging = true; startY = e.clientY; startScroll = se().scrollTop; document.body.style.userSelect = 'none'; bar.classList.add('show'); e.preventDefault(); });
  window.addEventListener('mousemove', (e) => {
    if (dragging) {
      const g = geom(); if (g.maxTop <= 0) return;
      se().scrollTop = startScroll + (e.clientY - startY) * ((g.sh - g.vh) / g.maxTop);
      return;
    }
    if (window.innerWidth - e.clientX < 24) reveal();
  });
  window.addEventListener('mouseup', () => { if (dragging) { dragging = false; document.body.style.userSelect = ''; clearTimeout(hideTO); hideTO = setTimeout(hide, 1200); } });

  layout();
  setInterval(() => { if (bar.classList.contains('show')) layout(); }, 500); // the page got longer, or changed
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
