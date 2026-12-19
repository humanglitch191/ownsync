import "fake-indexeddb/auto";
import "../sim.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes} from "node:crypto";
import {createJiti} from "jiti";
import {fileURLToPath} from "node:url";
import {VaultClient,type VaultAdapter} from "../src/engine/client/vault.ts";
import {ClientDatabase} from "../src/engine/client/database.ts";
import {LocalItem} from "../src/engine/client/localItem.ts";
import {OpenBudget} from "../src/engine/client/seal.ts";
import type {Opened,Value} from "../src/engine/client/seal.ts";
import type {State} from "../src/engine/item.ts";
import type {VaultKeys} from "../src/keys";
import type {SyncStatusState,WaitingItem} from "../src/ui/status";

// The status-panel measurement: one refreshStatus pass over a seeded vault,
// instrumented the same way as the reconnect bench — a test-only
// CountingDatabase classifies transactions; no production counter exists.
// The plugin drives its real refreshStatus over a real VaultClient; only the
// session shell (typingOffers/localWaiting/pathOf/review plumbing that
// VaultSession owns) is a stub, and review mirrors VaultSession.review.
// Transaction counts are device-independent; elapsed is harness-specific.
//
// Recorded tables (N=2000 settled notes, 100 with persisted pending offline
// edits, 1 missing from disk, 3 sizePaused strays covering the panel filter's
// arms; fake-indexeddb harness; commit 9eb21b5, before any panel change):
//   open-panel pass: items=2003 keysScans=2 stateTurnReads=2000 (1 per item)
//                    sizePausedReads=2000 (1 per item, after plan 016's
//                    negative cache; the second per-item sizePaused read is
//                    already gone) otherTx=0 elapsed=100-103 ms
//   displayed:       waiting=103 (100 sending + 3 too large for this device)
//                    missingFiles=1 unsavedOffers=0
// Plan 017's Step 0 rule applies: the open-panel pass is sub-second at
// N=2,000 in this harness, so the plan is REJECTED-with-evidence and the
// incremental panel cache was NOT built. Re-run this bench and compare when
// touching refreshStatus or the sweep caches it reads.

const stub=fileURLToPath(new URL("./leave-obsidian.cjs",import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub,"ownsync:move-reader":stub},tryNative:false});
const {StatusFlow}=jiti("../src/ui/status.ts") as typeof import("../src/ui/status");
const {default:Ownsync}=jiti("../src/app/main.ts") as typeof import("../src/app/main");

const id=()=>randomBytes(16).toString("hex");
const tick=()=>new Promise(r=>setImmediate(r));

/** Test-only instrumentation, as in the reconnect bench: `item/` rows are the
 * state()/turn reads that deserialize note bodies; `oversize/` rows are the
 * sizePaused reads; everything else is bookkeeping. */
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

const N=2000,PENDING=N/20;
/** Seeds a settled vault the way a live one looks: N notes with bodies on disk,
 * every twentieth carrying a persisted pending offline edit (a sending row),
 * one note missing from disk, and three sizePaused strays covering the panel's
 * attachment-off/note-kind filter arms. */
