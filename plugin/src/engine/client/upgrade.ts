import {hex,sha256} from '../../../../protocol/ownsync.ts';
import {storedPath, type State} from '../item.ts';
import type {Opened, Value} from './seal.ts';

/** Local replica evidence only. Pending counts work encountered during opening,
 * even if ordinary reconciliation has since published it. */
export type UpgradeProgress = {
    phase: 'blocked' | 'checking' | 'verified' | 'attention';
    checked: number;
    pending: number;
    issues: number;
};

type Row = State<Opened,Value>;

function same(a: Value | null | undefined, b: Value | null | undefined) {
    return a === b || !!a && !!b && typeof a === 'object' && typeof b === 'object' &&
        typeof a.hash === 'string' && a.hash === b.hash && a.size === b.size;
}

function pending(row: Row) {
    return row.dirty || row.mine !== undefined || row.disk !== undefined || row.intent ||
        row.placement || row.replacement || row.attempts?.length || row.pins?.length;
}

// Compare while the original row is already resident. No note text, disk
// samples or attachment bodies are kept in the progress record.
function preserved(before: Row, after: Row, disk: Value|undefined) {
    const a = before.base, b = after.base;
    return a.op === b.op && a.rev === b.rev && a.vault === b.vault && a.item === b.item &&
        a.incarnation === b.incarnation && a.kind === b.kind && a.path === b.path && same(a.content,b.content) &&
        before.writer === after.writer &&
        (!before.dirty && before.mine === undefined || same(before.mine ?? a.content,after.mine ?? b.content)) &&
        (!before.dirty || after.dirty || same(disk,b.content) && same(before.mine ?? a.content,b.content)) &&
        (!before.intent || after.intent && before.intent.base.op === after.intent.base.op &&
            same(before.intent.target,after.intent.target)) &&
        (!before.placement || before.placement.id === after.placement?.id &&
            before.placement.path === after.placement.path && same(before.placement.shown,after.placement.shown)) &&
        (!before.replacement || before.replacement.id === after.replacement?.id) &&
        before.pins.every((pin,i) => pin.op === after.pins[i]?.op && same(pin.content,after.pins[i]?.content)) &&
        (before.attempts ?? []).every((attempt,i) => {
            const saved = after.attempts?.[i];
            return saved && attempt.put.op === saved.put.op && same(attempt.mine,saved.mine) &&
                same(attempt.put.head.content,saved.put.head.content);
        });
}

// This fingerprint lives only for this mapping pass. Fold fixed-size blocks
// of exact UTF-16 code units so even lone surrogates remain distinct. Never
// retain a draft or allocate a second whole note to check it.
async function fingerprint(value: Value|null) {
    if (value === null) return 'deleted';
    if (typeof value !== 'string') return 'attachment/'+value.size+'/'+value.hash;
    const units = 8192;
    let digest = new Uint8Array(32);
    for (let start=0; start<value.length; start+=units) {
        const count = Math.min(units,value.length-start);
        const block = new Uint8Array(32+2*count);
        block.set(digest);
        const text = new Uint16Array(block.buffer,32);
        for (let i=0;i<count;i++) text[i] = value.charCodeAt(start+i);
        digest = await sha256(block);
    }
    return 'note/'+value.length+'/'+hex(digest);
}

async function evidence(row: Row) {
    const {writer,base:{op,rev,item,incarnation,vault},placement,replacement,intent} = row;
    const draft = row.dirty || row.mine !== undefined ? await fingerprint(row.mine ?? row.base.content) : undefined;
    const attempts = [];
    for (const a of row.attempts ?? []) {
        attempts.push({op:a.put.op, content:await fingerprint(a.mine)});
    }
    const pins = [];
    for (const pin of row.pins) pins.push({op:pin.op,content:await fingerprint(pin.content)});
    return {writer,op,rev,item,incarnation,vault,draft,attempts,pins,
        wish:placement?.id,replace:replacement?.id,install:intent?.base.op,
        target:intent && await fingerprint(intent.target)};
}
type Evidence = Awaited<ReturnType<typeof evidence>>;

