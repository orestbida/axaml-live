import * as fs from "fs-extra";
import * as path from "path";
import { spawn } from "child_process";
import { parseSolutionParserOutput } from "./parserOutput";
import * as vscode from "vscode";

import * as sln from "../models/solutionModel";
import { AppConstants, logger, samePath, isUnder } from "../util/Utilities";
import { getDotnetRuntimePath } from "../runtimeManager";
import { projectFromLaunchConfigurations } from "./launchConfig";
import { collectText } from "../util/lines";
import { mergeSolutions, solutionTarget, solutionsByFolder } from "./solutionTargets";

let _context: vscode.ExtensionContext;
let _model: sln.Solution | undefined;
let _parsing: Promise<sln.Solution | undefined> | undefined;

export function initSolutionService(context: vscode.ExtensionContext) {
    _context = context;
    _model = context.workspaceState.get<sln.Solution>(AppConstants.solutionData);
}

/**
 * Path of the solution JSON consumed by the language server.
 * It is workspace specific (no collisions between projects with the same name, see #171).
 */
export function getSolutionDataFile(context: vscode.ExtensionContext = _context): string {
    const dir = context.storageUri?.fsPath ?? context.globalStorageUri.fsPath;
    return path.join(dir, "solution.json");
}

export function getSolutionModel(): sln.Solution | undefined {
    return _model;
}

let _queued: Promise<sln.Solution | undefined> | undefined;

/**
 * Parses the solution (or project folder) with the SolutionParser tool. A call while a parse runs asks for what
 * changed after that parse started (e.g. a build just wrote the designer host): it gets one more parse after it,
 * shared by all calls that arrive meanwhile.
 */
export function buildSolutionModel(): Promise<sln.Solution | undefined> {
    if (!_parsing) {
        _parsing = parseSolution().finally(() => (_parsing = undefined));
        return _parsing;
    }
    _queued ??= _parsing
        .catch(() => undefined)
        .then(() => {
            _queued = undefined;
            return buildSolutionModel();
        });
    return _queued;
}

/** Returns the model, parsing it first if it doesn't exist yet (joining a parse that is running). */
export async function ensureSolutionModel(): Promise<sln.Solution | undefined> {
    return _model ?? (await (_parsing ?? buildSolutionModel()));
}

const solutionGlob = "**/*.{sln,slnx}";
const solutionExclude = "**/{bin,obj,node_modules,.git}/**";

/** Solution chosen per workspace folder (folder path -> solution path). */
function rememberedSolutions(): Record<string, string> {
    return _context.workspaceState.get<Record<string, string>>(AppConstants.selectedSolutions, {});
}

async function rememberSolution(folder: string, solution: string) {
    await _context.workspaceState.update(AppConstants.selectedSolutions, { ...rememberedSolutions(), [folder]: solution });
}

/**
 * What the solution parser runs on: per workspace folder (all folders of a multi-root workspace) its solution
 * (`.sln` or `.slnx`, #162), or the folder itself when it has none (the parser scans it for project files). When a
 * folder has several solutions, the user is asked once and the choice is remembered (#101).
 */
async function getSolutionTargets(): Promise<string[]> {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
    const files = (await vscode.workspace.findFiles(solutionGlob, solutionExclude)).map((f) => f.fsPath);
    const legacy = _context.workspaceState.get<string>(AppConstants.selectedSolution); // single choice of earlier versions
    const targets: string[] = [];
    for (const [folder, solutions] of solutionsByFolder(folders, files)) {
        const remembered = rememberedSolutions()[folder] ?? legacy;
        targets.push(solutionTarget(folder, solutions, remembered) ?? (await pickSolution(folder, solutions)));
    }
    return targets;
}

export async function selectSolution(): Promise<string | undefined> {
    const files = await vscode.workspace.findFiles(solutionGlob, solutionExclude);
    if (files.length === 0) {
        vscode.window.showInformationMessage("No .sln or .slnx files found in the workspace.");
        return;
    }
    const picked = await vscode.window.showQuickPick(
        files
            .map((f) => f.fsPath)
            .sort((a, b) => a.length - b.length)
            .map((f) => ({ label: path.basename(f), description: vscode.workspace.asRelativePath(f), path: f })),
        { placeHolder: "Select the solution to use for the Avalonia previewer" }
    );
    if (!picked) {
        return undefined;
    }
    // the choice is for the folder that holds it; other folders keep theirs
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(picked.path))?.uri.fsPath;
    const owner = folder && solutionsByFolder([folder], [picked.path]).get(folder)?.length ? folder : undefined;
    if (owner) {
        await rememberSolution(owner, picked.path);
    }
    await buildSolutionModel();
    return picked.path;
}

