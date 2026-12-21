/**
 * Reconciliation: replay every recorded file change on top of the base
 * version, carrying a provenance tag on each line, then compare with the
 * real working tree.
 *
 * Tags: BASE (line existed at the base commit), EXT (appeared outside any
 * recorded change: a human, a formatter, another tool), or an op id.
 *
 * Whenever the agent recorded the full file before a change, we re-sync to
 * it first, so drift (e.g. a human edit between two agent edits) is caught
 * and tagged EXT instead of corrupting later attribution.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { applyHunks, diffLines, sameLines, splitLines } from './diff.js';
import { showAt } from './git.js';
import { foldPath } from './paths.js';
const BASE = 'B';
const EXT = 'X';
const CONTEXT = 3;
const MAX_BYTES = 5 * 1024 * 1024;
export function reconcile(input) {
    const warnings = [];
    const opsOut = new Map();
    const addedPreview = new Map();
    const supersededBy = new Map();
    const opByFile = new Map();
    let outside = 0;
    let ignoredTouched = 0;
    for (const p of input.ops) {
        const rel = toRel(input.root, p.raw.absPath);
        if (rel === null) {
            outside++;
            continue;
        }
        if (input.ignored.has(rel)) {
            ignoredTouched++;
            continue;
        }
        const list = opByFile.get(rel) ?? [];
        list.push(p);
        opByFile.set(rel, list);
        opsOut.set(p.id, {
            id: p.id,
            sessionId: p.sessionId,
            turnId: p.turnId,
            tool: p.raw.tool,
            file: rel,
            timestamp: p.raw.timestamp,
            linesAdded: 0,
            linesRemoved: 0,
            linesSurviving: 0,
            status: 'kept',
            userModified: p.raw.userModified,
            sidechain: p.raw.sidechain,
            command: p.raw.command,
            supersededBy: [],
            basis: 'recorded',
        });
    }
    if (outside)
        warnings.push(`${outside} 处改动发生在当前仓库之外：不单独审阅，但用来追溯被复制进仓库的内容`);
    if (ignoredTouched)
        warnings.push(`${ignoredTouched} 处改动落在 .gitignore 忽略的文件上（如构建产物），已忽略`);
    const paths = [...new Set([...opByFile.keys(), ...input.changedPaths.filter((p) => !input.ignored.has(p))])].sort();
    const files = [];
    const hunks = [];
    let drift = 0;
    let unapplied = 0;
    let anchoredLines = 0;
    let inferredLines = 0;
    let verbatimLines = 0;
    const verbatim = buildVerbatimIndex(input);
    const verbatimOps = new Map();
    let preexisting = 0;
    const inferredOps = new Map();
    for (const rel of paths) {
        const absPath = join(input.root, rel);
        const baseBuf = showAt(input.root, input.base, rel);
        const current = readCurrent(absPath);
        if ((baseBuf && baseBuf.length > MAX_BYTES) || (current && current.length > MAX_BYTES)) {
            warnings.push(`${rel} 超过 5MB，跳过逐行分析`);
            continue;
        }
        const binary = isBinary(baseBuf) || isBinary(current);
        const fileOps = opByFile.get(rel) ?? [];
        const turnIds = [...new Set(fileOps.map((o) => o.turnId))];
        if (binary) {
            if (!bufEq(baseBuf, current)) {
                files.push({ path: rel, status: !baseBuf ? 'added' : !current ? 'deleted' : 'modified', binary: true, linesAdded: 0, linesRemoved: 0, hunkIds: [], turnIds, language: null, unitIds: [], explain: null });
            }
            continue;
        }
        const baseText = baseBuf ? baseBuf.toString('utf8') : '';
        const baseLines = splitLines(baseText);
        let buf = { lines: baseLines, tags: baseLines.map(() => BASE), text: baseText };
        const removals = [];
        const anchors = [];
        const resync = (lines, text) => {
            if (sameLines(buf.lines, lines)) {
                buf.text = text;
                return;
            }
            drift++;
            buf = { lines, tags: carry(buf, lines, EXT).tags, text };
        };
        for (const p of fileOps) {
            const op = opsOut.get(p.id);
            const ch = p.raw.change;
            let after = null;
            let afterText = '';
            if (ch.kind === 'content') {
                if (ch.before !== undefined)
                    resync(splitLines(ch.before ?? ''), ch.before ?? '');
                after = splitLines(ch.after);
                afterText = ch.after;
            }
            else if (ch.kind === 'replace') {
                if (ch.before !== null)
                    resync(splitLines(ch.before), ch.before);
                const t = applyEdits(buf.text, ch.edits);
                if (t !== null) {
                    after = splitLines(t);
                    afterText = t;
                }
            }
            else {
                if (ch.deleted)
                    after = [];
                else
                    after = applyHunks(ch.created && buf.lines.length === 0 ? [] : buf.lines, ch.hunks);
                afterText = after ? joinLines(after) : '';
            }
            if (after === null) {
                op.status = 'unapplied';
                unapplied++;
                anchors.push(...anchorsOf(p.id, ch));
                continue;
            }
            const res = carry(buf, after, p.id);
            op.linesAdded = res.added.length;
            op.linesRemoved = res.removed.length;
            addedPreview.set(p.id, res.added.slice(0, 8));
            for (const r of res.removed) {
                removals.push({ text: r.text, prevTag: r.tag, opId: p.id, used: false });
                if (r.tag !== BASE && r.tag !== EXT && r.tag !== p.id) {
                    const s = supersededBy.get(r.tag) ?? new Set();
                    s.add(p.id);
                    supersededBy.set(r.tag, s);
                }
            }
            buf = { lines: after, tags: res.tags, text: afterText };
        }
        const curText = current ? current.toString('utf8') : '';
        resync(splitLines(curText), curText);
        // Records that could not be replayed: find their new lines verbatim.
        anchoredLines += applyAnchors(buf, anchors, opsOut);
        // Unexplained lines that appear verbatim in content the agent wrote elsewhere
        // (a work directory outside the repo, another file, a heredoc body).
        if (buf.tags.includes(EXT)) {
            verbatimLines += applyVerbatim(buf, rel, verbatim, (src) => {
                if (src.kind === 'op' && src.targetRel === rel && opsOut.has(src.id))
                    return src.id;
                const key = `${src.id}:${rel}`;
                let op = verbatimOps.get(key);
                if (!op) {
                    op = {
                        id: `${src.id}v${verbatimOps.size + 1}`,
                        sessionId: src.sessionId,
                        turnId: src.turnId,
                        tool: src.tool,
                        file: rel,
                        timestamp: src.timestamp,
                        linesAdded: 0,
                        linesRemoved: 0,
                        linesSurviving: 0,
                        status: 'kept',
                        userModified: false,
                        sidechain: src.sidechain,
                        command: src.kind === 'cmd' ? src.label : `复制自 ${src.label}`,
                        supersededBy: [],
                        basis: 'anchored',
                    };
                    verbatimOps.set(key, op);
                    opsOut.set(op.id, op);
                }
                op.linesAdded++;
                return op.id;
            });
        }
        // Lines still unexplained in a file the agent created during the session.
        if (buf.tags.includes(EXT) && !baseBuf) {
            const first = fileOps[0];
            const mentioning = input.commands.filter((c) => c.isError !== true && mentionsFile(c.command, rel));
            const writers = mentioning.filter((c) => writesFile(c.command, rel));
            const firstCmd = mentioning[0];
            const createdByOp = first !== undefined && !preexistedBefore(first.raw.change) && (!firstCmd || firstCmd.timestamp >= first.raw.timestamp || writers.includes(firstCmd));
            const createdByCmd = firstCmd !== undefined && writers.includes(firstCmd) && (first === undefined || firstCmd.timestamp < first.raw.timestamp);
            if (writers.length && (createdByOp || createdByCmd)) {
                const w = writers[writers.length - 1];
                let op = inferredOps.get(`${w.id}:${rel}`);
                if (!op) {
                    op = {
                        id: `${w.id}f${inferredOps.size + 1}`,
                        sessionId: w.sessionId,
                        turnId: w.turnId,
                        tool: 'Bash',
                        file: rel,
                        timestamp: w.timestamp,
                        linesAdded: 0,
                        linesRemoved: 0,
                        linesSurviving: 0,
                        status: 'kept',
                        userModified: false,
                        sidechain: w.sidechain,
                        command: w.command,
                        supersededBy: [],
                        basis: 'inferred',
                    };
                    inferredOps.set(`${w.id}:${rel}`, op);
                    opsOut.set(op.id, op);
                }
                for (let i = 0; i < buf.tags.length; i++) {
                    if (buf.tags[i] === EXT) {
                        buf.tags[i] = op.id;
                        op.linesAdded++;
                        inferredLines++;
                    }
                }
            }
            else if (fileOps.length > 0 || mentioning.length > 0) {
                preexisting++;
            }
        }
        for (const t of buf.tags) {
            const o = opsOut.get(t);
            if (o)
                o.linesSurviving++;
        }
        // Final diff: base -> working tree, each changed line with its source.
        const script = diffLines(baseLines, buf.lines);
        const lines = [];
        for (const e of script) {
            if (e.type === 'eq') {
                lines.push({ kind: 'ctx', text: baseLines[e.a], oldNo: e.a + 1, newNo: e.b + 1, opId: null, turnId: null, source: null });
            }
            else if (e.type === 'add') {
                const tag = buf.tags[e.b];
                lines.push({ kind: 'add', text: buf.lines[e.b], oldNo: null, newNo: e.b + 1, ...attribution(tag, opsOut) });
            }
            else {
                const text = baseLines[e.a];
                const rm = findRemoval(removals, text);
                lines.push({ kind: 'del', text, oldNo: e.a + 1, newNo: null, ...attribution(rm ? rm.opId : EXT, opsOut) });
            }
        }
        const fileHunks = toHunks(rel, lines, hunks.length);
        if (fileHunks.length === 0) {
            if (fileOps.length === 0)
                continue;
        }
        hunks.push(...fileHunks);
        const added = lines.filter((l) => l.kind === 'add').length;
        const removed = lines.filter((l) => l.kind === 'del').length;
        if (fileHunks.length > 0) {
            files.push({
                path: rel,
                status: !baseBuf ? 'added' : !current ? 'deleted' : 'modified',
                binary: false,
                linesAdded: added,
                linesRemoved: removed,
                hunkIds: fileHunks.map((h) => h.id),
                turnIds,
                language: languageOf(rel),
                unitIds: [],
                explain: null,
            });
        }
    }
    if (drift)
        warnings.push(`${drift} 次检测到文件在记录之外被修改（人工或其他工具），相关行标为"来源未知"`);
    if (unapplied)
        warnings.push(`${unapplied} 处记录的改动无法逐步重放${anchoredLines ? `，其中 ${anchoredLines} 行通过在最终文件里原样找到而归因（标为"锚定"）` : ''}`);
    if (verbatimLines)
        warnings.push(`${verbatimLines} 行与会话中别处写过的内容（仓库外的工作目录、其他文件或命令里的 heredoc）逐行一致，按该来源归因（标为"锚定"）`);
    if (inferredLines)
        warnings.push(`${inferredLines} 行没有逐行记录，按写入该文件的命令归因（标为"推断"）`);
    if (preexisting)
        warnings.push(`${preexisting} 个新文件在会话开始前就已存在（未提交），其中会话没有改动的内容标为"来源未知"`);
    const ops = [...opsOut.values()];
    const attempts = [];
    for (const op of ops) {
        op.supersededBy = [...(supersededBy.get(op.id) ?? [])];
        if (op.status === 'unapplied')
            continue;
        if (op.basis === 'inferred') {
            op.status = 'kept';
            continue;
        }
        if (op.linesAdded === 0)
            op.status = 'kept';
        else if (op.linesSurviving >= op.linesAdded)
            op.status = 'kept';
        else if (op.linesSurviving === 0)
            op.status = 'superseded';
        else
            op.status = 'partial';
        if (op.status === 'superseded') {
            const byTurns = [...new Set(op.supersededBy.map((id) => opsOut.get(id)?.turnId).filter((t) => !!t))];
            attempts.push({
                id: `a${attempts.length + 1}`,
                opId: op.id,
                turnId: op.turnId,
                file: op.file,
                tool: op.tool,
                linesAdded: op.linesAdded,
                linesRemoved: op.linesRemoved,
                preview: addedPreview.get(op.id) ?? [],
                supersededByTurnIds: byTurns,
                note: byTurns.length === 0 ? '这些行最终不在文件里（被删除或回退）' : byTurns.every((t) => t === op.turnId) ? '同一轮里被后续修改覆盖' : '被后续请求的修改覆盖',
            });
        }
    }
    return { files, hunks, ops, attempts, warnings };
}
function anchorsOf(opId, ch) {
    if (ch.kind === 'hunks') {
        return ch.hunks.map((h) => {
            const block = [];
            const add = [];
            for (const l of h.lines) {
                const c = l[0];
                if (c === '-' || c === '\\')
                    continue;
                block.push(l.slice(1));
                add.push(c === '+');
            }
            return { opId, block, add };
        });
    }
    if (ch.kind === 'replace') {
        return ch.edits.map((e) => {
            const old = new Set(splitLines(e.oldString));
            const block = splitLines(e.newString);
            return { opId, block, add: block.map((l) => !old.has(l)) };
        });
    }
    return [];
}
/**
 * Credits unexplained (EXT) lines to records whose result block appears
 * verbatim in the final file. Ambiguous short blocks are skipped.
 */
