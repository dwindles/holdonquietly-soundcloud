// The permanent desktop test copy: a dev build of this working tree in
// %LOCALAPPDATA%\SoundCloudApp-test\app, with its own data (and its own
// SoundCloud sign-in, done once by the owner) in ...\data. As a test copy
// (HOQ_DATADIR) it's silent: no Discord status, phone relay or Last.fm. Opened
// from the shortcut (the owner listening) it's in Friends listening as its own
// account; a script's start (HOQ_NOACTIVATE) isn't. A dev build never updates itself. The Start-menu shortcut
// "holdonquietly (test)" opens it; the testcopy.env beside the exe is what
// makes that a test copy (Program.cs, LoadTestCopyEnv).
//
//   node tools/test-copy.js build      build this working tree into it
//   node tools/test-copy.js start      start it for a test: CDP on 127.0.0.1:9241,
//                                      muted, without taking focus
//   node tools/test-copy.js stop       close it
//   node tools/test-copy.js status
//   node tools/test-copy.js shortcut   (re)make the Start-menu shortcut
//
// Then CDP_PORT=9241 node tools/cdp.js -e "location.href" (or shot.js).
// It's signed in as the owner: only look and play there. Never like, follow,
// repost, comment or post. Opened from the shortcut it has no CDP port, and
// build/stop leave it alone: that one is the owner's.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(process.env.LOCALAPPDATA || '', 'SoundCloudApp-test');
const APP = path.join(ROOT, 'app');
const DATA = path.join(ROOT, 'data');
const EXE = path.join(APP, 'holdonquietly.exe');
const PORT = 9241;
const REPO = path.join(__dirname, '..');
const ps = (cmd) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
// The real Start menu, from the known folder: %APPDATA% can point elsewhere in
// the shell this runs from.
let lnk = '';
const LNK = () => lnk || (lnk = path.join(ps("[Environment]::GetFolderPath('Programs')"), 'holdonquietly (test).lnk'));
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";   // a PowerShell string
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => { console.error(msg); process.exit(1); };
const ids = (out) => (out ? out.split(/\s+/).map(Number).filter(Boolean) : []);

// The test copy's own processes, found by path: never the real app.
const hostPids = () => ids(ps("Get-CimInstance Win32_Process -Filter \"Name='holdonquietly.exe'\" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(" + q(APP + path.sep) + ", [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }"));
// Not the crash reporter: one can outlive its browser for hours, with nothing to save
// (Dec 6: "still closing" all day).
const webviewPids = () => ids(ps("Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch 'type=crashpad-handler' -and $_.CommandLine.IndexOf(" + q(DATA + path.sep) + ", [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId }"));
const portOwner = () => Number(ps('(Get-NetTCPConnection -LocalPort ' + PORT + ' -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess') || 0);
const cdpUp = () => fetch('http://127.0.0.1:' + PORT + '/json/version').then((r) => r.ok, () => false);
// Is what answers on the port really this test copy? (Another copy once sat on
// a shared port, and a script drove the wrong window.)
const cdpOurs = async () => (await cdpUp()) && webviewPids().includes(portOwner());

async function browserClose() {
  // Close the browser first, so it writes its cookies out, then the app. Told first, or
  // the app takes it for a crash and starts itself again (WinShell.cs, WatchBrowser).
  try {
    const l = await fetch('http://127.0.0.1:' + PORT + '/json').then((r) => r.json());
    for (const t of l.filter((x) => x.type === 'page' && /^https:\/\/soundcloud\.com/.test(x.url))) {
      await new Promise((res) => {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "window.chrome.webview.postMessage('sys:test:closing')" } }));
        ws.onmessage = ws.onerror = () => { try { ws.close(); } catch (e) {} res(); };
        setTimeout(res, 2000);
      });
    }
    await sleep(250);
  } catch (e) {}
  try {
    const v = await fetch('http://127.0.0.1:' + PORT + '/json/version').then((r) => r.json());
    await new Promise((res) => {
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      ws.onmessage = ws.onerror = ws.onclose = () => res();
      setTimeout(res, 3000);
    });
  } catch (e) {}
}

// The app has quit but its browser is still closing: it writes its cookies (the
// sign-in) out on the way. Killing it then lost a sign-in done a moment before
// (Dec 5), so it gets up to 15 s to finish by itself.
async function letBrowserFinish() {
  for (let i = 0; i < 30 && !hostPids().length && webviewPids().length; i++) await sleep(500);
}

