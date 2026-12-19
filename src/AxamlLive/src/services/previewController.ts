import * as vscode from "vscode";
import * as path from "path";
import * as os from "os";
import * as fs from "fs-extra";
import { spawn } from "child_process";

import * as sm from "../models/solutionModel";
import * as sln from "./solutionParser";
import { PreviewSession, PreviewFrame, canStartPreviewer, isSameProject, XamlResult, InspectMessage } from "./previewSession";
import { PanelOptions, WebPreviewerPanel } from "../panels/WebPreviwerPanel";
import { AppConstants, isAvaloniaFile, logger, samePath } from "../util/Utilities";
import { Messages, mapKey } from "./messageParser";
import { averageLuminance, sampleAlpha, sampleLuminance } from "./frameStats";
import { CrashGuard } from "./crashInfo";
import { missingSdk } from "./parserOutput";
import {
    applyDesignDataContext,
    applyDesignSize,
    applyPreviewBackground,
    applyThemeVariant,
    designDataHint,
    themeWrapperDepth,
} from "../xaml/designTransforms";
import { Size, clampCustomSize, formFactors, resolveFormFactor } from "../xaml/formFactors";
import { TreeNode, ViewSource, controlAtOffset, findElementAcrossViews } from "../xaml/inspect";
import { NativePreview } from "./nativePreview";
import { onLines } from "../util/lines";
import { PreviewRequest, RequestLoop, mergePreviewRequests } from "./requestLoop";

interface ViewInfo {
    zoom: number;
    zoomMode: number | string;
    renderScale: number;
    stageWidth: number;
    stageHeight: number;
}

interface FrameInfo {
    width: number;
    height: number;
    scale: number;
    logicalWidth: number;
    logicalHeight: number;
    avgLum: number;
}

/**
 * Owns the preview panel and the previewer session and keeps them in sync with the editor:
 *  - follows the active AXAML editor
 *  - pushes unsaved edits to the previewer (debounced)
 *  - restarts the previewer when the project output changes (any build: ours, terminal, C# Dev Kit)
 *  - reports XAML errors in the panel and the Problems view (#112, #79)
 */
export class PreviewController implements vscode.Disposable {
    private _panel: WebPreviewerPanel | undefined;
    private _session: PreviewSession | undefined;
    private _file: vscode.Uri | undefined;
    private _building: Promise<boolean> | undefined;
    private _outputWatchers: vscode.Disposable[] = [];
    private _watchedDirs: string[] = [];
    private _restartTimer: NodeJS.Timeout | undefined;
    private _editTimer: NodeJS.Timeout | undefined;
    private _lastXaml: XamlResult | undefined;
    private _xamlResults = 0;
    private readonly _crashGuard = new CrashGuard();
    private _crashes = 0;
    /** Recent frames, updates and results, for diagnosing previews (debug state only). */
    private readonly _trace: string[] = [];
    private _traceStart = Date.now();

    private trace(event: string) {
        this._trace.push(`${Date.now() - this._traceStart}ms ${event}`);
        if (this._trace.length > 30) {
            this._trace.shift();
        }
    }
    private _lastCrash: string | undefined;
    /** The last update carried an automatic Design.DataContext (see applyDesignDataContext). */
    private _pushedDesignDataContext = false;
    /** Files whose x:DataType could not be constructed by the designer; cleared when the previewer restarts. */
    private readonly _designDataContextFailed = new Map<string, string>(); // file -> hint for the panel
    /** The last update is the retry without the automatic data context after an error. */
    private _retryingWithoutDesignData = false;
    private _restarts = 0;
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _diagnostics = vscode.languages.createDiagnosticCollection("AXAML Live Preview");

    // previewer view options (toolbar) and rendering statistics
    private _theme: string;
    private _formFactor: string;
    private _rotated: boolean;
    /** The size used by the "custom" form factor (typed or dragged in the preview); remembered across sessions. */
    private _customSize: Size | undefined;
    /** Rulers along the preview's top and left edges; remembered across sessions. */
    private _rulers: boolean;
    private _inputEnabled: boolean;
    private _view: ViewInfo | undefined;
    private _frames = 0;
    private _frameTimes: number[] = [];
    private _frameInfo: FrameInfo | undefined;
    private _lastFrameData: Buffer | undefined;
    private _inputsForwarded = 0;

    constructor(private readonly _context: vscode.ExtensionContext) {
        const config = this.config;
        this._theme = config.get<string>("defaultThemeVariant", "Default");
        this._formFactor = config.get<string>("defaultFormFactor", "default");
        if (!formFactors.some((f) => f.id === this._formFactor)) {
            this._formFactor = "default"; // a size that is no longer offered (laptop, phoneSmall, ...)
        }
        this._rotated = config.get<boolean>("defaultFormFactorRotated", false);
        this._customSize = _context.globalState.get<Size>(customSizeKey);
        this._rulers = _context.globalState.get<boolean>(rulersKey, false);
        if (this._formFactor === "custom" && !this._customSize) {
            this._formFactor = "default"; // no custom size yet
        }
        this._inputEnabled = config.get<boolean>("enableInput", true);
        this._disposables.push(
            this._diagnostics,
            vscode.window.onDidChangeWindowState(() => this._native?.setTopmost(this.nativeOnTop)),
            // the native toolbar follows VS Code's light or dark theme
            vscode.window.onDidChangeActiveColorTheme(() => this._native?.setOptions(this.panelOptions)),
            vscode.window.onDidChangeActiveTextEditor((e) => {
                if (e && isAvaloniaFile(e.document)) {
                    // select mode opened a nested view's file: the preview stays on the view being inspected
                    if (this._revealing && samePath(e.document.uri.fsPath, this._revealing)) {
                        return;
                    }
                    if (this.previewing) {
                        this.setFile(e.document.uri);
                    } else if (this.config.get<boolean>("autoOpen", false)) {
                        this.show(e.document.uri);
                    }
                }
            }),
            vscode.workspace.onDidChangeTextDocument((e) => {
                if (this._file && samePath(e.document.uri.fsPath, this._file.fsPath) && e.contentChanges.length && !this.updateOnSave) {
                    clearTimeout(this._editTimer);
                    this._editTimer = setTimeout(() => this.contentChanged(), this.editDelay);
                }
            }),
            vscode.workspace.onDidChangeConfiguration((e) => {
                const hostChanged =
                    e.affectsConfiguration("axamlLive.previewer.hostProject") ||
                    e.affectsConfiguration("axamlLive.previewer.syncWithLaunchConfig") ||
                    (this.config.get<boolean>("syncWithLaunchConfig", false) && e.affectsConfiguration("launch"));
                if (this._panel && hostChanged) {
                    this.restart();
                }
                if (
                    e.affectsConfiguration("axamlLive.previewer.designDataContext") ||
                    e.affectsConfiguration("axamlLive.previewer.updateOn") ||
                    e.affectsConfiguration("axamlLive.previewer.background")
                ) {
                    this.contentChanged();
                }
                if (e.affectsConfiguration("axamlLive.previewer.fpsLimit")) {
                    this._session?.setFpsLimit(this.frameRate);
                }
                if (
                    e.affectsConfiguration("axamlLive.previewer.maxRenderScale") ||
                    e.affectsConfiguration("axamlLive.previewer.fpsLimit") ||
                    e.affectsConfiguration("axamlLive.previewer.syncToDisplay")
                ) {
                    this.pushOptions();
                }
                if (e.affectsConfiguration("axamlLive.previewer.nativeWindowOnTop")) {
                    this._native?.setTopmost(this.nativeOnTop);
                }
                if (e.affectsConfiguration("axamlLive.previewer.highlightEditorSelection")) {
                    this.scheduleCursorHighlight(0);
                }
            }),
            vscode.window.onDidChangeTextEditorSelection((e) => {
                if (this._file && samePath(e.textEditor.document.uri.fsPath, this._file.fsPath)) {
                    this.scheduleCursorHighlight(80);
                }
            }),
            vscode.workspace.onDidSaveTextDocument((doc) => {
                if (this._file && samePath(doc.uri.fsPath, this._file.fsPath)) {
                    this.contentChanged();
                }
            })
        );
    }