async function confirms(before: Evidence, current: Row) {
    const {writer,op,rev,item,incarnation,vault,draft,attempts,pins,wish,replace,install} = before;
    const b = current.base;
    if (current.writer !== writer || b.item !== item || b.incarnation !== incarnation || b.vault !== vault)
        return false;
    // A reconnect may have both frozen and accepted the original draft since
    // the opening read. A changed revision or dirty flag alone proves nothing.
    if (b.rev > rev) {
        if (b.last[writer] !== b.op || b.op === op) return false;
        const accepted = attempts.find(a=>a.op===b.op);
        if (!accepted && (draft === undefined || attempts.length || wish || replace || pins.length)) return false;
        const content = await fingerprint(b.content);
        return (!accepted || accepted.content === content) && (draft === undefined || draft === content);
    }
    if (b.op !== op || b.rev !== rev || wish && current.placement?.id !== wish ||
        replace && current.replacement?.id !== replace) return false;
    for (const [i,pin] of pins.entries()) {
        const saved = current.pins[i];
        if (!saved || saved.op !== pin.op || await fingerprint(saved.content) !== pin.content) return false;
    }
    for (const [i,attempt] of attempts.entries()) {
        const saved = current.attempts?.[i];
        if (!saved || saved.put.op !== attempt.op || await fingerprint(saved.mine) !== attempt.content ||
            !saved.put.deleted && !same(saved.mine,saved.put.head.content)) return false;
    }
    if (draft !== undefined && await fingerprint(current.mine ?? b.content) !== draft) {
        // New typing may already occupy mine. Only a matching frozen put
        // for this base can then stand in for the earlier draft.
        for (const a of current.attempts ?? []) {
            const {put} = a;
            if (put.item === item && put.inc === incarnation && put.head.vault === vault &&
                put.expect === rev && put.head.rev === rev+1 && put.head.op === put.op &&
                put.head.last[writer] === put.op && same(a.mine,put.head.content) &&
                await fingerprint(a.mine) === draft) return true;
        }
        return false;
    }
    if (!install) return true;
    if (current.intent) return current.intent.base.op === install &&
        await fingerprint(current.intent.target) === before.target;
    return await fingerprint(current.disk ?? b.content) === before.target;
}

export class UpgradeCheck {
    private checked = 0;
    private readonly problems = new Set<string>();
    private readonly work = new Map<string,Evidence|undefined>();
    // Priority and inbox opens can precede the corresponding mapping page.
    private readonly observations = new Map<string,string|null>();

    constructor(private report: (progress: UpgradeProgress) => void) { this.emit('checking'); }
    get issues() { return this.problems.size; }
    issue(key: string) { this.problems.add(key); }
    private emit(phase: UpgradeProgress['phase']) {
        this.report({phase,checked:this.checked,pending:this.work.size,issues:this.issues});
    }
    advance(count: number) {
        this.checked += count;
        if (count) this.emit('checking');
    }
    finish() { this.emit(this.issues ? 'attention' : 'verified'); }

    inspect(key: string, row: Row) {
        try {
            if (pending(row) && !this.work.has(key)) this.work.set(key,undefined);
            const b = row.base;
            if (b.version !== 1 || !Array.isArray(row.pins) || !row.writer || typeof b.deleted !== 'boolean' ||
                !Number.isSafeInteger(b.rev) || b.rev < 0 || !b.op || !b.last ||
                (b.kind !== 'note' && b.kind !== 'attachment') || (b.deleted && b.content !== null) ||
                (!b.deleted && (!b.path || (b.kind === 'note' ? typeof b.content !== 'string' :
                    !b.content || typeof b.content !== 'object'))))
                this.issue(key);
        } catch { this.issue(key); }
    }

    // Successful attach alone is insufficient. A missing file, an unexpected
    // owner or bytes unexplained by the opening row need review. A tombstone
    // has no file to read. An unbound first download is still unverified.
    async observe(key: string, row: Row, path: string|null|undefined, disk: Value|undefined,
                  review: () => Promise<{state: Row; missing: boolean}>,
                  startupEdit?: (path:string,base:string,disk:string) => boolean) {
        try {
            const expected = storedPath(row);
            path = path === undefined ? expected : path;
            this.observations.set(key,path);
            if (path !== expected) { this.issue(key); return; }
            if (path === null) {
                if (!row.base.deleted || this.work.has(key) || disk !== undefined) this.issue(key);
                return;
            }
            if (disk === undefined) { this.issue(key); return; }
            const b = row.base;
            const changed = !same(disk,row.disk ?? b.content) && !same(disk,row.mine) && !same(disk,row.intent?.target);
            if (changed) {
                // A clean note can be edited and autosaved before IDB unblocks.
                // Require both the editor's evidence and the opening commit,
                // then follow this new draft through the same completion check.
                if (this.work.has(key) || pending(row) || row.notices?.length || b.kind !== 'note' ||
                    b.deleted || b.rev < 1 || path !== b.path || typeof b.content !== 'string' ||
                    typeof disk !== 'string' || !startupEdit?.(path,b.content,disk)) {
                    this.issue(key);
                    return;
                }
                this.work.set(key,undefined);
            }
            if (this.work.has(key)) {
                const saved = await review();
                if (saved.missing || !preserved(row,saved.state,disk) ||
                    changed && (saved.state.mine !== disk || saved.state.disk !== disk)) this.issue(key);
                else this.work.set(key,await evidence(saved.state));
            }
        } catch { this.issue(key); }
    }

    mapped(key: string, path: string|null) {
        if (this.observations.get(key) !== path) this.issue(key);
        this.observations.delete(key);
    }

    async confirm(read: (key: string) => Promise<Row|undefined>) {
        for (const [key,before] of this.work) {
            if (this.problems.has(key)) continue;
            try {
                const row = before && await read(key);
                if (!row || !await confirms(before,row)) this.issue(key);
            } catch { this.issue(key); }
        }
    }
}
