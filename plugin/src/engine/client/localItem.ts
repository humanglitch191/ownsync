import {Item} from '../item.ts';
import type {Adapter, Answer, Header, MergeStrategy, State, WorkerLink, VersionKey, Sample, ItemSession} from '../item.ts';
import {ClientDatabase} from './database.ts';

interface SaveStamp {readonly session:string; readonly order:number; readonly generation:number}
type Stored<B extends Header,C> = State<B,C> & {session?:string; lastReport?:number};

interface Parts<B extends Header, C> {
    committed?(error?:unknown):void;
    device: string;
    initialBase: B;
    link: WorkerLink<B, C>;
    adapter: Adapter<B, C>;
    merge: MergeStrategy<C>;
    equal?: (a: C, b: C) => boolean;
}

/** A session on one durable item. Never retain a synchronous Item between
 * commands. Its Store is the private draft of an active IDB transaction.
 * enqueue() is a subsequent transaction and can see only a committed freeze. */
export class LocalItem<B extends Header, C> {
    private readonly key: string;
    private readonly session = crypto.randomUUID();
    private live: ItemSession = {};
    sample(){return this.parts.adapter.sample()}
    get missing() { return this.live.absence === "ask" }
    answerMissing(answer: "delete everywhere" | "bring back") {return this.turn(item=>item.answerMissing(answer))}
    private saveOrder = 0;
    private readonly initial: B;

    private constructor(private readonly db: ClientDatabase, private readonly parts: Parts<B,C>) {
        const h = this.initial = structuredClone(parts.initialBase);
        this.key = 'item/' + JSON.stringify([h.vault,h.item,h.incarnation]);
    }

    /** Open with the actual disk contents before scheduling any sync passes.
     * The host serializes its disk observations and supplies the same sample
     * generation it would use for an ordinary guarded projection. */
    // observedPath: the path `disk` was read from. Without it no empty file is taken as our own failed write.
    static async open<B extends Header,C>(db: ClientDatabase, parts: Parts<B,C>, disk: C | undefined, join?:()=>{base:B;disk:C}|undefined, observedPath?: string | null) {
        const item = new LocalItem(db,parts);
        const observation = structuredClone(disk);
        let adopted:{base:B;disk:C}|undefined;
        await item.turn(core=>adopted ? core.startup(adopted.disk,undefined) : core.startup(observation,observedPath),true,()=> (adopted=join?.())?.base);
        return item;
    }

    private async turn<R>(action: (item: Item<B,C>, state: Stored<B,C>) => R, opening=false, seed?:()=>B|undefined): Promise<R> {
        let session: ItemSession, wrote=false;
        const result=await this.db.update<Stored<B,C>,R>(this.key, old => {
            const draft = old ?? {base: seed?.()??this.initial, pins: [], writer: crypto.randomUUID().replace(/-/g,'')};
            if(opening){
                draft.session=this.session;
                draft.lastReport=0;
            }else if(draft.session!==this.session)throw Error('Local item session superseded');
            let changed = opening || !old;
            const store = {
                read: () => draft,
                transaction(change: (state: State<B,C>) => void) {
                    change(draft);
                    changed = true;
                }
            };
            const {device,link,adapter,merge,equal} = this.parts;
            session={...this.live};
            const result = action(new Item(device,store,link,adapter,merge,equal,session),draft);
            if(changed) {
                const base=link.open(draft.base),same=equal ?? Object.is;
                // During removal an observed empty file is evidence distinct from absence.
                if(draft.disk!==undefined && same(draft.disk,base) && !(draft.base.deleted && draft.intent && !draft.intent.installed))
                    delete draft.disk;
                if(draft.mine!==undefined && same(draft.mine,base)) delete draft.mine;
            }
            wrote=changed;
            return changed ? {put: draft, result} : {result};
        }).catch(error=>{this.parts.committed?.(error);throw error});
        if(wrote)this.parts.committed?.();
        this.live=session!;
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
    outsideSave(value:C){return this.turn(item=>item.outsideSave(value))}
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
    freeze(force = false) { return this.turn(item => item.freeze(force)); }
    enqueue() { return this.turn(item => item.enqueue()); }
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
    emptied(q: NonNullable<State<B,C>["intent"]>) { const seen = structuredClone(q); return this.turn(item => item.emptied(seen)); }
    unbound() { return this.turn(item => item.unbound()); }
    dispatch() { return this.turn(item => item.dispatch()); }
    finish() { return this.turn(item => item.finish()); }
    acknowledgeNotice(op: string) { return this.turn(item => item.acknowledgeNotice(op)); }
}
