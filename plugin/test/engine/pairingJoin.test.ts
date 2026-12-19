import 'fake-indexeddb/auto';
import {VaultClient} from '../../src/engine/client/vault';
import {storedPath} from '../../src/engine/item';
import {ClientDatabase} from '../../src/engine/client/database';
import type {VaultKeys} from '../../src/keys';
import type {TFile} from 'obsidian';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {hex,sha256} from '../../../protocol/ownsync';
import {OpenBudget,type Attachment,type Opened,type Value} from '../../src/engine/client/seal';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
const MarkdownView=class {};
jiti(stub).MarkdownView=MarkdownView;
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');

function fixture(content:Value,bytes:Uint8Array,budget=1000){
    const note=typeof content==='string',path=note?'same.md':'same.bin';
    const head={rev:1,deleted:false,kind:note?'note':'attachment',path,content} as Opened;
    const file={path,extension:note?'md':'bin',stat:{mtime:1,size:bytes.length}};
    const paths=new Map(),editors:{view:object;getViewState():{type:string;state:{file:string}}}[]=[],doc={querySelectorAll:()=>[]};
    let reads=0,mtime=file.stat.mtime,afterRead=()=>{};
    const session=Object.assign(Object.create(VaultSession.prototype),{
        joining:true,paths,byItem:new Map(),byDisk:new Map(),warmNotes:0,warmNoteBytes:0,budget:new OpenBudget(budget),
        app:{vault:{configDir:'.obsidian',getFileByPath:()=>file,adapter:{stat:async()=>({type:'file',size:bytes.length,mtime})}},
            workspace:{rootSplit:{doc},iterateAllLeaves:(visit:(leaf:object)=>void)=>editors.forEach(visit)}},
        files:{read:async()=>{reads++;afterRead();return bytes}},
        client:{codec:{vault:hex(new Uint8Array(16)),stageAttachment:()=>assert.fail('a comparison staged a file')}},
    }) as {joinCandidate:(h:Opened,loc:{path:string|null;disk?:Value})=>Promise<undefined|(()=>Value|undefined)>};
    const loc:{path:string|null;disk?:Value}={path:null};
    function editor(text:string){
        const state={doc:{toString:()=>text}};
        const view=Object.assign(new MarkdownView(),{file,containerEl:{ownerDocument:doc},getMode:()=> 'source',editor:{cm:{state}}});
        editors.push({view,getViewState:()=>({type:'markdown',state:{file:path}})});
        return (changed:string)=>{text=changed};
    }
    return {host:session as unknown as InstanceType<typeof VaultSession>,file,candidate:()=>session.joinCandidate(head,loc),editor,loc,paths,path,reads:()=>reads,
        destabilize:()=>{afterRead=()=>{mtime++}}};
}
const encode=(text:string)=>new TextEncoder().encode(text);

test('first-sync note binds only with matching disk and every editor at the transaction',async()=>{
    const h=fixture('same',encode('same'));
    h.editor('same');
    const edit=h.editor('same');
    const candidate=await h.candidate();
    edit('unsaved private words');
    assert.equal(candidate?.(),undefined);
    assert.equal(h.paths.size,0);
    edit('same');
    assert.equal(candidate?.(),'same');
    assert.equal(h.paths.get(h.path),h.loc);
    assert.equal(await h.candidate(),undefined); // A second item cannot take the owned path.
    assert.equal(await fixture('same',encode('else')).candidate(),undefined);
});

test('first-sync attachment compares size and raw hash without staging',async()=>{
    const bytes=Uint8Array.of(1,2,3);
    const ref:Attachment={size:bytes.length,hash:hex(await sha256(bytes)),chunks:[]};
    const h=fixture(ref,bytes);
    assert.equal((await h.candidate())?.(),ref);
    assert.equal(await fixture(ref,Uint8Array.of(3,2,1)).candidate(),undefined);
    const otherSize=fixture(ref,Uint8Array.of(1,2));
    assert.equal(await otherSize.candidate(),undefined);
    assert.equal(otherSize.reads(),0);
    h.paths.clear();
    h.destabilize();
    assert.equal(await h.candidate(),undefined);
    const small=fixture(ref,bytes,1);
    await assert.rejects(small.candidate(),/too large for this device/);
    assert.equal(small.reads(),0);
});

