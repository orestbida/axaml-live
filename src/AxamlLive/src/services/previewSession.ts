import * as vscode from "vscode";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import * as fs from "fs-extra";
import { ChildProcess, spawn } from "child_process";

import * as sm from "../models/solutionModel";
import { Messages, MessageReader } from "./messageParser";
import { FrameFlow } from "./frameFlow";
import { TimingStats } from "./frameStats";
import { AppConstants, logger, samePath } from "../util/Utilities";
import { XamlResult, parseXamlError } from "./xamlError";
import { summarizeCrash } from "./crashInfo";
import { designTimeConfigProperties } from "./runtimeConfig";
import { onLines } from "../util/lines";
import type { TreeNode } from "../xaml/inspect";
import { nativeRuntimesCache, removeShadowDir } from "./nativeRuntimes";

/** Lines the designer hook writes to stdout: the control under the mouse in select mode. */
const inspectPrefix = "AXAML_LIVE ";

export type SessionState = "starting" | "ready" | "exited";

/** One element on the path from the top-level to the control under the pointer (src/DesignerHook). */
export interface InspectedElement {
    type: string;
    /** Full type name (namespace included): finds a view's .axaml by its x:Class. */
    fullType?: string;
    index: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
}

export interface InspectMessage {
    kind: "ready" | "hover" | "select" | "error" | "tree" | "stats";
    path?: InspectedElement[];
    message?: string;
    /** tree: the request it answers, and the design window's logical tree (none when there is no window yet). */
    id?: string;
    root?: TreeNode;
}

/** Environment that loads the select-mode helper into the designer process (.NET startup hook). */
function designerHookEnv(): NodeJS.ProcessEnv {
    const dir = vscode.extensions.getExtension(AppConstants.extensionId)?.extensionPath;
    const hook = dir ? path.join(dir, "designerHook", "AxamlLive.DesignerHook.dll") : undefined;
    if (!hook || !fs.existsSync(hook)) {
        return process.env;
    }
    const existing = process.env.DOTNET_STARTUP_HOOKS;
    return {
        ...process.env,
        AXAML_LIVE_DESIGNER_HOOK: "1",
        DOTNET_STARTUP_HOOKS: existing ? existing + path.delimiter + hook : hook,
    };
}

export { XamlResult } from "./xamlError";

/** A rendered frame from the designer (RGBA8888). scale = render DPI / 96. */
export interface PreviewFrame {
    sequenceId: number;
    width: number;
    height: number;
    stride: number;
    scale: number;
    data: Buffer;
}

/**
 * One running Avalonia designer host for an executable project.
 *
 * The build output is shadow-copied before the previewer is started, so the previewer never
 * locks the project's `bin` folder and `dotnet build` keeps working while previewing (#115).
 * The previewer is a disposable thing: on rebuild a new session is created and the old one disposed.
 */
export class PreviewSession implements vscode.Disposable {
    private _process: ChildProcess | undefined;
    private _server: net.Server | undefined;
    private _socket: net.Socket | undefined;
    private _shadowDir: string | undefined;
    private _disposed = false;
    private _sessionStarted = false;
    private _pending: { file: sm.File; text: string } | undefined;
    private readonly _log: string[] = [];

    private readonly _onDidChangeState = new vscode.EventEmitter<SessionState>();
    public readonly onDidChangeState = this._onDidChangeState.event;
    private readonly _onXamlResult = new vscode.EventEmitter<XamlResult>();
    public readonly onXamlResult = this._onXamlResult.event;
    private readonly _onInspect = new vscode.EventEmitter<InspectMessage>();
    /** Select mode: the control under the pointer, reported by the designer hook. */
    public readonly onInspect = this._onInspect.event;
    private readonly _onFrame = new vscode.EventEmitter<PreviewFrame>();
    public readonly onFrame = this._onFrame.event;
    private _fps: number;
    private _flow: FrameFlow<PreviewFrame> | undefined;
    private _renderScale: number;

    public state: SessionState = "starting";
    public exitReason: string | undefined;

