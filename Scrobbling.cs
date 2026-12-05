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

// Follows the player's ticks for one service. A play counts once it's past half the
// song or 4 minutes in, whichever comes first, on songs of 30 s or more (the rule both
// Last.fm and ListenBrainz ask for).
sealed class PlayWatch
{
    readonly int npEvery;                 // seconds between "now playing" updates
    string curTrack = "", curArtist = "";
    long curStart, lastNp;
    bool counted;
    int curPos;

    public PlayWatch(int nowPlayingEverySec) { npEvery = nowPlayingEverySec; }

    public void Reset() { curTrack = curArtist = ""; counted = false; lastNp = 0; curPos = 0; }

    // nowPlaying: tell the service what's on. play: a play that just counted.
    public (bool nowPlaying, ScrobblePlay play) Feed(string track, string artist, int pos, int dur, bool paused, string url)
    {
        if (string.IsNullOrWhiteSpace(track) || string.IsNullOrWhiteSpace(artist)) return (false, null);
        long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        // The same track again (repeat-one, or played once more): after it already
        // counted, its position jumps back to the start. That's a new play; keyed on
        // title + artist alone, every replay used to go unscrobbled.
        bool replay = track == curTrack && artist == curArtist && counted && pos < 15 && pos + 20 < curPos;
        if (track != curTrack || artist != curArtist || replay)
        {
            curTrack = track; curArtist = artist; counted = false; lastNp = 0;
            curStart = now - Math.Max(0, pos);
        }
        curPos = pos;
        if (paused) return (false, null);
        bool np = false;
        if (now - lastNp > npEvery) { lastNp = now; np = true; }
        ScrobblePlay play = null;
        if (!counted && dur >= 30 && pos >= Math.Min(dur / 2, 240))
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

    // Services ignore plays older than about two weeks.
    void DropOldLocked()
    {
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
