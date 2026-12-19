import "fake-indexeddb/auto";
import "../sim.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes} from "node:crypto";
import {VaultClient,type VaultAdapter} from "../../src/engine/client/vault.ts";
import {ClientDatabase} from "../../src/engine/client/database.ts";
import {LocalItem} from "../../src/engine/client/localItem.ts";
import {OpenBudget} from "../../src/engine/client/seal.ts";
import type {Opened,Value} from "../../src/engine/client/seal.ts";
import type {State} from "../../src/engine/item.ts";
import type {VaultKeys} from "../../src/keys";

// Recorded sweep tables (N=2000 items, 95% clean / 5% persisted pending attempts,
// no inbox rows, fake-indexeddb harness; transaction counts are device-independent,
// elapsed is harness-specific). Re-run and compare when touching the sweep.
//
// BEFORE (baseline, commit 9fed067 — every sweep full, no gate, no size cache):
//   full sweep:           keysScans 2003  stateTurnReads 14000 (7N)  sizePaused 6000 (3N)  puts 100  elapsed ~8.5 s
// AFTER (sizePaused negative cache + touched-set gate + send/retire marking +
//        first-pass mark-or-retire reconciliation):
//   first-sync (full):    keysScans 3     stateTurnReads 16000 (8N: publish plus
//                                           one mark-or-retire state read per item)
//                                           sizePaused 2000        puts 100  elapsed ~3.4 s
//   reconnect-acked:       keysScans 3     stateTurnReads 0           sizePaused 0           puts 0    elapsed ~16 ms
//   reconnect-pending:    keysScans 3     stateTurnReads 700 (7x100)  sizePaused 0           puts 100  elapsed ~136 ms
//   no-ack reconnect (unacknowledged puts stay marked and re-send): 700 reads, puts 100.

const id=()=>randomBytes(16).toString("hex");

/** Test-only instrumentation. Every update() is classified by key so the bench can
 *  count transaction classes without a single production counter. `item/` rows are
 *  the state()/turn reads that deserialize note bodies; `oversize/` rows are the
 *  sizePaused reads; everything else is bookkeeping. */
class CountingDatabase extends ClientDatabase{
    keysScans=0;stateReads=0;sizePausedReads=0;otherTx=0;
    async update<T,R>(key:string,change:(old:T|undefined)=>{put?:T;remove?:true;result:R}):Promise<R>{
        if(key.startsWith('item/'))this.stateReads++;
        else if(key.includes('/oversize/'))this.sizePausedReads++;
        else this.otherTx++;
        return super.update<T,R>(key,change);
    }
    async keys(prefix:string,...page:[limit?:number,after?:string]){this.keysScans++;return super.keys(prefix,...page)}
    reset(){this.keysScans=0;this.stateReads=0;this.sizePausedReads=0;this.otherTx=0}
}

// The permanent reconnect-sweep measurement: seed a settled vault (N items, no
// inbox rows, 5% carrying persisted pending offline edits), start a fresh client
// the way session.ts does, then time the full startup sweep and the gated
// reconnect sweeps (one with everything acked and settled, one after a fresh
// round of Obsidian-style offline saves on the pending 5%).
// Future sweep changes re-run this and compare the printed tables.
test("reconnect bench: one full sweep over a settled vault",async t=>{
    const N=2000,PENDING=N/20;
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new CountingDatabase(id());
    t.after(()=>{v.disconnect();void db.close()});
    const texts=new Map<string,string>(),problems:string[]=[];
    const adapter:VaultAdapter={
        status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            return {disk:texts.get(h.item),adapter:{sample:()=>({value:texts.get(h.item)!,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){texts.set(h.item,String(q.target));return 'installed'}},
                merge:()=>assert.fail('unexpected merge')};
        }
    };
    const v=new VaultClient('',keys,db,adapter,'bench',new OpenBudget(100000));
    let sent=0;
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{
        if(f.t==='put'){sent++;puts.push({op:f.op,expect:f.expect})}
        return true;
    };
    // Seed settled rows the way a live vault looks: small note bodies on disk,
    // no inbox rows; every twentieth item also carries a persisted pending edit
    // (an attempt left sending by an offline save or a dropped acknowledgement).
    const pendingItems:string[]=[];
    const seeded=Date.now();
    for(let i=0;i<N;i++){
        const item=id(),inc=id(),text='word '.repeat(4+i%20).trim();
        const base:Opened={...v['initial'](item,inc,'note'),deleted:false,path:`note ${i}.md`,rev:1,op:id(),content:text};
        texts.set(item,text);
        const rowKey='item/'+JSON.stringify([v.codec.vault,item,inc]);
        const port={sample:()=>({value:texts.get(item)!,generation:0,diskGeneration:0}),prepare(){},
            install(q:{target:unknown}){texts.set(item,String(q.target));return 'installed' as const},
            alternatePath:()=>base.path!};
        await LocalItem.open(db,{device:'bench',initialBase:base,link:v['link'],
            adapter:port,merge:()=>assert.fail('unexpected merge')},text);
        if(i%20===0){
            pendingItems.push(item);
            const pending=text+' plus a pending offline edit '+i;
            const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowKey,s=>({result:s}));
            assert.ok(stored);
            const op=id();
            const attempt={put:{op,item,inc,epoch:0,expect:stored.base.rev,path:stored.base.path,deleted:false,
                hold:false,keep:[],release:[],chunks:[],
                head:{...stored.base,op,rev:stored.base.rev+1,content:pending}},
                mine:pending,sending:true};
            texts.set(item,pending);
            await db.update<State<Opened,Value>,void>(rowKey,s=>({put:{...s!,disk:pending,mine:pending,attempts:[attempt]},result:undefined}));
        }
    }
    const seedMs=Date.now()-seeded;
    // Startup, as session.ts runs it: openKnown opens every stored item.
    const opened=Date.now();
    await v.openKnown();
    const openMs=Date.now()-opened;
    const passes=t.mock.method(v,'syncPass');
    const sweep=async(label:string,expectedPuts:number)=>{
        db.reset();sent=0;
        const at=Date.now();
        v['changeStatus']('connecting');
        v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;
        await v.settled();
        const ms=Date.now()-at;
        console.log(`reconnect bench ${label}: items=${N} keysScans=${db.keysScans} stateTurnReads=${db.stateReads}`+
            ` sizePausedReads=${db.sizePausedReads} otherTx=${db.otherTx} puts=${sent} elapsed=${ms}ms`+
            ` (seed=${seedMs}ms openKnown=${openMs}ms)`);
        assert.deepEqual(problems,[]);
        assert.equal(sent,expectedPuts);
    };
    // The startup sync is the one full pass; it publishes the 100 persisted attempts.
    await sweep('first-sync',PENDING);
    // The worker's acknowledgements arrive on the live connection (unmeasured), so
    // the steady state has no pending work at all.
    for(const p of puts)await v['receive']({t:'ok',op:p.op,rev:p.expect+1});
    await v.settled();
    await sweep('reconnect-acked',0);
    // A fresh round of Obsidian-style offline saves on the 5%: host mutations reach
    // the engine only through LocalItem + flush(), exactly as session.ts does it.
    v['changeStatus']('offline');
    for(const item of pendingItems){
        const local=await v.item(item);
        const text=texts.get(item)!+' typed again offline';
        texts.set(item,text);
        await local.diskSaved(text,local.captureDiskSave());
        await v.flush(item);
    }
    await sweep('reconnect-pending',PENDING);
});
