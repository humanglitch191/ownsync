import assert from 'node:assert/strict';
import {posix,win32} from 'node:path';
import test, {type TestContext} from 'node:test';
import './sim.ts';
import {retryDailyLimit} from '../src/dailyLimit.ts';
import {createAvatars,person} from '../src/ui/avatars.ts';
import {FakeEl} from './ui-small-obsidian.ts';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {EditorState} from '@codemirror/state';
import type {EditorView} from '@codemirror/view';
import type {App,TFile} from 'obsidian';
import {vaultPathIncluded} from '../src/adapter/inventory.ts';
import {conflictName} from '../src/core/places.ts';
import {Item, storedPath, type Header, type State} from '../src/engine/item.ts';
import {OpenBudget,validVaultPath} from '../src/engine/client/seal.ts';
import {desktopBackup} from './import/desktopBackup.fixture.ts';
import {inspectNote, readFile} from '../src/import/file.ts';
import {places, type IndexValue} from '../src/import/legacyPlaces.ts';
import {legacyItemId} from '../src/legacyItemId.ts';
import {choose, combine, markdownStrategy} from '../src/merge/markdown.ts';

const stub=fileURLToPath(new URL('./adapter/obsidian-api.cjs',import.meta.url));
const load=createJiti(import.meta.url,{alias:{obsidian:stub}});
const {Files}=load('../src/adapter/files.ts') as typeof import('../src/adapter/files.ts');
const {hasOpenNote,openNotePaths,editNote}=load('../src/adapter/editor.ts') as typeof import('../src/adapter/editor.ts');

// Each seed starts a fresh case. Operation IDs are opaque and never determine the schedule.
type PickIndex=(limit:number)=>number;
function property(name:string,run:(pick:PickIndex,seed:number,t:TestContext)=>void|Promise<void>){
    test(name,async t=>{
        for(let seed=1296505;seed<1296601;seed++){
            let state=Math.imul(seed,0x9e3779b1);
            const pick=(limit:number)=>{
                state^=state<<13;state^=state>>>17;state^=state<<5;
                return (state>>>0)%limit;
            };
            try{await run(pick,seed,t)}
            catch(error){t.diagnostic(name+' seed '+seed);throw error}
        }
    });
}
const symbols=['a','e\u0301','π','東京','🪶',' ', '\r\n','[[link]]','- [ ] ','\t'];
const text=(pick:PickIndex)=>Array.from({length:pick(24)},()=>symbols[pick(symbols.length)]).join('');
const hex=(pick:PickIndex,n:number)=>Array.from({length:n},()=>pick(16).toString(16)).join('');

property('Words · 814343a 8745a67 2b6d612 · shared edges never splice competing words', (pick,seed)=>{
    const edge=()=>['東京','π','e\u0301','_','x'][pick(5)]!.repeat(1+pick(5));
    const left=edge(),right=edge(),eol=pick(2)?'\r\n':'\n';
    const render=(insert:string)=>'🪶 '+seed+eol+'[['+left+insert+right+']]'+eol+'end';
    const base=render('old'),a=render('a'+pick(100)),b=render('b'+pick(100));
    for(const [mine,theirs] of [[a,b],[b,a]] as const){
        const merged=combine(base,mine,theirs);
        assert.equal(merged.text,mine);
        assert.equal(merged.hunks.length,1);
        const h=merged.hunks[0]!,prefix='changed before '+text(pick);
        const range:[number,number]=[prefix.length+h.start,prefix.length+h.end];
        assert.equal(choose(prefix+mine,h,range,'theirs'),prefix+theirs);
        const stale=prefix+mine.slice(0,h.start)+'!'+mine.slice(h.start+1);
        for(const choice of ['mine','theirs','both'] as const)assert.equal(choose(stale,h,range,choice),null);
    }
});

property('Panes · 322c6a8 · stale context panes release a note, live views still protect it', (pick,seed)=>{
    const path='Work/'+seed+'.md',doc={querySelectorAll:()=>[]};
    const leaves=Array.from({length:1+pick(10)},()=>{
        const type=['outline','backlink','outgoing-link'][pick(3)];
        return {view:{containerEl:{ownerDocument:doc},file:{path:'Other.md'}},getViewState:()=>({type,state:{file:path}})};
    });
    const app={workspace:{rootSplit:{doc},iterateAllLeaves:(visit:(leaf:unknown)=>void)=>leaves.forEach(visit)}} as unknown as App;
    for(const live of [false,true]){
        if(live)leaves[pick(leaves.length)]!.view.file.path=path;
        assert.equal(hasOpenNote(app,path),live);
        assert.equal(openNotePaths(app,[path]).has(path),live);
    }
});

