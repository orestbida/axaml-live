import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { ChildProcess, spawn } from "child_process";
import * as sm from "../models/solutionModel";
import { logger } from "../util/Utilities";
import { onLines } from "../util/lines";
import { nativeShellXaml } from "./nativeShell";
import type { InspectMessage } from "./previewSession";
import type { PathStep, TreeNode } from "../xaml/inspect";
import type { PreviewSession } from "./previewSession";

const prefix = "AXAML_NATIVE ";

export interface NativeResult {
    error?: string;
    line?: number;
    column?: number;
    /** The native window as shown: its frame, whether it can be resized, how it is sized. */
    window?: { decorations?: string; canResize?: boolean; sizeToContent?: string; width?: number; height?: number };
}

/**
 * The native preview window: the previewed view in a real Avalonia window of the app's own platform (GPU rendering,
 * native animations, transitions and input), next to VS Code. Runs src/NativeHost from the shadow copy of the
 * designer session it belongs to, with the same XAML the designer gets. Ends with the session.
 */
export class NativePreview implements vscode.Disposable {
    private _process: ChildProcess | undefined;
    private _disposed = false;
    private _ready = false;
    private _pending: string | undefined;
    private readonly _onDidClose = new vscode.EventEmitter<void>();
    /** The user closed the window, or the host ended. */
    public readonly onDidClose = this._onDidClose.event;
    private readonly _onResult = new vscode.EventEmitter<NativeResult>();
    public readonly onResult = this._onResult.event;
    private readonly _onCommand = new vscode.EventEmitter<{ type: string; [key: string]: unknown }>();
    /** A change in the window's toolbar: one of the preview panel's own messages (setTheme, setFormFactor, restart...). */
    public readonly onCommand = this._onCommand.event;
    private _options: object | undefined;
    /** Requests written before the host is ready (an update waits separately: only the newest). */
    private readonly _queued: string[] = [];
    /** The window is shown (the host may run ahead, hidden). */
    public visible = false;
    private readonly _onDidHide = new vscode.EventEmitter<void>();
    /** The user closed the window: the host hides it and stays ready. */
    public readonly onDidHide = this._onDidHide.event;
    private readonly _onInspect = new vscode.EventEmitter<InspectMessage>();
    /** Select mode in the window: the element under the pointer (hover) or clicked (select), as the designer reports it. */
    public readonly onInspect = this._onInspect.event;
    private readonly _onLayout = new vscode.EventEmitter<void>();
    /** The window laid the view out again (a new view, size or zoom). */
    public readonly onLayout = this._onLayout.event;
    public layouts = 0;
    private _treeIds = 0;
    private readonly _trees = new Map<string, (root: TreeNode | undefined) => void>();
    /** The window's last layout (tests): its frame and size after fitting the view. */
    public lastLayout: NativeResult["window"];
    public results = 0;
    public lastResult: NativeResult | undefined;
    public pid: number | undefined;

    constructor(
        public readonly session: PreviewSession,
        private readonly _extensionPath: string,
        private _topmost: boolean
    ) {}

    /** Starts the host; false when the session has no output to run it from. */
    public start(): boolean {
        const p = this.session.project;
        const host = path.join(this._extensionPath, "nativeHost", "AxamlLive.NativeHost.dll");
        const dir = this.session.outputDirectory;
        if (!dir || !fs.existsSync(host) || !p.designerHostPath || !fs.existsSync(p.designerHostPath)) {
            logger.warn(`Native preview: cannot start (host ${fs.existsSync(host)}, designer host ${p.designerHostPath}).`);
            return false;
        }
        const inDir = (f: string) => path.join(dir, path.basename(f));
        const args = [
            "exec",
            "--runtimeconfig",
            inDir(p.runtimeConfigFilePath),
            "--depsfile",
            inDir(p.depsFilePath),
            host,
            inDir(p.targetPath),
            p.designerHostPath,
        ];
        logger.info(`Starting the native preview window for ${p.name}: dotnet ${args.join(" ")}`);
        const proc = spawn("dotnet", args, { cwd: dir, stdio: "pipe" });
        this._process = proc;
        this.pid = proc.pid;
        proc.stdin?.on("error", () => undefined); // the process ended
        onLines(proc.stdout!, (line) => this.onLine(line));
        onLines(proc.stderr!, (line) => line.trim() && logger.appendLine(`[native preview] ${line}`));
        proc.on("exit", (code) => {
            logger.info(`Native preview window ended (exit code ${code}).`);
            this._process = undefined;
            if (!this._disposed) {
                this._onDidClose.fire();
            }
        });
        proc.on("error", (e) => logger.warn(`Native preview: ${e.message}`));
        return true;
    }

