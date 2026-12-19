import {Item} from '../item.ts';
import type {Adapter, Answer, Header, MergeStrategy, State, WorkerLink, VersionKey, Sample, ItemSession} from '../item.ts';
import {ClientDatabase} from './database.ts';

interface SaveStamp {readonly session:string; readonly order:number; readonly generation:number}
// Only the current base and the next frozen put can explain a late editor save.
type Live = ItemSession & { snapshots?: {op:string; generation:number}[] };
function plainNote<B extends Header,C>(s:State<B,C>){
    return s.base.kind==='note' && !s.base.deleted && !s.intent && !s.placement && !s.replacement && !s.pins.length;
}
type Stored<B extends Header,C> = State<B,C> & {session?:string; lastReport?:number};

export interface NoteResidency<B extends Header,C> {
    cold():boolean;
    settled(row:State<B,C>):void;
    restore(row:State<B,C>):void;
    sample(row:State<B,C>):Sample<C>;
}

interface Parts<B extends Header, C> {
    committed?(error?:unknown):void;
    device: string;
    initialBase: B;
    link: WorkerLink<B, C>;
    adapter: Adapter<B, C>;
    merge: MergeStrategy<C>;
    equal?: (a: C, b: C) => boolean;
    residency?:NoteResidency<B,C>;
}

/** A session on one durable item. Never retain a synchronous Item between
 * commands. Its Store is the private draft of an active IDB transaction.
 * enqueue() is a subsequent transaction and can see only a committed freeze. */
export class LocalItem<B extends Header, C> {
    private readonly key: string;
    private readonly session = crypto.randomUUID();
    private live: Live = {};
    private exposed=false;
    sample(){return this.parts.adapter.sample()}
    sampleRow(row:State<B,C>){
        if(!this.parts.residency?.cold())return this.sample();
        if((row as Stored<B,C>).session!==this.session)throw Error('Local item session superseded');
        return this.parts.residency.sample(row);
    }
    review(){
        return this.db.update<Stored<B,C>,{state:State<B,C>;screen:Sample<C>;missing:boolean}>(this.key,row=>{
            if(!row || row.session!==this.session)throw Error('Local item session superseded');
            return {result:{state:row,screen:this.sampleRow(row),missing:this.missing}};
        });
    }
    async warm(expose=false){
        // A public handle can be sampled synchronously for the rest of its life.
        if(expose)this.exposed=true;
        if(this.parts.residency?.cold())await this.db.update<Stored<B,C>,void>(this.key,row=>{
            if(!row || row.session!==this.session)throw Error('Local item session superseded');
            this.parts.residency!.restore(row);
            return {result:undefined};
        });
    }
    get missing() { return this.live.absence === "ask" }
    answerMissing(answer: "delete everywhere" | "bring back") {return this.turn(item=>item.answerMissing(answer))}
    private saveOrder = 0;
    private constructor(private readonly db: ClientDatabase, private readonly parts: Omit<Parts<B,C>,'initialBase'>,h:B) {
        this.key = 'item/' + JSON.stringify([h.vault,h.item,h.incarnation]);
    }

    /** Open with the actual disk contents before scheduling any sync passes.
     * The host serializes its disk observations and supplies the same sample
     * generation it would use for an ordinary guarded projection. */
    static async open<B extends Header,C>(db: ClientDatabase, parts: Parts<B,C>, disk: C | undefined, join?:()=>{base:B;disk:C}|undefined) {
        const {initialBase,...ports}=parts, initial=structuredClone(initialBase);
        const item = new LocalItem(db,ports,initial);
        const observation = structuredClone(disk);
        let adopted:{base:B;disk:C}|undefined;
        await item.turn(core=>core.startup(adopted?.disk??observation),()=> (adopted=join?.())?.base??initial,true);
        return item;
    }

    private async turn<R>(action: (item: Item<B,C>, state: Stored<B,C>, session: Live) => R, seed?:()=>B, rest=false): Promise<R> {
        let session: Live, wrote=false, settled:Stored<B,C>|undefined;
        const result=await this.db.update<Stored<B,C>,R>(this.key, old => {
            const draft = old ?? (seed && {base: seed(), pins: [], writer: crypto.randomUUID().replace(/-/g,'')});
            if(!draft)throw Error('Local item session superseded');
            if(seed){
                draft.session=this.session;
                draft.lastReport=0;
            }else if(draft.session!==this.session)throw Error('Local item session superseded');
            if(this.parts.residency?.cold())this.parts.residency.restore(draft);
            let changed = !!seed || !old;
            const store = {
                read: () => draft,
                transaction(change: (state: State<B,C>) => void) {
                    change(draft);
                    changed = true;
                }
            };
            const {device,link,adapter,merge,equal} = this.parts;
            session={...this.live};
            const result = action(new Item(device,store,link,adapter,merge,equal,session),draft,session);
            if(changed) {
                const base=link.open(draft.base),same=equal ?? Object.is;
                // During removal an observed empty file is evidence distinct from absence.
                if(draft.disk!==undefined && same(draft.disk,base) && !(draft.base.deleted && draft.intent && !draft.intent.installed))
                    delete draft.disk;
                if(draft.mine!==undefined && same(draft.mine,base)) delete draft.mine;
            }
            wrote=changed;
            if(rest && this.parts.residency)settled=draft;
            return changed ? {put: draft, result} : {result};
        }).catch(error=>{this.parts.committed?.(error);throw error});
        if(wrote)this.parts.committed?.();
        this.live=session!;
        if(settled && !this.missing && !this.exposed)this.parts.residency!.settled(settled);
        return result;
    }

