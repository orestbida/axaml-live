import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import * as fs from "fs-extra";
import { nativeRuntimesCache, platformRids, removeShadowDir } from "../../services/nativeRuntimes";

suite("previewer native runtimes cache", () => {
    let base: string;
    let runtimes: string;
    let root: string;
    const rid = platformRids()[0];
    const lib = (dir: string) => path.join(dir, rid, "native", "libSkiaSharp.bin");

    setup(async () => {
        base = await fs.mkdtemp(path.join(os.tmpdir(), "axaml-live-runtimes-"));
        runtimes = path.join(base, "bin", "runtimes");
        root = path.join(base, "cache");
        await fs.outputFile(lib(runtimes), "native code");
        await fs.outputFile(path.join(runtimes, "some-other-os", "native", "x.so"), "not for this machine");
    });

    teardown(() => fs.remove(base));

    test("this platform's native files are copied once; the same output reuses the cache", async () => {
        const cache = await nativeRuntimesCache(runtimes, undefined, root);
        assert.strictEqual(await fs.readFile(lib(cache), "utf8"), "native code");
        assert.ok(!(await fs.pathExists(path.join(cache, "some-other-os"))), "other platforms are not copied");
        assert.strictEqual(await nativeRuntimesCache(runtimes, undefined, root), cache);
    });

    test("a cache that lost files (interrupted cleanup) is made again", async () => {
        const cache = await nativeRuntimesCache(runtimes, undefined, root);
        await fs.remove(lib(cache)); // the folders stay, the library is gone: the designer could not start
        const messages: string[] = [];
        const again = await nativeRuntimesCache(runtimes, (m) => messages.push(m), root);
        assert.strictEqual(again, cache);
        assert.strictEqual(await fs.readFile(lib(again), "utf8"), "native code");
        assert.ok(
            messages.some((m) => m.includes("incomplete")),
            messages.join(" | ")
        );
    });

    test("removing a shadow copy never deletes the shared cache it links to", async () => {
        const cache = await nativeRuntimesCache(runtimes, undefined, root);
        const shadow = path.join(base, "shadow");
        await fs.outputFile(path.join(shadow, "App.dll"), "app");
        await fs.symlink(cache, path.join(shadow, "runtimes"), process.platform === "win32" ? "junction" : "dir");
        await removeShadowDir(shadow);
        assert.ok(!(await fs.pathExists(shadow)));
        assert.strictEqual(await fs.readFile(lib(cache), "utf8"), "native code");
    });
});
