// holdonquietly friends-feed backend - zero dependencies (built-in http).
// Each app POSTs its now-playing to /presence; everyone reads /friends.
// The community feed lives at /feed (GET list, POST one item).
// Reached two ways: the old plain-http :8790 (installed apps up to v1.4.0) and
// https://sc.holdonquietly.com/__hoq/fb/* through nginx (v1.5.0+).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PORT = +process.env.PORT || 8790;   // PORT=18790 for a local test copy
const TTL = 5 * 60 * 1000; // a person drops off the feed after 5 min of silence
const presences = new Map(); // id -> {name, sc, title, artist, cover, url, pos, dur, paused, rate, ts}
// Track link + position let friends "listen along" (v1.6.25+). A soundcloud.com
// track link only (the app already drops secret links before sending).
const scUrl = (v) => { const t = url(v, 300); return /^https:\/\/(www\.|m\.)?soundcloud\.com\/[^/]+\/[^/?#]+/i.test(t) ? t : ''; };
// Someone's SoundCloud page. Profile and track links shown to everyone are
// SoundCloud's only: any https link let a post send readers to a look-alike site.
const scProfile = (v, n) => { const t = url(v, n || 300); return /^https:\/\/(www\.|m\.)?soundcloud\.com\/[^/?#]+/i.test(t) ? t : ''; };
// Cover art shown to everyone: SoundCloud's image servers only. Any https image let
// whoever posted it learn the address of everyone whose app (or invite page) showed it.
const scImg = (v) => { const t = url(v, 400); return /^https:\/\/[a-z0-9-]+\.sndcdn\.com\//i.test(t) ? t : ''; };
const num = (v, lo, hi, d) => { const n = typeof v === 'object' ? NaN : +v; return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

const FEED_FILE = path.join(__dirname, 'feed.json');
const FEED_MAX = 100;
let feed = [];
try { const f = JSON.parse(fs.readFileSync(FEED_FILE, 'utf8')); if (Array.isArray(f)) feed = f.slice(0, FEED_MAX); } catch (e) {}
let saveTimer = null;
function saveFeed() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = FEED_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(feed), (err) => { if (!err) fs.rename(tmp, FEED_FILE, () => {}); });
  }, 500);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
// Text from a stranger's message. Never an object: one that can't be turned into text
// ({"toString":1}) throws, and that took the whole server down, with every jam on it.
const s = (v, n) => (v == null || typeof v === 'object' ? '' : String(v)).slice(0, n);
// Links and images in the feed come from strangers: only plain https URLs get
// through (a javascript: or data: URL would run or hide things in every reader).
const url = (v, n) => { const t = s(v, n).trim(); return /^https:\/\/[^\s"'<>\\]+$/i.test(t) ? t : ''; };

// Per-address rate limits (nginx passes the real address).
function limiter(max, windowMs) {
  const seen = new Map(); // ip -> [timestamps]
  return (ip) => {
    const now = Date.now();
    const list = (seen.get(ip) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) { seen.set(ip, list); return false; }
    list.push(now); seen.set(ip, list);
    if (seen.size > 5000) seen.clear();
    return true;
  };
}
const allowPost = limiter(5, 60000);        // community feed posts
// An app reports every ~8 s while playing (more when skipping), and a few apps
// can share one address.
const allowPresence = limiter(60, 60000);

// Only nginx (on this box) may name the real address; direct :8790 callers get their own.
function clientIp(req) {
  const peer = String(req.socket.remoteAddress || '?');
  return /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(peer) ? String(req.headers['x-real-ip'] || peer) : peer;
}

// Presence is anyone's to post, so it's bounded: unlimited posts with made-up ids
// grew the map until the box ran out of memory, and every app downloads the whole
// list each poll. Stale entries now go every minute, not only when someone reads
// /friends, and new ids stop at a ceiling.
const MAX_PRESENCES = 2000;
function sweepPresences() {
  const now = Date.now();
  for (const [id, p] of presences) if (now - p.ts > TTL) presences.delete(id);
}
setInterval(sweepPresences, 60 * 1000).unref();

function readBody(req, max, cb) {
  let body = '', dead = false;
  req.on('data', (c) => { body += c; if (body.length > max && !dead) { dead = true; req.destroy(); } });
  // whatever a message sets off, only that request fails, never the server
  req.on('end', () => {
    if (dead) return;
    try { cb(body); } catch (e) {
      console.error('bad message on ' + String(req.url).split('?')[0].slice(0, 40) + ': ' + (e && e.message));
      try { if (!req.answer.headersSent) req.answer.writeHead(400); req.answer.end(); } catch (x) {}
    }
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ---- Jam --------------------------------------------------------------------
// A shared listening session, like Spotify's Jam. One person hosts: their app
// plays, and everyone who joins follows its track and position. Anyone in the jam
// can add songs to a shared queue, which the host's app plays in order as songs
// end. Joined with a 6-character code, or from the friends list (a host's
// presence carries it). Starting or joining hands out a key that every later
// call needs, so an id seen in the friends list can't act for that person.
const jams = new Map();                          // code -> jam
const MAX_JAMS = 300, MAX_MEMBERS = 50, MAX_QUEUE = 100, MAX_WAITERS = 120;
const JAM_HOST_IDLE = 10 * 60 * 1000;            // ends 10 min after the host's app was last heard
const JAM_GUEST_IDLE = 90 * 1000;                // a guest drops out 90 s after their app last checked in
const JAM_WAIT = 20 * 1000;                      // a state request waits this long for a change
// Reactions: a fixed few (no free text), shown to everyone for a moment, kept 12 s.
const JAM_REACTS = ['🔥', '❤️', '😂', '😮', '👏', '💀'];
const REACT_KEEP = 12 * 1000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I to misread
const jamCode = (v) => { const c = s(v, 12).trim().toUpperCase(); return /^[A-HJ-NP-Z2-9]{6}$/.test(c) ? c : ''; };
const allowJamStart = limiter(6, 10 * 60 * 1000);
const allowJamJoin = limiter(20, 60 * 1000);     // also what makes guessing codes hopeless
const allowJamWrite = limiter(120, 60 * 1000);

function newJamCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!jams.has(c)) return c;
  }
}
const newKey = () => crypto.randomBytes(18).toString('base64url');

// Invites: someone in a jam asks a friend who's on right now to come in. The friend's
// app collects them with the private key it sends along with its presence (ik), so
// an id seen in the friends list isn't enough to read anyone's invites. An invite
// carries the code, so it works even when the host keeps the jam off the friends list.
const invites = new Map();                       // presence id -> [{ code, from, sc, fromId, at }]
const INVITE_TTL = 15 * 60 * 1000, MAX_INVITES = 8;
const allowInvite = limiter(30, 10 * 60 * 1000);
const inviteKey = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v) ? v : '');
function liveInvites(id) {
  const now = Date.now();
  const list = (invites.get(id) || []).filter((iv) => now - iv.at < INVITE_TTL && jams.has(iv.code) && !jams.get(iv.code).members.has(id));
  if (list.length) invites.set(id, list); else invites.delete(id);
  return list;
}
setInterval(() => { for (const id of [...invites.keys()]) liveInvites(id); }, 60 * 1000).unref();
function jamTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const u = scUrl(t.url), title = s(t.title, 200).trim();
  return u && title ? { url: u, title, artist: s(t.artist, 120), cover: scImg(t.cover), dur: num(t.dur, 0, 86400, 0) } : null;
}
// Something everyone should see changed: wake every waiting state request.
function jamTouch(j) {
  j.v++;
  for (const wake of [...j.waiters]) wake();
}
function jamView(j) {
  const now = Date.now();
  const host = j.members.get(j.host);
  return {
    code: j.code, v: j.v, host: j.host, hostAge: host ? now - host.ts : 0,
    // aux: their app can take the jam over (Pass the aux, apps from 1.6.54)
    members: [...j.members].map(([id, m]) => ({ id, name: m.name, sc: m.sc, host: id === j.host, aux: !!m.aux })),
    queue: j.queue.map((q) => ({ qid: q.qid, url: q.url, title: q.title, artist: q.artist, cover: q.cover, dur: q.dur, by: q.by, byId: q.byId })),
    // age: how long ago the host's app sampled pos, so a guest adds that on
    now: j.now ? Object.assign({}, j.now.t, { pos: j.now.pos, paused: j.now.paused, rate: j.now.rate, age: now - j.now.at }) : null,
    // the last few seconds of reactions; n only grows, so an app shows each one once
    reacts: j.reacts.filter((r) => now - r.at < REACT_KEEP).map((r) => ({ n: r.n, by: r.by, byId: r.byId, e: r.e, age: now - r.at })),
    // votes to skip the song that's on (members still in the jam); the host's app skips
    // at `need`. on: the host's app can (apps before 1.6.50 don't).
    skip: j.now ? {
      votes: j.skipFor === j.now.t.url ? [...j.skips].filter((id) => j.members.has(id)) : [],
      need: Math.max(1, Math.ceil(j.members.size / 2)),
      on: j.caps.indexOf('skip') !== -1,
    } : null,
  };
}
function jamEnd(code) {
  const j = jams.get(code);
  if (!j) return;
  jams.delete(code);
  j.ended = true;
  for (const wake of [...j.waiters]) wake();
}
function sweepJams() {
  const now = Date.now();
  for (const [code, j] of jams) {
    const host = j.members.get(j.host);
    if (!host || now - host.ts > JAM_HOST_IDLE) { jamEnd(code); continue; }
    let gone = false;
    for (const [id, m] of j.members) if (id !== j.host && now - m.ts > JAM_GUEST_IDLE) { j.members.delete(id); gone = true; }
    if (gone) jamTouch(j);
  }
}
setInterval(sweepJams, 30 * 1000).unref();

// The caller is in this jam ({ j, m, id }), or the error has been sent (null).
function jamMember(res, d) {
  const j = jams.get(jamCode(d.code));
  if (!j) { send(res, 404, { error: 'no jam', ended: true }); return null; }
  const id = s(d.id, 64), m = j.members.get(id);
  if (!m || typeof d.key !== 'string' || d.key !== m.key) { send(res, 403, { error: 'not in this jam' }); return null; }
  m.ts = Date.now();
  return { j, m, id };
}

function jamRoute(req, res, ip) {
  let u;
  try { u = new URL(req.url, 'http://jam'); } catch (e) { return send(res, 400, { error: 'bad url' }); }
  // GET /jam/state?code&id&key&v: answers at once if the jam moved past v,
  // otherwise holds the request until it does (or 20 s pass).
  if (req.method === 'GET' && u.pathname === '/jam/state') {
    const q = Object.fromEntries(u.searchParams);
    const c = jamMember(res, q);
    if (!c) return;
    const reply = () => {
      if (res.writableEnded) return;
      c.m.ts = Date.now();
      if (c.j.ended) send(res, 404, { error: 'ended', ended: true }); else send(res, 200, jamView(c.j));
    };
    if (String(c.j.v) !== q.v || c.j.waiters.size >= MAX_WAITERS) return reply();
    const done = () => { clearTimeout(timer); c.j.waiters.delete(done); reply(); };
    const timer = setTimeout(done, JAM_WAIT);
    c.j.waiters.add(done);
    res.on('close', () => { clearTimeout(timer); c.j.waiters.delete(done); });
    return;
  }
  // GET /jam/peek?code: what the invite page shows (whose jam, how many are in,
  // what's on). Anyone with the code can join anyway; counted like joins, so it's
  // no way to guess codes either.
  if (req.method === 'GET' && u.pathname === '/jam/peek') {
    if (!allowJamJoin(ip)) return send(res, 429, { error: 'slow down' });
    const j = jams.get(jamCode(u.searchParams.get('code')));
    if (!j) return send(res, 404, { error: 'no jam', ended: true });
    const host = j.members.get(j.host);
    return send(res, 200, { code: j.code, host: host ? host.name : 'Someone', members: j.members.size,
      now: j.now ? { title: j.now.t.title, artist: j.now.t.artist, cover: j.now.t.cover } : null });
  }
  if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
  const op = u.pathname.slice('/jam/'.length);
  if (op === 'start' && !allowJamStart(ip)) return send(res, 429, { error: 'slow down' });
  if (op === 'join' && !allowJamJoin(ip)) return send(res, 429, { error: 'slow down' });
  if (!allowJamWrite(ip)) return send(res, 429, { error: 'slow down' });
  readBody(req, 6000, (body) => {
    let d;
    try { d = JSON.parse(body); } catch (e) { return send(res, 400, { error: 'bad json' }); }
    if (!d || typeof d !== 'object') return send(res, 400, { error: 'bad json' });
    const id = s(d.id, 64), name = s(d.name, 60).trim() || 'Someone', sc = scProfile(d.sc, 200);
    const aux = Array.isArray(d.caps) && d.caps.indexOf('aux') !== -1;

    if (op === 'start') {
      if (!id) return send(res, 400, { error: 'no id' });
      for (const [code, j] of jams) if (j.host === id) jamEnd(code);   // one jam per host
      if (jams.size >= MAX_JAMS) sweepJams();
      if (jams.size >= MAX_JAMS) return send(res, 503, { error: 'full' });
      const code = newJamCode(), key = newKey();
      const j = { code, host: id, v: 1, qn: 0, queue: [], now: null, waiters: new Set(),
        reacts: [], rn: 0, skips: new Set(), skipFor: '', caps: [],
        members: new Map([[id, { name, sc, key, aux, ts: Date.now() }]]) };
      jams.set(code, j);
      return send(res, 200, { code, key, state: jamView(j) });
    }

    if (op === 'invites') {
      // { id, ik }: the jams friends have invited this app to, newest first. A wrong
      // or missing key gets the same empty answer as having none.
      const p = presences.get(id), ik = inviteKey(d.ik);
      if (!id || !ik || !p || p.ik !== ik) return send(res, 200, { invites: [] });
      return send(res, 200, { invites: liveInvites(id).map((iv) => ({ code: iv.code, from: iv.from, sc: iv.sc, at: iv.at })).reverse() });
    }

    if (op === 'join') {
      const j = jams.get(jamCode(d.code));
      if (!j || !id) return send(res, 404, { error: 'no jam' });
      // Everyone in a jam sees its members' ids (and a host's is on the friends list),
      // so a join under an id that's already in took that person's place: the host's
      // too, and with it the jam. An id that's in rejoins only with its own key; one
      // that lost it gets back in once it has dropped out (JAM_GUEST_IDLE).
      const was = j.members.get(id);
      if (was) {
        if (typeof d.key !== 'string' || d.key !== was.key) return send(res, 409, { error: 'already in' });
        was.ts = Date.now();
        was.aux = aux;
        return send(res, 200, { code: j.code, key: was.key, state: jamView(j) });
      }
      if (j.members.size >= MAX_MEMBERS) return send(res, 409, { error: 'full' });
      const key = newKey();
      j.members.set(id, { name, sc, key, aux, ts: Date.now() });
      jamTouch(j);
      return send(res, 200, { code: j.code, key, state: jamView(j) });
    }

    const c = jamMember(res, d);
    if (!c) return;
    const { j, m } = c, isHost = c.id === j.host;

    if (op === 'add') {
      const t = jamTrack(d.track);
      if (!t) return send(res, 400, { error: 'not a track' });
      if (j.queue.length >= MAX_QUEUE) return send(res, 409, { error: 'queue full' });
      j.queue.push(Object.assign(t, { qid: ++j.qn, by: m.name, byId: c.id }));
      jamTouch(j);
      return send(res, 200, jamView(j));
    }
    if (op === 'remove') {
      const i = j.queue.findIndex((q) => q.qid === num(d.qid, 0, 1e9, -1));
      if (i >= 0) {
        if (!isHost && j.queue[i].byId !== c.id) return send(res, 403, { error: 'not yours' });
        j.queue.splice(i, 1);
        jamTouch(j);
      }
      return send(res, 200, jamView(j));
    }
    if (op === 'now') {
      // The host's app says what it's playing. Guests are only woken for what they
      // must act on (another song, play/pause, a seek), not every position report.
      if (!isHost) return send(res, 403, { error: 'host only' });
      let moved = false;
      if (d.qid != null) {
        const i = j.queue.findIndex((q) => q.qid === num(d.qid, 0, 1e9, -1));
        if (i >= 0) { j.queue.splice(i, 1); moved = true; }   // the host started this queued song
      }
      const t = jamTrack(d.now), at = Date.now();
      const next = t ? { t, pos: num(d.now.pos, 0, 86400, 0), paused: d.now.paused === true, rate: num(d.now.rate, 0.5, 1.5, 1), at } : null;
      const was = j.now;
      if (!was || !next) moved = moved || was !== next;
      else {
        const expect = was.paused ? was.pos : was.pos + (at - was.at) / 1000 * was.rate;
        if (was.t.url !== next.t.url || was.paused !== next.paused || was.rate !== next.rate || Math.abs(next.pos - expect) > 4) moved = true;
      }
      // another song (or none): skip votes were for the one before
      if (!next || !was || was.t.url !== next.t.url) { j.skips = new Set(); j.skipFor = next ? next.t.url : ''; }
      // what the host's app can do with the room's votes (apps from 1.6.50 send caps)
      if (Array.isArray(d.caps)) j.caps = d.caps.filter((x) => x === 'skip' || x === 'react').slice(0, 4);
      j.now = next;
      if (moved) jamTouch(j);
      return send(res, 200, { ok: true, v: j.v });
    }
    if (op === 'react') {
      // { e }: a quick reaction everyone in the jam sees float by for a moment
      const e = typeof d.e === 'string' && JAM_REACTS.indexOf(d.e) !== -1 ? d.e : '';
      if (!e) return send(res, 400, { error: 'not a reaction' });
      const at = Date.now();
      if (at - (m.reactAt || 0) < 600) return send(res, 429, { error: 'slow down' });
      m.reactAt = at;
      j.reacts = j.reacts.filter((r) => at - r.at < REACT_KEEP).slice(-15);
      j.reacts.push({ n: ++j.rn, by: m.name, byId: c.id, e, at });
      jamTouch(j);
      return send(res, 200, { ok: true });
    }
    if (op === 'skip') {
      // { on }: vote to skip the song that's on (on: false takes it back). The host's
      // app skips once half the jam agrees (skip.need in the state).
      if (!j.now) return send(res, 409, { error: 'nothing playing' });
      if (j.skipFor !== j.now.t.url) { j.skips = new Set(); j.skipFor = j.now.t.url; }
      if (d.on === false) j.skips.delete(c.id); else j.skips.add(c.id);
      jamTouch(j);
      return send(res, 200, jamView(j));
    }
    if (op === 'invite') {
      // anyone in the jam can ask a friend who's on now
      const to = s(d.to, 64);
      if (!to || to === c.id || !presences.has(to)) return send(res, 404, { error: 'not on' });
      if (j.members.has(to)) return send(res, 200, { ok: true, already: true });
      if (!allowInvite(ip)) return send(res, 429, { error: 'slow down' });
      const list = liveInvites(to).filter((iv) => iv.code !== j.code);
      list.push({ code: j.code, from: m.name, sc: m.sc, fromId: c.id, at: Date.now() });
      invites.set(to, list.slice(-MAX_INVITES));
      return send(res, 200, { ok: true });
    }
    if (op === 'pass') {
      // { to }: the host hands the jam to someone in it, whose app then plays for
      // everyone; the old host stays in as a guest. Only to an app that said it can.
      if (!isHost) return send(res, 403, { error: 'host only' });
      const to = s(d.to, 64), tm = j.members.get(to);
      if (!tm || to === c.id) return send(res, 404, { error: 'not in this jam' });
      if (!tm.aux) return send(res, 409, { error: 'can\'t host' });
      j.host = to;
      tm.ts = Date.now();   // its idle clock starts now, not from its last check-in
      j.skips = new Set(); j.caps = [];   // the new host's app says what it can with its first report
      jamTouch(j);
      return send(res, 200, jamView(j));
    }
    if (op === 'leave' || op === 'end') {
      if (isHost) { jamEnd(j.code); return send(res, 200, { ok: true, ended: true }); }
      if (op === 'end') return send(res, 403, { error: 'host only' });
      j.members.delete(c.id);
      jamTouch(j);
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'unknown' });
  });
}

const server = http.createServer((req, res) => {
  cors(res);
  req.answer = res;   // for readBody
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.url.startsWith('/jam/')) return jamRoute(req, res, clientIp(req));

  if (req.method === 'POST' && req.url === '/presence') {
    if (!allowPresence(clientIp(req))) { res.writeHead(429); return res.end('slow down'); }
    readBody(req, 6000, (body) => {
      let code = 200;
      try {
        const d = JSON.parse(body);
        if (d && d.id) {
          const id = s(d.id, 64);
          // A presence id is public (the friends list shows it), so an entry made
          // with a private key (ik, apps from 1.6.46) only takes changes carrying
          // that key: nobody else can overwrite a friend's entry, or point it at
          // their own key to collect that friend's jam invites. Older apps send
          // no key and work as before. A key-less change is answered the same way.
          const was = presences.get(id), ik = inviteKey(d.ik);
          const owned = !was || !was.ik || was.ik === ik || Date.now() - was.ts > TTL;   // a lapsed entry is anyone's
          if (!owned) {
            // not theirs: leave it be
          } else if (!d.title) {
            presences.delete(id); // stopped playing
          } else {
            if (!presences.has(id) && presences.size >= MAX_PRESENCES) sweepPresences();
            if (!presences.has(id) && presences.size >= MAX_PRESENCES) code = 503;   // full: known ids still update
            else presences.set(id, {
              name: s(d.name, 60), sc: scProfile(d.sc, 200),
              title: s(d.title, 200), artist: s(d.artist, 120),
              cover: scImg(d.cover), url: scUrl(d.url),
              pos: num(d.pos, 0, 86400, 0), dur: num(d.dur, 0, 86400, 0), paused: d.paused === true, rate: num(d.rate, 0.5, 1.5, 1),
              jam: jamCode(d.jam),   // the jam this person hosts, so friends can join from the list
              ik,   // private: what this app shows to collect its jam invites (never listed)
              ts: Date.now(),
            });
          }
        }
      } catch (e) {}
      res.writeHead(code); res.end(code === 200 ? 'ok' : 'full');
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/friends') {
    const now = Date.now();
    const list = [];
    for (const [id, p] of presences) {
      if (now - p.ts > TTL) { presences.delete(id); continue; }
      const jam = p.jam && jams.has(p.jam) && jams.get(p.jam).host === id ? p.jam : '';   // only a live jam they host
      list.push({ id, name: p.name, sc: p.sc, title: p.title, artist: p.artist, cover: p.cover,
        url: p.url, pos: p.pos, dur: p.dur, paused: p.paused, rate: p.rate, jam, age: now - p.ts });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  if (req.method === 'GET' && req.url === '/feed') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(feed));
    return;
  }

  if (req.method === 'POST' && req.url === '/feed') {
    const ip = clientIp(req);
    readBody(req, 8000, (body) => {
      let d;
      try { d = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('bad json'); }
      const text = s(d && d.text, 500).trim();
      const t = d && d.track && typeof d.track === 'object' ? d.track : null;
      const track = t && t.title ? { title: s(t.title, 200), artist: s(t.artist, 120), cover: scImg(t.cover), url: scUrl(t.url) } : null;
      if (!d || !d.id || (!text && !track)) { res.writeHead(400); return res.end('empty'); }
      if (!allowPost(ip)) { res.writeHead(429); return res.end('slow down'); }
      feed.unshift({
        id: s(d.id, 64), name: s(d.name, 60) || 'Someone', avatar: url(d.avatar, 400),
        url: scProfile(d.url), text, track, ts: Date.now(),
      });
      if (feed.length > FEED_MAX) feed.length = FEED_MAX;
      saveFeed();
      res.writeHead(200); res.end('ok');
    });
    return;
  }

  if (req.url === '/' || req.url === '/health') { res.writeHead(200); return res.end('holdonquietly friends backend ok'); }
  res.writeHead(404); res.end();
});
server.listen(PORT, () => console.log('holdonquietly friends backend listening on :' + PORT));