    private get config() {
        return vscode.workspace.getConfiguration("axamlLive.previewer");
    }

    /** axamlLive.previewer.updateOn = "save": the preview shows the saved file only. */
    private get updateOnSave(): boolean {
        return this.config.get<string>("updateOn", "change") === "save";
    }

    private get editDelay(): number {
        return this.config.get<number>("updateDelay", 300);
    }

    private get fpsLimit(): number {
        return Math.max(0, this.config.get<number>("fpsLimit", 60));
    }

    /**
     * Frame rate for the designer: the FPS limit, or 2 while the preview tab is in the background, so an animation
     * nobody sees does not keep rendering (updates still arrive and still paint).
     */
    private get frameRate(): number {
        return this._panel && !this._panel.visible ? hiddenFrameRate : this.fpsLimit;
    }

    private get panelOptions(): PanelOptions {
        return {
            theme: this._theme,
            formFactor: this._formFactor,
            rotated: this._rotated,
            inputEnabled: this._inputEnabled,
            maxRenderScale: Math.max(1, this.config.get<number>("maxRenderScale", 3)),
            customWidth: this._customSize?.width,
            customHeight: this._customSize?.height,
            rulers: this._rulers,
            native: this._nativeOn,
            fps: this.fpsLimit,
            syncToDisplay: this.config.get<boolean>("syncToDisplay", true),
        };
    }

    /** The settings to both toolbars: the panel's, and the native window's (they share them). */
    private pushOptions() {
        const options = this.panelOptions;
        this._panel?.setOptions(options);
        this._native?.setOptions(options);
    }

    /** The native preview window is wanted (toolbar toggle / command); it follows the designer session. */
    private _nativeOn = false;
    private _native: NativePreview | undefined;
    /** The last build of a project failed: its errors stay in the panel until a build succeeds. */
    private _buildFailure: { project: string; message: string; details?: string } | undefined;
    /** An update with an automatic design data context, for the native window once the designer accepted it. */
    private _nativePending: { session: PreviewSession; file: Parameters<NativePreview["update"]>[0]; text: string } | undefined;

    /** Opens or closes the native preview window (the view in a real Avalonia window next to VS Code). */
    /**
     * Moves the preview into the native window (the panel in VS Code closes: the editor keeps its space; the previewer
     * keeps running for the window) or back into a panel.
     */
    public async toggleNativeWindow(on = !this._nativeOn, uri?: vscode.Uri) {
        if (on && vscode.env.remoteName) {
            vscode.window.showInformationMessage(
                "The native preview window is not available in remote sessions: it would open on the remote machine."
            );
            return;
        }
        if (on === this._nativeOn && !uri) {
            return;
        }
        if (on) {
            uri ??= this._file ?? vscode.window.activeTextEditor?.document.uri;
            if (!uri) {
                vscode.window.showInformationMessage("Open an .axaml file to preview it.");
                return;
            }
        }
        this._nativeOn = on;
        this.pushOptions();
        if (!on) {
            this._native?.setVisible(false); // hidden, ready to show again at once
            if (!this._panel && this._file) {
                await this.show(this._file); // the preview back in VS Code
            }
            this._session?.setPaused(false); // after the panel exists: it gets the newest frame
            return;
        }
        // the native window shows the view: the previewer renders nothing for VS Code meanwhile
        this._session?.setPaused(true);
        // from now on the window's host starts with each previewer, ahead of time
        void this._context.globalState.update(nativeUsedKey, true);
        this.closePanelKeepingPreview();
        if (!this._file || !samePath(this._file.fsPath, uri!.fsPath)) {
            await this.setFile(uri!);
        }
        this.syncNative();
    }

    /** Closes the panel; the previewer goes on (for the native window). */
    private closePanelKeepingPreview() {
        const panel = this._panel;
        this._panel = undefined;
        panel?.dispose();
    }

    /** The preview is open: in a panel, or in the native window. */
    private get previewing(): boolean {
        return !!this._panel || this._nativeOn;
    }

    /**
     * The native window stays above VS Code while VS Code has the focus (a maximized editor would cover it), and not
     * above other apps: switching to another app lets it cover the window.
     */
    private get nativeOnTop(): boolean {
        return this.config.get<boolean>("nativeWindowOnTop", true) && vscode.window.state.focused;
    }

    private stopNative() {
        this._native?.dispose();
        this._native = undefined;
    }

    /**
     * Starts the native window for the current session (a new session, after a build or restart, starts a new one)
     * and shows what the designer was last given.
     */
    private syncNative() {
        const session = this._session;
        const last = this._lastPushed;
        // started ahead (hidden) once the native window was used, so that opening it is at once
        const wanted = this._nativeOn || this._context.globalState.get<boolean>(nativeUsedKey, false);
        if (!wanted || !session || session.state !== "ready" || vscode.env.remoteName) {
            return;
        }
        if (this._native?.session !== session) {
            this.stopNative();
            const native = new NativePreview(session, this._context.extensionPath, this.nativeOnTop);
            if (!native.start()) {
                vscode.window.showWarningMessage("The native preview window could not be started; see the AXAML Live output.");
                this._nativeOn = false;
                this.pushOptions();
                return;
            }
            native.setOptions(this.panelOptions);
            native.onInspect((msg) => void this.onInspect(msg));
            native.onLayout(() => {
                // the native window's elements moved (another size, a new view): the cursor highlight follows
                this._cursorHighlight = undefined;
                this.scheduleCursorHighlight(0);
            });
            native.onCommand((msg) => {
                if (this._native !== native) {
                    return;
                }
                if (msg.type === "toggleNative") {
                    void this.toggleNativeWindow(false);
                } else {
                    // the window's toolbar: the same handling (and settings) as the panel's
                    this.onPanelMessage(msg);
                }
            });
            native.onDidHide(() => {
                // closed by the user: that is closing the preview (the panel is closed while the window is open)
                if (this._native === native && this._nativeOn) {
                    if (this._panel) {
                        void this.toggleNativeWindow(false);
                    } else {
                        this.closePreview();
                    }
                }
            });
            native.onDidClose(() => {
                if (this._native === native) {
                    // the host ended (a crash): the preview comes back in VS Code
                    this._native = undefined;
                    native.dispose();
                    if (this._nativeOn) {
                        void this.toggleNativeWindow(false);
                    }
                }
            });
            this._native = native;
            if (last?.session === session && this._target?.file) {
                native.update(this._target.file, last.text);
            }
        }
        this._native?.setVisible(this._nativeOn);
    }

    /** Shows the preview panel for the given file. */
    public async show(uri: vscode.Uri | undefined) {
        uri ??= vscode.window.activeTextEditor?.document.uri;
        if (!uri) {
            vscode.window.showInformationMessage("Open an .axaml file to preview it.");
            return;
        }
        if (this._nativeOn) {
            // the preview is in the native window: it shows this file
            await this.setFile(uri);
            return;
        }
        if (!this._panel) {
            const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
            const panel = new WebPreviewerPanel(this._context.extensionUri, column, this.panelOptions);
            this._panel = panel;
            panel.onDidDispose(() => {
                // closed by the user (not for the native window)
                if (this._panel === panel) {
                    this.onPanelClosed();
                }
            });
            this._panel.onMessage((msg) => this.onPanelMessage(msg));
            this._panel.onDidChangeVisibility(() => this._session?.setFpsLimit(this.frameRate));
        } else {
            this._panel.reveal();
        }
        await this.setFile(uri);
    }