async function pickSolution(folder: string, solutions: string[]): Promise<string> {
    const sorted = [...solutions].sort((a, b) => a.length - b.length);
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const picked = await vscode.window.showQuickPick(
        sorted.map((f) => ({ label: path.basename(f), description: vscode.workspace.asRelativePath(f), path: f })),
        {
            placeHolder: `Multiple solutions found${multiRoot ? ` in ${path.basename(folder)}` : ""}. Select the one to use for the Avalonia previewer`,
        }
    );
    const result = picked?.path ?? sorted[0];
    await rememberSolution(folder, result);
    return result;
}

let _parses = 0;

/** How many times the solution was parsed (debug state). */
export function parseCount(): number {
    return _parses;
}

async function parseSolution(): Promise<sln.Solution | undefined> {
    _parses++;
    const targets = await getSolutionTargets();
    if (!targets.length) {
        logger.warn("No workspace folder; nothing to parse.");
        return undefined;
    }

    // each folder by its own parser (each can pin its own SDK in global.json); a folder that fails does not hide the
    // projects of the others
    const results = await Promise.allSettled(targets.map((t) => parseTarget(t)));
    const parsed = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [{ target: targets[i], reason: r.reason }] : []));
    if (!parsed.length) {
        throw failed[0].reason;
    }
    failed.forEach((f) => logger.warn(`Failed to parse ${f.target}: ${f.reason}`));
    const model = mergeSolutions(parsed);
    _model = model;
    await _context.workspaceState.update(AppConstants.solutionData, model);

    const dataFile = getSolutionDataFile();
    await fs.ensureDir(path.dirname(dataFile));
    // written next to it and renamed: the language server must never read a half-written file
    const tmp = `${dataFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(model, null, 2), "utf-8");
    await fs.move(tmp, dataFile, { overwrite: true });

    logger.info(
        `Solution parsed: ${model.projects.length} project(s), ${model.files.length} XAML file(s)` +
            (targets.length > 1 ? ` from ${parsed.length} of ${targets.length} workspace folders` : "")
    );
    return model;
}

async function parseTarget(solutionPath: string): Promise<sln.Solution> {
    const parserLocation = path.join(_context.extensionPath, "solutionParserTool", "SolutionParser.dll");
    const dotnet = await getDotnetRuntimePath();

    const json = await new Promise<string>((resolve, reject) => {
        // no shell: arguments with spaces are passed safely (#41, #43)
        const parser = spawn(dotnet, [parserLocation, solutionPath], { env: process.env });
        logger.info(`Parsing solution: ${solutionPath}`);
        // decoded once at the end: a non-ASCII path (e.g. a Cyrillic user name) can be cut between chunks
        const out = collectText(parser.stdout);
        const err = collectText(parser.stderr);
        parser.on("error", (e) => reject(e));
        parser.on("close", (code) => {
            const stdout = out();
            const stderr = err();
            if (stderr.trim()) {
                code === 0 ? logger.info(stderr.trim()) : logger.warn(stderr.trim());
            }
            if (code === 0) {
                resolve(stdout);
            } else {
                reject(new Error(stderr.trim() || `Solution parser exited with code ${code}`));
            }
        });
    });

    return parseSolutionParserOutput(json) as sln.Solution;
}

/**
 * Finds the file in the solution model.
 * Paths are compared case-insensitively on Windows (VS Code lowercases the drive letter).
 * Files created after the last parse are matched to the project whose folder contains them.
 */
/** True for a file the solution lists as Avalonia XAML (AvaloniaXaml item), e.g. a .xaml file of an Avalonia project. */
export function isAvaloniaXamlFile(filePath: string, solution = _model): boolean {
    return !!solution?.files.some((f) => samePath(f.path, filePath));
}

export function getFileDetails(filePath: string, solution = _model): sln.File | undefined {
    if (!solution) {
        return undefined;
    }
    const file = solution.files.find((f) => samePath(f.path, filePath));
    if (file) {
        return file;
    }

    const owner = solution.projects
        .filter((p) => p.directoryPath && isUnder(filePath, p.directoryPath))
        .sort((a, b) => b.directoryPath.length - a.directoryPath.length)[0];

    return owner ? { path: filePath, targetPath: owner.targetPath, projectPath: owner.path } : undefined;
}

function isExecutable(p: sln.Project) {
    return p.outputType === "WinExe" || p.outputType === "Exe";
}

/**
 * Picks the executable project that hosts the given file:
 * the file's own project if it is executable, otherwise an executable that references it
 * (e.g. the Desktop head of an `avalonia.xplat` solution, #155).
 */
export function getExecutableProject(solution: sln.Solution, file?: sln.File): sln.Project | undefined {
    const exes = solution.projects.filter(isExecutable);

    // explicit choice (#207, #200, #171): e.g. a test/host project for plugin libraries that no executable references
    const preferred = getPreferredHost();
    if (preferred) {
        const host = exes.find((p) => p.name === preferred.name || samePath(p.path, preferred.name));
        if (host) {
            lastHostSource = preferred.source;
            return host;
        }
        logger.warn(`Previewer host project "${preferred.name}" not found among executable projects; using automatic selection.`);
    }

    // the project started by the launch configuration (opt-in)
    if (vscode.workspace.getConfiguration("axamlLive.previewer").get<boolean>("syncWithLaunchConfig", false)) {
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            const configs = vscode.workspace.getConfiguration("launch", folder.uri).get<any[]>("configurations", []);
            const host = projectFromLaunchConfigurations(configs, exes, folder.uri.fsPath);
            if (host) {
                lastHostSource = "launch.json";
                return host;
            }
        }
    }

    lastHostSource = "automatic";
    const withDesigner = exes.filter((p) => p.designerHostPath);
    const candidates = withDesigner.length ? withDesigner : exes;

    if (file) {
        const own = candidates.find((p) => samePath(p.path, file.projectPath));
        if (own) {
            return own;
        }
        const referencing = candidates.filter((p) => referencesProject(solution, p, file.projectPath, new Set()));
        if (referencing.length) {
            return referencing.find((p) => /desktop/i.test(p.name)) ?? referencing[0];
        }
    }
    return candidates.find((p) => /desktop/i.test(p.name)) ?? candidates[0];
}

/** How the last host project was chosen: picked, setting, launch.json or automatic. */
export let lastHostSource = "automatic";

/** Host chosen with "Select previewer host project" (workspace) or the `axamlLive.previewer.hostProject` setting. */
function getPreferredHost(): { name: string; source: string } | undefined {
    const picked = _context?.workspaceState.get<string>(AppConstants.previewerHost);
    if (picked) {
        return { name: picked, source: "picked" };
    }
    const setting = vscode.workspace.getConfiguration("axamlLive.previewer").get<string>("hostProject", "").trim();
    return setting ? { name: setting, source: "setting" } : undefined;
}

/** Lets the user pick the executable project that hosts the previewer; "Automatic" clears the choice. */
export async function selectPreviewerHost(): Promise<boolean> {
    const model = await ensureSolutionModel();
    const exes = model?.projects.filter(isExecutable) ?? [];
    if (!exes.length) {
        vscode.window.showInformationMessage("No executable projects (OutputType WinExe/Exe) found.");
        return false;
    }
    const current = getPreferredHost()?.name;
    const items = [
        { label: "Automatic", description: "project that references the file, Desktop head preferred", value: "" },
        ...exes.map((p) => ({
            label: p.name,
            description: vscode.workspace.asRelativePath(p.path) + (p.designerHostPath ? "" : " (not built)"),
            value: p.name,
        })),
    ].map((i) => ({ ...i, picked: i.value === (current ?? "") }));
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `Previewer host project (current: ${current ?? "Automatic"})` });
    if (!picked) {
        return false;
    }
    await _context.workspaceState.update(AppConstants.previewerHost, picked.value || undefined);
    return true;
}

/** True when `host` references the project at `projectPath`, directly or transitively. */
export function isProjectReferencedBy(solution: sln.Solution, host: sln.Project, projectPath: string): boolean {
    return referencesProject(solution, host, projectPath, new Set());
}

function referencesProject(solution: sln.Solution, from: sln.Project, target: string, seen: Set<string>): boolean {
    if (seen.has(from.path)) {
        return false;
    }
    seen.add(from.path);
    for (const ref of from.projectReferences ?? []) {
        if (samePath(ref, target)) {
            return true;
        }
        const refProject = solution.projects.find((p) => samePath(p.path, ref));
        if (refProject && referencesProject(solution, refProject, target, seen)) {
            return true;
        }
    }
    return false;
}