    constructor(
        public readonly project: sm.Project,
        fpsLimit = 0,
        renderScale = 1
    ) {
        this._fps = fpsLimit;
        this._renderScale = renderScale;
    }

    public get pid(): number | undefined {
        return this._process?.pid;
    }

    public setFpsLimit(fps: number) {
        this._fps = fps;
        this._flow?.setFps(this._ticksOn ? 0 : fps);
    }

    private _ticksOn = false;
    private _ticksOff: NodeJS.Timeout | undefined;
    /** Display refreshes that drove the designer (tests). */
    public ticks = 0;

    /**
     * A display refresh of the preview: the designer renders its next frame, `ms` of animation time after the last. The
     * designer's own timer drifts against the display (a beat of skipped and doubled frames); this one cannot. When the
     * refreshes stop (the panel is hidden, or nothing moves), the designer goes back to its own timer.
     */
    public tick(ms: number) {
        const stdin = this._process?.stdin;
        if (!stdin || stdin.destroyed || this._disposed || !this._hookReady || !(ms > 0 && ms < 1000)) {
            return;
        }
        if (!this._ticksOn) {
            this._ticksOn = true;
            stdin.write("ticks on\n");
            this._flow?.setFps(0); // the refreshes set the pace
        }
        this.ticks++;
        stdin.write(`tick ${ms.toFixed(3)}\n`);
        clearTimeout(this._ticksOff);
        this._ticksOff = setTimeout(() => this.stopTicks(), 250);
    }

    private stopTicks() {
        clearTimeout(this._ticksOff);
        if (!this._ticksOn) {
            return;
        }
        this._ticksOn = false;
        const stdin = this._process?.stdin;
        if (stdin && !stdin.destroyed) {
            stdin.write("ticks off\n");
        }
        this._flow?.setFps(this._fps);
    }

    private _paused = false;
    /** No frames while paused (the native window shows the view); updates and their results go on. */
    public setPaused(paused: boolean) {
        this._paused = paused;
        this._flow?.setPaused(paused);
    }

    /** Render scaling (DPI / 96): zooming in renders more pixels instead of stretching the image. */
    public setRenderScale(scale: number) {
        if (Math.abs(scale - this._renderScale) < 0.001) {
            return;
        }
        this._renderScale = scale;
        if (this._sessionStarted && this._socket && !this._socket.destroyed) {
            this._socket.write(Messages.clientRenderInfoMessage(scale));
        }
    }

    /** Sends a pre-built input message (pointer, scroll, key, text). */
    public sendInput(message: Buffer): boolean {
        if (!this._sessionStarted || !this._socket || this._socket.destroyed) {
            return false;
        }
        this._socket.write(message);
        return true;
    }

    /** Last lines of previewer output, used for error reporting. */
    public get recentOutput(): string {
        return this._log.slice(-15).join("\n");
    }

