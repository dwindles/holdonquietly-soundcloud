using System;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Collections.Generic;
using System.Net.Http;
using System.Windows;
using System.Windows.Shell;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Web.WebView2.Core;

partial class Program
{
    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    // Multi-monitor: maximize / mini go to the monitor the window is ON, not the
    // primary one (SystemParameters.WorkArea is always the primary monitor).
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO mi);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)] static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
    static void SetWindowLong(IntPtr h, int i, int v) => SetWindowLongPtr(h, i, (IntPtr)v);
    [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint key, byte alpha, uint flags);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("shell32.dll")] static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string id);
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    const int WM_NCLBUTTONDOWN = 0xA1;
    const int HTCAPTION = 0x2;
    // Global media keys: registered system-wide so play/pause/next/prev work while a
    // game or any other app is focused. Handled in HotkeyHook -> window.__hoqMedia.
    const int WM_HOTKEY = 0x0312;
    const uint VK_MEDIA_NEXT_TRACK = 0xB0, VK_MEDIA_PREV_TRACK = 0xB1, VK_MEDIA_STOP = 0xB2, VK_MEDIA_PLAY_PAUSE = 0xB3;
    const int HK_PLAYPAUSE = 0xB001, HK_NEXT = 0xB002, HK_PREV = 0xB003, HK_STOP = 0xB004;

    static System.Windows.Forms.NotifyIcon tray;
    static bool realQuit = false;

    const string CHROME_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

    // Ad/tracker hosts to block at the network layer (NOT adswizz — that gates
    // monetized track playback; the in-page killer mutes those ads instead).
    static readonly string[] AD_HOSTS = {
        "doubleclick.net", "googlesyndication.com", "googleadservices.com",
        "googletagservices.com", "adtrafficquality.google", "google-analytics.com",
        "googletagmanager.com", "scorecardresearch.com", "quantserve.com", "moatads.com",
        "adnxs.com", "rubiconproject.com", "pubmatic.com", "criteo.com",
        "amazon-adsystem.com", "adsafeprotected.com", "360yield.com", "demdex.net",
        "sail-horizon.com", "taboola.com", "outbrain.com"
    };

    static Window win;
    static WebView2 wv;
    static CoreWebView2Environment env;   // shared so OAuth popups use the same cookie store
    static bool maxed = false;
    static Rect restoreBounds;
    // The permanent test copy (tools/test-copy.js) is a dev build with a
    // testcopy.env beside it, so its Start-menu shortcut can start it as a test
    // copy (HOQ_DATADIR etc.): a shortcut can't set environment variables. Only a
    // dev build reads it (holdonquietly.dll beside the exe; a release is one
    // single-file exe), only these keys, and never over a value already set.
    // First of the static fields: LogFile and BACKEND below read these.
    static readonly string TestCopyEnvFile = LoadTestCopyEnv();
    static string LoadTestCopyEnv()
    {
        try
        {
            string dir = AppContext.BaseDirectory, f = Path.Combine(dir, "testcopy.env");
            if (!File.Exists(f) || !File.Exists(Path.Combine(dir, "holdonquietly.dll"))) return "";
            foreach (string raw in File.ReadAllLines(f))
            {
                string line = raw.Trim();
                int eq = line.IndexOf('=');
                if (line.StartsWith("#") || eq <= 0) continue;
                string key = line.Substring(0, eq).Trim(), val = line.Substring(eq + 1).Trim();
                if (key != "HOQ_DATADIR" && key != "HOQ_BACKEND" && key != "HOQ_PROXY" && key != "HOQ_LISTED" && key != "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") continue;
                if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable(key))) Environment.SetEnvironmentVariable(key, val);
            }
            return f;
        }
        catch { return ""; }
    }
    // A test copy says so in its taskbar entry, Alt+Tab and tray tooltip.
    static string AppTitle => IsTestCopy ? "holdonquietly (test)" : "holdonquietly";
    static readonly string LogFile = LogPath();
    // %TEMP%\scwv2.log; a test copy logs into its own data folder instead: sharing
    // the file, its start wiped the real app's log and both wrote into one file.
    static string LogPath()
    {
        string d = Environment.GetEnvironmentVariable("HOQ_DATADIR");
        if (string.IsNullOrWhiteSpace(d)) return Path.Combine(Path.GetTempPath(), "scwv2.log");
        try { Directory.CreateDirectory(d); } catch { }
        return Path.Combine(d, "scwv2.log");
    }
    internal static void Log(string s) { try { File.AppendAllText(LogFile, DateTime.Now.ToString("HH:mm:ss ") + s + "\n"); } catch { } }
    // for Desktop.cs (song pop-up, taskbar buttons)
    internal static Window MainWin => win;
    internal static void RunPageJs(string js) { try { _ = wv?.CoreWebView2?.ExecuteScriptAsync(js); } catch { } }

    [STAThread]
    static void Main()
    {
        // A holdonquietly:// link (a jam invite) started this: if the app is already
        // open, the link goes to it and this process stops here (no second window).
        // Starting the app again (or a command from its taskbar menu) goes to the open one
        // the same way (WinShell.cs, RunDo).
        bool restarted = WaitForOld(), inTray = HasArg("--tray"), running = AnotherRunning();
        string link = LinkArg(), act = DoArg();
        if (link != null && HandOffLink(link)) return;
        if (link == null && !restarted && running && HandOffLink(act ?? (inTray ? "do:none" : "do:show"), 5000)) return;
        pendingLink = link ?? act;
        LoadWin();
        RegisterUrlScheme();
        RegisterDiscordScheme();
        // Give the process a stable app identity so Windows' "now playing" flyout
        // shows the app instead of "Unknown app".
        // (a test copy has its own: the taskbar menu belongs to the id, and it would replace the app's)
        try { SetCurrentProcessExplicitAppUserModelID(IsTestCopy ? "holdonquietly.desktop.test" : "holdonquietly.desktop.app"); } catch { }
        // Register a Start-Menu shortcut with the same id so Windows resolves the
        // media flyout to "holdonquietly" + our icon instead of "Unknown app".
        // Its own name: the desktop widget's Start-Menu shortcut is "holdonquietly",
        // and with the same name each app kept overwriting the other's.
        // (Not from a test copy with its own profile: that's how the taskbar pin
        // ended up pointing at a dev build.)
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("HOQ_DATADIR")))
            try { ShortcutHelper.EnsureShortcut("holdonquietly.desktop.app", "holdonquietly SoundCloud", System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName); } catch { }

        var app = new Application();
        Dark.Start(app);
        CatchErrors(app);
        win = new Window
        {
            Title = AppTitle,
            Width = 1280,
            Height = 820,
            WindowStyle = WindowStyle.None,
            Background = System.Windows.Media.Brushes.Black,
            // HOQ_NOACTIVATE=1 (a test copy started by a script): open without
            // taking focus, so typing in another window can't land in it.
            ShowActivated = Environment.GetEnvironmentVariable("HOQ_NOACTIVATE") != "1",
        };
        try
        {
            string ico = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logo.png");
            if (File.Exists(ico)) win.Icon = BitmapFrame.Create(new Uri(ico), BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
        }
        catch { }
        WindowChrome.SetWindowChrome(win, new WindowChrome
        {
            CaptionHeight = 0,                          // our injected titlebar handles dragging
            ResizeBorderThickness = new Thickness(6),   // still resizable from edges
            GlassFrameThickness = new Thickness(0),
            CornerRadius = new CornerRadius(0),
        });

        // Windows' own maximize (drag to the top edge, Win+Up, Snap) on a frameless
        // window hangs ~8px past every edge and over the taskbar. Swap it for our
        // maximize: fills the work area of the monitor the window is on.
        win.StateChanged += (s, e) =>
        {
            if (win.WindowState != WindowState.Maximized) return;
            win.Dispatcher.BeginInvoke(new Action(() =>
            {
                try
                {
                    var mon = MonitorFromWindow(Hwnd, 2);   // remember which screen it was maximized on
                    win.WindowState = WindowState.Normal;
                    if (miniOn) return;
                    if (maxed) maxed = false;               // re-fit even if we thought we were maxed
                    var mi = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
                    restoreBounds = new Rect(win.Left, win.Top, win.Width, win.Height);
                    if (GetMonitorInfo(mon, ref mi))
                    {
                        var wa = mi.rcWork;
                        MovePx(wa.Left, wa.Top, wa.Right - wa.Left, wa.Bottom - wa.Top);
                        maxed = true;
                    }
                    else ToggleMaximize();
                }
                catch { }
            }));
        };

        wv = new WebView2();
        win.Content = wv;
        win.Loaded += async (s, e) =>
        {
            try { await Init(); started = true; }
            catch (Exception ex) { StartFailed(ex); }
        };
        win.SizeChanged += (s, e) => FitZoom();
        ThumbBar.Init(win);   // previous / play / next on the taskbar thumbnail

        // Tray icon: closing the window hides to tray instead of quitting.
        SetupTray();
        win.Closing += (s, e) =>
        {
            NotePlace(); SaveWin();
            if (!realQuit) { e.Cancel = true; win.Hide(); }
        };

        PlaceWindow();
        FixStartPath();
        if (inTray)
        {
            // started with Windows: up and running, but only in the tray
            win.ShowActivated = false; win.ShowInTaskbar = false; win.WindowState = WindowState.Minimized;
            win.Show(); win.Hide();
            win.ShowInTaskbar = true; win.ShowActivated = true;
            startMax = wd.Max;
        }
        else
        {
            // back after a crash (WinShell.cs, RestartSelf): the way it was, not in front of what you're doing
            if (HasArg("--min") || HasArg("--back")) win.ShowActivated = false;
            if (HasArg("--min")) { win.WindowState = WindowState.Minimized; startMax = wd.Max; win.Show(); }
            else { win.Show(); if (wd.Max) ToggleMaximize(); }
        }
        WatchWindows();
        BuildJumpList();
        HoldNativeFiles();
        app.Run();
    }

    // The single exe unpacks its native files into %TEMP%\.net, and two of them are only
    // opened late: the C++ runtime as the app closes, the pen library on the first touch.
    // Until then nothing holds them, so Windows' own temp clean-up (Storage Sense) deleted
    // them under a copy that had been open for days, and closing it crashed
    // (DllNotFoundException in __std_type_info_destroy_list, Dec 16 and 22). Opened here,
    // they stay locked while the app runs.
    static void HoldNativeFiles()
    {
        foreach (string dll in new[] { "vcruntime140_cor3.dll", "PenImc_cor3.dll" })
            try { if (!System.Runtime.InteropServices.NativeLibrary.TryLoad(dll, typeof(Program).Assembly, null, out _)) Log("couldn't open " + dll); }
            catch (Exception ex) { Log("couldn't open " + dll + ": " + ex.GetType().Name); }
    }

    static void SetupTray()
    {
        try
        {
            tray = new System.Windows.Forms.NotifyIcon { Text = AppTitle, Visible = true };
            try { tray.Icon = System.Drawing.Icon.ExtractAssociatedIcon(System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName); } catch { }
            tray.DoubleClick += (s, e) => ShowFromTray();
            tray.ContextMenuStrip = BuildTrayMenu();
        }
        catch { }
    }

    static bool startMax;   // it was maximized, and has only been in the tray so far
    static void ShowFromTray()
    {
        try
        {
            win.Show(); win.WindowState = WindowState.Normal; win.Activate();
            if (startMax) { startMax = false; if (!maxed && !miniOn) ToggleMaximize(); }
        }
        catch { }
    }

    // A new-upload pop-up was clicked: the app comes up and plays the song.
    internal static void PlayFromToast(string path)
    {
        try { if (!win.IsVisible || win.WindowState == WindowState.Minimized) ShowFromTray(); else win.Activate(); } catch { }
        RunPageJs("window.__hoqPlayPath && window.__hoqPlayPath(" + JsonSerializer.Serialize(path) + ")");
    }

    // ===== holdonquietly:// links (jam invites) =====
    // A jam invite link (sc.holdonquietly.com/jam/ABC234) opens a page that hands
    // holdonquietly://jam/ABC234 to Windows, which starts this exe with it. If the
    // app is already running, that second process passes the link over a named pipe
    // and quits. Only jam links are understood; anything else is ignored.
    const string URL_SCHEME = "holdonquietly";
    static string pendingLink;   // the link this launch started with, opened once the page is up
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int dwProcessId);

    static string LinkArg()
    {
        foreach (var a in Environment.GetCommandLineArgs().Skip(1))
            if (a.StartsWith(URL_SCHEME + "://", StringComparison.OrdinalIgnoreCase)) return a.Length > 300 ? a.Substring(0, 300) : a;
        return null;
    }

    // One pipe per data folder, so a test copy (HOQ_DATADIR) never takes the app's links.
    static string LinkPipeName()
    {
        string d = Environment.GetEnvironmentVariable("HOQ_DATADIR");
        if (string.IsNullOrWhiteSpace(d)) d = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SoundCloudApp");
        string full;
        try { full = Path.GetFullPath(d).TrimEnd('\\').ToLowerInvariant(); } catch { full = d.ToLowerInvariant(); }
        string h = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(Environment.UserName + "|" + full))).Substring(0, 20);
        return "holdonquietly-link-" + h;
    }

    // true: the running app took the link
    static bool HandOffLink(string link, int waitMs = 800)
    {
        try
        {
            using var c = new NamedPipeClientStream(".", LinkPipeName(), PipeDirection.Out);
            c.Connect(waitMs);
            try { AllowSetForegroundWindow(-1); } catch { }   // let it come to the front
            var b = Encoding.UTF8.GetBytes(link);
            c.Write(b, 0, b.Length);
            c.Flush();
            return true;
        }
        catch { return false; }
    }

    static async Task LinkServerLoop()
    {
        string name = LinkPipeName();
        int fails = 0;
        while (fails < 20)
        {
            try
            {
                using var s = new NamedPipeServerStream(name, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await s.WaitForConnectionAsync();
                var buf = new byte[400];
                int n = 0, r;
                while (n < buf.Length && (r = await s.ReadAsync(buf, n, buf.Length - n)) > 0) n += r;
                string link = Encoding.UTF8.GetString(buf, 0, n).Trim();
                await win.Dispatcher.InvokeAsync(() => OpenLink(link, true));
                fails = 0;
            }
            catch (Exception ex) { fails++; Log("link pipe: " + ex.GetType().Name); await Task.Delay(1000); }
        }
    }

    // Discord's own Join brought this app into a friend's jam (DiscordRpc, ACTIVITY_JOIN):
    // the same as opening the jam's invite link.
    internal static void DiscordJoin(string code)
    {
        Log("RP: joining a jam from Discord");
        try { win?.Dispatcher.InvokeAsync(() => OpenLink(URL_SCHEME + "://jam/" + code, true)); } catch { }
    }

    // Discord's own Join can start the app when it isn't running: Discord opens
    // discord-<app id>://, which runs this exe with holdonquietly://discord (so an app
    // that's already open takes it over the link pipe instead of a second window
    // opening), and the join itself then comes from Discord (ACTIVITY_JOIN). Like the
    // holdonquietly:// links, only the released app registers it.
    static void RegisterDiscordScheme()
    {
        if (IsTestCopy || File.Exists(Path.Combine(AppContext.BaseDirectory, "holdonquietly.dll"))) return;
        try
        {
            string exe = Environment.ProcessPath;
            if (string.IsNullOrEmpty(exe)) return;
            string cmd = "\"" + exe + "\" \"" + URL_SCHEME + "://discord\"";
            using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\Classes\discord-" + DiscordRpc.ClientId);
            using var c = k.CreateSubKey(@"shell\open\command");
            if ((c.GetValue("") as string) == cmd && (k.GetValue("URL Protocol") as string) != null) return;   // already this exe
            k.SetValue("", "URL:Run game " + DiscordRpc.ClientId + " protocol");
            k.SetValue("URL Protocol", "");
            using (var ic = k.CreateSubKey("DefaultIcon")) ic.SetValue("", "\"" + exe + "\",0");
            c.SetValue("", cmd);
        }
        catch { }
    }

    static void OpenLink(string link, bool raise)
    {
        // "do:likes" and the like: from this app's own second launch, never from a link
        if (link != null && link.StartsWith("do:", StringComparison.Ordinal)) { RunDo(link.Substring(3)); return; }
        // started (or handed over) by Discord's own Join: the join itself comes from Discord
        if (string.Equals((link ?? "").TrimEnd('/'), URL_SCHEME + "://discord", StringComparison.OrdinalIgnoreCase))
        {
            if (raise) try { if (!win.IsVisible || win.WindowState == WindowState.Minimized) ShowFromTray(); else win.Activate(); } catch { }
            return;
        }
        var m = System.Text.RegularExpressions.Regex.Match(link ?? "", @"^holdonquietly://jam/([A-HJ-NP-Z2-9]{6})/?$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (!m.Success) { Log("link ignored"); return; }
        string code = m.Groups[1].Value.ToUpperInvariant();
        Log("link: jam " + code);
        if (raise) try { if (!win.IsVisible || win.WindowState == WindowState.Minimized) ShowFromTray(); else win.Activate(); } catch { }
        try { _ = wv?.CoreWebView2?.ExecuteScriptAsync("window.__hoqOpenLink && window.__hoqOpenLink('jam'," + JsonSerializer.Serialize(code) + ")"); } catch { }
    }

    // The page is up: a link this launch started with can go to it now.
    static void OpenPendingLink()
    {
        if (pendingLink == null) return;
        string l = pendingLink; pendingLink = null;
        OpenLink(l, false);
    }

    // Windows opens holdonquietly:// links with this exe. Only the released app (one
    // file, no HOQ_DATADIR): a test copy or a dev build taking over the links would
    // open them in the wrong app, the way the Start-menu pin once pointed at a dev build.
    static void RegisterUrlScheme()
    {
        if (IsTestCopy || File.Exists(Path.Combine(AppContext.BaseDirectory, "holdonquietly.dll"))) return;
        try
        {
            string exe = Environment.ProcessPath;
            if (string.IsNullOrEmpty(exe)) return;
            string cmd = "\"" + exe + "\" \"%1\"";
            using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + URL_SCHEME);
            using var c = k.CreateSubKey(@"shell\open\command");
            if ((c.GetValue("") as string) == cmd && (k.GetValue("URL Protocol") as string) != null) return;   // already this exe
            k.SetValue("", "URL:holdonquietly");
            k.SetValue("URL Protocol", "");
            using (var ic = k.CreateSubKey("DefaultIcon")) ic.SetValue("", "\"" + exe + "\",0");
            c.SetValue("", cmd);
        }
        catch { }
    }

    // Read an embedded resource as text (null if missing). Used so a lone .exe
    // carries preload.js without needing loose files beside it.
    static string EmbeddedText(string name)
    {
        try
        {
            using var s = System.Reflection.Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            if (s == null) return null;
            using var r = new StreamReader(s);
            return r.ReadToEnd();
        }
        catch { return null; }
    }
    static void ExtractResource(string name, string dest)
    {
        using var s = System.Reflection.Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
        if (s == null) return;
        using var fs = File.Create(dest);
        s.CopyTo(fs);
    }

    static async Task Init()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        // A second instance can't share the WebView2 user-data folder (it's locked
        // by the first). Set HOQ_DATADIR to give a test instance its own folder so
        // it runs alongside the main one instead of forcing a restart.
        string userData = Environment.GetEnvironmentVariable("HOQ_DATADIR");
        if (string.IsNullOrWhiteSpace(userData))
            userData = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SoundCloudApp");
        DataDir = userData;

        // A LONE single-file exe has no loose files beside it — pull logo.png out
        // of the embedded resources into a writable folder so the virtual host can
        // still serve it. (preload.js is read straight from the resource below.)
        string assetDir = baseDir;
        if (!File.Exists(Path.Combine(assetDir, "logo.png")))
        {
            assetDir = Path.Combine(userData, "assets");
            try { Directory.CreateDirectory(assetDir); ExtractResource("logo.png", Path.Combine(assetDir, "logo.png")); } catch { }
        }

        SetupMediaControls();
        var opts = new CoreWebView2EnvironmentOptions { AreBrowserExtensionsEnabled = true, AdditionalBrowserArguments = MediaArgs };
        // Scrollbars are fully custom-styled in preload.js (::-webkit-scrollbar:
        // no arrow buttons, transparent track, accent-gradient thumb that shows on
        // hover). We deliberately DON'T enable the Win overlay scrollbar here — its
        // msOverlayScrollbarWinStyle drew the ugly up/down arrow buttons.
        env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
        await StartBrowser();
        FitZoom();
        var core = wv.CoreWebView2;
        WatchBrowser(core);

        core.Settings.UserAgent = CHROME_UA;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false; // no browser Save-as/Print/Inspect menu
        core.Settings.AreDevToolsEnabled = true; // real inspector (opened from our context menu / F12)
        try { wv.DefaultBackgroundColor = System.Drawing.Color.FromArgb(11, 11, 12); } catch { }
        // the browser's own dialogs and drop-down lists: dark, also where Windows is set to light
        try { core.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Dark; } catch { }

        // The header "play SoundCloud out of <device>" picker needs enumerateDevices()
        // to return real device names + ids, and setSinkId() to a specific device to be
        // allowed — both of which Chromium only unlocks after an audio-input permission
        // grant. Auto-grant Microphone so the user isn't hit with a "SoundCloud wants
        // your microphone" prompt on a music app. It is used ONLY to unlock the output
        // list: preload opens a stream and stops it in the same breath (setupOutputPicker),
        // never reading any audio. Nothing else changes permission behavior.
        // SoundCloud's own pages only: links open other sites in this same window,
        // and any of them could otherwise record the mic without a prompt. Every
        // other site gets WebView2's normal "allow?" question.
        try
        {
            core.PermissionRequested += (s, e) =>
            {
                try
                {
                    if (e.PermissionKind == CoreWebView2PermissionKind.Microphone && TrustedSource(e.Uri))
                        e.State = CoreWebView2PermissionState.Allow;
                }
                catch { }
            };
        }
        catch { }

        // Serve the app folder to the page so the injected CSS can load logo.png.
        try
        {
            core.SetVirtualHostNameToFolderMapping("holdonquietly.app", assetDir,
                CoreWebView2HostResourceAccessKind.Allow);
        }
        catch { }

        // Inject all our page-side features (ad-skip, themes, clutter removal, titlebar).
        File.WriteAllText(LogFile, "init " + DateTime.Now + "\n");
        if (TestCopyEnvFile.Length > 0) Log("test copy: settings from " + TestCopyEnvFile);
        // After the log starts over, so what these two do stays in it.
        MigrateAccounts();               // seal saved logins an older build left in plain text
        _ = ResetForeignMicGrants(core); // and take back mic grants older builds gave other sites
        try
        {
            string preload = EmbeddedText("preload.js");
            if (string.IsNullOrEmpty(preload)) preload = File.ReadAllText(Path.Combine(baseDir, "preload.js"));
            Log("preload read: " + preload.Length + " chars (embedded=" + (EmbeddedText("preload.js") != null) + ")");
            // WebView2 runs this in every frame, and signed-in track pages are
            // SoundCloud's new React app in an iframe (/n/...). The theme editing
            // that page before React hydrated it broke it: track pages showed the
            // previous song. Same fix as the phone build: stay out of that frame.
            // Out of YouTube's player too (Go+ songs from YouTube): it's YouTube's
            // page, and the audio hooks in here would grab its video.
            // (Wrapping is safe: the host only ever calls window.* functions.)
            preload = "(function () {\nif (window !== window.top && (/^\\/n\\//.test(location.pathname) || /(^|\\.)youtube(-nocookie)?\\.com$/.test(location.hostname))) return;\n" + preload + "\n})();";
            await core.AddScriptToExecuteOnDocumentCreatedAsync(preload);
            Log("preload injected OK");
        }
        catch (Exception ex) { Log("preload FAIL: " + ex.Message); }

        try { SetupMediaKeys(); } catch (Exception ex) { Log("mediakeys FAIL: " + ex.Message); }

        // Network ad/tracker blocking. Filters for those hosts only: a "*" filter
        // sent every request the page makes (each audio segment, image and API
        // call) through this UI thread first, just to let nearly all of them pass.
        // Workers too: SoundCloud's service worker takes over the page within
        // seconds, and from then on requests come from it, which a page-only
        // filter never saw, so blocking stopped ~10 s after every launch.
        foreach (var h in AD_HOSTS)
        {
            foreach (string pat in new[] { "*://" + h + "/*", "*://*." + h + "/*" })
            {
                // An older WebView2 runtime lacks the worker-aware overload: page requests only, then.
                try { core.AddWebResourceRequestedFilter(pat, CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All); }
                catch { core.AddWebResourceRequestedFilter(pat, CoreWebView2WebResourceContext.All); }
            }
        }
        core.WebResourceRequested += (s, e) =>
        {
            try
            {
                // Match the host, not anywhere in the URL: a SoundCloud link that
                // merely mentions an ad domain in its query must still load.
                string host = new Uri(e.Request.Uri).Host;
                foreach (var h in AD_HOSTS)
                {
                    if (host.Equals(h, StringComparison.OrdinalIgnoreCase) || host.EndsWith("." + h, StringComparison.OrdinalIgnoreCase))
                    {
                        e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "");
                        return;
                    }
                }
            }
            catch { }
        };

        // Window-control messages from the injected titlebar.
        core.WebMessageReceived += (s, e) =>
        {
            // Only SoundCloud's own pages speak for the app. Ordinary links open in
            // this window, and any other site there would otherwise get the same
            // powers: "open:" hands its argument to the shell, "app:reset" signs
            // out and clears caches, "hook:set" swaps the webhook.
            if (!TrustedSource(e.Source)) { Log("message ignored from " + HostOf(e.Source)); return; }
            string m = e.TryGetWebMessageAsString();
            if (m != null && m.StartsWith("DBG")) Log(m);
            OnMessage(m);
        };

        // window.open / target="_blank".
        //   - OAuth sign-in popups (Google, Facebook, Apple, SoundCloud's own
        //     secure host) MUST open in-app in a WebView2 that shares this cookie
        //     store, or the login can't complete.
        //   - SoundCloud's own pages (Artist Studio, "Get unlimited uploads", Insights
        //     links, etc.) were also opening as a stray popup window. Those just
        //     navigate the MAIN window instead.
        //   - Any other site (an artist's links, Buy, a share button) opens in the
        //     default browser: in this window it took SoundCloud's place and stopped
        //     the song (Dec 6; YouTube already did this).
        core.NewWindowRequested += async (s, e) =>
        {
            e.Handled = true;

            if (IsGoAd(e.Uri)) { GoAdBlocked(e.Uri); return; }

            bool isAuth = IsSignInUrl(e.Uri);
            // SoundCloud's sign-in opens the Google window blank and only then sends
            // it to Google: window.open('about:blank') from the sign-in frame. That
            // blank window was loaded here as a plain link, which wiped SoundCloud
            // off this window, and Google never opened (Dec 5). A blank window from
            // the sign-in frame is a sign-in window. A blank one from anywhere else
            // gets a window too, and the first page it goes to decides (below).
            bool blank = IsBlankUrl(e.Uri);
            if (!isAuth && (blank || IsFacebook(e.Uri)))
            {
                string from = "";
                try { from = e.OriginalSourceFrameInfo?.Source ?? ""; } catch { }
                isAuth = IsSignInUrl(from);
            }

            // Non-auth link: the default browser, or the main window; no popup.
            if (!isAuth && !blank)
            {
                if (IsOutside(e.Uri)) OpenInBrowser(e.Uri);
                else try { core.Navigate(e.Uri); } catch { }
                return;
            }

            var deferral = e.GetDeferral();
            try
            {
                var popup = new Window
                {
                    Title = "holdonquietly",
                    Width = 500,
                    Height = 660,
                    Owner = win,
                    WindowStartupLocation = WindowStartupLocation.CenterOwner,
                    Background = System.Windows.Media.Brushes.Black,
                };
                Dark.Caption(popup);
                var pwv = new WebView2();
                popup.Content = pwv;
                // Closing the window doesn't end the page in it: every sign-in window
                // left its page running, hidden, until the app quit (Dec 5).
                popup.Closed += (a, b) => { try { pwv.Dispose(); } catch { } };
                popup.Show();
                await pwv.EnsureCoreWebView2Async(env); // same env => shared cookies/session
                pwv.CoreWebView2.Settings.UserAgent = CHROME_UA;
                pwv.CoreWebView2.WindowCloseRequested += (a, b) => { try { popup.Close(); } catch { } };
                if (!isAuth)
                {
                    // A blank window from outside the sign-in: a sign-in stays in it;
                    // anything else was a plain link after all, and goes where every
                    // other link goes.
                    bool decided = false;
                    pwv.CoreWebView2.NavigationStarting += (a, b) =>
                    {
                        if (decided || IsBlankUrl(b.Uri)) return;
                        decided = true;
                        if (IsSignInUrl(b.Uri)) return;
                        b.Cancel = true;
                        string uri = b.Uri;
                        popup.Dispatcher.BeginInvoke(new Action(() =>
                        {
                            try { popup.Close(); } catch { }
                            if (IsGoAd(uri)) GoAdBlocked(uri);
                            else if (IsOutside(uri)) OpenInBrowser(uri);
                            else try { core.Navigate(uri); } catch { }
                        }));
                    };
                }
                e.NewWindow = pwv.CoreWebView2;
            }
            catch { }
            finally { deferral.Complete(); }
        };

        // ...and the same page reached by a plain link in this window.
        core.NavigationStarting += (s, e) =>
        {
            if (IsGoAd(e.Uri)) { e.Cancel = true; GoAdBlocked(e.Uri); }
        };

        // Keep the window title fixed.
        core.DocumentTitleChanged += (s, e) => win.Title = AppTitle;

        // Load the ad-blocker extension (best effort).
        try
        {
            string ext = Path.Combine(baseDir, "extensions", "holdonquietly-blocker");
            if (Directory.Exists(ext)) await core.Profile.AddBrowserExtensionAsync(ext);
        }
        catch { }

        core.Navigate("https://soundcloud.com/discover");
        // A test copy (HOQ_DATADIR) stays silent: no Discord status, no friends-list
        // entry, no phone relay. It showed up as a second "you" and could overwrite
        // the real app's Discord status.
        // KeepAlive is gated too: its first tick connects, and a connected test copy
        // still sent SET_ACTIVITY under its own PID.
        if (!IsTestCopy)
        {
            _ = DiscordRpc.Connect();   // Rich Presence (best effort; needs Discord running)
            _ = DiscordRpc.KeepAlive(); // reconnect if Discord starts later / pipe drops
        }
        if (!IsTestCopy) _ = PhoneNowPlayingLoop();  // the phone's listening, onto the same presence
        _ = PhoneStatsLoop();       // the phone's play counts, onto the hoq account
        _ = FriendsLoop();          // poll the shared friends backend
        _ = ReadWebhook();          // warm the cache, so a later failed read still has a URL
        // (no FeedLoop: the community Feed tab is gone, so nothing polls /feed any more)
        _ = LinkServerLoop();       // holdonquietly:// links from a second launch (jam invites)
        LastFm.Load(userData);      // restore a saved Last.fm session if there is one
        // hoq account (holdonquietly.com): separate from the SoundCloud sign-in.
        HoqAccount.RunJs = js => win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
        HoqAccount.Load(userData);
        LastFm.OnStatus = (connected, u, queued, dead) => win.Dispatcher.InvokeAsync(() =>
        {
            try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqLastfm && window.__hoqLastfm(" + (connected ? "true" : "false") + "," + JsonSerializer.Serialize(u ?? "") + "," + JsonSerializer.Serialize(new { queued, dead }) + ")"); } catch { }
        });
        // ListenBrainz: the same, with a token pasted in Settings instead of a browser sign-in.
        ListenBrainz.RunJs = js => win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
        ListenBrainz.Load(userData);

        // Silent auto-update: check GitHub Releases in the background, stage a swap
        // if newer. RunJs lets the updater show a page toast; ApplyAndRestart does a
        // clean quit that lets the swap cmd replace the exe + relaunch.
        Updater.RunJs = js => win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
        Updater.ApplyAndRestart = () => win.Dispatcher.InvokeAsync(() =>
        {
            realQuit = true;
            Updater.LaunchSwap();
            try { tray.Visible = false; tray.Dispose(); } catch { }
            win.Close();
        });
        Updater.Start(userData);
    }

    const int WM_SYSCOMMAND = 0x0112;
    const int SC_SIZE = 0xF000;
    // WMSZ_* direction codes for SC_SIZE (reliable resize on frameless windows).
    static readonly System.Collections.Generic.Dictionary<string, int> SZ = new()
    {
        { "left", 1 }, { "right", 2 }, { "top", 3 }, { "topleft", 4 },
        { "topright", 5 }, { "bottom", 6 }, { "bottomleft", 7 }, { "bottomright", 8 }
    };

    static readonly HttpClient http = new HttpClient();
    // Same friends/feed service as before, now over https through the proxy
    // (builds up to v1.4.0 still use the plain-http :8790 directly).
    // HOQ_BACKEND points a test copy at a local proxy/friends-server.js (e.g.
    // http://127.0.0.1:18790, run with PORT=18790), so friends, feed and jams can
    // be tried without touching the real server.
    static readonly string TestBackend = (Environment.GetEnvironmentVariable("HOQ_BACKEND") ?? "").Trim().TrimEnd('/');
    static readonly string BACKEND = TestBackend.StartsWith("http", StringComparison.OrdinalIgnoreCase) ? TestBackend : "https://sc.holdonquietly.com/__hoq/fb";
    // A test copy stays off the shared backend unless it has its own.
    static bool BackendSilent => IsTestCopy && BACKEND != TestBackend;
    // HOQ_LISTED=1: the owner listens on it too, so it's in Friends listening as its own
    // SoundCloud account (not when a script started it). Jams and the feed stay silent.
    static readonly bool TestListed = IsTestCopy && Environment.GetEnvironmentVariable("HOQ_LISTED") == "1" && Environment.GetEnvironmentVariable("HOQ_NOACTIVATE") != "1";

    // The data folder (HOQ_DATADIR for a test copy, else %LocalAppData%\SoundCloudApp).
    // Saved accounts and webhook.txt live here so a test copy never touches the real ones.
    static string DataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SoundCloudApp");

    static string HostOf(string url) { try { return new Uri(url).Host; } catch { return "?"; } }
    // Sign-in pages (Google, Facebook, Apple, SoundCloud's own): their windows open
    // in-app on this window's cookies, or the sign-in can't finish.
    static bool IsSignInUrl(string url)
    {
        string h = HostOf(url).ToLowerInvariant();
        if (h.Contains("accounts.google") || h.Contains("appleid")
            || h.Contains("secure.soundcloud") || h.Contains("api-auth.soundcloud") || h.Contains("oauth")) return true;
        // Facebook's sign-in only: an artist's Facebook page is a link like any other
        // (it opened in the little sign-in window).
        return IsFacebook(url) && System.Text.RegularExpressions.Regex.IsMatch(new Uri(url).AbsolutePath, @"^/(v[0-9.]+/)?(dialog/oauth|login|oauth)", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    }
    static bool IsFacebook(string url) { string h = HostOf(url).ToLowerInvariant(); return h == "facebook.com" || h.EndsWith(".facebook.com"); }
    // A web page that isn't SoundCloud's.
    static bool IsOutside(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp)) return false;
        string h = u.Host.ToLowerInvariant();
        return !(h == "soundcloud.com" || h.EndsWith(".soundcloud.com") || h == "sndcdn.com" || h.EndsWith(".sndcdn.com")
              || h == "soundcloud.cloud" || h.EndsWith(".soundcloud.cloud"));
    }
    // Web links only: anything else would be handed to the shell as a program or file.
    // A test copy only logs it, so a check never opens tabs in the owner's browser.
    static void OpenInBrowser(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp)) return;
        if (IsTestCopy) { Log("browser: would open " + u.Host + u.AbsolutePath); return; }
        try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); } catch { }
    }
    static bool IsBlankUrl(string url) => string.IsNullOrEmpty(url) || url.StartsWith("about:", StringComparison.OrdinalIgnoreCase);
    // SoundCloud's Go+ sales / checkout page. Pressing play on a track only Go+ can
    // play opens it, and every new window here becomes a page load in the main
    // window: the sales page replaced SoundCloud (and the music). It never loads;
    // the page is told instead, so it can play that track in full another way.
    static bool IsGoAd(string url)
    {
        try
        {
            var u = new Uri(url);
            string h = u.Host.ToLowerInvariant(), p = u.AbsolutePath.TrimEnd('/').ToLowerInvariant();
            if (h == "checkout.soundcloud.com") return true;
            return (h == "soundcloud.com" || h == "www.soundcloud.com") && (p == "/go" || p == "/go-plus" || p == "/goplus");
        }
        catch { return false; }
    }
    static void GoAdBlocked(string url)
    {
        Log("Go+ page blocked: " + url);
        try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqGoAd && window.__hoqGoAd(" + JsonSerializer.Serialize(url) + ")"); } catch { }
    }
    static bool TrustedSource(string url)
    {
        string h = HostOf(url).ToLowerInvariant();
        return h == "soundcloud.com" || h.EndsWith(".soundcloud.com", StringComparison.Ordinal);
    }

    // Builds up to v1.6.37 granted the microphone to ANY site that asked, and
    // WebView2 keeps such grants in the profile. Put every one that isn't
    // SoundCloud's back to "ask".
    static async Task ResetForeignMicGrants(CoreWebView2 core)
    {
        try
        {
            foreach (var p in await core.Profile.GetNonDefaultPermissionSettingsAsync())
            {
                if (p.PermissionKind != CoreWebView2PermissionKind.Microphone || TrustedSource(p.PermissionOrigin)) continue;
                await core.Profile.SetPermissionStateAsync(p.PermissionKind, p.PermissionOrigin, CoreWebView2PermissionState.Default);
                Log("mic grant reset for " + HostOf(p.PermissionOrigin));
            }
        }
        catch (Exception ex) { Log("mic grant cleanup failed: " + ex.GetType().Name); }
    }

    // Data headed into ExecuteScriptAsync as a JS expression. The friends/feed
    // backend is a shared server, so whatever it returns must never become code:
    // only JSON that parses goes through (JSON is a subset of JS), else null.
    static string JsonOrNull(string s)
    {
        try { using var d = JsonDocument.Parse(s); return d.RootElement.GetRawText(); }
        catch { return "null"; }
    }

    static string Prop(JsonElement e, string k) => e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? (v.GetString() ?? "") : "";
    static int PropI(JsonElement e, string k) => e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : 0;
    static bool PropB(JsonElement e, string k) => e.TryGetProperty(k, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False) && v.GetBoolean();
    static bool PropBool(JsonElement e, string k, bool def) =>
        e.TryGetProperty(k, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False) ? v.GetBoolean() : def;

    // POST our now-playing to the shared friends backend (from the host = no CORS/mixed-content).
    // url/pos/dur/paused/rate let friends "listen along" (the server keeps them
    // from the friends-server version that knows them; older ones just ignore them).
    static bool IsTestCopy => !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("HOQ_DATADIR"));

    static async Task PostPresence(string id, string name, string sc, string title, string artist, string cover,
        string url = "", int pos = 0, int dur = 0, bool paused = false, double rate = 1, string jam = "", string ik = "")
    {
        if (string.IsNullOrEmpty(id) || (BackendSilent && !TestListed)) return;
        if (TestListed) Log("friends list: " + name + (title.Length > 0 ? ", " + title : " (nothing on)"));
        try
        {
            // ik: the app's private key for collecting jam invites (the server never lists it)
            string payload = JsonSerializer.Serialize(new { id, name, sc, title, artist, cover, url, pos, dur, paused, rate, jam, ik });
            await http.PostAsync(BACKEND + "/presence", new StringContent(payload, Encoding.UTF8, "application/json"));
        }
        catch { }
    }

    // GET through WebView2's own network stack (DevTools' Network.loadNetworkResource),
    // no cookies sent. Genius's bot screen turns away .NET's HTTPS client by its
    // handshake alone (403 whatever the headers) but lets the browser engine
    // through. CoreWebView2 calls: UI thread only.
    static async Task<(int status, string body)> BrowserGet(string url)
    {
        var core = wv.CoreWebView2;
        string frameId;
        using (var tree = JsonDocument.Parse(await core.CallDevToolsProtocolMethodAsync("Page.getFrameTree", "{}")))
            frameId = tree.RootElement.GetProperty("frameTree").GetProperty("frame").GetProperty("id").GetString();
        var load = core.CallDevToolsProtocolMethodAsync("Network.loadNetworkResource",
            JsonSerializer.Serialize(new { frameId, url, options = new { disableCache = true, includeCredentials = false } }));
        if (await Task.WhenAny(load, Task.Delay(12000)) != load) throw new TimeoutException("no answer in 12 s");
        using var res = JsonDocument.Parse(await load);
        var r = res.RootElement.GetProperty("resource");
        int status = r.TryGetProperty("httpStatusCode", out var sc) && sc.ValueKind == JsonValueKind.Number ? sc.GetInt32() : 0;
        if (!r.TryGetProperty("stream", out var st) || st.ValueKind != JsonValueKind.String) return (status, "");
        string handle = st.GetString();
        using var bytes = new MemoryStream();
        try
        {
            for (int i = 0; i < 64; i++)   // 4 MB at most
            {
                using var chunk = JsonDocument.Parse(await core.CallDevToolsProtocolMethodAsync("IO.read", JsonSerializer.Serialize(new { handle, size = 65536 })));
                var c = chunk.RootElement;
                string data = Prop(c, "data");
                byte[] b = c.TryGetProperty("base64Encoded", out var b64) && b64.ValueKind == JsonValueKind.True ? Convert.FromBase64String(data) : Encoding.UTF8.GetBytes(data);
                bytes.Write(b, 0, b.Length);
                if (c.TryGetProperty("eof", out var eof) && eof.ValueKind == JsonValueKind.True) break;
            }
        }
        finally { try { await core.CallDevToolsProtocolMethodAsync("IO.close", JsonSerializer.Serialize(new { handle })); } catch { } }
        return (status, Encoding.UTF8.GetString(bytes.ToArray()));
    }

    // Search → Lyrics: which songs have this line in them, from Genius's own site
    // search (no key). Only titles and artists go back: the page finds each song
    // on SoundCloud.
    static async Task LyricsSearch(string json)
    {
        string rid = "", list = "null";
        try
        {
            using var d = JsonDocument.Parse(json);
            rid = Prop(d.RootElement, "rid");
            string q = Prop(d.RootElement, "q").Trim();
            if (q.Length > 0 && q.Length <= 300)
            {
                var (status, body) = await BrowserGet("https://genius.com/api/search/multi?per_page=5&q=" + Uri.EscapeDataString(q));
                if (status != 200) Log("lyrics search: genius answered " + status);
                else
                {
                    using var g = JsonDocument.Parse(body);
                    var songs = new List<Dictionary<string, string>>();
                    var seen = new HashSet<string>();
                    var sections = g.RootElement.GetProperty("response").GetProperty("sections");
                    foreach (string want in new[] { "lyric", "song" })   // lines in the lyrics first, then titles
                        foreach (var sec in sections.EnumerateArray())
                        {
                            if (Prop(sec, "type") != want || !sec.TryGetProperty("hits", out var hits) || hits.ValueKind != JsonValueKind.Array) continue;
                            foreach (var h in hits.EnumerateArray())
                            {
                                if (songs.Count >= 6 || !h.TryGetProperty("result", out var r) || r.ValueKind != JsonValueKind.Object) continue;
                                string title = Prop(r, "title").Trim(), artist = Prop(r, "artist_names").Trim();
                                if (artist.Length == 0 && r.TryGetProperty("primary_artist", out var pa) && pa.ValueKind == JsonValueKind.Object) artist = Prop(pa, "name").Trim();
                                // skip Genius's own translation pages
                                if (title.Length == 0 || artist.StartsWith("Genius ", StringComparison.OrdinalIgnoreCase)) continue;
                                if (seen.Add((title + "|" + artist).ToLowerInvariant())) songs.Add(new Dictionary<string, string> { ["title"] = title, ["artist"] = artist });
                            }
                        }
                    list = JsonSerializer.Serialize(songs);
                }
            }
        }
        catch (Exception ex) { Log("lyrics search failed: " + ex.GetType().Name); }
        string js = "window.__hoqLyricsRes && window.__hoqLyricsRes(" + JsonSerializer.Serialize(rid) + "," + list + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // Lyrics while a song plays (Settings → Desktop → Lyrics, off by default): from
    // LRCLIB, an open lyrics database (lrclib.net, no account or key), asked from here
    // because the page can't reach other sites. Only the song's name, artist and length
    // go there. The pick: the same length give or take 3 s, synced lyrics first.
    static readonly string LRCLIB = Environment.GetEnvironmentVariable("HOQ_LRCLIB_ROOT") is string lr && lr.Length > 0 ? lr.TrimEnd('/') : "https://lrclib.net";
    static readonly HttpClient lyrHttp = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
    static readonly Dictionary<string, string> lyrCache = new Dictionary<string, string>();
    static async Task LyricsGet(string json)
    {
        string rid = "", res = "null";
        try
        {
            using var d = JsonDocument.Parse(json);
            rid = Prop(d.RootElement, "rid");
            string artist = Prop(d.RootElement, "artist").Trim(), title = Prop(d.RootElement, "title").Trim();
            int dur = PropI(d.RootElement, "dur");
            if (title.Length > 0 && title.Length <= 200 && artist.Length <= 200)
            {
                string key = (artist + "\u001f" + title + "\u001f" + dur).ToLowerInvariant();
                string hit;
                lock (lyrCache) lyrCache.TryGetValue(key, out hit);
                if (hit != null) res = hit;
                else
                {
                    using var req = new HttpRequestMessage(HttpMethod.Get, LRCLIB + "/api/search?track_name=" + Uri.EscapeDataString(title) +
                        (artist.Length > 0 ? "&artist_name=" + Uri.EscapeDataString(artist) : ""));
                    req.Headers.TryAddWithoutValidation("User-Agent", "holdonquietly/" + DiscordRpc.Version + " (https://github.com/dwindles/holdonquietly-soundcloud)");
                    using var resp = await lyrHttp.SendAsync(req);
                    if (!resp.IsSuccessStatusCode) Log("lyrics: lrclib answered " + (int)resp.StatusCode);
                    else
                    {
                        using var g = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                        JsonElement best = default; int bestScore = -1;
                        if (g.RootElement.ValueKind == JsonValueKind.Array)
                            foreach (var it in g.RootElement.EnumerateArray())
                            {
                                if (it.ValueKind != JsonValueKind.Object || (it.TryGetProperty("instrumental", out var ins) && ins.ValueKind == JsonValueKind.True)) continue;
                                double len = it.TryGetProperty("duration", out var du) && du.ValueKind == JsonValueKind.Number ? du.GetDouble() : 0;
                                bool near = dur <= 0 || len <= 0 || Math.Abs(len - dur) <= 3;
                                if (!near) continue;
                                int score = (Prop(it, "syncedLyrics").Length > 0 ? 2 : 0) + (Prop(it, "plainLyrics").Length > 0 ? 1 : 0);
                                if (score > bestScore) { best = it; bestScore = score; }
                            }
                        if (bestScore > 0)
                            res = JsonSerializer.Serialize(new Dictionary<string, string>
                            {
                                ["synced"] = Prop(best, "syncedLyrics"), ["plain"] = Prop(best, "plainLyrics"),
                                ["artist"] = Prop(best, "artistName"), ["title"] = Prop(best, "trackName"),
                            });
                        lock (lyrCache) { if (lyrCache.Count > 200) lyrCache.Clear(); lyrCache[key] = res; }
                    }
                }
            }
        }
        catch (Exception ex) { Log("lyrics: " + ex.GetType().Name); }
        string js = "window.__hoqLyricsGot && window.__hoqLyricsGot(" + JsonSerializer.Serialize(rid) + "," + res + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // Go+ songs from YouTube: the same recording on YouTube, for the page to rank
    // and play in YouTube's own embedded player. YouTube's own results page, by a
    // plain HTTPS request: through the WebView (BrowserGet) YouTube answers that
    // fetch with "No results found". Only what the page ranks with goes back: id,
    // title, channel, length, badges, views.
    static readonly System.Text.RegularExpressions.Regex YtIdRx = new System.Text.RegularExpressions.Regex("^[A-Za-z0-9_-]{11}$");
    // Its own client: keeps no cookies, and sends only the "reject all" answer to
    // YouTube's cookie question (SOCS=CAI), so a consent page can't stand in for the results.
    static readonly HttpClient ytHttp = new HttpClient(new SocketsHttpHandler
    {
        UseCookies = false,
        AutomaticDecompression = System.Net.DecompressionMethods.All,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    }) { Timeout = TimeSpan.FromSeconds(12) };
    static async Task<(int status, string body)> YtGet(string url)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.TryAddWithoutValidation("User-Agent", CHROME_UA);
        req.Headers.TryAddWithoutValidation("Accept-Language", "en-US,en;q=0.9");
        req.Headers.TryAddWithoutValidation("Cookie", "SOCS=CAI");
        using var resp = await ytHttp.SendAsync(req);
        return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
    }
    static async Task YtSearch(string json)
    {
        string rid = "", list = "null";
        try
        {
            using var d = JsonDocument.Parse(json);
            rid = Prop(d.RootElement, "rid");
            string q = Prop(d.RootElement, "q").Trim();
            if (q.Length > 0 && q.Length <= 200)
            {
                // sp=EgIQAQ== is YouTube's "Videos" filter: no channels, playlists or Shorts shelves
                var (status, body) = await YtGet("https://www.youtube.com/results?search_query=" + Uri.EscapeDataString(q) + "&sp=EgIQAQ%253D%253D");
                if (status != 200) Log("youtube search: answered " + status);
                else list = JsonSerializer.Serialize(await Task.Run(() => YtVideos(body)));
            }
        }
        catch (Exception ex) { Log("youtube search failed: " + ex.GetType().Name); }
        string js = "window.__hoqYtRes && window.__hoqYtRes(" + JsonSerializer.Serialize(rid) + "," + list + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // The results are the page's ytInitialData. A video in it is a videoRenderer, or
    // in the layout YouTube tries out on some requests (about 1 in 6), a lockupViewModel.
    static List<Dictionary<string, object>> YtVideos(string html)
    {
        var found = new List<Dictionary<string, object>>();
        int i = html.IndexOf("ytInitialData = ", StringComparison.Ordinal);
        if (i < 0) i = html.IndexOf("ytInitialData\"] = ", StringComparison.Ordinal);
        int start = i < 0 ? -1 : html.IndexOf('{', i);
        if (start < 0) { Log("youtube search: no results data in the page"); return found; }
        var reader = new Utf8JsonReader(Encoding.UTF8.GetBytes(html.Substring(start)));
        using var doc = JsonDocument.ParseValue(ref reader);   // that one value; the script after it is never read
        void Walk(JsonElement e, int depth)
        {
            if (found.Count >= 15 || depth > 48) return;
            if (e.ValueKind == JsonValueKind.Array) { foreach (var x in e.EnumerateArray()) Walk(x, depth + 1); return; }
            if (e.ValueKind != JsonValueKind.Object) return;
            foreach (var p in e.EnumerateObject())
            {
                if (p.Value.ValueKind == JsonValueKind.Object && (p.Name == "videoRenderer" || p.Name == "lockupViewModel"))
                {
                    var v = p.Name == "videoRenderer" ? YtVideo(p.Value) : YtLockup(p.Value);
                    if (v != null) found.Add(v);
                }
                else Walk(p.Value, depth + 1);
            }
        }
        Walk(doc.RootElement, 0);
        return found;
    }

    static string YtText(JsonElement o, string k)
    {
        if (!o.TryGetProperty(k, out var t) || t.ValueKind != JsonValueKind.Object) return "";
        if (t.TryGetProperty("simpleText", out var s) && s.ValueKind == JsonValueKind.String) return s.GetString() ?? "";
        if (!t.TryGetProperty("runs", out var runs) || runs.ValueKind != JsonValueKind.Array) return "";
        var sb = new StringBuilder();
        foreach (var r in runs.EnumerateArray()) sb.Append(Prop(r, "text"));
        return sb.ToString();
    }

    // "3:22" / "1:02:15" → seconds; 0 for anything else (a live stream or premiere has no length).
    static int YtSeconds(string len)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(len ?? "", @"^\d+(:\d\d){1,2}$")) return 0;
        int sec = 0;
        foreach (var part in len.Split(':')) sec = sec * 60 + int.Parse(part);
        return sec;
    }
    // "172M" / "1.2K" / "12,345 views" → a rough count (it only breaks ties).
    static long YtCount(string s)
    {
        var m = System.Text.RegularExpressions.Regex.Match(s ?? "", @"^([\d.,]+)\s*([KMB])?\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (!m.Success) return 0;
        string n = m.Groups[1].Value.Replace(",", "");
        if (!double.TryParse(n, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double d)) return 0;
        string k = m.Groups[2].Value.ToUpperInvariant();
        return (long)(d * (k == "K" ? 1e3 : k == "M" ? 1e6 : k == "B" ? 1e9 : 1));
    }

    static Dictionary<string, object> YtVideo(JsonElement v)
    {
        string id = Prop(v, "videoId");
        if (!YtIdRx.IsMatch(id)) return null;
        int sec = YtSeconds(YtText(v, "lengthText"));
        if (sec <= 0) return null;
        string ch = YtText(v, "ownerText");
        if (ch.Length == 0) ch = YtText(v, "longBylineText");
        bool artist = false, verified = false;   // the official-artist note badge / the plain check
        if (v.TryGetProperty("ownerBadges", out var badges) && badges.ValueKind == JsonValueKind.Array)
            foreach (var b in badges.EnumerateArray())
            {
                if (!b.TryGetProperty("metadataBadgeRenderer", out var mb) || mb.ValueKind != JsonValueKind.Object) continue;
                string style = Prop(mb, "style");
                if (style.Contains("VERIFIED_ARTIST")) artist = true; else if (style.Contains("VERIFIED")) verified = true;
            }
        long.TryParse(new string(YtText(v, "viewCountText").Where(char.IsDigit).ToArray()), out long views);
        return new Dictionary<string, object> { ["id"] = id, ["t"] = YtText(v, "title"), ["ch"] = ch, ["sec"] = sec, ["art"] = artist, ["ver"] = verified, ["views"] = views };
    }

    // The same, from the lockupViewModel layout: the length is a badge on the
    // thumbnail, the channel and its badge the first metadata row, views the second.
    static Dictionary<string, object> YtLockup(JsonElement l)
    {
        if (Prop(l, "contentType") != "LOCKUP_CONTENT_TYPE_VIDEO") return null;
        string id = Prop(l, "contentId");
        if (!YtIdRx.IsMatch(id)) return null;
        int sec = l.TryGetProperty("contentImage", out var img) ? YtBadgeSeconds(img, 0) : 0;
        if (sec <= 0) return null;
        string title = "", ch = "";
        bool artist = false, verified = false;
        long views = 0;
        if (l.TryGetProperty("metadata", out var md) && md.ValueKind == JsonValueKind.Object && md.TryGetProperty("lockupMetadataViewModel", out var lm) && lm.ValueKind == JsonValueKind.Object)
        {
            if (lm.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.Object) title = Prop(t, "content");
            if (lm.TryGetProperty("metadata", out var m2) && m2.ValueKind == JsonValueKind.Object && m2.TryGetProperty("contentMetadataViewModel", out var cm) && cm.ValueKind == JsonValueKind.Object
                && cm.TryGetProperty("metadataRows", out var rows) && rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() > 0
                && rows[0].ValueKind == JsonValueKind.Object && rows[0].TryGetProperty("metadataParts", out var parts) && parts.ValueKind == JsonValueKind.Array)
            {
                int k = 0;
                foreach (var p in parts.EnumerateArray())
                {
                    if (p.ValueKind != JsonValueKind.Object) { k++; continue; }
                    if (k == 0)
                    {
                        if (p.TryGetProperty("text", out var tx) && tx.ValueKind == JsonValueKind.Object) ch = Prop(tx, "content");
                        if (ch.Length == 0 && p.TryGetProperty("avatarStack", out var av) && av.ValueKind == JsonValueKind.Object
                            && av.TryGetProperty("avatarStackViewModel", out var avm) && avm.ValueKind == JsonValueKind.Object
                            && avm.TryGetProperty("text", out var at) && at.ValueKind == JsonValueKind.Object) ch = Prop(at, "content");
                        if (p.TryGetProperty("icon", out var ic) && ic.ValueKind == JsonValueKind.Object)
                        {
                            string name = Prop(ic, "name"), label = Prop(ic, "accessibilityLabel");
                            if (name == "AUDIO_BADGE" || label.Contains("Official Artist")) artist = true;
                            else if (name.Contains("CHECK") || label.Contains("Verified")) verified = true;
                        }
                    }
                    else if (k == 1 && p.TryGetProperty("text", out var vt) && vt.ValueKind == JsonValueKind.Object) views = YtCount(Prop(vt, "content"));
                    k++;
                }
            }
        }
        if (title.Length == 0) return null;
        return new Dictionary<string, object> { ["id"] = id, ["t"] = title, ["ch"] = ch, ["sec"] = sec, ["art"] = artist, ["ver"] = verified, ["views"] = views };
    }
    static int YtBadgeSeconds(JsonElement e, int depth)
    {
        if (depth > 12) return 0;
        if (e.ValueKind == JsonValueKind.Array) { foreach (var x in e.EnumerateArray()) { int s = YtBadgeSeconds(x, depth + 1); if (s > 0) return s; } return 0; }
        if (e.ValueKind != JsonValueKind.Object) return 0;
        if (e.TryGetProperty("thumbnailBadgeViewModel", out var b) && b.ValueKind == JsonValueKind.Object) { int s = YtSeconds(Prop(b, "text")); if (s > 0) return s; }
        foreach (var p in e.EnumerateObject()) { int s = YtBadgeSeconds(p.Value, depth + 1); if (s > 0) return s; }
        return 0;
    }

    // ===== Jam (a shared listening session, proxy/friends-server.js /jam/*) =====
    // Host-side like friends and feed (no CORS from the page). The page asks with
    // jam:req:{rid,op,body} and hears back window.__hoqJamRes(rid, status, json).
    // jam:watch keeps one long-poll open on the jam and hands each change to
    // window.__hoqJam(state); {"ended":true,...} when it's over for this app.
    static readonly string[] JAM_OPS = { "start", "join", "add", "remove", "now", "leave", "end", "invite", "invites", "react", "skip", "pass" };
    static System.Threading.CancellationTokenSource jamWatch;

    static async Task JamRequest(string json)
    {
        string rid = "", op = "", result = "null";
        int status = 0;
        try
        {
            using var d = JsonDocument.Parse(json);
            var r = d.RootElement;
            rid = Prop(r, "rid"); op = Prop(r, "op");
            if (BackendSilent || Array.IndexOf(JAM_OPS, op) < 0 || !r.TryGetProperty("body", out var body) || body.ValueKind != JsonValueKind.Object) status = 400;
            else
            {
                using var resp = await http.PostAsync(BACKEND + "/jam/" + op, new StringContent(body.GetRawText(), Encoding.UTF8, "application/json"));
                status = (int)resp.StatusCode;
                result = JsonOrNull(await resp.Content.ReadAsStringAsync());
            }
        }
        catch (Exception ex) { Log("jam " + op + " failed: " + ex.GetType().Name); }
        string js = "window.__hoqJamRes && window.__hoqJamRes(" + JsonSerializer.Serialize(rid) + "," + status + "," + result + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // Watch one jam (null: stop watching).
    static void JamWatch(string json)
    {
        jamWatch?.Cancel();
        jamWatch = null;
        if (json == null || BackendSilent) return;
        string code, id, key;
        try { using var d = JsonDocument.Parse(json); var r = d.RootElement; code = Prop(r, "code"); id = Prop(r, "id"); key = Prop(r, "key"); }
        catch { return; }
        if (code.Length == 0 || id.Length == 0 || key.Length == 0) return;
        var cts = new System.Threading.CancellationTokenSource();
        jamWatch = cts;
        _ = JamWatchLoop(code, id, key, cts.Token);
    }

    static async Task JamWatchLoop(string code, string id, string key, System.Threading.CancellationToken ct)
    {
        long v = -1;
        int fails = 0;
        string q = BACKEND + "/jam/state?code=" + Uri.EscapeDataString(code) + "&id=" + Uri.EscapeDataString(id) + "&key=" + Uri.EscapeDataString(key) + "&v=";
        while (!ct.IsCancellationRequested)
        {
            string push = null;
            long was = v;
            var asked = DateTime.UtcNow;
            try
            {
                using var t = System.Threading.CancellationTokenSource.CreateLinkedTokenSource(ct);
                t.CancelAfter(TimeSpan.FromSeconds(40));   // the server answers within ~20 s
                using var resp = await http.GetAsync(q + v, t.Token);
                string body = await resp.Content.ReadAsStringAsync(t.Token);
                int st = (int)resp.StatusCode;
                if (st == 404 || st == 403) push = "{\"ended\":true,\"why\":\"" + (st == 403 ? "removed" : "ended") + "\"}";
                else if (resp.IsSuccessStatusCode)
                {
                    push = JsonOrNull(body);
                    using var d = JsonDocument.Parse(push);
                    if (d.RootElement.ValueKind != JsonValueKind.Object || !d.RootElement.TryGetProperty("v", out var vv) || vv.ValueKind != JsonValueKind.Number)
                        throw new InvalidDataException("jam state wasn't a jam");
                    v = vv.GetInt64();
                    fails = 0;
                }
                else throw new HttpRequestException("jam state answered " + st);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex)
            {
                if (++fails == 3) Log("jam watch: " + ex.GetType().Name + ", retrying");
                try { await Task.Delay(Math.Min(15000, 1500 * fails), ct); } catch { return; }
                continue;
            }
            if (ct.IsCancellationRequested) return;
            string js = "window.__hoqJam && window.__hoqJam(" + push + ")";
            await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
            if (push.StartsWith("{\"ended\"", StringComparison.Ordinal)) return;
            // Nothing new, straight away: the server has no room to hold the request
            // (its waiter cap). Asking again at once made a tight loop.
            if (v == was && (DateTime.UtcNow - asked).TotalMilliseconds < 1000)
                try { await Task.Delay(2000, ct); } catch { return; }
        }
    }

    // Post the current track to a Discord webhook. The URL is read from a LOCAL
    // config file (%LocalAppData%\SoundCloudApp\webhook.txt) — never embedded in
    // the app/repo — so the public build can't be abused to spam a channel. The
    // POST is host-side because Discord webhook endpoints don't send CORS headers.
    static string WebhookPath() => Path.Combine(DataDir, "webhook.txt");

    // Remembered after the first good read. A momentary failure to read the file
    // (AV scan, another process holding it, transient IO) used to drop the request
    // silently and look exactly like "it worked for a second, then stopped".
    static string _webhookCache = "";

    // Discord's allowed_mentions with nothing allowed: the text still shows, no one is pinged.
    static readonly Dictionary<string, object> NoMentions = new() { ["parse"] = Array.Empty<string>() };

    // Fallback home for the URL, written by Settings → Discord webhook. The
    // registry is a separate storage path from the folder above, so it still
    // works when the file can't be read.
    const string HOOK_REG_KEY = @"Software\holdonquietly";
    const string HOOK_REG_VAL = "DiscordWebhook";

    static async Task<string> ReadWebhook()
    {
        // Every failed attempt records exactly why. On 2026-10-08 an Explorer-
        // launched copy got File.Exists=false for a file that was there with full
        // permissions — File.Exists folds every error into "false", so the file is
        // now opened directly and the real exception is logged.
        string why = "";
        for (int attempt = 1; attempt <= 3; attempt++)
        {
            var reasons = new List<string>();
            foreach (string path in WebhookFileCandidates())
            {
                try
                {
                    string t;
                    using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    using (var sr = new StreamReader(fs)) t = sr.ReadToEnd().Trim();
                    if (t.StartsWith("http", StringComparison.Ordinal)) { _webhookCache = t; return t; }
                    reasons.Add(path + ": " + (t.Length == 0 ? "empty" : "not a URL (" + t.Length + " chars)"));
                }
                catch (FileNotFoundException) { reasons.Add(path + ": not found"); }
                catch (DirectoryNotFoundException) { reasons.Add(path + ": folder not found"); }
                catch (Exception ex) { reasons.Add(path + ": " + ex.GetType().Name + " 0x" + ex.HResult.ToString("x8") + " " + ex.Message); }
            }
            string reg = ReadWebhookRegistry();
            if (reg.StartsWith("http", StringComparison.Ordinal))
            {
                Log("webhook: file unreadable (" + string.Join(" | ", reasons) + ") — using the registry copy");
                _webhookCache = reg;
                return reg;
            }
            reasons.Add("registry: " + (reg.Length == 0 ? "not set" : "not a URL"));
            why = string.Join(" | ", reasons);
            Log("webhook read attempt " + attempt + " failed: " + why);
            if (attempt < 3) await Task.Delay(300 * attempt);
        }
        // What this process can actually see in the folder — pins down a file that
        // exists for other programs but not for this one.
        try
        {
            string d = Path.GetDirectoryName(WebhookPath());
            Log("webhook folder as the app sees it: exists=" + Directory.Exists(d) +
                (Directory.Exists(d) ? " files=[" + string.Join(",", Directory.GetFiles(d).Select(Path.GetFileName)) + "]" : ""));
        }
        catch (Exception ex) { Log("webhook folder list failed: " + ex.Message); }
        if (!string.IsNullOrEmpty(_webhookCache))
        {
            Log("webhook: unreadable right now, using the URL cached this session");
            return _webhookCache;
        }
        return "";
    }

    // The original file, then one beside the exe (handy for the portable build).
    // A test copy uses only its own data folder: the exe it runs may be the real one.
    static IEnumerable<string> WebhookFileCandidates()
    {
        yield return WebhookPath();
        if (!IsTestCopy) yield return Path.Combine(AppContext.BaseDirectory, "webhook.txt");
    }

    // The registry copy is shared by every copy of the app, so a test copy neither
    // reads it (its Share would post to the real channel) nor changes it.
    static string ReadWebhookRegistry()
    {
        if (IsTestCopy) return "";
        try
        {
            using var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(HOOK_REG_KEY);
            return ((k?.GetValue(HOOK_REG_VAL) as string) ?? "").Trim();
        }
        catch { return ""; }
    }

    // Settings → Discord webhook. Saved to the registry and the file; the page
    // only ever hears back whether one is set, never the URL itself.
    static async Task SetWebhook(string url)
    {
        url = (url ?? "").Trim();
        if (!(Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Scheme == Uri.UriSchemeHttps &&
              u.AbsolutePath.StartsWith("/api/webhooks/", StringComparison.OrdinalIgnoreCase)))
        {
            await SendHookStatus("That isn't a Discord webhook URL.");
            return;
        }
        bool reg = false, file = false;
        if (!IsTestCopy)
        {
            try { using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(HOOK_REG_KEY); k.SetValue(HOOK_REG_VAL, url); reg = true; }
            catch (Exception ex) { Log("webhook save (registry) failed: " + ex.Message); }
        }
        try { string p = WebhookPath(); Directory.CreateDirectory(Path.GetDirectoryName(p)); File.WriteAllText(p, url); file = true; }
        catch (Exception ex) { Log("webhook save (file) failed: " + ex.GetType().Name + " " + ex.Message); }
        _webhookCache = url;
        Log("webhook saved: registry=" + reg + " file=" + file);
        await SendHookStatus(reg || file ? null : "Saved for this session only — it couldn't be written to disk.");
    }

    static async Task ClearWebhook()
    {
        if (!IsTestCopy)
            try { using var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(HOOK_REG_KEY, true); k?.DeleteValue(HOOK_REG_VAL, false); } catch { }
        // Every file ReadWebhook looks at, the one beside the exe included: leaving
        // it meant "Remove" changed nothing for the portable build.
        foreach (string path in WebhookFileCandidates())
        {
            try { File.Delete(path); }
            catch (Exception ex) { Log("webhook remove (" + path + ") failed: " + ex.GetType().Name); }
        }
        _webhookCache = "";
        Log("webhook removed");
        await SendHookStatus(null);
    }

    // "Log in on your phone". This app is already signed in, so it hands the phone
    // SoundCloud's two login cookies through a QR code. They ride in the link's
    // fragment (after #), which browsers never send to any server — not even our
    // proxy — and the proxy page turns them back into cookies (preload:
    // "redeem side"). Neither cookie is HttpOnly, so a page script can set them.
    // HOQ_PROXY points a test copy at a local proxy/pair-server.js (http://127.0.0.1:13097,
    // run with PORT=13097 HOQ_PAIR_TEST=1), so the phone relay and remote can be tried.
    static readonly string TestProxy = IsTestCopy ? (Environment.GetEnvironmentVariable("HOQ_PROXY") ?? "").Trim().TrimEnd('/') : "";
    static readonly string PROXY_ORIGIN = TestProxy.StartsWith("http://127.0.0.1:", StringComparison.Ordinal) ? TestProxy : "https://sc.holdonquietly.com";

    // The QR holds a one-time link (64 characters: a 33-square code, easy for any
    // camera), not the login itself: that ran to several hundred characters and
    // made a code too dense to scan. Only if the pairing service can't be reached
    // does it fall back to the whole login in the link.
    static async Task SendPairQr()
    {
        string img = "", err = "";
        bool once = false;
        try
        {
            var (oauth, sess) = await PairCookies();
            if (oauth.Length == 0) err = "Sign in to SoundCloud in this app first.";
            else
            {
                var (link, linkErr) = await MakePairLink(oauth, sess);
                string url = link;
                once = url.Length > 0;
                if (!once)
                {
                    Log("pair: no one-time link (" + linkErr + "), using the long code");
                    string json = JsonSerializer.Serialize(new Dictionary<string, string> { ["o"] = oauth, ["s"] = sess });
                    string b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(json)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
                    url = PROXY_ORIGIN + "/#hoq-login=" + b64;
                }
                using var gen = new QRCoder.QRCodeGenerator();
                using var data = gen.CreateQrCode(url, QRCoder.QRCodeGenerator.ECCLevel.M);
                img = "data:image/png;base64," + Convert.ToBase64String(new QRCoder.PngByteQRCode(data).GetGraphic(8));
                // Length only — the link itself is a login, never written anywhere.
                Log("pair: code ready (" + (once ? "one-time" : "long") + " link, " + url.Length + " chars, " + data.ModuleMatrix.Count + " modules incl. border, session cookie " + (sess.Length > 0 ? "included" : "missing") + ")");
            }
        }
        catch (Exception ex) { err = "Couldn't make the code."; Log("pair failed: " + ex.GetType().Name + " " + ex.Message); }
        string js = "window.__hoqPairQr && window.__hoqPairQr(" + JsonSerializer.Serialize(img) + "," + JsonSerializer.Serialize(err) + "," + (once ? "true" : "false") + ")";
        try { await wv.CoreWebView2.ExecuteScriptAsync(js); } catch { }
    }

    static async Task<(string oauth, string sess)> PairCookies()
    {
        var cookies = await wv.CoreWebView2.CookieManager.GetCookiesAsync("https://soundcloud.com");
        return (cookies.FirstOrDefault(c => c.Name == "oauth_token")?.Value ?? "",
                cookies.FirstOrDefault(c => c.Name == "sc_session")?.Value ?? "");
    }

    // Hand the two cookies to the proxy's pairing service (https,
    // proxy/pair-server.js) and get back a link that works once, within 10
    // minutes. The link carries only a random id, not the login.
    static async Task<(string link, string err)> MakePairLink(string oauth, string sess)
    {
        try
        {
            string body = JsonSerializer.Serialize(new Dictionary<string, string> { ["o"] = oauth, ["s"] = sess });
            using var cts = new System.Threading.CancellationTokenSource(TimeSpan.FromSeconds(8));
            var resp = await http.PostAsync(PROXY_ORIGIN + "/__hoq/pair", new StringContent(body, Encoding.UTF8, "application/json"), cts.Token);
            if (!resp.IsSuccessStatusCode) return ("", "The pairing service answered " + (int)resp.StatusCode + ".");
            using var reply = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
            string id = reply.RootElement.GetProperty("id").GetString() ?? "";
            if (!System.Text.RegularExpressions.Regex.IsMatch(id, "^[A-Za-z0-9_-]{16,64}$")) return ("", "The pairing service sent a bad id.");
            Log("pair: one-time link made");
            return (PROXY_ORIGIN + "/__hoq/pair/" + id, "");
        }
        catch (Exception ex) { Log("pair link failed: " + ex.GetType().Name + " " + ex.Message); return ("", "Couldn't reach the pairing service."); }
    }

    // For when the phone can't see this screen: the same one-time link, copied.
    static async Task SendPairLink()
    {
        string link = "", err = "";
        try
        {
            var (oauth, sess) = await PairCookies();
            if (oauth.Length == 0) err = "Sign in to SoundCloud in this app first.";
            else (link, err) = await MakePairLink(oauth, sess);
        }
        catch (Exception ex) { err = "Couldn't make a link."; Log("pair link failed: " + ex.GetType().Name + " " + ex.Message); }
        string js = "window.__hoqPairLink && window.__hoqPairLink(" + JsonSerializer.Serialize(link) + "," + JsonSerializer.Serialize(err) + ")";
        try { await wv.CoreWebView2.ExecuteScriptAsync(js); } catch { }
    }

    // Phone → Discord. Discord only takes Rich Presence from a program beside its
    // desktop client, so the phone build reports what it's playing to the proxy
    // (/__hoq/np, proxy/pair-server.js) and this long-polls it as the same
    // SoundCloud account — the server matches the two by whose token each holds.
    // The phone site's listening stats (it reports its whole tally to the proxy,
    // keyed by the SoundCloud account) go onto the hoq account as the phone's own
    // entry, so the totals include phone listening without counting anything twice.
    static async Task PhoneStatsLoop()
    {
        long lastAt = 0;
        await Task.Delay(20000);
        while (true)
        {
            try
            {
                if (HoqAccount.SignedIn)
                {
                    string token = await ReadOauthToken();
                    if (token.Length > 0)
                    {
                        using var req = new HttpRequestMessage(HttpMethod.Get, PROXY_ORIGIN + "/__hoq/stats");
                        req.Headers.TryAddWithoutValidation("Authorization", "OAuth " + token);
                        using var resp = await http.SendAsync(req);
                        if (resp.IsSuccessStatusCode)
                        {
                            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
                            var r = doc.RootElement;
                            long at = r.TryGetProperty("at", out var a) && a.ValueKind == JsonValueKind.Number ? a.GetInt64() : 0;
                            if (at > 0 && at != lastAt && r.TryGetProperty("stats", out var s) && s.ValueKind == JsonValueKind.Object)
                            {
                                string dev = Prop(s, "device");
                                if (System.Text.RegularExpressions.Regex.IsMatch(dev, "^[A-Za-z0-9]{4,40}$"))
                                {
                                    string ok = await HoqAccount.Api(HttpMethod.Put, "/api/account/me/appdata/sc-stats:" + dev, "{\"data\":" + s.GetRawText() + "}");
                                    if (ok != null) { lastAt = at; Log("phone stats -> account (" + PropI(s, "plays") + " plays)"); await HoqStatsPull(); }
                                }
                            }
                        }
                    }
                }
            }
            catch (Exception ex) { Log("phone stats: " + ex.GetType().Name); }
            await Task.Delay(TimeSpan.FromMinutes(5));
        }
    }

    static async Task PhoneNowPlayingLoop()
    {
        long have = -1;
        string token = "", logged = null;
        DateTime tokenAt = default;
        int refused = 0;   // 401s in a row
        while (true)
        {
            try
            {
                if (token.Length == 0 || DateTime.UtcNow - tokenAt > TimeSpan.FromMinutes(10))
                {
                    token = await ReadOauthToken();
                    tokenAt = DateTime.UtcNow;
                }
                if (token.Length == 0) { await Task.Delay(30000); continue; }   // signed out here

                using var cts = new System.Threading.CancellationTokenSource(TimeSpan.FromSeconds(45));
                using var req = new HttpRequestMessage(HttpMethod.Get, PROXY_ORIGIN + "/__hoq/np?v=" + have);
                req.Headers.TryAddWithoutValidation("Authorization", "OAuth " + token);
                using var resp = await http.SendAsync(req, cts.Token);
                if ((int)resp.StatusCode == 401)
                {
                    // The server (asking SoundCloud) didn't take this sign-in. Said once,
                    // and asked less often while it lasts (it was every 30 s, all day).
                    if (++refused == 1) Log("phone np: the server didn't accept the sign-in (401)");
                    token = "";
                    await Task.Delay(TimeSpan.FromSeconds(Math.Min(600, 30 << Math.Min(refused - 1, 5))));
                    continue;
                }
                if (!resp.IsSuccessStatusCode) { await Task.Delay(15000); continue; }
                if (refused > 0) { Log("phone np: sign-in accepted again"); refused = 0; }

                var r = JsonDocument.Parse(await resp.Content.ReadAsStringAsync()).RootElement;
                long v = r.GetProperty("v").GetInt64();
                if (v == have) continue;
                have = v;
                DiscordRpc.Track t = null;
                if (r.TryGetProperty("track", out var tr) && tr.ValueKind == JsonValueKind.Object && Prop(tr, "title").Length > 0)
                    t = new DiscordRpc.Track
                    {
                        Title = Prop(tr, "title"), Artist = Prop(tr, "artist"), Cover = Prop(tr, "cover"),
                        Url = Prop(tr, "url"), ArtistUrl = Prop(tr, "artistUrl"),
                        Pos = PropI(tr, "pos"), Dur = PropI(tr, "dur"), Paused = PropB(tr, "paused"),
                        Status = Prop(tr, "status") is var s && s.Length > 0 ? s : "artist",
                        Buttons = PropBool(tr, "buttons", true), PauseHide = PropBool(tr, "pauseHide", true),
                    };
                DiscordRpc.UpdatePhone(t, PropI(r, "age"));
                string line = t == null ? "nothing" : "title=\"" + t.Title + "\" paused=" + t.Paused;
                if (line != logged) { logged = line; Log("phone np <- " + line); }
            }
            catch (Exception ex)
            {
                Log("phone np: " + ex.GetType().Name);
                await Task.Delay(15000);
            }
        }
    }

    // The signed-in SoundCloud token, read on the UI thread (WebView2 objects
    // belong to it).
    static Task<string> ReadOauthToken() =>
        win.Dispatcher.InvokeAsync(async () =>
        {
            var cookies = await wv.CoreWebView2.CookieManager.GetCookiesAsync("https://soundcloud.com");
            return cookies.FirstOrDefault(c => c.Name == "oauth_token")?.Value ?? "";
        }).Task.Unwrap();

    static async Task SendHookStatus(string err)
    {
        bool set = !string.IsNullOrEmpty(_webhookCache) || !string.IsNullOrEmpty(await ReadWebhook());
        string js = "window.__hoqHookStatus && window.__hoqHookStatus(" + (set ? "true" : "false") + "," + JsonSerializer.Serialize(err ?? "") + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // Tell the page how a play request went. The button shows "Queued" the
    // moment it's clicked, so without this a request that never reached
    // Discord looked like it worked, and the one-per-track lock blocked a retry.
    static void PlayResult(bool ok, string reason)
    {
        string r = (reason ?? "").Replace("\\", "").Replace("\"", "'").Replace("\r", " ").Replace("\n", " ");
        win?.Dispatcher.InvokeAsync(() =>
        {
            try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqPlayResult && window.__hoqPlayResult(" + (ok ? "true" : "false") + ",\"" + r + "\")"); } catch { }
        });
    }

    // Monthly recap image (drawn by the page): post it to the Discord webhook, or
    // save it to Pictures\holdonquietly. The page gets __hoqRecapResult(ok, text).
    static async Task RecapImage(string json, bool share)
    {
        string result;
        bool ok = false;
        try
        {
            var r = JsonDocument.Parse(json).RootElement;
            string data = Prop(r, "png"), month = Prop(r, "month"), caption = Prop(r, "caption");
            if (!data.StartsWith("data:image/png;base64,")) throw new InvalidDataException("not a png");
            byte[] png = Convert.FromBase64String(data.Substring(22));
            if (png.Length > 8 * 1024 * 1024) throw new InvalidDataException("too big");
            string safeMonth = new string(month.Where(c => char.IsAsciiLetterOrDigit(c) || c == '-').ToArray());
            if (safeMonth.Length == 0) safeMonth = DateTime.Now.ToString("yyyy-MM");
            if (share)
            {
                string wh = await ReadWebhook();
                if (string.IsNullOrEmpty(wh) || !wh.StartsWith("http")) result = "No Discord webhook set (Settings → Discord webhook)";
                else
                {
                    using var form = new MultipartFormDataContent();
                    form.Add(new StringContent(JsonSerializer.Serialize(new Dictionary<string, object>
                    {
                        ["content"] = caption.Length > 0 ? caption[..Math.Min(caption.Length, 300)] : "my month on holdonquietly",
                        ["allowed_mentions"] = NoMentions,   // the caption carries names too
                    }), Encoding.UTF8, "application/json"), "payload_json");
                    var file = new ByteArrayContent(png);
                    file.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png");
                    form.Add(file, "files[0]", "recap-" + safeMonth + ".png");
                    using var resp = await http.PostAsync(wh, form);
                    ok = resp.IsSuccessStatusCode;
                    result = ok ? "Shared to Discord" : "Discord said " + (int)resp.StatusCode;
                }
            }
            else
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "holdonquietly");
                Directory.CreateDirectory(dir);
                string path = Path.Combine(dir, "recap-" + safeMonth + ".png");
                await File.WriteAllBytesAsync(path, png);
                System.Diagnostics.Process.Start("explorer.exe", "/select,\"" + path + "\"");
                ok = true;
                result = "Saved to Pictures\\holdonquietly";
            }
        }
        catch (Exception ex) { result = "Couldn't " + (share ? "share" : "save") + " it"; Log("recap: " + ex.GetType().Name + " " + ex.Message); }
        string js = "window.__hoqRecapResult && window.__hoqRecapResult(" + (ok ? "true" : "false") + "," + JsonSerializer.Serialize(result) + ")";
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    static async Task PostWebhook(string json, bool play = false)
    {
        try
        {
            string wh = await ReadWebhook();
            if (string.IsNullOrEmpty(wh) || !wh.StartsWith("http"))
            {
                Log((play ? "playreq" : "share") + " ABORT: webhook not configured at " + WebhookPath());
                if (play) PlayResult(false, "no webhook — add it in Settings");
                return;
            }

            var r = JsonDocument.Parse(json).RootElement;
            string title = Prop(r, "title"), artist = Prop(r, "artist"), cover = Prop(r, "cover"),
                   url = Prop(r, "url"), name = Prop(r, "name"), avatar = Prop(r, "avatar"), length = Prop(r, "length");
            if (string.IsNullOrEmpty(title))
            {
                Log((play ? "playreq" : "share") + " ABORT: payload had no title");
                if (play) PlayResult(false, "no track info");
                return;
            }
            Log((play ? "playreq" : "share") + " -> title=\"" + title + "\" url=" + (string.IsNullOrEmpty(url) ? "(none)" : url));

            int color = 0xff5500;
            if (r.TryGetProperty("color", out var cc) && cc.ValueKind == JsonValueKind.Number) color = cc.GetInt32();

            // ---- Components V2 card -----------------------------------------------
            // A plain channel webhook CAN post a V2 card — but only with the
            // ?with_components=true query flag below; without it Discord strips the
            // components and the post fails as an empty message (50006). A V2 message
            // carries no embeds, so the marker the bot keys off lives in the footer
            // text ("Play in Discord" / "via holdonquietly"), and the track link is
            // the markdown link in the title line.
            string authorName = string.IsNullOrEmpty(name)
                ? (play ? "Play request" : "Now playing")
                : (name + (play ? " wants to play this" : " shared a track"));

            // The artist's profile is the first path segment of the track URL, so we
            // can link "by <artist>" without the page having to send a separate field.
            string artistUrl = "";
            try
            {
                if (!string.IsNullOrEmpty(url))
                {
                    var uu = new Uri(url);
                    var seg = uu.AbsolutePath.Trim('/').Split('/');
                    if (seg.Length >= 2 && seg[0].Length > 0) artistUrl = uu.GetLeftPart(UriPartial.Authority) + "/" + seg[0];
                }
            }
            catch { }

            var head = new StringBuilder();
            head.Append("-# ").Append(authorName).Append("\n### ");
            head.Append(string.IsNullOrEmpty(url) ? title : "[" + title + "](" + url + ")");
            var meta = new List<string>();
            if (!string.IsNullOrEmpty(artist))
                meta.Add(string.IsNullOrEmpty(artistUrl) ? ("by **" + artist + "**") : ("by [" + artist + "](" + artistUrl + ")"));
            if (!string.IsNullOrEmpty(length)) meta.Add(length);
            if (meta.Count > 0) head.Append("\n").Append(string.Join("  ·  ", meta));

            var headerDisplay = new Dictionary<string, object> { ["type"] = 10, ["content"] = head.ToString() };

            string marker = play ? "Play in Discord" : "via holdonquietly";
            var footerDisplay = new Dictionary<string, object>
            {
                ["type"] = 10,
                ["content"] = "-# " + marker + "  ·  <t:" + DateTimeOffset.UtcNow.ToUnixTimeSeconds() + ":R>",
            };

            // Full-width header, then the cover art BIG (a media gallery, not the small
            // thumbnail accessory it used to be), then the footer.
            var inner = new List<object> { headerDisplay };
            if (!string.IsNullOrEmpty(cover))
                inner.Add(new Dictionary<string, object>
                {
                    ["type"] = 12, // Media Gallery — the big image slot
                    ["items"] = new object[] { new Dictionary<string, object> { ["media"] = new Dictionary<string, object> { ["url"] = cover } } },
                });
            inner.Add(footerDisplay);

            var container = new Dictionary<string, object>
            {
                ["type"] = 17,                 // Container — accent_color is the left bar
                ["accent_color"] = color,
                ["components"] = inner.ToArray(),
            };

            var payload = new Dictionary<string, object>
            {
                ["username"] = string.IsNullOrEmpty(name) ? "holdonquietly" : name,
                ["flags"] = 32768,             // IS_COMPONENTS_V2 (1 << 15)
                ["components"] = new object[] { container },
                // Titles and names are anyone's text: a track called "@everyone…"
                // (or one carrying a role mention) must never ping the server.
                ["allowed_mentions"] = NoMentions,
            };
            if (!string.IsNullOrEmpty(avatar)) payload["avatar_url"] = avatar;

            string postUrl = wh + (wh.Contains("?") ? "&" : "?") + "with_components=true";
            var resp = await http.PostAsync(postUrl, new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"));
            // Discord answers 204 on success; anything else (bad hook, rate limit,
            // malformed embed) used to fail completely silently.
            Log((play ? "playreq" : "share") + " <- HTTP " + (int)resp.StatusCode +
                (resp.IsSuccessStatusCode ? "" : " " + await resp.Content.ReadAsStringAsync()));
            if (play) PlayResult(resp.IsSuccessStatusCode,
                resp.IsSuccessStatusCode ? "sent to Discord" : "Discord refused it (" + (int)resp.StatusCode + ")");
        }
        catch (Exception ex)
        {
            Log((play ? "playreq" : "share") + " FAILED: " + ex.Message);
            if (play) PlayResult(false, "couldn't reach discord");
        }
    }

    // Listening stats on the hoq account. The page sends this PC's tally
    // ({ key: "sc-stats:<device>", data, card? }) and the host saves it as the
    // signed-in person; card = the rows for their profile ([] takes it off).
    static async Task HoqStatsPush(string json)
    {
        try
        {
            using var d = JsonDocument.Parse(json);
            var r = d.RootElement;
            string key = Prop(r, "key");
            if (key.Length == 0 || key.Length > 64 || !key.All(c => char.IsAsciiLetterOrDigit(c) || c == '.' || c == '_' || c == ':' || c == '-')) return;
            if (r.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object)
            {
                string ok = await HoqAccount.Api(HttpMethod.Put, "/api/account/me/appdata/" + key, "{\"data\":" + data.GetRawText() + "}");
                if (ok == null) return;   // signed out / offline: the page tries again later
            }
            if (r.TryGetProperty("card", out var card) && card.ValueKind == JsonValueKind.Array)
                await HoqAccount.Api(HttpMethod.Put, "/api/account/me/appstats", "{\"stats\":" + card.GetRawText() + "}");
            HoqAccount.RunJs?.Invoke("window.__hoqCloudPushed && window.__hoqCloudPushed(" + JsonSerializer.Serialize(key) + ")");
        }
        catch (Exception ex) { Log("stats push failed: " + ex.GetType().Name); }
    }
    // The signed-in person's profile card (banner, colours, bio, badges...) for Settings.
    static async Task HoqCardPull()
    {
        string body = await HoqAccount.Api(HttpMethod.Get, "/api/account/me/card");
        if (body == null) return;
        HoqAccount.RunJs?.Invoke("window.__hoqAccountCard && window.__hoqAccountCard(" + JsonOrNull(body) + ")");
    }
    static async Task HoqStatsPull()
    {
        string body = await HoqAccount.Api(HttpMethod.Get, "/api/account/me/appdata");
        if (body == null) return;
        HoqAccount.RunJs?.Invoke("window.__hoqCloudStats && window.__hoqCloudStats(" + JsonOrNull(body) + ")");
    }

    // Poll everyone's presence and hand it to the page to render the friends feed.
    static async Task FriendsLoop()
    {
        while (true)
        {
            try
            {
                string json = JsonOrNull(await http.GetStringAsync(BACKEND + "/friends"));
                if (json != "null") await win.Dispatcher.InvokeAsync(() =>
                {
                    try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqFriends && window.__hoqFriends(" + json + ")"); } catch { }
                });
            }
            catch { }
            await Task.Delay(15000);
        }
    }

    // Community feed: post host-side (no mixed-content), then push the fresh feed
    // straight back so the poster sees their message land immediately.
    static async Task PostFeed(string json, bool refresh)
    {
        // A test copy's posts went to the real community feed.
        if (!BackendSilent)
            try { await http.PostAsync(BACKEND + "/feed", new StringContent(json, Encoding.UTF8, "application/json")); }
            catch { }
        if (refresh) await PushFeed();
    }
    static async Task PushFeed()
    {
        try
        {
            string json = JsonOrNull(await http.GetStringAsync(BACKEND + "/feed"));
            if (json == "null") throw new InvalidDataException("feed wasnt JSON");
            await win.Dispatcher.InvokeAsync(() =>
            { try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqFeed && window.__hoqFeed(" + json + ")"); } catch { } });
        }
        catch
        {
            await win.Dispatcher.InvokeAsync(() =>
            { try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqFeedOffline && window.__hoqFeedOffline()"); } catch { } });
        }
    }
    // Poll the feed and hand it to the page.
    static async Task FeedLoop()
    {
        while (true) { await PushFeed(); await Task.Delay(12000); }
    }

    // Fetch the Discord server widget (name + online count) from the host (no CORS)
    // and hand it to the page to render the in-app server embed. Needs "Enable Server
    // Widget" on in the Discord server settings, else Discord returns 403 -> hide it.
    static async Task DcWidget()
    {
        string js = "window.__hoqDcWidget && window.__hoqDcWidget(null)";
        try
        {
            string json = await http.GetStringAsync("https://discord.com/api/guilds/795316631655546900/widget.json");
            string ok = JsonOrNull(json);
            if (ok.StartsWith("{")) js = "window.__hoqDcWidget && window.__hoqDcWidget(" + ok + ")";
        }
        catch { }
        await win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync(js); } catch { } });
    }

    // Right-click "Save image": download the bytes here (no page CORS), then let
    // the user pick where to save via a standard dialog.
    static async Task SaveImage(string url)
    {
        // https only: images on SoundCloud always are, and a page script shouldn't get
        // the app to fetch plain-http addresses (a router's admin page, say).
        if (!(Uri.TryCreate(url, UriKind.Absolute, out var su) && su.Scheme == Uri.UriSchemeHttps)) return;
        try
        {
            byte[] bytes = await http.GetByteArrayAsync(url);
            await win.Dispatcher.InvokeAsync(() =>
            {
                string name = "image.jpg";
                try { var n = System.IO.Path.GetFileName(new Uri(url).LocalPath); if (!string.IsNullOrWhiteSpace(n)) name = n; } catch { }
                if (!name.Contains(".")) name += ".jpg";
                var dlg = new Microsoft.Win32.SaveFileDialog
                {
                    FileName = name,
                    Filter = "Images|*.jpg;*.jpeg;*.png;*.gif;*.webp|All files|*.*",
                    InitialDirectory = Environment.GetFolderPath(Environment.SpecialFolder.MyPictures),
                };
                try { if (dlg.ShowDialog() == true) File.WriteAllBytes(dlg.FileName, bytes); } catch { }
            });
        }
        catch { }
    }

    // ===== Multi-account: save/restore each account's SoundCloud session cookies
    // so you can switch accounts on the same app instance (Instagram-style). =====
    static string AcctDir()
    {
        string d = Path.Combine(DataDir, "accounts");
        Directory.CreateDirectory(d);
        return d;
    }
    // A saved login holds SoundCloud's oauth_token, so it's DPAPI-sealed like
    // lastfm.dat and hoq-account.dat: accounts\<name>.acct. Builds up to v1.6.37
    // wrote plain <name>.json; MigrateAccounts seals those and deletes them.
    static string AcctFile(string name, string ext = ".acct")
    {
        foreach (var c in Path.GetInvalidFileNameChars()) name = name.Replace(c, '_');
        return Path.Combine(AcctDir(), name + ext);
    }

    static void MigrateAccounts()
    {
        try
        {
            int n = 0;
            foreach (string plain in Directory.GetFiles(AcctDir(), "*.json"))
            {
                try
                {
                    string sealedPath = Path.ChangeExtension(plain, ".acct");
                    if (!File.Exists(sealedPath)) File.WriteAllBytes(sealedPath, HoqAccount.Protect(File.ReadAllBytes(plain)));
                    File.Delete(plain);
                    n++;
                }
                catch (Exception ex) { Log("account login seal failed: " + ex.GetType().Name); }
            }
            if (n > 0) Log("account logins sealed: " + n);
        }
        catch { }
    }

    // The page sends who is signed in now: {"name":"<profile slug>","user":"<display name>",
    // "avatar":"https://…","url":"https://soundcloud.com/<slug>"} (an older page sent a
    // bare name). The name is also the file name; the rest is public profile info,
    // kept beside the sealed login so the list can show a picture and a real name.
    static (string name, string meta) AcctWho(string arg)
    {
        arg = (arg ?? "").Trim();
        if (!arg.StartsWith("{")) return (arg, null);
        try
        {
            using var d = JsonDocument.Parse(arg);
            var r = d.RootElement;
            string name = Prop(r, "name").Trim();
            if (name.Length == 0 || name.Length > 80) return ("", null);
            string av = Prop(r, "avatar"), url = Prop(r, "url");
            var meta = new { user = Prop(r, "user").Trim(), avatar = av.StartsWith("https://") ? av : "", url = url.StartsWith("https://soundcloud.com/") ? url : "" };
            return (name, JsonSerializer.Serialize(meta));
        }
        catch { return ("", null); }
    }

    // Add another account: keep the one signed in now (when there is one), then sign out
    // to SoundCloud's sign-in. Saving first is what stops the current login being lost.
    static async Task AcctAdd(string arg)
    {
        var (name, _) = AcctWho(arg);
        if (name.Length > 0) await AcctSave(arg);
        AcctNew();
    }

    // Switch: {"to":"<saved name>","cur":{…who is signed in now…}}. The current login is
    // saved again first, so whatever SoundCloud refreshed in it since isn't lost.
    static async Task AcctGo(string json)
    {
        string to = "", cur = "";
        try { using var d = JsonDocument.Parse(json); to = Prop(d.RootElement, "to"); if (d.RootElement.TryGetProperty("cur", out var c) && c.ValueKind == JsonValueKind.Object) cur = c.GetRawText(); }
        catch { return; }
        if (to.Length == 0) return;
        var (name, _) = AcctWho(cur);
        if (name.Length > 0 && !name.Equals(to, StringComparison.OrdinalIgnoreCase)) await AcctSave(cur);
        AcctSwitch(to);
    }

    static async Task AcctSave(string arg)
    {
        var (name, meta) = AcctWho(arg);
        if (name.Length == 0) return;
        try
        {
            if (meta != null) File.WriteAllText(AcctFile(name, ".meta"), meta);
            var cm = wv.CoreWebView2.CookieManager;
            var cookies = await cm.GetCookiesAsync("https://soundcloud.com");
            var list = new List<object>();
            foreach (var c in cookies)
                list.Add(new { c.Name, c.Value, c.Domain, c.Path, Secure = c.IsSecure, Http = c.IsHttpOnly, Session = c.IsSession, c.Expires, Same = (int)c.SameSite });
            File.WriteAllBytes(AcctFile(name), HoqAccount.Protect(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(list))));
            try { File.Delete(AcctFile(name, ".json")); } catch { }   // a plain copy from an older build
        }
        catch (Exception ex) { Log("account save failed: " + ex.GetType().Name); }
        AcctList();
    }

    static void AcctSwitch(string name)
    {
        try
        {
            if (!File.Exists(AcctFile(name)) && File.Exists(AcctFile(name, ".json"))) MigrateAccounts();
            string f = AcctFile(name);
            if (!File.Exists(f)) return;
            // Read the whole login before touching the cookies: a file that didn't
            // open used to leave you signed out of everything.
            using var doc = JsonDocument.Parse(Encoding.UTF8.GetString(HoqAccount.Unprotect(File.ReadAllBytes(f))));
            var arr = doc.RootElement;
            if (arr.ValueKind != JsonValueKind.Array) return;
            var cm = wv.CoreWebView2.CookieManager;
            cm.DeleteAllCookies();
            foreach (var c in arr.EnumerateArray())
            {
                var ck = cm.CreateCookie(Prop(c, "Name"), Prop(c, "Value"), Prop(c, "Domain"), Prop(c, "Path"));
                ck.IsSecure = PropB(c, "Secure");
                ck.IsHttpOnly = PropB(c, "Http");
                try { ck.SameSite = (CoreWebView2CookieSameSiteKind)PropI(c, "Same"); } catch { }
                if (!PropB(c, "Session") && c.TryGetProperty("Expires", out var e) && e.ValueKind == JsonValueKind.String)
                    try { ck.Expires = e.GetDateTime(); } catch { }
                cm.AddOrUpdateCookie(ck);
            }
            wv.CoreWebView2.Navigate("https://soundcloud.com/discover");
        }
        catch (Exception ex) { Log("account switch failed: " + ex.GetType().Name); }
    }

    static void AcctRemove(string name)
    {
        try { File.Delete(AcctFile(name)); } catch { }
        try { File.Delete(AcctFile(name, ".json")); } catch { }
        try { File.Delete(AcctFile(name, ".meta")); } catch { }
        AcctList();
    }

    static void AcctNew()
    {
        try { wv.CoreWebView2.CookieManager.DeleteAllCookies(); wv.CoreWebView2.Navigate("https://soundcloud.com/signin"); } catch { }
    }

    static void AcctList()
    {
        try
        {
            // sealed logins, plus any plain one MigrateAccounts couldn't convert yet
            var names = Directory.GetFiles(AcctDir(), "*.acct").Concat(Directory.GetFiles(AcctDir(), "*.json"))
                .Select(p => Path.GetFileNameWithoutExtension(p)).Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(n => n, StringComparer.OrdinalIgnoreCase).ToArray();
            // each with its public profile info when there is some (accounts saved from v1.6.46 on)
            var list = names.Select(n =>
            {
                string user = "", avatar = "", url = "";
                try
                {
                    string mf = AcctFile(n, ".meta");
                    if (File.Exists(mf)) { using var md = JsonDocument.Parse(File.ReadAllText(mf)); user = Prop(md.RootElement, "user"); avatar = Prop(md.RootElement, "avatar"); url = Prop(md.RootElement, "url"); }
                }
                catch { }
                return new { name = n, user, avatar, url };
            }).ToArray();
            string json = JsonSerializer.Serialize(list);
            win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqAccounts && window.__hoqAccounts(" + json + ")"); } catch { } });
        }
        catch { }
    }

    // "Match song cover": JS couldn't read the artwork pixels (CORS), so it sent
    // us the URL — download it (no CORS here), find 2 dominant colors, send back.
    static async Task HandleCover(string url)
    {
        // Artwork is always https on SoundCloud's CDN; nothing else (local network) gets fetched.
        if (!(Uri.TryCreate(url, UriKind.Absolute, out var cu) && cu.Scheme == Uri.UriSchemeHttps &&
              cu.Host.EndsWith(".sndcdn.com", StringComparison.OrdinalIgnoreCase))) return;
        try
        {
            byte[] bytes = await http.GetByteArrayAsync(url);
            var (c1, c2) = DominantColors(bytes);
            if (c1 != null)
                await wv.CoreWebView2.ExecuteScriptAsync(
                    "window.__scCoverColors && window.__scCoverColors('" + c1 + "','" + c2 + "')");
        }
        catch { }
    }

    static (string, string) DominantColors(byte[] bytes)
    {
        try
        {
            var frame = BitmapDecoder.Create(new MemoryStream(bytes),
                BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad).Frames[0];
            const int S = 28;
            var scaled = new TransformedBitmap(frame,
                new ScaleTransform((double)S / frame.PixelWidth, (double)S / frame.PixelHeight));
            var conv = new FormatConvertedBitmap(scaled, PixelFormats.Bgra32, null, 0);
            int w = conv.PixelWidth, h = conv.PixelHeight;
            byte[] px = new byte[w * h * 4];
            conv.CopyPixels(px, w * 4, 0);

            var buckets = new Dictionary<int, int[]>(); // key -> {r,g,b,count,satSum}
            for (int i = 0; i < px.Length; i += 4)
            {
                int b = px[i], g = px[i + 1], r = px[i + 2], a = px[i + 3];
                if (a < 200) continue;
                int mx = Math.Max(r, Math.Max(g, b)), mn = Math.Min(r, Math.Min(g, b));
                int sat = mx - mn, light = (mx + mn) / 2;
                if (sat < 42 || light < 28 || light > 235) continue;
                int key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
                if (!buckets.TryGetValue(key, out var bk)) { bk = new int[5]; buckets[key] = bk; }
                bk[0] += r; bk[1] += g; bk[2] += b; bk[3]++; bk[4] += sat;
            }
            if (buckets.Count == 0) return (null, null);
            // Average each bucket to an RGB, ordered by saturation prominence.
            var cols = buckets.Values.OrderByDescending(bk => bk[4])
                .Select(bk => new[] { bk[0] / bk[3], bk[1] / bk[3], bk[2] / bk[3] }).ToList();
            var top = cols[0];
            int[] b2 = null;
            foreach (var c in cols.Skip(1))
                if (Math.Abs(c[0] - top[0]) + Math.Abs(c[1] - top[1]) + Math.Abs(c[2] - top[2]) > 90) { b2 = c; break; }
            // No sufficiently different second color -> use a darker shade of the first.
            if (b2 == null) b2 = new[] { (int)(top[0] * 0.5), (int)(top[1] * 0.5), (int)(top[2] * 0.5) };
            int Cl(int x) => x < 0 ? 0 : x > 255 ? 255 : x;
            string Hex(int[] c) => "#" + Cl(c[0]).ToString("x2") + Cl(c[1]).ToString("x2") + Cl(c[2]).ToString("x2");
            return (Hex(top), Hex(b2));
        }
        catch { return (null, null); }
    }

    static async void OnMessage(string m)
    {
        if (m != null && m.StartsWith("cover:")) { await HandleCover(m.Substring(6)); return; }
        if (m != null && m.StartsWith("open:"))
        {
            OpenInBrowser(m.Substring(5));
            return;
        }
        if (m != null && m.StartsWith("saveimg:")) { await SaveImage(m.Substring(8)); return; }
        if (m != null && m.StartsWith("hook:set:")) { await SetWebhook(m.Substring(9)); return; }
        if (m == "hook:clear") { await ClearWebhook(); return; }
        if (m == "hook:status") { await SendHookStatus(null); return; }
        if (m == "pair:qr") { await SendPairQr(); return; }
        if (m == "pair:link") { await SendPairLink(); return; }
        if (m != null && m.StartsWith("webhook:")) { await PostWebhook(m.Substring(8)); return; }
        if (m != null && m.StartsWith("playreq:")) { await PostWebhook(m.Substring(8), true); return; }
        if (m != null && m.StartsWith("acct:save:")) { await AcctSave(m.Substring(10)); return; }
        if (m != null && m.StartsWith("acct:switch:")) { AcctSwitch(m.Substring(12)); return; }
        if (m != null && m.StartsWith("acct:remove:")) { AcctRemove(m.Substring(12)); return; }
        if (m == "acct:list") { AcctList(); return; }
        if (m == "acct:new") { AcctNew(); return; }
        if (m != null && m.StartsWith("acct:add:")) { await AcctAdd(m.Substring(9)); return; }
        if (m != null && m.StartsWith("acct:go:")) { await AcctGo(m.Substring(8)); return; }
        if (m != null && m.StartsWith("rpc:"))
        {
            try
            {
                var r = JsonDocument.Parse(m.Substring(4)).RootElement;
                string title = Prop(r, "title"), artist = Prop(r, "artist"), cover = Prop(r, "cover");
                // Presence preferences from Settings → Discord Rich Presence. A page
                // that predates them sends none, which reads as the defaults.
                bool rpOn = true, rpButtons = true, rpPauseHide = true, rpJamBtn = false, rpJoinNative = false;
                string rpStatus = "artist";
                if (r.TryGetProperty("rp", out var rp) && rp.ValueKind == JsonValueKind.Object)
                {
                    rpOn = PropBool(rp, "on", true);
                    rpButtons = PropBool(rp, "buttons", true);
                    rpPauseHide = PropBool(rp, "pauseHide", true);
                    rpJamBtn = PropBool(rp, "jamBtn", false);   // "Join my jam" (off unless switched on)
                    rpJoinNative = PropBool(rp, "joinNative", false);   // ...as Discord's own Join
                    rpStatus = Prop(rp, "status") is var s && s.Length > 0 ? s : "artist";
                }
                // The jam you host and show friends (the page sends one only then), as a button.
                string rpJam = Prop(r, "jam");
                if (!rpJamBtn || !System.Text.RegularExpressions.Regex.IsMatch(rpJam, "^[A-HJ-NP-Z2-9]{6}$")) rpJam = "";
                // The song inside a mix with a tracklist (Settings → Desktop → Mix tracklists).
                string inTitle = "", inArtist = "";
                int inStart = 0, inEnd = 0;
                bool inScrobble = false;
                if (r.TryGetProperty("mix", out var mx) && mx.ValueKind == JsonValueKind.Object)
                {
                    inTitle = Prop(mx, "title").Trim(); inArtist = Prop(mx, "artist").Trim();
                    inStart = PropI(mx, "start"); inEnd = PropI(mx, "end");
                    inScrobble = PropBool(mx, "scrobble", false);
                    if (inTitle.Length == 0 || inTitle.Length > 200 || inArtist.Length > 200 || inStart < 0 || inEnd <= inStart) { inTitle = inArtist = ""; inScrobble = false; }
                }
                var rpTrack = new DiscordRpc.Track
                {
                    Title = title, Artist = artist, Cover = cover,
                    Url = Prop(r, "url"), ArtistUrl = Prop(r, "artistUrl"),
                    Pos = PropI(r, "pos"), Dur = PropI(r, "dur"), Paused = PropB(r, "paused"),
                    Status = rpStatus, Buttons = rpButtons, PauseHide = rpPauseHide, Jam = rpJam,
                    JoinCode = rpJoinNative ? rpJam : "", JoinSize = Math.Clamp(PropI(r, "jamSize"), 1, 50),
                    InnerTitle = inTitle, InnerArtist = inArtist, InnerStart = inStart, InnerEnd = inEnd,
                };
                // A test copy never touches Discord: it logs what it would show instead.
                if (IsTestCopy) { if (!string.IsNullOrEmpty(title) && rpOn) DiscordRpc.LogPreview(rpTrack); }
                else if (string.IsNullOrEmpty(title) || !rpOn) DiscordRpc.Clear(!rpOn);
                else DiscordRpc.Update(rpTrack);
                Log("RP <- title=\"" + title + "\" paused=" + PropB(r, "paused") + " pos=" + PropI(r, "pos"));
                // Friends-list name: one typed in Settings, else the Discord name, else SoundCloud's.
                string who = Prop(r, "name").Trim();
                if (who.Length == 0) who = DiscordRpc.UserName;
                if (string.IsNullOrEmpty(who)) who = Prop(r, "scName").Trim();
                double rate = r.TryGetProperty("rate", out var rv) && rv.ValueKind == JsonValueKind.Number ? rv.GetDouble() : 1;
                _ = PostPresence(Prop(r, "id"), who, Prop(r, "sc"), title, artist, cover,
                    Prop(r, "url"), PropI(r, "pos"), PropI(r, "dur"), PropB(r, "paused"), rate, Prop(r, "jam"), Prop(r, "ik"));
                bool toastOn = r.TryGetProperty("rp", out var rp2) && rp2.ValueKind == JsonValueKind.Object && PropBool(rp2, "toast", false);
                SongToast.MaybeShow(title, artist, cover, toastOn, PropB(r, "paused"));
                ThumbBar.SetPlaying(!string.IsNullOrEmpty(title) && !PropB(r, "paused"));
                // (a test copy scrobbles only to a stand-in service: HOQ_LASTFM_ROOT / HOQ_LB_ROOT)
                // "Scrobble the songs in mixes": the song inside the mix, timed from where it starts.
                string sTitle = title, sArtist = artist, sUrl = Prop(r, "url");
                int sPos = PropI(r, "pos"), sDur = PropI(r, "dur");
                if (inScrobble && inTitle.Length > 0)
                {
                    sTitle = inTitle; sArtist = inArtist.Length > 0 ? inArtist : artist;
                    sPos = Math.Max(0, sPos - inStart); sDur = inEnd - inStart; sUrl = "";
                }
                if (!IsTestCopy || LastFm.TestRoot) LastFm.Track(sTitle, sArtist, sPos, sDur, PropB(r, "paused"), rate);
                if (!IsTestCopy || ListenBrainz.TestRoot) ListenBrainz.Track(sTitle, sArtist, sPos, sDur, PropB(r, "paused"), sUrl, rate);
            }
            catch { }
            return;
        }
        if (m != null && m.StartsWith("toast:test:"))
        {
            try { var t = JsonDocument.Parse(m.Substring(11)).RootElement; SongToast.ShowNow(Prop(t, "title"), Prop(t, "artist"), Prop(t, "cover")); } catch { }
            return;
        }
        if (m != null && m.StartsWith("feed:post:")) { _ = PostFeed(m.Substring(10), true); return; }
        if (m == "feed:get") { _ = PushFeed(); return; }
        if (m == "rpcclear") { DiscordRpc.Clear(); return; }
        // tests only (a test copy never connects to Discord): a frame as if Discord sent it
        if (IsTestCopy && m == "errtest") throw new InvalidOperationException("errtest");   // CatchErrors, WinShell.cs
        if (IsTestCopy && m != null && m.StartsWith("rpctest:frame:")) { DiscordRpc.TestFrame(m.Substring(14)); return; }
        // one line per DJ mix: what came of it
        if (m != null && m.StartsWith("dj:")) { Log("dj: " + new string(m.Substring(3).Where(c => !char.IsControl(c)).Take(140).ToArray())); return; }
        if (m != null && m.StartsWith("stuck:")) { Log("playback: stuck song, " + (m.Length > 60 ? m.Substring(6, 54) : m.Substring(6))); return; }
        if (m == "lastfm:connect") { _ = LastFm.Connect(); return; }
        if (m == "lastfm:disconnect") { LastFm.Disconnect(); return; }
        if (m == "lastfm:status") { LastFm.Status(); return; }
        if (m != null && m.StartsWith("lb:connect:")) { _ = ListenBrainz.Connect(m.Substring(11)); return; }
        if (m == "lb:disconnect") { ListenBrainz.Disconnect(); return; }
        if (m == "lb:status") { ListenBrainz.Status(); return; }
        if (m == "lb:retry") { _ = ListenBrainz.Recheck(true); return; }
        if (m != null && m.StartsWith("love:"))
        {
            // a like on SoundCloud (the page saw it in your likes): love it where you scrobble
            try
            {
                using var d = JsonDocument.Parse(m.Substring(5));
                string la = Prop(d.RootElement, "artist").Trim(), lt = Prop(d.RootElement, "track").Trim();
                bool on = PropBool(d.RootElement, "on", true);
                if (la.Length > 0 && lt.Length > 0 && la.Length <= 300 && lt.Length <= 300)
                {
                    if (!IsTestCopy || LastFm.TestRoot) _ = LastFm.Love(la, lt, on);
                    if (!IsTestCopy || ListenBrainz.TestRoot) _ = ListenBrainz.Love(la, lt, on);
                }
            }
            catch { }
            return;
        }
        if (m != null && m.StartsWith("lyrics:get:")) { _ = LyricsGet(m.Substring(11)); return; }
        if (m != null && m.StartsWith("upload:toast:"))
        {
            try
            {
                using var d = JsonDocument.Parse(m.Substring(13));
                var r = d.RootElement;
                string path = Prop(r, "path");
                if (System.Text.RegularExpressions.Regex.IsMatch(path, @"^/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$"))
                    SongToast.ShowUpload(Prop(r, "title"), Prop(r, "artist"), Prop(r, "cover"), path);
            }
            catch { }
            return;
        }
        if (m == "hoqacct:status") { HoqAccount.Status(); return; }
        if (m != null && m.StartsWith("hoqacct:stats:")) { _ = HoqStatsPush(m.Substring(14)); return; }
        if (m == "hoqacct:pull") { _ = HoqStatsPull(); return; }
        if (m == "hoqacct:card") { _ = HoqCardPull(); return; }
        if (m != null && m.StartsWith("recap:share:")) { _ = RecapImage(m.Substring(12), true); return; }
        if (m != null && m.StartsWith("recap:save:")) { _ = RecapImage(m.Substring(11), false); return; }
        if (m != null && m.StartsWith("hoqacct:now:")) { _ = HoqAccount.Api(HttpMethod.Put, "/api/account/me/now", JsonOrNull(m.Substring(12))); return; }
        if (m == "hoqacct:signin") { _ = HoqAccount.SignIn(); return; }
        if (m == "hoqacct:cancel") { HoqAccount.CancelSignIn(); return; }
        if (m == "hoqacct:signout") { _ = HoqAccount.SignOut(); return; }
        if (m == "dcwidget") { _ = DcWidget(); return; }
        if (m == "update:apply") { Updater.ApplyAndRestart?.Invoke(); return; }
        if (m == "update:check") { Updater.CheckNow(); return; }   // the header's "Check for updates"
        if (m != null && m.StartsWith("media:")) { OnMediaMessage(m.Substring(6)); return; }
        if (m != null && m.StartsWith("sys:")) { OnSysMessage(m.Substring(4)); return; }
        if (m != null && m.StartsWith("like:said:"))
        {
            // the Like shortcut, pressed in a game: say what it did
            SongToast.ShowNow(now.Title, now.Artist, now.Cover, m.EndsWith("1") ? "Liked" : "Like removed");
            return;
        }
        if (m == "update:status") { Updater.PageReady(); RecoverSong(); OpenPendingLink(); return; }   // the page has loaded: its update toasts (and a link this launch started with) can go now
        if (m != null && m.StartsWith("jam:req:")) { _ = JamRequest(m.Substring(8)); return; }
        if (m != null && m.StartsWith("jam:watch:")) { JamWatch(m.Substring(10)); return; }
        if (m == "jam:unwatch") { JamWatch(null); return; }
        if (m != null && m.StartsWith("lyrics:search:")) { _ = LyricsSearch(m.Substring(14)); return; }
        if (m != null && m.StartsWith("yt:search:")) { _ = YtSearch(m.Substring(10)); return; }
        // Compact player: mini:on[:WxH[:pin]] | mini:off | mini:size:WxH | mini:pin:0/1 | mini:alpha:0-100
        if (m != null && m.StartsWith("mini:"))
        {
            var a = m.Split(':');
            (int w, int h) Wh(string v) { var p = (v ?? "").Split('x'); return p.Length == 2 && int.TryParse(p[0], out int x) && int.TryParse(p[1], out int y) ? (Math.Clamp(x, 200, 900), Math.Clamp(y, 30, 400)) : (432, 152); }
            switch (a.Length > 1 ? a[1] : "")
            {
                case "on": { var (w, h) = Wh(a.Length > 2 ? a[2] : null); EnterMini(w, h, a.Length <= 3 || a[3] != "0"); break; }
                case "off": ExitMini(); break;
                case "size": if (miniOn) { var (w, h) = Wh(a.Length > 2 ? a[2] : null); MiniResize(w, h); } break;
                case "pin":
                    if (miniOn)
                    {
                        bool pinIt = a.Length > 2 && a[2] == "1";
                        win.Topmost = pinIt;
                        SetWindowPos(Hwnd, (IntPtr)(pinIt ? -1 : -2) /* TOPMOST / NOTOPMOST */, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
                    }
                    break;
                case "alpha": if (!miniOn) ClearAlpha(); else if (a.Length > 2 && int.TryParse(a[2], out int pct)) SetAlpha(pct); break;
            }
            return;
        }
        if (m != null && m.StartsWith("win:resize:"))
        {
            if (!maxed && SZ.TryGetValue(m.Substring("win:resize:".Length), out int wmsz))
            {
                ReleaseCapture();
                SendMessage(new WindowInteropHelper(win).Handle, WM_SYSCOMMAND, (IntPtr)(SC_SIZE + wmsz), IntPtr.Zero);
            }
            return;
        }
        switch (m)
        {
            case "win:minimize":
                win.WindowState = WindowState.Minimized;
                break;
            case "win:maximize":
                ToggleMaximize();
                break;
            case "win:close":
                win.Close();
                break;
            case "win:drag":
                if (maxed) ToggleMaximize();
                ReleaseCapture();
                SendMessage(new WindowInteropHelper(win).Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
                break;
            case "app:reset":
                // "Fix blocked": cookies, caches and site databases, never localStorage.
                // The listening stats and every setting live there and SoundCloud has no
                // copy (clearing everything wiped them); the page drops SoundCloud's own
                // localStorage keys itself before it asks.
                try
                {
                    await wv.CoreWebView2.Profile.ClearBrowsingDataAsync(
                        CoreWebView2BrowsingDataKinds.Cookies | CoreWebView2BrowsingDataKinds.DiskCache |
                        CoreWebView2BrowsingDataKinds.CacheStorage | CoreWebView2BrowsingDataKinds.IndexedDb |
                        CoreWebView2BrowsingDataKinds.ServiceWorkers);
                }
                catch (Exception ex) { Log("reset failed: " + ex.GetType().Name); }
                wv.CoreWebView2.Navigate("https://soundcloud.com/discover");
                break;
            case "opendevtools":
                try { wv.CoreWebView2.OpenDevToolsWindow(); } catch { }
                break;
            case "inspect":
                // Open real DevTools and switch it into element-inspect mode, so
                // hovering/clicking selects nodes in the Elements panel.
                try
                {
                    wv.CoreWebView2.OpenDevToolsWindow();
                    await wv.CoreWebView2.CallDevToolsProtocolMethodAsync("Overlay.enable", "{}");
                    await wv.CoreWebView2.CallDevToolsProtocolMethodAsync("Overlay.setInspectMode",
                        "{\"mode\":\"searchForNode\",\"highlightConfig\":{\"showInfo\":true,\"showStyles\":true," +
                        "\"contentColor\":{\"r\":130,\"g\":110,\"b\":247,\"a\":0.35}," +
                        "\"paddingColor\":{\"r\":147,\"g\":196,\"b\":125,\"a\":0.3}," +
                        "\"borderColor\":{\"r\":130,\"g\":110,\"b\":247,\"a\":0.85}," +
                        "\"marginColor\":{\"r\":246,\"g\":178,\"b\":107,\"a\":0.35}}}");
                }
                catch { }
                break;
        }
    }

    // Register the hardware media keys system-wide and route them to the page.
    static void SetupMediaKeys()
    {
        var hwnd = new WindowInteropHelper(win).Handle;
        var src = HwndSource.FromHwnd(hwnd);
        if (src == null) return;
        src.AddHook(HotkeyHook);
        // fsModifiers 0: the bare media transport keys. Best-effort — if another app
        // already owns one, that RegisterHotKey simply returns false.
        RegisterHotKey(hwnd, HK_PLAYPAUSE, 0, VK_MEDIA_PLAY_PAUSE);
        RegisterHotKey(hwnd, HK_NEXT, 0, VK_MEDIA_NEXT_TRACK);
        RegisterHotKey(hwnd, HK_PREV, 0, VK_MEDIA_PREV_TRACK);
        RegisterHotKey(hwnd, HK_STOP, 0, VK_MEDIA_STOP);
        ApplyKeys();   // your own (Settings → Windows)
    }

    static IntPtr HotkeyHook(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == WM_HOTKEY)
        {
            int id = wParam.ToInt32();
            if (OwnHotKey(id)) { handled = true; return IntPtr.Zero; }
            string act = id == HK_NEXT ? "next" : id == HK_PREV ? "prev" : id == HK_PLAYPAUSE ? "playpause" : id == HK_STOP ? "stop" : null;
            if (act != null)
            {
                handled = true;
                try { win.Dispatcher.InvokeAsync(() => { try { _ = wv.CoreWebView2.ExecuteScriptAsync("window.__hoqMedia && window.__hoqMedia('" + act + "')"); } catch { } }); } catch { }
            }
        }
        return IntPtr.Zero;
    }

    // SoundCloud's desktop layout needs ~1280px; narrower, it falls apart (nav
    // wraps under the logo, buttons stack, the sidebar is cut off). Below that,
    // zoom the page out to fit instead, like browser zoom: same layout, smaller,
    // clicks still line up. The mini player is its own layout, so it stays at 100%.
    const double FitWidth = 1280;
    static void FitZoom()
    {
        try
        {
            if (!miniOn) ClearAlpha();
            if (wv == null) return;
            double w = win.ActualWidth;
            double z = (miniOn || w <= 0 || w >= FitWidth) ? 1.0 : Math.Max(0.55, w / FitWidth);
            if (Math.Abs(wv.ZoomFactor - z) > 0.005) wv.ZoomFactor = z;
        }
        catch { }
    }

    // Compact / mini player: shrink to a small always-on-top widget, and back.
    static bool miniOn = false;
    static Rect miniRestore;
    static bool miniWasMax = false;
    static void EnterMini(int w = 432, int h = 152, bool pin = true)
    {
        if (miniOn) return;
        try
        {
            if (maxed) { miniWasMax = true; ToggleMaximize(); } else miniWasMax = false;
            miniRestore = new Rect(win.Left, win.Top, win.Width, win.Height);
            miniOn = true; FitZoom();   // mini layout always at 100%
            win.MinWidth = 0; win.MinHeight = 0;
            // top-right corner of the monitor the window is on (in device pixels)
            var wa = WorkAreaPx(); double k = DpiScale();
            int mw = (int)Math.Round(w * k), mh = (int)Math.Round(h * k), pad = (int)Math.Round(24 * k);
            MovePx(wa.Right - mw - pad, wa.Top + pad, mw, mh);
            win.Topmost = pin;
            miniOn = true;
        }
        catch { }
    }
    static void ExitMini()
    {
        if (!miniOn) return;
        try
        {
            win.Topmost = false;
            ClearAlpha();
            win.Width = miniRestore.Width; win.Height = miniRestore.Height;
            win.Left = miniRestore.X; win.Top = miniRestore.Y;
            if (miniWasMax) ToggleMaximize();
            miniOn = false; FitZoom();
        }
        catch { }
    }

    // Switch compact layouts in place: keep the top-right corner where it is.
    static void MiniResize(int w, int h)
    {
        try
        {
            if (!GetWindowRect(Hwnd, out RECT r)) return;
            double k = DpiScale();
            int mw = (int)Math.Round(w * k), mh = (int)Math.Round(h * k);
            MovePx(r.Right - mw, r.Top, mw, mh);
        }
        catch { }
    }
    // Whole-window fade ("dim when not hovered", like a game overlay). 100 = opaque
    // and drops the layered style again so nothing is composited when not needed.
    static bool wantLayered, layerHooked;
    [StructLayout(LayoutKind.Sequential)] struct STYLESTRUCT { public int styleOld, styleNew; }
    // Something in the window stack strips WS_EX_LAYERED as soon as it is set;
    // keep it while a fade is wanted by fixing up WM_STYLECHANGING.
    delegate IntPtr SubclassProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll")] static extern bool SetWindowSubclass(IntPtr hWnd, SubclassProc proc, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll")] static extern IntPtr DefSubclassProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    static readonly SubclassProc _subProc = LayerSubclass;   // kept alive for the window's lifetime
    // Runs underneath WPF: let it process WM_STYLECHANGING first, then put the
    // layered bit back so the change actually lands.
    static IntPtr LayerSubclass(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, UIntPtr id, UIntPtr data)
    {
        var r = DefSubclassProc(hWnd, msg, wParam, lParam);
        if (msg == 0x007C && (int)wParam == -20 && wantLayered)
        {
            var ss = Marshal.PtrToStructure<STYLESTRUCT>(lParam);
            if ((ss.styleNew & 0x80000) == 0) { ss.styleNew |= 0x80000; Marshal.StructureToPtr(ss, lParam, false); }
        }
        return r;
    }
    // Back to a normal, fully opaque window: drop the layered style altogether.
    // Runs whenever the window isn't the mini player (every resize), so a fade can
    // never outlive mini mode.
    static void ClearAlpha()
    {
        try
        {
            if (!wantLayered) return;
            wantLayered = false;
            var h = Hwnd;
            SetLayeredWindowAttributes(h, 0, 255, 0x2);
            int ex = GetWindowLong(h, -20);
            if ((ex & 0x80000) != 0) SetWindowLong(h, -20, ex & ~0x80000);
        }
        catch { }
    }

    static void SetAlpha(int pct)
    {
        try
        {
            pct = Math.Clamp(pct, 15, 100);
            var h = Hwnd;
            if (!layerHooked) { layerHooked = true; SetWindowSubclass(h, _subProc, (UIntPtr)0x484F51, UIntPtr.Zero); }
            wantLayered = true;
            int ex = GetWindowLong(h, -20 /* GWL_EXSTYLE */);
            if ((ex & 0x80000) == 0)
            {
                SetWindowLong(h, -20, ex | 0x80000 /* WS_EX_LAYERED */);
                // the style change knocks the window out of the topmost band: put it back
                if (win.Topmost) SetWindowPos(h, (IntPtr)(-1) /* HWND_TOPMOST */, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 /* NOSIZE|NOMOVE|NOACTIVATE */);
            }
            SetLayeredWindowAttributes(h, 0, (byte)(pct * 255 / 100), 0x2 /* LWA_ALPHA */);
        }
        catch { }
    }

    // Maximize to the working area (so it never covers the taskbar), toggle back.
    static IntPtr Hwnd => new WindowInteropHelper(win).Handle;
    // Work area (screen minus taskbar) of the monitor the window is mostly on.
    static RECT WorkAreaPx()
    {
        var mi = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
        if (GetMonitorInfo(MonitorFromWindow(Hwnd, 2 /* NEAREST */), ref mi)) return mi.rcWork;
        var wa = SystemParameters.WorkArea; double k = DpiScale();
        return new RECT { Left = (int)(wa.Left * k), Top = (int)(wa.Top * k), Right = (int)(wa.Right * k), Bottom = (int)(wa.Bottom * k) };
    }
    static double DpiScale() { try { uint d = GetDpiForWindow(Hwnd); return d > 0 ? d / 96.0 : 1; } catch { return 1; } }
    // Device-pixel move/resize: same coordinate space as GetMonitorInfo, so it is
    // right on every monitor whatever its scaling; WPF picks up the new bounds.
    static void MovePx(int x, int y, int w, int h) => SetWindowPos(Hwnd, IntPtr.Zero, x, y, w, h, 0x0004 /* NOZORDER */ | 0x0010 /* NOACTIVATE */);

    static void ToggleMaximize()
    {
        if (!maxed)
        {
            restoreBounds = new Rect(win.Left, win.Top, win.Width, win.Height);
            var wa = WorkAreaPx();
            MovePx(wa.Left, wa.Top, wa.Right - wa.Left, wa.Bottom - wa.Top);
            maxed = true;
        }
        else
        {
            win.Left = restoreBounds.X; win.Top = restoreBounds.Y;
            win.Width = restoreBounds.Width; win.Height = restoreBounds.Height;
            maxed = false;
        }
    }
}

