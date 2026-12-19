using System;
using System.Collections;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Threading;

namespace AxamlLive.NativeHost;

/// <summary>
/// The native preview window: the previewed view in a real Avalonia window of the app's own platform (GPU rendering,
/// native animations and input), next to VS Code. Started like the Avalonia designer:
///   dotnet exec --runtimeconfig app.runtimeconfig.json --depsfile app.deps.json AxamlLive.NativeHost.dll app.dll designerHost.dll
/// The designer host (Avalonia.Designer.HostApp.dll of the app's Avalonia package) holds the runtime XAML compiler.
/// Requests arrive as JSON lines on stdin: {"type":"update","xaml":...,"assemblyPath":...,"projectPath":...,"title":...}
/// and {"type":"close"}. Answers are written as "AXAML_NATIVE {json}" lines: ready, result (with the error, if any),
/// closed (the user closed the window).
/// </summary>
public static class Program {
    static Assembly? s_avaloniaBase;
    static Assembly? s_controls;
    static object? s_window;
    static string? s_lastKey;

    public static int Main(string[] args) {
        if (args.Length < 2) {
            Console.Error.WriteLine("usage: AxamlLive.NativeHost <app assembly> <Avalonia.Designer.HostApp.dll>");
            return 2;
        }

        try {
            var app = Assembly.LoadFrom(args[0]);
            var build = FindBuildAvaloniaApp(app)
                ?? throw new InvalidOperationException("No static BuildAvaloniaApp() method found in " + app.GetName().Name);
            var builder = build.Invoke(null, null)!;
            // the designer's own setup: design-mode behavior (Design.* properties, design data) in a normal app
            builder.GetType().GetMethod("SetupWithoutStarting", Type.EmptyTypes)!.Invoke(builder, null);
            s_avaloniaBase = AppDomain.CurrentDomain.GetAssemblies().First(a => a.GetName().Name == "Avalonia.Base");
            s_controls = AppDomain.CurrentDomain.GetAssemblies().First(a => a.GetName().Name == "Avalonia.Controls");
            SetDesignMode();
            RegisterRuntimeXamlLoader(args[1]);
        } catch (Exception e) {
            Write(new { kind = "error", message = Inner(e).Message });
            return 1;
        }

        var dispatcherType = s_avaloniaBase.GetType("Avalonia.Threading.Dispatcher", throwOnError: true)!;
        var ui = dispatcherType.GetProperty("UIThread", BindingFlags.Public | BindingFlags.Static)!.GetValue(null)!;
        s_ui = ui;
        s_post = dispatcherType.GetMethods(BindingFlags.Public | BindingFlags.Instance)
            .First(m => m.Name == "Post" && m.GetParameters().Length >= 1 && m.GetParameters()[0].ParameterType == typeof(Action));

        var exit = new CancellationTokenSource();
        s_exit = exit;
        new Thread(() => {
            // requests are UTF-8 (Console.In would decode them with the console's code page: "·" and "×" garbled)
            using var input = new System.IO.StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string? line;
            while ((line = input.ReadLine()) != null) {
                var request = line;
                if (request.StartsWith("{\"type\":\"update\"", StringComparison.Ordinal)) {
                    // only the newest edit is loaded: typing fast does not queue a load per keystroke
                    lock (s_lock) {
                        s_nextUpdate = request;
                        if (s_updatePosted) {
                            continue;
                        }

                        s_updatePosted = true;
                    }

                    Post(RunUpdate);
                } else {
                    Post(() => Handle(request, exit));
                }
            }
            Post(() => exit.Cancel()); // VS Code is gone
        }) { IsBackground = true, Name = "AXAML Live native preview requests" }.Start();

        Write(new { kind = "ready" });
        dispatcherType.GetMethod("MainLoop", new[] { typeof(CancellationToken) })!.Invoke(ui, new object[] { exit.Token });
        return 0;
    }

