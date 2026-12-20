import 'fake-indexeddb/auto';
import './sim.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {EditorState,type TransactionSpec} from '@codemirror/state';
import type {EditorView} from '@codemirror/view';
import type {App,TFile} from 'obsidian';
import {VaultInventory,vaultPathIncluded} from '../src/adapter/inventory.ts';
import {combine,choose} from '../src/merge/markdown.ts';
import {ClientDatabase} from '../src/engine/client/database.ts';
import {VaultClient,type VaultAdapter} from '../src/engine/client/vault.ts';
import {LocalItem} from '../src/engine/client/localItem.ts';
import {InvalidPath,OpenBudget,TooLarge,type Opened,type Value} from '../src/engine/client/seal.ts';
import {MissingOpening} from '../src/engine/client/inventory.ts';
import type {State} from '../src/engine/item.ts';
import {decodeClient} from '../../server/src/wire.ts';
import type {VaultKeys} from '../src/keys.ts';

const stub=fileURLToPath(new URL('./adapter/obsidian-api.cjs',import.meta.url));
const load=createJiti(import.meta.url,{alias:{obsidian:stub}});
const {Files}=load('../src/adapter/files.ts') as typeof import('../src/adapter/files.ts');
const {editNote,hasOpenNote,openNotePaths}=load('../src/adapter/editor.ts') as typeof import('../src/adapter/editor.ts');

// Each case can run independently. Only the schedule and payloads are seeded.
// Production operation IDs and encryption randomness remain opaque.
function generated(name:string,count:number,run:(pick:(limit:number)=>number,seed:number)=>unknown){
    test(name,async()=>{
        for(let seed=21801;seed<21801+count;seed++){
            let state=seed;
            const pick=(limit:number)=>{
                state^=state<<13;state^=state>>>17;state^=state<<5;
                return (state>>>0)%limit;
            };
            try{await run(pick,seed)}
            catch(error){throw Error(name+' seed '+seed+'\n'+(error instanceof Error?error.stack:String(error)))}
        }
    });
}
const words=['','🦊','e\u0301','β','[[Note]]','\t','- [ ] ','\n','東京','a','a'];
const note=(pick:(n:number)=>number)=>Array.from({length:pick(32)},()=>words[pick(words.length)]).join('');

generated('merge preserves independent edits and offers both competing replacements',160,(pick,seed)=>{
    const eol=pick(2)?'\n':'\r\n';
    const rows=Array.from({length:4+pick(14)},(_,n)=>'original'+n);
    const a=pick(rows.length),b=pick(2)?a:pick(rows.length);
    const render=(left:boolean,right:boolean)=>rows.map((row,n)=>
        left&&n===a?'left'+seed:right&&n===b?'right'+seed:row).join(eol)+eol;
    const base=render(false,false),mine=render(true,false),theirs=render(false,true);
    for(const [x,y] of [[mine,theirs],[theirs,mine]] as const){
        const result=combine(base,x,y);
        if(a!==b){
            assert.deepEqual(result,{text:render(true,true),hunks:[]});
            continue;
        }
        assert.equal(result.text,x);
        assert.equal(result.hunks.length,1);
        const h=result.hunks[0]!;
        assert.equal(choose(x,h,[h.start,h.end],'theirs'),y);
        assert.equal(choose(x.slice(0,h.start)+'!'+x.slice(h.start),h,[h.start,h.end],'theirs'),null);
    }
});

generated('editor diff preserves intervening typing and installs exact Unicode otherwise',120,(pick)=>{
    const before=note(pick),incoming=note(pick),late=!!pick(2);
    const view={state:EditorState.create({doc:before}),dispatch(change:TransactionSpec){
        view.state=view.state.update(change).state;
    }};
    let reads=0;
    const result=editNote(()=>{
        if(++reads===2&&late)view.dispatch({changes:{from:before.length,insert:'!'}});
        return view as unknown as EditorView;
    },before,incoming);
    assert.equal(result.kind,late?'changed':'installed');
    assert.equal(view.state.doc.toString(),late?before+'!':incoming);
});

