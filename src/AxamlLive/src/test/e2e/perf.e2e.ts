/**
 * Preview smoothness (E2E_SUITE=perf): how evenly the preview shows a running animation, at a few sizes and zooms.
 * Run on an Avalonia app folder with an AnimationView.axaml (infinite animations), e.g.
 *   node out/test/e2e/runE2E.js <MvvmApp> <Code.exe>
 * Logs where the time goes (designer frame intervals, extension post time, webview draw time, intervals between
 * drawn frames) and checks the preview keeps a smooth frame rate. E2E_PERF_SECONDS sets the time measured per case.
 */
import * as assert from "assert";
import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";
import { e2eSetting } from "./config";

const state = async () => (await vscode.commands.executeCommand<any>("axamlLive.debug.state"))!;
const previewCommand = (msg: object) => vscode.commands.executeCommand("axamlLive.debug.previewCommand", msg);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, pred: (s: any) => boolean, timeout = 120000): Promise<any> {
    const end = Date.now() + timeout;
    let s = await state();
    while (!pred(s)) {
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for: ${what}`);
        }
        await sleep(250);
        s = await state();
    }
    return s;
}

function findFile(root: string, name: string): string {
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop()!;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.isDirectory() && !["bin", "obj", ".git"].includes(e.name)) {
                stack.push(path.join(dir, e.name));
            } else if (e.name === name) {
                return path.join(dir, e.name);
            }
        }
    }
    throw new Error(`${name} not found in ${root}`);
}

interface Case {
    name: string;
    zoom: number;
    size?: { width: number; height: number };
    /** The lowest acceptable median frame rate. */
    minFps: number;
}

const cases: Case[] = [
    { name: "design size, 100%", zoom: 1, minFps: 40 },
    { name: "design size, 200%", zoom: 2, minFps: 30 },
    { name: "1280x800, 100%", zoom: 1, size: { width: 1280, height: 800 }, minFps: 30 },
];

suite("Preview smoothness (e2e)", () => {
    const seconds = Number(e2eSetting("E2E_PERF_SECONDS") ?? 5);
    const results: Record<string, unknown> = {};

    suiteSetup(async () => {
        const file = findFile(vscode.workspace.workspaceFolders![0].uri.fsPath, "AnimationView.axaml");
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
        await vscode.commands.executeCommand("axamlLive.showPreviewToSide", vscode.Uri.file(file));
        await waitFor("preview ready", (s) => s.sessionState === "ready" && (s.framesDrawn ?? 0) > 5, 240000);
    });

    suiteTeardown(async () => {
        console.log(`[e2e] perf summary: ${JSON.stringify(results)}`);
        await previewCommand({ type: "zoom", zoom: 1 });
        await previewCommand({ type: "setFormFactor", id: "default", rotated: false });
    });

    for (const c of cases) {
        test(`animations stay smooth: ${c.name}`, async () => {
            if (c.size) {
                await previewCommand({ type: "setFormFactor", id: "custom", rotated: false, ...c.size });
                await previewCommand({ type: "setCustomSize", ...c.size });
            } else {
                await previewCommand({ type: "setFormFactor", id: "default", rotated: false });
            }
            await previewCommand({ type: "zoom", zoom: c.zoom });
            await sleep(2000); // the new size/scale settles
            await previewCommand({ type: "resetTiming" });
            await previewCommand({ type: "designerStats" });
            await sleep(200);
            const s0 = await state();
            const f0 = s0.framesDrawn;
            await sleep(seconds * 1000);
            await previewCommand({ type: "designerStats" });
            await sleep(200);
            const s = await state();
            const d0 = s0.designerStats ?? {};
            const d = s.designerStats ?? {};
            const designer = {
                gen0: d.gen0 - d0.gen0,
                gen1: d.gen1 - d0.gen1,
                gen2: d.gen2 - d0.gen2,
                pauseMs: Math.round((d.pauseMs - d0.pauseMs) * 10) / 10,
                allocatedMBps: Math.round((d.allocatedMB - d0.allocatedMB) / seconds),
                loh: d.lohThreshold,
            };
            const p0 = s0.present ?? { refreshes: 0, one: 0, none: 0, several: 0 };
            const p = s.present ?? p0;
            const refreshes = p.refreshes - p0.refreshes;
            const pct = (n: number) => (refreshes ? Math.round((n / refreshes) * 1000) / 10 : 0);
            const holds: number[] = (p.holds ?? []).map((n: number, i: number) => n - (p0.holds?.[i] ?? 0));
            const held = holds.reduce((a, b) => a + b, 0);
            const mode = holds.indexOf(Math.max(...holds));
            const present = {
                refreshes,
                hz: Math.round(refreshes / seconds),
                skipped: pct(p.several - p0.several),
                holds,
                // frames held for the usual number of refreshes: 100% = perfectly even motion
                even: held ? Math.round((holds[mode] / held) * 1000) / 10 : 0,
            };
            const drawnFps = (s.framesDrawn - f0) / seconds;
            const t = s.timing;
            const medianFps = t.drawn.p50 ? 1000 / t.drawn.p50 : 0;
            results[c.name] = { present, drawnFps, frame: s.preview?.frame, ...t, sent: s.sent };
            console.log(
                `[e2e] perf ${c.name}: ${drawnFps.toFixed(1)} fps drawn; refreshes ${JSON.stringify(present)}; designer GC ${JSON.stringify(designer)}; early acks ${JSON.stringify(s.earlyAcks)}; ticks ${s.ticks} (${d.ticks}); ` +
                    `arrival p50 ${t.arrival.p50} p95 ${t.arrival.p95}; ` +
                    `designer p50 ${t.designer?.p50} p95 ${t.designer?.p95} max ${t.designer?.max}; transfer p50 ${t.transfer?.p50} p95 ${t.transfer?.p95}; ` +
                    `parse p50 ${t.parse?.p50} p95 ${t.parse?.p95}; post p50 ${t.post.p50} p95 ${t.post.p95}; ` +
                    `draw p50 ${t.draw.p50} p95 ${t.draw.p95}; drawn interval p50 ${t.drawn.p50} p95 ${t.drawn.p95} max ${t.drawn.max}; ` +
                    `frame ${JSON.stringify(s.preview?.frame)}`
            );
            assert.ok(medianFps >= c.minFps, `median ${medianFps.toFixed(1)} fps < ${c.minFps}: ${JSON.stringify(t)}`);
        });
    }
});