    static MethodInfo? FindBuildAvaloniaApp(Assembly app) {
        static bool IsBuild(MethodInfo m) => m.Name == "BuildAvaloniaApp" && m.GetParameters().Length == 0 && m.ReturnType.Name == "AppBuilder";
        const BindingFlags flags = BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic;
        var entry = app.EntryPoint?.DeclaringType?.GetMethods(flags).FirstOrDefault(IsBuild);
        if (entry != null) {
            return entry;
        }

        Type[] types;
        try {
            types = app.GetTypes();
        } catch (ReflectionTypeLoadException e) {
            types = e.Types.Where(t => t != null).ToArray()!;
        }

        return types.SelectMany(t => t.GetMethods(flags)).FirstOrDefault(IsBuild);
    }

    /// <summary>What the designer's Main does: AvaloniaLocator.CurrentMutable.Bind&lt;IRuntimeXamlLoader&gt;().ToConstant(new DesignXamlLoader()).</summary>
    static void RegisterRuntimeXamlLoader(string designerHostPath) {
        var host = Assembly.LoadFrom(designerHostPath);
        var loaderType = host.GetType("Avalonia.Designer.HostApp.DesignXamlLoader", throwOnError: true)!;
        var loader = Activator.CreateInstance(loaderType, nonPublic: true)!;
        var markup = AppDomain.CurrentDomain.GetAssemblies().FirstOrDefault(a => a.GetName().Name == "Avalonia.Markup.Xaml")
            ?? Assembly.Load("Avalonia.Markup.Xaml");
        var contract = markup.GetType("Avalonia.Markup.Xaml.AvaloniaXamlLoader+IRuntimeXamlLoader", throwOnError: true)!;
        var locatorType = s_avaloniaBase!.GetType("Avalonia.AvaloniaLocator", throwOnError: true)!;
        var locator = locatorType.GetProperty("CurrentMutable", BindingFlags.Public | BindingFlags.Static)!.GetValue(null)!;
        var helper = locatorType.GetMethod("Bind")!.MakeGenericMethod(contract).Invoke(locator, null)!;
        helper.GetType().GetMethod("ToConstant")!.MakeGenericMethod(loaderType).Invoke(helper, new[] { loader });
    }

    static void SetDesignMode() {
        var design = s_controls!.GetType("Avalonia.Controls.Design");
        var prop = design?.GetProperty("IsDesignMode", BindingFlags.Public | BindingFlags.Static);
        prop?.GetSetMethod(nonPublic: true)?.Invoke(null, new object[] { true });
    }

    static void Handle(string line, CancellationTokenSource exit) {
        try {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            var type = root.GetProperty("type").GetString();
            if (type == "close") {
                s_exiting = true;
                exit.Cancel();
                return;
            }

            if (type == "show" || type == "hide") {
                SetVisible(type == "show");
                PostState();
                return;
            }

            if (type == "update") {
                Update(
                    root.GetProperty("xaml").GetString()!,
                    root.GetProperty("assemblyPath").GetString()!,
                    root.TryGetProperty("projectPath", out var p) ? p.GetString() : null,
                    root.TryGetProperty("title", out var t) ? t.GetString() : null,
                    root.TryGetProperty("key", out var k) ? k.GetString() : null,
                    !root.TryGetProperty("topmost", out var top) || top.GetBoolean());
            } else if (type == "topmost") {
                SetTopmost(root.GetProperty("value").GetBoolean());
            } else if (type == "shell") {
                s_shellXaml = root.GetProperty("xaml").GetString();
                // started ahead (hidden): the window and its toolbar are made now, so showing it later is at once
                if (s_window == null && root.TryGetProperty("assemblyPath", out var shellAssembly) && shellAssembly.GetString() is { } a) {
                    CreateWindow(a);
                }
            } else if (type == "options") {
                Toolbar.SetOptions(root);
                PostState();
            } else if (type == "tree") {
                // the view's elements with bounds, in the designer hook's format (the editor cursor's highlight)
                var id = root.GetProperty("id").GetString();
                Write(new { kind = "tree", id, root = s_view == null ? null : Inspect.Tree(s_view) });
            } else if (type == "highlight") {
                var which = root.GetProperty("which").GetString() == "cursor" ? "AxlCursor" : "AxlHover";
                if (root.TryGetProperty("rect", out var rect) && rect.ValueKind == JsonValueKind.Object) {
                    Highlight.Show(which, rect.GetProperty("x").GetDouble(), rect.GetProperty("y").GetDouble(), rect.GetProperty("width").GetDouble(),
                        rect.GetProperty("height").GetDouble(), rect.TryGetProperty("label", out var l) ? l.GetString() : null,
                        rect.TryGetProperty("selected", out var sel) && sel.ValueKind == JsonValueKind.True);
                } else {
                    Highlight.Hide(which);
                }

                PostState();
            } else if (type == "test") {
                // tests: use the toolbar as a user would (a click, a choice in a list), then report the window
                Toolbar.Test(root.GetProperty("name").GetString()!, root.TryGetProperty("tag", out var tag) ? tag.GetString() : null);
                PostState();
            }
        } catch (Exception e) {
            Write(new { kind = "result", error = Inner(e).Message });
        }
    }

