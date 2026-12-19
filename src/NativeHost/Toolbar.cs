using System;
using System.Collections;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text.Json;

namespace AxamlLive.NativeHost;

/// <summary>
/// The toolbar of the native window: the same settings as the preview's toolbar in VS Code, and shared with it. The
/// extension sends the settings ("options") and gets the changes back as the panel's own messages ("command"), so both
/// toolbars always show the same theme, size and input. Zoom belongs to the window. Controls are found by name in the
/// shell XAML the extension sends (Axl*); everything is reflection, as the app brings its own Avalonia version.
/// </summary>
internal static class Toolbar {
    static object? s_shell;
    static bool s_applying;

    // settings from VS Code
    static string s_theme = "Default";
    internal static string FormFactor { get; private set; } = "default";
    static bool s_rotated;
    static double? s_customWidth;
    static double? s_customHeight;
    static bool s_input = true;
    static bool s_rulers;

    // the window's own
    internal static double Zoom { get; private set; } = 1;
    internal static bool FitZoom { get; private set; }
    static readonly double[] s_zooms = { 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4 };

    internal static object? Find(object shell, string name) {
        var scope = FindNameScope(shell);
        return scope?.GetType().GetMethod("Find", new[] { typeof(string) })?.Invoke(scope, new object[] { name });
    }

    static object? FindNameScope(object element) {
        var nameScope = element.GetType().Assembly.GetType("Avalonia.Controls.NameScope")
            ?? AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Controls.NameScope")).FirstOrDefault(t => t != null);
        var get = nameScope?.GetMethods(BindingFlags.Public | BindingFlags.Static).FirstOrDefault(m => m.Name == "GetNameScope" && m.GetParameters().Length == 1);
        return get?.Invoke(null, new[] { element });
    }

    /// <summary>Hooks the toolbar's controls up: changes go to VS Code as the panel's messages.</summary>
    internal static void Wire(object shell) {
        s_shell = shell;
        OnClick("AxlZoomOut", () => StepZoom(-1));
        OnClick("AxlZoomIn", () => StepZoom(+1));
        OnSelection("AxlZoom", tag => {
            FitZoom = tag == "fit";
            if (!FitZoom && double.TryParse(tag, NumberStyles.Float, CultureInfo.InvariantCulture, out var z)) {
                Zoom = z;
            }

            Program.Layout(false);
        });
        OnSelection("AxlTheme", tag => Send(new { type = "setTheme", value = tag }));
        OnSelection("AxlSize", tag => Send(new {
            type = "setFormFactor",
            id = tag,
            rotated = s_rotated,
            width = s_customWidth ?? ViewSize("Width"),
            height = s_customHeight ?? ViewSize("Height"),
        }));
        foreach (var name in new[] { "AxlWidth", "AxlHeight" }) {
            if (Find(shell, name) is { } box) {
                Program.On(box, "LostFocus", _ => ApplyCustomSize());
                Program.On(box, "KeyDown", e => {
                    if (e != null && Program.Get(e, "Key")?.ToString() == "Enter") {
                        ApplyCustomSize();
                    }
                });
            }
        }

        OnClick("AxlInput", () => Send(new { type = "setInput", enabled = !s_input }));
        OnClick("AxlNative", () => Send(new { type = "toggleNative" }));
        OnClick("AxlRulers", () => Send(new { type = "setRulers", on = !s_rulers }));
        OnClick("AxlSelect", () => Inspect.SetSelecting(!Inspect.Selecting));
        OnClick("AxlRestart", () => Send(new { type = "restart" }));
        OnClick("AxlBuild", () => Send(new { type = "build" }));
        OnClick("AxlLog", () => Send(new { type = "showLog" }));
        WireHandle("AxlHandleE", true, false);
        WireHandle("AxlHandleS", false, true);
        WireHandle("AxlHandleSE", true, true);
        if (Find(shell, "AxlScroller") is { } scroller) {
            // zoom Fit follows the window's size
            Program.On(scroller, "SizeChanged", _ => {
                if (FitZoom) {
                    Program.Layout(false);
                }
            });
        }
    }

