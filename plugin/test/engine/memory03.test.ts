/// <reference lib="es2021.weakref" />
import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createJiti} from 'jiti';
import {fileURLToPath} from 'node:url';
import type {App,TFile} from 'obsidian';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {VaultKeys} from '../../src/keys';

const jiti=createJiti(import.meta.url,{alias:{obsidian:fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url))},tryNative:false,moduleCache:false});
const api=jiti('../adapter/obsidian-api.cjs');
Object.assign(jiti('obsidian'),api);
const {EditorState}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');
const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

const id=(n:number)=>n.toString(16).padStart(32,'0');
const key=(n:number)=>'item/'+JSON.stringify([id(0),id(n),id(1)]);
const count=96,path=(n:number)=>n+'.md';
const body=(n:number)=>'File '+n+'\r\n'+'ü'.repeat([128,4096,32768,65536][n%4]!);
async function start(name:string,files:Map<string,string>,seed:boolean){
    const db=new ClientDatabase(name),typing=new TypingStore(crypto.randomUUID(),indexedDB,error=>{throw error});
    const doc=Object.assign(new EventTarget(),{hidden:false,querySelectorAll:()=>[]});
    const tfiles=new Map([...files.keys()].map(p=>[p,{path:p,extension:'md',stat:{
        mtime:10,get size(){return new TextEncoder().encode(files.get(p)!).length}
    }} as TFile]));
    const leaves:{view:InstanceType<typeof api.MarkdownView>;getViewState:()=>{type:string}}[]=[];
    const reads:string[]=[];
    let beforeDiscovery:string[]|undefined;
    const app={workspace:{on(){},rootSplit:{doc},getActiveFile:()=>tfiles.get(path(count-1)),
        getLeavesOfType:()=>leaves,iterateAllLeaves:(visit:(entry:unknown)=>void)=>leaves.forEach(visit)},
        vault:{on(){},configDir:'.obsidian',getFileByPath:(p:string)=>tfiles.get(p)??null,adapter:{
            list:async()=>{beforeDiscovery??=[...reads];return {files:[...files.keys()],folders:[]}},
            stat:async(p:string)=>files.has(p)?{type:'file',size:tfiles.get(p)!.stat.size,mtime:10}:null,
            readBinary:async(p:string)=>{reads.push(p);return new TextEncoder().encode(files.get(p)!).buffer}
        }}} as unknown as App;
    const openEditor=(n:number)=>{
        const file=tfiles.get(path(n))!;
        const cm={state:EditorState.create({doc:files.get(file.path),extensions:api.editorInfoField.init(()=>({app,file}))})} as EditorView;
        leaves.push({view:Object.assign(new api.MarkdownView(),{file,editor:{cm},getMode:()=>'source',containerEl:{ownerDocument:doc}}),
            getViewState:()=>({type:'markdown'})});
        return cm;
    };
    const visible=[count-2,count-1].map(openEditor);
    const errors:unknown[]=[],keys={vaultId:new Uint8Array(16),keyFor:()=>new Uint8Array(32),epoch:0,state:{}} as unknown as VaultKeys;
    const s=new VaultSession(app,'',keys,db,typing,'test',new OpenBudget(8<<20),{
        status(){},notice:async()=>{},durability(){},problem:(_,e)=>errors.push(e),deviceName:()=>'test'
    });
    const inputs:WeakRef<object>[]=[];
    if(global.gc){
        const adapter=s.client['adapter'],attach=adapter.attach.bind(adapter);
        adapter.attach=(head,read,stored,owner,shared)=>{
            inputs.push(new WeakRef(head));
            if(stored)inputs.push(new WeakRef(stored));
            return attach(head,read,stored,owner,shared);
        };
    }
    Object.assign(s,{load(){},unload(){},registerEvent(){},registerDomEvent(){}});
    if(seed)for(let n=0;n<count;n++){
        const base={...s.client['initial'](id(n),id(1),'note'),rev:1,op:id(100+n),deleted:false,path:path(n),content:body(n)};
        await db.update(key(n),()=>({put:{base,writer:id(500),pins:[]},result:null}));
    }
    await s.start(false);
    if(seed)assert.deepEqual(beforeDiscovery,[path(count-1)]);
    await s.drainWrites();
    const loc=(n:number)=>s['paths'].get(path(n))!;
    return {s,db,loc,tfiles,visible,errors,openEditor,inputs,closeEditor:(cm:EditorView)=>{
        const index=leaves.findIndex(leaf=>leaf.view.editor.cm===cm);
        assert.ok(index>=0);
        leaves.splice(index,1);
    },close:()=>s.stop()};
}