    /// <summary>
    /// Shows the XAML in the host's own window: a toolbar (the preview's settings, shared with the panel in VS Code) and
    /// the view under it. The designer's loader creates its windows in designer mode, which on Windows makes them
    /// embedded child windows (no frame, hard to move): the host shows a window of its own and moves each loaded view
    /// into it. <paramref name="key"/> names the file. A new file, or a new design size, fits the window to the view;
    /// an edit keeps the size the user gave the window. The window never takes the focus from VS Code.
    /// </summary>
    static void Update(string xaml, string assemblyPath, string? projectPath, string? title, string? key, bool topmost) {
        object loaded;
        try {
            loaded = LoadWindow(xaml, assemblyPath, projectPath);
        } catch (Exception e) {
            var inner = Inner(e);
            Write(new { kind = "result", error = inner.Message, exceptionType = inner.GetType().FullName, line = LineOf(inner), column = ColumnOf(inner) });
            return;
        }

        var fresh = s_window == null;
        if (fresh) {
            CreateWindow(assemblyPath);
        }

        var window = s_window!;
        var view = s_view!;
        // the view, and what its root window carried (a Window root: styles, resources, background, data)
        var content = Get(loaded, "Content");
        Set(loaded, "Content", null);
        MoveStyles(loaded, window);
        Set(view, "DataContext", Get(loaded, "DataContext"));
        // names ({Binding #Name...}, x:Name lookups) resolve in the loaded root's name scope, not the toolbar's
        SetNameScope(view, loaded);
        CopyLocal(loaded, s_viewBack!, "Background");
        CopyLocal(loaded, s_viewBack!, "Foreground");
        Set(view, "Content", content);
        Inspect.RootType = loaded.GetType();
        Inspect.Content = content;
        Highlight.Hide("AxlHover");
        Highlight.Hide("AxlCursor"); // VS Code sends it again for the new view
        try {
            loaded.GetType().GetMethod("Close", Type.EmptyTypes)?.Invoke(loaded, null);
        } catch {
            // never shown
        }

        if (title != null) {
            Set(window, "Title", title);
        }

        Set(window, "Topmost", topmost);
        // the design size: the loader gives its window the view's size (d:DesignWidth/Height, a device, a custom size)
        var designWidth = Get(loaded, "Width") is double w && !double.IsNaN(w) ? w : double.NaN;
        var designHeight = Get(loaded, "Height") is double h && !double.IsNaN(h) ? h : double.NaN;
        var sizeChanged = designWidth != s_designWidth || designHeight != s_designHeight;
        var refit = fresh || key != s_lastKey || (sizeChanged && !KeepWindowSize);
        if (sizeChanged) {
            KeepWindowSize = false;
        }

        s_lastKey = key;
        s_designWidth = designWidth;
        s_designHeight = designHeight;
        if (!s_visible) {
            // hidden (started ahead, or closed by the user): no view in it, so its animations do not run
            s_stash = content;
            Set(view, "Content", null);
            s_refitPending |= refit;
            Write(new { kind = "result", window = Describe(window) });
            return;
        }

        s_stash = null;
        if (!s_shown) {
            refit |= s_refitPending || !s_everShown;
            s_refitPending = false;
        }

        Layout(refit);
        if (!refit) {
            PostBackground(() => Write(new { kind = "layout", window = s_window == null ? null : Describe(s_window) }));
        }

        if (!s_shown) {
            ShowWindow();
        }

        Write(new { kind = "result", window = Describe(window) });
    }

