using System;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Threading;

/// <summary>
/// Renders the designer's frames on the display's clock. The designer renders on its own timer (UiThreadRenderTimer:
/// 1/60 s, which the OS rounds to 16 ms, so 62.5 frames a second). Against a 60 Hz display those two clocks drift: every
/// few hundred milliseconds a frame is shown a refresh too short or never (a steady beat of tiny stutters). Here the
/// timer is stopped and the preview's display refreshes drive it instead ("tick &lt;ms&gt;", one per frame), each frame's
/// animation time exactly one frame period after the last. "ticks off" (preview hidden, or its refreshes stopped)
/// starts the designer's own timer again. Reflection only: Avalonia 11 and 12.
/// </summary>
internal sealed class VsyncTicks {
    readonly Assembly _base;
    object? _timer;
    FieldInfo? _subscription;
    MethodInfo? _startCore;
    MethodInfo? _internalTick;
    Stopwatch? _clock;
    TimeSpan _last;
    int _pending;
    bool _on;

    public VsyncTicks(Assembly avaloniaBase) {
        _base = avaloniaBase;
    }

    /// <summary>A result for the extension (tests, diagnostics).</summary>
    public string Status { get; private set; } = "off";

    public void SetOn(bool on) => Post(() => {
        try {
            if (on) {
                Start();
            } else {
                Stop();
            }
        } catch (Exception e) {
            Status = "error: " + e.Message;
        }
    });

    /// <summary>One frame, <paramref name="periodMs"/> after the previous one. Ticks that pile up are dropped.</summary>
    public void Tick(double periodMs) {
        if (!_on || Interlocked.CompareExchange(ref _pending, 1, 0) != 0) {
            return;
        }

        Post(() => {
            Interlocked.Exchange(ref _pending, 0);
            if (!_on || _timer == null) {
                return;
            }

            // keep the designer's own timer stopped: Avalonia restarts it when its render loop gets a new subscriber
            if (_subscription!.GetValue(_timer) is IDisposable restarted) {
                restarted.Dispose();
                _subscription.SetValue(_timer, null);
            }

            // animation time moves on by exactly one frame; back to the clock when it drifted (a pause, a slow frame)
            var now = _clock!.Elapsed;
            var next = _last + TimeSpan.FromMilliseconds(periodMs);
            if (Math.Abs((next - now).TotalMilliseconds) > 2 * periodMs) {
                next = now;
            }

            if (next <= _last) {
                return;
            }

            _last = next;
            _internalTick!.Invoke(_timer, new object[] { next });
        });
    }

    void Start() {
        if (_on) {
            return;
        }

        if (_timer == null && !Find()) {
            return;
        }

        if (_subscription!.GetValue(_timer) is IDisposable running) {
            running.Dispose();
            _subscription.SetValue(_timer, null);
        }

        _last = _clock!.Elapsed;
        _on = true;
        Status = "on (" + _timer!.GetType().Name + ")";
    }

    void Stop() {
        if (!_on) {
            return;
        }

        _on = false;
        // the designer's own timer again, if the render loop is ticking
        if (_base.GetType("Avalonia.Rendering.DefaultRenderTimer")!.GetField("_tick", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(_timer) != null
            && _subscription!.GetValue(_timer) == null) {
            var tick = Delegate.CreateDelegate(typeof(Action<TimeSpan>), _timer, _internalTick!);
            _subscription.SetValue(_timer, _startCore!.Invoke(_timer, new object[] { tick }));
        }

        Status = "off";
    }

    bool Find() {
        var locatorType = _base.GetType("Avalonia.AvaloniaLocator", throwOnError: true)!;
        var locator = locatorType.GetProperty("Current", BindingFlags.Public | BindingFlags.Static)!.GetValue(null)!;
        var loopType = _base.GetType("Avalonia.Rendering.IRenderLoop", throwOnError: true)!;
        var loop = locatorType.GetMethod("GetService", new[] { typeof(Type) })!.Invoke(locator, new object[] { loopType });
        var timerBase = _base.GetType("Avalonia.Rendering.DefaultRenderTimer", throwOnError: true)!;
        const BindingFlags any = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        for (var t = loop?.GetType(); t != null && _timer == null; t = t.BaseType) {
            _timer = t.GetFields(any | BindingFlags.DeclaredOnly).Select(f => f.GetValue(loop)).FirstOrDefault(v => v != null && timerBase.IsInstanceOfType(v));
        }

        _subscription = timerBase.GetField("_subscription", any);
        _startCore = timerBase.GetMethod("StartCore", any);
        _internalTick = timerBase.GetMethod("InternalTick", any);
        if (_timer == null || _subscription == null || _startCore == null || _internalTick == null) {
            Status = "unsupported (" + (loop?.GetType().Name ?? "no render loop") + ")";
            _timer = null;
            return false;
        }

        // the timer's own clock, so animation time goes on from where it was
        _clock = _timer.GetType().GetField("_clock", any)?.GetValue(_timer) as Stopwatch ?? Stopwatch.StartNew();
        return true;
    }

    object? _ui;
    MethodInfo? _invoke;

    void Post(Action action) {
        if (_invoke == null) {
            var dispatcher = _base.GetType("Avalonia.Threading.Dispatcher", throwOnError: true)!;
            _ui = dispatcher.GetProperty("UIThread", BindingFlags.Public | BindingFlags.Static)!.GetValue(null);
            _invoke = dispatcher.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                .First(m => m.Name == "InvokeAsync" && m.GetParameters().Length == 1 && m.GetParameters()[0].ParameterType == typeof(Action));
        }

        _invoke.Invoke(_ui, new object[] { action });
    }
}
