import {hex,PART_SIZE,sha256} from '../../../../protocol/ownsync.ts';
import {FILE_BYTES} from '../../../../server/src/itemsHistory.ts';
import {storedPath, type State} from '../item.ts';
import {validVaultPath, type Opened, type Value} from './seal.ts';

/** Local replica evidence only. Pending counts work encountered during opening,
 * even if ordinary reconciliation has since published it. */
export type UpgradeProgress = {
    phase: 'blocked' | 'checking' | 'verified' | 'attention';
    checked: number;
    pending: number;
    issues: number;
    details?: {path?:string; reason:string}[];
};

type Row = State<Opened,Value>;

// Only these messages and validated local paths may reach the upgrade display.
const reasons = {
    record: 'Check this file’s sync record and reopen the vault.',
    read: 'Could not read this file. Check access and reopen the vault.',
    missing: 'File missing on this device. Review whether to restore or delete it.',
    changed: 'File changed on disk. Compare it with the synced version.',
    pending: 'Could not verify local changes. Compare this file with its saved versions.',
    deletion: 'Could not verify deletion. Check for local changes or a restored file.',
    duplicate: 'Multiple sync records claim this path. Check for conflicting copies.',
    displaced: 'The file location changed. Check for a move or a conflicting copy.',
    scan: 'Could not scan all local records. Reopen the vault to retry.',
    index: 'Could not update the local file index. Reopen the vault to retry.',
    checkpoint: 'Could not read upgrade progress. Reopen the vault to retry.',
    receipt: 'Could not save verification. Check local storage and reopen the vault.',
    open: 'Could not open local storage. Close other vault windows and retry.',
};
const detailLimit = 50;

export function upgradePath(row: Row) {
    return row.placement?.path ?? row.base?.path ?? row.previousPath ?? row.intent?.base?.path;
}

function same(a: Value | null | undefined, b: Value | null | undefined) {
    return a === b || !!a && !!b && typeof a === 'object' && typeof b === 'object' &&
        typeof a.hash === 'string' && a.hash === b.hash && a.size === b.size;
}

function pending(row: Row) {
    return row.dirty || row.mine !== undefined || row.disk !== undefined || row.intent ||
        row.placement || row.replacement || row.attempts?.length || row.pins?.length;
}

const id = (value:unknown) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const empty = (value:unknown) => value === undefined || Array.isArray(value) && !value.length;
const stageId = (value:unknown) => typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

// A peer can delete an in-flight edit after the same bytes were staged
// again. Require identical content and chunks, and recheck both stage IDs.
function retainedValue({base,disk,textBeforeDelete:prior}:Row) {
    if (base.kind === 'note')
        return typeof disk === 'string' && disk === prior ? fingerprint(disk) : undefined;
    if (base.kind !== 'attachment' || !disk || !prior || typeof disk !== 'object' || typeof prior !== 'object' ||
        Array.isArray(disk) || Array.isArray(prior) || disk.legacy !== undefined || prior.legacy !== undefined ||
        !same(disk,prior) || typeof disk.hash !== 'string' || !/^[0-9a-f]{64}$/.test(disk.hash) ||
        !Number.isSafeInteger(disk.size) || disk.size <= 0 || disk.size > FILE_BYTES ||
        (disk.stage !== undefined || prior.stage !== undefined) && (!stageId(disk.stage) || !stageId(prior.stage)) ||
        !Array.isArray(disk.chunks) || !Array.isArray(prior.chunks) ||
        disk.chunks.length !== Math.ceil(disk.size/PART_SIZE) || disk.chunks.length !== prior.chunks.length) return;
    for (const [i,chunk] of disk.chunks.entries())
        if (typeof chunk !== 'string' || !/^[0-9a-f]{64}$/.test(chunk) || prior.chunks[i] !== chunk) return;
    return fingerprint(JSON.stringify([disk.hash,disk.size,disk.stage,prior.stage,disk.chunks]));
}