property('Switch · e48cb09 b31345f · switching editors with identical text cancels dispatch',pick=>{
    const before=text(pick).replace(/\r/g,''),state=EditorState.create({doc:before});
    const view=()=>({state,dispatch(){assert.fail('wrote across a view change')}} as unknown as EditorView);
    const first=view(),second=pick(2)?view():undefined;
    let reads=0;
    assert.equal(editNote(()=>++reads===1?first:second,before,before+'!').kind,'changed');
    assert.equal(reads,2);
});

property('Folder · 4d9bc6b d8b944a · only missing backup folders get creation advice',async pick=>{
    const path=pick(2)?win32:posix,root=path===win32?'C:\\':'/';
    const name='私 '+hex(pick,8),parent=path.join(root,'Backups',name),vault=path.join(root,'Vault');
    for(const code of ['ENOENT','ENOTDIR','EACCES','EIO','ENOSPC']){
        const failure=Object.assign(Error('unavailable'),{code});
        const fs={async realpath(p:string){if(p===vault)return vault;throw failure}} as Parameters<typeof desktopBackup>[0];
        await assert.rejects(desktopBackup(fs,path,vault,parent),error=>
            code==='ENOENT'||code==='ENOTDIR'?error instanceof Error&&error.message.includes(parent)&&error.message.includes('Make the folder'):error===failure);
        await assert.rejects(desktopBackup(fs,path,vault,name),/full path/);
    }
});

property('Names · 787e7b2 fd6c3b2 a01371e 8979523 · old IDs and exact path limits',pick=>{
    const short=hex(pick,16),long=hex(pick,32);
    assert.equal(legacyItemId(short),'0'.repeat(16)+short);
    assert.equal(legacyItemId(long),long);
    assert.throws(()=>legacyItemId(short+'0'));
    const count=1+pick(80),name='界'.repeat(count)+'a'.repeat(252-3*count)+'.md';
    const config='Config'+short;
    assert.ok(validVaultPath(config+'/'+name));
    assert.ok(!validVaultPath(config+'/a'+name));
    assert.ok(!validVaultPath(config+'/CoM'+(1+pick(9))+'.md'));
    assert.ok(!vaultPathIncluded(config,config+'/'+name));
    assert.ok(!vaultPathIncluded(config,'work/.'+config+'/'+name));
    assert.ok(vaultPathIncluded(config,config+'2/'+name));
});

property('Claims · d62694e 048b4ab 09be184 · collisions reserve even preexisting conflict names',pick=>{
    const path='Work.1/'+hex(pick,8)+'.draft.md',prefix=hex(pick,6);
    const ids=Array.from({length:3+pick(8)},(_,i)=>prefix+i.toString(16).padStart(10,'0'));
    const reserved=conflictName(path,ids[1]!);
    const rows:[string,IndexValue][]=ids.map(id=>[id,{p:path}]);
    rows[0]![1].d='deleted';
    rows.push([hex(pick,32),{p:reserved}]);
    const expected=places(rows);
    assert.equal(expected.size,rows.length-1);
    assert.equal(new Set(expected.values()).size,expected.size);
    assert.ok(!expected.has(ids[0]!));
    assert.equal(expected.get(ids[1]!),path);
    assert.equal(expected.get(rows[rows.length-1]![0]),reserved);
    assert.deepEqual(places(rows.reverse()),expected);
});

