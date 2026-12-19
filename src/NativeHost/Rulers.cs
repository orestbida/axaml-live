using System;
using System.Collections;
using System.Globalization;
using System.Linq;
using System.Reflection;

namespace AxamlLive.NativeHost;

/// <summary>
/// Rulers along the canvas, as in the preview panel: logical pixels of the view, 0 at its top-left corner, following
/// the zoom and scrolling. Drawn from rectangles and text (the host cannot define controls: no Avalonia at build time).
/// </summary>
internal static class Rulers {
    static object? s_shell;
    static object? s_top;
    static object? s_left;
    static object? s_view;
    static string? s_drawn;
    internal static bool On;
    internal static bool Dark = true;

    internal static void Init(object shell, object view) {
        s_shell = shell;
        s_view = view;
        s_top = Toolbar.Find(shell, "AxlRulerTop");
        s_left = Toolbar.Find(shell, "AxlRulerLeft");
        // the view moves (scrolling, zoom, size, window): draw again when it did
        if (Toolbar.Find(shell, "AxlScroller") is { } scroller) {
            Program.On(scroller, "LayoutUpdated", _ => Draw());
            Program.On(scroller, "ScrollChanged", _ => Draw());
        }
    }

    internal static void Draw() {
        if (s_shell == null || s_top == null || s_left == null || s_view == null) {
            return;
        }

        foreach (var name in new[] { "AxlRulerTop", "AxlRulerLeft", "AxlRulerCorner" }) {
            if (Toolbar.Find(s_shell, name) is { } r) {
                Program.Set(r, "IsVisible", On);
                Program.Set(r, "Background", Brush(Dark ? "#252526" : "#F3F3F3"));
            }
        }

        if (!On) {
            s_drawn = null;
            return;
        }

        var origin = Origin(s_view, s_top);
        var originLeft = Origin(s_view, s_left);
        var scale = Program.Scale > 0 ? Program.Scale : 1;
        double Size(object o, string d) => Program.Get(o, "Bounds") is { } b ? (double)b.GetType().GetProperty(d)!.GetValue(b)! : 0;
        var width = Size(s_top, "Width");
        var height = Size(s_left, "Height");
        if (origin == null || originLeft == null || width <= 0 || height <= 0) {
            return;
        }

        var key = string.Join(",", origin.Value.x, originLeft.Value.y, scale, width, height, Dark);
        if (key == s_drawn) {
            return;
        }

        s_drawn = key;
        Fill(s_top, origin.Value.x, width, scale, true);
        Fill(s_left, originLeft.Value.y, height, scale, false);
    }

    static (double x, double y)? Origin(object view, object ruler) {
        var point = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Point")).First(t => t != null)!;
        var translate = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.VisualExtensions")).First(t => t != null)!
            .GetMethods(BindingFlags.Public | BindingFlags.Static).First(m => m.Name == "TranslatePoint" && m.GetParameters().Length == 3);
        var p = translate.Invoke(null, new[] { view, Activator.CreateInstance(point, 0.0, 0.0), ruler });
        if (p == null) {
            return null;
        }

        // Nullable<Point>: the value
        var value = p.GetType().GetProperty("Value")?.GetValue(p) ?? p;
        return ((double)value.GetType().GetProperty("X")!.GetValue(value)!, (double)value.GetType().GetProperty("Y")!.GetValue(value)!);
    }

    /// <summary>Ticks every few logical pixels (at least 5 screen pixels apart), labels every ten ticks.</summary>
    static void Fill(object ruler, double origin, double length, double scale, bool horizontal) {
        if (Program.Get(ruler, "Children") is not IList children) {
            return;
        }

        children.Clear();
        var step = new[] { 2.0, 5, 10, 20, 50, 100, 200, 500 }.FirstOrDefault(s => s * scale >= 5);
        if (step == 0) {
            step = 1000;
        }

        var major = step * 10;
        var tick = Dark ? "#6E6E6E" : "#A0A0A0";
        var text = Dark ? "#9D9D9D" : "#6E6E6E";
        var first = Math.Ceiling(-origin / scale / step) * step;
        for (var v = first; origin + v * scale <= length; v += step) {
            var at = Math.Round(origin + v * scale) + 0.5;
            var isMajor = Math.Abs(v % major) < 0.001;
            var isHalf = !isMajor && Math.Abs(v % (major / 2)) < 0.001;
            var size = isMajor ? 18.0 : isHalf ? 8 : 4;
            children.Add(Line(horizontal, at, size, tick));
            if (isMajor) {
                children.Add(Label(horizontal, at, v.ToString("0", CultureInfo.InvariantCulture), text));
            }
        }

        // the bottom (or right) edge, toward the canvas
        children.Add(Edge(horizontal, length, tick));
    }

    static object Line(bool horizontal, double at, double size, string color) {
        var r = Create("Avalonia.Controls.Shapes.Rectangle");
        Program.Set(r, "Width", horizontal ? 1.0 : size);
        Program.Set(r, "Height", horizontal ? size : 1.0);
        Program.Set(r, "Fill", Brush(color));
        SetPosition(r, horizontal ? at : 18 - size, horizontal ? 18 - size : at);
        return r;
    }

    static object Label(bool horizontal, double at, string value, string color) {
        var t = Create("Avalonia.Controls.TextBlock");
        Program.Set(t, "Text", value);
        Program.Set(t, "FontSize", 9.0);
        Program.Set(t, "Foreground", Brush(color));
        if (horizontal) {
            SetPosition(t, at + 3, 1);
        } else {
            // turned a quarter left, reading upward, after the tick (as on the panel's ruler)
            var rotate = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Media.RotateTransform")).First(x => x != null)!;
            Program.Set(t, "RenderTransform", Activator.CreateInstance(rotate, -90.0));
            var relativePoint = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.RelativePoint")).First(x => x != null)!;
            Program.Set(t, "RenderTransformOrigin", relativePoint.GetField("TopLeft", BindingFlags.Public | BindingFlags.Static)?.GetValue(null)
                ?? relativePoint.GetProperty("TopLeft", BindingFlags.Public | BindingFlags.Static)?.GetValue(null));
            SetPosition(t, 1, at + 3 + value.Length * 5.5);
        }

        return t;
    }

    static object Edge(bool horizontal, double length, string color) {
        var r = Create("Avalonia.Controls.Shapes.Rectangle");
        Program.Set(r, "Width", horizontal ? length : 1.0);
        Program.Set(r, "Height", horizontal ? 1.0 : length);
        Program.Set(r, "Fill", Brush(color));
        SetPosition(r, horizontal ? 0 : 17, horizontal ? 17 : 0);
        return r;
    }

    static object Create(string type) =>
        Activator.CreateInstance(AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType(type)).First(t => t != null)!)!;

    static object? Brush(string color) {
        var brush = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Media.Brush")).First(t => t != null)!;
        return brush.GetMethod("Parse", BindingFlags.Public | BindingFlags.Static, null, new[] { typeof(string) }, null)?.Invoke(null, new object[] { color });
    }

    static void SetPosition(object element, double x, double y) {
        var canvas = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Controls.Canvas")).First(t => t != null)!;
        canvas.GetMethod("SetLeft")!.Invoke(null, new[] { element, (object)x });
        canvas.GetMethod("SetTop")!.Invoke(null, new[] { element, (object)y });
    }
}
