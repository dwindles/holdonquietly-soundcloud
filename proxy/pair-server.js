// One-time phone login links for the holdonquietly proxy (pm2 app "hoq-pair").
//
// The desktop app is already signed in. When the phone can't see its screen to
// scan the QR, the app POSTs SoundCloud's two login cookies here over https
// (nginx /__hoq/pair -> 127.0.0.1:3097) and gets back a random id. The link
// https://<proxy>/__hoq/pair/<id> then works ONCE, within 10 minutes, and carries
// only the id — so pasting it into a chat doesn't paste the login itself.
//
// Opening the link only loads a small page; that page's script claims the login
// with a POST. Link-preview bots fetch pages but don't run scripts, so they can't
// burn a link before the person taps it. The claimed cookies go to
// /#hoq-login=…, the fragment the proxy page already redeems.
//
// It also relays now-playing from the phone to the desktop app (/__hoq/np, see
// below), so phone listening can show as Discord Rich Presence.
//
// Nothing is logged except counts and shapes. The only thing written to disk is the
// renewal keys' SHA-256 hashes with their SoundCloud account ids (renew-keys.json,
// see "renews its sign-in from that PC" below); sign-ins themselves stay in memory.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const pathMod = require('path');

const PORT = +process.env.PORT || 3097;   // PORT=13097 for a local test copy
const TEST_ANY = process.env.HOQ_PAIR_TEST === '1';   // with another PORT: see whoIs
const TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 50;
// Same rule the page applies: RFC 6265 cookie-octet (printable ASCII minus
// space, " , ; and \). sc_session is URL-encoded JSON, so it has { } % :.
const SAFE = /^[!#-+\--:<-\[\]-~]{8,1024}$/;
const safeText = (v) => typeof v === 'string' && SAFE.test(v);
const ID = /^\/__hoq\/pair\/([A-Za-z0-9_-]{16,64})$/;

const pending = new Map();   // id -> { o, s, exp }

function sweep() {
  const now = Date.now();
  for (const [id, v] of pending) if (v.exp <= now) pending.delete(id);
}
setInterval(sweep, 60 * 1000).unref();

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

const DEAD = 'This link has expired or was already used. Make a new one from the app on your PC.';

const PAGE = `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signing you in…</title>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  background:#0b0b0e;color:#c9c9d2;font:15px/1.5 -apple-system,Inter,Arial,sans-serif;text-align:center;padding:24px">
<div><div style="font-size:18px;font-weight:700;color:#fff;margin-bottom:6px">holdonquietly</div>
<div id="m">Signing you in…</div></div>
<script>
fetch(location.pathname, { method: 'POST' })
  .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
  .then((d) => location.replace(location.origin + '/#hoq-login=' + d.frag))
  .catch(() => { document.getElementById('m').textContent = ${JSON.stringify(DEAD)}; });
</script>`;

function readBody(req, cb) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
  req.on('end', () => guard(req.answer, () => cb(body)));
}
// Whatever a message sets off, only that request fails. An error nobody caught took the
// whole server down (a body of just "null" did it), and with it the links waiting to be
// opened and every sign-in kept for phones to renew from.
async function guard(res, work) {
  try { await work(); } catch (e) {
    console.error('bad message: ' + (e && e.message));
    try { if (!res.headersSent) send(res, 400, '{"error":"bad message"}'); else res.end(); } catch (x) {}
  }
}

// ---------------------------------------------------------------------------
// Now-playing relay, phone -> desktop, for Discord Rich Presence. Discord only
// takes presence from a program beside its desktop client, so the phone reports
// here and the holdonquietly app on the PC long-polls and puts it on Discord.
// The two are matched by asking SoundCloud whose login token each one holds, so
// there is nothing extra to pair. Only the latest track per account is kept.
const NP_WAIT_MS = 25 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
// SoundCloud's newer sign-ins are JWTs ("ey…", 862 characters on Dec 5); the old
// limit of 256 turned every one of them away without asking SoundCloud, so the
// relay only ever worked for older sign-ins.
const TOKEN = /^[A-Za-z0-9._~+\/=-]{8,4096}$/;
const slots = new Map();   // SoundCloud user id -> { track, at, v, waiters }
const owners = new Map();  // sha256(token) -> { uid, exp }
let lookups = [];          // timestamps of recent SoundCloud lookups (rate limit)

