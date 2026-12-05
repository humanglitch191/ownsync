import esbuild from "esbuild";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

// Obsidian provides these at runtime; bundling a second copy of CodeMirror breaks the editor.
const external = ["obsidian", "electron", "@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/common", "node:*", ...builtinModules];
const allowance = process.env.OWNSYNC_OPEN_BYTES;
if (allowance !== undefined && (!Number.isSafeInteger(Number(allowance)) || Number(allowance) <= 0))
    throw Error("OWNSYNC_OPEN_BYTES must be a positive safe integer");
if (allowance === undefined && !process.argv.includes("--watch")) throw Error("OWNSYNC_OPEN_BYTES is required");
const define = { OWNSYNC_OPEN_BYTES: allowance === undefined ? "undefined" : String(Number(allowance)) };
// Obsidian distributes one JavaScript file. Only entering a legacy vault initializes this bundle.
const moveReader = {
    name: "move-reader",
    setup(build) {
        build.onResolve({filter: /^ownsync:move-reader$/}, () => ({path: "reader", namespace: "ownsync"}));
        // esbuild tracks this dependency and emits a deferred initializer in the same CJS bundle.
        build.onLoad({filter: /^reader$/, namespace: "ownsync"}, () => ({
            contents: 'export function loadMoveReader() { return require("./src/import/obsidianMove.ts"); }',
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
const options = { plugins:[moveReader], entryPoints: ["src/app/main.ts"], define, outfile: "main.js", bundle: true, format: "cjs", target: "es2018", external, logLevel: "info", minify: true };

if (process.argv.includes("--watch")) await (await esbuild.context({ ...options, minify: false, sourcemap: "inline" })).watch();
else await esbuild.build(options);