async function seedVault(){
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new CountingDatabase(id());
    const texts=new Map<string,string>(),paths=new Map<string,string>(),problems:string[]=[];
    const pendingItems:string[]=[],pendingOps:{op:string;expect:number}[]=[];
    const adapter:VaultAdapter={
        status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            return {disk:texts.get(h.item),adapter:{sample:()=>({value:texts.get(h.item)??'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){texts.set(h.item,String(q.target));return 'installed'}},
                merge:()=>assert.fail('unexpected merge')};
        }
    };
    const v=new VaultClient('',keys,db,adapter,'bench',new OpenBudget(100000));
    v.connection.send=()=>true;
    const missing=id();
    for(let i=0;i<N;i++){
        const item=i===123?missing:id(),inc=id(),text='word '.repeat(4+i%20).trim();
        const base:Opened={...v['initial'](item,inc,'note'),deleted:false,path:`note ${i}.md`,rev:1,op:id(),content:text};
        paths.set(item,base.path!);
        if(i!==123)texts.set(item,text);
        const rowKey='item/'+JSON.stringify([v.codec.vault,item,inc]);
        const port={sample:()=>({value:texts.get(item)??'',generation:0,diskGeneration:0}),prepare(){},
            install(q:{target:unknown}){texts.set(item,String(q.target));return 'installed' as const},
            alternatePath:()=>base.path!};
        await LocalItem.open(db,{device:'bench',initialBase:base,link:v['link'],
            adapter:port,merge:()=>assert.fail('unexpected merge')},texts.get(item));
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
            pendingOps.push({op,expect:attempt.put.expect});
        }
    }
    // SizePaused strays: a .bin and a .md with no stored row, plus a stored note
    // whose path has no .md suffix (the itemKind arm of the panel's filter).
    const pausedBin=id(),pausedMd=id(),pausedNote=id();
    paths.set(pausedBin,'paused big.bin');paths.set(pausedMd,'paused big.md');
    await v['pauseSize'](pausedBin);await v['pauseSize'](pausedMd);
    const noteBase:Opened={...v['initial'](pausedNote,id(),'note'),deleted:false,path:'paused weird note',rev:1,op:id(),content:'stray'};
    texts.set(pausedNote,'stray');paths.set(pausedNote,noteBase.path!);
    await LocalItem.open(db,{device:'bench',initialBase:noteBase,link:v['link'],
        adapter:{sample:()=>({value:'stray',generation:0,diskGeneration:0}),prepare(){},install:()=>'installed' as const,
            alternatePath:()=>noteBase.path!},merge:()=>assert.fail('unexpected merge')},'stray');
    await v['pauseSize'](pausedNote);
    // Startup, as session.ts runs it, so items are open and cached the way the
    // panel finds them in a running plugin.
    await v.openKnown();
    return {v,db,paths,pendingItems,pendingOps,missing,pausedBin,pausedMd,pausedNote,problems:()=>problems};
}

/** The plugin drives its real refreshStatus; the session shell mirrors the
 * VaultSession surface the panel reads (review is VaultSession.review). */
type FlowShape=import("../src/ui/status").StatusFlow;
type PanelPlugin={flow:FlowShape;session:unknown;status:string;attachments:boolean;
    refreshStatus():void;statusRead?:unknown};
function panelOver(v:VaultClient,paths:Map<string,string>){
    const plugin=new Ownsync({} as never,{} as never) as unknown as PanelPlugin;
    plugin.status='synced';
    const flow=new StatusFlow({open(){},retryNow:async()=>true,showDetails(){},
        fetch:async()=>'done' as import("../src/ui/flow").Result},()=>{});
    flow.redraw=()=>{}; // the open panel
    const updates:SyncStatusState[]=[];
    const update=flow.update.bind(flow);
    flow.update=(raw:unknown)=>{updates.push(raw as SyncStatusState);update(raw)};
    plugin.flow=flow;
    plugin.session={keys:{me:{id:randomBytes(16)},state:{head:{members:[]}}},
        client:v,
        typingOffers:async()=>[],
        localWaiting:():WaitingItem[]=>[],
        pathOf:(item:string)=>paths.get(item),
        review:async(item:string)=>{const local=await v.item(item),state=await local.state();
            return {state,screen:local.sample(),missing:local.missing}}};
    return {plugin,flow,updates:()=>updates,
        settle:async()=>{while(plugin.statusRead!==undefined)await tick();await tick();await tick()}};
}

test("status panel bench: one open-panel pass over a settled vault",async t=>{
    const seeded=await seedVault();
    const {v,db,paths,pendingItems,pendingOps,missing,pausedBin,pausedMd,pausedNote,problems}=seeded;
    t.after(()=>{v.disconnect();void db.close()});
    const panel=panelOver(v,paths);
    const {plugin,updates}=panel;
    // One refreshStatus pass with the panel open, over a vault the way a running
    // plugin sees it. Displayed counts: 100 sending rows, 3 sizePaused strays,
    // 1 missing file, no unsaved typing offers.
    db.reset();
    const at=Date.now();
    plugin.refreshStatus();
    await panel.settle();
    const elapsed=Date.now()-at;
    const state=updates()[updates().length-1]!;
    const rows=state.waiting.map((w:WaitingItem)=>`${w.name}:${w.reason}`).sort();
    console.log(`status panel bench: items=${N+3} keysScans=${db.keysScans} stateTurnReads=${db.stateReads}`+
        ` sizePausedReads=${db.sizePausedReads} otherTx=${db.otherTx} elapsed=${elapsed}ms`+
        ` waiting=${state.waiting.length} missingFiles=${state.missingFiles} unsavedOffers=${state.unsavedOffers}`);
    assert.deepEqual(problems(),[]);
    assert.equal(state.unsavedOffers,0);
    assert.equal(state.missingFiles,1);
    assert.equal(state.waiting.length,PENDING+3);
    assert.equal(state.waiting.filter(w=>w.reason==='sending'||w.reason==='offline').length,PENDING);
    assert.deepEqual(rows.filter(r=>r.startsWith('paused')),['paused big.bin:too large for this device',
        'paused big.md:too large for this device','paused weird note:too large for this device']);
    // The missing file shows in the count, never as a waiting row.
    assert.ok(!state.waiting.some(w=>w.id===missing));
    assert.ok(pendingItems.length===PENDING&&pausedBin&&pausedMd&&pausedNote&&pendingOps.length===PENDING);
});