    /// <summary>
    /// A resize handle at the view's edge (as in the designer and the VS Code preview): dragging shows the view at the
    /// new size, with the size below; releasing sets it as the custom size, which VS Code shares.
    /// </summary>
    static void WireHandle(string name, bool horizontal, bool vertical) {
        if (s_shell == null || Find(s_shell, name) is not { } handle || Find(s_shell, "AxlScroller") is not { } canvas) {
            return;
        }

        (double x, double y)? start = null;
        (double w, double h) startSize = default;
        (double w, double h) size = default;
        var label = Find(s_shell, "AxlSizeLabel");
        var text = Find(s_shell, "AxlSizeText");
        Program.On(handle, "PointerPressed", e => {
            if (e == null) {
                return;
            }

            start = Position(e, canvas);
            startSize = size = Program.ViewSize();
            Capture(e, handle);
            Program.Set(e, "Handled", true);
        });
        Program.On(handle, "PointerMoved", e => {
            if (e == null || start is not { } from || Position(e, canvas) is not { } at) {
                return;
            }

            // the pointer moves in window pixels; the view is scaled by the zoom
            var scale = Program.Scale > 0 ? Program.Scale : 1;
            size = (
                horizontal ? Math.Max(16, Math.Round(startSize.w + (at.x - from.x) / scale)) : startSize.w,
                vertical ? Math.Max(16, Math.Round(startSize.h + (at.y - from.y) / scale)) : startSize.h);
            Program.PreviewSize(size.w, size.h);
            if (label != null && text != null) {
                Program.Set(text, "Text", $"{size.w:0} × {size.h:0}");
                Program.Set(label, "IsVisible", true);
            }
        });
        Program.On(handle, "PointerReleased", e => {
            if (start == null) {
                return;
            }

            start = null;
            if (label != null) {
                Program.Set(label, "IsVisible", false);
            }

            if (size != startSize) {
                Program.KeepWindowSize = true;
                Send(new { type = "setCustomSize", width = size.w, height = size.h });
            }
        });
    }

    static (double x, double y)? Position(object e, object relativeTo) {
        var get = e.GetType().GetMethods().FirstOrDefault(m => m.Name == "GetPosition" && m.GetParameters().Length == 1);
        var point = get?.Invoke(e, new[] { relativeTo });
        return point == null ? null : ((double)point.GetType().GetProperty("X")!.GetValue(point)!, (double)point.GetType().GetProperty("Y")!.GetValue(point)!);
    }

    static void Capture(object e, object element) {
        var pointer = Program.Get(e, "Pointer");
        pointer?.GetType().GetMethods().FirstOrDefault(m => m.Name == "Capture" && m.GetParameters().Length == 1)?.Invoke(pointer, new[] { element });
    }

    static double? ViewSize(string dimension) {
        var view = s_shell == null ? null : Find(s_shell, "AxlView");
        var bounds = view == null ? null : Program.Get(view, "Bounds");
        return bounds?.GetType().GetProperty(dimension)?.GetValue(bounds) is double d && d > 0 ? Math.Round(d) : null;
    }

    static void ApplyCustomSize() {
        if (s_applying || s_shell == null) {
            return;
        }

        var width = Find(s_shell, "AxlWidth") is { } w ? Program.Get(w, "Text") as string : null;
        var height = Find(s_shell, "AxlHeight") is { } h ? Program.Get(h, "Text") as string : null;
        if (width == Format(s_customWidth) && height == Format(s_customHeight) && FormFactor == "custom") {
            return;
        }

        Send(new { type = "setCustomSize", width, height });
    }

    static void StepZoom(int direction) {
        var current = FitZoom ? 1 : Zoom;
        var next = direction > 0 ? s_zooms.FirstOrDefault(z => z > current + 0.001) : s_zooms.LastOrDefault(z => z < current - 0.001);
        if (next > 0) {
            FitZoom = false;
            Zoom = next;
            Apply();
            Program.Layout(false);
        }
    }