// Discord Rich Presence over the local Discord IPC pipe. Uses only the PUBLIC
// Client ID — no token/secret. Shows "Listening to <artist>" with the track and
// artist as clickable links, crisp cover art, a live progress bar, a paused
// badge, and "Listen on SoundCloud" / "Get holdonquietly" buttons.
static class DiscordRpc
{
    const string CLIENT_ID = "1523891530417442916";
    internal const string ClientId = CLIENT_ID;
    // Images are external URLs: the Discord app has no uploaded art assets, so the
    // "logo" asset key the old code used never rendered. raw.githubusercontent
    // serves image/png, which Discord proxies.
    const string RAW = "https://raw.githubusercontent.com/dwindles/holdonquietly-soundcloud/master/";
    const string LOGO_URL = RAW + "logo.png";
    const string PAUSED_URL = RAW + "assets/rpc/paused.png";
    const string RELEASE_URL = "https://github.com/dwindles/holdonquietly-soundcloud/releases/latest";
    const string JAM_URL = "https://sc.holdonquietly.com/jam/";   // the invite page (proxy/jam.html)
    static readonly TimeSpan PAUSE_HIDE_AFTER = TimeSpan.FromMinutes(5);

    public sealed class Track
    {
        public string Title, Artist, Cover, Url, ArtistUrl;
        public int Pos, Dur;
        public bool Paused;
        public string Status = "artist";   // member-list line: artist | song | app
        public bool Buttons = true;
        public bool PauseHide = true;       // clear the presence after a while paused
        public bool Phone;                  // relayed from the phone build (PhoneNowPlayingLoop)
        public string Jam = "";             // a jam code: "Join my jam" button (Settings switch, off by default)
        public string JoinCode = "";        // ...as Discord's own Join instead (party + join secret)
        public int JoinSize = 1;            // how many are in that jam
        public string InnerTitle = "", InnerArtist = "";   // the song inside a mix with a tracklist
        public int InnerStart, InnerEnd;    // where it starts and ends in the mix (seconds)
        internal long At;                   // unix time Pos was sampled
        internal long LastPlaying;          // unix time it was last heard playing
    }

