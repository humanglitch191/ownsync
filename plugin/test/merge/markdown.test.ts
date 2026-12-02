import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { combine, choose, spans } from '../../src/merge/markdown.ts';
import { fixtures } from './fixtures.ts';
const reference = process.argv.includes('--diff3'), dir = mkdtempSync(join(tmpdir(), 'ownsync-diff-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
type Counts = {
    n: number;
    clean: number;
    disputed: number;
    gnuClean: number;
    gnuDisputed: number;
    gnuWrong: number;
};
const counts: Record<string, Counts> = {};
function check(group: string, b: string, m: string, t: string, allowed: string[], conflict: boolean, ambiguous = false) {
    const c = counts[group]! ??= { n: 0, clean: 0, disputed: 0, gnuClean: 0, gnuDisputed: 0, gnuWrong: 0 };
    c.n++;
    for (const [left, right] of [[m, t], [t, m]] as const) {
        const r = combine(b, left, right), why = JSON.stringify({ group, b, left, right, allowed, r });
        if (!(ambiguous && r.hunks.length)) {
            assert.ok(allowed.includes(r.text), why);
            assert.equal(!!r.hunks.length, conflict, why);
        }
        let end = 0;
        for (const h of r.hunks) {
            assert.ok(h.start >= end);
            end = h.end;
            assert.equal(r.text.slice(h.start, h.end), h.mine);
        }
        assert.deepEqual(combine(left, left, r.text), { text: r.text, hunks: [] });
        assert.deepEqual(combine(b, r.text, r.text), { text: r.text, hunks: [] });
    }
    const forward = combine(b, m, t), reverse = combine(b, t, m);
    let alternate = forward.text;
    for (const h of forward.hunks.slice().reverse())
        alternate = choose(alternate, h, [h.start, h.end], "theirs")!;
    assert.equal(alternate, reverse.text, "side reversal changed the set of choices");
    const r = combine(b, m, t);
    if (r.hunks.length)
        c.disputed++;
    else
        c.clean++;
    if (reference) {
        for (const [f, s] of [['b', b], ['m', m], ['t', t]] as const)
            writeFileSync(join(dir, f), s);
        const z = spawnSync('diff3', ['-m', '-E', 'm', 'b', 't'], { cwd: dir, encoding: 'utf8' });
        if (z.status === 1)
            c.gnuDisputed++;
        else {
            assert.equal(z.status, 0, z.stderr);
            if (!allowed.includes(z.stdout) || conflict)
                c.gnuWrong++;
            else
                c.gnuClean++;
        }
    }
}
for (const [name, b, m, t, want, conflict] of fixtures as [
    string,
    string,
    string,
    string,
    string[],
    boolean
][])
    check('fixtures', b, m, t, want, conflict, ['repeated','word extension','move and edit'].includes(name));
for (let n = 1; n <= 4; n++)
    for (const sep of [' ', '  ', '\t', '\n', '\r\n'])
        for (const ending of ['', sep]) {
            const a = [...'abcd'.slice(0, n)], s = (v: string[]) => v.join(sep) + ending;
            for (let i = 0; i < n; i++)
                for (let j = 0; j < n; j++)
                    for (const u of ['X', 'Y'])
                        for (const v of ['X', 'Y']) {
                            const m = a.slice(), t = a.slice(), both = a.slice();
                            m[i] = both[i] = u;
                            t[j] = both[j] = v;
                            check('slots', s(a), s(m), s(t), i === j ? [s(m), s(t)] : [s(both)], i === j && u !== v, i !== j && u === v && !sep.includes('\n'));
                        }
        }
type Op = {
    kind: 'insert' | 'delete' | 'replace';
    i: number;
    value: string;
};
function apply(a: string[], ops: Op[]) {
    const out: string[] = [];
    for (let i = 0; i <= a.length; i++) {
        for (const o of ops)
            if (o.kind === 'insert' && o.i === i)
                out.push(o.value);
        const edit = ops.find(o => o.kind !== 'insert' && o.i === i);
        if (i < a.length && edit?.kind !== 'delete')
            out.push(edit?.value ?? a[i]!);
    }
    return out.map(s => s + '\n').join('');
}
for (let n = 1; n <= 4; n++) {
    const a = [...'ABCD'.slice(0, n)], ops: Op[] = [];
    for (let i = 0; i <= n; i++) {
        ops.push({ kind: 'insert', i, value: 'mine' });
        if (i < n)
            for (const kind of ['replace', 'delete'] as const)
                ops.push({ kind, i, value: 'mine' });
    }
    for (const m of ops)
        for (const op of ops) {
            const t = { ...op, value: 'theirs' }, left = apply(a, [m]), right = apply(a, [t]);
            const clash = m.i === t.i && m.kind !== 'insert' && t.kind !== 'insert' && !(m.kind === 'delete' && t.kind === 'delete');
            check('lines', apply(a, []), left, right, clash ? [left, right] : [apply(a, [m, t]), apply(a, [t, m])], clash);
        }
}
// Two replacements per person, independently authored values at each position.
const a = ['oak', 'elm', 'ash', 'fir', 'yew', 'bay'];
for (let i = 0; i < a.length; i++)
    for (let j = i + 1; j < a.length; j++)
        for (let k = 0; k < a.length; k++)
            for (let l = k + 1; l < a.length; l++) {
                const mine = a.slice(), theirs = a.slice();
                for (const p of [i, j])
                    mine[p] = 'M' + p;
                for (const p of [k, l])
                    theirs[p] = 'T' + p;
                const visible = (x: string[], y: string[]) => a.map((s, p) => x[p]! !== s ? x[p]! : y[p]!).join(' ');
                check('two edits', a.join(' '), mine.join(' '), theirs.join(' '), [visible(mine, theirs), visible(theirs, mine)], i === k || i === l || j === k || j === l);
            }
for (const [base, m, t, want] of [["A", "A\nB", "A\nC", "A\nB\nC"], ["A\r\n", "A\r\nB", "A\r\nC", "A\r\nB\r\nC"]] as const)
    check("unterminated append", base, m, t, [want], false);
// Unique anchors isolate insert, replace and delete operations on both sides.
const anchors = ['p', 'A', 'q', 'B', 'r', 'C', 's', 'D', 't'];
for (const k of ['insert', 'replace', 'delete'] as const)
    for (const l of ['insert', 'replace', 'delete'] as const)
        for (const u of ['insert', 'replace', 'delete'] as const)
            for (const v of ['insert', 'replace', 'delete'] as const) {
                const mine: Op[] = [{ i: 1, kind: k, value: 'M1' }, { i: 5, kind: l, value: 'M2' }];
                const theirs: Op[] = [{ i: 3, kind: u, value: 'T1' }, { i: 7, kind: v, value: 'T2' }];
                check('mixed edits', apply(anchors, []), apply(anchors, mine), apply(anchors, theirs), [apply(anchors, [...mine, ...theirs])], false);
            }
check("unterminated append", "A", "A\nB\n", "A\nC\n", ["A\nB\nC\n"], false);
// With no unchanged separators the textual observation can admit several
// operation histories. A reported dispute is acceptable; a clean wrong head fails.
for (const pair of [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]] as const) {
    const rest = [0, 1, 2, 3].filter(i => i!==pair[0] && i!==pair[1]);
    for (const k of ['insert', 'replace', 'delete'] as const)
        for (const l of ['insert', 'replace', 'delete'] as const)
            for (const u of ['insert', 'replace', 'delete'] as const)
                for (const v of ['insert', 'replace', 'delete'] as const) {
                    const mine: Op[] = [{ i: pair[0]!, kind: k, value: 'M1' }, { i: pair[1]!, kind: l, value: 'M2' }];
                    const theirs: Op[] = [{ i: rest[0]!, kind: u, value: 'T1' }, { i: rest[1]!, kind: v, value: 'T2' }], a = [...'ABCD'];
                    check('adjacent mixed', apply(a, []), apply(a, mine), apply(a, theirs), [apply(a, [...mine, ...theirs])], false, true);
                }
}
for(const gap of ['start','middle','end'])for(const eol of ['\n','\r\n']){
    const withLines=(insert:string[])=>{
        const note=['A','B'];const at=gap==='start'?0:gap==='middle'?1:2;
        note.splice(at,0,...insert);return note.join(eol)+eol;
    };
    check('shared inserted lines',withLines([]),withLines(['my','same']),withLines(['same','your']),[withLines(['my','same','your'])],false);
    check('opposite insertion order',withLines([]),withLines(['x','y']),withLines(['y','x']),[withLines(['x','y']),withLines(['y','x'])],true);
}
check("cleared line identity","a\n\nc","\n\nc","a\n#\nc",["\n#\nc"],false);
const r = combine('Mon at ten.', 'Fri at ten.', 'Tue at noon.');
assert.deepEqual(r.hunks, [{ start: 0, end: 3, base: 'Mon', mine: 'Fri', theirs: 'Tue' }]);
assert.equal(choose('Hi! ' + r.text + ' Home.', r.hunks[0]!, [4, 7], 'theirs'), 'Hi! Tue at noon. Home.');
assert.deepEqual(spans('Visit café.','Visit cafés.'),[{start:10,end:10,text:'s'}]);
assert.deepEqual(spans('A👩‍💻B','A👩‍💻C'),[{start:6,end:7,text:'C'}]);
console.table(counts, reference ? undefined : ["n", "clean", "disputed"]);
assert.equal(choose('Hi! '+r.text+' Home.',r.hunks[0]!,[4,7],'both'),'Hi! Fri\nTue at noon. Home.');

for (const [mine,theirs] of [['c1 c2','c2 c3'],['c2 c3','c1 c2']]) {
    const result=combine('c1 c3',mine!,theirs!);
    assert.ok(result.hunks.length,'a word from an earlier clash can reach both sides');
    assert.equal(result.text.match(/c2/g)?.length,1);
}
