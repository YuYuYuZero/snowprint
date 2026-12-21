import { diffArrays } from 'diff';
/** Splits text into lines; a trailing newline does not create an empty last line. */
export function splitLines(text) {
    if (text === '')
        return [];
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '')
        lines.pop();
    return lines;
}
/** Above this many edits in the middle section we give up on alignment and treat it as replace-all. */
const MAX_EDIT_LENGTH = 6000;
/**
 * Line-level edit script from `a` to `b`, in order. Common prefix/suffix are
 * trimmed first so typical small edits on large files stay cheap.
 */
export function diffLines(a, b) {
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre])
        pre++;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf])
        suf++;
    const ops = [];
    for (let i = 0; i < pre; i++)
        ops.push({ type: 'eq', a: i, b: i });
    const aMid = a.slice(pre, a.length - suf);
    const bMid = b.slice(pre, b.length - suf);
    if (aMid.length > 0 || bMid.length > 0) {
        const changes = aMid.length && bMid.length ? diffArrays(aMid, bMid, { maxEditLength: MAX_EDIT_LENGTH }) : undefined;
        if (changes) {
            let ai = pre;
            let bi = pre;
            for (const c of changes) {
                const n = c.count ?? c.value.length;
                for (let k = 0; k < n; k++) {
                    if (c.added)
                        ops.push({ type: 'add', b: bi++ });
                    else if (c.removed)
                        ops.push({ type: 'del', a: ai++ });
                    else
                        ops.push({ type: 'eq', a: ai++, b: bi++ });
                }
            }
        }
        else {
            for (let i = 0; i < aMid.length; i++)
                ops.push({ type: 'del', a: pre + i });
            for (let i = 0; i < bMid.length; i++)
                ops.push({ type: 'add', b: pre + i });
        }
    }
    for (let i = 0; i < suf; i++)
        ops.push({ type: 'eq', a: a.length - suf + i, b: b.length - suf + i });
    return ops;
}
export function sameLines(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i])
            return false;
    return true;
}
/**
 * Applies structuredPatch-style hunks to `lines`. Verifies context and
 * removed lines; if a hunk does not match at its stated position, searches
 * nearby for the exact old block. Returns null if any hunk cannot be placed.
 */
export function applyHunks(lines, hunks) {
    const out = [...lines];
    let offset = 0;
    for (const h of hunks) {
        const oldBlock = [];
        const newBlock = [];
        for (const l of h.lines) {
            if (l.startsWith('\\'))
                continue;
            const tag = l[0];
            const text = l.slice(1);
            if (tag === ' ') {
                oldBlock.push(text);
                newBlock.push(text);
            }
            else if (tag === '-')
                oldBlock.push(text);
            else if (tag === '+')
                newBlock.push(text);
        }
        const expected = Math.max(0, h.oldStart - 1 + offset);
        const at = locateBlock(out, oldBlock, expected);
        if (at < 0)
            return null;
        out.splice(at, oldBlock.length, ...newBlock);
        offset += newBlock.length - oldBlock.length + (at - expected);
    }
    return out;
}
function locateBlock(lines, block, expected) {
    const matches = (pos) => {
        if (pos < 0 || pos + block.length > lines.length)
            return false;
        for (let i = 0; i < block.length; i++)
            if (lines[pos + i] !== block[i])
                return false;
        return true;
    };
    if (block.length === 0)
        return Math.min(expected, lines.length);
    if (matches(expected))
        return expected;
    for (let d = 1; d <= 200; d++) {
        if (matches(expected - d))
            return expected - d;
        if (matches(expected + d))
            return expected + d;
    }
    return -1;
}
