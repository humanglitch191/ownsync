import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveRange} from '../../src/engine/item.ts';
import {choose, combine, spans} from '../../src/merge/markdown.ts';

function strings(alphabet: string[], depth: number): string[] {
    if (!depth) return [''];
    const shorter = strings(alphabet, depth - 1);
    return ['', ...alphabet.flatMap(c => shorter.map(s => c + s))];
}

function replay(before: string, after: string) {
    const why = JSON.stringify({before, after});
    const boundaries = new Set([0]);
    let offset = 0;
    for (const c of before) boundaries.add(offset += c.length);
    let cursor = 0, output = '';
    for (const {start, end, text} of spans(before, after)) {
        assert.ok(cursor <= start && start <= end && boundaries.has(start) && boundaries.has(end), why);
        output += before.slice(cursor, start) + text;
        cursor = end;
    }
    assert.equal(output + before.slice(cursor), after, why);
}

test('editor spans reconstruct every target in original UTF-16 coordinates', () => {
    const notes = strings(['a', ' ', '\r', '\n', '📝'], 3);
    for (const before of notes) for (const after of notes) replay(before, after);

    // Exceed the alignment matrix limit with ordered, reversed and absent unique anchors.
    const block = (word: string) => (word + ' ').repeat(300);
    const before = block('a') + 'X Y ' + block('a');
    for (const middle of ['X Y ', 'Y X ', '']) replay(before, block('b') + middle + block('b'));
});

test('range edits require the exact observed slice and preserve both neighbors', () => {
    const notes = strings(['a', '\n', '📝'], 2);
    for (const text of notes) for (const observed of notes) for (const choice of notes) {
        assert.equal(resolveRange(text, null, observed, choice), null);
        const offsets = [-1, 0.5, NaN, Infinity, ...Array.from({length: text.length + 2}, (_, i) => i)];
        for (const start of offsets) for (const end of offsets) {
            const prefix = text.slice(0, start), suffix = text.slice(end);
            // An independent oracle via factorization, including empty insertions.
            const match = prefix.length === start && text.length - suffix.length === end &&
                prefix + observed + suffix === text;
            const actual = resolveRange(text, [start, end], observed, choice);
            const expected = match ? prefix + choice + suffix : null;
            if (actual !== expected)
                assert.fail(JSON.stringify({text, observed, choice, start: String(start), end: String(end), actual, expected}));
        }
    }
});

test('merge identities, new words and reversible conflict choices over short notes', () => {
    const notes = strings(['a', 'b', ' ', '\n'], 2);
    for (const base of notes) for (const mine of notes) for (const theirs of notes) {
        const result = combine(base, mine, theirs);
        const why = JSON.stringify({base, mine, theirs, result});
        if (mine === theirs || mine === base || theirs === base)
            assert.deepEqual(result, {text: mine === base ? theirs : mine, hunks: []}, why);
        let alternate = result.text, limit = alternate.length;
        for (const h of result.hunks.slice().reverse()) {
            assert.ok(0 <= h.start && h.start <= h.end && h.end <= limit, why);
            limit = h.start;
            const range: [number, number] = [h.start, h.end];
            assert.equal(choose(alternate, h, range, 'mine'), alternate, why);
            const next = choose(alternate, h, range, 'theirs');
            assert.ok(next !== null, why);
            assert.equal(next, resolveRange(alternate, range, h.mine, h.theirs), why);
            alternate = next;
        }
        assert.equal(alternate, combine(base, theirs, mine).text, why);
        // An authored word absent from the base must remain available in at least one choice.
        const words = (s: string) => s.match(/[ab]+/g) ?? [];
        const available = new Set([...words(base), ...words(result.text), ...words(alternate)]);
        for (const word of [...words(mine), ...words(theirs)]) assert.ok(available.has(word), why);
    }
});

const prefixes = strings(['A\n', 'B\n', 'C\n', '\n', '📝\r\n', 'B\r\n'], 2);

test('deleting a final line and deleting only its terminator preserve the preceding line', () => {
    for (const prefix of prefixes) for (const eol of ['\n', '\r\n']) for (const last of ['B', 'A', ' ', '📝']) {
        const base = prefix + last + eol;
        for (const [mine, theirs] of [[prefix + last, prefix], [prefix, prefix + last]] as const) {
            const result = combine(base, mine, theirs);
            assert.deepEqual(result, {text: prefix, hunks: []}, JSON.stringify({base, mine, theirs}));
        }
    }
});

test('choosing an edited last line over deletion restores its exact terminator', () => {
    for (const prefix of prefixes) for (const before of ['', '\n', '\r\n']) for (const after of ['', '\n', '\r\n']) {
        const base = prefix + 'B' + before, edited = prefix + 'C' + after;
        for (const [mine, theirs] of [[prefix, edited], [edited, prefix]] as const) {
            const {text, hunks} = combine(base, mine, theirs);
            const why = JSON.stringify({base, mine, theirs, text, hunks});
            assert.equal(text, mine, why);
            assert.equal(hunks.length, 1, why);
            const h = hunks[0]!;
            assert.equal(h.base, 'B' + before, why);
            assert.equal(choose(text, h, [h.start, h.end], 'theirs'), theirs, why);
            assert.equal(choose(text, h, [h.start, h.end], 'both'), edited, why);
        }
    }
});

function checkCut(base: string, mine: string, theirs: string, expected?: string) {
    const result = combine(base, mine, theirs);
    if (!result.hunks.length) {
        if (expected === undefined || result.text !== expected)
            assert.fail(JSON.stringify({base, mine, theirs, expected, result}));
        return;
    }
    let alternate = result.text;
    for (const h of result.hunks.slice().reverse()) {
        const next = choose(alternate, h, [h.start, h.end], 'theirs');
        assert.ok(next !== null);
        alternate = next;
    }
    if (result.text !== mine || alternate !== theirs)
        assert.fail(JSON.stringify({base, mine, theirs, alternate, result}));
}

test('a repeated line across a cut stays disputed in both orders', () => {
    checkCut('A\nA', 'A\n', 'X\nA\n');
    checkCut('A\nA', 'X\nA\n', 'A\n');
    // A distinct retained line can be edited independently of the deleted line.
    for (const end of ['', '\n', '\r\n'])
        assert.deepEqual(combine('A\nB', 'A\n', 'X\nB' + end), {text: 'X\n', hunks: []});
});

test('a prefix deletion and a line edit keep the exact edited prefix or offer both inputs', () => {
    const endings = ['', '\n', '\r\n'];
    let cases = 0;
    for (const note of strings(['A\n', 'B\n', '\n'], 5)) {
        const rows = note.slice(0, -1).split('\n');
        if (rows.length < 2) continue;
        for (const before of endings) {
            if (!before && !rows[rows.length - 1]) continue;
            const base = rows.join('\n') + before;
            for (let j = 0; j < rows.length; j++) for (const word of ['X', 'B', ' ', 'A', '']) {
                if (rows[j] === word) continue;
                const edited = rows.slice();
                edited[j] = word;
                for (const after of endings) {
                    if (!after && !edited[edited.length - 1]) continue;
                    const theirs = edited.join('\n') + after;
                    let mine = '', retained = '';
                    for (let cut = 0; cut < rows.length; cut++) {
                        // The known edit history gives the oracle independently of alignment.
                        checkCut(base, mine, theirs, j < cut ? retained : undefined);
                        mine += rows[cut] + '\n';
                        retained += edited[cut] + '\n';
                        cases++;
                    }
                }
            }
        }
    }
    assert.equal(cases, 225492);
});
