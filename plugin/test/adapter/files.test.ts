import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {EditorState} from '@codemirror/state';
import type {EditorView} from '@codemirror/view';
import type {App,TFile} from 'obsidian';
import {Item,type Header,type State} from '../../src/engine/item.ts';

const stub=fileURLToPath(new URL('./obsidian-api.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub}});
const {Files,inspectPath}=jiti('../../src/adapter/files.ts') as typeof import('../../src/adapter/files.ts');
const {notePort,attachmentPort}=jiti('./ports.ts') as typeof import('./ports.ts');
const {editNote,hasOpenNote,openNotePaths}=jiti('../../src/adapter/editor.ts') as typeof import('../../src/adapter/editor.ts');
const {FileSystemAdapter}=jiti(stub);
const {Transaction}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const text=new TextEncoder(), decode=(b:ArrayBuffer)=>new TextDecoder().decode(b);
const file={path:'p'} as TFile;
function phone(){
    let bytes:ArrayBuffer|undefined=text.encode('old').buffer,changes=0;
    const writes:string[]=[];
    const adapter={
        stat:async (_p:string)=>bytes?{type:'file',size:bytes.byteLength,mtime:changes}:null,
        readBinary:async (_p:string)=>{if(!bytes)throw Error('missing');return bytes.slice(0)},
        writeBinary:async (_p:string,b:ArrayBuffer)=>{writes.push('write');bytes=b.slice(0);changes++}
    };
    const workspace={rootSplit:{doc:{querySelectorAll:()=>[]}},activeEditor:null as {file:TFile}|null,getLeavesOfType:()=>[],iterateAllLeaves:(_visit:(leaf:unknown)=>void)=>{}};
    const vault={adapter,async process(f:TFile,cb:(s:string)=>string){
        const value=cb(decode(await adapter.readBinary(f.path)));
        await adapter.writeBinary(f.path,text.encode(value).buffer);return value;
    }};
    const app={workspace,vault} as unknown as App;
    return {app,adapter,vault,workspace,writes,files:new Files(app),set:(b?:ArrayBuffer)=>{bytes=b;changes++}};
}
function desktop(p:ReturnType<typeof phone>,t:import('node:test').TestContext){
    Object.assign(globalThis, {window: {require: createRequire(import.meta.url)}});
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ownsync-compare-'));
    fs.writeFileSync(path.join(dir,file.path),'outside');
    Object.setPrototypeOf(p.adapter,FileSystemAdapter.prototype);
    Object.assign(p.adapter,{getBasePath:()=>dir});
    t.after(()=>fs.rmSync(dir,{recursive:true}));
}
test('phone installs a closed note and a binary through the public adapter and verifies both',async()=>{
    const p=phone();let reads=0;const read=p.adapter.readBinary;
    p.adapter.readBinary=async path=>{reads++;return read(path)};
    assert.equal((await p.files.note(file,'old','Ω')).kind,'installed');
    assert.equal(reads,2);
    assert.equal((await p.files.attachment(file,text.encode('Ω'),Uint8Array.of(255,0))).kind,'installed');
    assert.equal(reads,4);assert.deepEqual(new Uint8Array(await read(file.path)),Uint8Array.of(255,0));
});
test('pre-write mismatch returns changed without a file write',async()=>{
    const p=phone();
    assert.equal((await p.files.note(file,'stale','incoming')).kind,'changed');
    assert.equal((await p.files.attachment(file,text.encode('stale'),text.encode('incoming'))).kind,'changed');
    assert.deepEqual(p.writes,[]);
});
test('an active embedded editor with no Markdown leaf bars the closed-note write',async t=>{
    const p=phone();desktop(p,t);p.set(text.encode('outside').buffer);p.workspace.activeEditor={file};
    assert.equal((await p.files.note(file,'outside','incoming')).kind,'blocked');
    assert.deepEqual(p.writes,[]);
});
for(const failure of ['empty write','first piece','last piece']){
    test('phone binary cleanup at '+failure+' leaves the projection unfinished',async()=>{
        const p=phone(),unit=1024*1024,incoming=new Uint8Array(5*unit);
        const observed:number[]=[];
        const sample=()=>({generation:0,diskGeneration:0,value:text.encode('old')});
        const q={sample:sample(),target:incoming,base:{rev:2,op:'remote',path:'p',deleted:false} as Header,
            installed:false,diskBase:sample().value};
        const port=attachmentPort(p.app,file,{sample,alternatePath:()=>file.path});
        port.prepare(q);
        p.adapter.writeBinary=async (_p,b)=>{
            p.set(new ArrayBuffer(0));observed.push(0);
            if(failure!=='empty write')for(let end=unit;end<=b.byteLength;end+=unit){
                p.set(b.slice(0,end));observed.push(end);if(failure==='first piece')break;
            }
            p.set(undefined);throw Error('native write failed and removed target');
        };
        const result=await port.verify(q);
        assert.equal(result.kind,'unfinished');assert.equal(port.install(q),'blocked');
        assert.equal(observed[observed.length-1],failure==='empty write'?0:failure==='first piece'?unit:incoming.length);
        assert.equal(await p.adapter.stat(file.path),null);
    });
}
test('failed note write and read-back failure keep the core intent pending',async()=>{
    const p=phone(),sample=()=>({value:'old',generation:0,diskGeneration:0});
    const base={op:'op',path:'p',deleted:false,rev:2} as Header;
    const q={sample:sample(),base,diskBase:'old',target:'new',installed:false};
    const port=notePort(p.app,file,{sample,alternatePath:()=>file.path});
    p.adapter.writeBinary=async()=>{p.set(text.encode('n').buffer);throw Error('disk full')};
    port.prepare(q);assert.equal((await port.verify(q)).kind,'unfinished');assert.equal(port.install(q),'blocked');
    // Recovery has restored the expected path. The same durable intent can retry.
    p.set(text.encode('old').buffer);p.adapter.writeBinary=async(_path,b)=>p.set(b);
    assert.equal((await port.verify(q)).kind,'installed');assert.equal(port.install(q),'installed');
    p.set(text.encode('old').buffer);p.adapter.writeBinary=async()=>p.set(undefined);
    assert.equal((await p.files.note(file,'old','new')).kind,'unfinished');
    p.set(text.encode('old').buffer);p.adapter.writeBinary=async()=>p.set(text.encode('partial').buffer);
    assert.equal((await p.files.attachment(file,text.encode('old'),text.encode('new'))).kind,'unfinished');
});
test('desktop descriptor must match the regular file checked by lstat',async t=>{
    Object.assign(globalThis, {window: {require: createRequire(import.meta.url)}});
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ownsync-handle-'));
    try{
        for(const n of ['p','other'])fs.writeFileSync(path.join(dir,n),'old');
        const p=phone();Object.setPrototypeOf(p.adapter,FileSystemAdapter.prototype);
        Object.assign(p.adapter,{getBasePath:()=>dir});
        const open=fs.promises.open.bind(fs.promises);
        // Substitute a different regular file at open, with the expected content.
        // Supply adjacent inode numbers that alias if converted to Number.
        const ino=BigInt(2**54),inspect=fs.lstatSync.bind(fs);
        t.mock.method(fs,'lstatSync',(name:string,options:{bigint:boolean})=>{
            const stat=inspect(name,options);return Object.assign(stat,{ino:options?.bigint?ino:Number(ino)});
        });
        t.mock.method(fs.promises,'open',async (_p:string,flags:number)=>{
            const handle=await open(path.join(dir,'other'),flags),stat=handle.stat.bind(handle);
            t.mock.method(handle,'stat',async (options:{bigint:boolean})=>
                Object.assign(await stat(options),{ino:options?.bigint?ino+BigInt(1):Number(ino+BigInt(1))}));
            return handle;
        });
        const r=await p.files.attachment(file,text.encode('old'),text.encode('new'));
        assert.equal(fs.readFileSync(path.join(dir,'other'),'utf8'),'old');assert.equal(r.kind,'blocked');
    }finally{t.mock.restoreAll();fs.rmSync(dir,{recursive:true})}
});
function cm(value:string){
    const view={state:EditorState.create({doc:value}),dispatch(spec:Parameters<EditorState['update']>[0]){
        view.state=view.state.update(spec).state;
    }};
    return view as unknown as EditorView;
}
test('an editor differing from the sample requests a fresh core sample',async()=>{
    const view=cm('Tue');
    assert.equal((await editNote(()=>view,'Mon','Fri')).kind,'changed');
    assert.equal(view.state.doc.toString(),'Tue');
});
test('a late state change returns changed on the first attempt',async()=>{
    const view=cm('Mon');let reads=0;
    const r=await editNote(()=>{if(++reads===2)view.dispatch({changes:{from:3,insert:'!'}});return view},'Mon','Fri');
    assert.equal(r.kind,'changed');assert.equal(reads,2);assert.equal(view.state.doc.toString(),'Mon!');
});
test('only the core retains the revision-bearing versions of one clash',async t=>{
    const p=phone(),sample={value:'old',generation:0,diskGeneration:0};
    type Version=Header&{payload:string};
    const base={item:'i',incarnation:'v',rev:2,op:'remote',path:'p',deleted:false,payload:'incoming'} as Version;
    const q={sample:{...sample},base,target:'incoming',diskBase:'old',installed:false};
    const state:State<Version,string>={base,pins:[],writer:'test',intent:q};
    desktop(p,t);const duplicate:string[]=[];
    const host={sample:()=>({...sample}),alternatePath:()=>file.path,keepBoth:async()=>{duplicate.push('extra')}};
    const port=notePort<Version>(p.app,file,host);
    const item=new Item<Version,string>('local',{read:()=>state,transaction:fn=>fn(state)},{
        epoch:()=>1,supports:()=>true,canWrite:()=>true,last:()=>({}),open:b=>b.payload,seal:(h,payload)=>({...h,payload:payload!})
    },port,(_base,mine)=>({value:mine,hunks:['conflict']}));
    p.set(text.encode('outside').buffer);item.prepare();
    const verified=await port.verify(q);
    Object.assign(sample,{value:'outside',generation:1,diskGeneration:1});
    item.dispatch();item.dispatch();
    assert.deepEqual(state.pins.map(b=>[b.rev,b.payload]),[[2,'incoming'],[2,'outside']]);assert.deepEqual(duplicate,[]);assert.equal(verified.kind,'changed');
});
test('desktop can install through a checked handle when O_NOFOLLOW is unavailable',async t=>{
    const p=phone();desktop(p,t);
    const dir=(p.adapter as unknown as {getBasePath():string}).getBasePath();
    p.adapter.readBinary=async name=>Uint8Array.from(fs.readFileSync(path.join(dir,name))).buffer;
    const nodeModule=require('node:module'),load=nodeModule._load;
    let usingFallback=false;
    const filesystem={...fs,constants:{...fs.constants,O_NOFOLLOW:undefined}};
    t.mock.method(nodeModule,'_load',function(this:unknown,name:string,...args:unknown[]){
        if(name==='node:fs'){usingFallback=true;return filesystem}
        return load.call(this,name,...args);
    });
    const result=await p.files.attachment(file,text.encode('outside'),text.encode('new'));
    assert.equal(result.kind,'installed');assert.equal(usingFallback,true);
    assert.equal(fs.readFileSync(path.join(dir,file.path),'utf8'),'new');
});
test('a stale desktop callback and a failing last-moment read both leave the note alone',async t=>{
    const p=phone();desktop(p,t);
    assert.equal((await p.files.note(file,'old','remote')).kind,'changed');
    p.set(text.encode('outside').buffer);
    const read=fs.readFileSync.bind(fs);
    t.mock.method(fs,'readFileSync',(name:string,...args:[])=>{
        if(path.basename(name)==='p')throw Error('fixture read failure');return read(name,...args);
    });
    assert.equal((await p.files.note(file,'outside','remote')).kind,'blocked');
    assert.deepEqual(p.writes,[]);
});
test('an edit of two disjoint words uses remote spans outside local history',async()=>{
    const before='Mon at ten in Paris',after='Tue at ten in Rome';
    const view=cm(before),state=view.state;
    let update:ReturnType<EditorState['update']>|undefined;
    view.dispatch=((spec:Parameters<EditorState['update']>[0])=>{
        update=state.update(spec);Object.assign(view,{state:update.state});
    }) as EditorView['dispatch'];
    assert.equal((await editNote(()=>view,before,after)).kind,'installed');
    const changed:string[]=[];update!.changes.iterChanges((_a,_b,_c,_d,added)=>changed.push(added.toString()));
    assert.deepEqual(changed,['Tue','Rome']);
    assert.equal(update!.annotation(Transaction.remote),true);assert.equal(update!.annotation(Transaction.addToHistory),false);
});

test('a late mounted editor in a pop-out frame is checked again inside process',async t=>{
    const p=phone(),{EditorView}=jiti('@codemirror/view');
    const field=jiti(stub).editorInfoField;
    const el={};let editing=false;
    t.mock.method(EditorView,'findFromDOM',(node:unknown)=>node===el?{state:{field:(key:unknown)=>key===field?{app:p.app,file}:null}}:null);
    const frame={querySelectorAll:(s:string)=>editing&&s==='.cm-editor'?[el]:[]};
    const pop={querySelectorAll:(s:string)=>s.includes('frame')?[{contentDocument:frame},{contentDocument:null}]:[]};
    p.workspace.iterateAllLeaves=visit=>visit({getViewState:()=>({type:'canvas'}),view:{containerEl:{ownerDocument:pop}}});
    const process=p.vault.process.bind(p.vault);
    p.vault.process=async(f,fn)=>{editing=true;return process(f,fn)};
    assert.equal((await p.files.note(file,'old','new')).kind,'changed');
    assert.equal((await p.files.note(file,'old','new')).kind,'blocked');
    assert.equal(decode(await p.adapter.readBinary(file.path)),'old');
    editing=false;p.vault.process=process;
    assert.equal((await p.files.note(file,'old','new')).kind,'installed');
});

for(const ino of [BigInt(0),BigInt(-1),BigInt('0xffffffffffffffff')]){
    test('unusable file number '+ino+' blocks with a displayable reason and leaves the handle alone',async t=>{
        const p=phone();desktop(p,t);
        const inspect=fs.lstatSync.bind(fs),open=fs.promises.open.bind(fs.promises);
        t.mock.method(fs,'lstatSync',(name:string,options:{bigint:boolean})=>Object.assign(inspect(name,options),{ino}));
        t.mock.method(fs.promises,'open',async(...args:Parameters<typeof open>)=>{
            const fd=await open(...args),stat=fd.stat.bind(fd);
            t.mock.method(fd,'stat',async()=>Object.assign(await stat({bigint:true}),{ino}));return fd;
        });
        const r=await p.files.attachment(file,text.encode('outside'),text.encode('new'));
        assert.deepEqual(r,{kind:'blocked',reason:'This drive does not supply a usable file number'});
        assert.equal(fs.readFileSync(path.join((p.adapter as unknown as {getBasePath():string}).getBasePath(),file.path),'utf8'),'outside');
    });
}

for(const ino of [BigInt(0),BigInt(-1),BigInt('0xffffffffffffffff')]){
    test('Windows file number '+ino+' uses the checked path write',async t=>{
        const p=phone();desktop(p,t);
        const platform=jiti(stub).Platform;
        const prior=platform.isWin;platform.isWin=true;t.after(()=>{platform.isWin=prior});
        const inspect=fs.lstatSync.bind(fs);
        t.mock.method(fs,'lstatSync',(name:string,options:{bigint:boolean})=>
            Object.assign(inspect(name,options),{ino}));
        t.mock.method(fs.promises,'open',()=>assert.fail('opened an unidentifiable handle'));
        const base=(p.adapter as unknown as {getBasePath():string}).getBasePath();
        fs.writeFileSync(path.join(base,file.path),'old');
        let reads=0;
        p.adapter.readBinary=async name=>{reads++;return Uint8Array.from(fs.readFileSync(path.join(base,name))).buffer};
        p.adapter.writeBinary=async(name,data)=>{p.writes.push('write');fs.writeFileSync(path.join(base,name),new Uint8Array(data))};
        const old=text.encode('old'),next=text.encode('new');
        assert.equal((await p.files.attachment(file,next,old)).kind,'installed');
        assert.equal((await p.files.attachment(file,next,next)).kind,'changed');
        assert.deepEqual(p.writes,[]);
        assert.equal((await p.files.attachment(file,old,next)).kind,'installed');
        assert.equal(reads,4);
        assert.equal(fs.readFileSync(path.join(base,file.path),'utf8'),'new');
        assert.equal((await p.files.attachment(file,next,old)).kind,'installed');
        p.adapter.writeBinary=async()=>{};
        assert.equal((await p.files.attachment(file,old,next)).kind,'unfinished');
    });
}

test('only deferred Markdown placeholders allow a file install',async()=>{
    const p=phone();
    const leaf={isDeferred:true,getViewState:()=>({type:'markdown',state:{file:file.path}}),
        view:{containerEl:{ownerDocument:p.workspace.rootSplit.doc,querySelectorAll:()=>[]}}};
    const leaves=[leaf,{...leaf}];
    Object.assign(p.workspace,{getLeavesOfType:()=>leaves,iterateAllLeaves:(visit:(l:typeof leaf)=>void)=>leaves.forEach(visit)});
    assert.equal((await p.files.note(file,'old','new')).kind,'installed');
    leaves[0]!.isDeferred=false;
    assert.equal((await p.files.note(file,'new','later')).kind,'blocked');
    leaves[0]!.getViewState=()=>({type:'plugin-board',state:{file:file.path}});
    assert.equal((await p.files.note(file,'new','later')).kind,'blocked');
});

test('a note with no room reports the cause and leaves its core install pending',async()=>{
    const p=phone(),sample=()=>({value:'old',generation:1,diskGeneration:1});
    const port=notePort(p.app,file,{sample,alternatePath:()=>file.path});
    const q={sample:sample(),target:'new',base:{op:'remote',path:file.path,rev:2} as Header,diskBase:'old',installed:false};
    p.adapter.writeBinary=async()=>{throw Object.assign(Error('capacity'),{code:'ENOSPC'})};
    assert.deepEqual(await port.verify(q),{kind:'no-room',reopen:true,reason:'no room for this file on this device'});
    assert.equal(port.install(q),'blocked');
    p.adapter.writeBinary=async()=>{throw Object.assign(Error('ENOSPC: no space left'),{code:'EIO'})};
    assert.deepEqual(await port.verify(q),{kind:'unfinished',reopen:true,reason:'Error: ENOSPC: no space left'});
});

test('native cleanup after a no-room write still suppresses its own delete',async()=>{
    const p=phone(),incoming=new Uint8Array(5*1024*1024);
    p.adapter.writeBinary=async()=>{p.set(undefined);throw Object.assign(Error('capacity'),{code:'ENOSPC'})};
    assert.equal((await p.files.attachment(file,text.encode('old'),incoming)).kind,'no-room');
    assert.equal(await inspectPath(p.app.vault.adapter,file.path),'missing-after-write');
});

test('an Android FILE_NOTCREATED message alone leaves the reason unknown',async()=>{
    const p=phone();
    p.adapter.writeBinary=async()=>{throw Error('FILE_NOTCREATED')};
    assert.equal((await p.files.note(file,'old','new')).kind,'unfinished');
});

for(const platform of ['phone','desktop']){
    test(platform+' acknowledges an already-installed note without publishing it',async t=>{
        const p=phone(),wanted=platform==='desktop'?'outside':'old';
        if(platform==='desktop'){desktop(p,t);p.set(text.encode(wanted).buffer)}
        for(const expected of [wanted,'older sample']){
            assert.equal((await p.files.note(file,expected,wanted)).kind,'installed');
            assert.deepEqual(p.writes,[]);
        }
    });
    test(platform+' acknowledges identical attachment bytes without writing, truncating or flushing',async t=>{
        const p=phone(),wanted=text.encode(platform==='desktop'?'outside':'old');
        if(platform==='desktop'){
            desktop(p,t);
            const open=fs.promises.open.bind(fs.promises);
            t.mock.method(fs.promises,'open',async(name:string,flags:number)=>{
                const fd=await open(name,flags);
                for(const method of ['write','truncate','sync'] as const)t.mock.method(fd,method,()=>assert.fail(method));
                return fd;
            });
        }
        for(const expected of [wanted,text.encode('older sample')]){
            assert.equal((await p.files.attachment(file,expected,wanted)).kind,'installed');
            assert.deepEqual(p.writes,[]);
        }
    });
}
for(const size of [5*1024*1024-1,5*1024*1024]){
    test('inspect a cleanup delete before and after rejection at '+size+' bytes, then a real delete',async()=>{
        const p=phone(),big=size===5*1024*1024,other=phone();
        const observe=()=>inspectPath(p.app.vault.adapter,file.path);
        let during:string|undefined;
        p.adapter.writeBinary=async()=>{
            p.set(undefined);during=await observe();throw Error('cleanup unlink');
        };
        const r=await p.files.attachment(file,text.encode('old'),new Uint8Array(size));
        assert.equal(r.kind,'unfinished');
        assert.equal(during,big?'writing':'missing');
        assert.equal(await observe(),big?'missing-after-write':'missing');
        other.set(undefined);assert.equal(await inspectPath(other.app.vault.adapter,file.path),'missing');
        p.set(text.encode('recreated').buffer);assert.equal(await observe(),'present');
        p.set(undefined);assert.equal(await observe(),'missing');
    });
}
test('a native rejection that left the path present does not hide a subsequent delete',async()=>{
    const p=phone();p.adapter.writeBinary=async()=>{throw Error('permission')};
    assert.equal((await p.files.attachment(file,text.encode('old'),new Uint8Array(5*1024*1024))).kind,'unfinished');
    p.set(undefined);assert.equal(await inspectPath(p.app.vault.adapter,file.path),'missing');
});
test('the desktop reread can confirm the wanted bytes even when the callback saw older text',async t=>{
    const p=phone();desktop(p,t);
    p.vault.process=async(_f,cb)=>cb('older callback text');
    p.set(text.encode('outside').buffer);
    assert.equal((await p.files.note(file,'old','outside')).kind,'installed');
    assert.deepEqual(p.writes,[]);
});
test('an older read completing after another writer failed cannot clear its missing-file mark',async()=>{
    const p=phone(),read=p.adapter.readBinary;let release!:()=>void,enter!:()=>void;
    const holding=new Promise<void>(r=>enter=r),resume=new Promise<void>(r=>release=r);
    p.adapter.readBinary=async path=>{
        const bytes=await read(path);p.adapter.readBinary=read;enter();await resume;return bytes;
    };
    const old=text.encode('old'),delayed=p.files.attachment(file,old,old);
    await holding;
    p.adapter.writeBinary=async()=>{p.set(undefined);throw Error('cleanup unlink')};
    assert.equal((await p.files.attachment(file,old,new Uint8Array(5*1024*1024))).kind,'unfinished');
    release();assert.equal((await delayed).kind,'changed');
    assert.equal(await inspectPath(p.app.vault.adapter,file.path),'missing-after-write');
});

test('a deferred note stays open when another note holds an unresolved embed',()=>{
    const doc={querySelectorAll:()=>[]};
    const embed={parentElement:{closest:()=>null},getAttribute:()=>null};
    const leaves=[
        {isDeferred:true,getViewState:()=>({type:'markdown',state:{file:'deferred.md'}}),
            view:{containerEl:{ownerDocument:doc,querySelectorAll:()=>[]}}},
        {isDeferred:false,getViewState:()=>({type:'markdown',state:{file:'host.md'}}),
            view:{file:{path:'host.md'},containerEl:{ownerDocument:doc,
                querySelectorAll:(selector:string)=>selector==='.markdown-embed'?[embed]:[]}}}
    ];
    const app={workspace:{activeEditor:null,rootSplit:{doc},
        iterateAllLeaves:(visit:(leaf:unknown)=>void)=>leaves.forEach(visit)},
        metadataCache:{getFirstLinkpathDest:()=>null}} as unknown as App;
    // hasOpenNote answers through the deferred pass; the collector must agree.
    assert.equal(hasOpenNote(app,'deferred.md'),true);
    const open=openNotePaths(app,['deferred.md']);
    assert.equal(open.has('deferred.md'),true);
    assert.equal(open.has('host.md'),true);
    // Without the deferred view the same unresolved embed opens nothing.
    leaves.splice(0,1);
    assert.equal(hasOpenNote(app,'deferred.md'),false);
    assert.equal(openNotePaths(app,['deferred.md']).has('deferred.md'),false);
});

for(const type of ['backlink','outgoing-link','outline'])
test('a '+type+' pane still pointing to a closed note does not block its guarded disk projection',async()=>{
    const p=phone();
    p.workspace.iterateAllLeaves=visit=>visit({
        view:{containerEl:{ownerDocument:p.workspace.rootSplit.doc}},
        getViewState:()=>({type,state:{file:file.path}})
    });
    assert.equal((await p.files.note(file,'old','remote')).kind,'installed');
    assert.equal(decode(await p.adapter.readBinary(file.path)),'remote');
});

for(const kind of ['note','attachment'] as const)test('phone retries a silent empty '+kind+' overwrite',async()=>{
    const p=phone(),write=p.adapter.writeBinary;
    let calls=0;
    p.adapter.writeBinary=async (path,bytes)=>write(path,++calls===1?new ArrayBuffer(0):bytes);
    const result=kind==='note'?await p.files.note(file,'old','incoming'):
        await p.files.attachment(file,text.encode('old'),text.encode('incoming'));
    assert.equal(result.kind,'installed');
    assert.equal(calls,2);
    assert.equal(decode(await p.adapter.readBinary(file.path)),'incoming');
});
for(const kind of ['note','attachment'] as const)test('phone stops after three silent empty '+kind+' writes and reports the write unfinished',async()=>{
    const p=phone(),write=p.adapter.writeBinary;
    let calls=0;
    p.adapter.writeBinary=async path=>{calls++;await write(path,new ArrayBuffer(0))};
    const result=kind==='note'?await p.files.note(file,'old','incoming'):
        await p.files.attachment(file,text.encode('old'),text.encode('incoming'));
    assert.deepEqual(result,{kind:'unfinished',reopen:true,emptied:true,reason:kind==='note'?'Published note read back empty':'Published bytes read back empty'});
    assert.equal(calls,3);
    assert.equal((await p.adapter.readBinary(file.path)).byteLength,0);
});
for(const kind of ['note','attachment'] as const)test('phone never rewrites a non-empty '+kind+' read-back mismatch',async()=>{
    const p=phone(),write=p.adapter.writeBinary;
    let calls=0;
    p.adapter.writeBinary=async path=>{calls++;await write(path,text.encode('someone else').buffer)};
    const result=kind==='note'?await p.files.note(file,'old','incoming'):
        await p.files.attachment(file,text.encode('old'),text.encode('incoming'));
    assert.equal(result.kind,'unfinished');assert.equal('emptied' in result,false);
    assert.equal(calls,1);
    assert.equal(decode(await p.adapter.readBinary(file.path)),'someone else');
});
test('phone leaves an emptied note unfinished, not changed, once it opens',async()=>{
    const p=phone(),write=p.adapter.writeBinary;
    let calls=0;
    p.adapter.writeBinary=async (path,bytes)=>{if(++calls===1){await write(path,new ArrayBuffer(0));p.workspace.activeEditor={file}}else await write(path,bytes)};
    assert.equal((await p.files.note(file,'old','incoming')).kind,'unfinished');
    assert.equal(calls,1);
});
test('phone never rewrites an attachment edited after its empty read-back was taken',async()=>{
    const p=phone(),write=p.adapter.writeBinary,read=p.adapter.readBinary;
    let calls=0,reads=0;
    p.adapter.writeBinary=async path=>{calls++;await write(path,new ArrayBuffer(0))};
    // The first read after our write takes its empty snapshot, then an edit lands before it resolves.
    p.adapter.readBinary=async path=>{const b=await read(path);if(calls&&++reads===1)p.set(text.encode('edit').buffer);return b};
    const result=await p.files.attachment(file,text.encode('old'),text.encode('incoming'));
    assert.equal(result.kind,'unfinished');assert.equal('emptied' in result,false);
    assert.equal(calls,1);
    assert.equal(decode(await read(file.path)),'edit');
});
test('phone never rewrites an attachment whose empty file changed while it was checked',async()=>{
    const p=phone(),write=p.adapter.writeBinary,stat=p.adapter.stat;
    let calls=0,stats=0;
    p.adapter.writeBinary=async path=>{calls++;await write(path,new ArrayBuffer(0))};
    // Someone saves an empty file again between the pre-rewrite stat and read: the mtime moves.
    p.adapter.stat=async path=>{if(calls&&++stats===3)p.set(new ArrayBuffer(0));return stat(path)};
    const result=await p.files.attachment(file,text.encode('old'),text.encode('incoming'));
    assert.equal(result.kind,'unfinished');assert.equal(calls,1);
});
// Desktop attachments write through a checked descriptor and have no rewrite path at all.
test('desktop never retries an empty note read-back and never reports it emptied',async t=>{
    const p=phone();desktop(p,t);p.set(text.encode('outside').buffer);
    const write=p.adapter.writeBinary;let calls=0;
    p.adapter.writeBinary=async path=>{calls++;await write(path,new ArrayBuffer(0))};
    const result=await p.files.note(file,'outside','incoming');
    assert.equal(result.kind,'unfinished');assert.equal('emptied' in result,false);assert.equal(calls,1);
});
test('phone keeps a note saved between its empty read-back and the rewrite',async()=>{
    const p=phone(),write=p.adapter.writeBinary,read=p.adapter.readBinary;
    let calls=0,reads=0;
    p.adapter.writeBinary=async (path,bytes)=>{calls++;await write(path,calls===1?new ArrayBuffer(0):bytes)};
    // The read-back sees our empty file; a save lands before the rewrite's own process read.
    p.adapter.readBinary=async path=>{if(calls===1&&++reads===2)p.set(text.encode('saved meanwhile').buffer);return read(path)};
    const result=await p.files.note(file,'old','incoming');
    assert.equal(result.kind,'unfinished');assert.equal('emptied' in result,false);
    assert.equal(calls,1);
    assert.equal(decode(await read(file.path)),'saved meanwhile');
});