// SoundCloud's api-v2 refuses a request without its web app's client_id (401), a
// sign-in included. whoIs used to send none, so most people's sign-ins read as bad
// ones: their PC got 401 every 30 s and never saw the phone's listening (or its
// stats). The id is public (it's in soundcloud.com's own scripts) and changes now
// and then: found there, kept for 6 hours, and looked for again (at most every 10
// minutes) when SoundCloud refuses a sign-in with it.
const CID_KEEP = 6 * 60 * 60 * 1000, CID_RETRY = 10 * 60 * 1000;
const cid = { id: '', at: 0, tried: 0, busy: null };
function scClientId(fresh) {
  if (cid.busy) return cid.busy;
  const now = Date.now();
  if (cid.id && !fresh && now - cid.at < CID_KEEP) return Promise.resolve(cid.id);
  // looked lately: not again for every refused sign-in (or while soundcloud.com is down)
  if (now - cid.tried < (cid.id ? CID_RETRY : 60 * 1000)) return Promise.resolve(cid.id);
  cid.tried = now;
  cid.busy = findClientId()
    .then((id) => {
      if (id && id !== cid.id) console.log('soundcloud client id ' + (cid.id ? 'changed' : 'found'));
      if (id) { cid.id = id; cid.at = Date.now(); } else console.log('soundcloud client id not found');
      return cid.id;
    }, () => cid.id)
    .finally(() => { cid.busy = null; });
  return cid.busy;
}
async function findClientId() {
  const get = (u) => fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) }).then((r) => (r.ok ? r.text() : ''));
  const html = await get('https://soundcloud.com/');
  // the id is in one of the last scripts the page loads
  const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]).reverse();
  for (const src of scripts.slice(0, 12)) {
    const m = (await get(src)).match(/client_id\s*[:=]\s*"([A-Za-z0-9]{32})"/);
    if (m) return m[1];
  }
  return '';
}

// Whose sign-in this is: the SoundCloud user id, null when SoundCloud refuses it,
// undefined when SoundCloud didn't give a straight answer.
async function meId(token, id) {
  const r = await fetch('https://api-v2.soundcloud.com/me' + (id ? '?client_id=' + encodeURIComponent(id) : ''), {
    headers: { Authorization: 'OAuth ' + token, Accept: 'application/json', 'User-Agent': UA, Origin: 'https://soundcloud.com' },
    signal: AbortSignal.timeout(8000),
  });
  if (r.ok) { const j = await r.json(); return j && j.id ? String(j.id) : null; }
  if (r.status === 401 || r.status === 403) {
    let body = '';
    try { body = (await r.text()).slice(0, 2000); } catch (e) {}
    noteRefusal(token, id ? 'with the client id' : 'without it', r.status, body);
    return null;
  }
  return undefined;
}

// Why sign-ins get turned away, in the log (pm2 logs hoq-pair): SoundCloud's answer
// (status and error text) and the sign-in's shape (length, how it starts), with a
// short hash to tell them apart. Never the sign-in itself, nor who sent it. Each
// sign-in once an hour, 20 lines an hour at most. (Dec 5: after the client_id fix
// most PCs were still refused, and nothing said why.)
const refused = new Set();
let refusedHour = 0;
function shapeOf(token) {
  const t = String(token || '');
  return t.length + ' chars, ' + (/^\d-\d+-\d+-/.test(t) ? 'n-n-n-…' : /^ey/.test(t) ? 'ey…' : 'starts ' + (/^[A-Za-z0-9]/.test(t) ? 'alnum' : 'other')) +
    (/%[0-9A-Fa-f]{2}/.test(t) ? ', %-encoded' : '') + (/\s/.test(t) ? ', has spaces' : '') + (/[^\x20-\x7e]/.test(t) ? ', non-ASCII' : '');
}
function noteRefusal(token, how, status, body) {
  const hour = Math.floor(Date.now() / 3600000);
  if (hour !== refusedHour) { refusedHour = hour; refused.clear(); }
  const h = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8);
  if (refused.has(h + how) || refused.size >= 20) return;
  refused.add(h + how);
  let why;
  try {
    const j = JSON.parse(body);
    why = [j.error, j.error_description, j.message, j.code, j.errors && JSON.stringify(j.errors).slice(0, 120)].filter((x) => x != null && x !== '').join(' | ');
  } catch (e) { why = /<html/i.test(body) ? 'an HTML page' + (/datadome|captcha/i.test(body) ? ' (a bot check)' : '') : body.replace(/\s+/g, ' ').slice(0, 100); }
  if (!status) console.log('relay: a sign-in not shaped like one, not asked [' + h + ', ' + shapeOf(token) + ']');
  else console.log('relay: SoundCloud refused a sign-in [' + h + ', ' + shapeOf(token) + '] ' + how + ': ' + status + ' ' + String(why || '(no text)').slice(0, 200));
}

