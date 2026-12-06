import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {createJiti} from 'jiti';
import type {TFile} from 'obsidian';

// Android can resolve vault.create / createBinary and leave a 0-byte file.
const leave=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
// Files tells desktop from phone by this class; the phone adapter below is not one.
createRequire(import.meta.url)(leave).FileSystemAdapter??=class FileSystemAdapter {};
const jiti=createJiti(import.meta.url,{alias:{obsidian:leave},tryNative:false});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session.ts');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal.ts');
const {Files}=jiti('../../src/adapter/files.ts') as typeof import('../../src/adapter/files.ts');
const text=new TextEncoder(),decode=(b:ArrayBuffer)=>new TextDecoder().decode(b);
const emptyRef={hash:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',size:0,chunks:[]};

function fixture(kind:'note'|'attachment',emptyWrites:number){
    const path=kind==='note'?'New.md':'New.png',file={path,extension:kind==='note'?'md':'png'} as TFile;
    const disk=new Map<string,ArrayBuffer>();
    let writes=0;
    const claims:{other:boolean;duringSerialize?:()=>Promise<void>|void}={other:false};
    const store=async(p:string,b:ArrayBuffer)=>{disk.set(p,++writes<=emptyWrites?new ArrayBuffer(0):b.slice(0))};
    const adapter={
        stat:async(p:string)=>disk.has(p)?{type:'file',size:disk.get(p)!.byteLength}:null,
        exists:async(p:string)=>disk.has(p),
        readBinary:async(p:string)=>{const b=disk.get(p);if(!b)throw Error('missing');return b.slice(0)},
        writeBinary:store,
    };
    const vault={
        configDir:'.obsidian',adapter,
        getFileByPath:(p:string)=>p===path&&disk.has(p)?file:null,
        async create(p:string,data:string){await store(p,text.encode(data).buffer);return file},
        async createBinary(p:string,data:ArrayBuffer){await store(p,data);return file},
        async process(f:TFile,cb:(s:string)=>string){
            const value=cb(decode(await adapter.readBinary(f.path)));
            await store(f.path,text.encode(value).buffer);return value;
        },
    };
    const workspace={activeEditor:null,getLeavesOfType:()=>[],rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves:()=>{}};
    const app={vault,workspace};
    const incoming=text.encode('incoming bytes');
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        paths:new Map(),byItem:new Map(),byDisk:new Map(),budget:new OpenBudget(1<<20),app,files:new Files(app as never),
        client:{pathClaimed:async()=>claims.other,flushes:0,async flush(){this.flushes++},
            async serialize(_k:string,act:()=>Promise<void>){await claims.duringSerialize?.();return act()},
            emptyAttachment:()=>emptyRef,codec:{attachment:async(ref:{size:number})=>ref.size?incoming:new Uint8Array(0),
            stageAttachment:async(bytes:Uint8Array)=>bytes.length?{hash:'other',size:bytes.length,chunks:[]}:emptyRef}},
    });
    const target=kind==='note'?'incoming text':{hash:'incoming',size:incoming.length,chunks:[]};
    const base={vault:'vault',item:'remote',incarnation:'inc',kind,version:1,epoch:0,rev:2,op:'peer',
        path,deleted:false,content:target,last:{}};
    const q={base,sample:{value:kind==='note'?'':emptyRef,generation:0,diskGeneration:0},target,installed:false};
    const loc={path:null,item:'remote',inc:'inc',kind,disk:undefined,generation:0,diskGeneration:0};
    return {session,loc,q,path,disk,file,claims,incoming,writes:()=>writes,
        bytes:()=>new Uint8Array(disk.get(path)!),expected:kind==='note'?text.encode('incoming text'):incoming};
}

