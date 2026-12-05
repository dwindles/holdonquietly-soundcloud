using System;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

// ─────────────────────────────────────────────────────────────────────────────
// Silent auto-updater. On startup (only for the DISTRIBUTED single-file exe, never
// the dev build) it checks the latest GitHub release, and if it's newer than the
// running <Version>, downloads the new .exe in the background and stages a swap.
// Because a running .exe is locked, the swap is done by a tiny .cmd that waits for
// this process to exit, replaces the exe, and relaunches it. The page shows a small
// toast when an update is ready (click = restart & finish) and again after a
// successful update ("Updated to vX"). Nothing is forced — download is silent.
// ─────────────────────────────────────────────────────────────────────────────
static class Updater
{
    // The public releases repo the app pulls updates from. A public repo means the
    // release .exe asset downloads with no auth/token embedded in the app.
    const string REPO = "dwindles/holdonquietly-soundcloud";
    const string EXE = "holdonquietly.exe";
    const string NEW_EXE = "holdonquietly.new.exe";
    const string CMD = "hoq-update.cmd";

    // No overall time limit: the release is ~180 MB, and the default 100 s one failed
    // every update on a connection under ~15 Mbit/s (the check then just ran again at
    // the next launch, and failed again). Each request has its own limits instead.
    static readonly HttpClient http = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
    static readonly TimeSpan STALL = TimeSpan.FromSeconds(60);      // a download that sends nothing for this long is dropped
    static readonly TimeSpan RECHECK = TimeSpan.FromHours(6);       // an app left open for days still finds new releases

    // Set by Program so the updater can talk to the page (show toasts) and to
    // trigger an app restart when the user clicks "restart to finish".
    public static Action<string> RunJs;          // executes a JS string on the page
    public static Action ApplyAndRestart;        // launches the swap cmd + quits the app

    static string exeDir;
    static bool pending;                          // an update .exe is staged & ready
    static string doneVer;                        // "Updated to vX", waiting for the page to load
    static string readyVer;                       // the staged update's version

    public static bool IsPending => pending;
    static int busy;                              // a check or download is running
    static volatile bool reportNext;              // the button was pressed while a check ran: report its outcome

    // The dev build has holdonquietly.dll beside the exe (the published
    // single-file exe doesn't): it never updates itself.
    static bool IsDevBuild => File.Exists(Path.Combine(AppContext.BaseDirectory, "holdonquietly.dll"));
    static Version Current => Norm(Assembly.GetExecutingAssembly().GetName().Version ?? new Version(0, 0, 0, 0));

    // Kick off from Init(). Never throws into the caller.
    public static void Start(string userData)
    {
        try { _ = RunAsync(userData); } catch { }
    }

    // The page says it has loaded (preload: "update:status"). Start() runs right
    // after Navigate, while WebView2 still shows its blank first document, so a
    // toast sent then had nowhere to land and "Updated to vX" never appeared. The
    // "ready" note is offered again too, since a reload drops it.
    public static void PageReady()
    {
        Program.Log("update: page ready (notice " + (doneVer ?? "none") + ", staged " + (pending ? readyVer : "none") + ")");
        if (doneVer != null)
        {
            string v = doneVer; doneVer = null;   // once per update
            Program.Log("update: page ready, showing 'Updated to v" + v + "'");
            RunJs?.Invoke("window.__hoqUpdate && window.__hoqUpdate('done'," + JsStr(v) + ")");
        }
        else if (pending && readyVer != null)
            RunJs?.Invoke("window.__hoqUpdate && window.__hoqUpdate('ready'," + JsStr(readyVer) + ")");
    }

    // 1.6.37 parses with Revision -1, while the assembly says 1.6.37.0, and Version
    // orders -1 below 0: unfilled parts count as 0 here so equal versions compare equal.
    static Version Norm(Version v) =>
        v == null ? null : new Version(v.Major, v.Minor, Math.Max(0, v.Build), Math.Max(0, v.Revision));

