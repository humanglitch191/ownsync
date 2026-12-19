// Adding a field here requires adding it to `hunksEqual` below.
type Hunk = {
    start: number;
    end: number;
    base: string;
    mine: string;
    theirs: string;
};
export type Result = {
    text: string;
    hunks: Hunk[];
};
type Edit = {
    lo: number;
    hi: number;
    add: string[];
    side: number;
};
const words = (s: string) => s.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\s]/gu) ?? [];
const isWord = (s: string) => /[\p{L}\p{N}_]/u.test(s);
const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const hunksEqual = (a: Hunk[], b: Hunk[]) => a === b || a.length === b.length && a.every((h, i) => {
    const o = b[i]!;
    return h.start === o.start && h.end === o.end && h.base === o.base && h.mine === o.mine && h.theirs === o.theirs;
});
const clean = (text: string): Result => ({ text, hunks: [] });
const ask = (base: string, mine: string, theirs: string): Result => ({ text: mine, hunks: [{ start: 0, end: mine.length, base, mine, theirs }] });
const equal = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
function append(out: Result, part: Result) {
    for (const h of part.hunks)
        out.hunks.push({ ...h, start: h.start + out.text.length, end: h.end + out.text.length });
    out.text += part.text;
}
// Strip unchanged ends in the chosen direction. Within a large changed
// interval partition at unique shared tokens only when their order agrees.
type Interval = {
    a: string[];
    b: string[];
    at: number;
};
function forwardEdits(left: string[], right: string[], side: number): Edit[] {
    const pending: Interval[] = [{ a: left, b: right, at: 0 }], edits: Edit[] = [];
    while (pending.length) {
        const interval = pending.pop()!;
        for (const edit of alignInterval(interval, side, pending))
            edits.push(edit);
    }
    return edits;
}
function alignInterval({ a, b, at }: Interval, side: number, pending: Interval[]): Edit[] {
    let lo = 0, end = a.length, other = b.length;
    while (lo < end && lo < other && a[lo] === b[lo])
        lo++;
    while (lo < end && lo < other && a[end - 1] === b[other - 1]) {
        end--;
        other--;
    }
    const n = end - lo, m = other - lo, width = m + 1;
    if (!n && !m)
        return [];
    const changed = () => [{ lo: at + lo, hi: at + end, add: b.slice(lo, other), side }];
    if (!n || !m)
        return changed();
    if ((n + 1) * width > 262144) {
        const unique = (s: string[], stop: number) => {
            const indexes = new Map<string, number>();
            for (let i = lo; i < stop; i++)
                indexes.set(s[i]!, indexes.has(s[i]!) ? -1 : i);
            return indexes;
        };
        const left = unique(a, end), right = unique(b, other), anchors: [
            number,
            number
        ][] = [];
        let previous = -1;
        for (const [token, i] of left) {
            const j = right.get(token);
            if (i < 0 || j === undefined || j < 0)
                continue;
            if (j < previous)
                return changed();
            anchors.push([i, j]);
            previous = j;
        }
        if (!anchors.length)
            return changed();
        // A worklist keeps even adversarial nested intervals off the JS call stack.
        let x = end, y = other;
        for (let k = anchors.length - 1; k >= -1; k--) {
            const i = k < 0 ? lo : anchors[k]![0] + 1, j = k < 0 ? lo : anchors[k]![1] + 1;
            if (i < x || j < y)
                pending.push({ a: a.slice(i, x), b: b.slice(j, y), at: at + i });
            x = i - 1;
            y = j - 1;
        }
        return [];
    }
    const scores = new Float64Array((n + 1) * width);
    // One shared word outweighs all punctuation and spaces in this interval.
    const unit = n + m + 1;
    const weights = a.slice(lo, end).map(token => isWord(token) ? unit * unit : token.trim() ? unit : 1);
    for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--) {
            const k = i * width + j;
            scores[k] = Math.max(scores[k + width]!, scores[k + 1]!, a[lo + i] === b[lo + j] ? weights[i]! + scores[k + width + 1]! : 0);
        }
    const edits: Edit[] = [];
    let i = 0, j = 0, start = 0, insert = 0;
    function emit() {
        if (i !== start || j !== insert)
            edits.push({ lo: at + lo + start, hi: at + lo + i, add: b.slice(lo + insert, lo + j), side });
    }
    while (i < n || j < m) {
        const k = i * width + j;
        if (i < n && j < m && a[lo + i] === b[lo + j] && scores[k] === weights[i]! + scores[k + width + 1]!) {
            emit();
            start = ++i;
            insert = ++j;
        }
        else if (j === m || (i < n && scores[k + width]! >= scores[k + 1]!))
            i++;
        else
            j++;
    }
    emit();
    return edits;
}
function diff(a: string[], b: string[], side: number, reverse: boolean) {
    if (!reverse)
        return forwardEdits(a, b, side);
    return forwardEdits(a.slice().reverse(), b.slice().reverse(), side).reverse().map(e => ({ lo: a.length - e.hi, hi: a.length - e.lo, add: e.add.reverse(), side }));
}
function wordBoundaryExtension(x: string, y: string) {
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    if (short && long.startsWith(short) && !(/[\p{L}\p{M}\p{N}_]$/u.test(short) &&
        /^[\p{L}\p{M}\p{N}_]/u.test(long.slice(short.length))))
        return long;
}
// Shared inserted lines anchor the two authored sequences. Duplicates or
// reversed anchors have more than one interpretation.
function insertLines(mine: string[], theirs: string[]) {
    const m = new Set(mine), t = new Set(theirs);
    if (m.size !== mine.length || t.size !== theirs.length)
        return;
    const anchors = mine.filter(s => t.has(s));
    if (!equal(anchors, theirs.filter(s => m.has(s))))
        return;
    let i = 0, j = 0, text = '';
    for (const anchor of [...anchors, undefined]) {
        const x = anchor === undefined ? mine.length : mine.indexOf(anchor, i);
        const y = anchor === undefined ? theirs.length : theirs.indexOf(anchor, j);
        text += [mine.slice(i, x).join(''), theirs.slice(j, y).join('')].sort().join('') + (anchor ?? '');
        i = x + 1;
        j = y + 1;
    }
    return clean(text);
}
function mergeRegion(base: string, mine: string, theirs: string, lineMode: boolean): Result {
    if (mine === theirs || mine === base)
        return clean(theirs);
    if (theirs === base)
        return clean(mine);
    const split = lineMode ? lines : words, a = split(base), m = split(mine), t = split(theirs);
    if (!lineMode && mine.startsWith(base.trimEnd()) && theirs.startsWith(base.trimEnd())) {
        const ext = wordBoundaryExtension(mine.trimEnd(), theirs.trimEnd());
        if (ext && mine.slice(mine.trimEnd().length) === theirs.slice(theirs.trimEnd().length))
            return clean(ext + mine.slice(mine.trimEnd().length));
    }
    function alignment(reverse: boolean): Result {
        const all = [...diff(a, m, 0, reverse), ...diff(a, t, 1, reverse)].sort((x, y) => x.lo - y.lo || x.hi - y.hi || x.side - y.side);
        const out = clean('');
        let pos = 0;
        for (let i = 0; i < all.length;) {
            const group = [all[i++]!], lo = group[0]!.lo;
            let hi = group[0]!.hi;
            while (i < all.length) {
                const e = all[i]!;
                const meets = group.some(p => {
                    if (p.side === e.side)
                        return false;
                    if (e.lo < p.hi || (p.lo === p.hi && e.lo === e.hi && p.lo === e.lo))
                        return true;
                    if (lineMode)
                        return false;
                    const swap = (v: Edit) => v.hi === v.lo + 1 && v.add.length === 1 && isWord(a[v.lo]!) && isWord(v.add[0]!);
                    return !(a.slice(p.hi, e.lo).some(isWord) || (swap(p) && swap(e)));
                });
                if (!meets && e.lo >= hi)
                    break;
                group.push(e);
                hi = Math.max(hi, e.hi);
                i++;
            }
            out.text += a.slice(pos, lo).join('');
            pos = hi;
            const apply = (side: number) => {
                let at = lo;
                const result: string[] = [];
                for (const e of group)
                    if (e.side === side) {
                        result.push(a.slice(at, e.lo).join(''), e.add.join(''));
                        at = e.hi;
                    }
                return result.join('') + a.slice(at, hi).join('');
            };
            const b = a.slice(lo, hi).join(''), x = apply(0), y = apply(1);
            if (x === y || x === b)
                out.text += y;
            else if (y === b)
                out.text += x;
            else if (lineMode && !b)
                append(out, insertLines(lines(x), lines(y)) ?? ask(b, x, y));
            else if (lineMode && lines(b).length === 1 && (lines(x).length > 1 || lines(y).length > 1)) {
                const left = lines(x), right = lines(y);
                const originals = new Set(words(b).filter(isWord));
                const identify = (side: string[], other: string[]) => {
                    const candidates = side.map((line, index) => words(line).some(w => originals.has(w)) || other.includes(line) ? index : -1).filter(i => i >= 0);
                    return candidates.length === 1 ? candidates[0]! : -1;
                };
                const i = identify(left, right), j = identify(right, left);
                const prefix = i < 0 || j < 0 ? undefined : insertLines(left.slice(0, i), right.slice(0, j));
                const suffix = i < 0 || j < 0 ? undefined : insertLines(left.slice(i + 1), right.slice(j + 1));
                if (prefix && suffix) {
                    append(out, prefix);
                    append(out, mergeRegion(b, left[i]!, right[j]!, false));
                    append(out, suffix);
                }
                else
                    append(out, ask(b, x, y));
            }
            else if (lineMode && lines(b).length === lines(x).length && lines(b).length === lines(y).length) {
                const left = lines(x), right = lines(y);
                for (const [index, line] of lines(b).entries())
                    append(out, mergeRegion(line, left[index]!, right[index]!, false));
            }
            else
                append(out, ask(b, x, y));
        }
        out.text += a.slice(pos).join('');
        return out;
    }
    const f = alignment(false), r = alignment(true);
    if (f.text !== r.text || !hunksEqual(f.hunks, r.hunks)) return ask(base,mine,theirs);
    if (!lineMode && !preservesTokens(base,mine,theirs,f,true)) return ask(base,mine,theirs);
    return f;
}
function counts(tokens: string[]) {
    const result = new Map<string, number>();
    for (const token of tokens)
        result.set(token, (result.get(token) ?? 0) + 1);
    return result;
}
function preservesTokens(base: string, mine: string, theirs: string, result: Result, sameLine = false) {
    const tokens = (text: string) => words(text).filter(word => word.trim());
    const sides = [base, mine, theirs, result.text].map(tokens);
    const alternative: string[] = [];
    let cursor = 0;
    for (const h of result.hunks) {
        alternative.push(result.text.slice(cursor, h.start), h.theirs);
        cursor = h.end;
    }
    alternative.push(result.text.slice(cursor));
    sides.push(tokens(alternative.join('')));
    const maps = sides.map(counts);
    const disputed = [counts(result.hunks.flatMap(h => tokens(h.mine))), counts(result.hunks.flatMap(h => tokens(h.theirs)))];
    for (const token of new Set(sides.flat())) {
        const [b, m, t, n, o] = maps.map(map => map.get(token) ?? 0) as [
            number,
            number,
            number,
            number,
            number
        ];
        if (result.hunks.length) {
            if (b && (n > m && m < b || o > t && t < b))
                return false;
            if (b && (n - (disputed[0]!.get(token) ?? 0) > t && t < b || o - (disputed[1]!.get(token) ?? 0) > m && m < b))
                return false;
            if (m === t && (n !== m || o !== m))
                return false;
            if (Math.min(n, o) < Math.min(b, m, t) || Math.max(n, o) > Math.max(m, t))
                return false;
        }
        else {
            // The same word can reach both sides through an earlier clash. Its
            // two appearances do not establish two independent insertions.
            if (sameLine && isWord(token) && n > Math.max(m, t)) return false;
            const combined = m + t - b;
            if (m === b ? n !== t : t === b ? n !== m : n !== combined && !(m === t && n === m))
                return false;
        }
    }
    // Check each side's relative order independently of either alignment.
    // Equal multiplicities make the projection meaningful even for repeats.
    for (const [index, output] of [[1, 3], [2, result.hunks.length ? 4 : 3]] as const) {
        const keep = (token: string) => maps[index]!.get(token) === maps[output]!.get(token);
        if (!equal(sides[index]!.filter(keep), sides[output]!.filter(keep)))
            return false;
    }
    return true;
}
// A whole-region dispute still has exact byte boundaries. Common lines on
// either side stay outside Resolve, including their original terminators.
function disputeLines(base: string, mine: string, theirs: string): Result {
    const [a, b, c] = [lines(base), lines(mine), lines(theirs)] as const;
    const shortest = Math.min(a.length, b.length, c.length);
    let first = 0, last = 0;
    while (first < shortest && a[first] === b[first] && b[first] === c[first])
        first++;
    while (first + last < shortest && a[a.length - 1 - last] === b[b.length - 1 - last] && b[b.length - 1 - last] === c[c.length - 1 - last])
        last++;
    const part = (rows: string[]) => rows.slice(first, rows.length - last).join('');
    const out = clean(a.slice(0, first).join(''));
    append(out, ask(part(a), part(b), part(c)));
    out.text += a.slice(a.length - last).join('');
    return out;
}
function mergeInCanonicalOrder(base: string, mine: string, theirs: string): Result {
    if (mine === theirs || mine === base)
        return clean(theirs);
    if (theirs === base)
        return clean(mine);
    if (!base && !mine.includes('\n') && !theirs.includes('\n')) {
        const extension = wordBoundaryExtension(mine, theirs);
        if (extension)
            return clean(extension);
        if (mine.startsWith(theirs) || theirs.startsWith(mine))
            return ask(base, mine, theirs);
    }
    // Removing whole trailing lines makes a different line the last one.
    // Its real terminator must not inherit the deleted line's EOF setting.
    // Align the original slices so a delete/edit choice never includes padding.
    const truncates = (s: string) => (!s || s.endsWith('\n')) && base.startsWith(s);
    const cutMine = truncates(mine), cutTheirs = truncates(theirs);
    if (cutMine || cutTheirs) {
        const kept = cutMine ? mine : theirs, edited = cutMine ? theirs : mine;
        const before = lines(base), after = lines(edited);
        let result: Result;
        if (before.length === after.length) {
            // An unchanged suffix can be removed by position. A repeated
            // line on either side of the cut can disguise a move as an edit.
            const cut = lines(kept).length;
            const body = (s: string) => s.replace(/\r?\n$/, '');
            const removed = new Set<string>();
            for (let i = cut; i < before.length; i++) {
                const line = body(before[i]!);
                if (line !== body(after[i]!)) return disputeLines(base, mine, theirs);
                removed.add(line);
            }
            for (let i = 0; i < cut; i++) {
                if (before[i] !== after[i] && (removed.has(body(before[i]!)) || removed.has(body(after[i]!))))
                    return disputeLines(base, mine, theirs);
            }
            result = clean(after.slice(0, cut).join(''));
        }
        else result = mergeRegion(base, mine, theirs, true);
        // Repeated lines can make alignment dispute the whole document.
        // Keep shared lines outside the choice, especially for "both".
        const [h] = result.hunks;
        if (result.hunks.length === 1 && h?.base === base && h.mine === mine && h.theirs === theirs)
            return disputeLines(base, mine, theirs);
        return preservesTokens(base, mine, theirs, result) ? result : disputeLines(base, mine, theirs);
    }
    const eol = [base, mine, theirs].some(s => s.includes('\r\n')) ? '\r\n' : '\n';
    const pad = (s: string) => s && !s.endsWith('\n') ? s + eol : s;
    const r = mergeRegion(pad(base), pad(mine), pad(theirs), true);
    const final = !mine || !theirs ? (mine || theirs).endsWith('\n') :
        mine.endsWith('\n') === base.endsWith('\n') ? theirs.endsWith('\n') : mine.endsWith('\n');
    if (!final && r.text.endsWith('\n')) {
        const end = r.text.length - (r.text.endsWith('\r\n') ? 2 : 1);
        if (r.hunks.some(h => h.end >= end && (h.end > end || h.theirs.endsWith('\n'))))
            return disputeLines(base, mine, theirs);
        r.text = r.text.slice(0, end);
    }
    if (!preservesTokens(base, mine, theirs, r))
        return disputeLines(base, mine, theirs);
    return r;
}
export function combine(base: string, mine: string, theirs: string): Result {
    if (mine <= theirs)
        return mergeInCanonicalOrder(base, mine, theirs);
    const result = mergeInCanonicalOrder(base, theirs, mine);
    if (!result.hunks.length)
        return result;
    const out = clean('');
    let pos = 0;
    for (const h of result.hunks) {
        out.text += result.text.slice(pos, h.start);
        append(out, ask(h.base, h.theirs, h.mine));
        pos = h.end;
    }
    out.text += result.text.slice(pos);
    return out;
}
export function choose(live: string, h: Hunk, range: [
    number,
    number
] | null, choice: 'mine' | 'theirs' | 'both') {
    if (!range)
        return null;
    const [start, end] = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > live.length || live.slice(start, end) !== h.mine)
        return null;
    const eol = live.includes('\r\n') ? '\r\n' : '\n';
    const both = !h.mine || h.mine === h.theirs ? h.theirs : !h.theirs ? h.mine :
        h.mine + (h.mine.endsWith('\n') || h.theirs.startsWith('\n') || h.theirs.startsWith('\r\n') ? '' : eol) + h.theirs;
    return live.slice(0, start) + (choice === 'both' ? both : h[choice]) + live.slice(end);
}
export function spans(before: string, after: string) {
    const a = words(before), b = words(after), offsets = [0];
    for (const token of a)
        offsets.push(offsets[offsets.length - 1]! + token.length);
    return forwardEdits(a, b, 0).map(e => {
        const x = Array.from(before.slice(offsets[e.lo], offsets[e.hi])), y = Array.from(e.add.join(''));
        let prefix = 0, suffix = 0, start = offsets[e.lo]!, end = offsets[e.hi]!;
        while (prefix < x.length && prefix < y.length && x[prefix] === y[prefix])
            start += x[prefix++]!.length;
        while (suffix < x.length - prefix && suffix < y.length - prefix && x[x.length - 1 - suffix] === y[y.length - 1 - suffix])
            end -= x[x.length - 1 - suffix++]!.length;
        return { start, end, text: y.slice(prefix, y.length - suffix).join('') };
    });
}
export function markdownStrategy(base: string, mine: string, theirs: string) {
    const { text, hunks } = combine(base, mine, theirs);
    return { value: text, hunks };
}