    /// <summary>The settings in VS Code changed (in either toolbar, or a setting).</summary>
    internal static void SetOptions(JsonElement o) {
        var formFactor = Str(o, "formFactor") ?? FormFactor;
        s_theme = Str(o, "theme") ?? s_theme;
        s_rotated = o.TryGetProperty("rotated", out var r) && r.ValueKind == JsonValueKind.True;
        s_customWidth = Num(o, "customWidth");
        s_customHeight = Num(o, "customHeight");
        s_input = !o.TryGetProperty("inputEnabled", out var i) || i.ValueKind != JsonValueKind.False;
        s_rulers = o.TryGetProperty("rulers", out var ru) && ru.ValueKind == JsonValueKind.True;
        Rulers.On = s_rulers;
        var changed = formFactor != FormFactor;
        FormFactor = formFactor;
        if (o.TryGetProperty("dark", out var dark) && s_shell != null) {
            // toolbar and canvas like VS Code's theme (the view keeps the app's, or the one chosen in the toolbar)
            var isDark = dark.ValueKind == JsonValueKind.True;
            Rulers.Dark = isDark;
            Program.Dark = isDark;
            Program.FrameTheme();
            if (Find(s_shell, "AxlFrameLine") is { } line) {
                Program.Set(line, "BorderBrush", Program.ParseBrush(isDark ? "#73FFFFFF" : "#59000000"));
            }

            if (Find(s_shell, "AxlChrome") is { } chrome) {
                SetThemeVariant(chrome, isDark ? "Dark" : "Light");
            }

            if (Find(s_shell, "AxlCanvasDark") is { } darkCanvas) {
                Program.Set(darkCanvas, "IsVisible", isDark);
            }

            if (Find(s_shell, "AxlCanvasLight") is { } lightCanvas) {
                Program.Set(lightCanvas, "IsVisible", !isDark);
            }
        }

        Apply();
        if (changed) {
            Program.Layout(false); // the new size's XAML follows and refits the window
        }
    }

    /// <summary>Shows the settings in the toolbar (without sending them back).</summary>
    internal static void Apply() {
        if (s_shell == null) {
            return;
        }

        s_applying = true;
        try {
            Select("AxlTheme", s_theme);
            Select("AxlSize", FormFactor);
            Select("AxlZoom", FitZoom ? "fit" : Zoom.ToString(CultureInfo.InvariantCulture));
            if (Find(s_shell, "AxlCustom") is { } custom) {
                Program.Set(custom, "IsVisible", FormFactor == "custom");
            }

            if (Find(s_shell, "AxlWidth") is { } w) {
                Program.Set(w, "Text", Format(s_customWidth));
            }

            if (Find(s_shell, "AxlHeight") is { } h) {
                Program.Set(h, "Text", Format(s_customHeight));
            }

            if (Find(s_shell, "AxlInput") is { } input) {
                Program.Set(input, "IsChecked", s_input);
            }

            if (Find(s_shell, "AxlNative") is { } native) {
                Program.Set(native, "IsChecked", true);
            }

            if (Find(s_shell, "AxlRulers") is { } rulers) {
                Program.Set(rulers, "IsChecked", s_rulers);
            }

            if (Find(s_shell, "AxlSelect") is { } select) {
                Program.Set(select, "IsChecked", Inspect.Selecting);
            }

            // the view in the theme variant chosen in the toolbar (its XAML gets it too; this is its background)
            if (Find(s_shell, "AxlViewTheme") is { } viewTheme) {
                SetThemeVariant(viewTheme, s_theme is "Light" or "Dark" ? s_theme : "Default");
            }

            Rulers.Draw();

            // input off: the view shows, but takes no pointer input (as in VS Code)
            if (Find(s_shell, "AxlView") is { } view) {
                Program.Set(view, "IsHitTestVisible", s_input);
            }
        } finally {
            s_applying = false;
        }
    }

    /// <summary>What the toolbar shows (tests).</summary>
    internal static object? State() {
        if (s_shell == null) {
            return null;
        }