async function stop(quiet) {
  if (!hostPids().length && webviewPids().length) await letBrowserFinish();
  if (!hostPids().length && !webviewPids().length) { if (!quiet) console.log('not running'); return; }
  if (hostPids().length && !(await cdpOurs())) fail('holdonquietly (test) is open from its shortcut. Close it first: its tray icon -> Quit.');
  await browserClose();
  await sleep(1500);
  for (const pid of hostPids()) try { process.kill(pid); } catch (e) {}
  await sleep(1000);
  for (const pid of webviewPids()) try { process.kill(pid); } catch (e) {}
  await sleep(500);
  if (hostPids().length || webviewPids().length) fail('still running: ' + hostPids().concat(webviewPids()).join(' '));
  if (!quiet) console.log('stopped');
}

async function build() {
  await stop(true);
  fs.mkdirSync(DATA, { recursive: true });
  execFileSync('dotnet', ['build', path.join(REPO, 'SoundCloudWV2.csproj'), '-c', 'Release', '-o', APP, '--nologo', '-v', 'q'], { stdio: 'inherit' });
  fs.writeFileSync(path.join(APP, 'testcopy.env'),
    '# This dev build is the permanent test copy (tools/test-copy.js): started from\r\n' +
    '# its shortcut, it reads this and runs on its own data (Program.cs).\r\n' +
    'HOQ_DATADIR=' + DATA + '\r\n' +
    'HOQ_LISTED=1\r\n');
  console.log('built ' + EXE);
  if (!fs.existsSync(LNK())) shortcut();
}

async function start() {
  if (!fs.existsSync(EXE)) fail('not built yet: node tools/test-copy.js build');
  if (!hostPids().length && webviewPids().length) await letBrowserFinish();   // a copy that just quit
  if (!hostPids().length && webviewPids().length) fail('the last run of the test copy is still closing: try again in a moment');
  if (hostPids().length) {
    if (await cdpOurs()) { console.log('already running, CDP on 127.0.0.1:' + PORT); return; }
    fail('holdonquietly (test) is open from its shortcut (no CDP). Close it first: its tray icon -> Quit.');
  }
  const owner = portOwner();
  if (owner) fail('port ' + PORT + ' is taken by process ' + owner + ': not starting');
  const env = Object.assign({}, process.env, {
    HOQ_DATADIR: DATA,
    HOQ_NOACTIVATE: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + PORT + ' --remote-debugging-address=127.0.0.1 --mute-audio',
  });
  delete env.HOQ_BACKEND;   // a test copy stays off the shared friends backend
  spawn(EXE, [], { cwd: APP, env, detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60 && !(await cdpUp()); i++) await sleep(500);
  if (!(await cdpOurs())) fail('started, but CDP on ' + PORT + ' did not come up from the test copy');
  console.log('running, CDP on 127.0.0.1:' + PORT + ' (pid ' + hostPids().join(' ') + ')');
}

function shortcut() {
  if (!fs.existsSync(EXE)) fail('not built yet: node tools/test-copy.js build');
  ps('$s = (New-Object -ComObject WScript.Shell).CreateShortcut(' + q(LNK()) + '); ' +
    '$s.TargetPath = ' + q(EXE) + '; $s.WorkingDirectory = ' + q(APP) + '; ' +
    '$s.IconLocation = ' + q(EXE + ',0') + '; ' +
    '$s.Description = ' + q('holdonquietly test copy: its own sign-in, silent, never updates') + '; $s.Save()');
  console.log('shortcut: ' + LNK());
}

async function status() {
  const hosts = hostPids();
  const ours = hosts.length ? await cdpOurs() : false;
  console.log(JSON.stringify({
    folder: ROOT,
    built: fs.existsSync(EXE) ? fs.statSync(EXE).mtime.toISOString() : false,
    running: hosts.length ? (ours ? 'yes, CDP on 127.0.0.1:' + PORT : 'yes, from the shortcut (no CDP)') : 'no',
    shortcut: fs.existsSync(LNK()) ? LNK() : false,
  }, null, 1));
}

const cmd = process.argv[2];
const run = { build, start, stop: () => stop(false), status, shortcut }[cmd];
if (!run) fail('usage: node tools/test-copy.js build|start|stop|status|shortcut');
Promise.resolve(run()).catch((e) => fail(String((e && e.stack) || e)));