    /** Detached state for reading durable notices and the last accepted base. */
    state() { return this.db.update<State<B,C>,State<B,C>>(this.key, old => {
        if (!old) throw Error('Local item is missing');
        return {result: old};
    }); }

    revivalVersion(rev: number, version: B | null) { return this.turn(item=>item.revivalVersion(rev,version)); }
    // Capture when the host samples the bytes for a serialized save. A later
    // notification with the same bytes cannot establish which generation wrote them.
    captureDiskSave(): SaveStamp {
        return {session:this.session,order:++this.saveOrder,generation:this.parts.adapter.sample().generation};
    }
    outsideSave(value:C, sameEditor?:(generation:number)=>boolean){
        return this.turn((item,state,session)=>{
            // A host save can lag a later keystroke, even past our ACK. Only
            // accept the exact frozen text, never an arbitrary prefix or a
            // prior session's attempt. Do not mark the live generation saved.
            const attempt=state.attempts?.[0];
            if(sameEditor && typeof value==='string' && plainNote(state) && !session.absence &&
                (!attempt || state.attempts?.length===1 && attempt.sending)){
                const op=attempt?.mine===value ? attempt.put.op :
                    this.parts.link.open(state.base)===value ? state.base.op : undefined;
                const match=session.snapshots?.find(s=>s.op===op && sameEditor(s.generation));
                if(match){
                    if(attempt && attempt.put.op===match.op)attempt.delayedSave=true;
                    state.lastReport=this.saveOrder;
                    item.diskSaved(value);
                    return match.generation;
                }
            }
            item.outsideSave(value);
        });
    }
    diskSaved(value: C, stamp?: SaveStamp) {
        const saved = structuredClone(value);
        return this.turn((item,state) => {
            if(stamp && (stamp.session!==this.session || stamp.order<=(state.lastReport??0)))return;
            state.lastReport=stamp?.order ?? this.saveOrder;
            item.diskSaved(saved,stamp?.generation);
        });
    }
    replace(value: C, observed: Sample<C>, op: string, release: readonly VersionKey[] = []) {
        const input = structuredClone({value, observed, release});
        return this.turn(item => item.replace(input.value, input.observed, op, input.release));
    }
    freeze(force = false) {
        return this.turn((item,state,session)=>{
            const plain=!state.attempts?.length && !session.absence && plainNote(state);
            item.freeze(force);
            const attempt=state.attempts?.[0];
            if(plain && attempt && session.generation!==undefined){
                const base=session.snapshots?.find(s=>s.op===state.base.op);
                const next={op:attempt.put.op,generation:session.generation};
                session.snapshots=base?[base,next]:[next];
            }
        },undefined,true);
    }
    enqueue() { return this.turn(item => item.enqueue(),undefined,true); }
    retry(placement?: {path: string | null; deleted: boolean}, at = this.parts.adapter.sample()) {
        const place = structuredClone(placement);
        const sample = structuredClone(at);
        return this.turn(item => item.retry(place,item.observation(sample)));
    }
    diskRemoved(at:Sample<C>){return this.turn(item=>item.diskRemoved(at))}
    receive(reply: Answer<B>, guard?:()=>void) {
        const answer = structuredClone(reply);
        return this.turn(item=>{guard?.();item.receive(answer)});
    }
    pull(head: B, guard?:()=>void) {
        const incoming = structuredClone(head);
        return this.turn(item => {guard?.();item.pull(incoming)});
    }
    prepare() { return this.turn(item => item.prepare()); }
    verify(q: NonNullable<State<B,C>["intent"]>) {return this.parts.adapter.verify?.(q)}
    dispatch() { return this.turn(item => item.dispatch()); }
    finish() { return this.turn(item => item.finish()); }
    acknowledgeNotice(op: string) { return this.turn(item => item.acknowledgeNotice(op)); }
}
