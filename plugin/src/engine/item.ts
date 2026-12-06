export interface Header {
    vault: string;
    item: string;
    incarnation: string;
    kind: string;
    version: number;
    deletedFrom?: number;
    epoch: number;
    rev: number;
    op: string;
    path: string | null;
    deleted: boolean;
}
export interface VersionKey { rev: number; n: number }
export interface Put<B extends Header> extends Pick<Header, "op" | "item" | "epoch" | "path" | "deleted"> {
    inc: string;
    expect: number;
    head: B;
    keep: B[];
    hold: boolean;
    release: VersionKey[];
    chunks: string[];
}
export type Answer<B extends Header> = {
    kind: 'ok';
    op: string;
    rev: number;
} | {
    kind: 'refused';
    op: string;
    rev?: number;
    head: B | null;
    reason: 'rev' | 'path' | 'epoch' | 'full';
};
export interface Sample<C> {
    value: C;
    generation: number;
    diskGeneration: number;
}
export interface Projection<B extends Header, C> {
    sample: Sample<C>;
    target: C;
    base: B;
    installed: boolean;
    localRecovery?: true; // Repainting a known head after restart, without an incoming change.
    emptied?: EmptiedWrite; // This projection's own write read back empty (Android). See emptiedWrite().
}
export interface EmptiedWrite { item: string; incarnation: string; op: string; path: string }
type Last = Readonly<Record<string, string>>;
type Location = Pick<Header,'path' | 'deleted'>;
type Placement<C> = Location & {
    id: string;
    shown: C;
    basis?: string;
    revival?: boolean;
    fetchRevision?: number;
};
type Attempt<B extends Header, C> = {
    put: Put<B>;
    mine: C;
    wish?: string;
    replacement?: string;
    sending: boolean;
};
type Notice = {
    type: 'clash' | 'restored' | 'delete-dropped' | 'name-taken' | 'identity-changed';
    op: string;
    item: string;
    device: string;
    path: string | null;
    rev: number;
};
export interface State<B extends Header, C> {
    base: B;
    pins: B[];
    disk?: C;
    mine?: C;
    dirty?: boolean;
    textBeforeDelete?: C;
    deletedHere?: true;
    intent?: Projection<B, C>;
    attempts?: Attempt<B, C>[];
    placement?: Placement<C>;
    replacement?: { id: string; release: VersionKey[] };
    previousPath?: string | null;
    notices?: Notice[];
    writer: string;
}
// A tombstone's base name is historical. A pending delete claims no path.
export function storedPath<B extends Header,C>(state:State<B,C>):string|null {
    if(state.placement)return state.placement.path;
    if(state.intent && !state.intent.installed)return state.previousPath??null;
    return state.base.deleted?null:state.base.path;
}
// The one test for "the empty file read at observedPath is our own failed write". The record names
// the exact item lifetime, pending operation and path. It holds only while the saved state still
// has that pending write and no local placement (rename, move, delete or revival), and only for
// bytes read from that very path. Startup and the host's reopen both decide by it, never by the
// raw field, and always with the path the judged bytes came from.
export function emptiedWrite<B extends Header,C>(s: Readonly<State<B,C>>, observedPath: string | null | undefined): boolean {
    const q = s.intent, e = q?.emptied;
    if (typeof observedPath !== 'string' || !q || !e || typeof e !== 'object' || q.installed || q.base.deleted || s.base.deleted || s.placement)
        return false;
    return e.item === s.base.item && e.incarnation === s.base.incarnation && e.op === s.base.op && e.op === q.base.op &&
        q.base.item === s.base.item && q.base.incarnation === s.base.incarnation && e.path === q.base.path && e.path === observedPath;
}
export interface Store<B extends Header, C> {
    read(): Readonly<State<B, C>>;
    transaction(change: (draft: State<B, C>) => void): void;
}
export interface WorkerLink<B extends Header, C> {
    epoch(): number;
    supports(header: Header): boolean;
    canWrite(epoch: number): boolean;
    // Both accessors authenticate the sealed envelope. For a verified tombstone
    // open returns the adapter's empty value. No content is sealed in a delete.
    canFetchDeletedVersion?: boolean;
    chunks?(head: B): readonly string[];
    last(head: B): Last;
    open(head: B): C;
    seal(header: Header, content: C | null, last: Last): B;
}
export interface Adapter<B extends Header, C> {
    sample(): Sample<C>;
    alternatePath(original: string | null, rejected: string | null): string;
    prepare(q: Projection<B, C>): void;
    verify?(q: Projection<B,C>): Promise<{kind:string;emptied?:true}>;
    install(q: Projection<B, C>): 'installed' | 'changed' | 'blocked';
    readonly empty?: C; // The value of an empty file on this host.
}
export type MergeStrategy<C> = (base: C, mine: C, theirs: C) => {
    value: C;
    hunks: readonly unknown[];
};
const newest = <T>(list?: T[]) => list?.[list.length - 1];
const id = () => crypto.randomUUID().replace(/-/g, '');
export interface ItemSession { generation?: number; absence?: "ask" | "gone" }
// The incoming head cannot belong to this item's state: unsupported format, wrong vault,
// item, incarnation or kind. Deterministic per delivery, never resolved by a retry.
export class MismatchedHeader extends Error {
    constructor() { super('Unsupported or mismatched item header'); }
}
export class Item<B extends Header, C> {
    constructor(private readonly device: string, private readonly store: Store<B, C>, private readonly link: WorkerLink<B, C>, private readonly adapter: Adapter<B, C>, private readonly merge: MergeStrategy<C>, private readonly equal: (a: C, b: C) => boolean = Object.is, private readonly session: ItemSession = {}) { }
    private check(base: B, head: B) {
        if (!this.link.supports(head) || head.version !== 1 || head.vault !== base.vault || head.item !== base.item ||
            head.incarnation !== base.incarnation || head.kind !== base.kind)
            throw new MismatchedHeader();
    }
    private draft(s: State<B, C>, value: C) {
        return this.link.seal({ ...s.base, epoch: this.link.epoch(), op: id(), deleted: false }, value, this.link.last(s.base));
    }
    private combine(s: State<B, C>, base: C, mine: C, theirs: C, remote?: B) {
        if (this.equal(mine, base) || this.equal(mine, theirs)) return theirs;
        if (this.equal(theirs, base)) return mine;
        const result = this.merge(base, mine, theirs);
        if (result.hunks.length) s.pins.push(remote ?? this.draft(s, theirs), this.draft(s, mine));
        return result.value;
    }
    private current(s: State<B, C>, sample: Sample<C>) {
        if (this.session.absence) return s.placement?.deleted ? s.placement.shown : s.mine ?? this.link.open(s.base);
        const q = s.intent;
        if(!q || q.installed)return sample.value;
        if(q.base.deleted && !this.equal(sample.value,q.sample.value))return sample.value;
        return this.combine(s,q.sample.value,sample.value,q.target);
    }
    private project(s: State<B, C>, sample: Sample<C>, target: C, localRecovery=s.intent?.base.op===s.base.op && s.intent.localRecovery) {
        s.intent = {sample,target,base:s.base,installed:false,...localRecovery && {localRecovery:true as const}};
    }
    private remember(s: State<B,C>, value: C) {
        const prior = s.mine ?? this.link.open(s.base);
        s.disk ??= this.link.open(s.base);
        const generation = this.adapter.sample().generation;
        if (!this.equal(value, prior) || this.session.generation !== undefined && generation !== this.session.generation)
            s.dirty = true;
        this.session.generation = generation;
        s.mine = value;
    }
    // observedPath: the path `file` was read from. Without it, no empty file is ever taken as our own failed write.
    startup(file: C | undefined, observedPath?: string | null) {
        const sample = this.adapter.sample();
        this.store.transaction(s => {
            const base = this.link.open(s.base), disk = s.disk ?? base, mine = s.mine ?? base;
            delete this.session.absence;
            this.session.generation = sample.generation;
            if (file === undefined) {
                if (s.placement?.deleted || s.base.deleted) {
                    this.session.absence = 'gone';
                    if(s.base.deleted && !s.placement){delete s.intent;delete s.dirty}
                    return;
                }
                if (s.intent && !s.intent.installed) this.project(s,sample,mine);
                else this.session.absence = 'ask';
                return;
            }
            // An unfinished peer deletion may still have either the last disk bytes or
            // the last live revision on disk (an install can precede its save report).
            if (s.base.deleted && !s.deletedHere && !s.placement && s.intent && !s.intent.installed &&
                ((s.disk !== undefined && this.equal(file,s.disk)) ||
                 (s.textBeforeDelete !== undefined && this.equal(file,s.textBeforeDelete)))) {
                this.project(s,sample,this.link.open(s.base));
                return;
            }
            if (s.placement?.deleted || (s.base.deleted && s.base.rev > 0 && !s.placement?.revival)) {
                const wish = s.placement;
                if (wish?.deleted) this.notify(s, 'delete-dropped', wish.id, s.previousPath ?? s.base.path);
                const pending = s.attempts?.some(a => a.put.deleted);
                for (const a of s.attempts ?? []) a.sending = false;
                delete s.placement;
                delete s.intent;
                s.disk = s.mine = file;
                s.dirty = true;
                if (s.base.deleted || pending) this.revive(s, file);
                return;
            }
            if (!s.intent && this.equal(file,base) && this.equal(file,mine) && this.equal(sample.value,mine)) delete s.dirty;
            let target = mine;
            // Android can report a write done and leave the file empty. Only when this projection
            // recorded that its own read-back saw that, is the empty file its failure. Any other
            // empty file may be an edit and is kept below like one.
            const q = s.intent, empty = this.adapter.empty;
            const failedWrite = !!q && emptiedWrite(s, observedPath) && empty !== undefined &&
                this.equal(file, empty) && !this.equal(q.target, empty);
            // While a record exists, the recorded disk value may describe the failed write's file, not
            // this one. Unless this observation is that write's own path, judge it against `mine` only.
            const diskApplies = q?.emptied === undefined || failedWrite;
            if (!failedWrite && (!diskApplies || !this.equal(file, disk)) && !this.equal(file, mine)) {
                if (s.dirty) s.pins.push(this.draft(s, file));
                else target = file;
            }
            s.disk = file;
            s.mine = target;
            if (s.intent || !this.equal(target, sample.value)) {
                // The file was read before opening IDB. Ordinary guarded dispatch
                // accounts for typing since that read, against the sampled file.
                const generation=this.equal(sample.value,file) ? sample.generation : -1;
                this.project(s, {...sample, generation, value:file}, target, !s.intent || s.intent.installed || s.intent.localRecovery);
                // The empty file is still this operation's own failure. Keep the record, and so the
                // host's path binding, until install, a new projection or a non-empty file.
                if (failedWrite && q && s.intent) s.intent.emptied = q.emptied;
            }
        });
    }
    answerMissing(answer: 'delete everywhere' | 'bring back') {
        if (this.session.absence !== 'ask') return;
        const s=this.store.read(), value=s.mine ?? this.link.open(s.base);
        this.session.absence='gone';
        if(answer==='delete everywhere') this.retry({path:null,deleted:true},{shown:value,basis:s.base.op});
        else { delete this.session.absence; this.store.transaction(d=>this.project(d,this.adapter.sample(),value)); }
    }
    outsideSave(value:C){
        const sample=this.adapter.sample();
        // An editor is open on a file whose disk changed: never our failed write.
        this.store.transaction(s=>{this.forgetEmptied(s);this.remember(s,this.current(s,sample))});
        this.startup(value, undefined); // outsideSave has ended any record already.
    }
    diskSaved(value: C, savedGeneration?: number) {
        const sample = this.adapter.sample();
        this.store.transaction(s => {
            this.remember(s,this.current(s,sample));
            s.disk = value;
            this.contradictEmptied(s, value);
            s.dirty = savedGeneration !== sample.generation || !this.equal(value,s.mine!) || !!s.intent && !s.intent.installed;
        });
    }
    // Capture the visible value at the user's action, before a delayed host event.
    observation(at = this.adapter.sample()) {
        const s = this.store.read(), q = s.intent;
        const live = this.adapter.sample();
        const current = at.generation === live.generation && this.equal(at.value, live.value);
        return { shown: at.value, basis: current && (!q || q.installed) && !s.pins.some(p=>p.op===s.base.op) ? s.base.op : undefined };
    }
    retry(place?: Location, observation = this.observation()) {
        this.store.transaction(s => {
            const active = newest(s.attempts);
            if (active) active.sending = false;
            if (place?.deleted && s.intent && !s.intent.installed && !s.intent.localRecovery && !s.base.deleted) {
                this.notify(s,'delete-dropped',s.base.op,s.base.path);
                const sample=this.adapter.sample(), target=this.current(s,sample);
                this.remember(s,target);
                this.project(s,sample,target);
                return;
            }
            if (place) {
                this.forgetEmptied(s); // The item no longer holds the recorded path.
                if (!place.deleted) delete this.session.absence;
                s.placement = { ...(place.deleted ? {} : s.placement), ...place, ...observation, id: id() };
            }
        });
    }
    diskRemoved(at:Sample<C>){
        this.store.transaction(s => this.contradictEmptied(s));
        this.retry({path:null,deleted:true},this.observation(at));
        if(this.store.read().placement?.deleted)this.session.absence='gone';
    }
    private notify(s: State<B, C>, type: Notice['type'], op: string, path: string | null, rev = s.base.rev) {
        const notices = s.notices ??= [];
        if (!notices.some(n => n.op === op && n.type === type))
            notices.push({ type, op, path, rev, item: s.base.item, device: this.device });
    }
    private dropUnseenDelete(s: State<B, C>, head: B, content: C) {
        const wish = s.placement;
        if (!wish?.deleted || head.deleted || this.link.last(head)[s.writer] === head.op || wish.basis === head.op || this.equal(wish.shown, content))
            return false;
        this.notify(s, 'delete-dropped', wish.id, head.path, head.rev);
        delete s.placement;
        delete this.session.absence;
        return true;
    }
    private cancelRetypedDelete(s: State<B, C>, sample: Sample<C>) {
        const wish = s.placement;
        if (!wish?.deleted || this.session.absence || this.equal(wish.shown, sample.value)) return false;
        this.notify(s, 'delete-dropped', wish.id, s.base.path);
        delete s.placement;
        return true;
    }
    private revive(s: State<B, C>, mine: C, deleted = s.base) {
        this.forgetEmptied(s);
        const path = s.placement?.path ?? s.base.path ?? s.previousPath ?? this.adapter.alternatePath(null, null);
        s.placement = { path, deleted: false, shown: mine, id: id(), revival: true, fetchRevision: deleted.deleted && this.link.canFetchDeletedVersion && deleted.rev > 1 ? (deleted.deletedFrom ?? deleted.rev - 1) : undefined };
        return mine;
    }
    revivalVersion(rev: number, version: B | null) {
        const sample = this.adapter.sample();
        this.store.transaction(s => {
            const wish=s.placement;
            if (!wish?.revival || wish.fetchRevision!==rev || !s.base.deleted) return;
            let target=this.current(s,sample);
            if (version && version.epoch===this.link.epoch()) {
                this.check(s.base,version);
                if(version.rev!==rev || version.deleted) throw Error('Wrong pre-delete version');
                const theirs=this.link.open(version);
                target=this.combine(s,s.textBeforeDelete ?? this.link.open(s.base),target,theirs,version);
                s.textBeforeDelete=theirs;
            }
            delete wish.fetchRevision;
            this.remember(s,target);
            this.project(s,sample,target);
        });
    }
    // A human selected this replacement on a particular screen and revision.
    // The old head must be held before the new value goes on screen.
    replace(value: C, observed: Sample<C>, op: string, release: readonly VersionKey[] = []) {
        const sample = this.adapter.sample();
        let accepted = false;
        this.store.transaction(s => {
            if (s.base.op !== op || sample.generation !== observed.generation ||
                sample.diskGeneration !== observed.diskGeneration || !this.equal(sample.value, observed.value) ||
                s.replacement || s.placement || s.intent && !s.intent.installed) return;
            if (release.some(k => !Number.isSafeInteger(k.rev) || k.rev < 1 || k.rev > s.base.rev ||
                !Number.isSafeInteger(k.n) || k.n < 1)) throw Error('Invalid kept version');
            const base = this.link.open(s.base);
            if (!this.equal(sample.value, base) && !this.equal(sample.value, value))
                s.pins.push(this.draft(s, sample.value));
            s.replacement = { id: id(), release: release.map(k => ({ ...k })) };
            if (s.base.deleted) { this.revive(s, value); delete s.placement!.fetchRevision; }
            this.remember(s,value);
            this.project(s, sample, value);
            accepted = true;
        });
        return accepted;
    }
    freeze(force = false) {
        const sample = this.adapter.sample();
        this.store.transaction(s => {
            if (this.session.absence === 'ask' || this.session.absence === 'gone' && !s.placement && !(s.base.deleted && s.pins.length)) return;
            const observed = this.current(s,sample);
            this.remember(s,observed);
            if (s.intent && !s.intent.installed && !this.equal(s.intent.sample.value,sample.value))
                this.project(s,sample,observed);
            if (s.placement?.fetchRevision !== undefined) return;
            if (newest(s.attempts)?.sending) return;
            this.check(s.base, s.base);
            const epoch = this.link.epoch();
            if (!this.link.canWrite(epoch)) return;
            const base = this.link.open(s.base), wish = s.placement;
            let mine = observed;
            if (this.dropUnseenDelete(s, s.base, base)) {
                mine = this.combine(s, wish!.shown, sample.value, base, s.base);
                this.project(s, sample, mine);
            }
            const retyped = this.cancelRetypedDelete(s, sample);
            if (s.base.deleted && !s.placement && (retyped || !this.equal(mine, base)))
                mine = this.revive(s, mine);
            if (s.placement?.fetchRevision !== undefined) return;
            if (!force && !s.replacement && !s.attempts?.length && !s.placement && !s.pins.length && this.equal(mine, base))
                return;
            const place = s.placement ?? s.base, op = id();
            const last = { ...this.link.last(s.base), [s.writer]: op };
            const deletedFrom = place.deleted ? (s.base.deleted ? s.base.deletedFrom : s.base.rev) : undefined;
            const head = this.link.seal({ ...s.base, deletedFrom, op, epoch, rev: s.base.rev + 1, path: place.path, deleted: place.deleted }, place.deleted ? null : mine, last);
            const put = { op, item: head.item, inc: head.incarnation, expect: s.base.rev, epoch, path: head.path, deleted: head.deleted, head, keep: s.pins.slice(),
                hold: !!s.replacement, release: s.replacement?.release.slice() ?? [], chunks: Array.from(this.link.chunks?.(head) ?? []) };
            (s.attempts ??= []).push({ put, mine, replacement: s.replacement?.id, wish: s.placement?.id, sending: true });
            if (s.intent) {
                if (!this.equal(s.intent.sample.value, sample.value) || !this.equal(s.intent.target, mine)) this.forgetEmptied(s);
                s.intent.sample = sample;
                s.intent.target = mine;
            }
            this.remember(s,mine);
        });
    }
    enqueue() {
        if(this.session.absence==='ask')return;
        const active = newest(this.store.read().attempts);
        return active?.sending ? structuredClone(active.put) : undefined;
    }
    receive(reply: Answer<B>) {
        this.store.transaction(s => {
            const attempt = s.attempts?.find(a => a.put.op === reply.op);
            if (!attempt) return;
            const p = attempt.put;
            if (reply.kind === 'ok') {
                if (reply.rev !== p.head.rev) throw Error('Inconsistent revision');
                if(!p.keep.length)this.advance(s, p.head); // Copies wait for a readback through pull().
            }
            else if (reply.head && reply.head.rev > s.base.rev) {
                if (reply.rev !== undefined && reply.rev !== reply.head.rev) throw Error('Inconsistent revision');
                this.advance(s, reply.head);
            }
            else if (attempt.sending && reply.reason === 'path') {
                if (reply.head) { this.check(s.base, reply.head); this.link.open(reply.head); }
                attempt.sending = false;
                const path = s.placement?.revival || s.base.deleted || !s.base.path ?
                    this.adapter.alternatePath(s.previousPath ?? s.base.path, p.path) : s.base.path;
                this.notify(s, 'name-taken', p.op, p.path);
                this.forgetEmptied(s);
                s.placement = { ...s.placement, id: id(), shown: attempt.mine, path, deleted: false };
            }
            else if (reply.reason === 'epoch' && p.epoch !== this.link.epoch()) attempt.sending = false;
            // A capacity refusal, and a revision refusal without the current head, stay pending:
            // the connection retries them after its reset, a reconnect re-reads or resends them.
            else if (reply.reason === 'full' || reply.reason === 'rev' && !reply.head) return;
            else attempt.sending = false; // A contradictory answer with no matching branch: never resend blindly; the next prepare() re-decides.
        });
    }
    pull(head: B) {
        const old=this.store.read().base;
        if(head.rev!==old.rev || head.epoch!==old.epoch)this.store.transaction(s=>this.advance(s,head));
    }
    private advance(s: State<B, C>, head: B) {
        const old = s.base;
        if ((old.rev > 0 && head.epoch < old.epoch) || head.rev < old.rev) return;
        if (head.rev === old.rev && head.epoch === old.epoch) return;
        this.check(old, head);
        const theirs = this.link.open(head), previous = this.link.open(old);
        const own = this.link.last(head)[s.writer];
        const won = s.attempts?.find(a => a.put.op === own);
        const unknown = !won && own !== this.link.last(old)[s.writer];
        const sample = this.adapter.sample(), mine = this.current(s, sample);
        const acceptedDelete = won?.put.deleted && won.wish ? won.put.head.rev : undefined;
        const deletedAt = acceptedDelete ?? (s.deletedHere ? old.rev : undefined);
        // Even a tombstone proves an intervening revival if it deleted a later live revision.
        const restored = deletedAt !== undefined && (!head.deleted || (head.deletedFrom ?? 0) > deletedAt);
        if (won && old.deleted && s.placement?.revival && s.placement.id === won.wish)
            this.notify(s,'restored',won.put.op,won.put.path,won.put.head.rev);
        else if (restored)
            this.notify(s,'restored',head.op,head.path ?? s.previousPath ?? null,head.rev);
        // Another writer's tombstone can also fulfill our still-pending delete.
        if (head.deleted && ((deletedAt !== undefined && !restored) || (s.placement?.deleted && s.placement.id !== won?.wish)))
            s.deletedHere = true;
        else delete s.deletedHere;
        let target: C;
        // The accepted head can move again while the previous install is blocked.
        if (!old.deleted && (!s.intent || s.intent.installed || s.previousPath===undefined)) s.previousPath=old.path;
        else if (!old.rev && s.previousPath===undefined) s.previousPath=null;
        if (unknown) {
            // A backup or another installation used this identity. Keep the
            // local version without merging it into the authenticated head.
            s.pins.push(this.draft(s, mine));
            if (!this.equal(sample.value, mine)) s.pins.push(this.draft(s, sample.value));
            s.writer = id();
            delete s.replacement;
            delete s.placement;
            this.notify(s, 'identity-changed', head.op, head.path);
            target = theirs;
        }
        else {
            if (won) {
                if (s.replacement?.id === won.replacement) delete s.replacement;
                const confirmed = new Set(head.op===won.put.op ? won.put.keep.map(b => b.op) : []);
                if (confirmed.size && !won.replacement) this.notify(s,'clash',head.op,head.path ?? s.previousPath ?? null,head.rev);
                s.pins = s.pins.filter(b => !confirmed.has(b.op));
                if (s.placement && s.placement.id === won.wish) delete s.placement;
            }
            const base = won ? won.mine :
                old.deleted && s.placement?.revival ? s.textBeforeDelete ?? previous : previous;
            if (head.deleted && !old.deleted) s.textBeforeDelete = won && !won.put.deleted ? won.mine : previous;
            const wish = s.placement;
            if (this.dropUnseenDelete(s, head, theirs))
                target = this.combine(s, wish!.shown, mine, theirs, head);
            else if (head.deleted) {
                if ((s.placement?.revival || this.cancelRetypedDelete(s, sample) || !this.equal(mine, base)) && !s.placement?.deleted)
                    target = this.revive(s, mine, head);
                else {
                    target = theirs;
                    delete s.placement;
                }
            }
            else {
                this.cancelRetypedDelete(s, sample);
                if (s.placement?.revival) delete s.placement.fetchRevision;
                target = this.combine(s, base, mine, theirs, head);
            }
        }
        this.remember(s,target);
        if (!head.deleted) delete s.textBeforeDelete;
        s.base = head;
        s.attempts = s.attempts?.filter(a => a.put.expect >= head.rev);
        if (!s.attempts?.length) delete s.attempts;
        if(!s.placement?.deleted && !head.deleted) delete this.session.absence;
        if(head.deleted && this.session.absence) this.session.absence='gone';
        if(this.session.absence==='gone' && head.deleted){delete s.intent;delete s.dirty}
        else this.project(s, sample, target, won?.put.op===head.op && !head.deleted && (!s.intent || s.intent.installed || s.intent.localRecovery));
    }
    prepare() {
        const s = this.store.read(), q = s.intent;
        if (q && !q.installed && !s.replacement && !s.placement?.revival && !s.placement?.deleted) {
            this.adapter.prepare(q);
            return q;
        }
    }
    // Any accepted observation of the file other than empty (content, or its removal) ends the
    // record that the empty file was our own failed write. A later empty file is then an edit.
    // (outsideSave reaches startup, which carries the record only for an empty file.)
    private contradictEmptied(s: State<B, C>, observed?: C) {
        const empty = this.adapter.empty;
        if (observed === undefined || empty === undefined || !this.equal(observed, empty)) this.forgetEmptied(s);
    }
    private forgetEmptied(s: State<B, C>) { if (s.intent?.emptied !== undefined) delete s.intent.emptied; }
    // The host unbound this file from the item (it now belongs to another).
    unbound() { this.store.transaction(s => this.forgetEmptied(s)); }
    // Record, before the host reopens, that this projection's own write read back empty.
    emptied(q: Projection<B, C>) {
        this.store.transaction(s => {
            const i = s.intent;
            if (i && !i.installed && !i.base.deleted && !s.placement && q.base.path && i.base.op === s.base.op && i.base.op === q.base.op && i.base.path === q.base.path &&
                i.sample.generation === q.sample.generation && i.sample.diskGeneration === q.sample.diskGeneration &&
                this.equal(i.sample.value, q.sample.value) && this.equal(i.target, q.target))
                i.emptied = {item: s.base.item, incarnation: s.base.incarnation, op: i.base.op, path: q.base.path};
        });
    }
    dispatch() {
        const s = this.store.read(), q = s.intent;
        if (!q || q.installed || s.replacement || s.placement?.revival || s.placement?.deleted)
            return;
        const result = this.adapter.install(q);
        this.store.transaction(draft => {
            if (draft.intent?.base.op !== q.base.op || draft.intent.sample.generation !== q.sample.generation)
                return;
            if (result === 'installed') {
                draft.intent.installed = true;
                if(!q.base.deleted)draft.previousPath=q.base.path;
                this.remember(draft,q.target);
            }
            if (result === 'changed') {
                const live = this.adapter.sample(), target = this.current(draft, live);
                this.project(draft, live, target);
            }
        });
    }
    finish() {
        const q=this.store.read().intent;
        if (!q?.installed) return;
        this.store.transaction(s=>{delete s.intent;if(q.base.deleted)delete s.dirty});
    }
    acknowledgeNotice(op: string) { this.store.transaction(s => { s.notices = s.notices?.filter(n => n.op !== op); }); }
}
export function resolveRange(text: string, range: readonly [number, number] | null, observed: string, choice: string) {
    if (!range)
        return null;
    const [start, end] = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > text.length || text.slice(start, end) !== observed)
        return null;
    return text.slice(0, start) + choice + text.slice(end);
}
export class FlushClock {
    private first?: number;
    constructor(private readonly now: () => number) { }
    dirty() { this.first ??= this.now(); }
    due(open: ReadonlySet<string>) {
        if (this.first === undefined || this.now() - this.first < (open.size > 1 ? 1200 : 3000))
            return false;
        this.first = undefined;
        return true;
    }
}
