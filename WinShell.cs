using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Shell;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using Windows.Media;
using Windows.Storage.Streams;
using WF = System.Windows.Forms;
using GDI = System.Drawing;

// The app's place in Windows: the media controls (volume flyout, lock screen), the
// window's size and place, the taskbar icon's menu and progress, the tray menu, your
// own shortcuts, starting with Windows, pausing on lock, and coming back by itself
// after a browser crash. The page side is preload.js, "Windows" (hoqWinStart).
partial class Program
{
    // ---- what's kept for this PC (windows.json in the data folder) ----
    internal sealed class WinData
    {
        public int X { get; set; }
        public int Y { get; set; }
        public int W { get; set; }          // 0: nothing remembered yet
        public int H { get; set; }
        public bool Max { get; set; }
        public bool KeysOn { get; set; }
        public Dictionary<string, WinKey> Keys { get; set; } = new();
        public List<WinSong> Recent { get; set; } = new();
        public List<long> Crashes { get; set; } = new();
        public WinSong Resume { get; set; }   // the song to carry on with after a restart
    }
    internal sealed class WinKey { public int Mods { get; set; } public int Vk { get; set; } public string Label { get; set; } = ""; }
    internal sealed class WinSong { public string T { get; set; } = ""; public string A { get; set; } = ""; public string P { get; set; } = ""; public int Pos { get; set; } public long At { get; set; } }