for(const kind of ['note','attachment'] as const){
    test('a silently empty '+kind+' create is rewritten and verified',async()=>{
        const h=fixture(kind,1);
        assert.deepEqual(await h.session['write'](h.loc as never,h.q as never),{kind:'installed'});
        assert.equal(h.writes(),2);
        assert.deepEqual(h.bytes(),h.expected);
        assert.equal(h.loc.path,h.path);
    });
    test((kind==='note'?'a ':'an ')+kind+' create left empty after every rewrite is unfinished, and its reopen binds that empty file',async()=>{
        const h=fixture(kind,Infinity);
        assert.equal((await h.session['write'](h.loc as never,h.q as never)).kind,'unfinished');
        assert.equal(h.writes(),4); // The create, then three verified overwrites.
        assert.equal(h.bytes().length,0);
        // vault.ts records the observed empty write on the projection before it reopens.
        const stored={base:h.q.base,pins:[],writer:'w',previousPath:null,intent:{...h.q,emptied:h.path}};
        const parts=await h.session['attach'](h.q.base as never,stored as never);
        assert.equal(parts.path,h.path);
        assert.deepEqual(parts.adapter.empty,kind==='note'?'':emptyRef);
    });
    test('an existing empty '+kind+' that the incoming item never wrote is not claimed',async()=>{
        const h=fixture(kind,0);
        h.disk.set(h.path,new ArrayBuffer(0)); // Zero creates: the file was there already.
        const stored={base:h.q.base,pins:[],writer:'w',previousPath:null,intent:h.q};
        assert.equal((await h.session['attach'](h.q.base as never,stored as never)).path,null);
        assert.equal(h.writes(),0);
    });
    for(const order of ['owner opened first','owner opens later'] as const)
    test('an empty '+kind+' that another item claims is not claimed ('+order+')',async()=>{
        const h=fixture(kind,Infinity);
        await h.session['write'](h.loc as never,h.q as never);
        if(order==='owner opened first')
            h.session['move']({path:null,item:'local',inc:'i',kind,disk:undefined,generation:0,diskGeneration:0} as never,h.path);
        else h.claims.other=true; // Only its durable row names the path so far.
        const stored={base:h.q.base,pins:[],writer:'w',previousPath:null,intent:{...h.q,emptied:h.path}};
        assert.equal((await h.session['attach'](h.q.base as never,stored as never)).path,null);
    });
    test('an interrupted '+kind+' rename keeps its present source, not an empty destination',async()=>{
        const h=fixture(kind,0),source=kind==='note'?'Old.md':'Old.png';
        h.disk.set(source,text.encode('source').buffer);h.disk.set(h.path,new ArrayBuffer(0));
        const stored={base:h.q.base,pins:[],writer:'w',previousPath:source,intent:h.q};
        assert.equal((await h.session['attach'](h.q.base as never,stored as never)).path,source);
    });
}
test('a created note is verified against the empty file it began as, not an older screen sample',async()=>{
    const h=fixture('note',1);
    Object.assign(h.loc,{disk:'text the path held before it went missing'});
    h.q.sample.value='text the path held before it went missing';
    assert.deepEqual(await h.session['write'](h.loc as never,h.q as never),{kind:'installed'});
    assert.equal(new TextDecoder().decode(h.bytes()),'incoming text');
});
test('modify events from a write that ended unfinished and reopened do not start another batch',async()=>{
    const h=fixture('note',Infinity);
    h.session['move'](h.loc as never,h.path);h.disk.set(h.path,new ArrayBuffer(0));
    // The reopen after 'unfinished' rebinds the item before the queued event is served.
    h.claims.duringSerialize=()=>{h.session['move'](h.loc as never,null);
        h.session['move']({...h.loc,path:null} as never,h.path)};
    for(let i=0;i<3;i++)await h.session['observe'](h.file,h.path,'modify');
    assert.equal((h.session['client'] as unknown as {flushes:number}).flushes,0);
    assert.equal(h.writes(),0);
});
for(const kind of ['note','attachment'] as const)
test('an empty incoming '+kind+' does not adopt an equal empty file another item owns',async()=>{
    const h=fixture(kind,0),empty=kind==='note'?'':emptyRef;
    Object.assign(h.q,{target:empty});Object.assign(h.q.base,{content:empty});
    h.disk.set(h.path,new ArrayBuffer(0));
    h.claims.other=true; // A different durable item owns this zero-byte file.
    const stored={base:h.q.base,pins:[],writer:'w',previousPath:null,intent:h.q};
    assert.equal((await h.session['attach'](h.q.base as never,stored as never)).path,null);
    h.claims.other=false; // Unclaimed, an install that landed before its report is still adopted.
    assert.equal((await h.session['attach'](h.q.base as never,stored as never)).path,h.path);
});