    static NamedPipeClientStream pipe;
    static volatile bool ready = false;
    static readonly object gate = new object();   // serialises pipe writes + presence state
    // Two sources: this PC's player and the phone's. This PC wins while it's
    // playing; otherwise the phone does, and with both paused, whichever played last.
    static Track desk, phone;
    static bool relayOff;          // Rich Presence switched off here: the phone's stays off too
    static Track cur;              // what's showing (null = nothing playing / presence off)
    static string sentKey;         // identity of the last activity sent — dedupes ticks
    static long sentStart;
    static string loggedKey;
    static bool hiddenForPause;
    // status_display_type and the *_url fields need a recent Discord client. If
    // Discord rejects an update we step down and resend instead of going dark:
    // 0 = everything, 1 = no status line / clickable links, 2 = also no buttons.
    static int compat = 0;
    // Discord's own Join (a party and a join secret) can't go with buttons: Discord
    // refuses an activity with both ("secrets cannot currently be sent with buttons"),
    // so while it shows, the buttons step aside. If Discord refuses it anyway, it's
    // dropped for this run and the "Join my jam" link button comes back.
    static bool joinRefused, sentSecrets;
    static readonly string AppVersion = AppVer();
    internal static string Version => AppVersion;
    // Display name of whoever is signed in to Discord ("" until Discord answers).
    public static volatile string UserName = "";