    public async start(): Promise<void> {
        const p = this.project;
        const outputDir = path.dirname(p.targetPath);

        // dispose() can run while this awaits (quick file switches, restarts after a build): what was created after it
        // ran is cleaned up here
        const abandoned = () => {
            if (!this._disposed) {
                return false;
            }
            this._server?.close();
            if (this._shadowDir) {
                removeShadowDir(this._shadowDir).catch(() => undefined);
            }
            return true;
        };

        this._shadowDir = await this.createShadowCopy(outputDir);
        if (abandoned()) {
            return;
        }
        const inShadow = (f: string) => (this._shadowDir ? path.join(this._shadowDir, path.basename(f)) : f);
        if (this._shadowDir) {
            await enableDesignTimeFeatures(inShadow(p.runtimeConfigFilePath));
        }

        this._server = net.createServer((socket) => this.onConnection(socket));
        await new Promise<void>((resolve, reject) => {
            this._server!.once("error", reject);
            this._server!.listen(0, AppConstants.localhost, () => resolve());
        });
        if (abandoned()) {
            return;
        }
        const bsonPort = (this._server.address() as net.AddressInfo).port;

        const args = [
            "exec",
            "--runtimeconfig",
            inShadow(p.runtimeConfigFilePath),
            "--depsfile",
            inShadow(p.depsFilePath),
            p.designerHostPath,
            "--method",
            "avalonia-remote",
            "--transport",
            `tcp-bson://${AppConstants.localhost}:${bsonPort}/`,
            inShadow(p.targetPath),
        ];

        logger.info(`Starting previewer for ${p.name}: dotnet ${args.join(" ")}`);
        const proc = spawn("dotnet", args, { env: designerHookEnv(), cwd: this._shadowDir ?? outputDir, stdio: "pipe" });
        this._process = proc;
        proc.stdin?.on("error", (e) => logger.debug(`Previewer stdin: ${e.message}`)); // the process ended

        const collect = (line: string) => {
            // app output written without a newline can come first on the same line
            const inspect = line.indexOf(inspectPrefix + "{");
            if (inspect >= 0) {
                collect(line.substring(0, inspect));
                this.onInspectLine(line.substring(inspect + inspectPrefix.length));
                return;
            }
            if (line.trim()) {
                this._log.push(line);
                logger.appendLine(`[previewer] ${line}`);
                if (this._log.length > 200) {
                    this._log.splice(0, this._log.length - 200);
                }
            }
        };
        onLines(proc.stdout, collect);
        onLines(proc.stderr, collect);
        proc.on("error", (e) => {
            this.exitReason = `Failed to start 'dotnet': ${e.message}`;
            this.setState("exited");
        });
        proc.on("exit", (code, signal) => {
            logger.info(`Previewer process for ${p.name} exited with code ${code}${signal ? ` (${signal})` : ""}`);
            this._process = undefined;
            if (!this._disposed) {
                this.exitReason ??= summarizeCrash(this._log, code, signal);
                this.setState("exited");
            }
        });
    }

    private onInspectLine(json: string) {
        try {
            const msg = JSON.parse(json) as InspectMessage;
            if (msg.kind === "tree") {
                const pending = msg.id !== undefined ? this._treeRequests.get(msg.id) : undefined;
                if (pending) {
                    this._treeRequests.delete(msg.id!);
                    pending(msg.message ? undefined : msg.root);
                }
                return;
            }
            if (msg.kind === "ready") {
                this._hookReady = true;
            }
            if (msg.kind === "stats") {
                this.designerStats = msg;
                return;
            }
            if (msg.kind !== "hover") {
                logger.appendLine(`[previewer] ${inspectPrefix}${json}`);
            }
            this._onInspect.fire(msg);
        } catch {
            logger.appendLine(`[previewer] unreadable: ${json}`);
        }
    }

    private readonly _treeRequests = new Map<string, (root: TreeNode | undefined) => void>();
    /** The designer hook is loaded and reads requests (not with the hook turned off or unsupported runtimes). */
    private _hookReady = false;
    private _treeIds = 0;

    /**
     * The design window's logical tree with the bounds of each control, from the designer hook (requests go to the
     * designer's standard input). Undefined without the hook, before the designer is ready, or when it does not answer.
     */
    /** Frames acknowledged from their first bytes, and how many of those had another sequence id (should be 0). */
    public get earlyAcks() {
        return this._flow ? { acks: this._flow.earlyAcks, mismatches: this._flow.earlyMismatches } : undefined;
    }

    /** The designer's garbage collections and allocations, as last reported (requestStats). */
    public designerStats: unknown;

    public requestStats() {
        const stdin = this._process?.stdin;
        if (stdin && !stdin.destroyed && this._hookReady) {
            stdin.write("stats\n");
        }
    }

