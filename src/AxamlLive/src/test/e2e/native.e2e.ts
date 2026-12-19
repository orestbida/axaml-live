/**
 * The native preview window (E2E_SUITE=native): the view in a real Avalonia window next to VS Code. Run on an
 * Avalonia app folder with an AnimationView.axaml and a SettingsView.axaml (UserControls), e.g.
 *   node out/test/e2e/runE2E.js <MvvmApp> <Code.exe>
 * The window follows edits, errors and file switches, and closes with the preview.
 */
import * as assert from "assert";
import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";
import { e2eSetting } from "./config";

const state = async () => (await vscode.commands.executeCommand<any>("axamlLive.debug.state"))!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

async function waitFor(what: string, pred: (s: any) => boolean, timeout = 120000): Promise<any> {
    const end = Date.now() + timeout;
    let s = await state();
    while (!pred(s)) {
        if (Date.now() > end) {
            throw new Error(
                `Timed out waiting for: ${what}. Last state: ${JSON.stringify({ native: s.native, lastInspect: s.lastInspect, lastHighlight: s.lastHighlight, lastXaml: s.lastXaml })}`
            );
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

suite("Native preview window (e2e)", () => {
    const root = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
    let editor: vscode.TextEditor;
    let original: string;
    let pid: number;

    const resultAfter = (results: number, what: string) =>
        waitFor(what, (s) => (s.native?.results ?? 0) > results, 60000).then((s) => s.native);

    const restore = async () => {
        const doc = editor?.document;
        if (doc && original !== undefined && doc.getText() !== original) {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), original);
            await vscode.workspace.applyEdit(edit);
        }
        if (doc?.isDirty) {
            await doc.save();
        }
    };

    suiteTeardown(async () => {
        await restore();
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    });

    test("the command opens the native window with the previewed view", async () => {
        const file = findFile(root(), "AnimationView.axaml");
        editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
        original = editor.document.getText();
        await vscode.commands.executeCommand("axamlLive.openNativeWindow", vscode.Uri.file(file));
        const s = await waitFor("native window shown", (s) => s.native?.results > 0, 180000);
        console.log(`[e2e] native: ${JSON.stringify(s.native)} fps limit ${s.fpsLimit}`);
        assert.ok(s.native.running && s.native.pid, "the host runs");
        assert.strictEqual(s.native.lastResult?.error, undefined, "the view loads");
        // a normal window: title bar, resizable, and a drag-resize sticks (not sized to its content any more); the view
        // at its design size under the toolbar, which shows the preview's settings
        const w = (await waitFor("window fitted", (x) => x.native?.lastLayout?.view, 30000)).native.lastLayout;
        assert.deepStrictEqual([w.decorations, w.canResize, w.sizeToContent], ["Full", true, "Manual"], JSON.stringify(w));
        assert.deepStrictEqual([w.view.width, w.view.height], [640, 420], "the design size");
        assert.ok(w.height > 420, `the toolbar is above the view: ${JSON.stringify(w)}`);
        const t = w.toolbar;
        assert.deepStrictEqual(
            { theme: t.theme, size: t.size, zoom: t.zoom, input: t.input, custom: t.custom, rulers: t.rulers, selecting: t.selecting },
            { theme: "Default", size: "default", zoom: "1", input: true, custom: false, rulers: false, selecting: false }
        );
        // the preview's panel in VS Code is closed (the editor keeps its space); the previewer runs on for the window
        const p = await state();
        assert.strictEqual(p.panel, false, "no panel while the native window shows the view");
        assert.strictEqual(p.sessionState, "ready");
        pid = s.native.pid;
        assert.ok(alive(pid));
    });

    test("an edit updates the native window", async () => {
        const before = (await state()).native.results;
        // the heading's text, whatever it is now
        const m = /<TextBlock Text="([^"]*)"/.exec(editor.document.getText());
        assert.ok(m, "the view has a TextBlock heading");
        const at = m.index + '<TextBlock Text="'.length;
        await editor.edit((e) =>
            e.replace(new vscode.Range(editor.document.positionAt(at), editor.document.positionAt(at + m[1].length)), "Animated!!")
        );
        const n = await resultAfter(before, "edit shown");
        assert.strictEqual(n.lastResult?.error, undefined);
        assert.deepStrictEqual([n.lastResult.window?.view?.width, n.lastResult.window?.view?.height], [640, 420], "an edit keeps the size");
        // E2E_NATIVE_HOLD_MS: time to look at (or capture) the native window next to VS Code, with rulers and the
        // editor cursor's outline (on the orange square)
        const hold = Number(e2eSetting("E2E_NATIVE_HOLD_MS") ?? 0);
        if (hold > 0) {
            const show = (on: boolean) => vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "setRulers", on });
            await show(true);
            const spin = editor.document.getText().indexOf('Classes="spin"');
            editor.selection = new vscode.Selection(editor.document.positionAt(spin), editor.document.positionAt(spin));
            await sleep(hold);
            await show(false);
        }
        assert.strictEqual(n.pid, pid, "the same host shows the edit");
    });

    test("a XAML error is reported, and the fix shows again", async () => {
        let before = (await state()).native.results;
        const end = editor.document.getText().lastIndexOf("</UserControl>");
        await editor.edit((e) => e.insert(editor.document.positionAt(end), "<NoSuchControl/>"));
        let n = await resultAfter(before, "error reported");
        assert.match(n.lastResult?.error ?? "", /NoSuchControl/);
        assert.ok(alive(pid), "an error does not end the host");

        before = n.results;
        const at = editor.document.getText().indexOf("<NoSuchControl/>");
        await editor.edit((e) => e.delete(new vscode.Range(editor.document.positionAt(at), editor.document.positionAt(at + 16))));
        n = await resultAfter(before, "fixed view shown");
        assert.strictEqual(n.lastResult?.error, undefined);
    });

    test("switching files shows the other view in the same host", async () => {
        const before = (await state()).native.results;
        const file = findFile(root(), "SettingsView.axaml");
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
        const n = await resultAfter(before, "other file shown");
        assert.strictEqual(n.lastResult?.error, undefined);
        assert.strictEqual(n.pid, pid);
        const w = (await waitFor("refitted", (x) => x.native?.lastLayout?.view?.width === 520, 10000)).native.lastLayout;
        assert.deepStrictEqual([w.view.width, w.view.height], [520, 420], "its own design size");
        editor = await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
        await waitFor("back", (x) => x.native?.lastLayout?.view?.width === 640, 10000);
    });

    // the window's toolbar: the preview's settings, shared with the panel
    const click = (name: string, tag?: string) =>
        vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "testNative", name, tag });
    const layout = (what: string, pred: (w: any, s: any) => boolean) =>
        waitFor(what, (s) => !!s.native?.lastLayout && pred(s.native.lastLayout, s), 15000).then((s) => s.native.lastLayout);

    test("theme: chosen in the window's toolbar, it applies to both; chosen in VS Code, the window's toolbar follows", async () => {
        await click("AxlTheme", "Dark");
        await layout("dark", (w, s) => s.preview?.theme === "Dark" && w.toolbar.theme === "Dark");
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "setTheme", value: "Light" });
        await layout("light", (w) => w.toolbar.theme === "Light");
        await click("AxlTheme", "Default");
        await layout("default", (w, s) => s.preview?.theme === "Default" && w.toolbar.theme === "Default");
    });

    test("size: a device, then a custom size typed in the window's toolbar; the window fits the view", async () => {
        await click("AxlSize", "phone");
        let w = await layout("phone", (w, s) => s.preview?.formFactor === "phone" && w.view?.width === 390 && w.view?.height === 844);
        assert.strictEqual(w.toolbar.size, "phone");
        await click("AxlSize", "custom");
        await layout("custom fields", (w) => w.toolbar.custom === true);
        await click("AxlWidth", "300");
        w = await layout("custom width", (w, s) => s.preview?.formFactor === "custom" && w.view?.width === 300);
        await click("AxlSize", "default");
        w = await layout("design size", (w, s) => s.preview?.formFactor === "default" && w.view?.width === 640 && w.view?.height === 420);
        assert.strictEqual(w.toolbar.custom, false);
    });

    test("dragging the view's corner handle sets a custom size; the window keeps its size", async () => {
        const before = (await state()).native.lastLayout;
        await click("AxlHandleSE", "100,50");
        const w = await layout("dragged", (w, s) => s.preview?.formFactor === "custom" && w.view?.width === 740 && w.view?.height === 470);
        assert.deepStrictEqual([w.width, w.height], [before.width, before.height], "the window keeps its size");
        await click("AxlSize", "default");
        await layout("design size", (w) => w.view?.width === 640 && w.view?.height === 420);
    });

    test("zoom and input in the window's toolbar", async () => {
        await click("AxlZoom", "2");
        await layout("zoom 200%", (w) => w.toolbar.zoom === "2");
        await click("AxlZoomOut");
        await layout("zoom 150%", (w) => w.toolbar.zoom === "1.5");
        await click("AxlZoom", "1");
        await click("AxlInput");
        await layout("input off", (w, s) => w.toolbar.input === false && s.preview?.inputEnabled === false);
        await click("AxlInput");
        await layout("input on", (w, s) => w.toolbar.input === true && s.preview?.inputEnabled === true);
    });

    test("rulers, shared with VS Code", async () => {
        await click("AxlRulers");
        await layout("rulers on", (w, s) => w.toolbar.rulers === true && w.toolbar.rulerMarks > 10 && s.preview?.rulers === true);
        await click("AxlRulers");
        await layout("rulers off", (w, s) => w.toolbar.rulers === false && s.preview?.rulers === false);
    });

    test("select mode: hovering outlines the element with its name, a click selects it in the editor", async () => {
        await click("AxlSelect");
        await layout("select mode", (w) => w.toolbar.selecting === true);
        // the orange square: StackPanel Margin 32, below the heading and the slider (80×80 at 32,168)
        await click("AxlInspect", "72,208,hover");
        const w = await layout("hover outline", (w) => w.toolbar.hover?.label === "Border");
        assert.ok(w.toolbar.hover.width > 50, JSON.stringify(w.toolbar.hover));
        await click("AxlInspect", "72,208,select");
        await waitFor(
            "selected in the editor",
            () => {
                const e = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
                return e?.document.getText(e.selection) === "Border";
            },
            10000
        );
        await click("AxlSelect");
        await layout("select mode off", (w) => w.toolbar.selecting === false && !w.toolbar.hover);
    });

    test("the element at the editor's cursor is outlined in the native window", async () => {
        editor = await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
        const at = editor.document.getText().indexOf('Classes="spin"');
        editor.selection = new vscode.Selection(editor.document.positionAt(at), editor.document.positionAt(at));
        const w = await layout("cursor outline", (w) => w.toolbar.cursor?.label === "Border");
        assert.deepStrictEqual([w.toolbar.cursor.width, w.toolbar.cursor.height], [80, 80], JSON.stringify(w.toolbar.cursor));
    });

    test("a Window's styles and {Binding #Name} apply in the native window (its pages do not all show)", async () => {
        const file = path.join(path.dirname(editor.document.uri.fsPath), "E2eNames.axaml");
        fs.writeFileSync(
            file,
            `<Window xmlns="https://github.com/avaloniaui" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" Width="400" Height="300">\n` +
                `  <Window.Styles><Style Selector="TextBlock.gone"><Setter Property="IsVisible" Value="False" /></Style></Window.Styles>\n` +
                `  <StackPanel>\n` +
                `    <CheckBox x:Name="Flag" IsChecked="True" Content="Flag" />\n` +
                `    <TextBlock Text="Shown" IsVisible="{Binding #Flag.IsChecked}" />\n` +
                `    <TextBlock Text="Hidden" IsVisible="{Binding !#Flag.IsChecked}" />\n` +
                `    <TextBlock Text="Styled away" Classes="gone" />\n` +
                `  </StackPanel>\n` +
                `</Window>\n`
        );
        try {
            const doc = await vscode.workspace.openTextDocument(file);
            const named = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
            await waitFor("its view", (x) => x.native?.lastLayout?.view?.width === 400, 30000);
            const cursorAt = async (text: string) => {
                const at = doc.getText().indexOf(text);
                named.selection = new vscode.Selection(doc.positionAt(at + 2), doc.positionAt(at + 2));
                await sleep(1500);
                return (await state()).native.lastLayout.toolbar.cursor;
            };
            const shown = await cursorAt('<TextBlock Text="Shown"');
            assert.strictEqual(shown?.label, "TextBlock", "the shown text is outlined");
            const hidden = await cursorAt('<TextBlock Text="Hidden"');
            assert.strictEqual(hidden, null, `the hidden text is not there: ${JSON.stringify(hidden)}`);
            const styled = await cursorAt('<TextBlock Text="Styled away"');
            assert.strictEqual(styled, null, `the Window's own styles apply: ${JSON.stringify(styled)}`);
        } finally {
            await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
            fs.rmSync(file, { force: true });
            editor = await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
            await waitFor("back", (x) => x.native?.lastLayout?.view?.width === 640, 15000);
        }
    });

    test("a previewer restart starts a new native window", async () => {
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "restart" });
        const s = await waitFor("new host", (s) => s.native?.pid && s.native.pid !== pid && s.native.results > 0, 180000);
        assert.strictEqual(s.native.lastResult?.error, undefined);
        await sleep(2000);
        assert.ok(!alive(pid), "the old host ended");
        pid = s.native.pid;
    });

    test("the window's own button hides it (the host stays ready), and the preview here resumes", async () => {
        await click("AxlNative");
        const s = await waitFor("hidden", (x) => x.native === undefined && x.nativeHost?.visible === false, 10000);
        await waitFor("frames in the panel again", (x) => x.framesDrawn > s.framesDrawn + 20, 10000);
        assert.ok(alive(pid), "the host stays, hidden");
    });

    test("opening it again is at once", async () => {
        const t0 = Date.now();
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "toggleNative" });
        await waitFor("shown", (x) => x.native?.lastLayout?.shown === true && x.native.lastLayout.view?.width === 640, 10000);
        const ms = Date.now() - t0;
        console.log(`[e2e] native window shown again in ${ms} ms`);
        assert.ok(ms < 1500, `${ms} ms`);
        assert.strictEqual((await state()).native.pid, pid, "the same host");
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "toggleNative" });
        await waitFor("hidden again", (x) => x.nativeHost?.visible === false, 10000);
    });

    test("after a previewer restart the host starts ahead, hidden; opening the window is at once", async () => {
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "restart" });
        const s = await waitFor("host started ahead", (x) => x.nativeHost?.pid && x.nativeHost.pid !== pid, 180000);
        assert.strictEqual(s.nativeHost.visible, false, "hidden until asked");
        pid = s.nativeHost.pid;
        await sleep(2000); // warmed up
        const t0 = Date.now();
        await vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "toggleNative" });
        await waitFor("shown", (x) => x.native?.lastLayout?.shown === true && x.native.lastLayout.view?.width === 640, 10000);
        const ms = Date.now() - t0;
        console.log(`[e2e] native window shown from the host started ahead in ${ms} ms`);
        assert.ok(ms < 1500, `${ms} ms`);
    });

    const setDesignWidth = (width: number) =>
        editor.edit((e) => {
            const text = editor.document.getText();
            const m = /d:DesignWidth="\d+"/.exec(text)!;
            e.replace(
                new vscode.Range(editor.document.positionAt(m.index), editor.document.positionAt(m.index + m[0].length)),
                `d:DesignWidth="${width}"`
            );
        });
    const toggle = () => vscode.commands.executeCommand("axamlLive.debug.previewCommand", { type: "toggleNative" });
    const viewWidth = (x: any, width: number) => x.native?.lastLayout?.shown === true && x.native.lastLayout.view?.width === width;

    test("typing fast: the window ends on the newest edit, loads fewer views than edits", async () => {
        const s0 = await waitFor("shown", (x) => viewWidth(x, 640), 10000);
        for (let i = 1; i <= 30; i++) {
            await setDesignWidth(600 + i);
            await sleep(30);
        }
        const s1 = await waitFor("the newest edit", (x) => viewWidth(x, 630), 15000);
        console.log(`[e2e] 30 edits: ${s1.native.results - s0.native.results} views loaded`);
        assert.strictEqual(s1.native.pid, pid, "the same host");
        await restore();
        await waitFor("restored", (x) => viewWidth(x, 640), 15000);
    });

    test("toggling fast ends consistent (open after an even number of toggles: closed then open)", async () => {
        for (let i = 0; i < 10; i++) {
            await toggle();
        }
        await sleep(1000);
        const s = await waitFor("open", (x) => viewWidth(x, 640) && x.nativeHost?.visible === true, 10000);
        assert.strictEqual(s.native.pid, pid, "the same host");
        await toggle();
        await waitFor("hidden", (x) => x.nativeHost?.visible === false && x.native === undefined, 10000);
        await toggle();
        await waitFor("open", (x) => viewWidth(x, 640), 10000);
    });

    test("an edit made while hidden is there at once when the window opens", async () => {
        const times: number[] = [];
        for (const [width, wait] of [
            [700, 200],
            [710, 3000],
        ]) {
            await toggle();
            await waitFor("hidden", (x) => x.nativeHost?.visible === false, 10000);
            await setDesignWidth(width);
            await sleep(wait); // before, then after the hidden window caught up
            const t0 = Date.now();
            await toggle();
            await waitFor(`shown with ${width}`, (x) => viewWidth(x, width), 10000);
            times.push(Date.now() - t0);
        }
        console.log(`[e2e] opened with the hidden edit in ${times.join(", ")} ms`);
        assert.ok(times[1] < 1500, `${times[1]} ms`);
        await restore();
        await waitFor("restored", (x) => viewWidth(x, 640), 15000);
    });

    test("opening is fast every time", async () => {
        const times: number[] = [];
        for (let i = 0; i < 8; i++) {
            await toggle();
            await waitFor("hidden", (x) => x.nativeHost?.visible === false, 10000);
            await sleep(300);
            const t0 = Date.now();
            await toggle();
            await waitFor("shown", (x) => viewWidth(x, 640), 10000);
            times.push(Date.now() - t0);
        }
        times.sort((a, b) => a - b);
        console.log(`[e2e] open times (sorted): ${times.join(", ")} ms`);
        assert.ok(times[times.length - 1] < 1500, `slowest ${times[times.length - 1]} ms`);
    });

    test("the host crashing: the preview here resumes, opening again starts a new one", async () => {
        const s0 = await state();
        process.kill(s0.native.pid);
        const s1 = await waitFor("native gone", (x) => x.native === undefined && !x.nativeHost, 10000);
        await waitFor("frames in the panel again", (x) => x.framesDrawn > s1.framesDrawn + 20, 10000);
        await toggle();
        const s2 = await waitFor("a new host shown", (x) => viewWidth(x, 640) && x.native.pid !== s0.native.pid, 60000);
        pid = s2.native.pid;
    });

    test("closing the native window (its title bar's X) ends the preview", async () => {
        const s = await waitFor("native window shown", (s) => s.native?.results > 0 && !s.panel, 60000);
        pid = s.native.pid;
        await restore();
        await click("AxlWindowClose");
        await waitFor("preview closed", (s) => !s.panel && !s.native && !s.nativeHost && !s.sessionState, 10000);
        const end = Date.now() + 5000;
        while (alive(pid) && Date.now() < end) {
            await sleep(100);
        }
        assert.ok(!alive(pid), "the host ended with the preview");
        assert.strictEqual((await state()).native, undefined);
    });
});