async function whoIs(token) {
  // A local test run only (never on the server: it listens on 3097): any sign-in
  // is the same pretend account, and SoundCloud isn't asked.
  if (TEST_ANY && PORT !== 3097) return token ? 'test' : null;
  if (!TOKEN.test(token || '')) {
    // not shaped like a sign-in: never asked of SoundCloud (logged like a refusal)
    if (token) noteRefusal(token, 'by its shape', 0, '');
    return null;
  }
  const h = crypto.createHash('sha256').update(token).digest('hex');
  const c = owners.get(h);
  if (c && c.exp > Date.now()) return c.uid;
  // A flood of made-up tokens shouldn't turn into a flood of calls to SoundCloud.
  const now = Date.now();
  lookups = lookups.filter((t) => now - t < 60 * 1000);
  if (lookups.length >= 30) return null;
  lookups.push(now);
  let uid = null;
  try {
    const id = await scClientId(false);
    uid = await meId(token, id);
    if (uid === null && id) {
      // refused: the id may have changed since it was found
      const id2 = await scClientId(true);
      if (id2 && id2 !== id) uid = await meId(token, id2);
      // and as it was asked before, in case a sign-in only works that way
      if (uid === null) uid = await meId(token, '');
    }
    if (uid === undefined) return null;   // a SoundCloud hiccup: don't cache it
  } catch (e) { return null; }
  if (owners.size > 2000) owners.clear();
  owners.set(h, { uid, exp: now + (uid ? 30 : 1) * 60 * 1000 });
  if (uid) noteJwt(token);
  return uid;
}

// How long a JWT sign-in lasts (its iat/exp only, nothing else of it is read), in the
// log once a sign-in a day: whether a phone signed in from the PC (which gets no
// refresh token) can outlive it is the open question.
const jwtSeen = new Set();
let jwtDay = 0;
function noteJwt(token) {
  const p = String(token).split('.');
  if (p.length !== 3) return;
  const day = Math.floor(Date.now() / 86400000);
  if (day !== jwtDay) { jwtDay = day; jwtSeen.clear(); }
  const h = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8);
  if (jwtSeen.has(h) || jwtSeen.size >= 50) return;
  jwtSeen.add(h);
  try {
    const j = JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8'));
    const now = Date.now() / 1000, hrs = (s) => (s / 3600).toFixed(1) + ' h';
    const life = j && j.exp ? (j.iat ? 'lasts ' + hrs(j.exp - j.iat) + ', ' : '') + (j.exp > now ? hrs(j.exp - now) + ' left' : 'expired ' + hrs(now - j.exp) + ' ago') : 'no expiry in it';
    console.log('relay: a JWT sign-in accepted [' + h + ', ' + String(token).length + ' chars]: ' + life);
  } catch (e) {}
}

