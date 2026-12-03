import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {VaultKeys,newRecovery} from '../../src/keys.ts';
import {VaultClient} from '../../src/engine/client/vault.ts';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {OpenBudget,type Value} from '../../src/engine/client/seal.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';
import {memoryPorts} from '../sim.ts';

for(const scenario of ['ordinary','offline','pending','restart','fork'] as const)
test('revival publication with '+scenario, async t=>{
    const id=()=>crypto.randomUUID().replace(/-/g,''), name=id(), item=id(), setting=id();
    const ports=memoryPorts(), save=ports.save;
    let suspend=false, reached!:()=>void, release!:()=>void;
    const entered=new Promise<void>(r=>reached=r), gate=new Promise<void>(r=>release=r);
    ports.save=async s=>{if(suspend && s.pending){reached();await gate} await save(structuredClone(s))};
    let keys=await VaultKeys.fresh(setting,ports,{},new Map([[0,crypto.getRandomValues(new Uint8Array(32))]]));
    await keys.genesis();await keys.receive([keys.pendingOffer!]);
    let db=new ClientDatabase(name), editor='one\n\ntwo\n', generation=0, fetches=0, puts=0;
    t.after(()=>db.close());
    const makeClient=()=>new VaultClient('',keys,db,{status(){},problem(_,e){assert.fail(String(e))},
        async attach(){throw Error('unexpected attachment')}},'phone',new OpenBudget(100000));
    let c=makeClient();
    const base={...c['initial'](item,id(),'note'),op:id(),rev:1,deleted:false,path:'P.md',content:editor};
    const theirs={...base,rev:2,op:id(),content:'one\n\ntwo theirs\n'};
    const port={sample:()=>({value:editor,generation,diskGeneration:0}),prepare(){},alternatePath:()=>base.path,
        install(q:{target:Value}){assert.ok(typeof q.target==='string');editor=q.target;generation++;return 'installed' as const}};
    const open=async(disk:string)=>{
        const local=await LocalItem.open(db,{device:'phone',initialBase:base,link:c['link'],adapter:port,
            merge:(b,m,r)=>markdownStrategy(String(b),String(m),String(r))},disk);
        c['sessions'].set(item+"/"+base.incarnation,Promise.resolve(local));
        c['current'].set(item,item+"/"+base.incarnation);c['status']='synced';
        t.mock.method(c,'version',async()=>{fetches++;return theirs});
        t.mock.method(c.connection,'send',(f:Parameters<typeof c.connection.send>[0])=>{if(f.t==='put')puts++;return true});
        return local;
    };
    let local=await open(editor);
    editor='one mine\n\ntwo\n';generation++;await local.freeze();
    const disk=editor;await local.diskSaved(disk,local.captureDiskSave());
    await local.pull({...base,rev:3,op:id(),path:null,deleted:true,deletedFrom:2,content:null});
    let saving:Promise<void>|undefined;
    if(scenario==='offline')c['status']='offline';
    if(scenario==='fork')Object.assign(keys.state,{fork:[]});
    if(scenario==='pending'||scenario==='restart'){
        suspend=true;saving=keys.replaceRecovery(await newRecovery(keys.vaultId));await entered;
        assert.ok(keys.state.pending);assert.equal(keys.pendingOffer,undefined);
    }
    const publish=t.mock.method(c as unknown as {publish(i:string):Promise<void>},'publish');
    editor='one mine!\n\ntwo\n';generation++;
    await c.flush(item);
    assert.equal(publish.mock.callCount(),1,'a pass which began with fetchRevision cannot recurse');
    if(scenario!=='ordinary'){
        assert.equal(fetches,0);assert.equal(puts,0);
        assert.equal((await local.state()).placement?.fetchRevision,2);
        assert.equal((await local.state()).mine,editor,'the local freeze must run before autosave');
    }
    if(scenario==='fork')return;
    if(scenario==='offline'){c['status']='synced';await c.flush(item)}
    if(scenario==='restart'){
        await db.close();db=new ClientDatabase(name);editor=disk;generation=0;
        keys=await VaultKeys.open(setting,ports);c=makeClient();local=await open(disk);
        await c.flush(item);
    }else if(scenario==='pending'){
        release();await saving;await keys.receive([keys.pendingOffer!]);
        // A settled membership causes the ordinary status callback to recover pending items.
        c['changeStatus']('catching up');
        await new Promise<void>((ok,fail)=>{
            const pass=c['publish'].bind(c);
            c['publish']=async i=>{try{await pass(i);ok()}catch(e){fail(e)}};
            c['changeStatus']('synced');
        });
    }
    assert.equal(fetches,1);assert.equal(puts,1);
    const p=await local.enqueue();assert.ok(p);
    await local.pull(p.head);await local.prepare();await local.dispatch();await local.finish();
    assert.equal(editor,scenario==='pending'?'one mine!\n\ntwo\n':'one mine!\n\ntwo theirs\n');
});
