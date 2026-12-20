import test from 'node:test';
import assert from 'node:assert/strict';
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
const {Platform}=jiti(stub);
const {Transaction}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const text=new TextEncoder(), decode=(b:ArrayBuffer)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);
const file={path:'p',stat:{size:3,mtime:1,ctime:1}} as TFile;
function phone(indexed=file){
    Platform.isMobileApp=true;
    let bytes:ArrayBuffer|undefined=text.encode('old').buffer;
    const writes:string[]=[];
    const adapter={
        stat:async (_p:string)=>bytes?{type:'file',size:bytes.byteLength,ctime:1,mtime:1}:null,
        readBinary:async (_p:string)=>{if(!bytes)throw Error('missing');return bytes.slice(0)},
        writeBinary:async (_p:string,b:ArrayBuffer)=>{writes.push('write');bytes=b.slice(0)}
    };
    const workspace={rootSplit:{doc:{querySelectorAll:()=>[]}},activeEditor:null as {file:TFile}|null,getLeavesOfType:()=>[],iterateAllLeaves:(_visit:(leaf:unknown)=>void)=>{}};
    const vault={adapter,getFileByPath:(path:string):TFile|null=>path===indexed.path?indexed:null,async process(f:TFile,cb:(s:string)=>string){
        const value=cb(decode(await adapter.readBinary(f.path)));
        await adapter.writeBinary(f.path,text.encode(value).buffer);return value;
    }};
    const app={workspace,vault} as unknown as App;
    return {app,adapter,vault,workspace,writes,files:new Files(app),set:(b?:ArrayBuffer)=>{bytes=b}};
}
test('phone installs a closed note and a binary through the public adapter and verifies both',async()=>{
    const p=phone();let reads=0;const read=p.adapter.readBinary;
    p.adapter.readBinary=async path=>{reads++;return read(path)};
    assert.equal((await p.files.note(file,'old','Ω')).kind,'installed');
    assert.equal(reads,3);
    assert.equal((await p.files.attachment(file,text.encode('Ω'),Uint8Array.of(255,0))).kind,'installed');
    assert.equal(reads,5);assert.deepEqual(new Uint8Array(await read(file.path)),Uint8Array.of(255,0));
});
test('pre-write mismatch returns changed without a file write',async()=>{
    const p=phone();
    assert.equal((await p.files.note(file,'stale','incoming')).kind,'changed');
    assert.equal((await p.files.attachment(file,text.encode('stale'),text.encode('incoming'))).kind,'changed');
    assert.deepEqual(p.writes,[]);
});
test('an active embedded editor with no Markdown leaf bars the closed-note write',async()=>{
    const p=phone();p.set(text.encode('outside').buffer);p.workspace.activeEditor={file};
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
for(const kind of ['note','attachment']){
    const install=(p:ReturnType<typeof phone>,target=file)=>kind==='note'?p.files.note(target,'old','new'):
        p.files.attachment(target,text.encode('old'),text.encode('new'));
    for(const change of ['rename','replace','remove','mtime','ctime','size','missing','folder','cached stat']){
        test(kind+' refuses '+change+' during preflight even with the same bytes',async()=>{
            const target={...file,stat:{...file.stat}} as TFile;
            const p=phone(target),read=p.adapter.readBinary,stat=p.adapter.stat;
            p.adapter.readBinary=async path=>{
                const bytes=await read(path);
                if(change==='rename')target.path='moved';
                else if(change==='replace')p.vault.getFileByPath=()=>({...target} as TFile);
                else if(change==='remove')p.vault.getFileByPath=()=>null;
                else if(change==='cached stat')target.stat.mtime++;
                else if(change==='missing')p.set(undefined);
                else p.adapter.stat=async name=>({...(await stat(name))!,[change==='folder'?'type':change]:change==='folder'?'folder':9});
                return bytes;
            };
            assert.equal((await install(p,target)).kind,'changed');
            assert.deepEqual(p.writes,[]);
        });
    }
    test(kind+' never creates a missing target or adopts a same-path replacement',async()=>{
        const p=phone();
        p.set(undefined);
        assert.equal((await install(p)).kind,'blocked');
        p.set(text.encode('old').buffer);
        p.vault.getFileByPath=()=>({...file} as TFile);
        assert.equal((await install(p)).kind,'changed');
        assert.deepEqual(p.writes,[]);
    });
    test(kind+' cannot settle if the file was replaced during a successful read-back',async()=>{
        const p=phone(),read=p.adapter.readBinary;
        p.adapter.readBinary=async path=>{
            const bytes=await read(path);
            if(p.writes.length)p.vault.getFileByPath=()=>({...file} as TFile);
            return bytes;
        };
        assert.equal((await install(p)).kind,'unfinished');
        assert.deepEqual(p.writes,['write']);
    });
    test(kind+' can update a nested file while its own write changes the cached stat',async()=>{
        const target={...file,path:'a/b/p',stat:{...file.stat}} as TFile;
        const p=phone(target),stat=p.adapter.stat,write=p.adapter.writeBinary;
        p.adapter.stat=async path=>path==='a'||path==='a/b'?{type:'folder',size:0,ctime:1,mtime:1}:stat(path);
        p.adapter.writeBinary=async(path,bytes)=>{
            target.stat.mtime++;
            await write(path,bytes);
        };
        assert.equal((await install(p,target)).kind,'installed');
        assert.deepEqual(p.writes,['write']);
        assert.deepEqual(await p.files.read(target.path),text.encode('new'));
    });
    test(kind+' refuses a truncated read even when its prefix equals the expected sample',async()=>{
        const p=phone();
        p.set(text.encode('old with more text').buffer);
        p.adapter.readBinary=async()=>text.encode('old').buffer;
        assert.equal((await install(p)).kind,'changed');
        assert.deepEqual(p.writes,[]);
    });
    test(kind+' refuses invalid paths and non-folder parents before reading',async()=>{
        for(const path of ['../p','a//p','/p','a\\p','a:p','a\0p','a/./p','parent/p']){
            const target={...file,path} as TFile,p=phone(target);
            let reads=0;
            p.adapter.readBinary=async()=>{reads++;return text.encode('old').buffer};
            assert.equal((await install(p,target)).kind,'blocked');
            await assert.rejects(p.files.read(path));
            assert.equal(reads,0);
            assert.deepEqual(p.writes,[]);
        }
    });
}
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
test('only the core retains the revision-bearing versions of one clash',async()=>{
    const p=phone(),sample={value:'old',generation:0,diskGeneration:0};
    type Version=Header&{payload:string};
    const base={item:'i',incarnation:'v',rev:2,op:'remote',path:'p',deleted:false,payload:'incoming'} as Version;
    const q={sample:{...sample},base,target:'incoming',diskBase:'old',installed:false};
    const state:State<Version,string>={base,pins:[],writer:'test',intent:q};
    const duplicate:string[]=[];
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
test('a failed preflight leaves the file alone',async()=>{
    const p=phone();
    p.adapter.readBinary=async()=>{throw Error('cannot read')};
    assert.equal((await p.files.note(file,'old','remote')).kind,'blocked');
    assert.equal((await p.files.attachment(file,text.encode('old'),text.encode('new'))).kind,'blocked');
    assert.deepEqual(p.writes,[]);
});
test('a note must agree with both raw bytes and the process callback',async()=>{
    for(const change of ['text','cached stat','replace','rename','remove']){
        const target={...file,stat:{...file.stat}} as TFile;
        const p=phone(target),process=p.vault.process;
        p.vault.process=async(f,cb)=>{
            if(change==='text')p.set(text.encode('outside').buffer);
            if(change==='cached stat')target.stat.mtime++;
            if(change==='replace')p.vault.getFileByPath=()=>({...target} as TFile);
            if(change==='rename')target.path='moved';
            if(change==='remove')p.vault.getFileByPath=()=>null;
            return process(f,cb);
        };
        assert.equal((await p.files.note(target,'old','new')).kind,'changed');
        assert.deepEqual(p.writes,[]);
    }
});
test('note checks preserve BOM, CRLF and non-BMP text and refuse lossy conversions',async()=>{
    const p=phone(),old='\uFEFFold\r\n',next='\uFEFFé 🪶\r\n';
    p.set(text.encode(old).buffer);
    assert.equal((await p.files.note(file,'old\r\n',next)).kind,'changed');
    const process=p.vault.process;
    p.vault.process=async(f,cb)=>process(f,value=>cb(value.slice(1)));
    assert.equal((await p.files.note(file,old,next)).kind,'changed');
    p.vault.process=process;
    assert.equal((await p.files.note(file,old,'\ud800')).kind,'blocked');
    assert.deepEqual(p.writes,[]);
    assert.equal((await p.files.note(file,old,next)).kind,'installed');
    assert.deepEqual(new Uint8Array(await p.adapter.readBinary(file.path)),text.encode(next));
    p.set(Uint8Array.of(0xff).buffer);
    assert.equal((await p.files.note(file,'\uFFFD',next)).kind,'blocked');
    assert.deepEqual(p.writes,['write']);
});
test('a writer that strips the BOM leaves the note unfinished',async()=>{
    const p=phone(),write=p.adapter.writeBinary;
    p.adapter.writeBinary=(path,bytes)=>write(path,bytes.slice(3));
    assert.equal((await p.files.note(file,'old','\uFEFFnew')).kind,'unfinished');
    assert.deepEqual(p.writes,['write']);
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

test('desktop changes only the requested binary slice and catches silent write failure',async()=>{
    const p=phone(),bytes=Uint8Array.of(9,255,0,7),next=bytes.subarray(1,3);
    Platform.isMobileApp=false;
    assert.equal((await p.files.attachment(file,text.encode('old'),next)).kind,'installed');
    assert.deepEqual(new Uint8Array(await p.adapter.readBinary(file.path)),next);
    assert.deepEqual(p.writes,['write']);
    p.adapter.writeBinary=async()=>{};
    assert.equal((await p.files.attachment(file,next,text.encode('new'))).kind,'unfinished');
});
test('desktop failure at the mobile chunk threshold does not mask a delete',async()=>{
    const p=phone();
    Platform.isMobileApp=false;
    p.adapter.writeBinary=async()=>{p.set(undefined);throw Error('failure')};
    assert.equal((await p.files.attachment(file,text.encode('old'),new Uint8Array(5*1024*1024))).kind,'unfinished');
    assert.equal(await inspectPath(p.app.vault.adapter,file.path),'missing');
});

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
    test(platform+' acknowledges identical bytes without a note or attachment write',async()=>{
        const p=phone(),old=text.encode('old');
        Platform.isMobileApp=platform==='phone';
        p.vault.process=async()=>assert.fail('unneeded process');
        for(const expected of ['old','older sample']){
            assert.equal((await p.files.note(file,expected,'old')).kind,'installed');
            assert.equal((await p.files.attachment(file,text.encode(expected),old)).kind,'installed');
        }
        assert.deepEqual(p.writes,[]);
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
test('a stale callback cannot override a different outside save observed in preflight',async()=>{
    const p=phone();
    p.vault.process=async(_f,cb)=>cb('old');
    p.set(text.encode('outside').buffer);
    assert.equal((await p.files.note(file,'old','remote')).kind,'changed');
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