test('enrollment rechecks every editor in the first row transaction and retries on the native save',async t=>{
    const bytes=encode('old!'),h=fixture('old!',bytes),{host,file}=h;
    const edit=h.editor('old!'),other=h.editor('old!');
    const db=new ClientDatabase(crypto.randomUUID());t.after(()=>db.close());
    const raw=new Uint8Array(32),keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>raw,state:{}} as unknown as VaultKeys;
    let first=true;
    const client=new VaultClient('',keys,db,{
        status(){},problem:(_,error)=>assert.fail(String(error)),
        committed:(id,error)=>host['committed'](id,error),
        async attach(head,_read,stored,owner){
            const parts=await host['attach'](head,stored,owner);
            if(first){first=false;edit('new!')} // A key arrives after attach read the disk, before opening the first row.
            return parts;
        }
    },'phone',host['budget']);
    Object.assign(host,{client,joining:false,undurable:new Set(),ui:{durability:()=>assert.fail('spurious storage warning')}});
    await host['enroll'](file as TFile);
    assert.equal(h.paths.size,0);assert.deepEqual(await client.itemIds(),[]);
    bytes.set(encode('new!'));
    await host['observe'](file as TFile,file.path,'modify');
    assert.deepEqual(await client.itemIds(),[]);
    other('new!');
    await host['observe'](file as TFile,file.path,'modify');
    const id=host.itemAt(file.path);assert.ok(id);
    const state=await (await client.item(id)).state();
    assert.equal(state.mine,'new!');assert.equal(state.intent,undefined);
    assert.deepEqual(await client.itemIds(),[id]);
});

test('a moved tombstone can reopen beside a live note with its old name in either order',async()=>{
    for(const deletedFirst of [true,false]){
        const h=fixture('current text',encode('current text'));
        const live={item:'live',kind:'note',rev:1,path:h.path,deleted:false,content:'current text'} as Opened;
        const deleted={...live,item:'deleted',rev:2,deleted:true,content:null};
        for(const base of deletedFirst?[deleted,live]:[live,deleted]){
            const port=await h.host['attach'](base,{base,pins:[],writer:'device'});
            assert.equal(port.disk,base.deleted?undefined:'current text');
        }
        assert.equal(h.reads(),1);
        assert.equal(h.host.itemAt(h.path),live.item);
        const other={...live,item:'another live item'};
        await assert.rejects(h.host['attach'](other,{base:other,pins:[],writer:'device'}),/Occupied path/);
    }
});

