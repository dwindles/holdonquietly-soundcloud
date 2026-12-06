// Server alarms (pm2 app "hoq-alarms", /opt/hoq-alarms/alarms.js). Every hour it
// looks at the server's own signs of trouble and posts to a Discord webhook when
// something starts going wrong, and again once it's fine. Counts only: no addresses,
// no sign-ins, nothing of anyone's listening.
//   node alarms.js           keep running, a look every hour
//   node alarms.js --once    one look, printed; nothing posted or saved (to try it)
// The webhook is /opt/hoq-alarms/webhook.txt (one line, chmod 600). Without one it
// only writes to its log (pm2 logs hoq-alarms).
//
// It would have caught the Dec 5 one on its first day: the phone relay refused
// almost every PC for two weeks (SoundCloud's client_id missing in pair-server.js).
'use strict';
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { execFile } = require('child_process');

const DIR = __dirname;
const STATE = path.join(DIR, 'state.json');
const HOOK = path.join(DIR, 'webhook.txt');
const ACCESS_LOG = process.env.HOQ_ACCESS_LOG || '/var/log/nginx/access.log';
const SITE = 'https://sc.holdonquietly.com';
const CERT_HOSTS = ['sc.holdonquietly.com', 'holdonquietly.com'];
const EVERY = 60 * 60 * 1000;
const ONCE = process.argv.includes('--once');

const log = (s) => console.log(new Date().toISOString().slice(0, 19) + ' ' + s);
// A clean environment: run from inside a pm2 app, the pm2 command answered nothing
// (pm2's own variables in the app's environment throw it off).
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args,
  { timeout: 20000, maxBuffer: 8 << 20, env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/root', PM2_HOME: process.env.PM2_HOME || '/root/.pm2' } },
  (e, out) => ok(e ? '' : String(out))));
const get = (u, opts) => fetch(u, Object.assign({ signal: AbortSignal.timeout(15000) }, opts || {}));

// pm2: every app online, none restarting over and over
async function checkPm2(prev, found) {
  let list = [];
  try { list = JSON.parse(await run('pm2', ['jlist'])); } catch (e) { found.push(['pm2', 'pm2 didn’t answer']); return {}; }
  const restarts = {};
  for (const p of list) {
    const name = p.name, st = p.pm2_env && p.pm2_env.status, n = (p.pm2_env && p.pm2_env.restart_time) || 0;
    restarts[name] = n;
    if (name === 'hoq-alarms') continue;
    if (st !== 'online') found.push(['pm2:' + name, name + ' is ' + st]);
    else if (prev[name] != null && n - prev[name] >= 3) found.push(['pm2:' + name + ':loop', name + ' restarted ' + (n - prev[name]) + ' times in the last hour']);
  }
  return restarts;
}

// nginx: the last hour of the access log, as counts
function lastHourLines() {
  let fd;
  try {
    fd = fs.openSync(ACCESS_LOG, 'r');
    const size = fs.fstatSync(fd).size, len = Math.min(size, 12 << 20);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const since = Date.now() - EVERY, out = [];
    for (const line of buf.toString('utf8').split('\n')) {
      const m = line.match(/\[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})\]/);
      if (!m) continue;
      const t = Date.parse(m[2] + ' ' + m[1] + ' ' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6] + ' GMT' + m[7]);
      if (t >= since) out.push(line);
    }
    return out;
  } catch (e) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}
function checkLog(found, info) {
  const lines = lastHourLines();
  if (!lines) { found.push(['log', 'can’t read ' + ACCESS_LOG]); return; }
  let np = 0, np401 = 0, err5 = 0, friends = 0;
  for (const l of lines) {
    const m = l.match(/"([A-Z]+) (\S+) HTTP\/[\d.]+" (\d{3})/);
    if (!m) continue;
    const [, meth, p, st] = m;
    if (!p.startsWith('/__hoq/')) continue;
    if (meth === 'GET' && p.startsWith('/__hoq/np')) { np++; if (st === '401') np401++; }
    if (p.startsWith('/__hoq/fb/friends') && st === '200') friends++;
    if (st[0] === '5' && st !== '504' && !p.startsWith('/__hoq/np')) err5++;   // a long-poll cut off is a 504/499, not trouble
  }
  info.push('last hour: ' + lines.length + ' requests, relay ' + np401 + '/' + np + ' refused, ' + err5 + ' 5xx on the app’s endpoints, friends list read ' + friends + '×');
  if (np >= 30 && np401 / np > 0.5) found.push(['relay401', 'the phone relay refused ' + np401 + ' of ' + np + ' asks from PCs in the last hour (its SoundCloud sign-in check)']);
  if (err5 >= 10) found.push(['5xx', err5 + ' server errors (5xx) on the app’s endpoints in the last hour']);
}