generated('workspace sweep covers every individually open note',96,pick=>{
    const paths=Array.from({length:12},(_,i)=>i+'.md');
    const doc={querySelectorAll:()=>[]};
    const pickEmbed=pick(4)===0?[{getAttribute:()=>null}]:[];
    const leaves=paths.map(path=>{
        const type=['markdown','outline','backlink','outgoing-link'][pick(4)];
        return {view:{containerEl:{ownerDocument:doc,querySelectorAll:()=>pickEmbed},
            file:pick(4)===0?{path}:undefined},isDeferred:!!pick(2),getViewState:()=>({type,state:{file:path}})};
    });
    const active=paths[pick(paths.length)]!;
    const app={workspace:{rootSplit:{doc},activeEditor:{file:{path:active}},
        iterateAllLeaves:(visit:(leaf:unknown)=>void)=>leaves.forEach(visit)}} as unknown as App;
    const open=openNotePaths(app,paths);
    assert.ok(open.has(active));
    for(const leaf of leaves){
        const {type,state:{file}}=leaf.getViewState();
        if(type==='markdown'&&leaf.isDeferred&&pickEmbed.length)assert.equal(open.size,paths.length);
        if(type==='markdown'&&!leaf.isDeferred)assert.ok(open.has(file));
        if(hasOpenNote(app,file))assert.ok(open.has(file),file);
    }
});

generated('closed note compare and readback reject stale samples, late opens and short writes',96,async pick=>{
    const before='old'+note(pick),incoming='new'+note(pick),mode=pick(5);
    const initial=mode===0?'outside'+note(pick):mode===1?incoming:before;
    const file={path:'A.md',stat:{size:new TextEncoder().encode(initial).length,mtime:1,ctime:1}} as TFile;
    let disk=initial,writes=0;
    const workspace={rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){},activeEditor:null as null|{file:TFile}};
    const vault={getFileByPath:(path:string)=>path===file.path?file:null,
        adapter:{
            stat:async()=>({type:'file',...file.stat,size:new TextEncoder().encode(disk).length}),
            readBinary:async()=>new TextEncoder().encode(disk).buffer,
        },
        async process(_file:TFile,change:(text:string)=>string){
            if(mode===2)workspace.activeEditor={file};
            const target=change(disk);
            writes++;
            disk=mode===3?target.slice(0,pick(target.length)):target;
            return target;
        }};
    const files=new Files({workspace,vault} as unknown as App);
    const result=await files.note(file,before,incoming);
    assert.equal(result.kind,['changed','installed','changed','unfinished','installed'][mode]);
    assert.equal(writes,Number(mode>=3));
    if(!writes)assert.equal(disk,initial);
    assert.equal(result.kind==='installed',disk===incoming);
});

generated('inventory refresh prunes hidden and config trees and retains in-flight events',64,async pick=>{
    const roots=Array.from({length:1+pick(8)},(_,i)=>'Folder'+i);
    const seen:string[]=[],expected:string[]=[];
    const indexed=new Map<string,TFile>();
    for(const root of roots){
        const path=root+'/日.md';
        indexed.set(path,{path} as TFile);
        if(pick(2))expected.push(path);
    }
    const inventory=new VaultInventory({
        getFolderByPath:path=>({path}),getFileByPath:path=>indexed.get(path)??null,
        adapter:{async list(dir){
            seen.push(dir);
            if(dir==='/')return {folders:[...roots,'.private','Config',...roots],files:[]};
            const path=dir+'/日.md',late={path:dir+'/late.md'} as TFile;
            indexed.set(late.path,late);
            inventory.add(late);expected.push(late.path);
            if(!expected.includes(path))inventory.remove(path);
            return {folders:[],files:[path,path,'/'+path,dir+'/missing.md']};
        }}
    },path=>vaultPathIncluded('Config',path));
    await inventory.refresh();
    assert.deepEqual(seen.sort(),['/',...roots].sort());
    assert.deepEqual(inventory.files().map(f=>f.path).sort(),expected.sort());
});

generated('opening budget keeps retained bytes reserved through cache eviction and resize',64,async pick=>{
    const total=10+pick(5000),held=1+pick(total-1),budget=new OpenBudget(total);
    let evicted=0;
    budget.cache({},total,()=>evicted++);
    await budget.delivery(async owner=>{
        budget.retain(owner,held);
        assert.equal(evicted,1);
        const resized=1+pick(2*total);
        budget.resize(resized);
        assert.throws(()=>budget.check(Math.max(0,resized-held+1)),TooLarge);
        if(resized>=held)budget.check(resized-held);
    });
    budget.check(budget.bytes);
});