    public static async Task Connect()
    {
        if (ready) return;
        // Only the pipes Discord has open. ConnectAsync on a pipe that doesn't exist
        // busy-waits for its whole timeout, so with Discord closed every 8 s retry
        // spun through 10 × 1.5 s of polling, round the clock.
        HashSet<string> open;
        try { open = new HashSet<string>(Directory.GetFiles(@"\\.\pipe\"), StringComparer.OrdinalIgnoreCase); }
        catch { open = null; }   // can't list them: try each, as before
        for (int i = 0; i < 10; i++)
        {
            if (open != null && !open.Contains(@"\\.\pipe\discord-ipc-" + i)) continue;
            NamedPipeClientStream p = null;
            try
            {
                p = new NamedPipeClientStream(".", "discord-ipc-" + i, PipeDirection.InOut, PipeOptions.Asynchronous);
                await p.ConnectAsync(1500);
                // The dropped connection's pipe was never closed: one handle for every
                // Discord restart, for as long as the app ran.
                NamedPipeClientStream old;
                lock (gate) { old = pipe; pipe = p; }
                try { old?.Dispose(); } catch { }
                Send(0, "{\"v\":1,\"client_id\":\"" + CLIENT_ID + "\"}"); // handshake
                ready = true;
                _ = ReadLoop(p);
                // A fresh connection (often Discord restarting, maybe updated) gets
                // the full feature set again, then the current track.
                lock (gate) { compat = 0; sentKey = null; Choose(true); }
                return;
            }
            catch { if (p != null && pipe != p) try { p.Dispose(); } catch { } }   // nor was one that failed to connect
        }
    }

    // Discord frequently isn't running (or the pipe drops) when the app starts;
    // keep trying so presence shows up whenever Discord becomes available. The
    // paused-too-long check also lives here (a paused track sends no new ticks),
    // and so does noticing that the phone went quiet.
    public static async Task KeepAlive()
    {
        while (true)
        {
            await Task.Delay(8000);
            if (!ready || pipe == null || !pipe.IsConnected) { ready = false; await Connect(); }
            else lock (gate) { if (cur != null || phone != null) Choose(false); }
        }
    }

    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    public static void Update(Track t)
    {
        lock (gate)
        {
            long now = Now();
            t.At = now;
            t.LastPlaying = !t.Paused ? now : desk != null && desk.LastPlaying > 0 ? desk.LastPlaying : now;
            desk = t;
            relayOff = false;
            Choose(false);
        }
    }

    // Test copies: what this track would show on Discord, in the log (once per change),
    // so the activity can be checked without touching anyone's Discord.
    static string previewLogged;
    public static void LogPreview(Track t)
    {
        lock (gate)
        {
            t.At = Now();
            sentSecrets = Joinable(t);   // as if it went to Discord (so a test can refuse the join)
            string json = Build(t, 0);
            int i = json.IndexOf("\"activity\":", StringComparison.Ordinal);
            string act = i >= 0 ? json.Substring(i) : json;
            if (act == previewLogged) return;
            previewLogged = act;
            Program.Log("RP preview (test copy, not sent): " + act);
        }
    }

    // From the phone, via the server. `ageSec` is how long ago the phone sent it;
    // null means it stopped (or turned its presence off).
    public static void UpdatePhone(Track t, int ageSec)
    {
        lock (gate)
        {
            if (t != null)
            {
                t.Phone = true;
                t.At = Now() - Math.Max(0, ageSec);
                t.LastPlaying = !t.Paused ? t.At : phone != null && phone.LastPlaying > 0 ? phone.LastPlaying : t.At;
            }
            phone = t;
            Choose(false);
        }
    }

    // Nothing playing on this PC (`off`: Rich Presence switched off here).
    public static void Clear(bool off = false)
    {
        lock (gate)
        {
            desk = null;
            relayOff = off;
            Choose(false);
        }
    }

    // Caller holds `gate`.
    static Track Pick()
    {
        long now = Now();
        var p = relayOff || phone == null || !PhoneAlive(phone, now) ? null : phone;
        var d = desk;
        if (d != null && !d.Paused) return d;
        if (p != null && !p.Paused) return p;
        if (d == null || p == null) return d ?? p;
        return p.LastPlaying > d.LastPlaying ? p : d;
    }

    // Safari can stop reporting while the phone sits in a pocket, so a playing
    // track is trusted until it should have ended (plus some grace) rather than
    // dropped the moment the reports stop.
    static bool PhoneAlive(Track p, long now)
    {
        if (p.Paused) return now - p.At < 30 * 60;
        if (p.Dur > 0) return now <= p.At - p.Pos + p.Dur + 30;
        return now - p.At < 120;
    }

    // Caller holds `gate`.
    static void Choose(bool force)
    {
        var t = Pick();
        if (t == null)
        {
            if (cur != null || force) { cur = null; sentKey = null; hiddenForPause = false; ClearActivity(); }
            return;
        }
        cur = t;
        Push(force);
    }

    // Caller holds `gate`.
    static void ClearActivity()
    {
        if (!ready) return;
        Send(1, JsonSerializer.Serialize(new Dictionary<string, object>
        {
            ["cmd"] = "SET_ACTIVITY",
            ["nonce"] = Guid.NewGuid().ToString(),
            ["args"] = new Dictionary<string, object> { ["pid"] = Environment.ProcessId },
        }));
    }

    // Send the current activity if it differs from what Discord already shows.
    // Caller holds `gate`.
    static void Push(bool force)
    {
        var t = cur;
        if (t == null) return;
        // Paused long enough → step off Discord rather than claim you're listening.
        if (t.Paused && t.PauseHide && Now() - t.LastPlaying >= (long)PAUSE_HIDE_AFTER.TotalSeconds)
        {
            if (!hiddenForPause) { hiddenForPause = true; sentKey = null; ClearActivity(); }
            return;
        }
        hiddenForPause = false;
        bool timed = !t.Paused && t.Dur > 0 && t.Pos >= 0 && t.Pos <= t.Dur;
        long start = timed ? t.At - t.Pos : 0;
        string key = string.Join("\u001f", t.Title, t.Artist, t.Url, t.ArtistUrl, t.Cover, t.Paused,
            t.Status, t.Buttons, compat, timed ? t.Dur : 0, t.Phone, t.Jam, t.JoinCode, t.JoinSize, joinRefused,
            t.InnerTitle, t.InnerArtist, t.InnerStart, t.InnerEnd);
        // The page ticks every few seconds while playing; only a seek moves the
        // start time by more than a second or two, so anything less is a repeat.
        // NOTE: never put a per-song "name" in the activity — Discord treats a new
        // name as a new activity and caches it, sticking presence on the old song.
        if (!force && key == sentKey && Math.Abs(start - sentStart) <= 2) return;
        sentKey = key; sentStart = start;
        sentSecrets = Joinable(t);
        if (ready) Send(1, Build(t, start));
    }

    static bool Joinable(Track t) => !t.Phone && !joinRefused && !string.IsNullOrEmpty(t.JoinCode);

    static string Build(Track t, long start)
    {
        // A mix with a tracklist: the song inside it is what shows, timed on its own,
        // with the mix's name on the line under it.
        bool inner = !string.IsNullOrWhiteSpace(t.InnerTitle) && t.InnerEnd > t.InnerStart;
        string song = inner ? t.InnerTitle : t.Title;
        string who = inner && !string.IsNullOrWhiteSpace(t.InnerArtist) ? t.InnerArtist : t.Artist;
        bool hasArtist = !string.IsNullOrWhiteSpace(who);
        string cover = BigCover(t.Cover);
        bool linkTrack = IsUrl(t.Url), linkArtist = hasArtist && !inner && IsUrl(t.ArtistUrl);

        var act = new Dictionary<string, object> { ["type"] = 2 };   // Listening
        act["details"] = Fit(song);
        if (hasArtist) act["state"] = Fit(who);
        if (compat == 0)
        {
            // The member list reads "Listening to …" the artist (like a music app
            // does), the song, or the app's name.
            act["status_display_type"] = t.Status == "app" ? 0 : (t.Status == "song" || !hasArtist) ? 2 : 1;
            if (linkTrack) act["details_url"] = t.Url;
            if (linkArtist) act["state_url"] = t.ArtistUrl;
        }
        if (start > 0)
            act["timestamps"] = new Dictionary<string, object>
            {
                ["start"] = inner ? start + t.InnerStart : start,
                ["end"] = inner ? start + t.InnerEnd : start + t.Dur,
            };

        var assets = new Dictionary<string, object>
        {
            ["large_image"] = cover ?? LOGO_URL,
            // the line under the artist: the app watermark (a mix's name, inside a mix)
            ["large_text"] = inner ? Fit("in " + t.Title) : t.Phone ? "holdonquietly · on phone" : "holdonquietly",
        };
        if (compat == 0 && linkTrack) assets["large_url"] = t.Url;
        if (t.Paused)
        {
            assets["small_image"] = PAUSED_URL;
            assets["small_text"] = t.Phone ? "Paused on phone" : "Paused";
        }
        else if (cover != null)   // with no cover the logo is already the big image
        {
            assets["small_image"] = LOGO_URL;
            string app = AppVersion.Length > 0 ? "holdonquietly v" + AppVersion : "holdonquietly";
            assets["small_text"] = t.Phone ? "On phone · " + app : app;
            if (compat == 0) assets["small_url"] = RELEASE_URL;
        }
        act["assets"] = assets;

        // Discord shows these to everyone except you — that's normal, not a bug. At most
        // two. Hosting a jam with "Join my jam" on: that one first, in place of "Get
        // holdonquietly" (the invite page links the download for anyone without the app).
        bool jamBtn = !t.Phone && !string.IsNullOrEmpty(t.Jam);
        if (Joinable(t))
        {
            // Discord's own Join: friends with the app get Join, and their app gets the
            // secret (ACTIVITY_JOIN). No buttons with it (see joinRefused).
            act["party"] = new Dictionary<string, object> { ["id"] = "hoqjam-" + t.JoinCode, ["size"] = new[] { Math.Clamp(t.JoinSize, 1, 50), 50 } };
            act["secrets"] = new Dictionary<string, object> { ["join"] = JOIN_PREFIX + t.JoinCode };
        }
        else if ((t.Buttons || jamBtn) && compat < 2)
        {
            var buttons = new List<object>();
            if (jamBtn) buttons.Add(new Dictionary<string, object> { ["label"] = "Join my jam", ["url"] = JAM_URL + t.Jam });
            // inside a mix: the link starts it where the song does
            string listen = inner ? t.Url + "#t=" + (t.InnerStart >= 3600 ? (t.InnerStart / 3600) + ":" + (t.InnerStart / 60 % 60).ToString("00") : (t.InnerStart / 60).ToString()) + ":" + (t.InnerStart % 60).ToString("00") : t.Url;
            if (t.Buttons && IsUrl(listen, 512)) buttons.Add(new Dictionary<string, object> { ["label"] = "Listen on SoundCloud", ["url"] = listen });
            if (t.Buttons && !jamBtn) buttons.Add(new Dictionary<string, object> { ["label"] = "Get holdonquietly", ["url"] = RELEASE_URL });
            act["buttons"] = buttons;
        }

        return JsonSerializer.Serialize(new Dictionary<string, object>
        {
            ["cmd"] = "SET_ACTIVITY",
            ["nonce"] = Guid.NewGuid().ToString(),
            ["args"] = new Dictionary<string, object> { ["pid"] = Environment.ProcessId, ["activity"] = act },
        });
    }

    // Discord rejects details/state/text under 2 or over 128 characters, and one
    // bad field fails the whole update — so every string is fitted.
    static string Fit(string s, int max = 128)
    {
        s = (s ?? "").Replace('\r', ' ').Replace('\n', ' ').Replace('\t', ' ').Trim();
        if (s.Length > max)
        {
            int cut = max - 1;
            if (char.IsHighSurrogate(s[cut - 1])) cut--;   // never split an emoji
            s = s.Substring(0, cut).TrimEnd() + "…";
        }
        // counted as Discord counts them: "👀" is one character to it and two to C#, so a
        // song called that was refused and showed nothing
        for (int n = 0; n < 2 && System.Linq.Enumerable.Count(s.EnumerateRunes()) < 2; n++) s += "⠀";   // blank Braille cell: invisible, but not whitespace Discord would trim
        return s;
    }

    static bool IsUrl(string u, int max = 256) =>
        !string.IsNullOrEmpty(u) && u.Length <= max &&
        Uri.TryCreate(u, UriKind.Absolute, out var x) && (x.Scheme == Uri.UriSchemeHttps || x.Scheme == Uri.UriSchemeHttp);

    // The page hands over the player's 200px artwork; SoundCloud's CDN serves every
    // artwork at 500px too, which keeps the cover sharp in Discord's card.
    static string BigCover(string c) => IsUrl(c)
        ? System.Text.RegularExpressions.Regex.Replace(c, @"-(t\d+x\d+|large|small|crop|badge|tiny|mini)\.(jpg|jpeg|png|webp)", "-t500x500.$2")
        : null;

    static string AppVer()
    {
        try { var v = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version; return v == null ? "" : v.ToString(3); }
        catch { return ""; }
    }

    static void Send(int op, string json)
    {
        lock (gate)
        {
            var p = pipe;
            if (p == null || !p.IsConnected) return;
            try
            {
                byte[] data = Encoding.UTF8.GetBytes(json);
                byte[] buf = new byte[8 + data.Length];
                BitConverter.GetBytes(op).CopyTo(buf, 0);
                BitConverter.GetBytes(data.Length).CopyTo(buf, 4);
                data.CopyTo(buf, 8);
                p.Write(buf, 0, buf.Length);
                p.Flush();
            }
            catch { ready = false; }
        }
    }

    static async Task ReadLoop(NamedPipeClientStream p)
    {
        byte[] head = new byte[8];
        try
        {
            while (p.IsConnected)
            {
                if (!await ReadExact(p, head, 8)) break;
                int op = BitConverter.ToInt32(head, 0);
                int len = BitConverter.ToInt32(head, 4);
                if (len < 0 || len > (1 << 20)) break;
                byte[] payload = new byte[len];
                if (len > 0 && !await ReadExact(p, payload, len)) break;
                if (op == 2) break;            // Discord closed the connection
                if (op == 1) OnFrame(payload);
            }
        }
        catch { }
        if (pipe == p) ready = false;
    }

    static async Task<bool> ReadExact(NamedPipeClientStream p, byte[] buf, int n)
    {
        int r = 0;
        while (r < n)
        {
            int k = await p.ReadAsync(buf, r, n - r);
            if (k <= 0) return false;
            r += k;
        }
        return true;
    }

    // Discord answers every command. An ERROR reply to SET_ACTIVITY used to be
    // read and thrown away, so a field the client didn't accept silently took the
    // presence down. Now it's logged and the update is resent with fewer of the
    // newer fields (see `compat`).
    const string JOIN_PREFIX = "hoqjam:";   // the join secret: this plus the jam's code

    // Ask Discord to tell this app when someone joins through it (Discord's own Join).
    // Caller holds `gate`.
    static void Subscribe(string evt)
    {
        if (!ready) return;
        Send(1, JsonSerializer.Serialize(new Dictionary<string, object>
        {
            ["cmd"] = "SUBSCRIBE", ["evt"] = evt, ["nonce"] = Guid.NewGuid().ToString(), ["args"] = new Dictionary<string, object>(),
        }));
    }

    // A test copy never connects to Discord: its tests hand frames in here instead.
    internal static void TestFrame(string json) { try { OnFrame(Encoding.UTF8.GetBytes(json)); } catch { } }

    static void OnFrame(byte[] payload)
    {
        try
        {
            var r = JsonDocument.Parse(payload).RootElement;
            string cmdName = r.TryGetProperty("cmd", out var c0) && c0.ValueKind == JsonValueKind.String ? c0.GetString() : "";
            string evtName = r.TryGetProperty("evt", out var e0) && e0.ValueKind == JsonValueKind.String ? e0.GetString() : "";
            // The handshake reply (DISPATCH/READY) names the Discord user — the
            // friends list shows that instead of "Someone" (display name first).
            if (evtName == "READY" &&
                r.TryGetProperty("data", out var rd) && rd.ValueKind == JsonValueKind.Object &&
                rd.TryGetProperty("user", out var du) && du.ValueKind == JsonValueKind.Object)
            {
                string gn = du.TryGetProperty("global_name", out var g) && g.ValueKind == JsonValueKind.String ? g.GetString() : "";
                string un = du.TryGetProperty("username", out var u) && u.ValueKind == JsonValueKind.String ? u.GetString() : "";
                UserName = (!string.IsNullOrWhiteSpace(gn) ? gn : un ?? "").Trim();
                // Discord's own Join: a friend's Join (or an accepted ask) comes to this app
                lock (gate) { Subscribe("ACTIVITY_JOIN"); Subscribe("ACTIVITY_JOIN_REQUEST"); }
                return;
            }
            if (cmdName == "DISPATCH" && r.TryGetProperty("data", out var dd) && dd.ValueKind == JsonValueKind.Object)
            {
                if (evtName == "ACTIVITY_JOIN")
                {
                    // Joined a friend's jam from Discord: the secret carries its code.
                    string secret = dd.TryGetProperty("secret", out var sc) && sc.ValueKind == JsonValueKind.String ? sc.GetString() ?? "" : "";
                    var m = System.Text.RegularExpressions.Regex.Match(secret, "^" + JOIN_PREFIX + "([A-HJ-NP-Z2-9]{6})$");
                    if (m.Success) Program.DiscordJoin(m.Groups[1].Value);
                    else Program.Log("RP: a Discord join that isn't a jam, ignored");
                }
                else if (evtName == "ACTIVITY_JOIN_REQUEST")
                {
                    // Someone asked to join from Discord. The jam is open to anyone who
                    // sees the status (that's what the switch says), so they're let in.
                    string uid = dd.TryGetProperty("user", out var ju) && ju.ValueKind == JsonValueKind.Object &&
                                 ju.TryGetProperty("id", out var jid) && jid.ValueKind == JsonValueKind.String ? jid.GetString() ?? "" : "";
                    lock (gate)
                    {
                        if (uid.Length > 0 && uid.Length <= 32 && uid.All(char.IsDigit) && cur != null && Joinable(cur) && ready)
                        {
                            Send(1, JsonSerializer.Serialize(new Dictionary<string, object>
                            {
                                ["cmd"] = "SEND_ACTIVITY_JOIN_INVITE", ["nonce"] = Guid.NewGuid().ToString(),
                                ["args"] = new Dictionary<string, object> { ["user_id"] = uid },
                            }));
                            Program.Log("RP: someone asked to join the jam from Discord: let in");
                        }
                    }
                }
                return;
            }
            if (cmdName == "SUBSCRIBE" && evtName == "ERROR")
            {
                Program.Log("RP: Discord won't pass on joins (" + (r.TryGetProperty("data", out var sd) && sd.ValueKind == JsonValueKind.Object && sd.TryGetProperty("message", out var sm) ? sm.ToString() : "") + ")");
                return;
            }
            if (cmdName != "SET_ACTIVITY") return;
            bool error = evtName == "ERROR";
            lock (gate)
            {
                if (error)
                {
                    string msg = r.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object &&
                                 d.TryGetProperty("message", out var mm) ? mm.ToString() : "";
                    Program.Log("RP rejected (level " + compat + "): " + msg);
                    // the join secret first: without it the update is the one that worked before
                    if (sentSecrets && !joinRefused) { joinRefused = true; Program.Log("RP: Discord's own Join refused; the invite-link button instead"); sentKey = null; Push(true); }
                    else if (compat < 2) { compat++; sentKey = null; Push(true); }
                }
                else if (sentKey != null && sentKey != loggedKey)
                {
                    loggedKey = sentKey;
                    Program.Log("RP ok (level " + compat + ")");
                }
            }
        }
        catch { }
    }
}