    /** Messages from the preview webview (also used by tests through axamlLive.debug.previewCommand). */
    public onPanelMessage(msg: any) {
        switch (msg?.type) {
            case "restart":
                this.restart();
                break;
            case "build":
                this.build();
                break;
            case "selectHost":
                vscode.commands.executeCommand(AppConstants.selectHostCommand);
                break;
            case "showLog":
                logger.show(true);
                break;
            case "gotoError":
                void this.revealXamlError();
                break;
            case "cursorHighlightShown":
                this._cursorHighlightShown = msg.rect ?? undefined;
                break;
            case "zoom":
                this._panel?.setZoom(msg.zoom);
                break;
            case "view":
                this._view = msg;
                this._session?.setRenderScale(msg.renderScale);
                break;
            case "setTheme":
                this._theme = ["Light", "Dark"].includes(msg.value) ? msg.value : "Default";
                this.optionsChanged();
                break;
            case "setFormFactor":
                this._formFactor = formFactors.some((f) => f.id === msg.id) ? msg.id : "default";
                this._rotated = !!msg.rotated;
                // choosing Custom without a size yet: start from the size shown now
                if (this._formFactor === "custom" && !this._customSize) {
                    this.setCustomSize(msg.width, msg.height);
                }
                if (this._formFactor === "custom" && !this._customSize) {
                    this._formFactor = "default";
                }
                this.optionsChanged();
                break;
            case "setCustomSize":
                // typed in the toolbar or dragged with the frame's handles
                if (this.setCustomSize(msg.width, msg.height)) {
                    this._formFactor = "custom";
                    this.optionsChanged();
                }
                break;
            case "tick":
                this._session?.tick(Number(msg.ms));
                break;
            case "designerStats":
                this._session?.requestStats();
                break;
            case "resetTiming":
                this._panel?.resetTiming();
                Object.values(this._session?.timing ?? {}).forEach((t) => t.reset());
                break;
            case "toggleNative":
                void this.toggleNativeWindow();
                break;
            case "setRulers":
                this._rulers = !!msg.on;
                void this._context.globalState.update(rulersKey, this._rulers);
                this.pushOptions();
                break;
            case "setInput":
                this._inputEnabled = !!msg.enabled;
                this.pushOptions();
                break;
            case "input":
                this.forwardInput(msg);
                break;
            case "testDrag":
                // end-to-end tests only (axamlLive.debug.previewCommand): the webview drags a resize handle
                this._panel?.testDrag(String(msg.edge), Number(msg.dx) || 0, Number(msg.dy) || 0);
                break;
            case "testNative":
                // end-to-end tests only: a click or choice in the native window's toolbar
                this._native?.test(String(msg.name), msg.tag === undefined ? undefined : String(msg.tag));
                break;
        }
    }

    private _optionsTimer: NodeJS.Timeout | undefined;
    private _watchdog: NodeJS.Timeout | undefined;
    private _renderCheck: NodeJS.Timeout | undefined;
    /** Frames drawn before the last update: the first frame of the new window can arrive before its result. */
    private _framesAtPush = 0;
    /** What the session was last sent, so switching back to an unchanged file does not reopen its design window. */
    private _lastPushed: { session: PreviewSession; file: string; text: string } | undefined;
    private readonly _stallGuard = new CrashGuard();
    private _stalls = 0;

    /**
     * After a successful update the designer paints the new window within a few frames. Some views (seen with
     * ReactiveUI's RoutedViewHost) leave the designer's render loop stuck: later windows get one empty (transparent)
     * frame or none at all. A new designer process recovers; once per file, so a view that never paints cannot loop.
     */
    private checkRendered(file: vscode.Uri, framesAtResult: number) {
        clearTimeout(this._renderCheck);
        const session = this._session;
        this._renderCheck = setTimeout(() => {
            if (
                this._session !== session ||
                !session ||
                this._nativeOn || // paused for the native window: nothing is painted here, as asked
                session.state !== "ready" ||
                !this._file ||
                !samePath(this._file.fsPath, file.fsPath)
            ) {
                return;
            }
            // an unpainted frame is (almost) fully transparent; painted windows are opaque
            const painted = this._frames > framesAtResult && !!this._lastFrameData && sampleAlpha(this._lastFrameData) >= 32;
            if (painted) {
                this._stallGuard.reset();
                return;
            }
            this.trace("nothing painted after the update");
            if (this._stallGuard.onCrash(file.fsPath)) {
                this._stalls++;
                logger.info(`The designer painted nothing for ${path.basename(file.fsPath)}; restarting it.`);
                this._panel?.setState({ status: "starting", message: "The designer stopped painting · restarting…" });
                void this.request({ restart: true, noBuild: true });
            } else {
                this._panel?.setState({
                    status: "ready",
                    message: `${session.project.name} · ${path.basename(file.fsPath)} · the designer painted nothing for this view`,
                });
            }
        }, 1500);
    }

    private setCustomSize(width: unknown, height: unknown): boolean {
        const size = clampCustomSize(width, height);
        if (!size) {
            return false;
        }
        this._customSize = size;
        void this._context.globalState.update(customSizeKey, size);
        return true;
    }

    /** Toolbar changes in quick succession result in one XAML update (each update opens a new design window). */
    private optionsChanged() {
        this.pushOptions();
        clearTimeout(this._optionsTimer);
        this._optionsTimer = setTimeout(() => this.contentChanged(), 50);
    }

    /**
     * If an update produces neither a frame nor a result, send it once more. Back-to-back updates can leave the
     * designer's new window waiting for a frame acknowledgement that belonged to the previous window.
     */
    private armWatchdog(framesAtPush: number, retry: boolean) {
        clearTimeout(this._watchdog);
        const resultAtPush = this._lastXaml;
        this._watchdog = setTimeout(() => {
            // paused for the native window: no frames is expected
            if (
                this._frames === framesAtPush &&
                this._lastXaml === resultAtPush &&
                this._session?.state === "ready" &&
                retry &&
                !this._nativeOn
            ) {
                logger.debug("No frame after XAML update, sending it again.");
                void this.request({ force: true, noRetry: true });
            }
        }, 4000);
    }

    private forwardInput(msg: any) {
        // select mode input is handled by the designer hook, not passed to the app
        if ((!this._inputEnabled && !msg.select) || !this._session) {
            return;
        }
        const mods: number[] = Array.isArray(msg.modifiers) ? msg.modifiers : [];
        let message: Buffer | undefined;
        switch (msg.kind) {
            case "pointerMoved":
                message = Messages.pointerMovedMessage(msg.x, msg.y, mods);
                break;
            case "pointerPressed":
                message = Messages.pointerPressedMessage(msg.x, msg.y, msg.button ?? 1, mods);
                break;
            case "pointerReleased":
                message = Messages.pointerReleasedMessage(msg.x, msg.y, msg.button ?? 1, mods);
                break;
            case "scroll":
                message = Messages.scrollMessage(msg.x, msg.y, msg.deltaX ?? 0, msg.deltaY ?? 0, mods);
                break;
            case "key":
                message = Messages.keyMessage(!!msg.isDown, mapKey(String(msg.key ?? "")), msg.key, mods);
                break;
            case "text":
                message = Messages.textInputMessage(String(msg.text ?? ""), mods);
                break;
        }
        if (message && this._session.sendInput(message)) {
            this._inputsForwarded++;
            if (msg.kind === "pointerReleased" || msg.kind === "key") {
                // a click or key can change the layout (an expander opens, text is typed): the outline follows it
                this._tree = undefined;
                this.scheduleCursorHighlight(300);
            }
        }
    }

