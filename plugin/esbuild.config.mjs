import esbuild from "esbuild";
import { resolve } from "node:path";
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
        build.onLoad({filter: /^reader$/, namespace: "ownsync"}, async () => {
            const reader = await esbuild.build({entryPoints:["src/import/obsidianMove.ts"], bundle:true,
                format:"iife", globalName:"moveReader", target:"es2018", external, minify:true, write:false, metafile:true});
            // The bundled IIFE is embedded as a JSON string and compiled by new Function on first call,
            // so no device parses the legacy move reader at startup — only a legacy 0.2.6 vault entry does.
            // The module's require is passed in as a parameter: the reader's CJS shim then resolves
            // "obsidian" on every host, whether or not it exposes a global require.
            return {contents:"export function loadMoveReader(){const src=" + JSON.stringify(reader.outputFiles[0].text)
                + ";return new Function('require', src + ';return moveReader;')(require);}",
                watchFiles:Object.keys(reader.metafile.inputs).map(p=>resolve(p))};
        });
    }
};
const options = { plugins:[moveReader], entryPoints: ["src/app/main.ts"], define, outfile: "main.js", bundle: true, format: "cjs", target: "es2018", external, logLevel: "info", minify: true };

if (process.argv.includes("--watch")) await (await esbuild.context({ ...options, minify: false, sourcemap: "inline" })).watch();
else await esbuild.build(options);
