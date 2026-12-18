/**
 * Multi-root workspaces (E2E_SUITE=multiRoot): open a .code-workspace with two Avalonia apps in separate folders,
 * e.g. the folders MvvmApp (no solution file) and SecondApp (with a .slnx), as
 *   node out/test/e2e/runE2E.js <folder>/multi.code-workspace <Code.exe>
 * Each folder's projects are found, each app previews from its own build, and the language server knows the files
 * of all folders.
 */
import * as assert from "assert";
import * as path from "path";
import * as fs from "fs";
import * as vscode from "vscode";

const state = async () => (await vscode.commands.executeCommand<any>("axamlLive.debug.state"))!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const samePathLike = (a: string, b: string) => a.toLowerCase().replace(/\\/g, "/") === b.toLowerCase().replace(/\\/g, "/");
const noXamlError = (s: any) => !!s.lastXaml && !s.lastXaml.error && !s.lastXaml.message;

async function waitFor(what: string, pred: (s: any) => boolean, timeout = 120000): Promise<any> {
    const end = Date.now() + timeout;
    let s = await state();
    while (!pred(s)) {
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for: ${what}. Last state: ${JSON.stringify(s)}`);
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

suite("Multi-root workspace (e2e)", () => {
    const folders = () => vscode.workspace.workspaceFolders ?? [];
    let first: vscode.WorkspaceFolder;
    let second: vscode.WorkspaceFolder;
    const projectName = (f: vscode.WorkspaceFolder) =>
        path.basename(
            fs.readdirSync(f.uri.fsPath).find((n) => n.endsWith(".csproj"))!,
            ".csproj"
        );

    suiteSetup(() => {
        assert.ok(folders().length >= 2, "open a .code-workspace with two folders");
        [first, second] = folders();
    });

    test("the projects of every folder are found (a folder without a solution and one with a .slnx)", async () => {
        const doc = await vscode.workspace.openTextDocument(findFile(first.uri.fsPath, "MainWindow.axaml"));
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
        const s = await waitFor("solution parsed", (s) => (s.solutionProjects ?? []).length >= 2, 120000);
        console.log(`[e2e] projects: ${JSON.stringify(s.solutionProjects)}`);
        assert.deepStrictEqual([...s.solutionProjects].sort(), [projectName(first), projectName(second)].sort());
    });

    for (const which of ["first", "second"] as const) {
        test(`a view of the ${which} folder previews with its own project`, async () => {
            const folder = which === "first" ? first : second;
            const file = findFile(folder.uri.fsPath, "MainWindow.axaml");
            const before = await state();
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
            if (!before.panel) {
                await vscode.commands.executeCommand("axamlLive.showPreviewToSide", vscode.Uri.file(file));
            }
            // the second app has never been built: the preview builds it
            const s = await waitFor(
                `${which} folder previewed`,
                (s) =>
                    !!s.file &&
                    samePathLike(s.file, file) &&
                    s.sessionState === "ready" &&
                    s.panelState?.status === "ready" &&
                    (s.xamlResults ?? 0) > (before.xamlResults ?? 0) &&
                    noXamlError(s) &&
                    (s.preview?.frames ?? 0) > 0,
                300000
            );
            console.log(`[e2e] ${which}: project ${s.project}, ${s.panelState?.message}`);
            assert.strictEqual(s.project, projectName(folder));
        });
    }

    test("the cursor outline works in the second folder", async () => {
        const file = findFile(second.uri.fsPath, "MainWindow.axaml");
        const ed = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), vscode.ViewColumn.One);
        const text = ed.document.getText();
        const results = (await state()).xamlResults ?? 0;
        // a control to point at
        const start = ed.document.positionAt(text.indexOf("Welcome to Avalonia!"));
        await ed.edit((e) =>
            e.replace(
                new vscode.Range(start, start.translate(0, "Welcome to Avalonia!".length)),
                `<Button x:Name="SecondButton" Content="Hi" Margin="20" />`
            )
        );
        try {
            await waitFor("edit previewed", (s) => (s.xamlResults ?? 0) > results && noXamlError(s), 60000);
            ed.selection = new vscode.Selection(start.translate(0, 3), start.translate(0, 3));
            const s = await waitFor(
                "outline",
                (s) => s.cursorHighlight?.label === "Button SecondButton" && !!s.cursorHighlightShown,
                15000
            );
            console.log(`[e2e] second folder outline: ${JSON.stringify(s.cursorHighlight)}`);
            assert.strictEqual(s.cursorHighlight.x, 20);
        } finally {
            await vscode.commands.executeCommand("workbench.action.files.revert");
        }
    });

    test("resource keys defined in another folder: go to definition (the language server scans every folder)", async () => {
        const dictionary = findFile(second.uri.fsPath, "SecondColors.axaml");
        const file = path.join(path.dirname(findFile(first.uri.fsPath, "MainWindow.axaml")), "E2eUsesSecond.axaml");
        const text =
            `<UserControl xmlns="https://github.com/avaloniaui" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">\n` +
            `  <Border Background="{StaticResource SecondAppAccentBrush}" />\n` +
            `</UserControl>`;
        fs.writeFileSync(file, text);
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
        try {
            const at = doc.positionAt(text.indexOf("SecondAppAccentBrush") + 3);
            let targets: (vscode.Location | vscode.LocationLink)[] = [];
            for (let i = 0; i < 20 && !targets.length; i++) {
                targets = (await vscode.commands.executeCommand<any[]>("vscode.executeDefinitionProvider", doc.uri, at)) ?? [];
                if (!targets.length) {
                    await sleep(1000);
                }
            }
            const uris = targets.map((t) => ("targetUri" in t ? t.targetUri : t.uri).fsPath);
            console.log(`[e2e] definition across folders: ${JSON.stringify(uris)}`);
            assert.ok(
                uris.some((u) => samePathLike(u, dictionary)),
                "definition in the other folder's dictionary"
            );

            const list = await vscode.commands.executeCommand<vscode.CompletionList>(
                "vscode.executeCompletionItemProvider",
                doc.uri,
                doc.positionAt(text.indexOf("SecondAppAccentBrush"))
            );
            const labels = list.items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
            assert.ok(labels.includes("SecondAppAccentBrush"), `completion offers the key: ${labels.slice(0, 20).join(", ")}`);
        } finally {
            await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
            fs.rmSync(file, { force: true });
        }
    });

    test("removing a folder removes its projects; adding it back adds them", async () => {
        const name = projectName(second);
        const uri = second.uri;
        // the preview must not show a file of the folder that goes away
        await vscode.window.showTextDocument(
            await vscode.workspace.openTextDocument(findFile(first.uri.fsPath, "MainWindow.axaml")),
            vscode.ViewColumn.One
        );
        const parses = (await state()).solutionParses ?? 0;
        assert.ok(vscode.workspace.updateWorkspaceFolders(1, 1), "folder removed");
        let s = await waitFor(
            "projects without the removed folder",
            (s) => (s.solutionParses ?? 0) > parses && !(s.solutionProjects ?? []).includes(name),
            120000
        );
        console.log(`[e2e] after removing: ${JSON.stringify(s.solutionProjects)}`);
        assert.deepStrictEqual(s.solutionProjects, [projectName(first)]);

        assert.ok(vscode.workspace.updateWorkspaceFolders(1, 0, { uri }), "folder added");
        s = await waitFor("projects with the added folder", (s) => (s.solutionProjects ?? []).includes(name), 120000);
        console.log(`[e2e] after adding back: ${JSON.stringify(s.solutionProjects)}`);
        assert.strictEqual(s.solutionProjects.length, 2);
        second = folders()[1];
    });
});