property('Reads · 17e52ef 03fe617 · unstable or unreadable files are never absence',async(pick,seed)=>{
    const path=seed+'.md',value='\ufeff'+text(pick),bytes=new TextEncoder().encode(value);
    const file={path,size:bytes.length,mtime:pick(5000)};
    for(const mode of ['missing','failure','vanished','short','modified','stable']){
        let reads=0;
        const result=await readFile({
            async stat(){
                if(mode==='failure')throw Error('unavailable');
                if(mode==='missing'||(reads&&mode==='vanished'))return undefined;
                return {...file,mtime:file.mtime+(mode==='modified'?reads:0)};
            },
            async readBinary(){reads++;return mode==='short'?bytes.slice(1):bytes}
        },path);
        assert.deepEqual(result,mode==='stable'?{kind:'text',text:value}:{kind:mode==='missing'?'missing':'unreadable'});
        assert.equal(reads,mode==='missing'||mode==='failure'?0:1);
    }
});

property('Copies · 3e24a1e 09be184 d934c11 e3262d3 · preserve private versions and exclude reused paths',async pick=>{
    const id=hex(pick,16),path='Work/'+id+'.md',held=text(pick),disk=text(pick),editor=text(pick),pending=text(pick);
    const bytes=new TextEncoder().encode(disk);
    for(const reused of [false,true]){
        let stats=0;
        const plan=await inspectNote({
            id,queue:[],entry:{id,file:id,editor:'owed-recover',heldText:held,diskPath:path},
            intendedWrite:{kind:'write',id,path,text:pending,expectedHash:null,seq:1}
        },{
            async stat(){stats++;return {path,size:bytes.length,mtime:1}},
            async readBinary(){return bytes}
        },undefined,[editor,editor],reused?path.toUpperCase():undefined);
        assert.equal(stats,reused?0:2);
        assert.equal(plan.action.kind,'no provable base: clash copy');
        assert.deepEqual(plan.action.texts.sort(),[...new Set([held,editor,pending,...(reused?[]:[disk])])].sort());
        assert.equal(plan.placementPlan.kind,'none');
    }
});

type Note=Header & {text:string;last?:Readonly<Record<string,string>>};
function device(pick:PickIndex){
    const base:Note={item:hex(pick,32),incarnation:hex(pick,32),path:'Work/'+hex(pick,8)+'.md',vault:'v',
        epoch:1,rev:1+pick(100),op:'initial',version:1,kind:'note',deleted:false,text:text(pick)};
    const state:State<Note,string>={base,writer:'local',pins:[]};
    const sample={value:base.text,generation:0,diskGeneration:0};
    const open=()=>new Item<Note,string>('phone',{read:()=>state,transaction:change=>change(state)},{
        epoch:()=>1,canWrite:()=>true,supports:()=>true,open:h=>h.text,last:h=>h.last??{},
        seal:(h,value,last)=>({...h,text:value??'',last})
    },{
        sample:()=>({...sample}),prepare(){},alternatePath:()=>conflictName(base.path!,base.item),
        install(q){
            if(sample.generation!==q.sample.generation)return 'changed';
            sample.value=q.target;sample.generation++;return 'installed';
        }
    },markdownStrategy);
    return {base,state,sample,item:open(),open};
}

property('Rename · 36968ed 278f827 · typing while rename awaits acknowledgement keeps identity',pick=>{
    const {base,sample,item}=device(pick),path='Moved/'+hex(pick,6)+'.md';
    item.retry({path,deleted:false});
    item.freeze();
    const rename=item.enqueue()!;
    const edit=base.text+'!'+text(pick);
    sample.value=edit;sample.generation++;
    item.freeze();
    item.receive({kind:'ok',op:rename.op,rev:base.rev+1});
    item.dispatch();item.finish();item.freeze();
    const save=item.enqueue()!;
    assert.equal(save.item,base.item);
    assert.equal(save.inc,base.incarnation);
    assert.equal(save.path,path);
    assert.equal(save.expect,base.rev+1);
    assert.equal(save.head.text,edit);
});

property('Revival · 048b4ab 5c9c616 265378b d934c11 3a92106 · rejected restore preserves offline text',pick=>{
    const {base,state,sample,item}=device(pick);
    item.pull({...base,rev:base.rev+1,deleted:true,deletedFrom:base.rev,text:'',op:'removed'});
    assert.equal(storedPath(state),base.path);
    item.dispatch();item.finish();
    assert.equal(storedPath(state),null);
    assert.equal(state.textBeforeDelete,base.text);
    sample.value='restored '+text(pick);sample.generation++;
    item.startup(sample.value);item.freeze();
    const restore=item.enqueue()!;
    assert.equal(restore.path,base.path);
    item.receive({kind:'refused',reason:'path',op:restore.op,head:null});
    item.freeze();
    const retry=item.enqueue()!;
    assert.equal(retry.path,conflictName(base.path!,base.item));
    assert.equal(storedPath(state),retry.path);
    assert.equal(retry.expect,base.rev+1);
    assert.equal(retry.head.text,sample.value);
    assert.ok(state.notices?.some(n=>n.type==='name-taken'&&n.path===base.path));
});

