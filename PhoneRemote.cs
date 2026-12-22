using System;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

// The phone as a remote for this PC (Settings → Phone → Phone remote, off by
// default). While it's on, the app tells the proxy what's playing here (on a change,
// and every minute so the phone knows the PC is still there) and long-polls for the
// phone's commands, which run like the tray's (window.__hoqCmd). Both ends are the
// same SoundCloud account; the server matches them (proxy/pair-server.js, /__hoq/pc).
partial class Program
{
    static bool remoteOn;
    static int remoteVol = -1;
    static CancellationTokenSource remoteCts;
    static readonly SemaphoreSlim remoteKick = new(0);
    static readonly string[] RemoteCmds = { "playpause", "play", "pause", "next", "prev", "volup", "voldown" };

    // From every media message: the switch, and the volume.
    static void RemoteFromMedia(bool on, int vol)
    {
        // a test copy only with a relay of its own (HOQ_PROXY)
        if (IsTestCopy && TestProxy.Length == 0) on = false;
        remoteVol = vol;
        if (on != remoteOn)
        {
            remoteOn = on;
            remoteCts?.Cancel();
            remoteCts = null;
            if (on)
            {
                remoteCts = new CancellationTokenSource();
                _ = RemoteReportLoop(remoteCts.Token);
                _ = RemoteCmdLoop(remoteCts.Token);
                Log("phone remote on");
            }
            else { _ = RemotePost("{\"off\":true}"); Log("phone remote off"); }
        }
        if (remoteOn && remoteKick.CurrentCount == 0) remoteKick.Release();
    }

    static string remoteToken = "";
    static DateTime remoteTokenAt;
    static async Task<string> RemoteToken()
    {
        if (remoteToken.Length == 0 || DateTime.UtcNow - remoteTokenAt > TimeSpan.FromMinutes(10))
        {
            remoteToken = await ReadOauthToken();
            remoteTokenAt = DateTime.UtcNow;
        }
        return remoteToken;
    }

    static async Task<bool> RemotePost(string json)
    {
        try
        {
            string tok = await RemoteToken();
            if (tok.Length == 0) return false;
            using var req = new HttpRequestMessage(HttpMethod.Post, PROXY_ORIGIN + "/__hoq/pc") { Content = new StringContent(json, Encoding.UTF8, "application/json") };
            req.Headers.TryAddWithoutValidation("Authorization", "OAuth " + tok);
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var resp = await http.SendAsync(req, cts.Token);
            if ((int)resp.StatusCode == 401) remoteToken = "";
            return resp.IsSuccessStatusCode;
        }
        catch { return false; }
    }

    // What's on, sent when it changes (another song, play/pause, the volume, a seek)
    // and every minute anyway.
    static async Task RemoteReportLoop(CancellationToken ct)
    {
        string sentKey = "";
        double sentAnchor = 0, sentPos = 0;
        DateTime sentAt = default;
        while (!ct.IsCancellationRequested)
        {
            try { await remoteKick.WaitAsync(TimeSpan.FromSeconds(60), ct); } catch (OperationCanceledException) { return; }
            var n = now;
            double pos = n.PosNow, anchor = Environment.TickCount64 / 1000.0 - pos / Math.Max(0.25, n.Rate);
            string key = n.Title + "\n" + n.Artist + "\n" + n.Path + "\n" + n.Paused + "\n" + remoteVol;
            bool moved = n.Paused ? Math.Abs(pos - sentPos) > 1.5 : Math.Abs(anchor - sentAnchor) > 3;
            if (key == sentKey && !moved && DateTime.UtcNow - sentAt < TimeSpan.FromSeconds(55)) continue;
            string json = JsonSerializer.Serialize(new
            {
                title = n.Title, artist = n.Artist, cover = n.Cover,
                url = n.Path.Length > 0 ? "https://soundcloud.com" + n.Path : "",
                pos = Math.Round(pos), dur = Math.Round(n.Dur), paused = n.Paused, vol = remoteVol,
            });
            if (await RemotePost(json)) { sentKey = key; sentAnchor = anchor; sentPos = pos; sentAt = DateTime.UtcNow; }
            else try { await Task.Delay(10000, ct); } catch { return; }
        }
    }

    // The phone's commands, run like the tray's.
    static async Task RemoteCmdLoop(CancellationToken ct)
    {
        long have = -1;
        int refused = 0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                string tok = await RemoteToken();
                if (tok.Length == 0) { await Task.Delay(30000, ct); continue; }
                using var t = CancellationTokenSource.CreateLinkedTokenSource(ct);
                t.CancelAfter(TimeSpan.FromSeconds(45));
                using var req = new HttpRequestMessage(HttpMethod.Get, PROXY_ORIGIN + "/__hoq/pc/cmd?n=" + have);
                req.Headers.TryAddWithoutValidation("Authorization", "OAuth " + tok);
                using var resp = await http.SendAsync(req, t.Token);
                if ((int)resp.StatusCode == 401)
                {
                    if (++refused == 1) Log("phone remote: the server didn't accept the sign-in (401)");
                    remoteToken = "";
                    await Task.Delay(TimeSpan.FromSeconds(Math.Min(600, 30 << Math.Min(refused - 1, 5))), ct);
                    continue;
                }
                if (!resp.IsSuccessStatusCode) { await Task.Delay(15000, ct); continue; }
                refused = 0;
                using var d = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(t.Token));
                var r = d.RootElement;
                if (r.TryGetProperty("n", out var nn) && nn.ValueKind == JsonValueKind.Number) have = nn.GetInt64();
                if (!r.TryGetProperty("cmds", out var cmds) || cmds.ValueKind != JsonValueKind.Array) continue;
                foreach (var c in cmds.EnumerateArray())
                {
                    string cmd = c.ValueKind == JsonValueKind.String ? c.GetString() ?? "" : "";
                    if (!RemoteAllowed(cmd)) continue;
                    await win.Dispatcher.InvokeAsync(() => { try { PageCmd(cmd); } catch { } });
                }
                if (remoteKick.CurrentCount == 0) remoteKick.Release();   // the phone sees the result straight away
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex)
            {
                Log("phone remote: " + ex.GetType().Name);
                try { await Task.Delay(15000, ct); } catch { return; }
            }
        }
    }
    static bool RemoteAllowed(string c)
    {
        if (Array.IndexOf(RemoteCmds, c) >= 0) return true;
        if (c.StartsWith("vol:") && int.TryParse(c.Substring(4), out int v)) return v >= 0 && v <= 100;
        if (c.StartsWith("seek:") && int.TryParse(c.Substring(5), out int s)) return s >= 0 && s < 86400;
        return false;
    }
}
