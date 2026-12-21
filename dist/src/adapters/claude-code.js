/**
 * Claude Code transcript adapter.
 *
 * Reads `<configDir>/projects/<encoded-cwd>/<sessionId>.jsonl` and the
 * sub-agent transcripts in `<sessionId>/subagents/*.jsonl`. The fields used
 * here (toolUseResult.structuredPatch / originalFile / bashEditDiff ...) are
 * not a documented format, so everything is read defensively: anything
 * missing degrades to "unknown" instead of failing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalPath, foldPath, textMentions } from '../paths.js';
import { saveImage, searchLinks } from './common.js';
export const AGENT_ID = 'claude-code';
export const AGENT_LABEL = 'Claude Code';
/** Claude Code names a project folder after its cwd with every non-alphanumeric char replaced by '-'. */
export function encodeProjectDir(path) {
    return path.replace(/[^a-zA-Z0-9]/g, '-');
}
/**
 * Sessions that may concern `repoRoot`: those started inside it, plus those
 * started in an ancestor folder whose transcript mentions the repo path.
 */
export function findCandidates(repoRoot, projectRoots) {
    // Both spellings of the root: as given, and as the file system spells it
    // (Windows short names, case); Claude Code names the folder after its own cwd.
    const encs = [...new Set([repoRoot, canonicalPath(repoRoot)].map((p) => foldPath(encodeProjectDir(p))))];
    const out = [];
    for (const root of projectRoots) {
        let dirs;
        try {
            dirs = readdirSync(root);
        }
        catch {
            continue;
        }
        for (const d of dirs) {
            const fd = foldPath(d);
            const inside = encs.some((enc) => fd === enc || fd.startsWith(enc + '-'));
            const ancestor = !inside && encs.some((enc) => enc.startsWith(fd + '-'));
            if (!inside && !ancestor)
                continue;
            const dir = join(root, d);
            let files;
            try {
                files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
            }
            catch {
                continue;
            }
            for (const f of files) {
                const p = join(dir, f);
                if (ancestor && !fileMentions(p, repoRoot))
                    continue;
                out.push({ id: basename(f, '.jsonl'), agent: AGENT_ID, transcriptPath: p, mtimeMs: statSync(p).mtimeMs });
            }
        }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
function fileMentions(path, needle) {
    try {
        const text = readFileSync(path, 'utf8');
        if (textMentions(text, needle + '/'))
            return true;
        // Windows paths sit in the JSON with escaped backslashes (C:\\Users\\…).
        if (needle.includes('\\') && textMentions(text, needle.replace(/\\/g, '\\\\') + '\\\\'))
            return true;
        const subDir = join(path.slice(0, -'.jsonl'.length), 'subagents');
        if (existsSync(subDir)) {
            for (const f of readdirSync(subDir)) {
                if (f.endsWith('.jsonl') && textMentions(readFileSync(join(subDir, f), 'utf8'), needle + '/'))
                    return true;
            }
        }
    }
    catch {
        /* unreadable: skip */
    }
    return false;
}
const IGNORED_SLASH = new Set(['/clear', '/compact', '/model', '/config', '/help', '/exit', '/cost', '/status', '/resume', '/login', '/logout', '/memory', '/permissions', '/doctor', '/context', '/usage', '/effort', '/fast', '/theme', '/vim', '/rewind', '/plugin', '/mcp', '/agents', '/hooks', '/ide', '/statusline', '/bashes', '/todos', '/release-notes', '/export', '/add-dir']);
export function parseSession(transcriptPath, opts = {}) {
    const st = {
        seq: 0,
        turns: [],
        ops: [],
        commands: [],
        steps: [],
        pending: new Map(),
        warnings: new Set(),
        cwd: '',
        title: null,
        firstTs: null,
        lastTs: null,
        closing: new Map(),
    };
    readRecords(transcriptPath, st, false);
    const subDir = join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents');
    if (existsSync(subDir)) {
        for (const f of readdirSync(subDir).sort()) {
            if (f.endsWith('.jsonl'))
                readRecords(join(subDir, f), st, true);
        }
    }
    // Sub-agent records were read after the main file: re-assign their turn by time.
    const turnStarts = st.turns.map((t) => t.timestamp);
    const turnAt = (ts) => {
        let idx = 1;
        for (let i = 0; i < turnStarts.length; i++)
            if (turnStarts[i] <= ts)
                idx = i + 1;
        return idx;
    };
    for (const list of [st.ops, st.commands, st.steps]) {
        for (const x of list)
            if (x.sidechain)
                x.turnIndex = turnAt(x.timestamp);
    }
    const byTime = (a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.seq - b.seq);
    st.ops.sort(byTime);
    st.commands.sort(byTime);
    st.steps.sort(byTime);
    for (const t of st.turns) {
        const closing = st.closing.get(t.index);
        t.reply = closing && closing.length ? closing.join('\n\n').trim() : t.reply;
    }
    const id = basename(transcriptPath, '.jsonl');
    if (st.pending.size > 0)
        st.warnings.add(`${st.pending.size} 个工具调用没有结果记录（会话可能仍在进行或被中断）`);
    return {
        id,
        agent: AGENT_ID,
        agentLabel: AGENT_LABEL,
        transcriptPath,
        cwd: st.cwd,
        title: st.title,
        startedAt: st.firstTs ?? new Date(statSync(transcriptPath).mtimeMs).toISOString(),
        endedAt: st.lastTs ?? new Date(statSync(transcriptPath).mtimeMs).toISOString(),
        resumeCommand: opts.resumeCommand ? `cd ${shellQuote(st.cwd || '.')} && ${opts.resumeCommand} --resume ${id}` : null,
        turns: st.turns,
        ops: st.ops,
        commands: st.commands,
        steps: st.steps,
        warnings: [...st.warnings],
    };
}
function readRecords(path, st, sidechainFile) {
    let text;
    try {
        text = readFileSync(path, 'utf8');
    }
    catch (e) {
        st.warnings.add(`无法读取 ${path}：${e.message}`);
        return;
    }
    let bad = 0;
    for (const line of text.split('\n')) {
        if (!line.trim())
            continue;
        let rec;
        try {
            rec = JSON.parse(line);
        }
        catch {
            bad++;
            continue;
        }
        handleRecord(rec, st, sidechainFile);
    }
    if (bad)
        st.warnings.add(`${basename(path)} 有 ${bad} 行无法解析，已跳过`);
}
function handleRecord(rec, st, sidechainFile) {
    const type = rec.type;
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    const sidechain = sidechainFile || rec.isSidechain === true;
    if (type === 'ai-title' && typeof rec.aiTitle === 'string')
        st.title = rec.aiTitle;
    if (type === 'summary' && typeof rec.summary === 'string' && !st.title)
        st.title = rec.summary;
    if (!sidechain && typeof rec.cwd === 'string' && !st.cwd)
        st.cwd = rec.cwd;
    if (ts && (type === 'user' || type === 'assistant')) {
        if (!st.firstTs || ts < st.firstTs)
            st.firstTs = ts;
        if (!st.lastTs || ts > st.lastTs)
            st.lastTs = ts;
    }
    const message = rec.message;
    if (!message || (type !== 'user' && type !== 'assistant'))
        return;
    const content = message.content;
    const turnIndex = Math.max(1, st.turns.length);
    if (type === 'user') {
        if (Array.isArray(content) && content.some((b) => isObj(b) && b.type === 'tool_result')) {
            for (const b of content)
                if (isObj(b) && b.type === 'tool_result')
                    handleToolResult(b, rec, st);
            return;
        }
        if (sidechain || rec.isMeta === true || rec.isCompactSummary === true)
            return;
        const prompt = extractPrompt(content);
        if (prompt === null)
            return;
        const images = promptImages(content);
        st.turns.push({ index: st.turns.length + 1, prompt, timestamp: ts ?? st.lastTs ?? '', reply: null, ...(images.length ? { images } : {}) });
        return;
    }
    // assistant
    if (!Array.isArray(content))
        return;
    for (const b of content) {
        if (!isObj(b))
            continue;
        if (b.type === 'text' && typeof b.text === 'string' && !sidechain) {
            const list = st.closing.get(turnIndex) ?? [];
            list.push(b.text);
            st.closing.set(turnIndex, list);
            const text = b.text.trim();
            if (text)
                st.steps.push({ seq: st.seq++, timestamp: ts ?? '', turnIndex, tool: '__text', label: text.replace(/\s+/g, ' ').slice(0, 120), toolUseId: '', isError: false, sidechain, result: clipResult(text, 1500) });
        }
        else if (b.type === 'tool_use' && typeof b.id === 'string') {
            const name = String(b.name ?? 'tool');
            const input = (isObj(b.input) ? b.input : {});
            const step = {
                seq: st.seq++,
                timestamp: ts ?? '',
                turnIndex,
                tool: name,
                label: stepLabel(name, input, st.cwd),
                toolUseId: b.id,
                isError: false,
                sidechain,
                result: '',
            };
            st.steps.push(step);
            st.pending.set(b.id, { name, input, timestamp: ts ?? '', turnIndex, sidechain, step });
            if (!sidechain)
                st.closing.set(turnIndex, []);
        }
    }
}
function handleToolResult(block, rec, st) {
    const id = block.tool_use_id;
    if (typeof id !== 'string')
        return;
    const p = st.pending.get(id);
    if (!p)
        return;
    st.pending.delete(id);
    const isError = block.is_error === true;
    p.step.isError = isError;
    const full = resultText(block.content);
    p.step.result = clipResult(full, p.name === 'Task' || p.name === 'Agent' ? 2000 : 900);
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : p.timestamp;
    const tur = isObj(rec.toolUseResult) ? rec.toolUseResult : null;
    if (p.name === 'WebSearch' && !isError) {
        const links = searchLinks(tur, full);
        if (links.length)
            p.step.links = links;
    }
    const userModified = tur?.userModified === true;
    const base = { timestamp: ts, turnIndex: p.turnIndex, tool: p.name, userModified, sidechain: p.sidechain, toolUseId: id };
    switch (p.name) {
        case 'Edit': {
            if (isError)
                return;
            const absPath = str(tur?.filePath) ?? str(p.input.file_path);
            const oldString = str(tur?.oldString) ?? str(p.input.old_string);
            const newString = str(tur?.newString) ?? str(p.input.new_string);
            if (!absPath || oldString === null || newString === null)
                return;
            const replaceAll = (tur?.replaceAll ?? p.input.replace_all) === true;
            st.ops.push({
                ...base,
                seq: st.seq++,
                absPath: abs(absPath, st.cwd),
                change: { kind: 'replace', before: str(tur?.originalFile), edits: [{ oldString, newString, replaceAll }] },
                command: null,
            });
            return;
        }
        case 'MultiEdit': {
            if (isError)
                return;
            const absPath = str(tur?.filePath) ?? str(p.input.file_path);
            const editsIn = (Array.isArray(tur?.edits) ? tur?.edits : p.input.edits);
            if (!absPath || !Array.isArray(editsIn))
                return;
            const edits = editsIn.filter(isObj).map((e) => ({
                oldString: String(e.old_string ?? e.oldString ?? ''),
                newString: String(e.new_string ?? e.newString ?? ''),
                replaceAll: (e.replace_all ?? e.replaceAll) === true,
            }));
            st.ops.push({
                ...base,
                seq: st.seq++,
                absPath: abs(absPath, st.cwd),
                change: { kind: 'replace', before: str(tur?.originalFileContents) ?? str(tur?.originalFile), edits },
                command: null,
            });
            return;
        }
        case 'Write': {
            if (isError)
                return;
            const absPath = str(tur?.filePath) ?? str(p.input.file_path);
            const after = str(tur?.content) ?? str(p.input.content);
            if (!absPath || after === null)
                return;
            const before = tur?.type === 'create' ? null : (str(tur?.originalFile) ?? undefined);
            st.ops.push({
                ...base,
                seq: st.seq++,
                absPath: abs(absPath, st.cwd),
                change: before === undefined ? { kind: 'content', after } : { kind: 'content', before, after },
                command: null,
            });
            return;
        }
        case 'NotebookEdit': {
            if (!isError)
                st.warnings.add('Notebook（.ipynb）编辑暂不支持逐行归因');
            return;
        }
        case 'Bash': {
            const command = str(p.input.command) ?? '';
            const interrupted = tur?.interrupted === true;
            const stdout = str(tur?.stdout) ?? '';
            const stderr = str(tur?.stderr) ?? '';
            const output = stdout || stderr ? [stdout, stderr].filter(Boolean).join('\n') : resultText(block.content);
            st.commands.push({
                seq: st.seq++,
                timestamp: ts,
                turnIndex: p.turnIndex,
                command,
                description: str(p.input.description),
                isError: interrupted ? null : isError,
                interrupted,
                output,
                sidechain: p.sidechain,
                toolUseId: id,
            });
            const bd = isObj(tur?.bashEditDiff) ? tur?.bashEditDiff : null;
            if (bd) {
                if (bd.moreFiles || bd.unavailable)
                    st.warnings.add('部分 Bash 命令没有记录逐行改动，相关行会按命令推断或标为来源未知');
                const files = Array.isArray(bd.files) ? bd.files : [];
                for (const f of files) {
                    if (!isObj(f) || typeof f.filePath !== 'string')
                        continue;
                    const hunks = (Array.isArray(f.hunks) ? f.hunks : []).filter(isObj).map(toHunk).filter((h) => h !== null);
                    st.ops.push({
                        ...base,
                        seq: st.seq++,
                        absPath: abs(f.filePath, st.cwd),
                        change: { kind: 'hunks', hunks, created: f.created === true, deleted: f.deleted === true },
                        command,
                    });
                }
            }
            return;
        }
        default:
            return;
    }
}
function toHunk(h) {
    const n = (v) => (typeof v === 'number' ? v : NaN);
    const hunk = { oldStart: n(h.oldStart), oldLines: n(h.oldLines), newStart: n(h.newStart), newLines: n(h.newLines), lines: Array.isArray(h.lines) ? h.lines.map(String) : [] };
    return Number.isNaN(hunk.oldStart) || Number.isNaN(hunk.newStart) ? null : hunk;
}
/** Images pasted into a user message, saved as files. */
function promptImages(content) {
    if (!Array.isArray(content))
        return [];
    const out = [];
    for (const b of content) {
        if (!isObj(b) || b.type !== 'image' || !isObj(b.source))
            continue;
        const src = b.source;
        const p = src.type === 'base64' ? saveImage(src.media_type, src.data) : null;
        if (p && !out.includes(p))
            out.push(p);
    }
    return out;
}
function extractPrompt(content) {
    let text;
    let hasImage = false;
    if (typeof content === 'string')
        text = content;
    else if (Array.isArray(content)) {
        const parts = [];
        for (const b of content) {
            if (!isObj(b))
                continue;
            if (b.type === 'text' && typeof b.text === 'string')
                parts.push(b.text);
            if (b.type === 'image')
                hasImage = true;
        }
        text = parts.join('\n');
    }
    else
        return null;
    text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (!text && !hasImage)
        return null;
    if (/^\[Request interrupted/.test(text))
        return null;
    if (text.startsWith('<local-command') || text.startsWith('<bash-input>') || text.startsWith('<bash-stdout>') || text.startsWith('<bash-stderr>'))
        return null;
    if (text.startsWith('This session is being continued from a previous conversation'))
        return null;
    // Messages the harness injects on the user's behalf (background task results, other agents).
    if (/^<(task-notification|cross-session-message|teammate-message|agent-message|user-prompt-submit-hook)\b/.test(text))
        return null;
    if (/^Caveat: The messages below were generated by the user while running local commands/.test(text))
        return null;
    const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
    if (cmd) {
        const name = (cmd[1] ?? '').trim();
        if (IGNORED_SLASH.has(name))
            return null;
        const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
        text = `${name}${args ? ' ' + args : ''}`;
    }
    return hasImage ? `${text}${text ? ' ' : ''}[图片]` : text;
}
/** Head and tail of a long text, so both the start and the verdict at the end survive. */
export function clipResult(text, max) {
    const t = text.replace(/\r\n/g, '\n').trim();
    if (t.length <= max)
        return t;
    const head = Math.floor(max * 0.65);
    return `${t.slice(0, head)}\n…（省略 ${t.length - max} 字）…\n${t.slice(t.length - (max - head))}`;
}
function stepLabel(tool, input, cwd) {
    const rel = (p) => {
        if (typeof p !== 'string')
            return '';
        const r = cwd && isAbsolute(p) ? relative(cwd, p) : p;
        return r.startsWith('..') ? p : r;
    };
    const one = (s, max = 140) => {
        const t = String(s ?? '').split('\n')[0] ?? '';
        return t.length > max ? t.slice(0, max - 1) + '…' : t;
    };
    switch (tool) {
        case 'Read':
        case 'Edit':
        case 'Write':
        case 'MultiEdit':
        case 'NotebookEdit':
            return rel(input.file_path ?? input.notebook_path);
        case 'Bash':
            return one(input.command);
        case 'Grep':
        case 'Glob':
            return one(input.pattern);
        case 'WebFetch':
            return one(input.url);
        case 'WebSearch':
            return one(input.query);
        case 'Task':
        case 'Agent':
            return one(input.description ?? input.subagent_type);
        case 'TodoWrite':
            return Array.isArray(input.todos) ? `待办 ${input.todos.length} 项` : '待办';
        default: {
            const first = Object.values(input).find((v) => typeof v === 'string');
            return one(first ?? '');
        }
    }
}
function resultText(content) {
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content))
        return content.filter(isObj).map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n');
    return '';
}
function abs(p, cwd) {
    return isAbsolute(p) ? resolve(p) : resolve(cwd || '.', p);
}
function str(v) {
    return typeof v === 'string' ? v : null;
}
function isObj(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function shellQuote(s) {
    return /^[A-Za-z0-9_\-./:@%+=]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
