import 'fake-indexeddb/auto';
import {VaultClient} from '../../src/engine/client/vault';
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
    const paths=new Map(),editors:{view:object}[]=[],doc={querySelectorAll:()=>[]};
    let reads=0,mtime=file.stat.mtime,afterRead=()=>{};
    const session=Object.assign(Object.create(VaultSession.prototype),{
        joining:true,paths,budget:new OpenBudget(budget),
        app:{vault:{configDir:'.obsidian',getFileByPath:()=>file,adapter:{stat:async()=>({type:'file',size:bytes.length,mtime})}},
            workspace:{rootSplit:{doc},iterateAllLeaves:(visit:(leaf:object)=>void)=>editors.forEach(visit)}},
        files:{read:async()=>{reads++;afterRead();return bytes}},
        client:{codec:{stageAttachment:()=>assert.fail('a comparison staged a file')}},
    }) as {joinCandidate:(h:Opened,loc:{path:string|null;disk?:Value})=>Promise<undefined|(()=>Value|undefined)>};
    const loc:{path:string|null;disk?:Value}={path:null};
    function editor(text:string){
        const state={doc:{toString:()=>text}};
        const view=Object.assign(new MarkdownView(),{file,containerEl:{ownerDocument:doc},getMode:()=> 'source',editor:{cm:{state}}});
        editors.push({view});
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