    private onFrame(frame: PreviewFrame) {
        this._frames++;
        this.trace(`frame #${frame.sequenceId} ${frame.width}x${frame.height}@${frame.scale} lum~${sampleLuminance(frame.data)}`);
        logger.debug(`Frame ${frame.sequenceId} ${frame.width}x${frame.height} scale=${frame.scale}`);
        const now = Date.now();
        this._frameTimes.push(now);
        while (this._frameTimes.length && now - this._frameTimes[0] > 2000) {
            this._frameTimes.shift();
        }
        this._lastFrameData = frame.data; // statistics are computed on demand, not per frame
        const resized =
            !!this._frameInfo &&
            (Math.round(frame.width / frame.scale) !== this._frameInfo.logicalWidth ||
                Math.round(frame.height / frame.scale) !== this._frameInfo.logicalHeight);
        if (resized) {
            // another form factor or size lays the view out again without a new XAML result
            this._tree = undefined;
            this.scheduleCursorHighlight(150);
        }
        this._frameInfo = {
            width: frame.width,
            height: frame.height,
            scale: frame.scale,
            logicalWidth: Math.round(frame.width / frame.scale),
            logicalHeight: Math.round(frame.height / frame.scale),
            avgLum: -1,
        };
        this._panel?.showFrame({
            width: frame.width,
            height: frame.height,
            stride: frame.stride,
            scale: frame.scale,
            data: new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength),
        });
    }

    private onPanelClosed() {
        this.closePreview();
    }

    /** Closing the preview (its panel, or the native window when the panel is closed) stops the previewer. */
    private closePreview() {
        // closing the preview stops the previewer process (AvaloniaPro #188)
        this._panel = undefined;
        this._file = undefined;
        this._nativeOn = false;
        this.stopSession();
        this._diagnostics.clear();
    }

    /** Switches the previewed file; starts a new previewer only when the host project changes. */
    private setFile(uri: vscode.Uri): Promise<void> {
        if (!this._file || !samePath(this._file.fsPath, uri.fsPath)) {
            this._crashGuard.reset();
            this._autoBuiltFor = undefined;
        }
        this._file = uri;
        this._panel?.setTitle(uri);
        return this.request({});
    }

    /**
     * Everything that changes what the preview should show (file, edits, options, builds, crashes) only records a
     * request here. One loop then brings the previewer to the current state, one run at a time: requests that arrive
     * while it runs are merged into the next run, and each run reads the state as it is then. So no two operations
     * interleave, and an older request can never act on a file or project that is no longer current.
     */
    private request(r: PreviewRequest): Promise<void> {
        return this._loop.request(r);
    }

    private readonly _loop = new RequestLoop<PreviewRequest>(mergePreviewRequests, (r) => this.runRequest(r));
    /** A build replaced the output the previewer runs: the next run starts a new one. */
    private _outputChanged = false;
    /** The file that belongs to no project, with the solution model that said so. */
    private _unresolved: { path: string; model: sm.Solution | undefined } | undefined;
    /** The parsed model behind the last "no target" answer of resolveTarget (undefined: the parse itself failed). */
    private _answeredBy: sm.Solution | undefined;
    /** Builds run (debug state). */
    private _builds = 0;
    /** The file an automatic build already ran for. */
    private _autoBuiltFor: string | undefined;
    /** The file the running previewer shows and its host project (reused while the file stays the same). */
    private _target: { path: string; file: sm.File; project: sm.Project } | undefined;

    private async runRequest(r: PreviewRequest) {
        let built: boolean | undefined;
        this.trace(`run ${Object.keys(r).join(",")}`);
        try {
            built = await this.reconcile(r);
        } catch (e) {
            logger.error(`Preview update failed: ${e}`);
        } finally {
            r.build?.done.forEach((d) => d(!!built));
            this.trace("run done");
        }
    }

    /** One run: makes the previewer show the current file. Returns whether a requested build succeeded. */
    private async reconcile(r: PreviewRequest): Promise<boolean | undefined> {
        const file = this._file;
        if (!file || !this.previewing) {
            return r.build ? this.buildNow(r.build.project) : undefined;
        }
        if (r.reparse) {
            await sln.buildSolutionModel().catch((e) => logger.error(`${e}`));
        }

        // an explicit build runs first, so nothing below (another file chosen meanwhile, a file outside the projects)
        // can skip it; the previewer restarts on the new output in this run or the next
        let built: boolean | undefined;
        if (r.build) {
            this._autoBuiltFor = file.fsPath;
            built = await this.buildNow(r.build.project);
            if (!built) {
                return false;
            }
            this._outputChanged = true;
        }

        // a file that belongs to no project stays so until the solution model changes: no parse on every edit
        const unresolved = this._unresolved;
        if (!r.restart && unresolved && samePath(unresolved.path, file.fsPath) && unresolved.model === sln.getSolutionModel()) {
            return built;
        }
        const session = this._session;
        const alive = !!session && session.state !== "exited";
        let target =
            !r.reparse && !r.restart && !this._outputChanged && alive && this._target && samePath(this._target.path, file.fsPath)
                ? this._target
                : await this.resolveTarget(file);
        // a newer file was chosen meanwhile: the next run (already requested) handles it
        if (this._file !== file) {
            return built;
        }
        if (!target) {
            this._unresolved = this._answeredBy && { path: file.fsPath, model: this._answeredBy };
            return built;
        }
        this._unresolved = undefined;

        let restart = !!r.restart || this._outputChanged || !alive || !isSameProject(session!.project, target.project);
        // automatic builds: once per file (opening it, or the Restart command), never again on each edit when a build
        // did not help
        const autoBuild =
            !built &&
            !r.noBuild &&
            this.autoBuild &&
            this._autoBuiltFor !== file.fsPath &&
            // the file's own assembly (e.g. a plugin library the host doesn't reference) was never built, or the host
            // is not ready to preview (no build output, no designer host yet)
            (!fs.existsSync(target.file.targetPath) || (restart && !!canStartPreviewer(target.project)));
        if (autoBuild) {
            this._autoBuiltFor = file.fsPath;
            if (!fs.existsSync(target.file.targetPath)) {
                this.stopSession();
            }
            if (!(await this.buildNow(target.project)) || this._file !== file) {
                return built;
            }
            restart = true;
            target = await this.resolveTarget(file); // the build's re-parse knows the output and designer host
            if (!target || this._file !== file) {
                return built;
            }
        }

        if (restart) {
            if (!(await this.startSession(target.project)) || this._file !== file) {
                return built;
            }
        } else if (!this._target || !samePath(this._target.path, file.fsPath)) {
            this._panel?.setState({ ...this._panel.state, message: `${target.project.name} · ${path.basename(file.fsPath)}` });
        }
        this._target = { path: file.fsPath, file: target.file, project: target.project };
        await this.pushXaml(!!r.force, !r.noRetry);
        return built;
    }

    /**
     * The file's project and the executable that hosts it. When the answer comes from a parsed model ("not in any
     * project", "no host"), that model is remembered in _answeredBy, so the answer is kept until the model changes; a
     * failed parse is not an answer and is tried again on the next run.
     */
    private async resolveTarget(uri: vscode.Uri): Promise<{ file: sm.File; project: sm.Project } | undefined> {
        this._answeredBy = undefined;
        let model: sm.Solution | undefined;
        try {
            model = await sln.ensureSolutionModel();
        } catch (e) {
            this.showError("Failed to analyze the solution.", `${e}`);
            return;
        }
        let file = model && sln.getFileDetails(uri.fsPath, model);
        if (!file) {
            // file may be new or the model stale
            model = await sln.buildSolutionModel().catch(() => undefined);
            file = model && sln.getFileDetails(uri.fsPath, model);
        }
        if (!model) {
            this.showError("Failed to analyze the solution.");
            return;
        }
        if (!file) {
            this._answeredBy = model;
            this.showError(`${path.basename(uri.fsPath)} is not part of any project in the workspace.`);
            return;
        }
        const project = sln.getExecutableProject(model, file);
        if (!project) {
            this._answeredBy = model;
            this.showError("No executable project (OutputType WinExe/Exe) found that hosts this file.");
            return;
        }
        return { file, project };
    }

    /** Starts a new previewer for the project (only called by reconcile). False when it could not start. */
    private async startSession(project: sm.Project): Promise<boolean> {
        this._outputChanged = false;
        this.stopSession();
        clearTimeout(this._restartTimer);

        const problem = canStartPreviewer(project);
        if (problem) {
            const failure = this._buildFailure;
            if (failure && samePath(failure.project, project.path)) {
                // "missing assembly" because the build failed: its errors say why
                this.showError(failure.message, failure.details, true);
            } else {
                this._panel?.setState({ status: "error", message: problem, canBuild: true });
            }
            return false;
        }

        this._restarts++;
        this._lastXaml = undefined;
        this._panel?.setXaml({});
        this._diagnostics.clear();
        this._panel?.setState({ status: "starting", message: `Starting previewer for ${project.name}…` });
        const session = new PreviewSession(project, this.frameRate, this._view?.renderScale ?? 1);
        this._session = session;
        session.setPaused(this._nativeOn);
        this.watchOutput(project);

        session.onFrame((f) => this._session === session && this.onFrame(f));
        let wasReady = false;
        session.onDidChangeState((state) => {
            if (this._session !== session) {
                return;
            }
            if (state === "ready") {
                wasReady = true;
                setTimeout(() => this.syncNative(), 0); // after the first update was sent
                // frames travel through the extension host, so this also works remotely (SSH, WSL, Codespaces)
                this._panel?.setState({ status: "ready", message: `${project.name} · ${path.basename(this._file?.fsPath ?? "")}` });
            } else if (state === "exited") {
                const reason = session.exitReason ?? "Previewer stopped.";
                logger.warn(reason);
                // user code that throws at design time (e.g. in OnLoaded) ends the designer: start a new one so other
                // files and the next edit preview again; the guard stops when the same file keeps crashing it
                if (wasReady && this._crashGuard.onCrash(this._file?.fsPath)) {
                    this._crashes++;
                    this._lastCrash = reason;
                    this._panel?.setState({ status: "starting", message: `${reason} · restarting…` });
                    setTimeout(() => this._session === session && void this.request({ restart: true, noBuild: true }), 500);
                } else {
                    this.showError(reason, session.recentOutput);
                }
            }
        });
        session.onXamlResult((r) => this.onXamlResult(r));
        session.onInspect((m) => this._session === session && this.onInspect(m));

        try {
            await session.start();
        } catch (e) {
            if (this._session === session) {
                this.showError("Failed to start the previewer.", `${e}`);
            }
            return false;
        }

        // the previewer must report the designer session in a reasonable time
        setTimeout(() => {
            if (this._session === session && session.state === "starting") {
                this.showError("Previewer did not respond.", session.recentOutput);
            }
        }, 60000);
        return this._session === session;
    }

    private get autoBuild(): boolean {
        return vscode.workspace.getConfiguration("axamlLive.previewer").get<boolean>("buildIfNeeded", true);
    }

    private stopSession() {
        this.stopNative(); // before the session: it runs from the session's shadow copy
        this._tree = undefined;
        this.setCursorHighlight(undefined);
        this._session?.dispose();
        this._session = undefined;
        this._target = undefined;
        this._designDataContextFailed.clear();
        this._retryingWithoutDesignData = false;
        this.disposeWatchers();
    }

    /** Restart button / command. Re-parses the solution so project changes are picked up. */
    public async restart() {
        if (!this._file) {
            return this.show(undefined);
        }
        this._panel?.setState({ status: "starting", message: "Restarting previewer…" });
        this._crashGuard.reset();
        this._autoBuiltFor = undefined;
        await this.request({ reparse: true, restart: true });
    }

    /** The current file's XAML has to be sent again (edit, save, option change). */
    private contentChanged() {
        // an edit after the designer crashed repeatedly tries once more
        if (this._session?.state === "exited") {
            this._crashGuard.reset();
        }
        void this.request({});
    }

    /**
     * Sends the current file's XAML, with the previewer options applied. Skipped when the session already shows exactly
     * this text (switching back to a tab, saving without changes): each update opens a new design window.
     */
    private async pushXaml(force: boolean, retryIfStuck: boolean) {
        const file = this._file;
        const session = this._session;
        const details = this._target?.file;
        if (!file || !session || !details) {
            return;
        }
        const doc = this.updateOnSave ? undefined : vscode.workspace.textDocuments.find((d) => samePath(d.uri.fsPath, file.fsPath));
        let text = doc ? doc.getText() : await fs.readFile(file.fsPath, "utf-8").catch(() => undefined);
        if (text === undefined) {
            return;
        }
        // previewer options are applied to the XAML sent to the designer only, never to the document
        const withDataContext =
            this.config.get<boolean>("designDataContext", true) && !this._designDataContextFailed.has(file.fsPath)
                ? applyDesignDataContext(text)
                : text;
        this._pushedDesignDataContext = withDataContext !== text;
        // select mode maps the designer's logical tree back to this text; the theme wrappers are not in it
        this._inspected = { file, text, version: doc?.version };
        const withBackground = applyPreviewBackground(withDataContext, this.config.get<string>("background", "theme"));
        this._wrapperDepth = themeWrapperDepth(withBackground, this._theme);
        text = applyThemeVariant(withBackground, this._theme);
        const size = resolveFormFactor(this._formFactor, this._rotated, this._customSize);
        if (size) {
            text = applyDesignSize(text, size.width, size.height);
        }
        const last = this._lastPushed;
        if (!force && last && last.session === session && samePath(last.file, file.fsPath) && last.text === text) {
            return;
        }
        this._lastPushed = { session, file: file.fsPath, text };
        logger.debug(
            `UpdateXaml ${path.basename(file.fsPath)} theme=${this._theme} size=${size ? `${size.width}x${size.height}` : "design"}`
        );
        this.trace(`update ${path.basename(file.fsPath)}${this._pushedDesignDataContext ? " +designDC" : ""}`);
        this._framesAtPush = this._frames;
        session.updateXaml(details, text);
        // the automatic design data context is a guess: the native window gets it only once the designer took it (when
        // it fails, the update without it follows)
        this._nativePending = this._pushedDesignDataContext ? { session, file: details, text } : undefined;
        if (!this._nativePending && this._native?.session === session) {
            this._native.update(details, text);
        }
        this.armWatchdog(this._frames, retryIfStuck);
    }

    private onXamlResult(r: XamlResult) {
        const error = r.message ?? r.error;
        this.trace(`result ${error ? "error: " + error.split("\n")[0].slice(0, 80) : "ok"}`);
        const file = this._file;
        const nativePending = this._nativePending;
        this._nativePending = undefined;
        if (!error && nativePending && this._native?.session === nativePending.session) {
            this._native.update(nativePending.file, nativePending.text);
        }
        if (file && error && this._pushedDesignDataContext) {
            // the x:DataType could not be constructed at design time: preview without it
            logger.info(`Preview without automatic design data context for ${path.basename(file.fsPath)}: ${error.split("\n")[0]}`);
            this._designDataContextFailed.set(file.fsPath, designDataHint(error));
            this._retryingWithoutDesignData = true;
            void this.request({});
            return;
        }
        if (file && this._retryingWithoutDesignData) {
            this._retryingWithoutDesignData = false;
            if (error) {
                // it fails without the data context too: the error is in the file (a typo), not in the view model,
                // so the next valid edit gets the design data context again
                this._designDataContextFailed.delete(file.fsPath);
            }
        }
        // recorded only now: the result of the attempt with the automatic data context is not the file's result
        this._lastXaml = r;
        this._xamlResults++;
        if (!file) {
            return;
        }
        this._panel?.setXaml(error ? { error: (r.exceptionType ? `${r.exceptionType}: ` : "") + error, line: r.line } : {});
        if (!error) {
            this._diagnostics.delete(file);
            const hint = this._designDataContextFailed.get(file.fsPath);
            if (hint && this._session) {
                // short in the toolbar; the reason (often a long designer message) is in its tooltip
                this._panel?.setState({
                    status: "ready",
                    message: `${this._session.project.name} · ${path.basename(file.fsPath)} · no design data`,
                    details: hint,
                });
            }
            this.checkRendered(file, this._framesAtPush);
            this._tree = undefined;
            this.scheduleCursorHighlight(400);
            return;
        }
        const line = Math.max((r.line ?? 1) - 1, 0);
        const col = Math.max((r.column ?? 1) - 1, 0);
        const diag = new vscode.Diagnostic(new vscode.Range(line, col, line, col + 1), error, vscode.DiagnosticSeverity.Error);
        diag.source = "AXAML Live Preview";
        this._diagnostics.set(file, [diag]);
    }

    /** A click on the XAML error under the preview: the error's position in the file, in the editor that shows it. */
    private async revealXamlError() {
        const file = this._file;
        const r = this._lastXaml;
        if (!file || !r?.line || !(r.message ?? r.error)) {
            return;
        }
        const doc = await vscode.workspace.openTextDocument(file);
        const line = Math.min(Math.max(r.line - 1, 0), doc.lineCount - 1);
        const pos = doc.lineAt(line).range.start.translate(0, Math.max((r.column ?? 1) - 1, 0));
        const position = doc.validatePosition(pos);
        const visible = vscode.window.visibleTextEditors.find((e) => samePath(e.document.uri.fsPath, file.fsPath));
        const editor = await vscode.window.showTextDocument(doc, {
            viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
            selection: new vscode.Selection(position, position),
        });
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    /**
     * Builds the executable project and restarts the previewer.
     * Thanks to the shadow copy the running previewer doesn't block the build.
     */
    public build(project?: sm.Project): Promise<boolean> {
        if (this._panel && this._file) {
            // with a preview open the build is a step of the update loop: the previewer restarts on the new output
            return new Promise((resolve) => void this.request({ build: { project, done: [resolve] } }));
        }
        return this.buildNow(project);
    }

    private async buildNow(project?: sm.Project): Promise<boolean> {
        if (this._building) {
            return this._building;
        }
        if (!project) {
            const model = await sln.ensureSolutionModel().catch(() => undefined);
            const file = this._file && model ? sln.getFileDetails(this._file.fsPath, model) : undefined;
            project = model ? sln.getExecutableProject(model, file) : undefined;
        }
        if (!project) {
            vscode.window.showErrorMessage("No executable Avalonia project found to build.");
            return false;
        }
        const projectToBuild = project;
        this._building = this.runBuild(projectToBuild).finally(() => (this._building = undefined));
        return this._building;
    }

    private async runBuild(project: sm.Project): Promise<boolean> {
        this._builds++;
        this._panel?.setState({ status: "building", message: `Building ${project.name}…` });
        clearTimeout(this._restartTimer);

        // a library that the host does not reference (plugin, #207) is not built by building the host
        const current = sln.getSolutionModel();
        const fileInfo = this._file && current ? sln.getFileDetails(this._file.fsPath, current) : undefined;
        const targets = [project.path];
        if (
            current &&
            fileInfo &&
            !samePath(fileInfo.projectPath, project.path) &&
            !sln.isProjectReferencedBy(current, project, fileInfo.projectPath)
        ) {
            targets.unshift(fileInfo.projectPath);
        }
        // Avalonia built from source (project references): the designer host is a project of the solution too
        const hostProject = current?.projects.find((p) => project.designerHostPath && samePath(p.targetPath, project.designerHostPath));
        if (hostProject && !fs.existsSync(project.designerHostPath) && !targets.some((t) => samePath(t, hostProject.path))) {
            targets.unshift(hostProject.path);
        }

        let result: BuildResult = { ok: true, errors: "", tail: "" };
        for (const target of targets) {
            result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Avalonia: building ${path.basename(target)}` },
                async () => {
                    let r = await dotnetBuild(target);
                    // global.json asks for an SDK that is not installed: optionally build with the newest installed one
                    if (
                        !r.ok &&
                        missingSdk(r.output ?? r.tail) &&
                        vscode.workspace.getConfiguration("axamlLive.build").get<boolean>("useInstalledSdk", false)
                    ) {
                        logger.info("The .NET SDK requested by global.json is not installed; building with the newest installed SDK.");
                        r = await dotnetBuild(target, true);
                    }
                    return r;
                }
            );
            if (!result.ok) {
                break;
            }
        }
        clearTimeout(this._restartTimer); // ignore watcher events caused by our own build

        const sdk = !result.ok ? missingSdk(result.output ?? result.tail) : undefined;
        if (sdk) {
            // global.json pins an SDK that is not installed: say so instead of a generic build failure
            const msg = `Cannot build ${project.name}: global.json requests .NET SDK ${sdk.version}, which is not installed.`;
            this.showError(
                msg,
                `Install .NET SDK ${sdk.version} (${sdk.downloadUrl}) or change ${sdk.globalJson ?? "global.json"}. Projects that are already built can still be previewed.`,
                true
            );
            const download = "Download .NET SDK";
            const open = "Open global.json";
            const anyway = "Build with installed SDK";
            vscode.window.showErrorMessage(msg, anyway, download, ...(sdk.globalJson ? [open] : [])).then(async (r) => {
                if (r === anyway) {
                    // a workspace setting, so it is visible and can be turned off again
                    await vscode.workspace
                        .getConfiguration("axamlLive.build")
                        .update("useInstalledSdk", true, vscode.ConfigurationTarget.Workspace);
                    void this.build(project);
                } else if (r === download) {
                    vscode.env.openExternal(vscode.Uri.parse(sdk.downloadUrl));
                } else if (r === open && sdk.globalJson) {
                    vscode.window.showTextDocument(vscode.Uri.file(sdk.globalJson));
                }
            });
            return false;
        }
        if (!result.ok) {
            const msg = `Build failed for ${project.name}.`;
            this._buildFailure = { project: project.path, message: msg, details: result.errors || result.tail };
            this.showError(msg, result.errors || result.tail, true);
            vscode.window.showErrorMessage(msg, "Show Log").then((r) => r && logger.show(true));
            return false;
        }

        this._buildFailure = undefined;
        // re-parse: designer host path / output paths are only known after restore + build
        const model = await sln.buildSolutionModel().catch((e) => {
            this.showError("Failed to analyze the solution.", `${e}`);
            return undefined;
        });
        return !!model;
    }

    /** Watches the build output so an external `dotnet build` refreshes the preview (#152, #179). */
    private watchOutput(project: sm.Project) {
        this.disposeWatchers();
        const dirs = new Set<string>([path.dirname(project.targetPath)]);
        const file = this._file && sln.getFileDetails(this._file.fsPath);
        if (file) {
            dirs.add(path.dirname(file.targetPath));
        }
        this._watchedDirs = [...dirs];
        for (const dir of dirs) {
            const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), "*.dll"));
            const onChange = () => this.scheduleRestart();
            watcher.onDidChange(onChange);
            watcher.onDidCreate(onChange);
            this._outputWatchers.push(watcher);
        }
    }

    private scheduleRestart() {
        if (this._building || !this.previewing) {
            return;
        }
        clearTimeout(this._restartTimer);
        this._restartTimer = setTimeout(() => {
            if (this._building || !this.previewing || !this._file) {
                return;
            }
            logger.info("Build output changed, restarting previewer.");
            void this.request({ reparse: true, restart: true, noBuild: true });
        }, 1500);
    }

    private disposeWatchers() {
        this._outputWatchers.forEach((w) => w.dispose());
        this._outputWatchers = [];
        this._watchedDirs = [];
    }

    private showError(message: string, details?: string, canBuild = false) {
        logger.error(message + (details ? `\n${details}` : ""));
        this._panel?.setState({ status: "error", message, details, canBuild });
    }

    /** The host project for the current file and how it was chosen (axamlLive.debug.hostInfo). */
    public async getHostInfo() {
        const model = await sln.ensureSolutionModel().catch(() => undefined);
        const file = model && this._file ? sln.getFileDetails(this._file.fsPath, model) : undefined;
        const project = model ? sln.getExecutableProject(model, file) : undefined;
        return project ? { name: project.name, targetPath: project.targetPath, source: sln.lastHostSource } : undefined;
    }

    /** Internal state for diagnostics and end-to-end tests (command axamlLive.debug.state). */
    private _lastInspect: InspectMessage | undefined;
    private _lastHighlight: string | undefined;
    /** The file text of the last update (before preview transforms) and the theme wrappers added to it. */
    private _inspected: { file: vscode.Uri; text: string; version?: number } | undefined;
    private _wrapperDepth = 0;

    /** Select mode: highlight the control under the pointer; on click select its element in the editor. */
    private async onInspect(msg: InspectMessage) {
        this._lastInspect = msg;
        if ((msg.kind !== "hover" && msg.kind !== "select") || !msg.path || !this._inspected) {
            return;
        }
        const { file, text } = this._inspected;
        // views inside the previewed one (<v:Card />, data templates) continue in their own .axaml
        const found = findElementAcrossViews({ file: file.fsPath, text }, msg.path, this._wrapperDepth, (t) => this.viewSource(t));
        if (!found) {
            this._panel?.setHighlight(undefined);
            this._native?.highlight("hover", undefined);
            return;
        }
        const el = found.element;
        const step = msg.path[found.pathIndex];
        const name = el.attributes.find((a) => a.name === "x:Name" || a.name === "Name")?.value;
        const nested = !samePath(found.file, file.fsPath);
        const label = (name ? `${el.name} ${name}` : el.name) + (nested ? ` · ${path.basename(found.file)}` : "");
        this._lastHighlight = label;
        if (step.width !== undefined && step.height !== undefined) {
            this._panel?.setHighlight({
                x: step.x ?? 0,
                y: step.y ?? 0,
                width: step.width,
                height: step.height,
                label,
                selected: msg.kind === "select",
            });
        }
        if (step.width !== undefined && step.height !== undefined) {
            this._native?.highlight("hover", {
                x: step.x ?? 0,
                y: step.y ?? 0,
                width: step.width,
                height: step.height,
                label,
                selected: msg.kind === "select",
            });
        }
        if (msg.kind !== "select") {
            return;
        }
        const target = vscode.Uri.file(found.file);
        const doc = await vscode.workspace.openTextDocument(target);
        if (doc.getText() !== found.text) {
            return; // edited since this preview: the offsets no longer fit
        }
        // a nested view's file opens where the previewed file is shown
        const visible =
            vscode.window.visibleTextEditors.find((e) => samePath(e.document.uri.fsPath, found.file)) ??
            vscode.window.visibleTextEditors.find((e) => samePath(e.document.uri.fsPath, file.fsPath));
        const selection = new vscode.Selection(doc.positionAt(el.start + 1), doc.positionAt(el.nameEnd));
        this._revealing = nested ? found.file : undefined;
        try {
            const editor = await vscode.window.showTextDocument(doc, {
                viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
                selection,
                preserveFocus: true,
            });
            editor.revealRange(
                new vscode.Range(doc.positionAt(el.start), doc.positionAt(el.startTagEnd)),
                vscode.TextEditorRevealType.InCenterIfOutsideViewport
            );
        } finally {
            // the editor change event of this reveal has arrived by now; later switches to the file preview it
            setTimeout(() => (this._revealing = undefined), 500);
        }
    }

    private _cursorTimer: NodeJS.Timeout | undefined;
    private _cursorRuns = 0;
    /** The design window's tree for the last update (layout does not change without one, except animations). */
    /** From the designer, or from the native window while it shows the view (its own layout: zoomed, resized). */
    private _tree: { source: object; version: string; root: TreeNode } | undefined;
    private _cursorHighlight: { label: string; x: number; y: number; width: number; height: number } | undefined;
    /** What the webview draws for it (CSS pixels), as it reports it. */
    private _cursorHighlightShown: unknown;

    private scheduleCursorHighlight(delay: number) {
        clearTimeout(this._cursorTimer);
        this._cursorTimer = setTimeout(() => void this.updateCursorHighlight(), delay);
    }

    private setCursorHighlight(h: typeof this._cursorHighlight) {
        if (JSON.stringify(h) !== JSON.stringify(this._cursorHighlight)) {
            this._cursorHighlight = h;
            this._panel?.setCursorHighlight(h);
            this._native?.highlight("cursor", h);
        }
    }

    /**
     * The element at the editor's cursor is outlined in the preview (the reverse of select mode), while the preview
     * shows exactly the editor's text: otherwise the offsets would point at other elements.
     */
    private async updateCursorHighlight() {
        const run = ++this._cursorRuns;
        const session = this._session;
        const inspected = this._inspected;
        const file = this._file;
        const editor =
            file &&
            (vscode.window.activeTextEditor && samePath(vscode.window.activeTextEditor.document.uri.fsPath, file.fsPath)
                ? vscode.window.activeTextEditor
                : vscode.window.visibleTextEditors.find((e) => samePath(e.document.uri.fsPath, file.fsPath)));
        if (
            !this.config.get<boolean>("highlightEditorSelection", true) ||
            !this.previewing ||
            !session ||
            session.state !== "ready" ||
            !inspected ||
            !editor ||
            !samePath(inspected.file.fsPath, editor.document.uri.fsPath) ||
            !this._lastXaml ||
            !!(this._lastXaml.message ?? this._lastXaml.error) ||
            (inspected.version !== undefined ? inspected.version !== editor.document.version : inspected.text !== editor.document.getText())
        ) {
            this.setCursorHighlight(undefined);
            return;
        }
        const native = this._nativeOn && this._native?.session === session ? this._native : undefined;
        const source = native ?? session;
        const version = native ? `${this._xamlResults}/${native.layouts}` : `${this._xamlResults}`;
        let root = this._tree?.source === source && this._tree.version === version ? this._tree.root : undefined;
        if (!root) {
            const results = this._xamlResults;
            root = await source.requestTree();
            if (run !== this._cursorRuns) {
                return; // a newer cursor move or update meanwhile
            }
            // a tree of a window that is not laid out yet (no size) is asked for again next time
            if (root && (root.width ?? 0) > 0 && this._session === session && results === this._xamlResults) {
                this._tree = { source, version, root };
            }
        }
        const found = root && controlAtOffset(inspected.text, root, this._wrapperDepth, editor.document.offsetAt(editor.selection.active));
        if (!found) {
            this.setCursorHighlight(undefined);
            return;
        }
        const name = found.element.attributes.find((a) => a.name === "x:Name" || a.name === "Name")?.value;
        this.setCursorHighlight({
            label: name ? `${found.element.name} ${name}` : found.element.name,
            x: found.x,
            y: found.y,
            width: found.width,
            height: found.height,
        });
    }

    /** Select mode: the file being revealed in the editor, whose editor change must not switch the preview. */
    private _revealing: string | undefined;
    /**
     * x:Class to .axaml file, for views inside the previewed one; rebuilt when the solution model changes. `misses` are
     * types that are no view (Button, Grid, ...): every path has them, and they must not make each hover read all files.
     */
    private _views: { model: sm.Solution; byClass: Map<string, string>; built: number; misses: Set<string> } | undefined;

    private viewSource(fullType: string): ViewSource | undefined {
        const model = sln.getSolutionModel();
        if (!model) {
            return undefined;
        }
        const views = this._views?.model === model ? this._views : undefined;
        let file = views?.byClass.get(fullType);
        // a class added since (a new view, an x:Class typed later): look again, at most every few seconds
        if (!file && !views?.misses.has(fullType) && (!views || Date.now() - views.built > 3000)) {
            const byClass = new Map<string, string>();
            for (const f of model.files) {
                const cls = /\bx:Class\s*=\s*["']([^"']+)["']/.exec(this.textOf(f.path) ?? "")?.[1];
                if (cls) {
                    byClass.set(cls, f.path);
                }
            }
            this._views = { model, byClass, built: Date.now(), misses: views?.misses ?? new Set() };
            file = byClass.get(fullType);
        }
        if (!file) {
            this._views?.misses.add(fullType);
        }
        const text = file ? this.textOf(file) : undefined;
        return file && text !== undefined ? { file, text } : undefined;
    }

    /** The editor's text of an open file (offsets for the selection must fit it), else the file on disk. */
    private textOf(file: string): string | undefined {
        const doc = vscode.workspace.textDocuments.find((d) => samePath(d.uri.fsPath, file));
        if (doc) {
            return doc.getText();
        }
        try {
            return fs.readFileSync(file, "utf8");
        } catch {
            return undefined;
        }
    }

    public getDebugState() {
        return {
            lastInspect: this._lastInspect,
            lastHighlight: this._lastHighlight,
            cursorHighlight: this._cursorHighlight,
            cursorHighlightShown: this._cursorHighlightShown,
            panel: !!this._panel,
            file: this._file?.fsPath,
            panelState: this._panel?.state,
            sessionState: this._session?.state,
            project: this._session?.project.name,
            previewerPid: this._session?.pid,
            sessionsStarted: this._restarts,
            lastXaml: this._lastXaml,
            designDataContext: this._pushedDesignDataContext,
            crashes: this._crashes,
            stalls: this._stalls,
            framesDrawn: this._panel?.framesDrawn ?? 0,
            sent: this._panel ? { ...this._panel.sent } : undefined,
            present: this._panel?.presentStats,
            designerStats: this._session?.designerStats,
            earlyAcks: this._session?.earlyAcks,
            ticks: this._session?.ticks,
            timing: this._panel
                ? Object.fromEntries(Object.entries({ ...this._session?.timing, ...this._panel.timing }).map(([k, t]) => [k, t.summary()]))
                : undefined,
            trace: [...this._trace],
            sessionTrace: [...(this._session?.trace ?? [])],
            lastCrash: this._lastCrash,
            xamlResults: this._xamlResults,
            building: !!this._building,
            builds: this._builds,
            solutionParses: sln.parseCount(),
            native: this._nativeOn
                ? {
                      running: !!this._native,
                      pid: this._native?.pid,
                      results: this._native?.results ?? 0,
                      lastResult: this._native?.lastResult,
                      lastLayout: this._native?.lastLayout,
                  }
                : undefined,
            // the window's host, also while it is hidden (started ahead, or closed)
            nativeHost: this._native ? { pid: this._native.pid, visible: this._native.visible } : undefined,
            panelVisible: this._panel?.visible,
            panelColumn: this._panel?.viewColumn,
            solutionProjects: sln.getSolutionModel()?.projects.map((p) => p.name),
            preview: {
                frames: this._frames,
                frame: this._frameInfo && {
                    ...this._frameInfo,
                    avgLum: this._lastFrameData ? Math.round(averageLuminance(this._lastFrameData) * 10) / 10 : -1,
                },
                zoom: this._view?.zoom,
                stage: this._view ? { width: this._view.stageWidth, height: this._view.stageHeight } : undefined,
                theme: this._theme,
                formFactor: this._formFactor,
                rotated: this._rotated,
                customSize: this._customSize,
                rulers: this._rulers,
                inputEnabled: this._inputEnabled,
                inputsForwarded: this._inputsForwarded,
                fpsLimit: this.fpsLimit,
                recentFps: this._frameTimes.length / 2,
            },
        };
    }

    public dispose() {
        this._loop.stop();
        clearTimeout(this._restartTimer);
        clearTimeout(this._editTimer);
        clearTimeout(this._optionsTimer);
        clearTimeout(this._watchdog);
        clearTimeout(this._renderCheck);
        clearTimeout(this._cursorTimer);
        this.stopSession();
        this._panel?.dispose();
        this._disposables.forEach((d) => d.dispose());
    }
}

const customSizeKey = "axamlLive.previewer.customSize";
const rulersKey = "axamlLive.previewer.rulers";
/** The native window was used: its host starts with each previewer (hidden), so that it opens at once. */
const nativeUsedKey = "axamlLive.nativeWindowUsed";

/** Frames per second while the preview tab is hidden. */
const hiddenFrameRate = 2;

export interface BuildResult {
    ok: boolean;
    errors: string;
    tail: string;
    output?: string;
}

/**
 * ignoreGlobalJson: run from outside the repository, so a global.json that pins a missing SDK does not apply and the
 * newest installed SDK builds (the user chose this when the pinned SDK is not installed).
 */
export function dotnetBuild(projectPath: string, ignoreGlobalJson = false): Promise<BuildResult> {
    return new Promise((resolve) => {
        logger.info(`dotnet build "${projectPath}"`);
        const lines: string[] = [];
        const errors = new Set<string>();
        const proc = spawn("dotnet", ["build", projectPath, "-nologo", "-v", "q", "-clp:NoSummary"], {
            cwd: ignoreGlobalJson ? os.tmpdir() : path.dirname(projectPath),
            env: { ...process.env, DOTNET_CLI_UI_LANGUAGE: "en" },
        });
        const onLine = (line: string) => {
            if (!line.trim()) {
                return;
            }
            logger.appendLine(line);
            lines.push(line);
            if (/\berror\b/i.test(line)) {
                errors.add(line.trim());
            }
        };
        onLines(proc.stdout, onLine);
        onLines(proc.stderr, onLine);
        proc.on("error", (e) => resolve({ ok: false, errors: `Failed to run dotnet: ${e.message}`, tail: "" }));
        proc.on("close", (code) =>
            resolve({
                ok: code === 0,
                errors: [...errors].slice(0, 10).join("\n"),
                tail: lines.slice(-10).join("\n"),
                output: lines.join("\n"),
            })
        );
    });
}
