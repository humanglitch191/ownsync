import { checkpointQuery } from "../../../../server/src/checkpointCapability";
import {MissingOpening} from "./inventory";
import {encodeClient} from "../../../../server/src/wire";
import {decodeItemServer, decodeRotationAnswer, encodeItemClient, encodeRotation, isItemServerFrame} from "../../../../server/src/itemsCodec";
import type {VaultKeys} from "../../keys";
import {vaultUrl} from "./membership";
import type {OpenBudget} from "./seal";

// The inventory is an independent keyset scan. Its page boundaries and streamed
// responses must never be confused with the main connection's receive cursor.
export class InventorySocket {
    private queue:Uint8Array[]=[];
    private queued=0;
    private wake?:()=>void;
    private closed=false;
    private constructor(private socket:WebSocket,private budget:OpenBudget){
        socket.binaryType="arraybuffer";
        socket.onmessage=(e:MessageEvent<unknown>)=>{
            if(!(e.data instanceof ArrayBuffer)){this.close();return}
            const bytes=new Uint8Array(e.data);
            this.queued+=bytes.length;
            if(this.queued>budget.bytes){this.close();return}
            this.queue.push(bytes);this.wake?.();
        };
        socket.onclose=()=>{this.closed=true;this.wake?.()};
    }
    private close(){this.closed=true;this.socket.close();this.wake?.()}
    static async use<T>(host:string,keys:VaultKeys,budget:OpenBudget,action:(session:InventorySocket)=>Promise<T>,signal?:AbortSignal){
        const token=await keys.token();
        signal?.throwIfAborted();
        const ws=new WebSocket(vaultUrl(host,keys.vaultId)+checkpointQuery("read"));
        const session=new InventorySocket(ws,budget);
        const cancel=()=>session.close();
        signal?.addEventListener("abort",cancel,{once:true});
        try{
            await new Promise<void>((ok,fail)=>{
                ws.onopen=()=>ok();
                ws.addEventListener("close",()=>fail(Error("Rotation connection closed")),{once:true});
                ws.onerror=()=>fail(Error("Rotation connection failed"));
            });
            ws.send(encodeClient({t:"hello",token}));
            return await action(session);
        }finally{signal?.removeEventListener("abort",cancel);session.close()}
    }
    send(bytes:Uint8Array){this.socket.send(bytes)}
    async read(){
        while(!this.closed && !this.queue.length)await new Promise<void>(resolve=>{this.wake=resolve});
        if(this.closed)throw Error("Rotation connection closed");
        const bytes=this.queue.shift()!;
        this.queued-=bytes.length;
        return bytes;
    }
    private async answer(){
        for(;;){
            const bytes=await this.read();
            if(isItemServerFrame(bytes) && decodeItemServer(bytes).t==="item")continue;
            return bytes;
        }
    }
    async reference(){
        this.socket.send(encodeRotation({t:"rotationList"}));
        const f=decodeRotationAnswer(await this.answer());
        if(f.t!=="rotationList" || f.epoch!==f.activeEpoch)throw new MissingOpening("Waiting for the current rotation list");
        return f;
    }
    async chunk(id:string){
        this.socket.send(encodeItemClient({t:"chunkGet",id}));
        const frame=decodeItemServer(await this.answer());
        if(frame.t!=="chunk" || frame.id!==id)throw Error("Missing rotation list piece");
        return frame.sealed;
    }
}