    static async Task RunAsync(string userData)
    {
        try
        {
            exeDir = AppContext.BaseDirectory;

            // Dev-build guard: the framework-dependent build has holdonquietly.dll
            // beside the exe; the published single-file exe does not. Only self-update
            // the real distributable so we never clobber a dev build with a release.
            if (File.Exists(Path.Combine(exeDir, "holdonquietly.dll"))) return;

            var cur = Norm(Assembly.GetExecutingAssembly().GetName().Version ?? new Version(0, 0, 0, 0));

            // "Notify after": if this launch is running a newer version than we last
            // recorded, an update just applied — tell the user once the page asks.
            try
            {
                string vf = Path.Combine(userData, "version.txt");
                Version last = null;
                if (File.Exists(vf)) Version.TryParse(File.ReadAllText(vf).Trim(), out last);
                if (last != null && cur > Norm(last))
                {
                    doneVer = VerStr(cur);
                    Program.Log("update: v" + VerStr(Norm(last)) + " -> v" + doneVer + ", notice waits for the page");
                }
                Directory.CreateDirectory(userData);
                File.WriteAllText(vf, VerStr(cur));
            }
            catch { }

            // Clean up a stale staged exe from a previous run that never applied, its swap
            // script (an app closed by Task Manager or shutdown never ran it), and a
            // download that was cut off.
            foreach (var f in new[] { NEW_EXE, CMD, NEW_EXE + ".part" })
                try { var p = Path.Combine(exeDir, f); if (File.Exists(p)) File.Delete(p); } catch { }

            await Task.Delay(6000); // let the app finish booting first
            await CheckAsync(false);
            // Then again every few hours while the app stays open (a staged update
            // makes this return at once).
            while (true)
            {
                await Task.Delay(RECHECK);
                await CheckAsync(false);
            }
        }
        catch { /* offline / rate-limited / no release yet — silently skip */ }
    }

    // The header's "Check for updates" button (preload: update:check). Says what it
    // found in the page (__hoqUpdCheck): checking, latest, downloading, ready,
    // error, or dev (this build doesn't update itself).
    public static void CheckNow()
    {
        try { _ = CheckAsync(true); } catch { }
    }

    static void Page(string state, string ver) =>
        RunJs?.Invoke("window.__hoqUpdCheck && window.__hoqUpdCheck(" + JsStr(state) + "," + JsStr(ver) + ")");

    // Ask GitHub for the latest release; if it's newer, download it and stage the
    // swap. manual: the button asked, so every outcome is reported to the page.
    static async Task CheckAsync(bool manual)
    {
        if (pending && readyVer != null) { if (manual) Page("ready", readyVer); return; }
        if (IsDevBuild) { if (manual) Page("dev", VerStr(Current)); return; }
        if (Interlocked.Exchange(ref busy, 1) == 1) { if (manual) { reportNext = true; Page("checking", ""); } return; }
        try
        {
            exeDir ??= AppContext.BaseDirectory;
            var cur = Current;
            if (manual || reportNext) Page("checking", "");

            using var req = new HttpRequestMessage(HttpMethod.Get, "https://api.github.com/repos/" + REPO + "/releases/latest");
            req.Headers.UserAgent.ParseAdd("holdonquietly-updater");
            req.Headers.Accept.ParseAdd("application/vnd.github+json");
            using var ask = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            using var resp = await http.SendAsync(req, ask.Token);
            if (!resp.IsSuccessStatusCode) { Program.Log("update: GitHub answered " + (int)resp.StatusCode); if (manual || reportNext) Page("error", ""); return; }
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(ask.Token));
            var root = doc.RootElement;

            Version remote = ParseVer(root.TryGetProperty("tag_name", out var t) ? t.GetString() : null);
            if (remote == null) { if (manual || reportNext) Page("error", ""); return; }
            if (remote <= cur) { if (manual || reportNext) Page("latest", VerStr(cur)); return; }

            // Find the .exe asset on the release, with its size and GitHub's SHA-256.
            string url = null, digest = null;
            long size = 0;
            if (root.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array)
            {
                foreach (var a in assets.EnumerateArray())
                {
                    string n = a.TryGetProperty("name", out var nm) && nm.ValueKind == JsonValueKind.String ? nm.GetString() : null;
                    if (n != null && n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        url = a.TryGetProperty("browser_download_url", out var du) && du.ValueKind == JsonValueKind.String ? du.GetString() : null;
                        if (a.TryGetProperty("size", out var sz) && sz.ValueKind == JsonValueKind.Number) size = sz.GetInt64();
                        if (a.TryGetProperty("digest", out var dg) && dg.ValueKind == JsonValueKind.String) digest = dg.GetString();
                        break;
                    }
                }
            }
            if (string.IsNullOrEmpty(url)) { if (manual || reportNext) Page("error", ""); return; }

            if (manual || reportNext) Page("downloading", VerStr(remote));
            // Download the new exe to a temp file as it arrives, then move it into place
            // beside us. Only a whole, matching file is staged: a cut-off or damaged
            // download used to be swapped in as the app.
            string tmp = Path.Combine(exeDir, NEW_EXE + ".part");
            string got;
            long len;
            try { (got, len) = await Download(url, tmp); }
            catch { try { File.Delete(tmp); } catch { } throw; }
            string want = digest != null && digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase) ? digest.Substring(7) : null;
            if (len < 1_000_000 || (size > 0 && len != size) || (want != null && !want.Equals(got, StringComparison.OrdinalIgnoreCase)))
            {
                Program.Log("update: download didn't match (" + len + " of " + size + " bytes, sha256 " + (want == null ? "not given" : want.Equals(got, StringComparison.OrdinalIgnoreCase) ? "ok" : "differs") + ")");
                try { File.Delete(tmp); } catch { }
                if (manual || reportNext) Page("error", "");
                return;
            }
            string newPath = Path.Combine(exeDir, NEW_EXE);
            if (File.Exists(newPath)) File.Delete(newPath);
            File.Move(tmp, newPath);