// 0.2.17 retained the previous disk value after both an acknowledged delete
// and a finished peer removal. Neither deletedHere nor matching bytes alone
// prove completion. Require the original committed identity and no other work.
async function deletionProof(key:string, row:Row) {
    const b = row.base;
    if (b.version !== 1 || b.deleted !== true || b.content !== null || b.path !== null ||
        !row.previousPath || row.previousPath.length > 4095 || !validVaultPath(row.previousPath) ||
        !id(row.writer) || !id(b.op) ||
        !id(b.vault) || !id(b.item) || !id(b.incarnation) ||
        key !== 'item/'+JSON.stringify([b.vault,b.item,b.incarnation]) ||
        !Number.isSafeInteger(b.epoch) || b.epoch < 0 || !Number.isSafeInteger(b.rev) ||
        b.deletedFrom === undefined || !Number.isSafeInteger(b.deletedFrom) ||
        b.deletedFrom < 1 || b.deletedFrom >= b.rev ||
        !b.last || Object.getPrototypeOf(b.last) !== Object.prototype ||
        (row.deletedHere !== undefined && row.deletedHere !== true) ||
        (row.dirty !== undefined && row.dirty !== false) || row.mine !== undefined ||
        row.intent !== undefined || row.placement !== undefined || row.replacement !== undefined ||
        !Array.isArray(row.pins) || row.pins.length || !empty(row.attempts) || !empty(row.notices) ||
        'pendingVault' in row) return;
    // A peer can fulfill our pending delete before or after freeze. deletedHere
    // records that wish. A populated writer map must still explain the commit.
    let author:string|undefined, recorded=false;
    for (const writer in b.last) {
        if (!id(writer) || !id(b.last[writer])) return;
        recorded=true;
        if (b.last[writer] === b.op) {
            if (author) return;
            author=writer;
        }
    }
    if (recorded && !author || author === row.writer && !row.deletedHere) return;
    const value = await retainedValue(row);
    if (value) return {path:row.previousPath, stamp:[row.writer,b.op,b.kind,b.epoch,b.rev,b.deletedFrom,
        row.deletedHere,author,b.last[row.writer],value].join('/')};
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
    return {writer,op,rev,item,incarnation,vault,draft,attempts,pins,path:upgradePath(row),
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
    private readonly details: NonNullable<UpgradeProgress['details']> = [];
    private readonly work = new Map<string,Evidence|undefined>();
    private readonly deletions = new Map<string,{path:string;stamp:string}>();
    // Priority and inbox opens can precede the corresponding mapping page.
    private readonly observations = new Map<string,string|null>();

    constructor(private report: (progress: UpgradeProgress) => void) { this.emit('checking'); }
    get issues() { return this.problems.size; }
    hasIssue(key:string) { return this.problems.has(key); }
    issue(key:string, reason:keyof typeof reasons, path?:string|null) {
        if (this.problems.has(key)) return;
        this.problems.add(key);
        if (this.details.length < detailLimit)
            this.details.push({...(typeof path === 'string' && path.length <= 4095 && validVaultPath(path) && {path}),
                reason:reasons[reason]});
    }
    private emit(phase: UpgradeProgress['phase']) {
        this.report({phase,checked:this.checked,pending:this.work.size,issues:this.issues,
            ...(phase === 'attention' && {details:this.details})});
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
                this.issue(key,'record',upgradePath(row));
        } catch { this.issue(key,'record',upgradePath(row)); }
    }

    // Successful attach alone is insufficient. A missing file, an unexpected
    // owner or bytes unexplained by the opening row need review. A tombstone
    // has no file to read. An unbound first download is still unverified.
    async observe(key: string, row: Row, path: string|null|undefined, disk: Value|undefined,
                  review: () => Promise<{state: Row; missing: boolean}>,
                  startupEdit?: (path:string,base:string,disk:string) => boolean) {
        try {
            const expected = storedPath(row);
            const unbound = path === null && disk === undefined;
            path = path === undefined ? expected : path;
            this.observations.set(key,path);
            if (path !== expected) { this.issue(key,'displaced',path ?? upgradePath(row)); return; }
            if (path === null) {
                if (unbound && row.disk !== undefined && !this.work.get(key) && !this.problems.has(key)) {
                    const proof = await deletionProof(key,row);
                    if (proof) {
                        this.deletions.set(key,proof);
                        this.work.delete(key);
                        return;
                    }
                }
                if (!row.base.deleted || this.work.has(key) || disk !== undefined)
                    this.issue(key,row.base.deleted ? 'deletion' : 'pending',upgradePath(row));
                return;
            }
            if (disk === undefined) { this.issue(key,'missing',path); return; }
            const b = row.base;
            const changed = !same(disk,row.disk ?? b.content) && !same(disk,row.mine) && !same(disk,row.intent?.target);
            if (changed) {
                // A clean note can be edited and autosaved before IDB unblocks.
                // Require both the editor's evidence and the opening commit,
                // then follow this new draft through the same completion check.
                if (this.work.has(key) || pending(row) || row.notices?.length || b.kind !== 'note' ||
                    b.deleted || b.rev < 1 || path !== b.path || typeof b.content !== 'string' ||
                    typeof disk !== 'string' || !startupEdit?.(path,b.content,disk)) {
                    this.issue(key,'changed',path);
                    return;
                }
                this.work.set(key,undefined);
            }
            if (this.work.has(key)) {
                const saved = await review();
                if (saved.missing || !preserved(row,saved.state,disk) ||
                    changed && (saved.state.mine !== disk || saved.state.disk !== disk)) this.issue(key,'pending',path);
                else this.work.set(key,await evidence(saved.state));
            }
        } catch { this.issue(key,'pending',path ?? upgradePath(row)); }
    }

    mapped(key: string, path: string|null) {
        if (this.observations.get(key) !== path) this.issue(key,'displaced',path ?? this.observations.get(key));
        this.observations.delete(key);
    }

    async confirm(read: (key: string) => Promise<Row|undefined>,
                  deletionVerified: (key:string,path:string)=>Promise<boolean>) {
        for (const [key,before] of this.work) {
            if (this.problems.has(key)) continue;
            try {
                const row = before && await read(key);
                if (!row || !await confirms(before,row)) this.issue(key,'pending',before?.path);
            } catch { this.issue(key,'pending',before?.path); }
        }
        for (const [key,before] of this.deletions) {
            try {
                const row = !this.problems.has(key) && await deletionVerified(key,before.path) ? await read(key) : undefined;
                const after = row && await deletionProof(key,row);
                if (after?.stamp === before.stamp && after.path === before.path) continue;
            } catch { /* A missing or superseded session cannot confirm the opening evidence. */ }
            this.work.set(key,undefined);
            this.issue(key,'deletion',before.path);
        }
    }
}