function applyAnchors(buf, anchors, ops) {
    if (anchors.length === 0)
        return 0;
    const index = new Map();
    buf.lines.forEach((l, i) => {
        const list = index.get(l);
        if (list)
            list.push(i);
        else
            index.set(l, [i]);
    });
    const totalAdds = new Map();
    for (const a of anchors)
        totalAdds.set(a.opId, (totalAdds.get(a.opId) ?? 0) + a.add.filter(Boolean).length);
    let tagged = 0;
    for (const a of anchors) {
        if (a.block.length === 0 || !a.add.some(Boolean))
            continue;
        if (!a.block.some((l, i) => a.add[i] && l.trim().length >= 4))
            continue;
        const hits = (index.get(a.block[0]) ?? []).filter((at) => a.block.every((l, k) => buf.lines[at + k] === l));
        if (hits.length === 0 || (hits.length > 1 && a.block.length < 3))
            continue;
        const at = hits[0];
        const op = ops.get(a.opId);
        if (!op)
            continue;
        if (op.basis !== 'anchored') {
            op.basis = 'anchored';
            op.status = 'kept';
            op.linesAdded = totalAdds.get(a.opId) ?? 0;
        }
        a.block.forEach((_, k) => {
            if (a.add[k] && buf.tags[at + k] === EXT) {
                buf.tags[at + k] = a.opId;
                tagged++;
            }
        });
    }
    return tagged;
}
/** Indexes every line the agent wrote anywhere in the session, by text. */
function buildVerbatimIndex(input) {
    const index = new Map();
    const add = (src, lines) => {
        for (const l of new Set(lines)) {
            if (!l.trim())
                continue;
            const list = index.get(l);
            if (list)
                list.push(src);
            else
                index.set(l, [src]);
        }
    };
    for (const p of input.ops) {
        const ch = p.raw.change;
        const src = { id: p.id, kind: 'op', sessionId: p.sessionId, turnId: p.turnId, timestamp: p.raw.timestamp, sidechain: p.raw.sidechain, tool: p.raw.tool, label: p.raw.absPath, targetRel: toRel(input.root, p.raw.absPath) };
        if (ch.kind === 'content') {
            const before = new Set(splitLines(ch.before ?? ''));
            add(src, splitLines(ch.after).filter((l) => !before.has(l)));
        }
        else if (ch.kind === 'replace') {
            for (const e of ch.edits) {
                const old = new Set(splitLines(e.oldString));
                add(src, splitLines(e.newString).filter((l) => !old.has(l)));
            }
        }
        else
            for (const h of ch.hunks)
                add(src, h.lines.filter((l) => l[0] === '+').map((l) => l.slice(1)));
    }
    for (const c of input.commands) {
        if (c.isError === true)
            continue;
        const body = heredocToFile(c.command);
        if (!body)
            continue;
        add({ id: c.id, kind: 'cmd', sessionId: c.sessionId, turnId: c.turnId, timestamp: c.timestamp, sidechain: c.sidechain, tool: 'Bash', label: c.command, targetRel: null }, body);
    }
    for (const list of index.values())
        list.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
    return index;
}
/** Body of a heredoc that a command writes straight into a file (cat > f <<EOF, tee f <<EOF). */
export function heredocToFile(command) {
    const lines = command.split('\n');
    const head = lines[0] ?? '';
    const m = head.match(/<<-?\s*(['"]?)(\w+)\1/);
    if (!m || lines.length < 2)
        return null;
    const masked = head.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (q) => q.replace(/[|;&<>]/g, ' '));
    if (!/\b(cat|tee)\b/.test(masked) || !(/>{1,2}\s*\S/.test(masked.replace(/<<-?\s*\w+/, '')) || /\btee\b/.test(masked)))
        return null;
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === m[2]);
    return lines.slice(1, end === -1 ? undefined : end);
}
/**
 * Credits runs of unexplained lines that match the index. A run must have at
 * least three non-blank lines and one substantial line, so stray braces and
 * blank lines never count on their own.
 */
function applyVerbatim(buf, rel, index, tagFor) {
    let tagged = 0;
    const n = buf.lines.length;
    let i = 0;
    while (i < n) {
        if (buf.tags[i] !== EXT || !index.has(buf.lines[i])) {
            i++;
            continue;
        }
        let j = i;
        while (j < n && buf.tags[j] === EXT && (index.has(buf.lines[j]) || buf.lines[j].trim() === ''))
            j++;
        let end = j;
        while (end > i && buf.lines[end - 1].trim() === '')
            end--;
        const run = buf.lines.slice(i, end);
        const nonBlank = run.filter((l) => l.trim()).length;
        if (nonBlank >= 3 && run.some((l) => l.trim().length >= 12)) {
            const votes = new Map();
            for (const l of run)
                for (const src of index.get(l) ?? [])
                    votes.set(src, (votes.get(src) ?? 0) + 1);
            const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || (a[0].targetRel === rel ? -1 : 0) - (b[0].targetRel === rel ? -1 : 0) || (a[0].timestamp > b[0].timestamp ? -1 : 1));
            const main = ranked[0][0];
            for (let k = i; k < end; k++) {
                const text = buf.lines[k];
                const srcs = index.get(text);
                const src = !text.trim() || srcs?.includes(main) ? main : srcs[srcs.length - 1];
                buf.tags[k] = tagFor(src);
                tagged++;
            }
        }
        i = Math.max(j, i + 1);
    }
    return tagged;
}
/** True when a change shows the file already had content before it. */
function preexistedBefore(ch) {
    if (ch.kind === 'content')
        return ch.before !== null && ch.before !== undefined && ch.before !== '';
    if (ch.kind === 'replace')
        return ch.edits.some((e) => e.oldString !== '');
    return !ch.created && ch.hunks.some((h) => h.oldLines > 0);
}
const INTERPRETER = /^\s*(\S*\/)?(python3?|node|deno|bun|ruby|perl|php|sh|bash|zsh)\b/;
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function fileTokens(rel) {
    const r = foldPath(rel);
    const name = r.split('/').pop();
    const n = esc(name);
    return { r, n, mention: new RegExp(`(^|[\\s/'"=:(,])${n}($|[\\s'";|&)>:,])`) };
}
/** The command text refers to `rel` (by path or by file name). */
export function mentionsFile(command, rel) {
    const cmd = foldPath(command);
    const { r, mention } = fileTokens(rel);
    return cmd.includes(r) || mention.test(cmd);
}
/**
 * Heuristic: the command wrote `rel`. Requires the file to be the target of
 * a write (redirect, tee, cp/mv destination, in-place edit, a write call in
 * inline code), not merely an argument.
 */