test('startup detaches a false moved revival from the recreated note and preserves its private versions', async t=>{
    for(const tombstoneFirst of [true,false]){
        const h=fixture('replacement',encode('replacement'));
        const db=new ClientDatabase(crypto.randomUUID());t.after(()=>db.close());
        const raw=new Uint8Array(32),keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>raw,state:{}} as unknown as VaultKeys;
        const client=new VaultClient('',keys,db,{
            status(){},problem:(_,error)=>assert.fail(String(error)),
            attach:(head,_read,stored,owner)=>h.host['attach'](head,stored,owner)
        },'desktop',h.host['budget']);
        const old=(tombstoneFirst?'1':'2').repeat(32),live=(tombstoneFirst?'2':'1').repeat(32);
        const base={...client['initial'](live,'3'.repeat(32),'note'),rev:1,op:'4'.repeat(32),path:h.path,deleted:false,content:'replacement'};
        const deleted={...base,item:old,rev:2,op:'5'.repeat(32),deleted:true,content:null,deletedFrom:1};
        const putHead={...deleted,rev:3,op:'6'.repeat(32),deleted:false,deletedFrom:undefined,content:'unsent edit'};
        const seed=async(row:unknown,head:Opened)=>db.update('item/'+JSON.stringify([head.vault,head.item,head.incarnation]),()=>({put:row,result:undefined}));
        await seed({base,pins:[],writer:'device'},base);
        await seed({base:deleted,pins:[],writer:'device',textBeforeDelete:'deleted original',disk:'replacement',mine:'replacement',
            placement:{path:h.path,id:'move revival',shown:'replacement',basis:deleted.op,revival:true,deleted:false},
            replacement:{id:'stale replacement',release:[]},
            attempts:[{sending:true,mine:'unsent edit',wish:'move revival',put:{head:putHead,
                keep:[{...putHead,op:'7'.repeat(32),content:'already pinned'}]}}]},deleted);

        await client.openKnown();

        assert.equal(h.host.itemAt(h.path),live);
        assert.equal(h.reads(),1,'only the live note samples the original file');
        const state=await (await client.item(old)).state();
        assert.deepEqual(state.base,deleted);
        assert.equal(state.textBeforeDelete,'deleted original');
        for(const field of ['placement','intent','attempts','disk','mine','replacement'] as const)assert.equal(state[field],undefined,field);
        assert.deepEqual(state.pins.map(pin=>pin.content).sort(),['already pinned','unsent edit']);
        assert.equal((await (await client.item(live)).state()).base.content,'replacement');
    }
});

test('startup restores only a missing moved path with an exact published conflict copy',async t=>{
    for(const matches of [true,false]){
        const db=new ClientDatabase(crypto.randomUUID());t.after(()=>db.close());
        const raw=new Uint8Array(32),keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>raw,state:{}} as unknown as VaultKeys;
        const path='Recreated.md',copyPath='Recreated (conflict 222222).md';
        const copyText=matches?'replacement':'edited copy';
        const disk=new Map([[copyPath,copyText]]);
        const client=new VaultClient('',keys,db,{
            status(){},problem:(_,e)=>assert.fail(String(e)),
            async attach(h){
                const path=h.path!;
                return {disk:disk.get(path),merge:(_,mine)=>({value:mine,hunks:[]}),
                    adapter:{sample:()=>({value:disk.get(path)??'',generation:0,diskGeneration:0}),prepare(){},alternatePath:()=>path,
                        install(q){
                            assert.equal(disk.has(path),false,'never overwrite an existing note');
                            disk.set(path,String(q.target));return 'installed';
                        }}};
            }
        },'desktop',new OpenBudget(4096));
        const live='1'.repeat(32),old='2'.repeat(32),inc='3'.repeat(32);
        const base={...client['initial'](live,inc,'note'),rev:1,op:'4'.repeat(32),path,deleted:false,content:'replacement'};
        const copy={...base,item:old,rev:3,path:copyPath,content:copyText};
        for(const head of [base,copy])await db.update('item/'+JSON.stringify([head.vault,head.item,head.incarnation]),
            ()=>({put:{base:head,pins:[],writer:'device'},result:undefined}));

        await client.openKnown();
        await client.flush(live);

        assert.equal(disk.get(path),matches?'replacement':undefined);
        assert.equal(disk.get(copyPath),copyText);
    }
});


