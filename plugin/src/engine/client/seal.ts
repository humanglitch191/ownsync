import {applyNoteSplice, escapedNoteBytes, MIN_CHECKPOINT_UNITS, noteSplice, packCheckpointNote, validSplice} from "./noteSplice.ts";
import {openLegacyChunk, validLegacy, type LegacyVersion} from "./legacyChunk.ts";
import {visiblePath} from "../../core/table/path.ts";
import * as P from "../../../../protocol/ownsync.ts";
import type {Content, Head, Put as WirePut} from "../../../../server/src/itemsCodec";
import {MAX_ENVELOPE, MAX_MARK, MAX_CHUNK, CHUNK_OVERHEAD} from "../../../../server/src/wire.ts";
import {FILE_BYTES} from "../../../../server/src/itemsHistory.ts";
import type {VaultKeys} from "../../keys";
import type {Header, Put, WorkerLink} from "../item.ts";

export interface Attachment {hash: string; size: number; chunks: string[]; stage?:string; legacy?:LegacyVersion}
export type Value = string | Attachment;
export interface Opened extends Header {content: Value | null; last: Record<string,string>}
export interface ReceivedPieces {
    read(ref:Attachment,name:string):Promise<Uint8Array|undefined>;
    write(ref:Attachment,name:string,data:Uint8Array):Promise<void>;
    remove(ref:Attachment,name:string):Promise<void>;
    file(ref:Attachment):Promise<Uint8Array|undefined>;
    epoch?(ref:Attachment,epoch?:number):Promise<number|undefined>;
    confirmed?(ref:Attachment,value?:{epoch:number;names:string[]}):Promise<{epoch:number;names:string[]}|undefined>;
    fetch?(name:string):Promise<Uint8Array>;
}
export interface Chunks {
    received?: ReceivedPieces;
    read(name: string, stage:string): Promise<Uint8Array | undefined>;
    write(name: string, bytes: Uint8Array, stage:string): Promise<void>;
}
interface Piece {id: string; epoch: number; sealed: Uint8Array}
type Upload = (piece: Piece) => Promise<void>;
type Fetch = (id: string) => Promise<Uint8Array>;
type SnapshotPacket={id:string;epoch:number;refs:{item:string;rev:number}[];names:Uint8Array;chunks:string[]};
export type OpenSnapshot=(packet:SnapshotPacket,fetch:Fetch,retained?:number)=>Promise<string[]>;
type Keys = Pick<VaultKeys, "vaultId" | "epoch" | "keyFor" | "state">;
type Coordinates = Pick<Head,"item"|"inc"|"op"|"rev"|"path"|"deleted"|"epoch">;
type NoteCheckpoint = Pick<Head,"item"|"inc"|"epoch"|"rev"|"op"|"chunks"> & {origin:number; bytes:number; text:string};
type NoteWriteMode = "legacy" | "checkpoint" | "checkpoint-or-splice";
const text = new TextEncoder(), utf8 = new TextDecoder("utf-8", {fatal:true,ignoreBOM:true});
const json = (v: unknown) => text.encode(JSON.stringify(v));
function parse(v: Uint8Array): unknown {
    try { return JSON.parse(utf8.decode(v)); }
    catch { throw Error("Invalid sealed document format"); }
}
const invalidPathCharacters = new RegExp(`[<>:"|?*${String.fromCharCode(0)}-${String.fromCharCode(31)}]|[. ]$`);

export function hasInvalidPathCharacters(part: string): boolean {
    return invalidPathCharacters.test(part);
}

