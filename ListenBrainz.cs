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
    // dead: the token itself is refused. held: the token is fine but the account can't take
    // plays ("email": no verified email, "paused"). ListenBrainz answers 401 to both, and
    // only submitting plays shows the second: validate-token says yes, then the first song
    // is refused. Taken for a dead token, that "disconnected" people one song in, for good.
    static volatile bool dead, busy;
    static volatile string held = "";
    static long lastCheck;                    // TickCount64 of the last look at a refused account
    static ScrobblePlay lastNow; static long lastNowAt;   // the song that came on last, to ask with when no play is waiting
    static readonly PlayWatch watch = new PlayWatch(300);   // "playing now" once a song (it lasts the song's length there)
    static readonly PlayQueue queue = new PlayQueue(20000, 0);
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
        retry = new Timer(_ => { if (dead || held.Length > 0) _ = Recheck(false); else if (queue.Count > 0) _ = Flush(); }, null, TimeSpan.FromSeconds(25), TimeSpan.FromMinutes(5));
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
            ["dead"] = dead, ["held"] = held, ["busy"] = busy, ["note"] = note,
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
                token = t; user = name; dead = false; held = ""; note = "";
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
        token = ""; user = ""; dead = false; held = ""; note = "";
        Save();
        queue.Clear();
        watch.Reset();
        Status();
    }

    public static void Track(string track, string artist, int pos, int dur, bool paused, string url, double rate = 1)
    {
        if (!Connected) return;
        var (np, play) = watch.Feed(track, artist, pos, dur, paused, url, rate);
        if (np)
        {
            lastNow = new ScrobblePlay { Artist = artist, Track = track, Dur = dur, Url = url ?? "" }; lastNowAt = Environment.TickCount64;
            if (!dead && held.Length == 0) _ = PlayingNow(lastNow);
        }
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

    // HTTP status of one submit-listens call (0: no answer). A 401 is sorted out here
    // (Refused): the token, or the account behind it.
    static async Task<int> Submit(string type, List<Dictionary<string, object>> payload)
    {
        using var req = Request(HttpMethod.Post, "/1/submit-listens", token);
        req.Content = new StringContent(JsonSerializer.Serialize(new Dictionary<string, object> { ["listen_type"] = type, ["payload"] = payload }), Encoding.UTF8, "application/json");
        using var resp = await http.SendAsync(req);
        if ((int)resp.StatusCode == 401) Refused(await resp.Content.ReadAsStringAsync());
        return (int)resp.StatusCode;
    }

    // Why it said 401, from its own words ("...does not have a verified email address",
    // "User account is paused..."); anything else is the token.
    internal static string WhyRefused(string body)
    {
        string e = body ?? "";
        try { using var d = JsonDocument.Parse(e); e = Str(d.RootElement, "error"); } catch { }
        if (e.Contains("email", StringComparison.OrdinalIgnoreCase)) return "email";
        if (e.Contains("paused", StringComparison.OrdinalIgnoreCase)) return "paused";
        return "";
    }
    static void Refused(string body)
    {
        lastCheck = Environment.TickCount64;
        string why = WhyRefused(body);
        if (why.Length == 0) { held = ""; MarkDead(); return; }
        bool news = held != why || dead;
        held = why;
        if (dead) { dead = false; Save(); }
        if (!news) return;
        Program.Log("listenbrainz: the account can't take plays yet (" + why + "), " + queue.Count + " kept");
        Status();
    }

    // A refused account is looked at again every half hour, on every start and from the
    // Settings button: a verified email or an unpaused account sends everything kept,
    // with nothing to reconnect. (A token marked dead by an older version of the app gets
    // the same second look.)
    public static async Task Recheck(bool now)
    {
        if (!Connected || busy || (!dead && held.Length == 0)) return;
        if (!now && lastCheck != 0 && Environment.TickCount64 - lastCheck < 30 * 60 * 1000) return;
        lastCheck = Environment.TickCount64;
        if (now) { busy = true; Status(); }
        try
        {
            if (dead)
            {
                using var req = Request(HttpMethod.Get, "/1/validate-token", token);
                using var resp = await http.SendAsync(req);
                using var d = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                if (!(d.RootElement.TryGetProperty("valid", out var v) && v.ValueKind == JsonValueKind.True)) return;
            }
            if (queue.Count == 0)
            {
                // no play waiting to ask with: ask with the song that's on
                var on = lastNow;
                if (on != null && Environment.TickCount64 - lastNowAt < Math.Max(on.Dur, 300) * 1000L) { await PlayingNow(on); return; }
                // nor a song: the next one finds out. Looking on its own it leaves a held
                // account as it was, or the same warning would pop up again each time.
                if (!dead && !now) return;
                bool was = dead; dead = false; held = "";
                if (was) Save();
                return;
            }
            await Flush(true);
        }
        catch (Exception ex) { Program.Log("listenbrainz: second look failed (" + ex.GetType().Name + ")"); }
        finally { if (now) busy = false; Status(); }
    }
    // It took something: whatever was wrong is over.
    static void Accepted()
    {
        if (!dead && held.Length == 0) return;
        bool was = dead; dead = false; held = "";
        if (was) Save();
        Program.Log("listenbrainz: the account takes plays again");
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

    static async Task PlayingNow(ScrobblePlay song)
    {
        try
        {
            int st = await Submit("playing_now", new List<Dictionary<string, object>> { Listen(song, false) });
            if (st == 200) { Accepted(); if (queue.Count > 0) _ = Flush(); }
        }
        catch { }
    }

    // Queued plays, oldest first, 100 a call; stops at the first failure.
    public static async Task Flush(bool again = false)
    {
        if (!Connected || queue.Count == 0 || (!again && (dead || held.Length > 0))) return;
        if (Interlocked.Exchange(ref flushing, 1) == 1) return;
        int sent = 0;
        try
        {
            for (int round = 0; round < 60; round++)
            {
                var batch = queue.Peek(100);
                if (batch.Count == 0) break;
                int st = await Submit(batch.Count == 1 ? "single" : "import", batch.Select(p => Listen(p, true)).ToList());
                if (st == 200) { Accepted(); queue.Remove(batch); sent += batch.Count; continue; }
                if (st == 401) break;
                if (st == 400)
                {
                    // something in it ListenBrainz won't take: one at a time, dropping only that
                    foreach (var one in batch)
                    {
                        int s1 = await Submit("single", new List<Dictionary<string, object>> { Listen(one, true) });
                        if (s1 == 200) Accepted();
                        if (s1 == 200 || s1 == 400) { queue.Remove(new[] { one }); if (s1 == 200) sent++; else Program.Log("listenbrainz: dropped a play it refuses"); }
                        else return;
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

    // A song liked on SoundCloud is loved here too (score 1), and the love taken back
    // (score 0) with the like. ListenBrainz loves a recording, not a name: the one your
    // own listens of the song were filed under, else MusicBrainz's when its lookup names
    // the same song. A song liked before its play counted has no listen yet, so it's
    // looked for once more 10 minutes later.
    public static async Task Love(string artist, string track, bool on)
    {
        if (!Connected || dead || held.Length > 0 || string.IsNullOrWhiteSpace(artist) || string.IsNullOrWhiteSpace(track)) return;
        for (int i = 0; i < 2; i++)
        {
            if (i > 0) await Task.Delay(TimeSpan.FromMinutes(10));
            if (!Connected || dead || held.Length > 0) return;
            try
            {
                var (kind, id) = await FindRecording(artist, track);
                if (kind == null) continue;
                using var req = Request(HttpMethod.Post, "/1/feedback/recording-feedback", token);
                req.Content = new StringContent(JsonSerializer.Serialize(new Dictionary<string, object> { [kind] = id, ["score"] = on ? 1 : 0 }), Encoding.UTF8, "application/json");
                using var resp = await http.SendAsync(req);
                int st = (int)resp.StatusCode;
                if (st == 200) { Program.Log("listenbrainz: " + (on ? "loved" : "unloved") + " a song"); return; }
                if (st == 401) { MarkDead(); return; }
                Program.Log("listenbrainz: love not taken (HTTP " + st + ")");
                return;
            }
            catch (Exception ex) { Program.Log("listenbrainz: love failed (" + ex.GetType().Name + ")"); }
        }
    }

    static bool Same(string a, string b) => string.Equals((a ?? "").Trim(), (b ?? "").Trim(), StringComparison.OrdinalIgnoreCase);
    static string Str(JsonElement e, string k) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

    static async Task<(string kind, string id)> FindRecording(string artist, string track)
    {
        if (user.Length > 0)
        {
            using var req = Request(HttpMethod.Get, "/1/user/" + Uri.EscapeDataString(user) + "/listens?count=100", token);
            using var resp = await http.SendAsync(req);
            if ((int)resp.StatusCode == 401) { MarkDead(); return (null, null); }
            if (resp.IsSuccessStatusCode)
            {
                using var d = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                if (d.RootElement.TryGetProperty("payload", out var p) && p.TryGetProperty("listens", out var ls) && ls.ValueKind == JsonValueKind.Array)
                    foreach (var l in ls.EnumerateArray())
                    {
                        if (!l.TryGetProperty("track_metadata", out var m) || !Same(Str(m, "artist_name"), artist) || !Same(Str(m, "track_name"), track)) continue;
                        string msid = Str(l, "recording_msid");
                        if (msid.Length == 0 && m.TryGetProperty("additional_info", out var ai)) msid = Str(ai, "recording_msid");
                        if (msid.Length > 0) return ("recording_msid", msid);
                    }
            }
        }
        using var lq = Request(HttpMethod.Get, "/1/metadata/lookup/?artist_name=" + Uri.EscapeDataString(artist) + "&recording_name=" + Uri.EscapeDataString(track), token);
        using var lr = await http.SendAsync(lq);
        if (lr.IsSuccessStatusCode)
        {
            using var d = JsonDocument.Parse(await lr.Content.ReadAsStringAsync());
            var r = d.RootElement;
            string mbid = Str(r, "recording_mbid");
            // only the same song: the lookup answers its nearest guess
            if (mbid.Length > 0 && Same(Str(r, "recording_name"), track) && Same(Str(r, "artist_credit_name"), artist)) return ("recording_mbid", mbid);
        }
        return (null, null);
    }

    static string AppVer()
    {
        try { var v = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version; return v == null ? "" : v.ToString(3); }
        catch { return ""; }
    }
}
