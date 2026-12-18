import * as assert from "assert";
import * as path from "path";
import { mergeSolutions, solutionTarget, solutionsByFolder } from "../../services/solutionTargets";
import type * as sm from "../../models/solutionModel";

const root = path.resolve("/ws");
const p = (...parts: string[]) => path.join(root, ...parts);

suite("multi-root workspaces: what the solution parser runs on", () => {
    test("each solution belongs to the innermost folder that contains it; folders without any are listed", () => {
        const folders = [p("app"), p("lib"), p("app", "plugins"), p("empty")];
        const byFolder = solutionsByFolder(folders, [
            p("app", "App.sln"),
            p("app", "plugins", "Plugins.slnx"),
            p("lib", "Lib.sln"),
            p("other", "X.sln"),
        ]);
        assert.deepStrictEqual(Object.fromEntries(byFolder), {
            [p("app")]: [p("app", "App.sln")],
            [p("lib")]: [p("lib", "Lib.sln")],
            [p("app", "plugins")]: [p("app", "plugins", "Plugins.slnx")],
            [p("empty")]: [],
        });
    });

    test("a folder whose name starts like another folder's is not inside it", () => {
        const byFolder = solutionsByFolder([p("app"), p("app2")], [p("app2", "A.sln")]);
        assert.deepStrictEqual(byFolder.get(p("app")), []);
        assert.deepStrictEqual(byFolder.get(p("app2")), [p("app2", "A.sln")]);
    });

    test("target: the folder without a solution, the only solution, the remembered one among several", () => {
        assert.strictEqual(solutionTarget(p("app"), [], undefined), p("app"));
        assert.strictEqual(solutionTarget(p("app"), [p("app", "A.sln")], p("lib", "Other.sln")), p("app", "A.sln"));
        const two = [p("app", "A.sln"), p("app", "B.sln")];
        assert.strictEqual(solutionTarget(p("app"), two, p("app", "B.sln")), p("app", "B.sln"));
        assert.strictEqual(solutionTarget(p("app"), two, p("lib", "Lib.sln")), undefined, "a choice of another folder: ask");
        assert.strictEqual(solutionTarget(p("app"), two, undefined), undefined);
    });
});

suite("multi-root workspaces: merged solution model", () => {
    const project = (name: string, dir: string): sm.Project => ({ name, path: p(dir, `${name}.csproj`) }) as unknown as sm.Project;
    const file = (dir: string, name: string, projectPath: string): sm.File => ({ path: p(dir, name), projectPath }) as unknown as sm.File;

    test("projects and files of every folder; the ones listed twice are kept once", () => {
        const app = project("App", "app");
        const lib = project("Lib", "lib");
        const a: sm.Solution = {
            solution: p("app", "App.sln"),
            projects: [app, lib],
            files: [file("app", "Main.axaml", app.path), file("lib", "Theme.axaml", lib.path)],
        };
        const b: sm.Solution = {
            solution: p("lib", "Lib.sln"),
            projects: [{ ...lib }],
            files: [file("lib", "Theme.axaml", lib.path), file("lib", "Other.axaml", lib.path)],
        };
        const merged = mergeSolutions([a, b]);
        assert.strictEqual(merged.solution, a.solution);
        assert.deepStrictEqual(
            merged.projects.map((x) => x.name),
            ["App", "Lib"]
        );
        assert.deepStrictEqual(
            merged.files.map((f) => path.basename(f.path)),
            ["Main.axaml", "Theme.axaml", "Other.axaml"]
        );
        assert.strictEqual(merged.projects[1], lib, "the first listing wins");
    });

    test("a single folder's model is used as it is", () => {
        const only: sm.Solution = { solution: p("a.sln"), projects: [], files: [] };
        assert.strictEqual(mergeSolutions([only]), only);
    });

    test("paths that differ only in case or separators are the same file on Windows", function () {
        if (process.platform !== "win32") {
            this.skip();
        }
        const app = project("App", "app");
        const merged = mergeSolutions([
            { solution: "", projects: [app], files: [] },
            { solution: "", projects: [{ ...app, path: app.path.toUpperCase() }], files: [] },
        ]);
        assert.strictEqual(merged.projects.length, 1);
    });
});