export class InvalidPath extends Error {}
export function validVaultPath(path: unknown): path is string {
    return visiblePath(path) && text.encode(path).length<=4095 && !path.split("/").some(part=>
        text.encode(part).length>255 || hasInvalidPathCharacters(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
export function checkPath(path: unknown): asserts path is string {
    if (validVaultPath(path)) return;
    const detail = typeof path === "string" ? ": " + path.slice(0, 300) + (path.length > 300 ? "…" : "") : "";
    throw new InvalidPath("Invalid vault path" + detail);
}
export function checkNames(names: unknown, count:number): asserts names is string[] {
    if(!Array.isArray(names) || names.length!==count)throw Error("Incomplete snapshot names");
    for(const name of names)checkPath(name);
}
export class TooLarge extends Error {
    constructor(){super("too large for this device")}
}
export class OpenBudget {
    private tail=Promise.resolve();
    private owner?:symbol;
    private held=0;
    private cached=new Map<object,{bytes:number;evict:()=>void}>();
    constructor(public bytes:number){this.resize(bytes)}
    resize(bytes:number){
        if(!Number.isSafeInteger(bytes)||bytes<=0)throw RangeError("Invalid host budget");
        this.bytes=bytes;
        if(this.held<=bytes)this.check(0);
        else{
            for(const record of this.cached.values())record.evict();
            this.cached.clear();
        }
    }
    check(bytes:number){
        if(!Number.isSafeInteger(bytes)||bytes<0||bytes+this.held>this.bytes)throw new TooLarge();
        let occupied=bytes+this.held;
        for(const record of this.cached.values())occupied+=record.bytes;
        for(const [owner,record] of this.cached){
            if(occupied<=this.bytes)break;
            this.cached.delete(owner);occupied-=record.bytes;record.evict();
        }
    }
    cache(owner:object,bytes:number,evict:()=>void){
        this.release(owner);this.check(bytes);this.cached.set(owner,{bytes,evict});
    }
    release(owner:object){this.cached.delete(owner)}
    delivery<T>(work:(owner:symbol)=>Promise<T>,existing?:symbol){
        if(existing!==undefined && existing===this.owner)return work(existing);
        return this.run(async()=>{
            const owner=this.owner=Symbol();
            try{return await work(owner)}
            finally{this.owner=undefined;this.held=0}
        });
    }
    retain(owner:symbol,bytes:number){
        if(this.owner!==owner)throw Error("Expired memory reservation");
        this.check(bytes);this.held+=bytes;
    }

    // A single assembly owns the allowance until its promise settles. Sharing this
    // object across vault clients makes their concurrent reads wait on the same queue.
    run<T>(work:()=>Promise<T>,owner?:symbol):Promise<T>{
        if(owner!==undefined && owner===this.owner)return work();
        const next=this.tail.then(work);
        this.tail=next.then(()=>{},()=>{});
        return next;
    }
}
class AuthenticationFailure extends Error {constructor(){super("Ciphertext authentication failed")}}

const id = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
const tag = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const nat = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function checkpointOpenBytes(length:number, manifest:number) {
    // Checkpoint bytes, UTF-16 decode/parse and splice result, plus one sealed and plain piece.
    return Math.max(8*(length+manifest)+2*Math.min(length,P.PART_SIZE)+CHUNK_OVERHEAD,2*(length+6*manifest));
}
const empty = (kind: string): Value => kind === "note" ? "" : {hash:"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",size:0,chunks:[]};
function assemblyBytes(ref:Attachment){
    const piece=Math.min(ref.size,pieceSize(ref));
    // Output, decrypted piece and sealed input. The legacy opener copies the sealed input.
    return ref.size+piece+(piece?(ref.legacy?2:1)*(piece+CHUNK_OVERHEAD):0);
}
const pieceSize = (ref: Attachment) => ref.legacy ? MAX_CHUNK : P.PART_SIZE;
function validRef(v: unknown): v is Attachment {
    if (!v || typeof v !== "object") return false;
    const a = v as Attachment;
    return tag(a.hash) && nat(a.size) && a.size <= FILE_BYTES && Array.isArray(a.chunks) &&
        (a.legacy === undefined || validLegacy(a.legacy)) && a.chunks.length === Math.ceil(a.size / pieceSize(a)) && a.chunks.every(tag);
}
function validHead(value: unknown, recoverContent=false): asserts value is Opened {
    const h = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
    if(value && h?.path!==null && !recoverContent)checkPath(h?.path);
    if(value && h?.version!==1)throw Error("Unknown item format");
    if (!h || !id(h.vault) || !id(h.item) || !id(h.incarnation) || !id(h.op) ||
        (h.deletedFrom !== undefined && (!h.deleted || !nat(h.deletedFrom) || !nat(h.rev) || h.deletedFrom >= h.rev)) ||
        !nat(h.epoch) || !nat(h.rev) || h.version !== 1 || typeof h.deleted !== "boolean" ||
        (h.path !== null && typeof h.path !== "string") || (h.kind !== "attachment" && h.kind !== "note") ||
        !h.last || typeof h.last !== "object" || Array.isArray(h.last) ||
        !Object.entries(h.last).every(([k,v]) => id(k) && id(v)) ||
        !(h.deleted ? h.content === null : h.kind === "note" ? typeof h.content === "string" : validRef(h.content)))
        throw Error("Invalid opened item");
}

export function openedLink(keys: Keys): WorkerLink<Opened,Value> {
    return {
        epoch: () => keys.epoch,
        supports: h => h.version === 1 && h.vault === P.hex(keys.vaultId),
        canWrite: e => keys.epoch === e && !keys.state.pending && !keys.state.removed && !keys.state.fork,
        open: h => h.content ?? empty(h.kind), last: h => h.last,
        chunks: h => validRef(h.content) ? h.content.chunks : [],
        seal: (header,content,last) => {
            const {vault,item,incarnation,kind,version,epoch,rev,op,path,deleted} = header;
            return {vault,item,incarnation,kind,version,epoch,rev,op,path,deleted,...(deleted && header.deletedFrom!==undefined ? {deletedFrom:header.deletedFrom} : {}),content,last:{...last}};
        }
    };
}

type LiveCheck = (epoch:number, wire:Head, slot:number,owner?:symbol)=>Promise<boolean>;
export class ItemSeal {
    private sizes=new WeakMap<Opened,number>();
    private admitted=new WeakMap<Opened,number>();
    // One confirmed checkpoint and one ACK candidate, evictable under the shared host budget.
    private checkpoint?: NoteCheckpoint;
    private pendingCheckpoint?: NoteCheckpoint;
    private readonly pendingOwner = {};
    private noteGeneration = 0;
    private deltaOpenBytes = new WeakMap<WirePut,number>();
    readonly vault: string;
    private get budget(){return this.allowance.bytes}
    constructor(private keys: Keys, private local: Chunks, readonly allowance: OpenBudget, private permits?:LiveCheck) {
        this.vault = P.hex(keys.vaultId);
    }
    private key(epoch: number, purpose: string) {
        const raw = this.keys.keyFor(epoch);
        if (!raw) throw Error("Missing epoch key");
        return P.engineKey(raw,this.keys.vaultId,purpose);
    }
    private async encrypt(purpose: string, epoch: number, fields: unknown[], bytes: Uint8Array) {
        const nonce = P.randomBytes(12), key = await this.key(epoch,purpose);
        const aad = json(["ownsync/engine",1,purpose,this.vault,epoch,...fields]);
        return P.concat(nonce,await P.sealAead(key,nonce,bytes,aad));
    }
    private async decrypt(purpose: string, epoch: number, fields: unknown[], bytes: Uint8Array, limit: number): Promise<Uint8Array> {
        if (bytes.length < 28 || bytes.length > MAX_ENVELOPE) throw Error("Invalid sealed length");
        const aad = json(["ownsync/engine",1,purpose,this.vault,epoch,...fields]);
        if(bytes.length-28>limit)throw new TooLarge();
        const key=await this.key(epoch,purpose);
        try{return await P.openAead(key,bytes.subarray(0,12),bytes.subarray(12),aad)}
        catch{throw new AuthenticationFailure()}
    }
    async pathTag(path: string | null) {
        if(path!==null)checkPath(path);
        return this.tagValue(path);
    }
    private async tagValue(path:string|null){
        if(path===null)return "0".repeat(64);
        return P.hex(await P.tablePathKey(await this.key(0,"path"),path));
    }
    private async name(bytes: Uint8Array, epoch: number) {
        return P.hex(await P.hmac(await this.key(epoch,"chunk-name"),await P.sha256(bytes)));
    }
    private async upload(bytes: Uint8Array, epoch: number, send: Upload) {
        const name = await this.name(bytes,epoch);
        await send({id:name,epoch,sealed:await this.encrypt("chunk",epoch,[name],bytes)});
        return name;
    }
    private async download(name: string, epoch: number, fetch: Fetch, limit: number) {
        if (!tag(name)) throw Error("Invalid chunk name");
        const bytes = await this.decrypt("chunk",epoch,[name],await fetch(name),Math.min(limit,P.PART_SIZE));
        if (name !== await this.name(bytes,epoch)) throw Error("Chunk hash mismatch");
        return bytes;
    }
    async verifyStoredPiece(name:string,epoch:number,sealed:Uint8Array){
        await this.download(name,epoch,async()=>sealed,P.PART_SIZE);
    }
    // The caller owns the source buffer until this promise settles.
    stageAttachment(bytes:Uint8Array,owner?:symbol){return this.allowance.run(()=>this.stage(bytes),owner)}
    private async stage(bytes: Uint8Array): Promise<Attachment> {
        this.allowance.check(bytes.length);
        if (bytes.length > FILE_BYTES) throw RangeError("Attachment too large");
        const stage=crypto.randomUUID(), stable = bytes.slice(), chunks: string[] = [], epoch = this.keys.epoch;
        for (let i=0; i<stable.length; i+=P.PART_SIZE) {
            const part = stable.subarray(i,i+P.PART_SIZE), name = await this.name(part,epoch);
            await this.local.write(name,part,stage);
            chunks.push(name);
        }
        return {hash:P.hex(await P.sha256(stable)),size:stable.length,chunks,stage};
    }
    attachment(ref: Attachment,owner?:symbol) {return this.allowance.run(()=>this.assemble(ref),owner)}
    private async assemble(ref: Attachment) {
        if (!validRef(ref)) throw Error("Invalid attachment reference");
        this.allowance.check(assemblyBytes(ref));
        const scratch=this.local.received;
        const read=async(name:string)=>(ref.stage ? await this.local.read(name,ref.stage) : undefined) ?? await scratch?.read(ref,name);
        const first=ref.chunks[0] && await read(ref.chunks[0]);
        // After verified materialization the file owns these bytes. If it has
        // since changed, fetch its exact immutable pieces under their recorded key.
        if(!first && scratch && ref.size){
            const file=await scratch.file(ref);
            if(file?.length===ref.size && P.hex(await P.sha256(file))===ref.hash)return file;
        }
        const all=new Uint8Array(ref.size);
        let offset=0;
        const confirmed=ref.stage && scratch?.confirmed ? await scratch.confirmed(ref) : undefined;
        for(const [i,name] of ref.chunks.entries()){
            const length=Math.min(pieceSize(ref),ref.size-offset);
            let bytes=i ? await read(name) : first || undefined;
            if(!bytes && scratch?.fetch){
                const epoch=confirmed?.epoch ?? await scratch.epoch?.(ref);
                if(ref.legacy)bytes=await openLegacyChunk(this.keys,ref.legacy,i,name,length,await scratch.fetch(name));
                else if(epoch!==undefined)bytes=await this.download(confirmed?.names[i] ?? name,epoch,scratch.fetch.bind(scratch),length);
            }
            if(!bytes || bytes.length!==length)throw Error("Missing attachment data");
            all.set(bytes,offset);offset+=bytes.length;
        }
        if(P.hex(await P.sha256(all))!==ref.hash)throw Error("Attachment hash mismatch");
        return all;
    }
    async attachmentWritten(ref:Attachment,readBack:()=>Promise<Uint8Array|undefined>,retire?:(names:readonly string[])=>Promise<boolean>, confirmedEpoch?:number){
        const received=this.local.received;
        if(!received)return false;
        return this.allowance.run(async()=>{
            if(!validRef(ref))throw Error("Invalid attachment reference");
            this.allowance.check(ref.size);
            const file=await readBack();
            if(file?.length!==ref.size || P.hex(await P.sha256(file))!==ref.hash)return false;
            if(ref.stage && confirmedEpoch!==undefined && received.confirmed){
                const names:string[]=ref.legacy ? ref.chunks.slice() : [];
                if(!ref.legacy)for(let at=0;at<file.length;at+=P.PART_SIZE)names.push(await this.name(file.subarray(at,at+P.PART_SIZE),confirmedEpoch));
                await received.confirmed(ref,{epoch:confirmedEpoch,names});
                if(retire)return retire(names);
            }
            if(retire)return retire(ref.chunks);
            for(const name of new Set(ref.chunks))await received.remove(ref,name);
            return true;
        });
    }
    private fields(c: Coordinates, kind: string, slot: number, names: string[]) {
        return [c.item,c.inc,kind,c.rev,c.op,c.path,c.deleted,slot,names];
    }
    private async encodeHead(original: Opened, c: Coordinates, slot: number, send: Upload, inline: number,
        candidate?:(base:NoteCheckpoint)=>void, reuseCheckpoint=false): Promise<Content> {
        validHead(original);
        const attachments: string[] = [];
        let h = original;
        if (validRef(original.content) && original.content.legacy) {
            const {hash,size,chunks,legacy}=original.content;
            attachments.push(...chunks);
            h={...original,content:{hash,size,chunks,legacy}};
        } else if (validRef(original.content)) {
            const bytes = await this.assemble(original.content);
            for (let i=0; i<bytes.length; i+=P.PART_SIZE) {
                const part = bytes.subarray(i,i+P.PART_SIZE), name = await this.upload(part,c.epoch,send);
                attachments.push(name);
            }
            h = {...original,content:{hash:original.content.hash,size:original.content.size,chunks:attachments}};
        }
        let checkpointNote = !!candidate && !slot && typeof h.content === "string" &&
            h.content.length >= MIN_CHECKPOINT_UNITS;
        if (checkpointNote && typeof h.content === "string") {
            if (h.content.length > FILE_BYTES) throw new TooLarge();
            const base = reuseCheckpoint ? this.checkpoint : undefined;
            if (base && base.item === c.item && base.inc === c.inc && base.epoch === c.epoch && base.rev === c.rev - 1) {
                const splice = noteSplice(base.text, h.content);
                if (splice) {
                    const meta = packCheckpointNote(h,base.bytes,splice);
                    if (meta.length + 28 <= inline && base.bytes + meta.length * 6 <= FILE_BYTES &&
                        checkpointOpenBytes(base.bytes,meta.length) <= this.budget) {
                        this.allowance.check(meta.length * 3);
                        const chunks = base.chunks.slice();
                        candidate?.({...base, rev:c.rev, op:c.op});
                        return {head:await this.encrypt("head", c.epoch, this.fields(c,h.kind,slot,chunks),meta), chunks};
                    }
                }
            }
            const bytes=json({...h,content:""}).length+escapedNoteBytes(h.content);
            if (bytes > FILE_BYTES) throw new TooLarge();
            const encodeBytes=3*bytes+2*h.content.length+3*Math.min(bytes,P.PART_SIZE);
            // The legacy writer can still save a note outside the optimization's working set.
            checkpointNote=Math.max(encodeBytes,checkpointOpenBytes(bytes,0)) <= this.budget;
            if (checkpointNote) this.allowance.check(encodeBytes);
        }
        if(typeof h.content==="string")this.allowance.check(h.content.length);
        const payload = json(h);
        this.allowance.check(payload.length);
        const encode = (bytes: Uint8Array, names: string[]) =>
            this.encrypt("head",c.epoch,this.fields(c,h.kind,slot,names),bytes);
        if (!checkpointNote && payload.length+29<=inline) return {head:await encode(P.concat(Uint8Array.of(0),payload),attachments),chunks:attachments};
        const chunks: string[] = [];
        for (let i=0; i<payload.length; i+=P.PART_SIZE) {
            if (chunks.length + attachments.length >= MAX_MARK) throw RangeError("Too many chunks for a version");
            chunks.push(await this.upload(payload.subarray(i,i+P.PART_SIZE),c.epoch,send));
        }
        const bodyCount = chunks.length;
        if (checkpointNote && typeof h.content === "string") {
            candidate?.({...c, origin:c.rev, bytes:payload.length, text:h.content, chunks:chunks.slice()});
        }
        chunks.push(...attachments);
        return {head:await encode(P.concat(Uint8Array.of(1),json([bodyCount,payload.length])),chunks),chunks};
    }
    put(p:Put<Opened>,send:Upload,mode:NoteWriteMode="legacy"){
        const generation=this.noteGeneration;
        return this.allowance.run(()=>this.encodePut(p,send,mode,generation));
    }
    private async encodePut(p: Put<Opened>, send: Upload, mode:NoteWriteMode, generation:number): Promise<WirePut> {
        this.discardNotePut(p.op);
        const h = p.head, c = {item:h.item,inc:h.incarnation,op:h.op,rev:h.rev,epoch:h.epoch,path:await this.pathTag(h.path),deleted:h.deleted};
        if (h.vault !== this.vault || p.op !== h.op || p.inc !== c.inc || p.item !== h.item ||
            p.expect+1 !== h.rev || p.deleted !== h.deleted || p.epoch !== h.epoch || p.path !== h.path)
            throw Error("Inconsistent frozen attempt");
        // Reserve all fixed fields and the chunk lists in the actual wire encoder.
        const inline = Math.max(0, Math.floor((MAX_ENVELOPE - 256 - 16*p.release.length)/(1+p.keep.length)));
        let candidate:NoteCheckpoint|undefined;
        const build = async (limit: number) => {
            candidate = undefined;
            const first = await this.encodeHead(h,c,0,send,limit,
                mode==="legacy" ? undefined : base=>{candidate=base}, mode==="checkpoint-or-splice");
            const keep: Content[] = [];
            for (const k of p.keep) {
                if (k.vault!==h.vault || k.item!==h.item || k.incarnation!==h.incarnation || k.kind!==h.kind) throw Error("Mismatched kept item");
                keep.push(await this.encodeHead(k,c,keep.length+1,send,limit));
            }
            return {item:c.item,inc:c.inc,op:c.op,epoch:c.epoch,expect:p.expect,path:c.path,deleted:c.deleted,hold:p.hold,
                release:p.release,keep,...first};
        };
        const length = (v: Awaited<ReturnType<typeof build>>) => 116 + 16*v.release.length +
            [v,...v.keep].reduce((n,e)=>n+8+e.head.length+32*e.chunks.length,0);
        const first = await build(Math.min(inline,MAX_CHUNK));
        const wire = length(first) <= MAX_ENVELOPE ? first : await build(0);
        if (length(wire) > MAX_ENVELOPE) throw RangeError("Put exceeds frame capacity");
        if (candidate && candidate.origin!==c.rev)
            this.deltaOpenBytes.set(wire,checkpointOpenBytes(candidate.bytes,wire.head.length-28));
        if (candidate && generation===this.noteGeneration) this.remember(candidate,true);
        return wire;
    }
    isCheckpointDelta(wire:WirePut){return this.deltaOpenBytes.has(wire)}
    canReopenDelta(wire:WirePut){return (this.deltaOpenBytes.get(wire)??0) <= this.budget}
    clearNoteCheckpoints(){
        this.noteGeneration++;
        this.allowance.release(this);
        this.allowance.release(this.pendingOwner);
        this.checkpoint=undefined;
        this.pendingCheckpoint=undefined;
    }
    discardNotePut(op:string){
        if (this.pendingCheckpoint?.op===op) {
            this.allowance.release(this.pendingOwner);
            this.pendingCheckpoint=undefined;
        }
    }
    private remember(base:NoteCheckpoint,pending=false) {
        const size = 2 * base.text.length + 128 * base.chunks.length + 512;
        if (size > this.budget) return;
        const evict=()=>{if (pending) this.pendingCheckpoint=undefined; else this.checkpoint=undefined};
        try {this.allowance.cache(pending?this.pendingOwner:this,size,evict)}
        catch(e){evict();if(e instanceof TooLarge)return;throw e}
        if (pending) this.pendingCheckpoint=base; else this.checkpoint=base;
    }
    // Call only after the ordinary Worker OK matches the durable in-flight attempt.
    // Interleaved writes may evict this one-entry optimization; a miss costs a checkpoint.
    hasPendingNotePut(op:string){return this.pendingCheckpoint?.op===op}
    confirmNotePut(accepted:Pick<Opened,"op"|"rev"|"epoch"|"item"|"incarnation">) {
        const pending=this.pendingCheckpoint;
        if (!pending || pending.op!==accepted.op || pending.rev!==accepted.rev || pending.item!==accepted.item ||
            pending.inc!==accepted.incarnation || pending.epoch!==accepted.epoch || pending.epoch!==this.keys.epoch) return false;
        this.allowance.release(this.pendingOwner);
        this.pendingCheckpoint=undefined;
        this.remember(pending);
        return this.checkpoint===pending;
    }
    open(c:Head,slot:number,fetch:Fetch,owner?:symbol){
        const generation=this.noteGeneration;
        return this.allowance.run(()=>this.decode(c,slot,fetch,false,generation),owner);
    }
    retainOpened(owner:symbol,h:Opened){
        const bytes=this.sizes.get(h);
        if(bytes===undefined)throw Error("Unknown decoded item size");
        this.allowance.retain(owner,bytes);
    }
    checkLive(epoch:number){
        if(epoch!==this.keys.epoch || this.keys.state.removed || this.keys.state.fork)throw Error("Live epoch changed");
    }
    checkOpened(h:Opened){
        const epoch=this.admitted.get(h);
        if(epoch===undefined)throw Error("Missing live epoch verification");
        this.checkLive(epoch);
    }
    async openLive(c:Head,slot:number,fetch:Fetch,owner?:symbol){
        const epoch=this.keys.epoch;
        this.checkLive(epoch);
        if(c.epoch!==epoch && (c.epoch>epoch || !await this.permits?.(epoch,c,slot,owner)))
            throw Error("Unconfirmed live epoch");
        this.checkLive(epoch);
        const opened=await this.open(c,slot,async name=>{this.checkLive(epoch);return fetch(name)},owner);
        this.checkLive(epoch);
        this.admitted.set(opened,epoch);
        return opened;
    }
    // Recovery exposes only the bytes. The authenticated name never crosses this boundary.
    recoverContent(c:Head,fetch:Fetch){
        return this.allowance.run(async()=>{
            const {kind,content}=await this.decode(c,0,fetch,true);
            return {kind,content};
        });
    }
    private async decode(c: Head, slot: number, fetch: Fetch,recoverContent=false,generation=this.noteGeneration): Promise<Opened> {
        if (!id(c.item) || !id(c.inc) || !id(c.op) || !nat(c.epoch) || !nat(c.rev) || !c.rev || !nat(slot) ||
            !tag(c.path) || typeof c.deleted !== "boolean" || c.chunks.length > MAX_MARK || !c.chunks.every(tag)) throw Error("Invalid wire coordinates");
        let body: Uint8Array, kind = "note";
        try {body = await this.decrypt("head",c.epoch,this.fields(c,kind,slot,c.chunks),c.head,this.budget+1)}
        catch (e) {if(!(e instanceof AuthenticationFailure))throw e;kind = "attachment"; body = await this.decrypt("head",c.epoch,this.fields(c,kind,slot,c.chunks),c.head,this.budget+1)}
        let count = 0, size = 0, origin = c.rev, checkpointBytes = 0;
        let h: unknown, checkpointText: string | undefined;
        if (body[0] === 2) {
            if (slot || kind !== "note" || c.deleted) throw Error("Invalid checkpoint coordinates");
            this.allowance.check(body.length * 3);
            const manifest = parse(body.subarray(1));
            if (!Array.isArray(manifest) || manifest.length !== 3) throw Error("Invalid checkpoint manifest");
            const [header, length, splice] = manifest as unknown[];
            validHead(header,recoverContent);
            if (header.content !== "" || !validSplice(splice) || !nat(length) || !length ||
                length + body.length * 6 > FILE_BYTES || splice[0] > length-splice[1] || c.chunks.length !== Math.ceil(length/P.PART_SIZE))
                throw Error("Invalid checkpoint manifest");
            // Account for the raw checkpoint, UTF-16 parse, splice result and sealed/decrypted piece.
            this.allowance.check(checkpointOpenBytes(length,body.length));
            const cached = this.checkpoint;
            if (cached && cached.item === c.item && cached.inc === c.inc && cached.epoch === c.epoch &&
                cached.origin < c.rev && cached.bytes === length && cached.chunks.length === c.chunks.length &&
                cached.chunks.every((name,i) => name === c.chunks[i])) {
                checkpointText = cached.text;
                origin = cached.origin;
            } else {
                const base = parse(await this.readBody(c,fetch,length));
                validHead(base,true);
                if (base.vault !== this.vault || base.item !== c.item || base.incarnation !== c.inc ||
                    base.epoch !== c.epoch || base.rev >= c.rev || typeof base.content !== "string")
                    throw Error("Wrong checkpoint identity");
                checkpointText = base.content;
                origin = base.rev;
            }
            h = {...header, content:applyNoteSplice(checkpointText,splice)};
            count = c.chunks.length;
            checkpointBytes = length;
            size = length + body.length * 6;
        } else if (body[0] === 1) {
            const manifest = parse(body.subarray(1));
            if (!Array.isArray(manifest) || manifest.length!==2) throw Error("Invalid chunk manifest");
            const pieces: unknown = manifest[0], length: unknown = manifest[1];
            if (typeof length!=="number") throw new TooLarge();
            this.allowance.check(length);
            if (!length || typeof pieces!=="number" || pieces!==Math.ceil(length/P.PART_SIZE) || pieces>c.chunks.length)
                throw Error("Invalid manifest length");
            this.allowance.check(Math.max(length*3,length+Math.min(length,P.PART_SIZE)+body.length));
            body = await this.readBody(c,fetch,length);
            count = pieces;
            checkpointBytes = length;
        } else if (body[0] === 0) body=body.subarray(1);
        else throw Error("Unknown item representation");
        if (h === undefined) {
            this.allowance.check(body.length*3); // plain bytes and their decoded UTF-16 representation
            h = parse(body);
            size = body.length;
        }
        validHead(h,recoverContent);
        if(!recoverContent && !slot && !h.deleted && h.path===null)throw new InvalidPath("Missing live path");
        if (h.vault!==this.vault || h.kind!==kind || h.item!==c.item || h.incarnation!==c.inc ||
            (!slot && (h.epoch!==c.epoch || h.rev!==c.rev || h.op!==c.op || h.deleted!==c.deleted || await this.tagValue(h.path)!==c.path)))
            throw Error("Opened coordinates do not match");
        const ref = validRef(h.content) ? h.content : undefined;
        if (c.chunks.length-count !== (ref?.chunks.length??0) || ref?.chunks.some((v,i)=>v!==c.chunks[count+i]))
            throw Error("Attachment manifest mismatch");
        if (ref) {
            delete ref.stage; // Staging identities are local to a single upload.
            this.allowance.check(body.length*3+assemblyBytes(ref));
            for (const [i,name] of ref.chunks.entries()) {
                const length = Math.min(pieceSize(ref),ref.size-i*pieceSize(ref));
                const bytes = ref.legacy ? await openLegacyChunk(this.keys,ref.legacy,i,name,length,await fetch(name))
                    : await this.download(name,c.epoch,fetch,length);
                if (bytes.length!==length) throw Error("Wrong attachment chunk size");
                if (!this.local.received) throw Error("Received attachment store unavailable");
                await this.local.received.write(ref,name,bytes);
            }
            await this.assemble(ref);
            await this.local.received?.epoch?.(ref,c.epoch);
        }
        if (generation===this.noteGeneration && !slot && !recoverContent && checkpointBytes && typeof h.content === "string" &&
            checkpointBytes <= FILE_BYTES && h.content.length >= MIN_CHECKPOINT_UNITS) {
            const value = checkpointText ?? h.content;
            this.remember({item:c.item, inc:c.inc, epoch:c.epoch, rev:c.rev, op:c.op, origin, bytes:checkpointBytes,
                chunks:c.chunks.slice(), text:value});
        }
        this.sizes.set(h,size*2);
        return h;
    }
    private async readBody(c:Head, fetch:Fetch, length:number) {
        const raw = new Uint8Array(length);
        for (let offset=0; offset<length; offset+=P.PART_SIZE) {
            const expected = Math.min(P.PART_SIZE,length-offset);
            const part = await this.download(c.chunks[offset/P.PART_SIZE]!,c.epoch,fetch,expected);
            if (part.length !== expected) throw Error("Wrong body chunk size");
            raw.set(part,offset);
        }
        return raw;
    }
    async sealRelay(item: string, value: unknown) {
        if (!id(item)) throw Error("Invalid relay item");
        return this.encrypt("relay",this.keys.epoch,[item],json(value));
    }
    async openRelay(item: string, sealed: Uint8Array) {
        const epoch=this.keys.epoch;return this.allowance.run(async()=>{this.allowance.check(sealed.length*3);return parse(await this.decrypt("relay",epoch,[item],sealed,this.budget))});
    }
    needsPointerOrder(count:number,names:string[]){
        const overhead=128+67*Math.ceil(json(names).length/P.PART_SIZE);
        return count*24+overhead>MAX_CHUNK;
    }
    sealSnapshot(id:string,refs:{item:string;rev:number}[],names:unknown,send:Upload){
        return this.allowance.run(()=>this.encodeSnapshot(id,refs,names,send));
    }
    private async encodeSnapshot(id: string, refs: {item:string;rev:number}[], names: unknown, send: Upload) {
        this.allowance.check(128*refs.length);
        checkNames(names,refs.length);
        const epoch=this.keys.epoch, raw=json(names);
        this.allowance.check(raw.length);
        const bind = (chunks:string[],bytes:Uint8Array) => this.encrypt("snapshot",epoch,[id,refs.map(r=>[r.item,r.rev]),chunks],bytes);
        // Leave space for the first clear pointer page in the transport frame.
        const pointerBytes=Math.min(24*refs.length,MAX_CHUNK);
        if (raw.length+29+pointerBytes+128<=MAX_CHUNK)
            return {id,epoch,refs,names:await bind([],P.concat(Uint8Array.of(0),raw)),chunks:[]};
        const chunks:string[]=[];
        if (Math.ceil(raw.length/P.PART_SIZE)>MAX_MARK) throw Error("Snapshot exceeds chunk capacity");
        for(let i=0;i<raw.length;i+=P.PART_SIZE) chunks.push(await this.upload(raw.subarray(i,i+P.PART_SIZE),epoch,send));
        return {id,epoch,refs,chunks,names:await bind(chunks,P.concat(Uint8Array.of(1),json(raw.length)))};
    }
    openSnapshot(s:SnapshotPacket,fetch:Fetch,retained=0){
        return this.allowance.run(()=>this.decodeSnapshot(s,fetch,retained));
    }
    readSnapshots<T>(read:(open:OpenSnapshot)=>Promise<T>){
        return this.allowance.run(()=>read((s,fetch,retained)=>this.decodeSnapshot(s,fetch,retained)));
    }
    private async decodeSnapshot(s:SnapshotPacket,fetch:Fetch,retained=0):Promise<string[]> {
        this.allowance.check(retained+s.names.length+96*s.refs.length);
        const raw=await this.decrypt("snapshot",s.epoch,[s.id,s.refs.map(r=>[r.item,r.rev]),s.chunks],s.names,this.budget+1);
        if (raw[0]===0 && !s.chunks.length){this.allowance.check(retained+raw.length*3+96*s.refs.length);const names=parse(raw.subarray(1));checkNames(names,s.refs.length);return names}
        if(raw[0]!==1)throw Error("Unknown snapshot format");
        const n=parse(raw.subarray(1));
        if (!nat(n)) throw Error("Invalid snapshot manifest");
        this.allowance.check(retained+n*3+Math.min(n,P.PART_SIZE)+96*s.refs.length);
        if (!n || s.chunks.length!==Math.ceil(n/P.PART_SIZE)) throw Error("Invalid snapshot manifest");
        const out=new Uint8Array(n);
        for (const [i,name] of s.chunks.entries()) {
            const expected=Math.min(P.PART_SIZE,n-i*P.PART_SIZE), part=await this.download(name,s.epoch,fetch,expected);
            if(part.length!==expected) throw Error("Wrong snapshot chunk size");
            out.set(part,i*P.PART_SIZE);
        }
        const names=parse(out);checkNames(names,s.refs.length);return names;
    }
}
