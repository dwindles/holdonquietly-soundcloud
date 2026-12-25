using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;

// ──────────────────────────────────────────────────────────────
// The few windows Windows itself draws, in the app's look: message boxes, the
// title bar of the sign-in window, the "save picture" dialog, tooltips.
// ──────────────────────────────────────────────────────────────
static class Dark
{
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int v, int size);
    [DllImport("uxtheme.dll", EntryPoint = "#135")] static extern int SetPreferredAppMode(int mode);
    [DllImport("uxtheme.dll", EntryPoint = "#136")] static extern void FlushMenuThemes();

    static SolidColorBrush B(byte r, byte g, byte b, byte a = 255) { var x = new SolidColorBrush(Color.FromArgb(a, r, g, b)); x.Freeze(); return x; }

    // Before the first window: file dialogs and system menus are dark whatever Windows is set
    // to. (Windows has no public way to ask; where these aren't there, they stay as they were.)
    public static void Start(Application app)
    {
        try { if (Environment.OSVersion.Version.Build >= 18362) { SetPreferredAppMode(2); FlushMenuThemes(); } } catch { }
        try
        {
            var card = new FrameworkElementFactory(typeof(Border));
            card.SetValue(Border.BackgroundProperty, B(24, 24, 28)); card.SetValue(Border.BorderBrushProperty, B(255, 255, 255, 30));
            card.SetValue(Border.BorderThicknessProperty, new Thickness(1)); card.SetValue(Border.CornerRadiusProperty, new CornerRadius(8)); card.SetValue(Border.PaddingProperty, new Thickness(9, 5, 9, 6));
            card.AppendChild(new FrameworkElementFactory(typeof(ContentPresenter)));
            var s = new Style(typeof(ToolTip));
            s.Setters.Add(new Setter(Control.ForegroundProperty, B(240, 240, 244)));
            s.Setters.Add(new Setter(Control.FontFamilyProperty, new FontFamily("Segoe UI Variable Text, Segoe UI")));
            s.Setters.Add(new Setter(Control.TemplateProperty, new ControlTemplate(typeof(ToolTip)) { VisualTree = card }));
            app.Resources[typeof(ToolTip)] = s;
        }
        catch { }
    }

    // a window with Windows' own title bar: dark, like what's in it
    public static void Caption(Window w)
    {
        void Do()
        {
            try
            {
                var h = new WindowInteropHelper(w).Handle; int on = 1, back = 0x100B0B;   // 0x00BBGGRR
                DwmSetWindowAttribute(h, 20, ref on, 4);
                DwmSetWindowAttribute(h, 35, ref back, 4);
            }
            catch { }
        }
        if (new WindowInteropHelper(w).Handle != IntPtr.Zero) Do(); else w.SourceInitialized += (s, e) => Do();
    }

    // MessageBox.Show with one button, in the app's look. Falls back to the real one: it's shown
    // when something is already wrong.
    public static void Say(string title, string text, string button = "OK")
    {
        try { Box(title, text, button).ShowDialog(); }
        catch { MessageBox.Show(text, title, MessageBoxButton.OK, MessageBoxImage.Warning); }
    }
    internal static Window Box(string title, string text, string button)
    {
        var face = new FontFamily("Segoe UI Variable Text, Segoe UI");
        var plate = new FrameworkElementFactory(typeof(Border), "p");
        plate.SetValue(Border.CornerRadiusProperty, new CornerRadius(9)); plate.SetValue(Border.BackgroundProperty, B(240, 240, 244)); plate.SetValue(Border.PaddingProperty, new Thickness(20, 7, 20, 8));
        plate.AppendChild(new FrameworkElementFactory(typeof(ContentPresenter)));
        var tpl = new ControlTemplate(typeof(Button)) { VisualTree = plate };
        var hot = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hot.Setters.Add(new Setter(Border.BackgroundProperty, B(255, 255, 255), "p")); tpl.Triggers.Add(hot);
        var ok = new Button { Content = button, Template = tpl, Foreground = B(16, 16, 20), FontFamily = face, FontSize = 13, FontWeight = FontWeights.SemiBold, IsDefault = true, IsCancel = true, Cursor = Cursors.Hand, HorizontalAlignment = HorizontalAlignment.Right, FocusVisualStyle = null };
        var col = new StackPanel();
        col.Children.Add(new TextBlock { Text = title, FontFamily = face, FontSize = 15, FontWeight = FontWeights.SemiBold, Foreground = B(255, 255, 255), Margin = new Thickness(0, 0, 0, 8) });
        col.Children.Add(new TextBlock { Text = text, FontFamily = face, FontSize = 13, LineHeight = 19, TextWrapping = TextWrapping.Wrap, Foreground = B(178, 178, 188), Margin = new Thickness(0, 0, 0, 18) });
        col.Children.Add(ok);
        var card = new Border { CornerRadius = new CornerRadius(14), Padding = new Thickness(22, 18, 18, 18), Margin = new Thickness(18), Background = B(20, 20, 24), BorderBrush = B(255, 255, 255, 34), BorderThickness = new Thickness(1), Child = col,
            Effect = new System.Windows.Media.Effects.DropShadowEffect { BlurRadius = 24, ShadowDepth = 4, Opacity = 0.5, Direction = 270 } };
        var w = new Window { Title = title, WindowStyle = WindowStyle.None, AllowsTransparency = true, Background = Brushes.Transparent, ResizeMode = ResizeMode.NoResize, Width = 440, SizeToContent = SizeToContent.Height, Content = card, WindowStartupLocation = WindowStartupLocation.CenterScreen, Topmost = true };
        ok.Click += (s, e) => { try { w.Close(); } catch { } };
        card.MouseLeftButtonDown += (s, e) => { try { w.DragMove(); } catch { } };
        w.Loaded += (s, e) => { try { w.Activate(); ok.Focus(); } catch { } };
        return w;
    }
}
