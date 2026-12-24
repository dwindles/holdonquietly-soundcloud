using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

// Last.fm scrobbling. The app signs every call with the shared secret here in the
// host (never exposed to the page). Flow: connect once (browser approval -> session
// key, saved to disk), then every played track updates now-playing + scrobbles once
// it passes Last.fm's threshold (>30s long and half-played, or 4 minutes in).
//
// A scrobble goes into a queue on disk first (lastfm-queue.json) and leaves it only
// once Last.fm took it: offline, or with Last.fm down, plays used to be lost. A
// session Last.fm no longer accepts (access revoked) shows as "Reconnect" in Settings
// instead of quietly failing every scrobble; the queue waits for the reconnect.
static class LastFm
{
    const string API_KEY = "7eed2a5f7d002e9d583a6c7c90e9b73c";
    const string SECRET = "5d4bdd062520e6c7aeeac4bae91ba6c7";
    // Tests point this at a stand-in (HOQ_LASTFM_ROOT); a test copy scrobbles only then.
    static readonly string ROOT = Environment.GetEnvironmentVariable("HOQ_LASTFM_ROOT") is string r && r.Length > 0 ? r : "https://ws.audioscrobbler.com/2.0/";
    public static bool TestRoot => !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("HOQ_LASTFM_ROOT"));
    static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };

    static string sk = "";
    static string user = "";
    static string path = "";
    static volatile bool dead;                 // Last.fm refused the session key: reconnect needed
    static readonly PlayWatch watch = new PlayWatch(25);
    static readonly PlayQueue queue = new PlayQueue(2000, 14);   // Last.fm takes ~2800 a day, and nothing older than 14 days
    static int flushing;
    static Timer retry;

    // Program sets this to push the state to the page: connected, user, plays waiting, reconnect needed.
    public static Action<bool, string, int, bool> OnStatus;

    public static bool Connected => !string.IsNullOrEmpty(sk);
    public static string User => user;

    public static void Load(string userDataDir)
    {
        try
        {
            // The session key is a login, so it's kept DPAPI-sealed in lastfm.dat.
            // An older plain-text lastfm.json is read once, re-saved sealed, then deleted.
            path = Path.Combine(userDataDir, "lastfm.dat");
            string old = Path.Combine(userDataDir, "lastfm.json");
            string json = null;
            if (File.Exists(path)) json = Encoding.UTF8.GetString(HoqAccount.Unprotect(File.ReadAllBytes(path)));
            else if (File.Exists(old)) json = File.ReadAllText(old);
            if (json != null)
            {
                var j = JsonDocument.Parse(json).RootElement;
                if (j.TryGetProperty("sk", out var s)) sk = s.GetString() ?? "";
                if (j.TryGetProperty("user", out var u)) user = u.GetString() ?? "";
                if (j.TryGetProperty("dead", out var d) && d.ValueKind == JsonValueKind.True) dead = true;
            }
            if (File.Exists(old) && Save()) File.Delete(old);
        }
        catch { }
        queue.Load(Path.Combine(userDataDir, "lastfm-queue.json"));
        // Plays left from last time go out once the app has settled; then every 5 minutes
        // while any wait (a send that fails just leaves them queued).
        retry = new Timer(_ => { if (queue.Count > 0) _ = Flush(); }, null, TimeSpan.FromSeconds(20), TimeSpan.FromMinutes(5));
    }

    static bool Save()
    {
        try
        {
            string tmp = path + ".tmp";
            File.WriteAllBytes(tmp, HoqAccount.Protect(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { sk, user, dead }))));
            File.Move(tmp, path, true);
            return true;
        }
        catch { return false; }
    }

    static string Sig(SortedDictionary<string, string> p)
    {
        var sb = new StringBuilder();
        // Last.fm signs the parameters in plain byte order. A SortedDictionary sorts
        // by the culture's rules, which agree for today's names but not in general
        // (underscores, case, and "artist[10]" before "artist[2]"): one new parameter
        // could have failed every call.
        foreach (var kv in p.OrderBy(kv => kv.Key, StringComparer.Ordinal)) sb.Append(kv.Key).Append(kv.Value);
        sb.Append(SECRET);
        using var md5 = MD5.Create();
        return string.Concat(md5.ComputeHash(Encoding.UTF8.GetBytes(sb.ToString())).Select(b => b.ToString("x2")));
    }

    static async Task<string> Call(SortedDictionary<string, string> p, bool post)
    {
        p["api_key"] = API_KEY;
        string sig = Sig(p); // sign BEFORE adding api_sig/format
        var form = p.Select(kv => new KeyValuePair<string, string>(kv.Key, kv.Value)).ToList();
        form.Add(new("api_sig", sig));
        form.Add(new("format", "json"));
        if (post)
        {
            using var res = await http.PostAsync(ROOT, new FormUrlEncodedContent(form));
            return await res.Content.ReadAsStringAsync();
        }
        string qs = string.Join("&", form.Select(kv => Uri.EscapeDataString(kv.Key) + "=" + Uri.EscapeDataString(kv.Value)));
        return await http.GetStringAsync(ROOT + "?" + qs);
    }

    // Last.fm's error number in an answer (0 = none).
    static int ErrorOf(string body)
    {
        try
        {
            using var d = JsonDocument.Parse(body);
            return d.RootElement.ValueKind == JsonValueKind.Object && d.RootElement.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.Number ? e.GetInt32() : 0;
        }
        catch { return -1; }   // not JSON: Last.fm (or the way there) is having trouble
    }

    // 9: the session key is no good (access revoked); 4: authentication failed.
    static bool IsDead(int err) => err == 9 || err == 4;

    static void MarkDead()
    {
        if (dead) return;
        dead = true;
        Save();
        Program.Log("lastfm: session refused, reconnect needed (" + queue.Count + " plays kept)");
        Status();
    }

    public static async Task Connect()
    {
        try
        {
            var tok = JsonDocument.Parse(await Call(new SortedDictionary<string, string> { ["method"] = "auth.getToken" }, false))
                .RootElement.GetProperty("token").GetString();
            string authUrl = "https://www.last.fm/api/auth/?api_key=" + API_KEY + "&token=" + tok;
            // a stand-in service approves by itself: no browser
            if (TestRoot) Program.Log("lastfm: test sign-in, no browser");
            else try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(authUrl) { UseShellExecute = true }); } catch { }

            for (int i = 0; i < 50; i++) // ~2.5 min for the user to approve in the browser
            {
                await Task.Delay(3000);
                try
                {
                    var root = JsonDocument.Parse(await Call(
                        new SortedDictionary<string, string> { ["method"] = "auth.getSession", ["token"] = tok }, false)).RootElement;
                    if (root.TryGetProperty("session", out var sess))
                    {
                        sk = sess.GetProperty("key").GetString() ?? "";
                        user = sess.GetProperty("name").GetString() ?? "";
                        dead = false;
                        Save();
                        Status();
                        _ = Flush();   // plays kept while the session was refused
                        return;
                    }
                }
                catch { } // "unauthorized token" until the user approves — keep polling
            }
            Status();
        }
        catch { Status(); }
    }

    public static void Disconnect()
    {
        sk = ""; user = ""; dead = false; Save();
        queue.Clear();   // they belonged to that account
        watch.Reset();
        Status();
    }

    public static void Status() => OnStatus?.Invoke(Connected, user, queue.Count, dead);

    // --- scrobble state driven by the same rpc ticks that feed Discord/SMTC ---
    public static void Track(string track, string artist, int pos, int dur, bool paused, double rate = 1)
    {
        if (!Connected) return;
        var (np, play) = watch.Feed(track, artist, pos, dur, paused, "", rate);
        if (np && !dead) _ = NowPlaying(artist, track, dur);
        if (play != null)
        {
            queue.Add(play);
            _ = Flush();
        }
    }

    static async Task NowPlaying(string artist, string track, int dur)
    {
        var p = new SortedDictionary<string, string> { ["method"] = "track.updateNowPlaying", ["artist"] = artist, ["track"] = track, ["sk"] = sk };
        if (dur > 0) p["duration"] = dur.ToString();
        try
        {
            int err = ErrorOf(await Call(p, true));
            if (IsDead(err)) MarkDead();
            else if (err == 0 && queue.Count > 0) _ = Flush();   // Last.fm answers again: send what waited
        }
        catch { }
    }

    // Send queued plays, oldest first, 50 a call (Last.fm's batch size). Stops at the
    // first failure and leaves the rest queued for the next try.
    public static async Task Flush()
    {
        if (!Connected || dead || queue.Count == 0) return;
        if (Interlocked.Exchange(ref flushing, 1) == 1) return;
        int sent = 0;
        try
        {
            for (int round = 0; round < 60; round++)
            {
                var batch = queue.Peek(50);
                if (batch.Count == 0) break;
                int err = await ScrobbleBatch(batch);
                if (err == 0) { queue.Remove(batch); sent += batch.Count; continue; }
                if (IsDead(err)) { MarkDead(); break; }
                if (err == 6)
                {
                    // Last.fm refused something in it ("invalid parameters"): one at a
                    // time, so only the play it won't take is dropped.
                    foreach (var one in batch)
                    {
                        int e1 = await ScrobbleBatch(new List<ScrobblePlay> { one });
                        if (e1 == 0 || e1 == 6) { queue.Remove(new[] { one }); if (e1 == 0) sent++; else Program.Log("lastfm: dropped a play it refuses: " + one.Artist + " - " + one.Track); }
                        else { if (IsDead(e1)) MarkDead(); return; }
                    }
                    continue;
                }
                Program.Log("lastfm: scrobble not taken (error " + err + "), " + queue.Count + " plays wait");
                break;   // offline (11/16), rate-limited (29) or anything else: later
            }
        }
        catch (Exception ex) { Program.Log("lastfm: send failed (" + ex.GetType().Name + "), " + queue.Count + " plays wait"); }
        finally
        {
            Interlocked.Exchange(ref flushing, 0);
            if (sent > 0) Program.Log("lastfm: " + sent + " plays sent, " + queue.Count + " wait");
            Status();
        }
    }

    // A song liked on SoundCloud is loved here too, and unloved when the like is taken
    // back (Settings → Scrobbling → Love what you like; the page notices the likes).
    // Tried a few times over a couple of minutes, then let go: a love isn't a play.
    public static async Task Love(string artist, string track, bool on)
    {
        if (!Connected || dead || string.IsNullOrWhiteSpace(artist) || string.IsNullOrWhiteSpace(track)) return;
        string why = "";
        for (int i = 0; i < 3; i++)
        {
            try
            {
                int err = ErrorOf(await Call(new SortedDictionary<string, string>
                    { ["method"] = on ? "track.love" : "track.unlove", ["artist"] = artist, ["track"] = track, ["sk"] = sk }, true));
                if (err == 0) { Program.Log("lastfm: " + (on ? "loved" : "unloved") + " a song"); return; }
                if (IsDead(err)) { MarkDead(); return; }
                if (err == 6) return;   // Last.fm doesn't know the song: nothing to love
                why = "error " + err;
            }
            catch (Exception ex) { why = ex.GetType().Name; }
            await Task.Delay(TimeSpan.FromSeconds(30 * (i + 1)));
        }
        Program.Log("lastfm: couldn't " + (on ? "love" : "unlove") + " a song (" + why + ")");
    }

    // One track.scrobble call for up to 50 plays: 0 when Last.fm took them.
    static async Task<int> ScrobbleBatch(List<ScrobblePlay> batch)
    {
        var p = new SortedDictionary<string, string> { ["method"] = "track.scrobble", ["sk"] = sk };
        for (int i = 0; i < batch.Count; i++)
        {
            var s = batch[i];
            p["artist[" + i + "]"] = s.Artist;
            p["track[" + i + "]"] = s.Track;
            p["timestamp[" + i + "]"] = s.Ts.ToString();
            if (s.Dur > 0) p["duration[" + i + "]"] = s.Dur.ToString();
        }
        string body = await Call(p, true);
        int err = ErrorOf(body);
        if (err == 0 && !body.Contains("\"scrobbles\"")) return -1;   // an answer that isn't Last.fm's
        return err;
    }
}