    public requestTree(timeoutMs = 3000): Promise<TreeNode | undefined> {
        const stdin = this._process?.stdin;
        if (!stdin || stdin.destroyed || this._disposed || !this._hookReady) {
            return Promise.resolve(undefined);
        }
        const id = String(++this._treeIds);
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._treeRequests.delete(id);
                resolve(undefined);
            }, timeoutMs);
            this._treeRequests.set(id, (root) => {
                clearTimeout(timer);
                resolve(root);
            });
            stdin.write(`tree ${id}\n`);
        });
    }

    public updateXaml(file: sm.File, text: string) {
        this._pending = { file, text };
        if (!this._sessionStarted || !this._socket || this._socket.destroyed) {
            return; // sent as soon as the designer session starts
        }
        const assemblyPath = this.mapAssembly(file.targetPath);
        const projectDir = path.dirname(file.projectPath);
        const relative = "/" + path.relative(projectDir, file.path).split(path.sep).join("/");
        const socket = this._socket;
        const message = Messages.updateXamlMessage(assemblyPath, text, relative);
        const send = () => !socket.destroyed && socket.write(message);
        // one update in flight: the flow sends this one now, or after the designer answered the previous one
        if (this._flow) {
            this._flow.update(send);
        } else {
            send();
        }
    }

    /** Flow-control events (frames held/dropped, acknowledgements), for diagnostics. */
    public readonly trace: string[] = [];

    /**
     * Per frame: designer = acknowledgement sent until the next message starts arriving (the designer waits for its
     * render tick, renders and serializes), transfer = until the whole frame is here, parse = splitting and decoding.
     */
    public readonly timing = { designer: new TimingStats(), transfer: new TimingStats(), parse: new TimingStats() };
    private _ackAt = 0;
    private _traceStart = Date.now();
    private log(event: string) {
        this.trace.push(`${Date.now() - this._traceStart}ms ${event}`);
        if (this.trace.length > 40) {
            this.trace.shift();
        }
    }

    /** Maps an assembly from the project output to its shadow copy. */
    /** The folder the designer runs from: the shadow copy of the output, or the output itself. */
    public get outputDirectory(): string | undefined {
        return this._process ? (this._shadowDir ?? path.dirname(this.project.targetPath)) : undefined;
    }

    public mapAssembly(assemblyPath: string): string {
        if (this._shadowDir) {
            const candidate = path.join(this._shadowDir, path.basename(assemblyPath));
            if (!fs.existsSync(candidate) && fs.existsSync(assemblyPath)) {
                // library not referenced by the host (plugin, #207): add its output to the shadow copy,
                // without overwriting the host's files, so it never locks its own bin folder
                try {
                    const srcDir = path.dirname(assemblyPath);
                    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
                        const dst = path.join(this._shadowDir, entry.name);
                        if (entry.isFile() && !fs.existsSync(dst)) {
                            fs.copyFileSync(path.join(srcDir, entry.name), dst);
                        }
                    }
                    logger.info(`Added ${path.basename(assemblyPath)} (not referenced by ${this.project.name}) to the previewer copy.`);
                } catch (e) {
                    logger.warn(`Could not copy ${assemblyPath} for the previewer: ${e}`);
                }
            }
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
        return assemblyPath;
    }

    private onConnection(socket: net.Socket) {
        if (this._socket && !this._socket.destroyed) {
            this._socket.destroy();
        }
        this._socket = socket;
        // acknowledgements are tiny and the designer waits for each one before it renders: send them at once
        socket.setNoDelay(true);
        const reader = new MessageReader();
        // flow control state belongs to the connection: a new one starts clean
        this._flow?.dispose();
        const flow = new FrameFlow<PreviewFrame>(
            {
                ack: (sequenceId) => {
                    this._ackAt = performance.now();
                    return !socket.destroyed && socket.write(Messages.frameReceivedMessage(sequenceId));
                },
                show: (frame) => this._onFrame.fire(frame),
                log: (event) => this.log(event),
            },
            this._fps
        );
        this._flow = flow;
        flow.setPaused(this._paused);

        let firstChunkAt = 0;
        let earlyChecked = false;
        socket.on("data", (chunk) => {
            const now = performance.now();
            if (reader.buffered === 0) {
                firstChunkAt = now; // a new message starts
                if (this._ackAt) {
                    this.timing.designer.add(now - this._ackAt);
                    this._ackAt = 0;
                }
            }
            for (const msg of reader.push(chunk)) {
                if (msg.type === Messages.frame) {
                    this.timing.transfer.add(now - firstChunkAt);
                    this.timing.parse.add(performance.now() - now);
                }
                this.onMessage(socket, flow, msg.type, msg.body);
                firstChunkAt = performance.now();
                earlyChecked = false;
            }
            // a frame that started arriving is acknowledged from its first bytes (see FrameFlow.early)
            if (!earlyChecked && reader.buffered > 0) {
                const sequenceId = reader.partialFrameSequence();
                if (sequenceId !== undefined) {
                    earlyChecked = true;
                    flow.early(sequenceId);
                }
            }
        });
        socket.on("error", (e) => logger.warn(`Previewer socket error: ${e.message}`));
        socket.on("close", () => {
            flow.dispose();
            if (this._socket === socket) {
                this._socket = undefined;
                this._flow = undefined;
                this._sessionStarted = false;
            }
        });
    }

    private onMessage(socket: net.Socket, flow: FrameFlow<PreviewFrame>, type: string, body: any) {
        switch (type) {
            case Messages.frame:
                this.onFrameMessage(flow, body);
                break;
            case Messages.startDesignerSession:
                socket.write(Messages.clientSupportedPixelFormatsMessage());
                socket.write(Messages.clientRenderInfoMessage(this._renderScale));
                this._sessionStarted = true;
                if (this._pending) {
                    this.updateXaml(this._pending.file, this._pending.text);
                }
                this.checkReady();
                break;
            case Messages.updateXamlResult: {
                const ex = body.Exception ?? body.exception;
                const error: string | undefined = body.Error ?? body.error ?? undefined;
                const result: XamlResult = {
                    error,
                    exceptionType: ex?.ExceptionType ?? undefined,
                    message: ex?.Message ?? undefined,
                    line: ex?.LineNumber ?? undefined,
                    column: ex?.LinePosition ?? undefined,
                };
                // line info is often only embedded in the (aggregate) message text
                const text = result.message ?? error;
                if (text && result.line === undefined) {
                    const parsed = parseXamlError(result.exceptionType ? `${result.exceptionType}: ${text}` : text);
                    result.message = parsed.message;
                    result.line = parsed.line;
                    result.column = parsed.column;
                    if (result.exceptionType && /AggregateException$/.test(result.exceptionType)) {
                        result.exceptionType = undefined;
                    }
                }
                flow.updateResult(!!(result.error || result.message));
                this._onXamlResult.fire(result);
                break;
            }
        }
    }

    private checkReady() {
        if (this.state === "starting" && this._sessionStarted) {
            this.setState("ready");
        }
    }

    private onFrameMessage(flow: FrameFlow<PreviewFrame>, body: any) {
        const sequenceId = Number(body.SequenceId ?? 0);
        const data: Buffer | undefined = Buffer.isBuffer(body.Data)
            ? body.Data
            : body.Data?.buffer
              ? Buffer.from(body.Data.buffer)
              : undefined;
        const frame: PreviewFrame = {
            sequenceId,
            width: body.Width,
            height: body.Height,
            stride: body.Stride,
            scale: (body.DpiX || 96) / 96,
            data: data ?? Buffer.alloc(0),
        };
        flow.frame(frame, !!data && body.Width > 0 && body.Height > 0);
    }

    private setState(state: SessionState) {
        if (this.state === state) {
            return;
        }
        this.state = state;
        this._onDidChangeState.fire(state);
    }

    /**
     * Copies the build output to a temp folder. The large `runtimes` folder (native libs for
     * every platform) is linked instead of copied: native files are only rewritten when they change.
     */
    private async createShadowCopy(outputDir: string): Promise<string | undefined> {
        const hash = crypto.createHash("sha1").update(outputDir.toLowerCase()).digest("hex").substring(0, 10);
        const root = path.join(os.tmpdir(), "avalonia-previewer", hash);
        await cleanupShadowCopies(root);

        const dir = path.join(root, `${Date.now()}`);
        try {
            await fs.ensureDir(dir);
            await fs.writeFile(path.join(dir, ownerFile), `${process.pid}`);
            for (const entry of await fs.readdir(outputDir, { withFileTypes: true })) {
                const src = path.join(outputDir, entry.name);
                const dst = path.join(dir, entry.name);
                if (entry.isDirectory() && entry.name === "runtimes") {
                    // link to an immutable cache of this platform's native files: never the project's bin (no locks)
                    const cache = await nativeRuntimesCache(src, (m) => logger.info(m));
                    await fs.symlink(cache, dst, process.platform === "win32" ? "junction" : "dir");
                } else {
                    await fs.copy(src, dst, { dereference: true });
                }
            }
            return dir;
        } catch (e) {
            logger.warn(`Shadow copy failed, previewing from the build output directly: ${e}`);
            await removeShadowDir(dir).catch(() => undefined); // never a plain recursive delete: it holds the runtimes link
            return undefined;
        }
    }

    public dispose() {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        clearTimeout(this._ticksOff);
        this._socket?.destroy();
        this._server?.close();

        const shadow = this._shadowDir;
        const removeShadow = () => {
            if (shadow) {
                removeShadowDir(shadow).catch(() => undefined);
            }
        };

        // synchronous kill: must also work while VS Code is shutting down
        const proc = this._process;
        if (proc && proc.exitCode === null) {
            proc.once("exit", () => setTimeout(removeShadow, 300));
            proc.kill("SIGKILL");
        } else {
            removeShadow();
        }
        this._treeRequests.forEach((resolve) => resolve(undefined));
        this._treeRequests.clear();
        this._onDidChangeState.dispose();
        this._onInspect.dispose();
        this._onXamlResult.dispose();
        this._flow?.dispose();
        this._onFrame.dispose();
    }
}