property('Restart · 09be184 78c70e1 189b28a 2956429 · distinguish a known save from an outside edit',pick=>{
    for(const mode of ['old','saved','outside']){
        const {base,sample,item,state,open}=device(pick);
        const typed=base.text+' editor '+text(pick),outside=base.text+' disk '+text(pick);
        sample.value=typed;sample.generation++;
        item.freeze();
        const pending=item.enqueue()!;
        item.receive({kind:'refused',reason:'full',op:pending.op,head:null});
        const file=mode==='old'?base.text:mode==='saved'?typed:outside;
        sample.value=file;sample.generation=0;
        const restarted=open();
        restarted.startup(file);
        restarted.dispatch();restarted.finish();
        assert.equal(sample.value,typed);
        assert.deepEqual(state.pins.map(p=>p.text),mode==='outside'?[outside]:[]);
        assert.deepEqual(restarted.enqueue(),pending);
    }
});

property('Replace · 2956429 2b6d612 · restore needs the observed revision and holds the live draft',pick=>{
    const {base,sample,item}=device(pick);
    const old={...sample},restore='history '+text(pick);
    sample.value+=' draft '+text(pick);sample.generation++;
    const live={...sample};
    assert.equal(item.replace(restore,old,base.op),false);
    assert.equal(item.replace(restore,live,'wrong revision'),false);
    assert.equal(item.replace(restore,{...live,diskGeneration:1},base.op),false);
    assert.equal(item.replace(restore,live,base.op),true);
    item.freeze();
    const put=item.enqueue()!;
    assert.equal(put.path,base.path);
    assert.equal(put.expect,base.rev);
    assert.equal(put.hold,true);
    assert.equal(put.head.text,restore);
    assert.deepEqual(put.keep.map(p=>p.text),[live.value]);
    assert.equal(sample.value,live.value);
});

property('Delete · 4c4fd2a 03fe617 15058f5 · only unseen changes cancel a pending deletion',pick=>{
    for(const changed of [true,false]){
        const {base,sample,item,state}=device(pick);
        item.retry({path:null,deleted:true});item.freeze();
        const pending=item.enqueue()!;
        const remote={...base,op:'remote',rev:base.rev+1,text:changed?base.text+'!'+text(pick):base.text};
        item.receive({kind:'refused',op:pending.op,reason:'rev',head:remote});
        item.dispatch();item.finish();item.freeze();
        assert.equal(sample.value,remote.text);
        if(changed){
            assert.equal(item.enqueue(),undefined);
            assert.ok(state.notices?.some(n=>n.type==='delete-dropped'));
        }else{
            assert.equal(item.enqueue()?.deleted,true);
            assert.equal(item.enqueue()?.expect,remote.rev);
        }
    }
});

property('Reset · 930b117 7474897 3d4633c · wait for UTC midnight then back off under clock skew',(pick,_seed,t)=>{
    const day=86400000,remaining=[1,day,1+pick(day)][pick(3)]!;
    const midnight=Date.UTC(2024+pick(6),pick(12),1+pick(31));
    const clock=t.mock.timers;
    clock.enable({apis:['Date','setTimeout'],now:midnight-remaining});
    try{
        const attempts:number[]=[];
        retryDailyLimit(false,()=>{
            attempts.push(Date.now());
            retryDailyLimit(true,()=>{attempts.push(Date.now())});
        });
        clock.tick(remaining-1);assert.deepEqual(attempts,[]);
        clock.tick(1);assert.deepEqual(attempts,[midnight]);
        clock.tick(29999);assert.deepEqual(attempts,[midnight]);
        clock.tick(1);assert.deepEqual(attempts,[midnight,midnight+30000]);
    }finally{clock.reset()}
});

