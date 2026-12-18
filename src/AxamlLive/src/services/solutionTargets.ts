import type * as sm from "../models/solutionModel";
import { isUnder, normalizePath, samePath } from "../util/paths";

/**
 * Multi-root workspaces: what the solution parser runs on, per workspace folder. Each folder can have its own
 * global.json (SDK), so each is parsed by its own parser process and the results are merged. No dependency on vscode.
 */

/** The solution files of each folder: a file belongs to the innermost folder that contains it. */
export function solutionsByFolder(folders: string[], solutions: string[]): Map<string, string[]> {
    const result = new Map<string, string[]>(folders.map((f) => [f, []]));
    for (const sln of solutions) {
        const owner = folders.filter((f) => isUnder(sln, f)).sort((a, b) => normalizePath(b).length - normalizePath(a).length)[0];
        if (owner) {
            result.get(owner)!.push(sln);
        }
    }
    return result;
}

/**
 * What to parse for one folder: its only solution, the remembered choice among several, or the folder itself (the
 * parser then looks for project files in it). Undefined: the user has to choose among several.
 */
export function solutionTarget(folder: string, solutions: string[], remembered: string | undefined): string | undefined {
    if (solutions.length === 0) {
        return folder;
    }
    if (solutions.length === 1) {
        return solutions[0];
    }
    return remembered && solutions.some((s) => samePath(s, remembered)) ? remembered : undefined;
}

/**
 * One model from the models of several folders. A project or file listed by more than one (a folder inside another,
 * a project in two solutions) is kept once, as the first model lists it.
 */
export function mergeSolutions(models: sm.Solution[]): sm.Solution {
    if (models.length === 1) {
        return models[0];
    }
    const projects = new Map<string, sm.Project>();
    const files = new Map<string, sm.File>();
    for (const m of models) {
        for (const p of m.projects ?? []) {
            const key = normalizePath(p.path);
            if (!projects.has(key)) {
                projects.set(key, p);
            }
        }
        for (const f of m.files ?? []) {
            const key = normalizePath(f.path);
            if (!files.has(key)) {
                files.set(key, f);
            }
        }
    }
    return { solution: models[0]?.solution ?? "", projects: [...projects.values()], files: [...files.values()] };
}
