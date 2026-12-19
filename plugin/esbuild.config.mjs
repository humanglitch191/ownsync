import esbuild from "esbuild";
import { lstat, realpath, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

import { parseArgs } from "node:util";

const { values: args } = parseArgs({ options: {
    watch: { type: "boolean" }, variant: { type: "string", default: "complete" },
    outfile: { type: "string" }, metafile: { type: "string" },
    "checkpoint-notes": { type: "boolean", default: false },
} });
if (!["complete", "daily"].includes(args.variant)) throw Error("Unknown bundle variant: " + args.variant);
const daily = args.variant === "daily";
const experimental = daily || args["checkpoint-notes"];
const outfile = args.outfile ?? "main.js";
// Normalize parent symlinks even for an output that esbuild has yet to create.
async function canonicalPath(path) {
    try { return await realpath(path); }
    catch (e) {
        if (e.code !== "ENOENT") throw e;
        return join(await canonicalPath(dirname(path)), basename(path));
    }
}
async function outputPath(path) {
    const info = await lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
    if (info && (info.isSymbolicLink() || info.nlink > 1)) throw Error("Use an unlinked output file: " + path);
    return canonicalPath(resolve(path));
}
const bundlePath = experimental || args.metafile ? await outputPath(outfile) : resolve(outfile);
const mainPath = await canonicalPath(fileURLToPath(new URL("main.js", import.meta.url)));
if (experimental && (!args.outfile || bundlePath === mainPath))
    throw Error("The experimental build requires a separate --outfile");
const metadataPath = args.metafile && await outputPath(args.metafile);
if (metadataPath === mainPath || metadataPath === bundlePath) throw Error("Use a separate --metafile");

// Obsidian provides these at runtime; bundling a second copy of CodeMirror breaks the editor.
const external = ["obsidian", "electron", "@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/common", "node:*", ...builtinModules];
const allowance = process.env.OWNSYNC_OPEN_BYTES;
if (allowance !== undefined && (!Number.isSafeInteger(Number(allowance)) || Number(allowance) <= 0))
    throw Error("OWNSYNC_OPEN_BYTES must be a positive safe integer");
if (allowance === undefined && !args.watch) throw Error("OWNSYNC_OPEN_BYTES is required");
const define = { OWNSYNC_OPEN_BYTES: allowance === undefined ? "undefined" : String(Number(allowance)),
    OWNSYNC_CREATE_CHECKPOINT_VAULT: String(args["checkpoint-notes"]) };
// Obsidian distributes one JavaScript file. Only entering a legacy vault initializes this bundle.
const moveReader = {
    name: "move-reader",
    setup(build) {
        build.onResolve({filter: /^ownsync:move-reader$/}, () => ({path: "reader", namespace: "ownsync"}));
        // esbuild tracks this dependency and emits a deferred initializer in the same CJS bundle.
        build.onLoad({filter: /^reader$/, namespace: "ownsync"}, () => ({
            contents: daily
                ? 'export function loadMoveReader() { throw Error("This lightweight daily build cannot migrate a legacy vault. Install the complete Ownsync build on this device, finish the migration, then switch back to the daily build."); }'
                : 'export function loadMoveReader() { return require("./src/import/obsidianMove.ts"); }',
            resolveDir: fileURLToPath(new URL(".", import.meta.url)),
        }));
        // Use lib0's in-memory storage for the legacy reader, even in a browser.
        build.onLoad({filter: /[\\/]node_modules[\\/]lib0[\\/]storage\.js$/, namespace: "file"}, async ({path}) => {
            const {code} = await esbuild.transform(await readFile(path, "utf8"), {
                define: { localStorage: "undefined" },
            });
            return {contents: code, resolveDir: dirname(path), watchFiles: [path]};
        });
    }
};
const options = { plugins:[moveReader], entryPoints: ["src/app/main.ts"], define, outfile: bundlePath, metafile: !!metadataPath, bundle: true, format: "cjs", target: "es2018", external, logLevel: "info", minify: true };

if (args.watch) await (await esbuild.context({ ...options, minify: false, sourcemap: "inline" })).watch();
else {
    const result = await esbuild.build(options);
    if (metadataPath) await writeFile(metadataPath, JSON.stringify(result.metafile, null, 2) + "\n");
}