/**
 * Projects with PublishAot / PublishTrimmed / IsAotCompatible get runtime feature switches
 * (e.g. IsDynamicCodeSupported=false) that break the designer's runtime XAML loader:
 * "Dynamic code generation is not supported on this platform" (#151).
 * The previewer runs from the shadow copy, so the switches are removed there; the project output is untouched.
 */
async function enableDesignTimeFeatures(runtimeConfigPath: string) {
    try {
        const config = await fs.readJson(runtimeConfigPath);
        const props = config?.runtimeOptions?.configProperties;
        if (!props) {
            return;
        }
        if (designTimeConfigProperties(props)) {
            await fs.writeJson(runtimeConfigPath, config, { spaces: 2 });
            logger.info("Trimming/AOT feature switches disabled for the previewer (shadow copy only).");
        }
    } catch (e) {
        logger.warn(`Could not adjust ${runtimeConfigPath}: ${e}`);
    }
}

const ownerFile = ".axaml-live-owner";

/**
 * Deletes stale shadow copies (from crashed or previous VS Code sessions). Copies of another VS Code window that is
 * still running are kept: on Linux and macOS files in use can be deleted. Locked ones are skipped.
 */
async function cleanupShadowCopies(root: string) {
    if (!(await fs.pathExists(root))) {
        return;
    }
    for (const name of await fs.readdir(root)) {
        const dir = path.join(root, name);
        const owner = Number(await fs.readFile(path.join(dir, ownerFile), "utf8").catch(() => ""));
        if (owner && owner !== process.pid && isRunning(owner)) {
            continue;
        }
        await removeShadowDir(dir).catch(() => undefined);
    }
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
}

export function canStartPreviewer(p: sm.Project | undefined): string | undefined {
    if (!p) {
        return "No executable Avalonia project found in the workspace.";
    }
    const missing = [
        ["designer host (Avalonia package not restored?)", p.designerHostPath],
        ["assembly", p.targetPath],
        ["runtimeconfig.json", p.runtimeConfigFilePath],
        ["deps.json", p.depsFilePath],
    ].filter(([, f]) => !f || !fs.existsSync(f));
    return missing.length ? `Missing ${missing.map(([n]) => n).join(", ")}. Build the project.` : undefined;
}

export function isSameProject(a: sm.Project | undefined, b: sm.Project | undefined) {
    return !!a && !!b && samePath(a.path, b.path);
}
