using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;

// What Last.fm and ListenBrainz share: when a play counts (PlayWatch), and the plays
// that haven't reached a service yet (PlayQueue), kept on disk so a play made offline,
// or while the service was down, goes out later instead of being lost.

sealed class ScrobblePlay
{
    public string Artist { get; set; } = "";
    public string Track { get; set; } = "";
    public long Ts { get; set; }          // unix seconds the play started
    public int Dur { get; set; }          // seconds, 0 = unknown
    public string Url { get; set; } = ""; // the public SoundCloud link (ListenBrainz shows it)
}

// Follows the player's ticks for one service. A play counts once it has been heard
// for half the song or 4 minutes, whichever comes first, on songs over 30 s (the rule
// Last.fm and ListenBrainz both ask for). Heard means played: the position moving on
// between ticks about as fast as the clock (at the speed it plays at). It used to go
// by the position alone, so a seek, SoundCloud picking a long mix up where you left
// it, or the app reopening mid-song counted at once: a mix resumed at 5:46 went to
// Last.fm 3 seconds in.
sealed class PlayWatch
{
    readonly int npEvery;                 // seconds between "now playing" updates
    string curTrack = "", curArtist = "";
    long curStart, lastNp, lastTick;
    bool counted;
    int curPos;
    double heard;                         // seconds of this play actually played
    // clocks (tests set their own): unix seconds, and a steady millisecond count
    internal Func<long> UnixNow = () => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    internal Func<long> TickMs = () => Environment.TickCount64;

    public PlayWatch(int nowPlayingEverySec) { npEvery = nowPlayingEverySec; }

    public void Reset() { curTrack = curArtist = ""; counted = false; lastNp = 0; curPos = 0; heard = 0; lastTick = 0; }

    // nowPlaying: tell the service what's on. play: a play that just counted.
    // rate: the playback speed (1 = normal).
    public (bool nowPlaying, ScrobblePlay play) Feed(string track, string artist, int pos, int dur, bool paused, string url, double rate = 1)
    {
        if (string.IsNullOrWhiteSpace(track) || string.IsNullOrWhiteSpace(artist)) return (false, null);
        long now = UnixNow(), tick = TickMs();
        // The same track again (repeat-one, or played once more): after it already
        // counted, its position jumps back to the start. That's a new play; keyed on
        // title + artist alone, every replay used to go unscrobbled.
        bool replay = track == curTrack && artist == curArtist && counted && pos < 15 && pos + 20 < curPos;
        if (track != curTrack || artist != curArtist || replay)
        {
            curTrack = track; curArtist = artist; counted = false; lastNp = 0;
            // The first report can come a few seconds in. Further in, it started
            // there (a seek, a resume): nothing of it was heard yet.
            int lead = pos >= 0 && pos <= 15 ? pos : 0;
            curStart = now - lead;
            heard = lead;
        }
        else if (!paused && lastTick > 0)
        {
            // Played since the last report: the position moved on, by no more than the
            // clock allows (plus a little: positions are whole seconds). A jump
            // forward is a seek, and going back adds nothing.
            double wall = (tick - lastTick) / 1000.0, moved = pos - curPos;
            if (moved > 0 && moved <= wall * Math.Max(1, rate) + 2) heard += moved;
        }
        curPos = pos;
        lastTick = tick;
        if (paused) return (false, null);
        bool np = false;
        if (now - lastNp > npEvery) { lastNp = now; np = true; }
        ScrobblePlay play = null;
        if (!counted && dur > 30 && heard >= Math.Min(dur / 2.0, 240))
        {
            counted = true;
            play = new ScrobblePlay { Artist = artist, Track = track, Ts = curStart, Dur = dur, Url = url ?? "" };
        }
        return (np, play);
    }
}

// Plays waiting for one service, oldest first, in <data>\<name>-queue.json. Thread-safe:
// the player feeds it on the UI thread while sends run on the thread pool.
sealed class PlayQueue
{
    readonly object gate = new object();
    readonly List<ScrobblePlay> plays = new List<ScrobblePlay>();
    readonly int max;
    readonly long maxAgeSec;
    string path = "";

    public PlayQueue(int maxPlays, int maxAgeDays) { max = maxPlays; maxAgeSec = maxAgeDays * 86400L; }

    public int Count { get { lock (gate) return plays.Count; } }

    public void Load(string file)
    {
        lock (gate)
        {
            path = file;
            plays.Clear();
            try
            {
                if (File.Exists(path))
                {
                    var list = JsonSerializer.Deserialize<List<ScrobblePlay>>(File.ReadAllText(path));
                    if (list != null) plays.AddRange(list.Where(p => p != null && !string.IsNullOrWhiteSpace(p.Track) && !string.IsNullOrWhiteSpace(p.Artist)));
                }
            }
            catch (Exception ex) { Program.Log("scrobble queue unreadable (" + Path.GetFileName(path) + "): " + ex.GetType().Name); }
            DropOldLocked();
        }
    }

    public void Add(ScrobblePlay p)
    {
        lock (gate)
        {
            plays.Add(p);
            if (plays.Count > max) plays.RemoveRange(0, plays.Count - max);   // the oldest go first
            SaveLocked();
        }
    }

    // The oldest n, still queued until Remove says they went out.
    public List<ScrobblePlay> Peek(int n)
    {
        lock (gate) { DropOldLocked(); return plays.Take(n).ToList(); }
    }

    public void Remove(IEnumerable<ScrobblePlay> sent)
    {
        lock (gate)
        {
            var set = new HashSet<ScrobblePlay>(sent);
            plays.RemoveAll(set.Contains);
            SaveLocked();
        }
    }

    public void Clear() { lock (gate) { plays.Clear(); SaveLocked(); } }

    // Last.fm ignores plays older than two weeks. ListenBrainz takes them from any day
    // (0 days: kept until they go), so nothing of its is thrown away for being old.
    void DropOldLocked()
    {
        if (maxAgeSec <= 0) return;
        long cut = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - maxAgeSec;
        if (plays.RemoveAll(p => p.Ts < cut) > 0) SaveLocked();
    }

    void SaveLocked()
    {
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            if (plays.Count == 0) { if (File.Exists(path)) File.Delete(path); return; }
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(plays));
            File.Move(tmp, path, true);
        }
        catch (Exception ex) { Program.Log("scrobble queue save failed: " + ex.GetType().Name); }
    }
}