    static CancellationTokenSource? s_exit;
    static string? s_nextUpdate;
    static bool s_updatePosted;
    /// <summary>An edit not loaded yet while the window is hidden (loaded when edits pause, or when it shows).</summary>
    static string? s_deferred;
    static int s_deferGeneration;
    static Timer? s_deferTimer;

    static void RunUpdate() {
        string? line;
        lock (s_lock) {
            line = s_nextUpdate;
            s_nextUpdate = null;
            s_updatePosted = false;
        }

        if (line == null) {
            return;
        }

        if (!s_visible && s_window != null) {
            // hidden: the panel shows the edits; this window catches up once they pause (ready to show at once)
            s_deferred = line;
            var generation = ++s_deferGeneration;
            s_deferTimer?.Dispose();
            s_deferTimer = new Timer(_ => PostBackground(() => {
                if (generation == s_deferGeneration && s_deferred != null && !s_visible) {
                    var deferred = s_deferred;
                    s_deferred = null;
                    Handle(deferred, s_exit!);
                }
            }), null, 1000, Timeout.Infinite);
            return;
        }

        Handle(line, s_exit!);
    }

    static bool s_visible;
    static bool s_shown;
    static bool s_exiting;
    static bool s_refitPending;
    static object? s_stash;

    /// <summary>The extension shows the window, or hides it (the preview is back in VS Code; the host stays ready).</summary>
    static void SetVisible(bool visible) {
        s_visible = visible;
        var window = s_window;
        if (window == null || s_view == null) {
            return;
        }

        if (visible) {
            if (s_deferred != null) {
                // an edit made while hidden: loaded now (on success it shows the window with it)
                var deferred = s_deferred;
                s_deferred = null;
                s_deferGeneration++;
                Handle(deferred, s_exit!);
                if (s_shown) {
                    return;
                }
            }

            if (s_stash != null) {
                Set(s_view, "Content", s_stash);
                s_stash = null;
            }

            if (!s_shown) {
                var refit = s_refitPending || !s_everShown;
                s_refitPending = false;
                Layout(refit);
                ShowWindow();
            }
        } else if (s_shown) {
            s_stash = Get(s_view, "Content");
            Set(s_view, "Content", null);
            window.GetType().GetMethod("Hide", Type.EmptyTypes)?.Invoke(window, null);
            s_shown = false;
            Highlight.Hide("AxlHover");
            Highlight.Hide("AxlCursor");
        }
    }

    static bool s_everShown;

    internal static void CloseWindow() => s_window?.GetType().GetMethod("Close", Type.EmptyTypes)?.Invoke(s_window, null);

    static void ShowWindow() {
        var window = s_window!;
        if (!s_everShown) {
            Subscribe(window);
        }

        window.GetType().GetMethod("Show", Type.EmptyTypes)!.Invoke(window, null);
        s_shown = true;
        s_everShown = true;
        FrameTheme();
    }

    internal static bool Dark = true;

