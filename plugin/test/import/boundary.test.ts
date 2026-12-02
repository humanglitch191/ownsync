import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build, type BuildOptions } from 'esbuild';

const options: BuildOptions = {
    absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)),
    bundle: true, minify: true, platform: 'browser', format: 'esm', target: 'es2020', metafile: true, write: false,
    external: ['obsidian'], logLevel: 'silent'
};
const yjs = /(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?yjs\//;
const editorOrProvider = /(?:^|\/)node_modules\/(?:y-(?:protocols|indexeddb|codemirror[^/]*)|@codemirror\/[^/]+)\//;

test('live engine has no transitive runtime import of the importer, Yjs, provider or editor binding', async () => {
    const r = await build({ ...options, entryPoints: ['src/engine/**/*.ts'], outdir: 'unused' });
    const inputs = Object.keys(r.metafile!.inputs);
    assert.ok(inputs.some(p => p.endsWith('engine/client/vault.ts')));
    assert.deepEqual(inputs.filter(p => yjs.test(p) || editorOrProvider.test(p) || p.includes('src/import/')), []);
});
test('standalone importer size and dependency boundary, ES2020 browser ESM', async t => {
    for (const path of ['src/import/yState.ts', 'src/import/store.ts']) {
        const r = await build({ ...options, entryPoints: [path] });
        const inputs = Object.keys(r.metafile!.inputs);
        assert.ok(inputs.some(p => yjs.test(p)));
        assert.deepEqual(inputs.filter(p => editorOrProvider.test(p) || p.includes('src/engine/')), []);
        const bytes = r.outputFiles![0]!.contents;
        t.diagnostic(path + ' ' + bytes.length + ' minified bytes, ' + gzipSync(bytes, { level: 9 }).length + ' gzip bytes');
    }
});
