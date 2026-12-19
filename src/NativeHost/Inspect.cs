using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;

namespace AxamlLive.NativeHost;

/// <summary>
/// Select mode and highlights in the native window, as in the preview panel. Paths and trees have the designer hook's
/// format (src/DesignerHook): they start at the root of the previewed XAML (its window, or the loader's window around a
/// view), so the extension maps them to the XAML exactly as it does for the designer. Bounds are relative to the view.
/// </summary>
internal static class Inspect {
    static Assembly? s_base;
    static MethodInfo? s_hitTest;
    static MethodInfo? s_visualParent;
    static MethodInfo? s_translatePoint;
    static PropertyInfo? s_logicalChildren;
    static Type? s_visual;
    static Type? s_styled;
    static Type? s_point;

    /// <summary>The loaded XAML's root type (Window, or the user's Window class) and its content, now in the view.</summary>
    internal static Type? RootType;
    internal static object? Content;
    internal static bool Selecting { get; private set; }
    static string? s_lastHover;

    internal static void Init(Assembly avaloniaBase) {
        s_base = avaloniaBase;
        Type Get(string name) => avaloniaBase.GetType(name, throwOnError: true)!;
        s_visual = Get("Avalonia.Visual");
        s_styled = Get("Avalonia.StyledElement");
        s_point = Get("Avalonia.Point");
        var inputElement = Get("Avalonia.Input.IInputElement");
        s_hitTest = Get("Avalonia.Input.InputExtensions").GetMethods(BindingFlags.Public | BindingFlags.Static)
            .First(m => m.Name == "InputHitTest" && m.GetParameters().Length == 2 && m.GetParameters()[0].ParameterType == inputElement && m.GetParameters()[1].ParameterType == s_point);
        s_visualParent = Get("Avalonia.VisualTree.VisualExtensions").GetMethods(BindingFlags.Public | BindingFlags.Static)
            .First(m => m.Name == "GetVisualParent" && !m.IsGenericMethod && m.GetParameters().Length == 1);
        s_translatePoint = Get("Avalonia.VisualExtensions").GetMethods(BindingFlags.Public | BindingFlags.Static)
            .First(m => m.Name == "TranslatePoint" && m.GetParameters().Length == 3);
        s_logicalChildren = Get("Avalonia.LogicalTree.ILogical").GetProperty("LogicalChildren");
    }