    static WinData wd = new();
    static string WinFile => Path.Combine(EarlyDataDir(), "windows.json");
    // DataDir is set in Init; the window is placed before that.
    static string EarlyDataDir()
    {
        string d = Environment.GetEnvironmentVariable("HOQ_DATADIR");
        return string.IsNullOrWhiteSpace(d) ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SoundCloudApp") : d;
    }
    static void LoadWin()
    {
        try { if (File.Exists(WinFile)) wd = JsonSerializer.Deserialize<WinData>(File.ReadAllText(WinFile)) ?? new(); } catch { wd = new(); }
        wd.Keys ??= new(); wd.Recent ??= new(); wd.Crashes ??= new();
    }
    static DispatcherTimer winSave;
    static void SaveWinSoon()
    {
        if (winSave == null)
        {
            winSave = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(900) };
            winSave.Tick += (s, e) => { winSave.Stop(); NotePlace(); SaveWin(); };
        }
        winSave.Stop(); winSave.Start();
    }
    static void SaveWin()
    {
        try
        {
            Directory.CreateDirectory(EarlyDataDir());
            string tmp = WinFile + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(wd));
            File.Move(tmp, WinFile, true);
        }
        catch { }
    }

    // ---- one app: starting it again brings up the one that's open ----
    static Mutex oneApp;
    static bool AnotherRunning()
    {
        // The lock is there from the first moment. The pipe is what the launch is handed to,
        // and is seen even where the lock isn't (a copy started from inside another app's package).
        bool there = false;
        try { oneApp = new Mutex(false, @"Local\" + LinkPipeName(), out bool mine); there = !mine; } catch { }
        if (there) return true;
        try { string n = LinkPipeName(); return Directory.EnumerateFiles(@"\\.\pipe\").Any(f => f.EndsWith(n, StringComparison.OrdinalIgnoreCase)); } catch { return false; }
    }
    // What a launch asks for. Not a holdonquietly:// link on purpose: any website can
    // open those, and it must not be able to press Like or start a jam.
    static string DoArg()
    {
        foreach (var a in Environment.GetCommandLineArgs().Skip(1))
            if (a.StartsWith("--do=", StringComparison.Ordinal)) return "do:" + a.Substring(5);
        return null;
    }
    static bool HasArg(string name) => Environment.GetCommandLineArgs().Skip(1).Any(a => string.Equals(a, name, StringComparison.OrdinalIgnoreCase));
    // "--restarted=<pid>": this replaces a copy whose browser crashed; let it go first.
    static bool WaitForOld()
    {
        foreach (var a in Environment.GetCommandLineArgs().Skip(1))
            if (a.StartsWith("--restarted=", StringComparison.Ordinal) && int.TryParse(a.Substring(12), out int pid))
            {
                try { using var p = Process.GetProcessById(pid); p.WaitForExit(15000); } catch { }
                return true;
            }
        return false;
    }

    static readonly Regex SongPath = new(@"^/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$");
    // From the taskbar menu, the tray, a shortcut, or a second launch.
    static void RunDo(string what)
    {
        Log("do: " + (what.StartsWith("song:") ? "song" : what));
        void Up() { if (!win.IsVisible || win.WindowState == WindowState.Minimized) ShowFromTray(); else win.Activate(); }
        switch (what)
        {
            case "none": return;
            case "show": Up(); return;
            case "showhide":
                if (win.IsVisible && win.WindowState != WindowState.Minimized && GetForegroundWindow() == Hwnd) win.Hide(); else Up();
                return;
            case "likes": case "jam": Up(); PageCmd(what); return;
            case "mini": if (!win.IsVisible || win.WindowState == WindowState.Minimized) ShowFromTray(); PageCmd(what); return;
            case "like": case "playpause": case "next": case "prev": case "volup": case "voldown": PageCmd(what); return;
        }
        if (what.StartsWith("song:") && SongPath.IsMatch(what.Substring(5)))
        {
            Up();
            RunPageJs("window.__hoqPlayPath && window.__hoqPlayPath(" + JsonSerializer.Serialize(what.Substring(5)) + ")");
        }
    }
    static void PageCmd(string c) => RunPageJs("window.__hoqCmd && window.__hoqCmd(" + JsonSerializer.Serialize(c) + ")");

    // ---- the window comes back where it was ----
    [DllImport("user32.dll")] static extern IntPtr MonitorFromRect(ref RECT r, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    static bool placed;
    static void PlaceWindow()
    {
        try
        {
            if (wd.W >= 400 && wd.H >= 300)
            {
                new WindowInteropHelper(win).EnsureHandle();
                var r = new RECT { Left = wd.X, Top = wd.Y, Right = wd.X + wd.W, Bottom = wd.Y + wd.H };
                bool gone = MonitorFromRect(ref r, 0) == IntPtr.Zero;      // that monitor isn't there any more
                var mi = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
                if (GetMonitorInfo(MonitorFromRect(ref r, 2 /* NEAREST */), ref mi))
                {
                    var wa = mi.rcWork; int aw = wa.Right - wa.Left, ah = wa.Bottom - wa.Top;
                    int w = Math.Min(wd.W, aw), h = Math.Min(wd.H, ah);
                    int x = gone ? wa.Left + (aw - w) / 2 : wd.X, y = gone ? wa.Top + (ah - h) / 2 : wd.Y;
                    // enough of the top bar stays on screen to take hold of it
                    x = Math.Clamp(x, wa.Left - w + 200, wa.Right - 200);
                    y = Math.Clamp(y, wa.Top, wa.Bottom - 60);
                    MovePx(x, y, w, h);
                }
            }
        }
        catch (Exception ex) { Log("window place: " + ex.GetType().Name); }
        // read once it has settled (SaveWinSoon): maximizing moves the window before it's marked as maximized
        win.LocationChanged += (s, e) => SaveWinSoon();
        win.SizeChanged += (s, e) => SaveWinSoon();
        placed = true;
    }
    static void NotePlace()
    {
        try
        {
            // the compact player and a minimized window aren't the window's own place
            if (!placed || miniOn || win.WindowState != WindowState.Normal || !win.IsVisible) return;
            wd.Max = maxed;
            if (maxed)
            {
                double k = DpiScale();
                if (restoreBounds.Width > 0) { wd.X = (int)(restoreBounds.X * k); wd.Y = (int)(restoreBounds.Y * k); wd.W = (int)(restoreBounds.Width * k); wd.H = (int)(restoreBounds.Height * k); }
            }
            else if (GetWindowRect(Hwnd, out RECT r) && r.Right - r.Left >= 400 && r.Bottom - r.Top >= 300 && r.Left > -30000)
            { wd.X = r.Left; wd.Y = r.Top; wd.W = r.Right - r.Left; wd.H = r.Bottom - r.Top; }
        }
        catch { }
    }

    // ---- Windows' media controls ----
    // The app's own entry, so the volume flyout and the lock screen say holdonquietly
    // with the cover and a seek bar that works. The browser inside makes one too, named
    // msedgewebview2.exe: it's switched off when this one is up (Init, MediaArgs).
    static SystemMediaTransportControls smtc;
    internal static string MediaArgs = "";
    static void SetupMediaControls()
    {
        try
        {
            smtc = SystemMediaTransportControlsInterop.GetForWindow(Hwnd);
            smtc.IsPlayEnabled = smtc.IsPauseEnabled = smtc.IsNextEnabled = smtc.IsPreviousEnabled = smtc.IsStopEnabled = true;
            smtc.ButtonPressed += (s, e) =>
            {
                string a = e.Button switch
                {
                    SystemMediaTransportControlsButton.Play => "play", SystemMediaTransportControlsButton.Pause => "pause",
                    SystemMediaTransportControlsButton.Next => "next", SystemMediaTransportControlsButton.Previous => "prev",
                    SystemMediaTransportControlsButton.Stop => "stop", _ => null,
                };
                if (a != null) win.Dispatcher.InvokeAsync(() => RunPageJs("window.__hoqMedia && window.__hoqMedia('" + a + "')"));
            };
            smtc.PlaybackPositionChangeRequested += (s, e) =>
            {
                int sec = (int)Math.Round(e.RequestedPlaybackPosition.TotalSeconds);
                win.Dispatcher.InvokeAsync(() => PageCmd("seek:" + sec));
            };
            smtc.IsEnabled = false;   // until there's a song
            MediaArgs = "--disable-features=HardwareMediaKeyHandling";
        }
        catch (Exception ex) { smtc = null; MediaArgs = ""; Log("media controls: " + ex.GetType().Name + " " + ex.Message); }
    }

    sealed class NowSong
    {
        public string Title = "", Artist = "", Cover = "", Path = "";
        public double Pos, Dur, Rate = 1;
        public bool Paused = true, Progress, LockPause;
        public long At;   // Environment.TickCount64 when Pos was true
        public double PosNow => Math.Min(Dur > 0 ? Dur : double.MaxValue, Pos + (Paused ? 0 : (Environment.TickCount64 - At) / 1000.0 * Rate));
    }
    static NowSong now = new();
    static string smtcSong = "";
    // "media:{...}" from the page: what's on, on every change and every few seconds.
    static void OnMediaMessage(string json)
    {
        try
        {
            using var d = JsonDocument.Parse(json);
            var r = d.RootElement;
            double N(string k, double def) => r.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : def;
            var n = new NowSong
            {
                Title = Cut(Prop(r, "title")), Artist = Cut(Prop(r, "artist")), Cover = Prop(r, "cover"), Path = Prop(r, "path"),
                Pos = Math.Max(0, N("pos", 0)), Dur = Math.Max(0, N("dur", 0)), Rate = Math.Clamp(N("rate", 1), 0.25, 4),
                Paused = PropBool(r, "paused", true), Progress = PropBool(r, "progress", false), LockPause = PropBool(r, "lockPause", false),
                At = Environment.TickCount64,
            };
            if (!SongPath.IsMatch(n.Path)) n.Path = "";
            RemoteFromMedia(PropBool(r, "remote", false), (int)Math.Round(N("vol", -1)));
            bool newSong = n.Title != now.Title || n.Artist != now.Artist;
            now = n;
            ShowInMediaControls();
            ShowTaskbarProgress();
            try { if (tray != null) tray.Text = TrayText(); } catch { }
            if (n.Title.Length > 0 && n.Path.Length > 0 && !n.Paused && (newSong || wd.Recent.Count == 0 || wd.Recent[0].P != n.Path)) RememberSong(n);
        }
        catch (Exception ex) { Log("media msg: " + ex.GetType().Name); }
    }
    static string Cut(string s) { s = (s ?? "").Trim(); return s.Length > 300 ? s.Substring(0, 300) : s; }

    static void ShowInMediaControls()
    {
        if (smtc == null) return;
        try
        {
            if (now.Title.Length == 0) { if (smtc.IsEnabled) { smtc.PlaybackStatus = MediaPlaybackStatus.Closed; smtc.DisplayUpdater.ClearAll(); smtc.DisplayUpdater.Update(); smtc.IsEnabled = false; } smtcSong = ""; return; }
            smtc.IsEnabled = true;
            string key = now.Title + "\n" + now.Artist + "\n" + now.Cover;
            if (key != smtcSong)
            {
                smtcSong = key;
                var u = smtc.DisplayUpdater;
                u.ClearAll();
                u.Type = MediaPlaybackType.Music;
                u.MusicProperties.Title = now.Title;
                u.MusicProperties.Artist = now.Artist;
                // SoundCloud's own covers only
                if (Uri.TryCreate(now.Cover.Replace("-t200x200.", "-t500x500.").Replace("-large.", "-t500x500."), UriKind.Absolute, out var c) && c.Scheme == Uri.UriSchemeHttps && c.Host.EndsWith(".sndcdn.com", StringComparison.OrdinalIgnoreCase))
                    u.Thumbnail = RandomAccessStreamReference.CreateFromUri(c);
                u.Update();
            }
            smtc.PlaybackStatus = now.Paused ? MediaPlaybackStatus.Paused : MediaPlaybackStatus.Playing;
            smtc.PlaybackRate = now.Rate;
            smtc.UpdateTimelineProperties(new SystemMediaTransportControlsTimelineProperties
            {
                StartTime = TimeSpan.Zero, MinSeekTime = TimeSpan.Zero,
                EndTime = TimeSpan.FromSeconds(now.Dur), MaxSeekTime = TimeSpan.FromSeconds(now.Dur),
                Position = TimeSpan.FromSeconds(Math.Min(now.Pos, now.Dur > 0 ? now.Dur : now.Pos)),
            });
        }
        catch (Exception ex) { Log("media controls: " + ex.GetType().Name); }
    }

    // ---- the song's progress on the taskbar icon (Settings → Windows, off) ----
    static DispatcherTimer progTimer;
    static void ShowTaskbarProgress()
    {
        try
        {
            var t = win.TaskbarItemInfo;
            if (t == null) return;
            bool on = now.Progress && now.Title.Length > 0 && now.Dur > 0;
            if (progTimer == null) { progTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) }; progTimer.Tick += (s, e) => PaintProgress(); }
            if (!on) { progTimer.Stop(); if (t.ProgressState != TaskbarItemProgressState.None) t.ProgressState = TaskbarItemProgressState.None; return; }
            t.ProgressState = now.Paused ? TaskbarItemProgressState.Paused : TaskbarItemProgressState.Normal;
            PaintProgress();
            if (now.Paused) progTimer.Stop(); else if (!progTimer.IsEnabled) progTimer.Start();
        }
        catch { }
    }
    static void PaintProgress() { try { if (now.Dur > 0) win.TaskbarItemInfo.ProgressValue = Math.Clamp(now.PosNow / now.Dur, 0.005, 1); } catch { } }

    // ---- right-click on the taskbar icon ----
    const int RECENT_MAX = 8;
    static void RememberSong(NowSong n)
    {
        wd.Recent.RemoveAll(x => x.P == n.Path);
        wd.Recent.Insert(0, new WinSong { T = n.Title, A = n.Artist, P = n.Path });
        if (wd.Recent.Count > RECENT_MAX) wd.Recent.RemoveRange(RECENT_MAX, wd.Recent.Count - RECENT_MAX);
        SaveWinSoon();
        BuildJumpList();
    }
    static void BuildJumpList()
    {
        try
        {
            string exe = Environment.ProcessPath;
            if (string.IsNullOrEmpty(exe)) return;
            JumpTask T(string title, string what, string desc, string cat = null) => new JumpTask
            { Title = title, Arguments = "--do=" + what, Description = desc, CustomCategory = cat, ApplicationPath = exe, IconResourcePath = exe, IconResourceIndex = 0, WorkingDirectory = Path.GetDirectoryName(exe) };
            var j = new JumpList { ShowFrequentCategory = false, ShowRecentCategory = false };
            foreach (var s in wd.Recent.Where(s => s.T?.Length > 0 && SongPath.IsMatch(s.P ?? "")).Take(RECENT_MAX))
                j.JumpItems.Add(T(Short(s.T + (string.IsNullOrEmpty(s.A) ? "" : " · " + s.A), 90), "song:" + s.P, "Play it", "Recent songs"));
            j.JumpItems.Add(T("Likes", "likes", "Open the songs you've liked"));
            j.JumpItems.Add(T("Compact player", "mini", "Switch to the small player, or back"));
            j.JumpItems.Add(T("Start a jam", "jam", "Listen together with friends"));
            JumpList.SetJumpList(Application.Current, j);
            j.Apply();
        }
        catch (Exception ex) { Log("jump list: " + ex.GetType().Name); }
    }
    static string Short(string s, int n) => s.Length <= n ? s : s.Substring(0, n - 1) + "…";

    // ---- the tray menu ----
    static string TrayText() => now.Title.Length == 0 ? AppTitle : Short(now.Title + (now.Artist.Length > 0 ? " · " + now.Artist : ""), 110) + (now.Paused ? " (paused)" : "");
    static WF.ToolStripMenuItem miSong, miPlay, miLike, miNext, miPrev;
    static VolumeSlider miVol;
    static WF.ContextMenuStrip BuildTrayMenu()
    {
        var m = new WF.ContextMenuStrip { Renderer = new DarkMenu(), ShowImageMargin = false, ShowCheckMargin = false, BackColor = DarkMenu.Back, ForeColor = GDI.Color.White, Font = new GDI.Font("Segoe UI", 9.5f), Padding = new WF.Padding(4, 6, 4, 6), DropShadowEnabled = true };
        WF.ToolStripMenuItem I(string t, Action a) { var i = new WF.ToolStripMenuItem(t) { Padding = new WF.Padding(4, 5, 4, 5), ForeColor = GDI.Color.White }; i.Click += (s, e) => { try { a(); } catch { } }; m.Items.Add(i); return i; }
        miSong = I("Nothing playing", () => RunDo("show"));
        miSong.Font = new GDI.Font("Segoe UI Semibold", 9.5f);
        m.Items.Add(new WF.ToolStripSeparator());
        miPlay = I("Play", () => PageCmd("playpause"));
        miNext = I("Next", () => PageCmd("next"));
        miPrev = I("Previous", () => PageCmd("prev"));
        miLike = I("Like", () => PageCmd("like"));
        miVol = new VolumeSlider();
        miVol.Changed += v => PageCmd("vol:" + v);
        m.Items.Add(new WF.ToolStripControlHost(miVol) { AutoSize = false, Size = miVol.Size, Margin = new WF.Padding(0, 2, 0, 2) });
        m.Items.Add(new WF.ToolStripSeparator());
        I("Compact player", () => RunDo("mini"));
        I("Show " + AppTitle, () => RunDo("show"));
        I("Quit", QuitFromTray);
        m.Opening += (s, e) => { e.Cancel = false; _ = FillTrayMenu(); };
        return m;
    }
    static void QuitFromTray()
    {
        realQuit = true;
        NotePlace(); SaveWin();
        try { Updater.LaunchSwap(); } catch { }
        try { tray.Visible = false; tray.Dispose(); } catch { }
        win.Close();
    }
    static async Task FillTrayMenu()
    {
        bool has = now.Title.Length > 0;
        miSong.Text = has ? Short((now.Title + (now.Artist.Length > 0 ? "  ·  " + now.Artist : "")).Replace("&", "&&"), 52) : "Nothing playing";
        miPlay.Text = now.Paused ? "Play" : "Pause";
        miPlay.Enabled = miNext.Enabled = miPrev.Enabled = has;
        miLike.Enabled = false;
        try
        {
            // liked or not, and the volume: asked for now, so nothing has to keep them up to date
            string raw = await wv.CoreWebView2.ExecuteScriptAsync("window.__hoqWinState ? window.__hoqWinState() : ''");
            string j = JsonSerializer.Deserialize<string>(raw);
            if (string.IsNullOrEmpty(j)) return;
            using var d = JsonDocument.Parse(j);
            var r = d.RootElement;
            bool canLike = has && PropBool(r, "canLike", false);
            miLike.Enabled = canLike;
            miLike.Text = canLike && PropBool(r, "liked", false) ? "Unlike" : "Like";
            miVol.SetValue(PropI(r, "vol"));
            if (Regex.IsMatch(Prop(r, "accent"), "^#[0-9a-fA-F]{6}$")) miVol.SetAccent(GDI.ColorTranslator.FromHtml(Prop(r, "accent")));
        }
        catch { }
    }

    sealed class DarkMenu : WF.ToolStripProfessionalRenderer
    {
        public static readonly GDI.Color Back = GDI.Color.FromArgb(24, 24, 28), Line = GDI.Color.FromArgb(52, 52, 60), Hot = GDI.Color.FromArgb(46, 46, 54);
        public DarkMenu() { RoundedEdges = false; }
        protected override void OnRenderToolStripBackground(WF.ToolStripRenderEventArgs e) { using var b = new GDI.SolidBrush(Back); e.Graphics.FillRectangle(b, e.AffectedBounds); }
        protected override void OnRenderToolStripBorder(WF.ToolStripRenderEventArgs e) { using var p = new GDI.Pen(Line); e.Graphics.DrawRectangle(p, 0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1); }
        protected override void OnRenderSeparator(WF.ToolStripSeparatorRenderEventArgs e) { using var p = new GDI.Pen(Line); int y = e.Item.Height / 2; e.Graphics.DrawLine(p, 10, y, e.Item.Width - 10, y); }
        protected override void OnRenderMenuItemBackground(WF.ToolStripItemRenderEventArgs e)
        {
            if (!e.Item.Selected || !e.Item.Enabled) return;
            using var b = new GDI.SolidBrush(Hot);
            e.Graphics.FillRectangle(b, new GDI.Rectangle(3, 1, e.Item.Width - 6, e.Item.Height - 2));
        }
        protected override void OnRenderItemText(WF.ToolStripItemTextRenderEventArgs e) { e.TextColor = e.Item.Enabled ? GDI.Color.FromArgb(240, 240, 244) : GDI.Color.FromArgb(120, 120, 128); base.OnRenderItemText(e); }
    }
    sealed class VolumeSlider : WF.Control
    {
        int v = 100; bool drag;
        GDI.Color accent = GDI.Color.FromArgb(255, 85, 0);
        public void SetAccent(GDI.Color c) { accent = c; Invalidate(); }
        public event Action<int> Changed;
        public VolumeSlider() { SetStyle(WF.ControlStyles.AllPaintingInWmPaint | WF.ControlStyles.UserPaint | WF.ControlStyles.OptimizedDoubleBuffer, true); Size = new GDI.Size(LogicalToDeviceUnits(230), LogicalToDeviceUnits(34)); BackColor = DarkMenu.Back; Cursor = WF.Cursors.Hand; AccessibleName = "Volume"; }
        public void SetValue(int x) { if (drag) return; v = Math.Clamp(x, 0, 100); Invalidate(); }
        int L => LogicalToDeviceUnits(64);
        int R => Width - LogicalToDeviceUnits(46);
        void At(int x) { int n = Math.Clamp((int)Math.Round((x - L) * 100.0 / Math.Max(1, R - L)), 0, 100); if (n == v) return; v = n; Invalidate(); Changed?.Invoke(v); }
        protected override void OnMouseDown(WF.MouseEventArgs e) { if (e.Button == WF.MouseButtons.Left) { drag = true; At(e.X); } }
        protected override void OnMouseMove(WF.MouseEventArgs e) { if (drag) At(e.X); }
        protected override void OnMouseUp(WF.MouseEventArgs e) { drag = false; }
        protected override void OnMouseWheel(WF.MouseEventArgs e) { int n = Math.Clamp(v + (e.Delta > 0 ? 5 : -5), 0, 100); if (n != v) { v = n; Invalidate(); Changed?.Invoke(v); } }
        protected override void OnPaint(WF.PaintEventArgs e)
        {
            var g = e.Graphics; g.SmoothingMode = GDI.Drawing2D.SmoothingMode.AntiAlias; g.Clear(DarkMenu.Back);
            int y = Height / 2, t = LogicalToDeviceUnits(4), k = LogicalToDeviceUnits(12), x = L + (R - L) * v / 100;
            WF.TextRenderer.DrawText(g, "Volume", new GDI.Font("Segoe UI", 9.5f), new GDI.Rectangle(0, 0, L, Height), GDI.Color.FromArgb(240, 240, 244), WF.TextFormatFlags.VerticalCenter | WF.TextFormatFlags.Left);
            using (var b = new GDI.SolidBrush(GDI.Color.FromArgb(70, 70, 78))) g.FillRectangle(b, L, y - t / 2, R - L, t);
            using (var b = new GDI.SolidBrush(accent)) g.FillRectangle(b, L, y - t / 2, x - L, t);
            using (var b = new GDI.SolidBrush(GDI.Color.White)) g.FillEllipse(b, x - k / 2, y - k / 2, k, k);
            WF.TextRenderer.DrawText(g, v + "%", new GDI.Font("Segoe UI", 8.5f), new GDI.Rectangle(R + LogicalToDeviceUnits(4), 0, Width - R - LogicalToDeviceUnits(6), Height), GDI.Color.FromArgb(160, 160, 168), WF.TextFormatFlags.VerticalCenter | WF.TextFormatFlags.Right);
        }
    }

    // ---- your own shortcuts (Settings → Windows, off) ----
    static readonly string[] KeyActions = { "playpause", "next", "prev", "like", "mini", "showhide", "volup", "voldown" };
    // The number pad as a remote, with Alt: 4 and 6 are back and on, 8 and 2 louder and
    // quieter, 5 in the middle plays. (The page has the same list: HOQ_KEY_NUMPAD.)
    static readonly (string a, int n)[] NumpadPreset = { ("playpause", 5), ("next", 6), ("prev", 4), ("like", 0), ("mini", 3), ("showhide", 9), ("volup", 8), ("voldown", 2) };
    const int HK_OWN = 0xB100;
    static readonly Dictionary<string, bool> keyOk = new();
    static void ApplyKeys(bool capturing = false)
    {
        for (int i = 0; i < KeyActions.Length; i++) UnregisterHotKey(Hwnd, HK_OWN + i);
        keyOk.Clear();
        if (capturing || !wd.KeysOn) return;
        for (int i = 0; i < KeyActions.Length; i++)
            if (wd.Keys.TryGetValue(KeyActions[i], out var k) && k != null && KeyAllowed(k.Mods, k.Vk))
                // MOD_NOREPEAT, except for the volume, which should keep going while held
                keyOk[KeyActions[i]] = RegisterHotKey(Hwnd, HK_OWN + i, (uint)k.Mods | (KeyActions[i].StartsWith("vol") ? 0u : 0x4000u), (uint)k.Vk);
    }
    // Ctrl, Alt or Win with a key, or a function key by itself: a plain letter would be
    // taken from everything you type anywhere.
    static bool KeyAllowed(int mods, int vk)
    {
        bool fkey = vk >= 0x70 && vk <= 0x87;
        if (vk < 8 || vk > 0xFE || (mods & ~0xF) != 0) return false;
        if (vk is 0x10 or 0x11 or 0x12 or 0x5B or 0x5C or 0x1B) return false;   // a modifier by itself, Esc
        return (mods & 0xB) != 0 || fkey;
    }
    static bool OwnHotKey(int id)
    {
        int i = id - HK_OWN;
        if (i < 0 || i >= KeyActions.Length) return false;
        win.Dispatcher.InvokeAsync(() => { try { if (KeyActions[i] == "like") PageCmd("like:say"); else RunDo(KeyActions[i]); } catch { } });
        return true;
    }

    // ---- start with Windows (Settings → Windows, off) ----
    // HKCU's Run list, in the tray. The exe is portable: its path is put right whenever
    // it's started from somewhere else. A test copy uses a key of its own.
    const string RUN_NAME = "holdonquietly SoundCloud";
    static string RunKey => IsTestCopy ? @"Software\holdonquietly-test\Run" : @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RUN_OK = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    static string RunCmd => "\"" + Environment.ProcessPath + "\" --tray";
    static bool StartsWithWindows()
    {
        try
        {
            using var k = Registry.CurrentUser.OpenSubKey(RunKey);
            if (k?.GetValue(RUN_NAME) is not string) return false;
            if (IsTestCopy) return true;
            using var a = Registry.CurrentUser.OpenSubKey(RUN_OK);   // switched off in Task Manager?
            return !(a?.GetValue(RUN_NAME) is byte[] b && b.Length > 0 && (b[0] & 1) == 1);
        }
        catch { return false; }
    }
    static void SetStartWithWindows(bool on)
    {
        try
        {
            using var k = Registry.CurrentUser.CreateSubKey(RunKey);
            if (on) k.SetValue(RUN_NAME, RunCmd); else k.DeleteValue(RUN_NAME, false);
            if (!IsTestCopy) using (var a = Registry.CurrentUser.OpenSubKey(RUN_OK, true)) a?.DeleteValue(RUN_NAME, false);
        }
        catch (Exception ex) { Log("start with Windows: " + ex.GetType().Name); }
    }
    static void FixStartPath()
    {
        try
        {
            if (!IsTestCopy && File.Exists(Path.Combine(AppContext.BaseDirectory, "holdonquietly.dll"))) return;   // a dev build never takes it over
            using var k = Registry.CurrentUser.OpenSubKey(RunKey, true);
            if (k?.GetValue(RUN_NAME) is string s && s != RunCmd) k.SetValue(RUN_NAME, RunCmd);
        }
        catch { }
    }

    // ---- messages from Settings → Windows ("sys:...") ----
    static void OnSysMessage(string m)
    {
        if (m == "get") { SendSys(); return; }
        if (IsTestCopy && m.StartsWith("test:")) { _ = SysTest(m.Substring(5)); return; }
        if (m == "startup:1" || m == "startup:0") { SetStartWithWindows(m.EndsWith("1")); SendSys(); return; }
        if (m == "keys:1" || m == "keys:0") { wd.KeysOn = m.EndsWith("1"); ApplyKeys(); SaveWinSoon(); SendSys(); return; }
        if (m == "keys:capture:1" || m == "keys:capture:0") { ApplyKeys(m.EndsWith("1")); if (m.EndsWith("0")) SendSys(); return; }   // so the keys pressed reach the page
        if (m == "keys:preset:numpad")
        {
            wd.Keys = NumpadPreset.ToDictionary(k => k.a, k => new WinKey { Mods = 1 /* Alt */, Vk = 0x60 + k.n, Label = "Alt + Num " + k.n });
            ApplyKeys(); SaveWinSoon(); SendSys(); return;
        }
        if (m.StartsWith("keys:clear:")) { wd.Keys.Remove(m.Substring(11)); ApplyKeys(); SaveWinSoon(); SendSys(); return; }
        if (m.StartsWith("keys:set:"))
        {
            try
            {
                using var d = JsonDocument.Parse(m.Substring(9));
                var r = d.RootElement;
                string a = Prop(r, "a"); int mods = PropI(r, "mods"), vk = PropI(r, "vk");
                if (!KeyActions.Contains(a) || !KeyAllowed(mods, vk)) { ApplyKeys(); SendSys(); return; }
                // one action per combination: the last one set keeps it
                foreach (var o in wd.Keys.Where(x => x.Value != null && x.Value.Mods == mods && x.Value.Vk == vk).Select(x => x.Key).ToList()) wd.Keys.Remove(o);
                string label = Prop(r, "label"); if (label.Length > 40) label = label.Substring(0, 40);
                wd.Keys[a] = new WinKey { Mods = mods, Vk = vk, Label = label };
                ApplyKeys(); SaveWinSoon(); SendSys();
            }
            catch { }
        }
    }
    // A test copy only: what can't be tried without locking the PC or clicking the taskbar.
    static async Task SysTest(string what)
    {
        if (what == "lock") OnLocked();
        else if (what == "closing") closing = true;
        else if (what == "calm") { wd.Crashes.Clear(); SaveWin(); }
        else if (what == "sleep") await AfterSleep();
        else if (what == "state")
        {
            var t = win.TaskbarItemInfo;
            var j = JumpList.GetJumpList(Application.Current);
            Log("test state: progress " + t?.ProgressState + " " + (t == null ? 0 : Math.Round(t.ProgressValue, 3)) + " | tray \"" + tray?.Text + "\" | menu " + (j == null ? "none" : string.Join(" ; ", j.JumpItems.OfType<JumpTask>().Select(x => (x.CustomCategory ?? "Tasks") + ": " + x.Title + " [" + x.Arguments + "]"))));
        }
        else if (what == "menu")
        {
            var m = tray.ContextMenuStrip;
            await FillTrayMenu();
            m.Show(new GDI.Point(60, 60));
            await Task.Delay(250);
            using var b = new GDI.Bitmap(m.Width, m.Height);
            m.DrawToBitmap(b, new GDI.Rectangle(0, 0, m.Width, m.Height));
            b.Save(Path.Combine(EarlyDataDir(), "menu.png"));
            m.Close();
            Log("test menu: " + string.Join(" ; ", m.Items.OfType<WF.ToolStripMenuItem>().Select(x => x.Text + (x.Enabled ? "" : " (off)"))));
        }
    }
    static void SendSys()
    {
        var keys = wd.Keys.Where(k => k.Value != null && KeyActions.Contains(k.Key)).ToDictionary(k => k.Key, k => (object)new { label = k.Value.Label, ok = !wd.KeysOn || (keyOk.TryGetValue(k.Key, out bool ok) && ok) });
        RunPageJs("window.__hoqSys && window.__hoqSys(" + JsonSerializer.Serialize(new { startup = StartsWithWindows(), keysOn = wd.KeysOn, keys }) + ")");
    }

    // ---- Windows itself: locking, sleep ----
    static void WatchWindows()
    {
        try
        {
            SystemEvents.SessionSwitch += (s, e) =>
            {
                if (e.Reason == SessionSwitchReason.SessionLock) win.Dispatcher.InvokeAsync(OnLocked);
            };
            SystemEvents.PowerModeChanged += (s, e) => { if (e.Mode == PowerModes.Resume) win.Dispatcher.InvokeAsync(() => _ = AfterSleep()); };
        }
        catch (Exception ex) { Log("system events: " + ex.GetType().Name); }
    }
    static void OnLocked()
    {
        if (!now.LockPause || now.Paused) return;
        Log("locked: pausing");
        RunPageJs("window.__hoqMedia && window.__hoqMedia('pause')");
    }
    // Back from sleep: a page that no longer answers is loaded again.
    static async Task AfterSleep()
    {
        Log("back from sleep");
        await Task.Delay(8000);
        for (int i = 0; i < 2; i++)
        {
            try { if (await Task.WhenAny(wv.CoreWebView2.ExecuteScriptAsync("1"), Task.Delay(10000)) is Task<string>) return; } catch { return; }
        }
        Recover("no answer after sleep");
    }

    // ---- nothing closes the app without a word ----
    static bool started;   // Init got through
    static int errCount;
    static long errSince;
    // An error nobody caught (a message from the page, a timer) closed the whole app, and the
    // log didn't say why. Now it's logged and the app stays, unless they keep coming.
    static void CatchErrors(Application app)
    {
        app.DispatcherUnhandledException += (s, e) =>
        {
            Log("error, not caught: " + e.Exception);
            if (!started) return;
            long t = Environment.TickCount64;
            if (t - errSince > 60000) { errSince = t; errCount = 0; }
            if (++errCount <= 5) e.Handled = true;
        };
        AppDomain.CurrentDomain.UnhandledException += (s, e) => Log("closing on an error: " + e.ExceptionObject);
    }
    // The browser of the copy before this one can take a moment to go. While it's there and was
    // started with other arguments (an update can change them), a new one is refused
    // (0x8007139F), and the app closed at once without a word (Dec 6). So: wait for it.
    static async Task StartBrowser()
    {
        long t0 = Environment.TickCount64;
        for (int n = 1; ; n++)
        {
            try
            {
                await wv.EnsureCoreWebView2Async(env);
                if (n > 1) Log("browser: started after " + (Environment.TickCount64 - t0) + " ms, try " + n);
                return;
            }
            catch (Exception ex) when (ex is not WebView2RuntimeNotFoundException && Environment.TickCount64 - t0 < 20000)
            {
                if (n == 1) Log("browser: can't start yet (0x" + ex.HResult.ToString("X8") + "), trying again");
                await Task.Delay(500);
            }
        }
    }
    static void StartFailed(Exception ex)
    {
        Log("start failed: " + ex);
        bool missing = ex is WebView2RuntimeNotFoundException;
        string say = missing
            ? "holdonquietly needs Microsoft Edge WebView2, and this PC doesn't have it. Press OK to open Microsoft's download page, install the Evergreen version, then open holdonquietly again."
            : "holdonquietly couldn't start its browser. Restart your PC and open it again.\n\n(" + ex.GetType().Name + " 0x" + ex.HResult.ToString("X8") + ")";
        if (IsTestCopy) Log("would say: " + say);
        else
        {
            MessageBox.Show(say, AppTitle, MessageBoxButton.OK, MessageBoxImage.Warning);
            if (missing) OpenInBrowser("https://developer.microsoft.com/microsoft-edge/webview2/");
        }
        realQuit = true;
        try { tray.Visible = false; tray.Dispose(); } catch { }
        Environment.Exit(1);
    }

    // ---- the browser inside crashed ----
    static bool closing;             // tools/test-copy.js is closing this test copy's browser
    static WinSong recover;          // the song to carry on with once the page is up again
    static bool Often()
    {
        long t = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        wd.Crashes.RemoveAll(x => t - x > 600);
        wd.Crashes.Add(t);
        SaveWin();
        return wd.Crashes.Count > 3;   // a fourth in ten minutes: something else is wrong, don't loop
    }
    static void WatchBrowser(CoreWebView2 core)
    {
        int stuck = 0;
        core.ProcessFailed += (s, e) =>
        {
            if (realQuit || closing) return;
            Log("browser process failed: " + e.ProcessFailedKind + " reason " + e.Reason + " exit " + e.ExitCode);
            switch (e.ProcessFailedKind)
            {
                case CoreWebView2ProcessFailedKind.RenderProcessExited: win.Dispatcher.InvokeAsync(() => Recover("page crashed")); break;
                // raised again every few seconds while the page is stuck
                case CoreWebView2ProcessFailedKind.RenderProcessUnresponsive: if (++stuck % 4 == 0) win.Dispatcher.InvokeAsync(() => Recover("page stuck")); break;
                case CoreWebView2ProcessFailedKind.BrowserProcessExited:
                    win.Dispatcher.InvokeAsync(RestartSelf);
                    break;
            }
        };
    }
    static WinSong SongNow() => now.Title.Length > 0 && now.Path.Length > 0 && !now.Paused
        ? new WinSong { T = now.Title, A = now.Artist, P = now.Path, Pos = (int)now.PosNow, At = DateTimeOffset.UtcNow.ToUnixTimeSeconds() } : null;
    static void Recover(string why)
    {
        if (Often()) { Log("recover: too often, stopping"); TooOften(); return; }
        recover = SongNow();
        Log("recover: " + why + ", loading the page again" + (recover != null ? ", then the song at " + recover.Pos + " s" : ""));
        try { wv.CoreWebView2.Reload(); } catch { RestartSelf(); }
    }
    static bool told;
    static void TooOften()
    {
        if (told) return;
        told = true;
        MessageBox.Show("SoundCloud keeps crashing inside holdonquietly. Quit it from the tray icon, restart your PC, and open it again.", AppTitle, MessageBoxButton.OK, MessageBoxImage.Warning);
    }
    static void RestartSelf()
    {
        if (realQuit) return;
        bool often = Often();
        wd.Resume = SongNow();
        SaveWin();
        if (often) { Log("restart: too often, stopping"); TooOften(); }
        else
        {
            Log("restart: the browser is gone, starting the app again");
            try { Process.Start(new ProcessStartInfo(Environment.ProcessPath, "--restarted=" + Environment.ProcessId + (!win.IsVisible ? " --tray" : win.WindowState == WindowState.Minimized ? " --min" : GetForegroundWindow() != Hwnd ? " --back" : "")) { UseShellExecute = false }); } catch (Exception ex) { Log("restart failed: " + ex.GetType().Name); }
        }
        realQuit = true;
        try { tray.Visible = false; tray.Dispose(); } catch { }
        Environment.Exit(0);
    }
    // The page has loaded: carry on with the song that was on.
    static void RecoverSong()
    {
        var s = recover ?? wd.Resume;
        recover = null;
        if (wd.Resume != null) { wd.Resume = null; SaveWinSoon(); }
        if (s == null || !SongPath.IsMatch(s.P ?? "") || DateTimeOffset.UtcNow.ToUnixTimeSeconds() - s.At > 180) return;
        Log("recover: carrying on with the song");
        RunPageJs("window.__hoqRecover && window.__hoqRecover(" + JsonSerializer.Serialize(s.P) + "," + s.Pos + ")");
    }
}
