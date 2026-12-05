using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

// ListenBrainz (listenbrainz.org), the open alternative to Last.fm. The person pastes
// their user token (listenbrainz.org/settings) in Settings once; the host checks it
// (validate-token), keeps it DPAPI-sealed in listenbrainz.dat and never hands it back
// to the page. Plays count by the same rule as Last.fm (PlayWatch) and wait in their
// own queue (listenbrainz-queue.json) until ListenBrainz takes them.
static class ListenBrainz
{
    // Tests point this at a stand-in (HOQ_LB_ROOT); a test copy sends plays only then.
    static readonly string ROOT = (Environment.GetEnvironmentVariable("HOQ_LB_ROOT") is string r && r.Length > 0 ? r : "https://api.listenbrainz.org").TrimEnd('/');
    public static bool TestRoot => !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("HOQ_LB_ROOT"));
    static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };

    static string token = "", user = "", path = "", note = "";
    static volatile bool dead, busy;
    static readonly PlayWatch watch = new PlayWatch(300);   // "playing now" once a song (it lasts the song's length there)
    static readonly PlayQueue queue = new PlayQueue(5000, 14);
    static int flushing;
    static Timer retry;
    static readonly string AppVersion = AppVer();

    public static Action<string> RunJs;   // pushes the state to the page (never the token)

    public static bool Connected => !string.IsNullOrEmpty(token);

    public static void Load(string userData)
    {
        path = Path.Combine(userData, "listenbrainz.dat");
        try
        {
            if (File.Exists(path))
            {
                using var d = JsonDocument.Parse(HoqAccount.Unprotect(File.ReadAllBytes(path)));
                var j = d.RootElement;
                token = j.TryGetProperty("token", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() ?? "" : "";
                user = j.TryGetProperty("user", out var u) && u.ValueKind == JsonValueKind.String ? u.GetString() ?? "" : "";
                dead = j.TryGetProperty("dead", out var x) && x.ValueKind == JsonValueKind.True;
            }
        }
        catch (Exception ex) { Program.Log("listenbrainz: saved token unreadable (" + ex.GetType().Name + ")"); token = user = ""; }
        queue.Load(Path.Combine(userData, "listenbrainz-queue.json"));
        retry = new Timer(_ => { if (queue.Count > 0) _ = Flush(); }, null, TimeSpan.FromSeconds(25), TimeSpan.FromMinutes(5));
    }

    static void Save()
    {
        try
        {
            if (!Connected) { if (File.Exists(path)) File.Delete(path); return; }
            string tmp = path + ".tmp";
            File.WriteAllBytes(tmp, HoqAccount.Protect(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { token, user, dead }))));
            File.Move(tmp, path, true);
        }
        catch (Exception ex) { Program.Log("listenbrainz: couldn't save the token: " + ex.GetType().Name); }
    }

    public static void Status()
    {
        var s = new Dictionary<string, object>
        {
            ["connected"] = Connected, ["user"] = user, ["queued"] = queue.Count,
            ["dead"] = dead, ["busy"] = busy, ["note"] = note,
        };
        RunJs?.Invoke("window.__hoqLb && window.__hoqLb(" + JsonSerializer.Serialize(s) + ")");
    }

    static HttpRequestMessage Request(HttpMethod m, string rel, string tok)
    {
        var req = new HttpRequestMessage(m, ROOT + rel);
        req.Headers.TryAddWithoutValidation("Authorization", "Token " + tok);
        req.Headers.UserAgent.ParseAdd("holdonquietly/" + (AppVersion.Length > 0 ? AppVersion : "1"));
        return req;
    }

    // Settings → ListenBrainz → Connect, with the pasted token.
    public static async Task Connect(string pasted)
    {
        string t = (pasted ?? "").Trim();
        if (busy) return;
        if (!System.Text.RegularExpressions.Regex.IsMatch(t, "^[A-Za-z0-9-]{16,64}$"))
        {
            note = "That doesn't look like a ListenBrainz token. Copy it again from listenbrainz.org/settings.";
            Status();
            return;
        }
        busy = true; note = ""; Status();
        try
        {
            using var req = Request(HttpMethod.Get, "/1/validate-token", t);
            using var resp = await http.SendAsync(req);
            string body = await resp.Content.ReadAsStringAsync();
            bool valid = false; string name = "";
            try
            {
                using var d = JsonDocument.Parse(body);
                var j = d.RootElement;
                valid = j.TryGetProperty("valid", out var v) && v.ValueKind == JsonValueKind.True;
                name = j.TryGetProperty("user_name", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "";
            }
            catch { }
            if (valid)
            {
                token = t; user = name; dead = false; note = "";
                Save();
                Program.Log("listenbrainz: connected");
                _ = Flush();
            }
            else note = (int)resp.StatusCode >= 500 ? "ListenBrainz isn't answering right now. Try again in a bit." : "ListenBrainz didn't accept that token. Copy it again from listenbrainz.org/settings.";
        }
        catch (Exception ex) { note = "Couldn't reach ListenBrainz."; Program.Log("listenbrainz: check failed (" + ex.GetType().Name + ")"); }
        finally { busy = false; Status(); }
    }

    public static void Disconnect()
    {
        token = ""; user = ""; dead = false; note = "";
        Save();
        queue.Clear();
        watch.Reset();
        Status();
    }

    public static void Track(string track, string artist, int pos, int dur, bool paused, string url, double rate = 1)
    {
        if (!Connected) return;
        var (np, play) = watch.Feed(track, artist, pos, dur, paused, url, rate);
        if (np && !dead) _ = PlayingNow(artist, track, dur, url);
        if (play != null)
        {
            queue.Add(play);
            _ = Flush();
        }
    }

    static Dictionary<string, object> Listen(ScrobblePlay p, bool withTime)
    {
        var info = new Dictionary<string, object>
        {
            ["media_player"] = "holdonquietly",
            ["submission_client"] = "holdonquietly",
            ["submission_client_version"] = AppVersion,
            ["music_service"] = "soundcloud.com",
        };
        if (p.Dur > 0) info["duration_ms"] = p.Dur * 1000;
        if (p.Url.StartsWith("https://soundcloud.com/", StringComparison.OrdinalIgnoreCase)) info["origin_url"] = p.Url;
        var l = new Dictionary<string, object>
        {
            ["track_metadata"] = new Dictionary<string, object> { ["artist_name"] = p.Artist, ["track_name"] = p.Track, ["additional_info"] = info },
        };
        if (withTime) l["listened_at"] = p.Ts;
        return l;
    }

    // HTTP status of one submit-listens call (0: no answer).
    static async Task<int> Submit(string type, List<Dictionary<string, object>> payload)
    {
        using var req = Request(HttpMethod.Post, "/1/submit-listens", token);
        req.Content = new StringContent(JsonSerializer.Serialize(new Dictionary<string, object> { ["listen_type"] = type, ["payload"] = payload }), Encoding.UTF8, "application/json");
        using var resp = await http.SendAsync(req);
        return (int)resp.StatusCode;
    }

    static void MarkDead()
    {
        if (dead) return;
        dead = true;
        Save();
        note = "";
        Program.Log("listenbrainz: token refused, reconnect needed (" + queue.Count + " plays kept)");
        Status();
    }

    static async Task PlayingNow(string artist, string track, int dur, string url)
    {
        try
        {
            int st = await Submit("playing_now", new List<Dictionary<string, object>> { Listen(new ScrobblePlay { Artist = artist, Track = track, Dur = dur, Url = url ?? "" }, false) });
            if (st == 401) MarkDead();
            else if (st == 200 && queue.Count > 0) _ = Flush();
        }
        catch { }
    }

    // Queued plays, oldest first, 100 a call; stops at the first failure.
    public static async Task Flush()
    {
        if (!Connected || dead || queue.Count == 0) return;
        if (Interlocked.Exchange(ref flushing, 1) == 1) return;
        int sent = 0;
        try
        {
            for (int round = 0; round < 60; round++)
            {
                var batch = queue.Peek(100);
                if (batch.Count == 0) break;
                int st = await Submit(batch.Count == 1 ? "single" : "import", batch.Select(p => Listen(p, true)).ToList());
                if (st == 200) { queue.Remove(batch); sent += batch.Count; continue; }
                if (st == 401) { MarkDead(); break; }
                if (st == 400)
                {
                    // something in it ListenBrainz won't take: one at a time, dropping only that
                    foreach (var one in batch)
                    {
                        int s1 = await Submit("single", new List<Dictionary<string, object>> { Listen(one, true) });
                        if (s1 == 200 || s1 == 400) { queue.Remove(new[] { one }); if (s1 == 200) sent++; else Program.Log("listenbrainz: dropped a play it refuses"); }
                        else { if (s1 == 401) MarkDead(); return; }
                    }
                    continue;
                }
                Program.Log("listenbrainz: plays not taken (HTTP " + st + "), " + queue.Count + " wait");
                break;   // rate-limited (429), down (5xx): later
            }
        }
        catch (Exception ex) { Program.Log("listenbrainz: send failed (" + ex.GetType().Name + "), " + queue.Count + " plays wait"); }
        finally
        {
            Interlocked.Exchange(ref flushing, 0);
            if (sent > 0) Program.Log("listenbrainz: " + sent + " plays sent, " + queue.Count + " wait");
            Status();
        }
    }

    static string AppVer()
    {
        try { var v = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version; return v == null ? "" : v.ToString(3); }
        catch { return ""; }
    }
}