const hostStub=fileURLToPath(new URL('./leave-obsidian.cjs',import.meta.url));
const host=createJiti(import.meta.url,{alias:{obsidian:hostStub},tryNative:false});
const {VaultSession}=host('../src/session.ts') as typeof import('../src/session.ts');
function session(parts:object):InstanceType<typeof VaultSession>{
    return Object.assign(Object.create(VaultSession.prototype),{
        paths:new Map(),byItem:new Map(),byDisk:new Map(),buffered:[],closed:false
    },parts);
}

property('Enrollment · 15471bd 4aea7c7 92fd6b3 · attachment limits agree with waiting status and preserve Markdown',async pick=>{
    const limit=1+pick(500000),attachments=!!pick(2),budgetFirst=!!pick(2);
    const files=['md','MD','mD','Md','png','mdx','PDF'].flatMap(extension=>
        [limit-1,limit,limit+1].map(size=>({extension,stat:{size},path:hex(pick,8)+'.'+extension} as TFile)));
    const created:string[]=[],waiting:string[]=[],expected:string[]=[];
    const s=session({
        limits:{attachments,maxBytes:budgetFirst?limit+10:limit},
        budget:new OpenBudget(budgetFirst?2*limit+1:2*limit+20),
        inventory:{files:()=>files},
        app:{vault:{configDir:'.obsidian',getFileByPath:(p:string)=>files.find(f=>f.path===p)}},
        client:{serialize:(_key:string,run:()=>Promise<void>)=>run(),
            async create(path:string,kind:string){created.push(kind+' '+path)}}
    });
    for(const file of files){
        if(/\.md$/i.test(file.path))expected.push('note '+file.path);
        else if(attachments){
            if(file.stat.size>limit)waiting.push(file.path);
            else expected.push('attachment '+file.path);
        }
        await s['enroll'](file);
    }
    assert.deepEqual(created,expected);
    assert.deepEqual(s.localWaiting().map(w=>[w.name,w.reason]),waiting.map(path=>[path,'too large']));
});

property('Shutdown · 6a4569e · close gates queued work and drains outstanding writes before stores',async pick=>{
    const calls:string[]=[],file={path:'Plan.md',extension:'md'} as TFile;
    let release!:()=>void,enter!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve});
    const barrier=new Promise<void>(resolve=>{enter=resolve});
    const s=session({
        unload(){calls.push('unload')},app:{vault:{configDir:'.obsidian',getFileByPath:()=>file}},
        writes:new Set([barrier.then(()=>{calls.push('write')})]),
        client:{serialize:async(_key:string,run:()=>Promise<void>)=>{await gate;await run()},
            async create(){calls.push('late create')},disconnect(){calls.push('disconnect')},
            async settled(){await gate;calls.push('settled')}},
        typing:{async close(){calls.push('typing')}},db:{async close(){calls.push('db')}}
    });
    const queued=s['enroll'](file),stopped=s.stop();
    const first=!!pick(2);
    if(first){enter();await barrier}else{release();await queued}
    assert.ok(!calls.includes('typing')&&!calls.includes('db'));
    enter();release();await Promise.all([stopped,queued]);
    assert.deepEqual(calls,['unload','disconnect',...(first?['write','settled']:['settled','write']),'typing','db']);
});

property('RemoteMove · f066b98 36968ed · move the sampled file without rewriting links',async pick=>{
    const from=hex(pick,8)+'.md',to='Moved '+hex(pick,8)+'.md',file={path:from,extension:'md'} as TFile;
    const disk='[['+from+']] '+text(pick),mode=pick(3),bytes=new TextEncoder().encode(disk+(mode===1?'!':''));
    const loc={path:from,item:'item',inc:'inc',kind:'note',disk,generation:1,diskGeneration:0};
    const calls:string[]=[];
    const s=session({
        paths:new Map([[from,loc]]),byItem:new Map([[loc.item,from]]),budget:new OpenBudget(4096),
        app:{vault:{configDir:'.obsidian',getFileByPath:(p:string)=>p===file.path?file:null,
            adapter:{stat:async()=>({type:'file',size:bytes.length}),exists:async()=>mode===2},
            async rename(current:TFile,path:string){assert.equal(current,file);calls.push(path);current.path=path}},
            fileManager:{renameFile(){assert.fail('would rewrite links')}},
            workspace:{getLeavesOfType:()=>[],rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){}}},
        files:{read:async()=>bytes,async note(current:TFile,before:string,after:string){
            assert.equal(current.path,to);assert.equal(before,disk);assert.equal(after,disk);return {kind:'installed'};
        }}
    });
    const applied=await s['write'](loc,{
        base:{vault:'v',item:loc.item,incarnation:loc.inc,kind:'note',version:1,epoch:1,rev:2,op:'move',
            path:to,deleted:false,content:disk,last:{}},
        sample:{value:disk,generation:1,diskGeneration:0},target:disk,installed:false
    });
    assert.equal(applied.kind,['installed','changed','blocked'][mode]);
    assert.deepEqual(calls,mode===0?[to]:[]);
    assert.equal(s.pathOf(loc.item),mode===0?to:from);
    assert.equal(s.itemAt(mode===0?from:to),undefined);
});

