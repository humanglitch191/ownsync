import 'fake-indexeddb/auto';
import '../sim.ts';
import { VaultKeys } from '../../src/keys';
import { IdbStore } from '../../src/idbStore';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const root=fileURLToPath(new URL('../../',import.meta.url));
const require=createRequire(new URL('../../package.json',import.meta.url));
function request<T>(r:IDBRequest<T>):Promise<T>{return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}

// Esbuild's import list cannot see window.require calls. Check the shipped code too.
function assertVaultOnly(bytes:Buffer) {
    assert.doesNotMatch(bytes.toString(), /["'](?:node:)?fs(?:\/promises)?["']|\b(?:window|globalThis)\.require\b/);
}

test('packaging03 real complete and opt-in daily builds are reproducible, single-file and guarded',async t=>{
    const scratch=mkdtempSync(join(tmpdir(),'ownsync-packaging03-'));
    t.after(()=>rmSync(scratch,{recursive:true,force:true}));
    const main=join(root,'main.js');
    const original=existsSync(main)?readFileSync(main):undefined;
    const run=(args:string[])=>spawnSync(process.execPath,['esbuild.config.mjs',...args],{
        cwd:root,env:{...process.env,OWNSYNC_OPEN_BYTES:'41943040'},encoding:'utf8',
    });
    const builds=new Map<string,Buffer>();
    for(const variant of ['complete','daily']){
        for(const pass of [1,2]){
            const outfile=join(scratch,variant+pass+'.cjs'), meta=outfile+'.json';
            // Omit the variant flag to exercise the official default.
            const args=variant==='daily'?['--variant=daily']:[];
            const result=run([...args,'--outfile='+outfile,'--metafile='+meta]);
            assert.equal(result.status,0,result.stderr);
            const bytes=readFileSync(outfile);
            assertVaultOnly(bytes);
            const metadata=JSON.parse(readFileSync(meta,'utf8'));
            const inputs=Object.keys(metadata.inputs) as string[];
            assert.ok(!inputs.some(p=>p.includes('desktopBackup')));
            assert.doesNotMatch(bytes.toString(),/window\.require\(["'](?:node:)?fs(?:\/promises)?["']\)|\.statfs\(/);
            const legacy=inputs.filter(p=>/node_modules\/(yjs|lib0)\//.test(p)||p.endsWith('src/import/obsidianMove.ts'));
            if(variant==='daily')assert.deepEqual(legacy,[]);
            else {
                assert.ok(legacy.some(p=>p.includes('node_modules/yjs/')));
                assert.ok(legacy.some(p=>p.includes('node_modules/lib0/')));
                assert.ok(legacy.some(p=>p.endsWith('src/import/obsidianMove.ts')));
            }
            assert.equal(Object.keys(metadata.outputs).length,1);
            // Only host-provided modules remain external; there is no reader chunk to fetch.
            for(const output of Object.values(metadata.outputs) as {imports:{path:string;external:boolean}[]}[])
                for(const entry of output.imports){assert.equal(entry.external,true);assert.match(entry.path,/^(?:obsidian|@codemirror\/(?:state|view|language)|@lezer\/common)$/)}
            if(pass===1){builds.set(variant,bytes);t.diagnostic(variant+': '+bytes.length+' minified bytes; '+gzipSync(bytes,{level:9}).length+' gzip bytes')}
            else assert.deepEqual(bytes,builds.get(variant),'reproducible '+variant);
        }
    }
    assert.ok(builds.get('daily')!.length<builds.get('complete')!.length);
    assert.notEqual(run(['--variant=daily']).status,0);
    assert.notEqual(run(['--variant=daily','--outfile=main.js']).status,0);
    assert.notEqual(run(['--variant=typo']).status,0);
    const experimental=join(scratch,'checkpoint.cjs');
    for(const args of [[],['--outfile=./main.js'],['--outfile='+experimental,'--metafile=main.js'],
        ['--outfile='+experimental,'--metafile='+experimental]]) {
        const denied=run(['--checkpoint-notes',...args]);
        assert.notEqual(denied.status,0);
        assert.match(denied.stderr,/separate --(outfile|metafile)/);
        assert.equal(existsSync(experimental),false);
    }
    const candidate=run(['--checkpoint-notes','--outfile='+experimental]);
    assert.equal(candidate.status,0,candidate.stderr);
    assertVaultOnly(readFileSync(experimental));
    assert.deepEqual(existsSync(main)?readFileSync(main):undefined,original);
    assert.equal(readdirSync(scratch).length,9);

    // Execute the actual minified daily artifact with Obsidian's test host.
    const module={exports:{} as {default:new (...args:unknown[])=>any}};
    const host=require(join(root,'test/leave-obsidian.cjs'));
    new Function('require','module','exports',builds.get('daily')!.toString())(
        (name:string)=>name==='obsidian'?host:require(name),module,module.exports);
    const vault='a'.repeat(32), legacyName='ownsync:'+vault;
    const opening=indexedDB.open(legacyName,1);
    opening.onupgradeneeded=()=>opening.result.createObjectStore('kv');
    const db=await request(opening);
    const tx=db.transaction('kv','readwrite');
    await request(tx.objectStore('kv').put({legacy:'untouched'},'keys'));
    db.close();
    const opens:string[]=[];
    const originalOpen=indexedDB.open.bind(indexedDB);
    t.mock.method(indexedDB,'open',(name:string,version?:number)=>{opens.push(name);return originalOpen(name,version)});
    const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected network request')});
    const worker='https://never-connect.invalid';
    const plugin=new module.exports.default();
    plugin.app={appId:'packaging03'};
    plugin.settings={...plugin.settings,host:worker,vaultId:vault};
    const dailyUpgrade={active:true,ready:false,vaultId:vault};
    plugin.localUpgrade=dailyUpgrade;
    await assert.rejects(plugin.start(worker,vault,dailyUpgrade),/Install the complete Ownsync build.*finish the migration/);
    assert.equal(network.mock.callCount(),0);
    assert.deepEqual(opens,['ownsync-engine:packaging03:'+vault], 'no legacy read or client database opened');
    const check=await request(originalOpen(legacyName,1));
    assert.deepEqual(await request(check.transaction('kv').objectStore('kv').get('keys')),{legacy:'untouched'});
    check.close();
    await request(indexedDB.deleteDatabase(legacyName));
    await request(indexedDB.deleteDatabase('ownsync-engine:packaging03:'+vault));

    // Capture the first connection URL produced by each actual packaged owner session.
    const identity='ownsync-engine:packaging03:'+vault;
    const saved=await VaultKeys.prepare(vault,new Map([[0,new Uint8Array(32)]]),{});
    const store=new IdbStore(identity);
    await store.replaceReplica(saved.state);
    await store.close();
    const urls:string[]=[];
    class Capture { constructor(url:string){urls.push(url)} }
    const realSocket=globalThis.WebSocket;
    globalThis.WebSocket=Capture as unknown as typeof WebSocket;
    t.after(()=>{globalThis.WebSocket=realSocket});
    for(const [bytes,mode] of [[builds.get('complete')!,'sync'],[readFileSync(experimental),'create']] as const){
        const packaged={exports:{} as typeof module.exports};
        new Function('require','module','exports',bytes.toString())(
            (name:string)=>name==='obsidian'?host:require(name),packaged,packaged.exports);
        const instance=new packaged.exports.default();
        instance.app={appId:'packaging03',vault:{},loadLocalStorage:()=>null,
            secretStorage:{getSecret:(id:string)=>id==='ownsync-owner-code'?'aa'.repeat(32):saved.ring}};
        instance.settings={...instance.settings,host:worker,vaultId:vault,createdHere:vault};
        const upgrade={active:true,ready:false,vaultId:vault};
        instance.localUpgrade=upgrade;
        instance.manifest={version:'0.3.0'};
        instance.setSession=(session:{transport:{connect():void};keys:VaultKeys})=>{
            session.transport.connect();
            if(mode==='create'){
                const Transport=session.transport.constructor as new(...args:unknown[])=>{connect():void};
                new Transport(worker,session.keys,{status(){}},new Uint8Array(32),undefined,false).connect();
                assert.equal(new URL(urls.pop()!).searchParams.get('checkpointNotes'),'sync');
            }
            throw Error('Captured packaged connection');
        };
        await assert.rejects(instance.start(worker,vault,upgrade),/Captured packaged connection/);
        assert.equal(new URL(urls.pop()!).searchParams.get('checkpointNotes'),mode);
    }
    await IdbStore.erase(identity);
});