for(const ownerChange of ['none','rename','delete'] as const)
test('offline restore survives startup with an owner pending '+ownerChange,async t=>{
    const db=new ClientDatabase(crypto.randomUUID());t.after(()=>db.close());
    const raw=new Uint8Array(32),keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>raw,state:{}} as unknown as VaultKeys;
    const paths=new Map<string,string>();
    const makeClient=()=>new VaultClient('',keys,db,{
        status(){},problem:(_,e)=>assert.fail(String(e)),
        async attach(h,_read,stored){
            const path=stored?storedPath(stored):null;
            if(path){assert.ok(!paths.has(path));paths.set(path,h.item)}
            return {disk:undefined,merge:(_,mine)=>({value:mine,hunks:[]}),
                adapter:{sample:()=>({value:'',generation:0,diskGeneration:0}),prepare(){},alternatePath:()=>path!,install:()=> 'blocked'}};
        }
    },'desktop',new OpenBudget(4096));
    const path='Recreated.md',inc='3'.repeat(32),old='1'.repeat(32),other='2'.repeat(32);
    const first=makeClient();
    const deleted={...first['initial'](old,inc,'note'),rev:2,op:'4'.repeat(32),path,deleted:true,deletedFrom:1};
    const live={...deleted,item:other,rev:1,op:'5'.repeat(32),deleted:false,deletedFrom:undefined,content:'owner text'};
    const seed=async(head:Opened,extra={})=>db.update('item/'+JSON.stringify([head.vault,head.item,head.incarnation]),
        ()=>({put:{base:head,pins:[],writer:'device',...extra},result:undefined}));
    await seed(deleted);
    await first.openKnown();
    const offline=await first.item(old);
    assert.equal(await offline.replace('restored while offline',offline.sample(),deleted.op,[{rev:2,n:1}]),true);
    const prior=await offline.state();
    assert.equal(prior.placement?.path,path);
    await seed(live,ownerChange==='none'?{}:{
        placement:{id:'owner change',path:ownerChange==='rename'?'Renamed.md':null,
            deleted:ownerChange==='delete',shown:'owner text'}
    });
    paths.clear();
    const restarted=makeClient();
    await restarted.openKnown();

    const restored=await restarted.item(old),state=await restored.state();
    assert.equal(state.placement?.path,ownerChange==='none'?'Recreated (conflict 111111).md':path);
    assert.equal(state.placement?.revival,true);
    assert.equal(state.mine,'restored while offline');
    assert.deepEqual(state.replacement,prior.replacement,'the restore still owns its protected-version release');
    assert.equal(state.notices?.[0]?.type,ownerChange==='none'?'name-taken':undefined);
    if(ownerChange==='none'){
        assert.notEqual(state.placement?.id,prior.placement?.id);
        assert.equal(paths.get(path),other);
        assert.equal(paths.get(state.placement!.path!),old);
        assert.equal(state.notices?.[0]?.path,path);
    }else assert.equal(paths.get(path),old);
    restarted['link'].canWrite=()=>true;
    await restored.freeze();
    const pending=await restored.enqueue();
    assert.equal(pending?.head.content,'restored while offline');
    assert.deepEqual(pending?.release,[{rev:2,n:1}]);
});

test('unsupported attachment names are omitted from Status when attachments are off',()=>{
    const {host}=fixture('note',encode('note'));
    Object.assign(host,{inventory:{files:()=>[
        {path:'What?.md',extension:'md'}, {path:'What?.bin',extension:'bin'}
    ] as TFile[]}});
    Object.assign(host,{limits:{attachments:false,maxBytes:4096}});
    assert.deepEqual(host.localWaiting().map(row=>row.name),['What?.md']);
});


for(const [target,editor,operation,expected] of [
    ['accepted','accepted','changed','installed'],
    ['accepted','accepted','installed','installed'],
    ['different','accepted','changed','changed'],
    ['accepted','typed while opening','changed','changed']
] as const)
test('closed-note projection '+operation+' with target '+target+' and editor '+editor,async()=>{
    const h=fixture('accepted',encode('accepted'));
    const loc={item:'item',inc:'inc',kind:'note',path:h.path,disk:'accepted',generation:0,diskGeneration:0};
    h.paths.set(h.path,loc);
    h.host['app'].workspace.getLeavesOfType=()=>[];
    Object.assign(h.host['files'],{note:async()=>{
        h.editor(editor);
        return {kind:operation};
    }});
    const result=await h.host['write'](loc,{
        sample:{value:'accepted',generation:0,diskGeneration:0},
        base:{path:h.path,deleted:false} as Opened,target,installed:false
    });
    assert.equal(result.kind,expected);
    assert.equal(loc.diskGeneration,expected==='installed'?0:1);
});