function cookieOf(header, name) {
  for (const part of String(header || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return '';
}

function slot(uid) {
  let s = slots.get(uid);
  if (!s) {
    if (slots.size > 500) slots.clear();
    // Random start, so a desktop still holding a version from before a restart
    // can't mistake the new state for the one it already has.
    s = { track: null, at: 0, v: crypto.randomInt(1e9), waiters: new Set() };
    slots.set(uid, s);
  }
  return s;
}

// The phone sees everything through the proxy's hostnames. Discord needs the
// real ones: soundcloud.com links, and artwork from SoundCloud's CDN.
function cleanTrack(d, proxyHost) {
  if (!d || typeof d !== 'object') d = {};
  const str = (v, n) => (typeof v === 'string' ? v : '').trim().slice(0, n);
  const num = (v) => (Number.isFinite(v) && v >= 0 && v < 86400 ? Math.round(v) : 0);
  const title = str(d.title, 200);
  const rp = d.rp && typeof d.rp === 'object' ? d.rp : {};
  if (!title || rp.on === false) return null;
  const page = (v) => {
    try {
      const u = new URL(str(v, 512));
      if (u.protocol !== 'https:' || (u.hostname !== 'soundcloud.com' && u.hostname !== proxyHost)) return '';
      return 'https://soundcloud.com' + u.pathname;
    } catch (e) { return ''; }
  };
  const art = (v) => {
    try {
      const u = new URL(str(v, 512));
      const m = u.hostname.match(/^(i[1-4])\.(.+)$/);
      if (u.protocol !== 'https:' || !m || (m[2] !== 'sndcdn.com' && m[2] !== proxyHost)) return '';
      return 'https://' + m[1] + '.sndcdn.com' + u.pathname;
    } catch (e) { return ''; }
  };
  return {
    title, artist: str(d.artist, 200),
    url: page(d.url), artistUrl: page(d.artistUrl), cover: art(d.cover),
    pos: num(d.pos), dur: num(d.dur), paused: d.paused === true,
    status: ['artist', 'song', 'app'].includes(rp.status) ? rp.status : 'artist',
    buttons: rp.buttons !== false, pauseHide: rp.pauseHide !== false,
  };
}

function npReport(req, res) {
  readBody(req, async (body) => {
    const uid = await whoIs(cookieOf(req.headers.cookie, 'oauth_token'));
    if (!uid) return send(res, 401, '{"error":"not signed in"}');
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    const s = slot(uid);
    s.track = cleanTrack(d, String(req.headers['x-hoq-host'] || 'sc.holdonquietly.com'));
    s.at = Date.now();
    s.v++;
    for (const wake of [...s.waiters]) wake();
    send(res, 200, '{"ok":true}');
  });
}

// GET /__hoq/np?v=<version it has>: answers at once if there's something newer,
// otherwise holds the request up to 25 s for the next report.
async function npListen(req, res) {
  const auth = String(req.headers.authorization || '');
  const tok = auth.startsWith('OAuth ') ? auth.slice(6) : '';
  const uid = await whoIs(tok);
  if (!uid) return send(res, 401, '{"error":"not signed in"}');
  noteLatest(uid, tok);   // the PC's sign-in, for phones that renew from it
  const s = slot(uid);
  const have = Number(new URL(req.url, 'http://x').searchParams.get('v'));
  const reply = () => {
    if (res.writableEnded) return;
    send(res, 200, JSON.stringify({ v: s.v, age: s.at ? Math.round((Date.now() - s.at) / 1000) : -1, track: s.track }));
  };
  if (have !== s.v) return reply();
  const done = () => { clearTimeout(timer); s.waiters.delete(done); reply(); };
  const timer = setTimeout(done, NP_WAIT_MS);
  s.waiters.add(done);
  // res, not req: since Node 16 a request's 'close' fires once its (empty) body
  // is read, which would end every long-poll immediately.
  res.on('close', () => { clearTimeout(timer); s.waiters.delete(done); });
}

// Phone listening stats -> the desktop app -> the person's holdonquietly account.
// The phone counts plays itself (same code as the app); every few minutes it
// sends its whole tally here, and the desktop app picks it up and saves it to the
// account as that phone's own entry, so nothing is counted twice.
// POST /__hoq/stats (phone, cookie)  ·  GET /__hoq/stats (desktop, OAuth header)
const STATS_MAX = 300 * 1024;
function statsReport(req, res) {
  let body = '', dead = false;
  req.on('data', (c) => { body += c; if (body.length > STATS_MAX && !dead) { dead = true; req.destroy(); } });
  req.on('end', () => dead || guard(res, async () => {
    const uid = await whoIs(cookieOf(req.headers.cookie, 'oauth_token'));
    if (!uid) return send(res, 401, '{"error":"not signed in"}');
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    if (!d || typeof d !== 'object' || typeof d.device !== 'string' || !/^[A-Za-z0-9]{4,40}$/.test(d.device)) return send(res, 400, '{"error":"bad stats"}');
    const s = slot(uid);
    s.stats = JSON.stringify(d);
    s.statsAt = Date.now();
    send(res, 200, '{"ok":true}');
  }));
}
async function statsCollect(req, res) {
  const auth = String(req.headers.authorization || '');
  const tok = auth.startsWith('OAuth ') ? auth.slice(6) : '';
  const uid = await whoIs(tok);
  if (!uid) return send(res, 401, '{"error":"not signed in"}');
  noteLatest(uid, tok);
  const s = slot(uid);
  send(res, 200, '{"at":' + (s.statsAt || 0) + ',"stats":' + (s.stats || 'null') + '}');
}

// ---------------------------------------------------------------------------
// The phone as a remote for the PC (the PC app's Settings → Phone → Phone remote,
// off by default). The other way round from /__hoq/np: the PC reports what it's
// playing, the phone site shows it and sends play / pause / next / previous /
// volume / seek, which the PC long-polls and runs. Same account on both ends (asked
// of SoundCloud, like the relay above), so nothing is paired.
//   POST /__hoq/pc       PC (OAuth header)  its state, on a change and every minute; {off:true} when switched off
//   GET  /__hoq/pc?v=    phone (cookie)     the PC's state: at once if newer than v, else waits up to 25 s
//   POST /__hoq/pc/cmd   phone (cookie)     {c}: a command
//   GET  /__hoq/pc/cmd?n= PC (OAuth header) commands after n: at once if any, else waits up to 25 s
// A command waits 15 s at most: a PC that turns up later doesn't play what you
// asked for long ago. The PC counts as gone 3 min after its last report.
const PC_CMD = /^(playpause|play|pause|next|prev|volup|voldown|vol:\d{1,3}|seek:\d{1,5})$/;
const PC_GONE = 3 * 60 * 1000, CMD_KEEP = 15 * 1000;
function pcOf(uid) {
  const s = slot(uid);
  if (!s.pcWait) Object.assign(s, { pc: null, pcAt: 0, pcV: crypto.randomInt(1e9), pcWait: new Set(), cmds: [], cmdN: crypto.randomInt(1e9), cmdWait: new Set(), cmdTimes: [] });
  return s;
}
const authToken = (req) => { const a = String(req.headers.authorization || ''); return a.startsWith('OAuth ') ? a.slice(6) : ''; };
function cleanPc(d, proxyHost) {
  const t = cleanTrack(Object.assign({}, d, { rp: {} }), proxyHost);
  if (!t) return null;
  const vol = Number.isFinite(d.vol) ? Math.max(0, Math.min(100, Math.round(d.vol))) : -1;
  return { title: t.title, artist: t.artist, url: t.url, cover: t.cover, pos: t.pos, dur: t.dur, paused: t.paused, vol };
}
// a long-poll: answer now when `ready()`, else on a wake or after 25 s
function holdUntil(res, waiters, ready, reply) {
  if (ready()) return reply();
  const done = () => { clearTimeout(timer); waiters.delete(done); reply(); };
  const timer = setTimeout(done, NP_WAIT_MS);
  waiters.add(done);
  res.on('close', () => { clearTimeout(timer); waiters.delete(done); });
}
function pcReport(req, res) {
  readBody(req, async (body) => {
    const uid = await whoIs(authToken(req));
    if (!uid) return send(res, 401, '{"error":"not signed in"}');
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    const s = pcOf(uid);
    s.pc = d && d.off ? null : Object.assign(cleanPc(d || {}, String(req.headers['x-hoq-host'] || 'sc.holdonquietly.com')) || { title: '' }, { on: true });
    s.pcAt = d && d.off ? 0 : Date.now();
    s.pcV++;
    for (const wake of [...s.pcWait]) wake();
    send(res, 200, '{"ok":true}');
  });
}
async function pcListen(req, res) {
  const uid = await whoIs(cookieOf(req.headers.cookie, 'oauth_token'));
  if (!uid) return send(res, 401, '{"error":"not signed in"}');
  const s = pcOf(uid);
  const have = Number(new URL(req.url, 'http://x').searchParams.get('v'));
  holdUntil(res, s.pcWait, () => have !== s.pcV, () => {
    if (res.writableEnded) return;
    const age = s.pcAt ? Date.now() - s.pcAt : -1;
    send(res, 200, JSON.stringify({ v: s.pcV, age: age < 0 ? -1 : Math.round(age / 1000), pc: s.pc && age >= 0 && age < PC_GONE ? s.pc : null }));
  });
}
function cmdSend(req, res) {
  readBody(req, async (body) => {
    const uid = await whoIs(cookieOf(req.headers.cookie, 'oauth_token'));
    if (!uid) return send(res, 401, '{"error":"not signed in"}');
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    const c = d && typeof d.c === 'string' ? d.c : '';
    if (!PC_CMD.test(c)) return send(res, 400, '{"error":"not a command"}');
    const s = pcOf(uid), now = Date.now();
    s.cmdTimes = s.cmdTimes.filter((t) => now - t < 5000);
    if (s.cmdTimes.length >= 15) return send(res, 429, '{"error":"slow down"}');
    s.cmdTimes.push(now);
    s.cmds = s.cmds.filter((x) => now - x.at < CMD_KEEP).slice(-19);
    s.cmds.push({ n: ++s.cmdN, c, at: now });
    for (const wake of [...s.cmdWait]) wake();
    send(res, 200, JSON.stringify({ ok: true, pc: !!(s.pc && now - s.pcAt < PC_GONE) }));
  });
}
async function cmdListen(req, res) {
  const uid = await whoIs(authToken(req));
  if (!uid) return send(res, 401, '{"error":"not signed in"}');
  const s = pcOf(uid);
  const have = Number(new URL(req.url, 'http://x').searchParams.get('n'));
  // a PC that's just started (or a server that has) gets nothing old, only the count
  const fresh = !Number.isFinite(have) || have < 0 || have > s.cmdN;
  const due = () => s.cmds.filter((x) => x.n > have && Date.now() - x.at < CMD_KEEP);
  holdUntil(res, s.cmdWait, () => fresh || due().length > 0, () => {
    if (res.writableEnded) return;
    send(res, 200, JSON.stringify({ n: s.cmdN, cmds: fresh ? [] : due().map((x) => x.c) }));
  });
}

// ---------------------------------------------------------------------------
// The phone's sign-in, as cookies this server sets. Safari caps a cookie a page
// writes from script (document.cookie) at 7 days, Home Screen web apps included,
// so a phone signed in by the page itself was signed out a week later. A cookie
// from a Set-Cookie header on the site's own address keeps its year.
// POST /__hoq/pair/login {o, s, h} -> 204 with the cookies. The login only
// passes through (the proxy carries it on every request anyway): nothing is
// kept and nothing is logged.
// ---------------------------------------------------------------------------
// A phone signed in from the PC renews its sign-in from that PC.
// SoundCloud's newer sign-ins (JWTs) last 24 h; SoundCloud renews them with a
// refresh cookie, and a phone signed in with the PC's code never gets that one
// (two devices sharing it would knock each other out: each renewal brings a new
// one). The PC's app renews its own, and sends it with every relay ask (/np,
// /stats): the newest one seen for each account is kept here, in memory only.
// A phone signed in with the PC's one-time code or link holds a renewal key (a
// cookie for /__hoq/pair only, HttpOnly: SoundCloud never sees it, the page can't
// read it) and trades it for that newest sign-in once its own is older.
//   - Keys are made only when a phone claims the PC's code or link, kept as
//     SHA-256 hashes with the SoundCloud account id (RENEW_FILE), and dropped
//     after 45 days unused, or when the phone signs out (forget).
//   - A sign-in is only handed out within its own account, only one that came
//     from a PC, and never one that's about to run out.
const RENEW_FILE = process.env.RENEW_FILE || pathMod.join(__dirname, 'renew-keys.json');
const RENEW_IDLE = 45 * 86400 * 1000;
const renewKeys = new Map();   // sha256(key) -> { uid, at, used }
const latest = new Map();      // uid -> { token, exp }: the PC's newest sign-in
const renewAsked = new Map();  // sha256(key) -> when it last asked
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function loadRenewKeys() {
  try {
    const o = JSON.parse(fs.readFileSync(RENEW_FILE, 'utf8'));
    for (const [h, v] of Object.entries(o || {})) if (/^[0-9a-f]{64}$/.test(h) && v && v.uid) renewKeys.set(h, { uid: String(v.uid), at: +v.at || 0, used: +v.used || 0 });
  } catch (e) { if (e.code !== 'ENOENT') console.log('renew: keys unreadable (' + (e.code || e.name) + ')'); }
}
let renewSaveTimer = null;
function saveRenewKeys() {
  clearTimeout(renewSaveTimer);
  renewSaveTimer = setTimeout(() => {
    try {
      const tmp = RENEW_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(renewKeys)), { mode: 0o600 });
      fs.renameSync(tmp, RENEW_FILE);
    } catch (e) { console.log('renew: keys not saved (' + (e.code || e.name) + ')'); }
  }, 300);
}
function pruneRenewKeys() {
  const now = Date.now();
  let n = 0;
  for (const [h, v] of renewKeys) if (now - v.used > RENEW_IDLE) { renewKeys.delete(h); n++; }
  if (n) saveRenewKeys();
}
loadRenewKeys();
pruneRenewKeys();
setInterval(pruneRenewKeys, 3600 * 1000).unref();
// A JWT sign-in's expiry (unix seconds), 0 for anything else. Only exp is read.
function jwtExp(token) {
  const p = String(token || '').split('.');
  if (p.length !== 3) return 0;
  try { return +JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')).exp || 0; } catch (e) { return 0; }
}
// A PC asked with this sign-in, and SoundCloud says it's uid's.
function noteLatest(uid, token) {
  const exp = jwtExp(token);
  if (!exp) return;   // an older kind of sign-in doesn't run out: nothing to renew
  const was = latest.get(uid);
  if (was && was.exp >= exp) return;
  if (latest.size > 5000) latest.clear();
  latest.set(uid, { token, exp });
}
// The phone claiming the PC's code: a renewal key for it, as a Set-Cookie (or '').
async function mintRenewKey(token) {
  if (!jwtExp(token)) return '';
  const uid = await whoIs(token);
  if (!uid) return '';
  noteLatest(uid, token);
  const key = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  renewKeys.set(sha(key), { uid, at: now, used: now });
  saveRenewKeys();
  console.log('renew: a phone signed in from its PC got a renewal key (' + renewKeys.size + ' kept)');
  return 'hoq_renew=' + key + '; Path=/__hoq/pair; Max-Age=' + YEAR + '; Secure; HttpOnly; SameSite=Lax';
}
// POST /__hoq/pair/renew {} -> { renewed, key }: the phone's own sign-in replaced
// with its PC's newer one (Set-Cookie oauth_token, host-only and a year, as
// loginCookies sets it). { forget: true }: the phone signed out; its key goes.
function renewRequest(req, res) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || '')) || (site && site !== 'same-origin')) {
    return send(res, 403, '{"error":"same-origin JSON only"}');
  }
  readBody(req, (body) => {
    let d;
    try { d = JSON.parse(body || '{}'); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    const key = cookieOf(req.headers.cookie, 'hoq_renew');
    const h = /^[A-Za-z0-9_-]{40,64}$/.test(key) ? sha(key) : '';
    const k = h ? renewKeys.get(h) : null;
    const head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
    if (d && d.forget === true) {
      if (k) { renewKeys.delete(h); saveRenewKeys(); console.log('renew: a phone signed out, its key is gone'); }
      res.writeHead(200, Object.assign(head, { 'Set-Cookie': 'hoq_renew=; Path=/__hoq/pair; Max-Age=0; Secure; HttpOnly; SameSite=Lax' }));
      return res.end('{"forgot":true}');
    }
    if (!k) return send(res, 200, '{"renewed":false,"key":false}');
    const now = Date.now();
    if (now - (renewAsked.get(h) || 0) < 20000) return send(res, 429, '{"error":"slow down"}');
    if (renewAsked.size > 5000) renewAsked.clear();
    renewAsked.set(h, now);
    if (now - k.used > 3600 * 1000) { k.used = now; saveRenewKeys(); }
    const best = latest.get(k.uid);
    const haveExp = jwtExp(cookieOf(req.headers.cookie, 'oauth_token'));
    // Nothing newer than the phone's own (or nothing from the PC since this server
    // started, or one that runs out within 2 minutes): keep what it has.
    if (!best || best.exp * 1000 < now + 120000 || (haveExp && best.exp <= haveExp + 60)) {
      return send(res, 200, JSON.stringify({ renewed: false, key: true, waiting: !best }));
    }
    console.log('renew: a phone got its PC\'s newer sign-in');
    res.writeHead(200, Object.assign(head, { 'Set-Cookie': 'oauth_token=' + best.token + '; Path=/; Max-Age=' + YEAR + '; Secure; SameSite=Lax' }));
    res.end('{"renewed":true,"key":true}');
  });
}