        var shell = s_shell;
        string? Tag(string name) => Find(shell, name) is { } c && Program.Get(c, "SelectedItem") is { } i ? Program.Get(i, "Tag") as string : null;
        return new {
            theme = Tag("AxlTheme"),
            size = Tag("AxlSize"),
            zoom = Tag("AxlZoom"),
            input = Find(s_shell, "AxlInput") is { } input ? Program.Get(input, "IsChecked") : null,
            custom = Find(s_shell, "AxlCustom") is { } custom ? Program.Get(custom, "IsVisible") : null,
            rulers = Find(s_shell, "AxlRulers") is { } rulers ? Program.Get(rulers, "IsChecked") : null,
            rulerMarks = Find(s_shell, "AxlRulerTop") is { } top && Program.Get(top, "IsVisible") is true && Program.Get(top, "Children") is ICollection marks ? marks.Count : 0,
            selecting = Inspect.Selecting,
            hover = Overlay("AxlHover"),
            cursor = Overlay("AxlCursor"),
        };

        object? Overlay(string n) => Find(shell, n) is { } o && Program.Get(o, "IsVisible") is true
            ? new { label = Find(shell, n + "Text") is { } t ? Program.Get(t, "Text") : null, width = Program.Get(o, "Width"), height = Program.Get(o, "Height") }
            : null;
    }

    /// <summary>Tests: a click on a button, or a choice in a list (by its tag), as a user makes it.</summary>
    internal static void Test(string name, string? tag) {
        if (name == "AxlWindowClose") {
            Program.CloseWindow(); // as the title bar's X
            return;
        }

        if (s_shell != null && name == "AxlInspect" && tag?.Split(',') is [var ix, var iy, var kind] && Find(s_shell, "AxlView") is { } view) {
            Inspect.TestAt(view, double.Parse(ix, CultureInfo.InvariantCulture), double.Parse(iy, CultureInfo.InvariantCulture), kind);
            return;
        }

        if (s_shell == null || Find(s_shell, name) is not { } control) {
            return;
        }

        if (name.StartsWith("AxlHandle") && tag?.Split(',') is [var dx, var dy]) {
            // a drag of the handle by dx,dy window pixels, released
            var (w, h) = Program.ViewSize();
            var scale = Program.Scale > 0 ? Program.Scale : 1;
            Program.KeepWindowSize = true;
            Send(new {
                type = "setCustomSize",
                width = Math.Round(w + double.Parse(dx, CultureInfo.InvariantCulture) / scale),
                height = Math.Round(h + double.Parse(dy, CultureInfo.InvariantCulture) / scale),
            });
        } else if (tag != null && Program.Get(control, "Items") is IEnumerable items) {
            Program.Set(control, "SelectedItem", items.Cast<object>().FirstOrDefault(x => Program.Get(x, "Tag") as string == tag));
        } else if (tag != null) {
            Program.Set(control, "Text", tag);
            ApplyCustomSize();
        } else {
            control.GetType().GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic, null, Type.EmptyTypes, null)?.Invoke(control, null);
        }
    }

    static string Format(double? v) => v is { } d ? Math.Round(d).ToString(CultureInfo.InvariantCulture) : "";

    static void Select(string name, string tag) {
        if (s_shell == null || Find(s_shell, name) is not { } combo || Program.Get(combo, "Items") is not IEnumerable items) {
            return;
        }

        var item = items.Cast<object>().FirstOrDefault(x => Program.Get(x, "Tag") as string == tag);
        if (item != null && !ReferenceEquals(Program.Get(combo, "SelectedItem"), item)) {
            Program.Set(combo, "SelectedItem", item);
        }
    }

    static void SetThemeVariant(object scope, string variant) {
        var type = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Styling.ThemeVariant")).FirstOrDefault(t => t != null);
        var value = type?.GetProperty(variant, BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
        if (value != null) {
            Program.Set(scope, "RequestedThemeVariant", value);
        }
    }

    static void OnClick(string name, Action action) {
        if (s_shell != null && Find(s_shell, name) is { } button) {
            Program.On(button, "Click", _ => {
                if (!s_applying) {
                    action();
                }
            });
        }
    }

    static void OnSelection(string name, Action<string> action) {
        if (s_shell != null && Find(s_shell, name) is { } combo) {
            Program.On(combo, "SelectionChanged", _ => {
                if (!s_applying && Program.Get(combo, "SelectedItem") is { } item && Program.Get(item, "Tag") is string tag) {
                    action(tag);
                }
            });
        }
    }

    static void Send(object message) => Program.Write(new { kind = "command", message });

    static string? Str(JsonElement o, string name) => o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    static double? Num(JsonElement o, string name) => o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
}