const id=(n:number)=>n.toString(16).padStart(32,'0');
function client(db:ClientDatabase,adapter:VaultAdapter){
    const key=new Uint8Array(32).fill(7);
    const keys={vaultId:new Uint8Array(16),me:{id:new Uint8Array(16)},epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    return new VaultClient('',keys,db,adapter,'history',new OpenBudget(100000),undefined,'0.2.17');
}

generated('kept deliveries count failing connections once and release exact replays',14,async(pick,seed)=>{
    const db=new ClientDatabase('quarantine-'+seed),item=id(seed),seq=1+pick(10000);
    let notices=0,transient=false;
    const v=client(db,{status(){},async attach(){throw Error('unexpected attachment')},
        problem(_,e){if(String(e).includes('kept for review'))notices++}});
    try{
        const frame={t:'item' as const,item,inc:id(seed+1),op:id(seed+2),rev:1,seq,epoch:0,at:0,
            path:'0'.repeat(64),deleted:false,chunks:[],head:Uint8Array.of(pick(256))};
        v.codec.openLive=async()=>{throw transient?new MissingOpening():new InvalidPath('invalid path')};
        const inbox=()=>db.keys(v['prefix']+'in/');
        for(let cycle=0;cycle<4;cycle++){
            for(const temporary of [true,false]){
                transient=temporary;
                v['changeStatus']('connecting');
                const repeats=1+pick(4);
                for(let i=0;i<repeats;i++){
                    await v['receive'](frame);await v['drain'](item);
                    const kept=cycle>=3||cycle===2&&!temporary;
                    assert.equal((await inbox()).length,kept?0:1);
                    assert.equal(notices,Number(kept));
                }
            }
        }
        assert.deepEqual(await v.quarantinedDeliveries(),[{item,seq}]);
        await v.dropQuarantined(item,seq);
        assert.deepEqual(await v.quarantinedDeliveries(),[]);
        assert.deepEqual(await inbox(),[]);
    }finally{v.disconnect();await db.close()}
});

generated('restart resends only the frozen sibling at its original revision until acknowledged',18,async(pick,seed)=>{
    const name='restart-'+seed,item=id(seed),disk=new Map<string,string>();
    let db=new ClientDatabase(name);
    const problems:unknown[]=[];
    const host=(h:Opened)=>({
        sample:()=>({value:disk.get(h.incarnation)!,generation:0,diskGeneration:0}),
        prepare(){},alternatePath:()=>h.path!,
        install(q:{target:Value}){disk.set(h.incarnation,String(q.target));return 'installed' as const}
    });
    const merge=()=>assert.fail('unexpected merge');
    const adapter:VaultAdapter={status(){},problem(_,error){problems.push(error)},
        async attach(h){return {disk:disk.get(h.incarnation)!,adapter:host(h),merge}}};
    const writer=client(db,adapter);
    let reader:VaultClient|undefined;
    try{
        const count=2+pick(4),pending=pick(count),edit='unsent '+note(pick);
        const bases:Opened[]=[];
        let op='';
        for(let i=0;i<count;i++){
            const inc=id(i+1),content='original '+i;
            const base={...writer['initial'](item,inc,'note'),deleted:false,path:i+'.md',rev:1+pick(80),op:id(i+21),content};
            bases.push(base);disk.set(inc,content);
            const local=await LocalItem.open(db,{device:'history',initialBase:base,link:writer['link'],adapter:host(base),merge},content);
            if(i===pending){
                disk.set(inc,edit);
                await local.diskSaved(edit);await local.freeze();
                op=(await local.enqueue())!.op;
            }
        }
        await db.close();
        db=new ClientDatabase(name);
        const target=bases[pending]!;
        const active=client(db,adapter);
        reader=active;
        const sent:{op:string;expect:number;inc:string}[]=[];
        active.connection.send=f=>{
            if(f.t==='put')sent.push({op:f.op,expect:f.expect,inc:f.inc});
            return true;
        };
        await active.openKnown();
        let pass:Promise<void>|undefined;
        const sync=active.syncPass.bind(active);
        active.syncPass=()=>pass=sync();
        const reconnect=async()=>{
            active['changeStatus']('connecting');active['changeStatus']('synced');
            await pass;await active.settled();
            assert.deepEqual(problems,[]);
        };
        const attempts=2+pick(4);
        for(let i=0;i<attempts;i++){
            await reconnect();
            assert.deepEqual(sent.splice(0),[{op,expect:target.rev,inc:target.incarnation}]);
        }
        await active['receive']({t:'ok',op,rev:target.rev+1});await active.settled();
        await reconnect();
        assert.deepEqual(sent,[]);
        const rows=await db.entries<State<Opened,Value>>('item/');
        assert.equal(rows.length,count);
        for(const base of bases){
            const row=rows.find(s=>s.base.incarnation===base.incarnation)!;
            assert.equal(row.base.rev,base.rev+Number(base===target));
            assert.equal(row.base.content,base===target?edit:base.content);
            assert.equal(row.attempts,undefined);
        }
    }finally{reader?.disconnect();writer.disconnect();await db.close()}
});

generated('snapshot cache retains the newest 31 distinct days across reordered completions',10,async(pick,seed)=>{
    const db=new ClientDatabase('days-'+seed);
    const adapter:VaultAdapter={status(){},problem(){},async attach(){throw Error('unexpected attachment')}};
    const v=client(db,adapter),seen=new Set<number>();
    try{
        for(let i=0;i<80;i++){
            const day=20000+pick(64);
            await v.snapshotDayDone(day);seen.add(day);
        }
        const latest=[...seen].sort((a,b)=>b-a).slice(0,31);
        const reopened=client(db,adapter);
        for(let i=20000;i<20064;i++)assert.equal(await reopened.snapshotDayCached(i),latest.includes(i));
        assert.deepEqual(await db.keys(v['prefix']+'snapshot/'),[]);
    }finally{await db.close()}
});

generated('capability discovery gates device status and paged history together',48,async(pick,seed)=>{
    const db=new ClientDatabase('versions-'+seed),item=id(seed),minor=pick(32);
    const release=['0.2.'+minor,'0.3.'+minor,'0.1.'+minor,'0.2.13-beta',undefined][pick(5)];
    const supported=release==='0.3.'+minor||release==='0.2.'+minor&&minor>=13;
    let worker:string|undefined;
    const v=client(db,{status(){},problem(_,e){assert.fail(String(e))},workerVersion:()=>worker,
        async attach(){throw Error('unexpected attachment')}});
    const reports:string[]=[],requests:unknown[]=[];
    v.connection['socket']={readyState:WebSocket.OPEN,close(){},
        send(bytes:Uint8Array){reports.push(decodeClient(bytes).t)}} as unknown as WebSocket;
    v.connection.send=f=>{requests.push(f);return true};
    try{
        const helloFirst=!!pick(2);
        if(helloFirst)v.connection['helloSent']=true;
        else worker=release;
        v.connection.reportStatus();
        assert.deepEqual(reports,[]);
        worker=release;v.connection['helloSent']=true;
        for(let i=0;i<5;i++)v.connection.reportStatus();
        assert.deepEqual(reports,supported?['status']:[]);
        const listing=v.versions(item);
        const expected:unknown[]=[supported?{t:'versionsPage',item,rev:Number.MAX_SAFE_INTEGER,n:Number.MAX_SAFE_INTEGER}:{t:'versions',item}];
        const rows=[];
        for(let rev=4;rev>=1;rev--){
            for(let n=1+pick(10);n>=1;n--){
                const row={t:'versionInfo' as const,item,rev,n,at:0,reason:'clash',size:pick(500)};
                rows.push(row);await v['receive'](row);
                if(supported&&pick(4)===0&&(rev>1||n>1)){
                    await v['receive']({t:'versionsMore',item,rev,n});
                    expected.push({t:'versionsPage',item,rev,n});
                }
            }
        }
        await v['receive']({t:'versionsDone',item});
        assert.deepEqual(await listing,rows);
        assert.deepEqual(requests,expected);
    }finally{v.disconnect();await db.close()}
});

generated('size verdict invalidates on retry, resize and restart',12,async(pick,seed)=>{
    const name='paused-'+seed,item=id(seed);
    let db=new ClientDatabase(name);
    const adapter:VaultAdapter={status(){},problem(_,e){assert.fail(String(e))},async attach(){throw Error('unexpected attachment')}};
    let v=client(db,adapter);
    try{
        for(let i=0;i<4;i++){
            assert.equal(await v.itemStatus(item),'ready');
            await v['pauseSize'](item);
            assert.equal(await v.itemStatus(item),'too large for this device');
            if(pick(2)){
                await db.close();
                db=new ClientDatabase(name);
                const limit=v.codec.allowance.bytes;
                v=client(db,adapter);
                v.codec.allowance.resize(limit);
                assert.equal(await v.itemStatus(item),'too large for this device');
            }
            if(pick(2))await v.retryItem(item);
            else await v.changeBudget(v.codec.allowance.bytes+1+pick(4000));
            assert.equal(await v.itemStatus(item),'ready');
        }
    }finally{await db.close()}
});