// the services, from outside, the way the apps reach them
async function checkLive(found) {
  try {
    const r = await get(SITE + '/__hoq/fb/friends');
    const j = r.ok ? await r.json() : null;
    if (!Array.isArray(j)) found.push(['friends', 'the friends list answered ' + r.status]);
  } catch (e) { found.push(['friends', 'the friends list didn’t answer (' + e.name + ')']); }
  try {
    // a throwaway jam: started, told a song, ended
    const post = (p, b) => get(SITE + '/__hoq/fb/jam/' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
      .then(async (r) => ({ s: r.status, j: await r.json().catch(() => null) }));
    const id = 'alarm-' + Date.now().toString(36);
    const st = await post('start', { id, name: 'alarm check' });
    if (st.s !== 200 || !st.j || !st.j.code) found.push(['jam', 'starting a jam answered ' + st.s]);
    else {
      const now = await post('now', { code: st.j.code, id, key: st.j.key, now: { url: 'https://soundcloud.com/forss/flickermood', title: 'Flickermood', artist: 'Forss', pos: 1, dur: 213 } });
      const end = await post('end', { code: st.j.code, id, key: st.j.key });
      if (now.s !== 200 || end.s !== 200) found.push(['jam', 'a jam answered ' + now.s + ' / ' + end.s]);
    }
  } catch (e) { found.push(['jam', 'jams didn’t answer (' + e.name + ')']); }
  try {
    // a made-up sign-in: refused (401) means the relay is up and checking
    const r = await get(SITE + '/__hoq/np?v=1', { headers: { Authorization: 'OAuth 2-000000-000000000-alarmcheck00' } });
    if (r.status !== 401) found.push(['relay', 'the phone relay answered ' + r.status + ' to a made-up sign-in']);
  } catch (e) { found.push(['relay', 'the phone relay didn’t answer (' + e.name + ')']); }
  try {
    const r = await get(SITE + '/hoq.js');
    const t = r.ok ? await r.text() : '';
    if (t.length < 100000) found.push(['hoqjs', 'the phone site’s script (/hoq.js) answered ' + r.status + ' with ' + t.length + ' bytes']);
  } catch (e) { found.push(['hoqjs', 'the phone site’s script didn’t answer (' + e.name + ')']); }
}

function certDays(host) {
  return new Promise((ok) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const c = s.getPeerCertificate();
      s.end();
      ok(c && c.valid_to ? (Date.parse(c.valid_to) - Date.now()) / 86400000 : -1);
    });
    s.on('error', () => ok(-1));
    s.on('timeout', () => { s.destroy(); ok(-1); });
  });
}
async function checkHost(found) {
  for (const h of CERT_HOSTS) {
    const d = await certDays(h);
    if (d < 0) found.push(['cert:' + h, 'couldn’t read ' + h + '’s certificate']);
    else if (d < 14) found.push(['cert:' + h, h + '’s certificate runs out in ' + Math.floor(d) + ' days']);
  }
  const df = await run('df', ['-P', '/']);
  const m = df.split('\n')[1] && df.split('\n')[1].match(/(\d+)%/);
  if (m && +m[1] >= 90) found.push(['disk', 'the disk is ' + m[1] + '% full']);
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return { problems: {}, restarts: {} }; } }
function hook() {
  try {
    const u = fs.readFileSync(HOOK, 'utf8').trim();
    return /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(u) ? u : '';
  } catch (e) { return ''; }
}
async function tell(lines) {
  const u = hook();
  if (!u) { log('(no webhook) ' + lines.join(' | ')); return; }
  try {
    const r = await get(u, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'holdonquietly server', content: lines.join('\n').slice(0, 1900), allowed_mentions: { parse: [] } }) });
    if (!r.ok) log('webhook answered ' + r.status);
  } catch (e) { log('webhook failed: ' + e.name); }
}

async function look() {
  const prev = readState(), found = [], info = [];
  const restarts = await checkPm2(prev.restarts || {}, found);
  checkLog(found, info);
  await checkLive(found);
  await checkHost(found);
  const now = {};
  for (const [k, text] of found) now[k] = text;
  const started = Object.keys(now).filter((k) => !(k in (prev.problems || {})));
  const ended = Object.keys(prev.problems || {}).filter((k) => !(k in now));
  if (ONCE) {
    info.forEach((s) => log(s));
    log(found.length ? found.length + ' problem(s):' : 'all fine');
    for (const [, text] of found) log('  ⚠ ' + text);
    return;
  }
  info.forEach((s) => log(s));
  const lines = started.map((k) => '⚠️ ' + now[k]).concat(ended.map((k) => '✅ fine again: ' + prev.problems[k]));
  if (lines.length) await tell(lines);
  try { fs.writeFileSync(STATE, JSON.stringify({ problems: now, restarts, at: Date.now() })); } catch (e) { log('can’t save state: ' + e.message); }
}

if (ONCE) look().catch((e) => log('failed: ' + e.message));
else {
  log('hoq-alarms: a look every hour' + (hook() ? '' : ' (no webhook yet: ' + HOOK + ')'));
  setTimeout(() => look().catch((e) => log('failed: ' + e.message)), 60 * 1000);
  setInterval(() => look().catch((e) => log('failed: ' + e.message)), EVERY);
}