    /// <summary>
    /// Pointer input to the view in select mode: hover highlights, a click selects in the editor; the app sees none of
    /// it (handled before it, on the way down).
    /// </summary>
    internal static void Wire(object view, object window) {
        var inputElement = s_base!.GetType("Avalonia.Input.InputElement", throwOnError: true)!;
        var strategies = s_base.GetType("Avalonia.Interactivity.RoutingStrategies", throwOnError: true)!;
        foreach (var (field, kind) in new[] { ("PointerMovedEvent", "hover"), ("PointerPressedEvent", "select"), ("PointerReleasedEvent", ""), ("PointerExitedEvent", "exit") }) {
            var routed = inputElement.GetField(field, BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
            if (routed == null) {
                continue;
            }

            Program.AddHandler(view, routed, Enum.Parse(strategies, "Tunnel"), e => {
                if (!Selecting || e == null) {
                    return;
                }

                if (kind == "exit") {
                    s_lastHover = null;
                    Highlight.Hide("AxlHover");
                    return;
                }

                Program.Set(e, "Handled", true);
                if (kind == "") {
                    return;
                }

                var position = e.GetType().GetMethods().First(m => m.Name == "GetPosition" && m.GetParameters().Length == 1).Invoke(e, new[] { view });
                var hit = s_hitTest!.Invoke(null, new[] { view, position });
                var path = Path(hit, view);
                var json = System.Text.Json.JsonSerializer.Serialize(path);
                if (kind == "hover" && json == s_lastHover) {
                    return;
                }

                if (kind == "hover") {
                    s_lastHover = json;
                }

                Program.Write(new { kind = "inspect", report = kind, path });
            });
        }

        // Esc ends select mode, as in VS Code
        Program.On(window, "KeyDown", e => {
            if (Selecting && e != null && Program.Get(e, "Key")?.ToString() == "Escape") {
                SetSelecting(false);
            }
        });
    }

    /// <summary>Tests: the pointer at view coordinates x,y in select mode (hover, or a click: select).</summary>
    internal static void TestAt(object view, double x, double y, string kind) {
        var position = Activator.CreateInstance(s_point!, x, y);
        var hit = s_hitTest!.Invoke(null, new[] { view, position });
        Program.Write(new { kind = "inspect", report = kind, path = Path(hit, view) });
    }

    internal static void SetSelecting(bool on) {
        Selecting = on;
        s_lastHover = null;
        if (!on) {
            Highlight.Hide("AxlHover");
        }

        Toolbar.Apply();
    }

    /// <summary>The path from the root to the control of the user's XAML under the pointer (not template parts).</summary>
    static List<Dictionary<string, object?>> Path(object? hit, object view) {
        var element = hit;
        while (element != null && s_styled!.IsInstanceOfType(element) && Program.Get(element, "TemplatedParent") != null) {
            element = s_visualParent!.Invoke(null, new[] { element });
        }

        var chain = new List<object>();
        for (var e = element; e != null; e = Program.Get(e, "Parent")) {
            chain.Insert(0, e);
            if (ReferenceEquals(e, Content)) {
                break;
            }
        }

        var path = new List<Dictionary<string, object?>> { RootStep(view) };
        if (chain.Count == 0 || !ReferenceEquals(chain[0], Content)) {
            return path; // the view's background: the root
        }

        object parent = Content!;
        for (int i = 0; i < chain.Count; i++) {
            var e = chain[i];
            var step = Step(e, i == 0 ? 0 : IndexIn(chain[i - 1], e));
            Bounds(step, e, view);
            path.Add(step);
            parent = e;
        }

        return path;
    }

    static Dictionary<string, object?> RootStep(object view) {
        var type = RootType ?? typeof(object);
        var step = new Dictionary<string, object?> { ["type"] = Name(type), ["fullType"] = type.FullName, ["index"] = 0, ["x"] = 0.0, ["y"] = 0.0 };
        var size = Program.ViewSize();
        step["width"] = size.width;
        step["height"] = size.height;
        return step;
    }

    static Dictionary<string, object?> Step(object e, int index) =>
        new() { ["type"] = Name(e.GetType()), ["fullType"] = e.GetType().FullName, ["index"] = index };

    static string Name(Type t) {
        var name = t.Name;
        var tick = name.IndexOf('`');
        return tick >= 0 ? name.Substring(0, tick) : name;
    }

    /// <summary>Its index among the logical children of its parent that have its type.</summary>
    static int IndexIn(object parent, object child) {
        int index = 0;
        if (s_logicalChildren!.GetValue(parent) is IEnumerable siblings) {
            foreach (var s in siblings) {
                if (ReferenceEquals(s, child)) {
                    break;
                }

                if (s?.GetType() == child.GetType()) {
                    index++;
                }
            }
        }

        return index;
    }

    static void Bounds(Dictionary<string, object?> step, object element, object view) {
        if (!s_visual!.IsInstanceOfType(element)) {
            return;
        }

        var origin = s_translatePoint!.Invoke(null, new[] { element, Activator.CreateInstance(s_point!, 0.0, 0.0), view });
        var bounds = Program.Get(element, "Bounds");
        if (origin == null || bounds == null) {
            return;
        }

        double D(object o, string p) => Convert.ToDouble(o.GetType().GetProperty(p)!.GetValue(o), CultureInfo.InvariantCulture);
        step["x"] = D(origin, "X");
        step["y"] = D(origin, "Y");
        step["width"] = D(bounds, "Width");
        step["height"] = D(bounds, "Height");
    }

    /// <summary>The view's elements with bounds (the cursor highlight finds the element at the editor's cursor in it).</summary>
    internal static Dictionary<string, object?>? Tree(object view) {
        if (Content == null) {
            return null;
        }

        var root = RootStep(view);
        int count = 0;
        root["children"] = new List<object> { Node(Content, 0, view, ref count) };
        return root;
    }

    static Dictionary<string, object?> Node(object element, int index, object view, ref int count) {
        count++;
        var node = Step(element, index);
        if (Program.Get(element, "IsEffectivelyVisible") is bool visible && !visible) {
            node["hidden"] = true;
        }

        Bounds(node, element, view);
        if (s_logicalChildren!.GetValue(element) is IEnumerable children) {
            var list = new List<object>();
            var perType = new Dictionary<Type, int>();
            foreach (var child in children) {
                if (child == null || count >= 5000) {
                    continue;
                }

                perType.TryGetValue(child.GetType(), out var i);
                perType[child.GetType()] = i + 1;
                list.Add(Node(child, i, view, ref count));
            }

            if (list.Count > 0) {
                node["children"] = list;
            }
        }

        return node;
    }
}

/// <summary>The outlines over the view: the element under the pointer in select mode, and the one at the editor's cursor.</summary>
internal static class Highlight {
    static object? s_shell;

    internal static void Init(object shell) => s_shell = shell;

    /// <summary>Shows the outline <paramref name="name"/> (AxlHover or AxlCursor) at view coordinates, with its label.</summary>
    internal static void Show(string name, double x, double y, double width, double height, string? label, bool selected) {
        if (s_shell == null || Toolbar.Find(s_shell, name) is not { } box) {
            return;
        }

        Program.Set(box, "Width", Math.Max(1, width));
        Program.Set(box, "Height", Math.Max(1, height));
        SetPosition(box, x, y);
        Program.Set(box, "IsVisible", true);
        if (Toolbar.Find(s_shell, name + "Label") is { } tag && Toolbar.Find(s_shell, name + "Text") is { } text) {
            Program.Set(text, "Text", label ?? "");
            // above the element, or inside it at the top of the view
            SetPosition(tag, x, y >= 18 ? y - 18 : y);
            Program.Set(tag, "IsVisible", !string.IsNullOrEmpty(label));
        }

        if (selected && Toolbar.Find(s_shell, name + "Rect") is { } rect) {
            Program.Set(rect, "StrokeThickness", 2.0);
        } else if (Toolbar.Find(s_shell, name + "Rect") is { } r) {
            Program.Set(r, "StrokeThickness", 1.0);
        }
    }

    internal static void Hide(string name) {
        if (s_shell == null) {
            return;
        }

        foreach (var n in new[] { name, name + "Label" }) {
            if (Toolbar.Find(s_shell, n) is { } c) {
                Program.Set(c, "IsVisible", false);
            }
        }
    }

    static void SetPosition(object element, double x, double y) {
        var canvas = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Controls.Canvas")).FirstOrDefault(t => t != null);
        canvas?.GetMethod("SetLeft")?.Invoke(null, new[] { element, (object)x });
        canvas?.GetMethod("SetTop")?.Invoke(null, new[] { element, (object)y });
    }
}