    private onLine(line: string) {
        const at = line.indexOf(prefix);
        if (at < 0) {
            if (line.trim()) {
                logger.appendLine(`[native preview] ${line}`);
            }
            return;
        }
        let msg: {
            kind: string;
            error?: string;
            message?: any;
            line?: number;
            column?: number;
            window?: NativeResult["window"];
            report?: string;
            path?: PathStep[];
            id?: string;
            root?: TreeNode | null;
        };
        try {
            msg = JSON.parse(line.substring(at + prefix.length));
        } catch {
            return;
        }
        switch (msg.kind) {
            case "ready":
                this._ready = true;
                // the window and its toolbar are made now (hidden), so that showing it later is at once
                this.write(
                    JSON.stringify({
                        type: "shell",
                        xaml: nativeShellXaml(),
                        assemblyPath: this.session.mapAssembly(this.session.project.targetPath),
                    })
                );
                if (this._options) {
                    this.write(JSON.stringify({ type: "options", ...this._options }));
                }
                // the view before "show": the window opens with it, at its size
                if (this._pending) {
                    this.write(this._pending);
                    this._pending = undefined;
                }
                for (const line of this._queued.splice(0)) {
                    this.write(line);
                }
                break;
            case "result":
                this.results++;
                this.lastResult = { error: msg.error, line: msg.line ?? undefined, column: msg.column ?? undefined, window: msg.window };
                if (msg.error) {
                    logger.appendLine(`[native preview] ${msg.error}`);
                }
                this._onResult.fire(this.lastResult);
                break;
            case "closed":
                this.visible = false;
                this._onDidHide.fire();
                break;
            case "command":
                if (msg.message && typeof msg.message.type === "string") {
                    this._onCommand.fire(msg.message);
                }
                break;
            case "layout":
                this.lastLayout = msg.window;
                this.layouts++;
                this._onLayout.fire();
                break;
            case "state":
                this.lastLayout = msg.window;
                break;
            case "inspect":
                if (Array.isArray(msg.path) && (msg.report === "hover" || msg.report === "select")) {
                    this._onInspect.fire({ kind: msg.report, path: msg.path });
                }
                break;
            case "tree": {
                const done = this._trees.get(String(msg.id));
                this._trees.delete(String(msg.id));
                done?.(msg.root ?? undefined);
                break;
            }
            case "error":
                logger.warn(`Native preview: ${msg.message}`);
                break;
        }
    }

    /** Shows this XAML (already transformed like the designer's: theme, size, design data). Only the newest waits. */
    public update(file: sm.File, text: string) {
        const relative = "/" + path.relative(path.dirname(file.projectPath), file.path).split(path.sep).join("/");
        const line = JSON.stringify({
            type: "update",
            xaml: text,
            assemblyPath: this.session.mapAssembly(file.targetPath),
            projectPath: relative,
            title: `${path.basename(file.path)} · AXAML Live`,
            key: file.path,
            topmost: this._topmost,
        });
        if (this._ready) {
            this.write(line);
        } else {
            this._pending = line;
        }
    }

    /** Shows or hides the window; the host keeps running either way. */
    public setVisible(visible: boolean) {
        if (visible === this.visible) {
            return;
        }
        this.visible = visible;
        const line = JSON.stringify({ type: visible ? "show" : "hide" });
        if (this._ready) {
            this.write(line);
        } else {
            this._queued.push(line);
        }
    }

    /** The preview's settings (the panel's options), shown in the window's toolbar; `dark`: VS Code's theme. */
    public setOptions(options: object) {
        this._options = { ...options, dark: isDarkTheme() };
        if (this._ready) {
            this.write(JSON.stringify({ type: "options", ...this._options }));
        }
    }

    /** The view's elements with bounds, as the designer's tree (for the editor cursor's highlight). */
    public requestTree(timeoutMs = 3000): Promise<TreeNode | undefined> {
        if (!this._ready || this._disposed) {
            return Promise.resolve(undefined);
        }
        const id = String(++this._treeIds);
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._trees.delete(id);
                resolve(undefined);
            }, timeoutMs);
            this._trees.set(id, (root) => {
                clearTimeout(timer);
                resolve(root);
            });
            this.write(JSON.stringify({ type: "tree", id }));
        });
    }

    /** An outline over the view: the element under the pointer (select mode), or at the editor's cursor. */
    public highlight(
        which: "hover" | "cursor",
        rect: { x: number; y: number; width: number; height: number; label?: string; selected?: boolean } | undefined
    ) {
        if (this._ready) {
            this.write(JSON.stringify({ type: "highlight", which, rect: rect ?? null }));
        }
    }

    /** Tests: clicks a toolbar button, or picks a list item (by tag) / types into a field. */
    public test(name: string, tag?: string) {
        this.write(JSON.stringify({ type: "test", name, tag }));
    }

    public setTopmost(topmost: boolean) {
        this._topmost = topmost;
        if (this._ready) {
            this.write(JSON.stringify({ type: "topmost", value: topmost }));
        }
    }

    private write(line: string) {
        const stdin = this._process?.stdin;
        if (stdin && !stdin.destroyed) {
            stdin.write(line + "\n");
        }
    }

    public dispose() {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        const proc = this._process;
        if (proc && proc.exitCode === null) {
            this.write(JSON.stringify({ type: "close" }));
            // a host that does not end by itself (stuck in user code) is ended
            setTimeout(() => proc.exitCode === null && proc.kill("SIGKILL"), 1500);
        }
        this._onDidClose.dispose();
        this._onResult.dispose();
        this._onCommand.dispose();
        this._onDidHide.dispose();
        this._onInspect.dispose();
        this._onLayout.dispose();
        for (const done of this._trees.values()) {
            done(undefined);
        }
        this._trees.clear();
    }
}

function isDarkTheme(): boolean {
    const kind = vscode.window.activeColorTheme.kind;
    return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
}