// Extend the shared element stub only with the DOM features used by the avatar renderer.
class Pane extends FakeEl {
    style={};
    classList={add:(name:string)=>this.addClass(name)};
    get parentElement(){return this.parent}
    override createEl(tag:string,opts?:Parameters<FakeEl['createEl']>[1]){
        const el=new Pane(tag,opts);
        el.ownerDocument=this.ownerDocument;
        this.append(el);
        return el;
    }
}
property('Avatars · 26e606f c80dd93 1ba6459 · pop-out moves retarget header and floating clicks',pick=>{
    const jumps:string[]=[],avatars=createAvatars(id=>{jumps.push(id)});
    const people=Array.from({length:1+pick(9)},(_,i)=>person('peer'+i,'機器 '+hex(pick,6)));
    const panes=[new Pane('main'),new Pane('popout')];
    for(const pane of panes){
        const actions=pane.createEl('div');
        pane.querySelector=selector=>selector==='.view-header .view-actions'?actions:undefined;
        const view=pane as unknown as HTMLElement;
        const roster=people.slice().reverse();
        avatars.show(view,people);
        avatars.show(view,roster);
        avatars.show(view,roster);
        assert.equal(actions.children.length,1);
        assert.equal(pane.children.length,2);
        for(const group of [actions.children[0]!,pane.children[1]!]){
            assert.ok(group.all().every(el=>el.ownerDocument===pane.ownerDocument));
            const buttons=group.children.filter(child=>child.tag==='button');
            assert.equal(buttons.length,Math.min(3,people.length));
            if(people.length>3)assert.equal(group.children[3]!.attrs['aria-label'],'+'+(people.length-3)+' more devices');
            jumps.length=0;
            for(const button of buttons)assert.equal(button.onclick!(),undefined);
            assert.deepEqual(jumps,roster.slice(0,3).map(p=>p.session));
        }
    }
    avatars.show(panes[1] as unknown as HTMLElement,[]);
    for(const pane of panes)assert.equal(pane.all().length,2);
});

property('Atomic · cd95d3e 09be184 · recheck both path and text inside the atomic update',async pick=>{
    const original='[[Original]] '+text(pick),incoming='[[Incoming]] '+text(pick);
    for(const change of ['none','rename','outside','reopen']){
        const file={path:'A.md',stat:{size:new TextEncoder().encode(original).length,mtime:1,ctime:1}} as TFile;
        let disk=original,writes=0;
        const workspace={rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){},activeEditor:null as null|{file:TFile}};
        const vault={getFileByPath:(path:string)=>path===file.path?file:null,
            adapter:{
                stat:async()=>({type:'file',...file.stat,size:new TextEncoder().encode(disk).length}),
                readBinary:async()=>new TextEncoder().encode(disk).buffer,
            },
            async process(current:TFile,update:(actual:string)=>string){
                assert.equal(current,file);
                if(change==='rename')file.path='Moved.md';
                if(change==='outside')disk+='!';
                if(change==='reopen')workspace.activeEditor={file};
                disk=update(disk);writes++;
            }};
        const files=new Files({workspace,vault} as unknown as App);
        const result=await files.note(file,original,incoming);
        assert.equal(result.kind,change==='none'?'installed':'changed');
        assert.equal(writes,change==='none'?1:0);
        assert.equal(disk,change==='none'?incoming:change==='outside'?original+'!':original);
    }
});