export function writesFile(command, rel) {
    if (!mentionsFile(command, rel))
        return false;
    const cmd = foldPath(command);
    const { r, n, mention } = fileTokens(rel);
    const target = `['"]?([^\\s'"]*/)?${n}['"]?`;
    const writeCall = new RegExp(`open\\(\\s*['"][^'"]*${n}['"]\\s*,\\s*['"][wax]|write(?:file(?:sync)?|_text|_bytes)\\s*\\(\\s*['"][^'"]*${n}|${n}['"]\\s*\\)\\s*\\.write|createwritestream\\(\\s*['"][^'"]*${n}`);
    const lines = cmd.split('\n');
    const head = lines[0] ?? '';
    // Heredoc fed to an interpreter: look for a write call in the body.
    if (lines.length > 1 && /<<-?\s*['"]?\w+/.test(head)) {
        const interp = head.split(/&&|\|\||;|\|/).some((part) => INTERPRETER.test(part) && /<</.test(part));
        if (interp && writeCall.test(lines.slice(1).join('\n')))
            return true;
    }
    const masked = head.replace(QUOTED, (m) => m.replace(/[|;&<>]/g, ' '));
    const rawParts = head.split(/&&|\|\||;|\|/);
    return masked.split(/&&|\|\||;|\|/).some((part, i) => {
        if (!(part.includes(r) || mention.test(part)))
            return false;
        const plain = part.replace(/\d?>&\d|\d?>\s*\/dev\/null/g, ' ');
        if (new RegExp(`>{1,2}\\s*${target}(\\s|$)`).test(plain))
            return true;
        if (new RegExp(`\\btee\\b(\\s+-a)?\\s+${target}`).test(plain))
            return true;
        if (new RegExp(`\\b(cp|mv|rsync|install|ln)\\b.*\\s${target}\\s*$`).test(plain))
            return true;
        if (/\b(sed|perl)\b.*\s-[a-z]*i/.test(plain))
            return true;
        if (new RegExp(`\\b(curl\\b.*\\s-o|wget\\b.*\\s-o)\\s*${target}`).test(plain))
            return true;
        if (/\bgit\s+(checkout|restore|apply|mv)\b/.test(plain))
            return true;
        if (/\b(prettier|black|ruff|gofmt|rustfmt|clang-format)\b.*(--write|-w\b|-i\b|format\b|\s[^-\s]+\.\w+)/.test(plain) || /\beslint\b.*--fix/.test(plain))
            return true;
        if (INTERPRETER.test(part) && writeCall.test(rawParts[i] ?? ''))
            return true;
        return false;
    });
}
function carry(buf, next, insertTag) {
    const tags = new Array(next.length);
    const added = [];
    const removed = [];
    for (const e of diffLines(buf.lines, next)) {
        if (e.type === 'eq')
            tags[e.b] = buf.tags[e.a];
        else if (e.type === 'add') {
            tags[e.b] = insertTag;
            added.push(next[e.b]);
        }
        else
            removed.push({ text: buf.lines[e.a], tag: buf.tags[e.a] });
    }
    return { tags, added, removed };
}
function applyEdits(text, edits) {
    let t = text;
    for (const e of edits) {
        if (e.oldString === '') {
            if (t !== '')
                return null;
            t = e.newString;
            continue;
        }
        if (!t.includes(e.oldString))
            return null;
        t = e.replaceAll ? t.split(e.oldString).join(e.newString) : t.replace(e.oldString, () => e.newString);
    }
    return t;
}
function findRemoval(removals, text) {
    for (let i = removals.length - 1; i >= 0; i--) {
        const r = removals[i];
        if (!r.used && r.prevTag === BASE && r.text === text) {
            r.used = true;
            return r;
        }
    }
    return null;
}
function attribution(tag, ops) {
    const op = ops.get(tag);
    if (!op)
        return { opId: null, turnId: null, source: 'unknown' };
    return { opId: op.id, turnId: op.turnId, source: op.userModified ? 'mixed' : 'ai' };
}
function toHunks(file, lines, idOffset) {
    const changed = [];
    lines.forEach((l, i) => l.kind !== 'ctx' && changed.push(i));
    if (changed.length === 0)
        return [];
    const ranges = [];
    for (const i of changed) {
        const s = Math.max(0, i - CONTEXT);
        const e = Math.min(lines.length - 1, i + CONTEXT);
        const last = ranges[ranges.length - 1];
        if (last && s <= last[1] + 1)
            last[1] = Math.max(last[1], e);
        else
            ranges.push([s, e]);
    }
    return ranges.map(([s, e], k) => {
        const hl = lines.slice(s, e + 1);
        const firstOld = hl.find((l) => l.oldNo !== null)?.oldNo ?? prevNo(lines, s, 'oldNo');
        const firstNew = hl.find((l) => l.newNo !== null)?.newNo ?? prevNo(lines, s, 'newNo');
        const counts = new Map();
        const sources = new Map();
        for (const l of hl) {
            if (l.kind === 'ctx')
                continue;
            if (l.turnId)
                counts.set(l.turnId, (counts.get(l.turnId) ?? 0) + 1);
            if (l.source)
                sources.set(l.source, (sources.get(l.source) ?? 0) + 1);
        }
        const turnIds = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
        return {
            id: `h${idOffset + k + 1}`,
            file,
            oldStart: firstOld,
            oldLines: hl.filter((l) => l.kind !== 'add').length,
            newStart: firstNew,
            newLines: hl.filter((l) => l.kind !== 'del').length,
            lines: hl,
            primaryTurnId: turnIds[0] ?? null,
            turnIds,
            source: dominantSource(sources),
            groupId: '',
            unitIds: [],
        };
    });
}
/** The source most changed lines came from; per-line sources stay exact. */
export function dominantSource(counts) {
    let best = 'unknown';
    let n = -1;
    for (const [k, v] of counts)
        if (v > n)
            [best, n] = [k, v];
    return best;
}
function prevNo(lines, s, key) {
    for (let i = s - 1; i >= 0; i--) {
        const v = lines[i][key];
        if (v !== null)
            return v;
    }
    return 0;
}
function readCurrent(absPath) {
    try {
        if (!existsSync(absPath) || !statSync(absPath).isFile())
            return null;
        return readFileSync(absPath);
    }
    catch {
        return null;
    }
}
function isBinary(b) {
    if (!b)
        return false;
    return b.subarray(0, 8000).includes(0);
}
function bufEq(a, b) {
    if (!a || !b)
        return a === b;
    return a.equals(b);
}
function toRel(root, absPath) {
    const r = relative(root, absPath);
    if (!r || r.startsWith('..') || r.startsWith(sep + sep))
        return null;
    return r.split(sep).join('/');
}
function joinLines(lines) {
    return lines.length ? lines.join('\n') + '\n' : '';
}
const LANGS = {
    '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.mjs': 'javascript', '.cjs': 'javascript',
    '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin', '.swift': 'swift', '.rb': 'ruby',
    '.php': 'php', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.m': 'objc',
    '.css': 'css', '.scss': 'scss', '.html': 'html', '.vue': 'vue', '.svelte': 'svelte', '.json': 'json', '.yaml': 'yaml',
    '.yml': 'yaml', '.toml': 'toml', '.md': 'markdown', '.sql': 'sql', '.sh': 'bash', '.zsh': 'bash', '.proto': 'proto',
    '.thrift': 'thrift', '.dart': 'dart', '.lua': 'lua', '.ex': 'elixir', '.scala': 'scala',
};
function languageOf(path) {
    return LANGS[extname(path).toLowerCase()] ?? null;
}
