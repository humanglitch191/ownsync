import type {VaultKeys} from "../../keys";
import type {EngineConnection} from "./connection";
import {InventorySocket} from "./inventorySocket";
import {publishIfMissing} from "./rotation";
import {openHeadList,type HeadListRef} from "./headList";
import type {ClientDatabase} from "./database";
import {TooLarge,type OpenBudget} from "./seal";

type Source={reference():Promise<HeadListRef>;chunk(id:string):Promise<Uint8Array>};
type List=Awaited<ReturnType<typeof openHeadList>>;
export class MissingOpening extends Error {}

/** Cache pages only after the Worker reader authenticated the complete list. */
export async function readInventory(db:ClientDatabase,prefix:string,vault:Uint8Array,key:Uint8Array,
        epoch:number,budget:OpenBudget,verifiedOpening:()=>Promise<string|undefined>,
        remote:(read:(source:Source)=>Promise<List>)=>Promise<List>, remember:(size:number)=>void){
    const cache=prefix+"inventory/", refKey=cache+epoch, pageKey=(id:string)=>refKey+"/"+id;
    const pins=await db.entries<HeadListRef>(IDBKeyRange.only(refKey)), prior=pins[0];
    if(pins.length && (!prior || !prior.opening))throw Error("Invalid pinned rotation reference");
    const opening=prior===undefined ? await verifiedOpening() : prior.opening;
    if(!opening)throw new MissingOpening("Waiting for verified membership");
    const open=async(ref:HeadListRef,read:(id:string)=>Promise<Uint8Array>,cachePages:boolean)=>{
        let clearBytes=0,sealedBytes=0;
        const pages=new Map<string,Uint8Array>();
        const list=await openHeadList(vault,key,ref,async id=>{
            const sealed=await read(id),clear=Math.max(0,sealed.byteLength-28);
            budget.check(clearBytes+sealedBytes+sealed.byteLength+clear);
            clearBytes+=clear;
            if(cachePages){pages.set(id,sealed);sealedBytes+=sealed.byteLength}
            return sealed;
        },{epoch,opening},candidate=>db.cacheInventory(cache,candidate,pages));
        remember(clearBytes);
        return list;
    };
    if(prior!==undefined){
        try{return await open(prior,async id=>{
            const bytes=await db.update<Uint8Array,Uint8Array|undefined>(pageKey(id),v=>({result:v}));
            if(!bytes)throw Error("Missing cached rotation page");
            return bytes;
        },false)}catch(e){if(e instanceof TooLarge)throw e}
    }
    return remote(async s=>open(prior===undefined ? await s.reference() : prior,id=>s.chunk(id),true));
}

/** Called on the ordinary sync pass, even when there are no older incoming heads. */
export function publishInventory(db:ClientDatabase,prefix:string,host:string,keys:VaultKeys,
        connection:EngineConnection,budget:OpenBudget,signal:AbortSignal){
    return budget.run(async()=>{
        const epoch=keys.epoch;
        if(!epoch || !connection.canWrite(epoch) || signal.aborted)return;
        const cache=prefix+"inventory/";
        const [pinned]=await db.entries<number>(IDBKeyRange.only(cache+"epoch"));
        if(pinned===epoch)return;
        const latest=pinned===undefined ? undefined : (await db.entries<HeadListRef>(IDBKeyRange.only(cache+pinned)))[0];
        if(pinned!==undefined && latest?.epoch!==pinned)throw Error("Missing pinned rotation reference");
        await InventorySocket.use(host,keys,budget,async wire=>{
            await publishIfMissing(wire,keys.vaultId,epoch,async wanted=>{
                const opening=await connection.verifiedOpening(wanted),vmk=keys.keyFor(wanted);
                if(!opening || !vmk || !connection.canWrite(epoch))throw new MissingOpening("Waiting for verified membership");
                return {opening,vmk};
            },latest,(ref,pages)=>db.cacheInventory(cache,ref,pages),bytes=>budget.check(bytes));
        },signal);
    });
}