test('mixed-size inactive notes have bounded resident text; visible splits and outside edits stay exact across restart',async t=>{
    const name=crypto.randomUUID(),files=new Map(Array.from({length:count},(_,n)=>[path(n),body(n)]));
    const dirty=count-3;
    files.set(path(dirty),'outside while closed');
    let edited:number|undefined;
    for(let launch=0;launch<2;launch++){
        const {s,db,loc,tfiles,visible,errors,inputs,close}=await start(name,files,!launch);
        try{
            if(global.gc){
                await new Promise(setImmediate);
                global.gc();
                const retained=inputs.filter(ref=>ref.deref()!==undefined).length;
                t.diagnostic('live attach heads/rows after forced GC '+retained+'/'+inputs.length);
                assert.equal(retained,0);
            }
            const active=new Set([count-1,count-2,dirty,...(edited===undefined?[]:[edited])]);
            const before=Array.from({length:count},(_,n)=>!!loc(n).cold);
            for(let n=0;n<count;n++){
                const live=(await s.review(id(n))).screen.value;
                const cm=visible[n-count+2];
                assert.equal(live,cm?cm.state.doc.toString():files.get(path(n)));
            }
            assert.deepEqual(Array.from({length:count},(_,n)=>!!loc(n).cold),before);
            let retained=0,resident=0,cold=0,total=0;
            const coldIds:number[]=[];
            for(let n=0;n<count;n++){
                const l=loc(n);
                if(active.has(n)){assert.equal(l.disk,files.get(path(n)));continue}
                total+=body(n).length*2;
                if(l.cold){cold++;coldIds.push(n);assert.equal(l.disk,undefined)}
                else{resident++;assert.equal(typeof l.disk,'string');retained+=(l.disk as string).length*2}
            }
            t.diagnostic('launch '+(launch+1)+', inactive UTF-16 payload '+retained+'/'+total+' bytes, '+resident+' resident, '+cold+' cold');
            assert.ok(retained<=2<<20);
            assert.ok(cold>20);
            for(const cm of visible)assert.equal(s['documents'].get(cm)?.watch?.verified,true);
            assert.equal((await (await s.client.item(id(dirty))).state()).mine,files.get(path(dirty)));
            if(edited===undefined){
                edited=coldIds[0]!;
                const old=body(edited);
                assert.throws(()=>s['sample'](loc(edited!)),/durable base/);
                files.set(path(edited),old.replace('File','Edit'));
                await s['observe'](tfiles.get(path(edited))!,path(edited),'modify');
                const state=await (await s.client.item(id(edited))).state();
                assert.equal(state.base.content,old);
                assert.equal(state.attempts?.[0]?.mine,files.get(path(edited)));
            }else{
                const local=await s.client.item(id(edited));
                assert.equal(local.sample().value,files.get(path(edited)));
                assert.equal((await local.state()).attempts?.[0]?.mine,files.get(path(edited)));
            }
            const next=coldIds[coldIds.length-1]!;
            assert.equal((await s.client.item(id(next))).sample().value,body(next));
            if(launch){
                const stale=coldIds[1]!;
                await db.update<{base:{op:string}},void>(key(stale),row=>({
                    put:{...row!,base:{...row!.base,op:id(900)}},result:undefined
                }));
                await assert.rejects(s.review(id(stale)),/changed while inactive/);
                assert.ok(loc(stale).cold);
            }
            assert.deepEqual(errors,[]);
        }finally{await close()}
    }
});

test('a split that closes during rehydration preserves the first keystroke for review',{timeout:5000},async t=>{
    const files=new Map(Array.from({length:count},(_,n)=>[path(n),body(n)]));
    const {s,loc,openEditor,closeEditor,close,errors}=await start(crypto.randomUUID(),files,true);
    let release!:()=>void;
    const delay=new Promise<void>(resolve=>{release=resolve});
    try{
        const n=Array.from({length:count},(_,i)=>i).find(i=>loc(i).cold)!;
        assert.ok(n!==undefined);
        const read=s.client.item.bind(s.client);
        t.mock.method(s.client,'item',async(item:string,expose=true)=>{await delay;return read(item,expose)});
        const cm=openEditor(n),plugin=s.extension as unknown as {create(v:EditorView):{update(u:ViewUpdate):void;destroy():void}};
        const instance=plugin.create(cm);
        const tr=cm.state.update({changes:{from:cm.state.doc.length,insert:'!'},userEvent:'input.type'});
        Object.assign(cm,{state:tr.state});
        instance.update({docChanged:true,transactions:[tr],state:tr.state} as unknown as ViewUpdate);
        closeEditor(cm);instance.destroy();
        release();
        await s.drainWrites();
        assert.deepEqual(await s.savedTypingCopies(),[{item:undefined,text:tr.newDoc.toString()}]);
        assert.deepEqual(errors,[]);
    }finally{release();await close()}
});