    /// <summary>
    /// The title bar in VS Code's light or dark theme (as the toolbar), set on the native window only: the view keeps
    /// the app's theme. Windows: the DWM dark-mode attribute, set again when Avalonia sets its own (on a theme change).
    /// </summary>
    internal static void FrameTheme() {
        var window = s_window;
        if (window == null || !OperatingSystem.IsWindows()) {
            return;
        }

        if (!s_frameHooked) {
            s_frameHooked = true;
            On(window, "ActualThemeVariantChanged", _ => PostBackground(FrameTheme));
            On(window, "Opened", _ => FrameTheme());
        }

        var handle = window.GetType().GetMethod("TryGetPlatformHandle", Type.EmptyTypes)?.Invoke(window, null);
        if (handle == null || Get(handle, "Handle") is not IntPtr hwnd || hwnd == IntPtr.Zero) {
            return;
        }

        var on = Dark ? 1 : 0;
        // 20: Windows 10 20H1 and later; 19 before
        if (DwmSetWindowAttribute(hwnd, 20, ref on, sizeof(int)) != 0) {
            DwmSetWindowAttribute(hwnd, 19, ref on, sizeof(int));
        }

        // Windows 10 repaints the frame only when asked
        SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);
    }

    static bool s_frameHooked;

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

    static object LoadWindow(string xaml, string assemblyPath, string? projectPath) {
        var loader = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.DesignerSupport.DesignWindowLoader")).FirstOrDefault(t => t != null)
            ?? Assembly.Load("Avalonia.DesignerSupport").GetType("Avalonia.DesignerSupport.DesignWindowLoader", throwOnError: true)!;
        var load = loader.GetMethod("LoadDesignerWindow", new[] { typeof(string), typeof(string), typeof(string) })!;
        return load.Invoke(null, new object?[] { xaml, assemblyPath, projectPath ?? "" })!;
    }

    static object? s_view;
    static object? s_viewBack;
    static object? s_zoomHost;
    static object? s_scroller;
    static double s_designWidth = double.NaN;
    static double s_designHeight = double.NaN;

    /// <summary>The window: a normal, resizable one of the app's platform, with the toolbar (the shell) and the view.</summary>
    static void CreateWindow(string assemblyPath) {
        var window = Activator.CreateInstance(s_controls!.GetType("Avalonia.Controls.Window", throwOnError: true)!)!;
        Set(window, "ShowActivated", false);
        Set(window, "ShowInTaskbar", true);
        SetFrame(window);
        object shell;
        if (s_shellXaml != null) {
            var shellWindow = LoadWindow(s_shellXaml, assemblyPath, null);
            shell = Get(shellWindow, "Content")!;
            Set(shellWindow, "Content", null);
            Set(window, "Content", shell);
            Toolbar.Wire(shell);
            Highlight.Init(shell);
            s_view = Toolbar.Find(shell, "AxlView");
            s_viewBack = Toolbar.Find(shell, "AxlViewBack");
            s_zoomHost = Toolbar.Find(shell, "AxlZoomHost");
            s_scroller = Toolbar.Find(shell, "AxlScroller");
        }

        if (s_view == null) {
            // no shell (an older extension): the view fills the window
            s_view = Activator.CreateInstance(s_controls!.GetType("Avalonia.Controls.ContentControl", throwOnError: true)!)!;
            s_viewBack = s_view;
            Set(window, "Content", s_view);
        }

        s_window = window;
        if (s_avaloniaBase != null) {
            Inspect.Init(s_avaloniaBase);
            Inspect.Wire(s_view, window);
        }

        if (s_shellXaml != null && Get(window, "Content") is { } shellContent) {
            Rulers.Init(shellContent, s_view);
        }

        Toolbar.Apply();
    }

    /// <summary>
    /// Sizes the view as the designer does: at its design size (a device or custom size), centered on the canvas,
    /// scaled by the zoom; the window shows more or less of the canvas. With <paramref name="refit"/> the window fits
    /// the view and the toolbar.
    /// </summary>
    internal static void Layout(bool refit) {
        var window = s_window;
        if (window == null || s_view == null) {
            return;
        }

        Set(s_view, "Width", s_designWidth);
        Set(s_view, "Height", s_designHeight);
        if (s_zoomHost != null) {
            Scale = Toolbar.FitZoom ? FitScale() : Toolbar.Zoom;
            var transform = Activator.CreateInstance(s_avaloniaBase!.GetType("Avalonia.Media.ScaleTransform", throwOnError: true)!, Scale, Scale);
            Set(s_zoomHost, "LayoutTransform", transform);
        }

        if (!refit) {
            return;
        }

        // fit the window around the toolbar and the view, then the user sizes it (SizeToContent would undo a drag)
        SetEnum(window, "SizeToContent", "WidthAndHeight");
        PostBackground(() => {
            if (s_window != window) {
                return;
            }

            var size = Get(window, "ClientSize");
            SetEnum(window, "SizeToContent", "Manual");
            if (size != null) {
                Set(window, "Width", size.GetType().GetProperty("Width")!.GetValue(size));
                Set(window, "Height", size.GetType().GetProperty("Height")!.GetValue(size));
            }

            Write(new { kind = "layout", window = Describe(window) });
        });
    }

    /// <summary>The scale the view is shown at (the zoom, or Fit's).</summary>
    internal static double Scale { get; private set; } = 1;

    /// <summary>The view was resized by its handles: the window keeps its size for the new design size.</summary>
    internal static bool KeepWindowSize;

    /// <summary>Shows the view at a size while a handle is dragged (the extension sets it on release).</summary>
    internal static void PreviewSize(double width, double height) {
        if (s_view != null) {
            Set(s_view, "Width", width);
            Set(s_view, "Height", height);
        }
    }

    internal static (double width, double height) ViewSize() {
        var bounds = s_view == null ? null : Get(s_view, "Bounds");
        double D(string n) => bounds?.GetType().GetProperty(n)?.GetValue(bounds) is double d ? d : 0;
        return (D("Width"), D("Height"));
    }

    /// <summary>Zoom "Fit": the view's design size scaled into the space under the toolbar.</summary>
    static double FitScale() {
        if (s_scroller == null || double.IsNaN(s_designWidth) || double.IsNaN(s_designHeight) || Get(s_scroller, "Bounds") is not { } bounds) {
            return 1;
        }

        var w = (double)bounds.GetType().GetProperty("Width")!.GetValue(bounds)!;
        var h = (double)bounds.GetType().GetProperty("Height")!.GetValue(bounds)!;
        return w > 0 && h > 0 ? Math.Max(0.05, Math.Min(w / s_designWidth, h / s_designHeight)) : 1;
    }

    /// <summary>Window-level styles and resources of a Window root, so its view looks as in the app.</summary>
    static Type? s_nameScope;

    static void SetNameScope(object view, object loaded) {
        s_nameScope ??= AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Controls.NameScope")).FirstOrDefault(t => t != null);
        var get = s_nameScope?.GetMethods(BindingFlags.Public | BindingFlags.Static).FirstOrDefault(m => m.Name == "GetNameScope" && m.GetParameters().Length == 1);
        var set = s_nameScope?.GetMethods(BindingFlags.Public | BindingFlags.Static).FirstOrDefault(m => m.Name == "SetNameScope" && m.GetParameters().Length == 2);
        if (get == null || set == null) {
            return;
        }

        var scope = get.Invoke(null, new[] { loaded }) ?? Activator.CreateInstance(s_nameScope!);
        set.Invoke(null, new[] { view, scope });
    }

    static void MoveStyles(object from, object to) {
        // Styles is an IList<IStyle> (not a non-generic IList): through its own Clear and Add
        if (Get(from, "Styles") is IEnumerable styles && Get(to, "Styles") is { } target) {
            var clear = target.GetType().GetMethod("Clear", Type.EmptyTypes)!;
            var add = target.GetType().GetMethods().First(m => m.Name == "Add" && m.GetParameters().Length == 1);
            clear.Invoke(target, null);
            var items = styles.Cast<object>().ToList();
            styles.GetType().GetMethod("Clear", Type.EmptyTypes)!.Invoke(styles, null);
            foreach (var style in items) {
                add.Invoke(target, new[] { style });
            }
        }

        if (Get(from, "Resources") is { } resources) {
            Set(from, "Resources", Activator.CreateInstance(resources.GetType()));
            Set(to, "Resources", resources);
        }
    }

    /// <summary>A property set on the loaded root itself (not by a style), or cleared when it is not.</summary>
    static void CopyLocal(object from, object to, string name) {
        var field = FindField(from.GetType(), name + "Property");
        var toField = FindField(to.GetType(), name + "Property");
        if (field?.GetValue(null) is not { } property || toField?.GetValue(null) is not { } toProperty) {
            return;
        }

        var isSet = from.GetType().GetMethods().FirstOrDefault(m => m.Name == "IsSet" && m.GetParameters().Length == 1 && !m.IsGenericMethod);
        if (isSet != null && (bool)isSet.Invoke(from, new[] { property })!) {
            var getValue = from.GetType().GetMethods().First(m => m.Name == "GetValue" && m.GetParameters().Length == 1 && !m.IsGenericMethod && m.GetParameters()[0].ParameterType.Name == "AvaloniaProperty");
            var setValue = to.GetType().GetMethods().First(m => m.Name == "SetValue" && m.GetParameters().Length == 3 && !m.IsGenericMethod && m.GetParameters()[0].ParameterType.Name == "AvaloniaProperty");
            setValue.Invoke(to, new[] { toProperty, getValue.Invoke(from, new[] { property }), setValue.GetParameters()[2].DefaultValue ?? Enum.ToObject(setValue.GetParameters()[2].ParameterType, 0) });
        } else {
            to.GetType().GetMethods().FirstOrDefault(m => m.Name == "ClearValue" && m.GetParameters().Length == 1 && !m.IsGenericMethod && m.GetParameters()[0].ParameterType.Name == "AvaloniaProperty")
                ?.Invoke(to, new[] { toProperty });
        }
    }

    static FieldInfo? FindField(Type? type, string name) {
        for (; type != null; type = type.BaseType) {
            var f = type.GetField(name, BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly);
            if (f != null) {
                return f;
            }
        }

        return null;
    }

    static string? s_shellXaml;

    /// <summary>The window as shown (tests): its frame, whether the user can resize it, how it is sized.</summary>
    static object Describe(object window) => new {
        shown = s_shown,
        decorations = (Get(window, "WindowDecorations") ?? Get(window, "SystemDecorations"))?.ToString(),
        canResize = Get(window, "CanResize"),
        sizeToContent = Get(window, "SizeToContent")?.ToString(),
        width = Get(window, "Width"),
        height = Get(window, "Height"),
        view = s_view == null ? null : Size(Get(s_view, "Bounds")),
        toolbar = Toolbar.State(),
    };

    static object? Size(object? rect) => rect == null ? null : new {
        width = rect.GetType().GetProperty("Width")!.GetValue(rect),
        height = rect.GetType().GetProperty("Height")!.GetValue(rect),
    };

    /// <summary>A normal window: title bar and border, resizable (Avalonia 12: WindowDecorations, 11: SystemDecorations).</summary>
    static void SetFrame(object window) {
        if (!SetEnum(window, "WindowDecorations", "Full")) {
            SetEnum(window, "SystemDecorations", "Full");
        }

        Set(window, "ExtendClientAreaToDecorationsHint", false);
        Set(window, "CanResize", true);
    }

    internal static bool SetEnum(object target, string property, string value) {
        var p = target.GetType().GetProperty(property);
        if (p?.SetMethod == null || !p.SetMethod.IsPublic || !p.PropertyType.IsEnum || !Enum.IsDefined(p.PropertyType, value)) {
            return false;
        }

        p.SetValue(target, Enum.Parse(p.PropertyType, value));
        return true;
    }

    internal static object? Get(object target, string property) => target.GetType().GetProperty(property)?.GetValue(target);

    internal static void Set(object target, string property, object? value) {
        var p = target.GetType().GetProperty(property);
        if (p?.SetMethod != null && p.SetMethod.IsPublic) {
            p.SetValue(target, value);
        }
    }

    /// <summary>Keep the window above VS Code (on by default: the editor has the focus while you type).</summary>
    static void SetTopmost(bool topmost) {
        if (s_window != null) {
            Set(s_window, "Topmost", topmost);
        }
    }

    /// <summary>Handles an event of an Avalonia object found by reflection; the handler gets the event's arguments.</summary>
    internal static void On(object target, string eventName, Action<object?> handler) {
        var e = target.GetType().GetEvent(eventName);
        if (e?.EventHandlerType == null) {
            return;
        }

        var relay = new Relay(handler);
        e.AddEventHandler(target, Delegate.CreateDelegate(e.EventHandlerType, relay, typeof(Relay).GetMethod(nameof(Relay.On))!));
    }

    /// <summary>A routed event handler (also for handled events), e.g. on the way down (Tunnel) before the app's controls.</summary>
    /// <summary>The window as it is now, after layout (tests); unlike "layout", not a change of the view's layout.</summary>
    static void PostState() => PostBackground(() => Write(new { kind = "state", window = s_window == null ? null : Describe(s_window) }));

    internal static object? ParseBrush(string color) {
        var brush = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Avalonia.Media.Brush")).First(t => t != null)!;
        return brush.GetMethod("Parse", BindingFlags.Public | BindingFlags.Static, null, new[] { typeof(string) }, null)?.Invoke(null, new object[] { color });
    }

    internal static void AddHandler(object target, object routedEvent, object strategies, Action<object?> handler) {
        var argsType = (Type)routedEvent.GetType().GetProperty("EventArgsType")!.GetValue(routedEvent)!;
        var delegateType = typeof(EventHandler<>).MakeGenericType(argsType);
        var relay = new Relay(handler);
        var d = Delegate.CreateDelegate(delegateType, relay, typeof(Relay).GetMethod(nameof(Relay.On))!);
        var add = target.GetType().GetMethods().First(m => m.Name == "AddHandler" && !m.IsGenericMethod && m.GetParameters().Length == 4
            && m.GetParameters()[1].ParameterType == typeof(Delegate));
        add.Invoke(target, new[] { routedEvent, d, strategies, true });
    }

    sealed class Relay {
        readonly Action<object?> _handler;

        public Relay(Action<object?> handler) => _handler = handler;

        // (object, EventArgs) binds to any EventHandler<TArgs>: its arguments are EventArgs
        public void On(object? sender, EventArgs args) => _handler(args);
    }

    static object? s_ui;
    static MethodInfo? s_post;

    static void Post(Action action) => PostAt(action, null);

    /// <summary>After layout and rendering (DispatcherPriority.Background).</summary>
    internal static void PostBackground(Action action) => PostAt(action, "Background");

    static void PostAt(Action action, string? priority) {
        var parameters = s_post!.GetParameters();
        var p = new object?[parameters.Length];
        p[0] = action;
        for (int i = 1; i < p.Length; i++) {
            var type = parameters[i].ParameterType;
            var named = priority != null && type.Name == "DispatcherPriority"
                ? (type.GetField(priority, BindingFlags.Public | BindingFlags.Static)?.GetValue(null) ?? type.GetProperty(priority, BindingFlags.Public | BindingFlags.Static)?.GetValue(null))
                : null;
            p[i] = named ?? (parameters[i].HasDefaultValue ? parameters[i].DefaultValue : null);
        }

        s_post.Invoke(s_ui, p);
    }

    static EventInfo? s_closed;
    static Delegate? s_closedHandler;

    /// <summary>The user closed the window: the extension turns the native preview off.</summary>
    static void Subscribe(object window) {
        s_closed = window.GetType().GetEvent("Closed");
        if (s_closed == null) {
            return;
        }

        // closed by the user: hidden instead, ready to show again at once; VS Code shows the preview again
        On(window, "Closing", e => {
            if (s_exiting || e == null) {
                return;
            }

            Set(e, "Cancel", true);
            SetVisible(false);
            Write(new { kind = "closed" });
        });
        var handler = new EventHandler((sender, _) => {
            if (ReferenceEquals(sender, s_window)) {
                s_window = null;
                Write(new { kind = "closed" });
            }
        });
        s_closedHandler = Delegate.CreateDelegate(s_closed.EventHandlerType!, handler.Target, handler.Method);
        s_closed.AddEventHandler(window, s_closedHandler);
    }

    static void Unsubscribe(object window) {
        if (s_closed != null && s_closedHandler != null) {
            s_closed.RemoveEventHandler(window, s_closedHandler);
        }
    }

    static Exception Inner(Exception e) {
        while ((e is TargetInvocationException || e is AggregateException) && e.InnerException != null) {
            e = e.InnerException;
        }

        return e;
    }

    static int? LineOf(Exception e) => e.GetType().GetProperty("LineNumber")?.GetValue(e) as int?;
    static int? ColumnOf(Exception e) => e.GetType().GetProperty("LinePosition")?.GetValue(e) as int?;

    static readonly object s_lock = new();

    // a size not set yet is NaN
    static readonly JsonSerializerOptions s_json = new() { NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.AllowNamedFloatingPointLiterals };

    internal static void Write(object message) {
        lock (s_lock) {
            Console.Out.WriteLine("AXAML_NATIVE " + JsonSerializer.Serialize(message, s_json));
            Console.Out.Flush();
        }
    }
}