            WriteSwapCmd();
            pending = true;
            readyVer = VerStr(remote);

            Program.Log("update: v" + readyVer + " staged" + (manual || reportNext ? " (checked by hand)" : ""));
            if (manual || reportNext) Page("ready", readyVer);
            else RunJs?.Invoke("window.__hoqUpdate && window.__hoqUpdate('ready'," + JsStr(readyVer) + ")");
        }
        catch (Exception ex) { Program.Log("update check failed: " + ex.GetType().Name); if (manual || reportNext) Page("error", ""); }
        finally { reportNext = false; Interlocked.Exchange(ref busy, 0); }
    }

    // Stream url into path; returns the file's SHA-256 (hex) and length. Gives up
    // when nothing arrives for STALL, however long the whole download takes.
    static async Task<(string sha, long len)> Download(string url, string path)
    {
        using var cts = new CancellationTokenSource(STALL);
        using var resp = await http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token);
        resp.EnsureSuccessStatusCode();
        using var src = await resp.Content.ReadAsStreamAsync(cts.Token);
        using var dst = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16, true);
        using var hash = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        var buf = new byte[1 << 16];
        long len = 0;
        while (true)
        {
            cts.CancelAfter(STALL);
            int n = await src.ReadAsync(buf.AsMemory(), cts.Token);
            if (n == 0) break;
            hash.AppendData(buf, 0, n);
            await dst.WriteAsync(buf.AsMemory(0, n), cts.Token);
            len += n;
        }
        await dst.FlushAsync();
        return (Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant(), len);
    }

    // Launch the swap cmd (waits for exit, replaces exe, relaunches). Called by
    // Program on a real quit, or when the user clicks "restart to finish".
    public static void LaunchSwap()
    {
        if (!pending) return;
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = "/c \"" + Path.Combine(exeDir, CMD) + "\"",
                WorkingDirectory = exeDir,
                CreateNoWindow = true,
                UseShellExecute = false,
            };
            System.Diagnostics.Process.Start(psi);
        }
        catch { }
    }

    // The exe as it's actually named. A browser saves a second download as
    // "holdonquietly (1).exe": swapping into the fixed name left that copy on the
    // old version for good (and it fetched the same update again every launch).
    static string ExeName()
    {
        string n = Path.GetFileName(Environment.ProcessPath ?? "");
        return !string.IsNullOrEmpty(n) && n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            && !n.Equals(NEW_EXE, StringComparison.OrdinalIgnoreCase) ? n : EXE;
    }

    static void WriteSwapCmd()
    {
        // Waits for THIS process to exit (its file lock releases), swaps in the new
        // exe, relaunches, then deletes itself. By PID, not image name: the desktop
        // widget is also holdonquietly.exe, and while it ran the swap waited forever.
        int pid = Environment.ProcessId;
        string exe = ExeName().Replace("%", "%%");   // a % in a .cmd would read as a variable
        string c =
            "@echo off\r\n" +
            "cd /d \"%~dp0\"\r\n" +
            ":wait\r\n" +
            "tasklist /fi \"PID eq " + pid + "\" /nh /fo csv | %SystemRoot%\\System32\\find.exe \"\"\"" + pid + "\"\"\" >nul\r\n" +
            "if not errorlevel 1 (\r\n" +
            "  ping -n 2 127.0.0.1 >nul\r\n" +
            "  goto wait\r\n" +
            ")\r\n" +
            "move /y \"" + NEW_EXE + "\" \"" + exe + "\" >nul\r\n" +
            "start \"\" \"" + exe + "\"\r\n" +
            "del \"%~f0\"\r\n";
        File.WriteAllText(Path.Combine(exeDir, CMD), c);
    }

    static Version ParseVer(string tag)
    {
        if (string.IsNullOrWhiteSpace(tag)) return null;
        tag = tag.Trim();
        if (tag.StartsWith("v") || tag.StartsWith("V")) tag = tag.Substring(1);
        return Version.TryParse(tag, out var v) ? Norm(v) : null;
    }

    static string VerStr(Version v)
    {
        // Trim trailing .0 groups so 1.2.0.0 -> "1.2".
        if (v.Revision > 0) return v.ToString(4);
        if (v.Build > 0) return v.ToString(3);
        return v.ToString(2);
    }

    static string JsStr(string s) => "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
}
