import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import * as fs from "fs-extra";

/** Runtime identifiers whose `runtimes/<rid>` folders the current machine can load, most specific first. */
export function platformRids(platform = process.platform, arch = process.arch): string[] {
    const a = arch === "ia32" ? "x86" : arch;
    switch (platform) {
        case "win32":
            return [`win-${a}`, "win"];
        case "darwin":
            return [`osx-${a}`, "osx", "unix"];
        default:
            return [`linux-${a}`, "linux", "unix"];
    }
}

interface NativeFile {
    relative: string;
    size: number;
    mtimeMs: number;
}

async function listFiles(runtimesDir: string, rids: string[]): Promise<NativeFile[]> {
    const files: NativeFile[] = [];
    const walk = async (dir: string) => {
        for (const e of await fs.readdir(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
                await walk(p);
            } else {
                const st = await fs.stat(p);
                files.push({ relative: path.relative(runtimesDir, p), size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    };
    for (const rid of rids) {
        await walk(path.join(runtimesDir, rid));
    }
    return files;
}

/** Every file of the listing is in the cache with its size (an interrupted copy or cleanup leaves files out). */
async function cacheIsComplete(cache: string, files: NativeFile[]): Promise<boolean> {
    for (const f of files) {
        const st = await fs.stat(path.join(cache, f.relative)).catch(() => undefined);
        if (!st || st.size !== f.size) {
            return false;
        }
    }
    return true;
}

/**
 * Copies this platform's `runtimes/<rid>` folders once into a cache keyed by their content (names, sizes,
 * timestamps) and returns it. The cache is never written by builds, so the previewer can keep native libraries
 * loaded while `dotnet build` updates the project's bin (a link to bin/runtimes locked them). A cache that lost files
 * is made again: the designer cannot start without them. Old caches are removed after a week; they may be in use by
 * previewers of other VS Code windows.
 */
export async function nativeRuntimesCache(
    runtimesDir: string,
    log: (message: string) => void = () => undefined,
    root = path.join(os.tmpdir(), "avalonia-previewer", "runtimes")
): Promise<string> {
    const rids = platformRids().filter((rid) => fs.existsSync(path.join(runtimesDir, rid)));
    const files = await listFiles(runtimesDir, rids);
    const listing = files.map((f) => `${f.relative}|${f.size}|${f.mtimeMs}`);
    const hash = crypto.createHash("sha1").update(listing.sort().join("\n")).digest("hex").substring(0, 16);
    const cache = path.join(root, hash);
    if ((await fs.pathExists(cache)) && !(await cacheIsComplete(cache, files))) {
        // moved aside first: a previewer of another window may still hold its remaining files
        const broken = `${cache}.broken.${process.pid}.${Date.now()}`;
        await fs.rename(cache, broken).catch(() => undefined);
        await fs.remove(broken).catch(() => undefined);
        log("The previewer's native runtimes cache was incomplete; making it again.");
    }
    if (!(await fs.pathExists(cache))) {
        const tmp = `${cache}.${process.pid}.${Date.now()}`;
        for (const rid of rids) {
            await fs.copy(path.join(runtimesDir, rid), path.join(tmp, rid));
        }
        await fs.ensureDir(tmp);
        try {
            await fs.rename(tmp, cache);
        } catch {
            await fs.remove(tmp).catch(() => undefined); // another window created it meanwhile
        }
        log(`Cached native runtimes (${rids.join(", ")}) for the previewer.`);
    }
    // best effort cleanup of caches (and leftovers of interrupted copies) unused for a week
    for (const name of await fs.readdir(root).catch(() => [] as string[])) {
        const p = path.join(root, name);
        const st = await fs.stat(p).catch(() => undefined);
        if (p !== cache && st && Date.now() - st.mtimeMs > 7 * 24 * 3600 * 1000) {
            await fs.remove(p).catch(() => undefined);
        }
    }
    await fs.utimes(cache, new Date(), new Date()).catch(() => undefined);
    return cache;
}

/**
 * Removes a shadow dir. The `runtimes` link is unlinked first so its target (the shared cache) is never touched; when
 * the link cannot be removed the dir is left for a later cleanup rather than deleted recursively through the link.
 */
export async function removeShadowDir(dir: string) {
    const link = path.join(dir, "runtimes");
    const st = await fs.lstat(link).catch(() => undefined);
    if (st?.isSymbolicLink()) {
        await fs.unlink(link); // throws: the dir is kept
    }
    await fs.remove(dir);
}
