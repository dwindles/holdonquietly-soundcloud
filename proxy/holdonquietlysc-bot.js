// The holdonquietlySC Discord bot (pm2 app "holdonquietlysc-bot",
// /opt/holdonquietlysc-bot/bot.js). Not the website's bot, which is called holdonquietly.
// Brings the app's friends list, jams and feed into the Discord server. It only
// reads what the friends server already shows every app (GET /friends, /feed and
// /jam/peek); it stores nothing. No dependencies: Node 22+ has fetch and WebSocket.
//
//   /listening   who's playing what right now
//   /np [who]    a song card: yours, or someone else's
//   /jams        jams you can join right now
//   /feed        the latest posts from the app's feed
//   /app         download link and what's new
//
// Settings (environment, or .env next to this file, chmod 600):
//   DISCORD_TOKEN  the bot's token (Discord developer portal > holdonquietlySC > Bot).
//                  Without one it says so in the log and waits.
//   GUILD_ID       the one server its commands are for (if it's only in another one, that)
'use strict';
const fs = require('fs');
const path = require('path');

try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch (e) {}

const TOKEN = process.env.DISCORD_TOKEN || '';
const APP_ID = '1523891530417442916';   // holdonquietlySC; a token for any other bot is refused
const GUILD = process.env.GUILD_ID || '795316631655546900';
const API = process.env.DISCORD_API || 'https://discord.com/api/v10';
const GATEWAY = process.env.DISCORD_GATEWAY || 'wss://gateway.discord.gg';
const FRIENDS = process.env.FRIENDS_API || 'http://127.0.0.1:8790';
const REPO = 'dwindles/holdonquietly-soundcloud';
const RELEASES = 'https://github.com/' + REPO + '/releases/latest';
const JAM_LINK = 'https://sc.holdonquietly.com/jam/';
const COLOR = 0x86BCDD;
const ONLY_YOU = 64;   // a reply only the person who asked can see

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- text ---------------------------------------------------------------------
// Names, titles and posts are typed by strangers. Shown as plain text: no fake
// links, no headings, and (allowed_mentions in answer()) nobody gets pinged.
const cut = (v, n) => { const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
const md = (v, n) => cut(v, n || 100).replace(/([\\*_~`|>\[\]()#<:@-])/g, '\\$1');
const href = (u) => String(u).replace(/\(/g, '%28').replace(/\)/g, '%29');
const link = (text, u) => (u ? '[' + text + '](' + href(u) + ')' : text);
const clock = (sec) => { const t = Math.max(0, Math.floor(sec)), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, '0'); return h ? h + ':' + String(m).padStart(2, '0') + ':' + s : m + ':' + s; };
// Discord takes 4096 characters: as many whole entries as fit, never half a link.
const fit = (entries) => { let t = ''; for (const e of entries) { if (t.length + e.length > 4000) break; t += (t && '\n\n') + e; } return t; };
const nameOf = (p) => cut(p.name, 40) || 'Someone';

// ---- what the app's servers know ------------------------------------------------
// Each answer is kept for a moment, so a burst of commands is one request.
function kept(ms, load) {
  const have = new Map();   // key -> { at, value }
  return async (key = '') => {
    const c = have.get(key);
    if (c && Date.now() - c.at < ms) return c.value;
    const value = await load(key);
    if (have.size > 200) have.clear();
    have.set(key, { at: Date.now(), value });
    return value;
  };
}
async function getJson(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(2000), headers: { 'User-Agent': 'discord-bot', Accept: 'application/json' } });
  if (!r.ok) throw new Error(r.status + ' from ' + u.split('?')[0]);
  return r.json();
}
// Playing first, then paused; the freshest on top.
const people = kept(3000, async () => (await getJson(FRIENDS + '/friends')).filter((p) => p && p.title)
  .sort((a, b) => (a.paused ? 1 : 0) - (b.paused ? 1 : 0) || a.age - b.age));
const feed = kept(10000, () => getJson(FRIENDS + '/feed'));
// The friends server lets one address look at 20 codes a minute (so nobody can guess them).
const jamSize = kept(20000, (code) => getJson(FRIENDS + '/jam/peek?code=' + code).then((j) => j.members, () => 0));
const release = kept(30 * 60 * 1000, async () => {
  const r = await getJson('https://api.github.com/repos/' + REPO + '/releases/latest');
  const exe = (r.assets || []).find((a) => /\.exe$/i.test(a.name));
  return { tag: r.tag_name, notes: String(r.body || ''), url: r.html_url, exe: exe && exe.browser_download_url, mb: exe && Math.round(exe.size / 1048576), at: Date.parse(r.published_at) };
});

const nowAt = (p) => Math.min(p.dur || Infinity, p.pos + (p.paused ? 0 : (p.age / 1000) * (p.rate || 1)));
const songOf = (p, n) => link(md(p.title, n), p.url) + (p.artist ? ' by ' + md(p.artist, 60) : '');

// ---- commands -------------------------------------------------------------------
const button = (label, url) => ({ type: 2, style: 5, label: cut(label, 80), url });
const rows = (buttons) => (buttons.length ? [{ type: 1, components: buttons.slice(0, 5) }] : []);
const quiet = (content) => ({ content, flags: ONLY_YOU });
const GET_APP = 'People using holdonquietlySC show up here while a song is on. `/app` has the download.';

const COMMANDS = {
  listening: {
    description: 'Who’s playing what right now',
    async run() {
      const all = await people();
      if (!all.length) return quiet('Nobody’s playing anything right now.\n' + GET_APP);
      const lines = all.slice(0, 12).map((p) => '**' + md(nameOf(p), 40) + '**' + (p.paused ? ' (paused)' : '') + '\n' + songOf(p, 90));
      if (all.length > 12) lines.push('and ' + (all.length - 12) + ' more');
      return {
        embeds: [{ color: COLOR, title: 'Playing on holdonquietlySC', description: fit(lines) }],
        components: rows(all.filter((p) => p.jam).map((p) => button('Join ' + nameOf(p) + '’s jam', JAM_LINK + p.jam))),
      };
    },
  },

  np: {
    description: 'A card for the song you’re playing, or someone else is',
    options: [{ type: 3, name: 'who', description: 'Whose song (leave empty for yours)', autocomplete: true, max_length: 100 }],
    async choices(typed) {
      const t = typed.toLowerCase();
      return (await people()).filter((p) => (nameOf(p) + ' ' + p.title).toLowerCase().includes(t)).slice(0, 25)
        .map((p) => ({ name: cut(nameOf(p) + ': ' + p.title, 100), value: p.id }));
    },
    async run(it, opts) {
      const all = await people();
      const u = (it.member && it.member.user) || it.user || {};
      // The app calls you what you typed in its settings, or your Discord name.
      const mine = [it.member && it.member.nick, u.global_name, u.username].filter(Boolean).map((n) => n.toLowerCase());
      const want = String(opts.who || '').trim().toLowerCase();
      const named = (test) => all.find((p) => test(nameOf(p).toLowerCase()));
      const p = want
        ? all.find((x) => x.id === opts.who) || named((n) => n === want) || named((n) => n.includes(want))
        : named((n) => mine.includes(n));
      if (!p && want) return quiet('They’re not playing anything right now. `/listening` shows who is.');
      if (!p) return quiet(all.length
        ? 'I can’t find you in the app’s friends list. Pick a name in `who`, or make your name in the app’s settings match your Discord name.'
        : 'Nobody’s playing anything right now.\n' + GET_APP);
      const facts = [
        p.dur ? clock(nowAt(p)) + ' of ' + clock(p.dur) : '',
        p.paused ? 'paused' : '',
        Math.abs((p.rate || 1) - 1) > 0.01 ? +p.rate.toFixed(2) + '× speed' : '',
      ].filter(Boolean).join(' · ');
      return {
        embeds: [Object.assign({
          color: COLOR,
          author: Object.assign({ name: nameOf(p) + (p.paused ? ' has this on' : ' is playing') }, p.sc ? { url: p.sc } : {}),
          title: md(p.title, 120),
          description: [p.artist ? md(p.artist, 100) : '', facts].filter(Boolean).join('\n') || undefined,
        }, p.url ? { url: p.url } : {}, p.cover ? { thumbnail: { url: p.cover } } : {})],
        components: rows([].concat(p.url ? button('Open on SoundCloud', p.url) : [], p.jam ? button('Join the jam', JAM_LINK + p.jam) : [])),
      };
    },
  },

  jams: {
    description: 'Jams you can join right now',
    async run() {
      const on = (await people()).filter((p) => p.jam).slice(0, 5);
      if (!on.length) return quiet('No jams on right now. Start one in the app and it shows up here.');
      const size = await Promise.all(on.map((p) => jamSize(p.jam)));
      return {
        embeds: [{
          color: COLOR, title: on.length === 1 ? 'A jam is on' : on.length + ' jams are on',
          description: fit(on.map((p, i) => '**' + md(nameOf(p), 40) + '’s jam**' + (size[i] ? ' · ' + size[i] + (size[i] === 1 ? ' person' : ' people') + ' in it' : '')
            + '\n' + songOf(p, 90) + '\nCode `' + p.jam + '`')),
        }],
        components: rows(on.map((p) => button('Join ' + nameOf(p), JAM_LINK + p.jam))),
      };
    },
  },

  feed: {
    description: 'The latest posts from the app’s feed',
    async run() {
      const posts = (await feed()).slice(0, 5);
      if (!posts.length) return quiet('Nothing on the feed yet. Post something from the app and it shows up here.');
      return {
        embeds: [{
          color: COLOR, title: 'Latest on the holdonquietlySC feed',
          description: fit(posts.map((f) => '**' + link(md(nameOf(f), 40), f.url) + '** <t:' + Math.floor(f.ts / 1000) + ':R>'
            + (f.text ? '\n' + md(f.text, 280) : '') + (f.track ? '\n' + songOf(f.track, 90) : ''))),
        }],
      };
    },
  },

  app: {
    description: 'Get holdonquietlySC, and what’s new in it',
    async run() {
      let r = null;
      try { r = await release(); } catch (e) { log('release:', e.message); }
      if (!r) return { content: 'Get holdonquietlySC here: ' + RELEASES };
      // whole lines only, up to about 900 characters
      let notes = '';
      for (const l of r.notes.split(/\r?\n/)) { if ((notes + l).length > 900) { notes += '…'; break; } notes += l + '\n'; }
      return {
        embeds: [{ color: COLOR, title: 'holdonquietlySC ' + r.tag, url: r.url, description: 'SoundCloud for Windows. One file, updates itself.\n\n' + notes.trim(), timestamp: new Date(r.at).toISOString() }],
        components: rows([button(r.exe ? 'Download (' + r.mb + ' MB)' : 'Download', r.exe || r.url)]),
      };
    },
  },
};

// ---- Discord: requests ------------------------------------------------------------
async function rest(method, route, body, tries = 0) {
  const r = await fetch(API + route, {
    method, signal: AbortSignal.timeout(15000), body: body && JSON.stringify(body),
    headers: { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://github.com/discord/discord-api-docs, 1.0)' },
  });
  if (r.status === 429 && tries < 4) {
    const j = await r.json().catch(() => ({}));
    await sleep(Math.min(60, j.retry_after || 1) * 1000 + 100);
    return rest(method, route, body, tries + 1);
  }
  // the route without an interaction's own key, which would otherwise land in the log
  if (!r.ok) throw new Error(method + ' ' + route.replace(/(\/interactions\/\d+)\/.*/, '$1') + ' answered ' + r.status + ' ' + (await r.text()).slice(0, 300));
  return r.status === 204 ? null : r.json().catch(() => null);
}

async function registerCommands(appId, guild) {
  const list = Object.entries(COMMANDS).map(([name, c]) => ({ name, type: 1, description: c.description, options: c.options || [] }));
  try {
    await rest('PUT', '/applications/' + appId + '/guilds/' + guild + '/commands', list);
    log('commands ready:', list.map((c) => '/' + c.name).join(' '));
  } catch (e) {
    log('commands NOT set:', e.message);
    if (/ 40[34] /.test(e.message)) log('the bot needs adding to the server again: https://discord.com/oauth2/authorize?client_id=' + appId + '&scope=bot+applications.commands&permissions=0');
  }
}

async function onInteraction(it) {
  const cmd = COMMANDS[it.data && it.data.name];
  if (!cmd || (it.type !== 2 && it.type !== 4)) return;
  const given = it.data.options || [];
  const reply = (type, data) => rest('POST', '/interactions/' + it.id + '/' + it.token + '/callback', { type, data });
  try {
    if (it.type === 4) {
      const typed = given.find((o) => o.focused);
      return await reply(8, { choices: await cmd.choices(String((typed && typed.value) || '')).catch(() => []) });
    }
    let answer;
    try { answer = await cmd.run(it, Object.fromEntries(given.map((o) => [o.name, o.value]))); } catch (e) {
      log('/' + it.data.name + ':', e.message);
      answer = quiet('The app’s server didn’t answer. Try again in a minute.');
    }
    await reply(4, Object.assign({ allowed_mentions: { parse: [] } }, answer));
  } catch (e) { log('answering /' + it.data.name + ':', e.message); }
}

// ---- Discord: the live connection ---------------------------------------------------
// Closed for good: a wrong token (4004) or settings Discord won't take. Trying again
// can't help, and a loop of failed sign-ins makes Discord reset the token.
const FATAL = { 4004: 'Discord refused the token. Set a new one.', 4010: 'bad shard', 4011: 'needs sharding', 4012: 'old API version', 4013: 'bad intents', 4014: 'intents not allowed' };
let ws = null, seq = null, session = null, resumeAt = '', fails = 0, status = 'Type /listening';

const presence = () => ({ since: null, afk: false, status: 'online', activities: [{ name: 'Custom Status', type: 4, state: status }] });

function connect() {
  const me = ws = new WebSocket((session && resumeAt ? resumeAt : GATEWAY) + '/?v=10&encoding=json');
  let beat = null, first = null, acked = true;
  const tell = (o) => { if (me.readyState === 1) me.send(JSON.stringify(o)); };
  // Leaves this connection and opens the next, without waiting for the other end to
  // agree: on a dead line that answer never comes.
  const next = (why, wait) => {
    if (ws !== me) return;
    ws = null;
    clearInterval(beat); clearTimeout(first); clearTimeout(hello);
    try { me.close(4000); } catch (e) {}
    if (wait === undefined) wait = Math.min(60000, 1000 * 2 ** Math.min(fails++, 6)) + Math.random() * 1000;
    log(why + ', back in ' + Math.round(wait / 1000) + ' s');
    setTimeout(connect, wait);
  };
  const hello = setTimeout(() => next('Discord didn’t say hello'), 30000);
  const pulse = () => {
    if (!acked) return next('Discord stopped answering');
    acked = false; tell({ op: 1, d: seq });
  };
  me.tell = tell;
  me.onmessage = (ev) => {
    if (ws !== me) return;
    let p; try { p = JSON.parse(ev.data); } catch (e) { return; }
    if (p.s != null) seq = p.s;
    if (p.op === 10) {
      clearTimeout(hello);
      const every = p.d.heartbeat_interval;
      first = setTimeout(() => { pulse(); beat = setInterval(pulse, every); }, Math.random() * every);
      tell(session ? { op: 6, d: { token: TOKEN, session_id: session, seq } }
        : { op: 2, d: { token: TOKEN, intents: 1, properties: { os: 'linux', browser: 'holdonquietlySC', device: 'holdonquietlySC' }, presence: presence() } });
    } else if (p.op === 11) acked = true;
    else if (p.op === 1) tell({ op: 1, d: seq });
    else if (p.op === 7) next('Discord asked for a new connection', 500);
    else if (p.op === 9) { if (!p.d) { session = null; seq = null; } next('Discord ended the session', 1000 + Math.random() * 4000); }
    else if (p.op === 0) {
      if (p.t === 'READY') {
        fails = 0; session = p.d.session_id; resumeAt = p.d.resume_gateway_url;
        log('online as', p.d.user.username);
        const ids = p.d.guilds.map((g) => g.id), home = !ids.includes(GUILD) && ids.length === 1 ? ids[0] : GUILD;
        if (home !== GUILD) log('using the only server it’s in: ' + home);
        registerCommands(p.d.application.id, home);
      } else if (p.t === 'RESUMED') { fails = 0; log('back online'); tell({ op: 3, d: presence() }); }
      else if (p.t === 'INTERACTION_CREATE') onInteraction(p.d);
    }
  };
  me.onerror = () => {};
  me.onclose = (ev) => {
    if (ws !== me) return;
    if (FATAL[ev.code]) {
      ws = null; clearInterval(beat); clearTimeout(first); clearTimeout(hello);
      return log('STOPPED (' + ev.code + '): ' + FATAL[ev.code]);
    }
    if (ev.code === 4007 || ev.code === 4009) { session = null; seq = null; }   // that session can't be picked up again
    next('connection closed (' + ev.code + ')');
  };
}

// The line under its name: how many people have something playing.
async function refreshStatus() {
  let n;
  try { n = (await people()).filter((p) => !p.paused).length; } catch (e) { return; }
  const t = n ? n + (n === 1 ? ' person' : ' people') + ' listening · /listening' : 'Type /np to show your song';
  if (t === status) return;
  status = t;
  if (ws && session) ws.tell({ op: 3, d: presence() });
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { if (ws) ws.close(1000); } catch (e) {} setTimeout(() => process.exit(0), 300); });
const every30 = +process.env.STATUS_MS || 30000;
// A token starts with its bot's id, so the wrong bot's is spotted before signing in.
const tokenFor = Buffer.from(TOKEN.split('.')[0], 'base64').toString();
if (TOKEN && tokenFor !== APP_ID) { log('STOPPED: that token is for another bot, not holdonquietlySC'); setInterval(() => {}, 1 << 30); }
else if (TOKEN) { refreshStatus().then(connect); setInterval(refreshStatus, every30); }
else { log('no DISCORD_TOKEN yet: waiting for one'); setInterval(() => {}, 1 << 30); }