const HOST_OK = /^(?:[a-z0-9-]+\.)*holdonquietly\.com$/i;
const YEAR = 365 * 24 * 3600;
function loginCookies(req, res) {
  // Only the page itself: a form on another site can't send JSON, and the
  // browser marks a cross-site request (Sec-Fetch-Site), so nobody else can
  // push a login of theirs onto this phone.
  const site = String(req.headers['sec-fetch-site'] || '');
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || '')) || (site && site !== 'same-origin')) {
    return send(res, 403, '{"error":"same-origin JSON only"}');
  }
  readBody(req, (body) => {
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
    if (!d || typeof d !== 'object' || !safeText(d.o) || (d.s && !safeText(d.s))) return send(res, 400, '{"error":"bad payload"}');
    const host = typeof d.h === 'string' ? d.h : '';
    if (!HOST_OK.test(host)) return send(res, 400, '{"error":"bad host"}');
    const tail = '; Path=/; Max-Age=' + YEAR + '; Secure; SameSite=Lax';
    const dom = '; Domain=.' + host;
    // oauth_token host-only, as SoundCloud sets it; the other two on the domain,
    // as the page used to set them (the hint now lasts too: a session cookie
    // went when iOS closed the web app).
    const cookies = ['oauth_token=' + d.o + tail, 'soundcloud_session_hint=1' + tail + dom];
    if (d.s) cookies.push('sc_session=' + d.s + tail + dom);
    res.writeHead(204, { 'Set-Cookie': cookies, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
  });
}

http.createServer((req, res) => {
  req.answer = res;   // for readBody
  let path;
  try { path = new URL(req.url, 'http://x').pathname; } catch (e) { return send(res, 400, '{"error":"bad address"}'); }

  if (path === '/__hoq/pair/login') {
    if (req.method === 'POST') return loginCookies(req, res);
    return send(res, 405, '{"error":"POST only"}');
  }

  if (path === '/__hoq/pair/renew') {
    if (req.method === 'POST') return renewRequest(req, res);
    return send(res, 405, '{"error":"POST only"}');
  }

  if (path === '/__hoq/stats') {
    if (req.method === 'POST') return statsReport(req, res);
    if (req.method === 'GET') return void statsCollect(req, res).catch(() => send(res, 500, '{"error":"failed"}'));
  }

  if (path === '/__hoq/pc') {
    if (req.method === 'POST') return pcReport(req, res);
    if (req.method === 'GET') return void pcListen(req, res).catch(() => send(res, 500, '{"error":"failed"}'));
  }
  if (path === '/__hoq/pc/cmd') {
    if (req.method === 'POST') return cmdSend(req, res);
    if (req.method === 'GET') return void cmdListen(req, res).catch(() => send(res, 500, '{"error":"failed"}'));
  }

  if (path === '/__hoq/np') {
    if (req.method === 'POST') return npReport(req, res);
    if (req.method === 'GET') return void npListen(req, res).catch(() => send(res, 500, '{"error":"failed"}'));
  }

  // Create: POST /__hoq/pair {o, s} -> {id, expiresIn}
  if (req.method === 'POST' && path === '/__hoq/pair') {
    return readBody(req, (body) => {
      let d;
      try { d = JSON.parse(body); } catch (e) { return send(res, 400, '{"error":"bad json"}'); }
      if (!d || !safeText(d.o) || (d.s && !safeText(d.s))) return send(res, 400, '{"error":"bad payload"}');
      sweep();
      if (pending.size >= MAX_PENDING) return send(res, 429, '{"error":"too many pending links"}');
      const id = crypto.randomBytes(18).toString('base64url');   // 144 random bits
      pending.set(id, { o: d.o, s: d.s || '', exp: Date.now() + TTL_MS });
      console.log('pair: link created (' + pending.size + ' pending)');
      send(res, 200, JSON.stringify({ id, expiresIn: TTL_MS / 1000 }));
    });
  }

  const m = path.match(ID);
  if (m) {
    // Open: GET only serves the claiming page — it never uses the link up.
    if (req.method === 'GET') {
      const v = pending.get(m[1]);
      if (!v || v.exp <= Date.now()) return send(res, 410, PAGE.replace('Signing you in…</div>', DEAD + '</div>').replace(/<script>[\s\S]*<\/script>/, ''), 'text/html; charset=utf-8');
      return send(res, 200, PAGE, 'text/html; charset=utf-8');
    }
    // Claim: POST uses the link up, once.
    if (req.method === 'POST') {
      const v = pending.get(m[1]);
      pending.delete(m[1]);
      if (!v || v.exp <= Date.now()) { console.log('pair: dead link claimed'); return send(res, 410, '{"error":"expired"}'); }
      console.log('pair: link used');
      const frag = JSON.stringify({ frag: Buffer.from(JSON.stringify({ o: v.o, s: v.s })).toString('base64url') });
      // and a renewal key, so the phone can renew its sign-in from this PC (above)
      return void mintRenewKey(v.o).catch(() => '').then((cookie) => {
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
          cookie ? { 'Set-Cookie': cookie } : {}));
        res.end(frag);
      });
    }
  }

  send(res, 404, '{"error":"not found"}');
}).listen(PORT, '127.0.0.1', () => console.log('hoq-pair listening on 127.0.0.1:' + PORT));
