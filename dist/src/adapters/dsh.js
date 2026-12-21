/**
 * DeepSeek Harness (dsh) sessions: $DSH_HOME/sessions (default ~/.dsh/sessions)
 *   --<cwd with / \ : turned into ->--/<session id>/session.v<N>.jsonl[.zstd]
 * Older generations stay next to the newest; only the newest is read.
 * Compressed logs are concatenated zstd frames (a log being written may end
 * in a torn frame: the complete part is read). Line 1 is the header
 *   {"type":"session","version":N,"id","createdAt","cwd"?,…}
 * then one event per line: {type, seq, time, data}, with types such as
 * user/message, assistant/message, tool/call, tool/result.
 *
 * Built from the format described in deepseek-ai/deepseek-harness
 * (packages/session/session-persistence-jsonl); fields are read defensively.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import * as zlib from 'node:zlib';
import { clipResult } from './claude-code.js';
import { COMMAND_OUTPUT_MAX, SessionBuilder, STEP_RESULT_MAX, commandText, isObj, oneLine, parseAgentPatch, parseJsonSafe, patchInCommand, relLabel, str } from './common.js';
export const AGENT_ID = 'dsh';
export const AGENT_LABEL = 'DeepSeek Harness';
const LOG_FILE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
export function dshSessionRoots() {
    const homes = (process.env.DSH_HOME ? process.env.DSH_HOME.split(',') : [join(homedir(), '.dsh')]).map((h) => h.trim()).filter(Boolean);
    return homes.map((h) => join(h, 'sessions')).filter((r) => existsSync(r));
}
export function isDshLog(path) {
    return LOG_FILE.test(basename(path));
}
/** The newest generation in a session folder. */
export function newestLog(dir) {
    let best = null;
    let names = [];
    try {
        names = readdirSync(dir);
    }
    catch {
        return null;
    }
    for (const n of names) {
        const m = n.match(LOG_FILE);
        if (!m)
            continue;
        const v = m[1] ? Number(m[1]) : 0;
        if (!best || v > best.v || (v === best.v && n.endsWith('.zstd')))
            best = { v, name: n };
    }
    return best ? join(dir, best.name) : null;
}
export function listDsh(sinceMs) {
    const out = [];
    for (const root of dshSessionRoots()) {
        let projects = [];
        try {
            projects = readdirSync(root);
        }
        catch {
            continue;
        }
        for (const pd of projects) {
            let ids = [];
            try {
                ids = readdirSync(join(root, pd));
            }
            catch {
                continue;
            }
            for (const id of ids) {
                const log = newestLog(join(root, pd, id));
                if (!log)
                    continue;
                try {
                    const st = statSync(log);
                    if (st.mtimeMs >= sinceMs)
                        out.push({ path: log, mtimeMs: st.mtimeMs });
                }
                catch {
                    /* vanished */
                }
            }
        }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
/**
 * Byte ranges of the complete zstd frames in a buffer (skippable frames
 * dropped, a torn last frame left out). Node decodes one frame per call.
 */
export function zstdFrames(buf) {
    const out = [];
    let i = 0;
    while (i + 4 <= buf.length) {
        const magic = buf.readUInt32LE(i);
        if ((magic & 0xfffffff0) === 0x184d2a50) {
            if (i + 8 > buf.length)
                break;
            i += 8 + buf.readUInt32LE(i + 4);
            continue;
        }
        if (magic !== 0xfd2fb528)
            break;
        let p = i + 4;
        if (p >= buf.length)
            break;
        const fhd = buf[p];
        p++;
        const fcsFlag = fhd >> 6;
        const single = (fhd >> 5) & 1;
        const checksum = (fhd >> 2) & 1;
        const dictFlag = fhd & 3;
        if (!single)
            p++;
        p += [0, 1, 2, 4][dictFlag];
        p += fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
        let last = false;
        while (!last) {
            if (p + 3 > buf.length)
                return out;
            const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
            last = (h & 1) === 1;
            const type = (h >> 1) & 3;
            const size = h >>> 3;
            p += 3 + (type === 1 ? 1 : size);
        }
        if (checksum)
            p += 4;
        if (p > buf.length)
            break;
        out.push(buf.subarray(i, p));
        i = p;
    }
    return out;
}
/** Text of a log: raw lines, or every complete zstd frame decoded in order. */
export function readDshLog(path) {
    const buf = readFileSync(path);
    if (!path.endsWith('.zstd'))
        return buf.toString('utf8');
    const zstd = zlib.zstdDecompressSync;
    if (!zstd)
        throw new Error('读取压缩的 DeepSeek Harness 会话需要 Node 22.15 或更新版本');
    const parts = [];
    for (const f of zstdFrames(buf)) {
        try {
            parts.push(zstd(f).toString('utf8'));
        }
        catch {
            break;
        }
    }
    if (!parts.length && buf.length)
        throw new Error('压缩的会话文件读不出来');
    return parts.join('');
}
/** cwd from the header line; else decoded from the project folder name. */
export function dshCwd(path) {
    try {
        const first = readDshLog(path).split('\n', 1)[0] ?? '';
        const h = JSON.parse(first);
        if (h.type === 'session' && typeof h.cwd === 'string' && h.cwd)
            return h.cwd;
    }
    catch {
        /* fall back to the folder name */
    }
    return decodeProjectFolder(basename(dirname(dirname(path))));
}
/**
 * `--Users-me-my-proj--` back to a path. Lossy ('-' was '/' or a real '-'),
 * so walk the disk: at each step take the longest run of parts that exists.
 */
export function decodeProjectFolder(folder) {
    const m = folder.match(/^--(.*)--$/);
    if (!m || !m[1] || m[1] === 'root')
        return null;
    if (/~[0-9A-F]{4}/.test(m[1]))
        return null;
    const parts = m[1].split('-').filter((x) => x !== '');
    const win = /^[A-Za-z]$/.test(parts[0] ?? '') && process.platform === 'win32';
    let cur = win ? `${parts.shift()}:\\` : sep;
    while (parts.length) {
        let took = 0;
        for (let k = parts.length; k >= 1; k--) {
            const cand = join(cur, parts.slice(0, k).join('-'));
            if (existsSync(cand)) {
                cur = cand;
                took = k;
                break;
            }
        }
        if (!took)
            return null;
        parts.splice(0, took);
    }
    return cur;
}
function textOf(content, kinds = ['text']) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .filter(isObj)
        .filter((c) => kinds.includes(String(c.type)))
        .map((c) => str(c.text) ?? '')
        .join('\n');
}
export function parseDsh(path) {
    const lines = readDshLog(path).split('\n');
    let header = {};
    try {
        header = JSON.parse(lines[0] ?? '{}');
    }
    catch {
        /* no header */
    }
    const cwd = str(header.cwd) ?? dshCwd(path) ?? '';
    const id = str(header.id) ?? basename(dirname(path));
    const b = new SessionBuilder({ id, agent: AGENT_ID, agentLabel: AGENT_LABEL, transcriptPath: path, cwd, title: null, resumeCommand: null });
    const pending = new Map();
    const seenCalls = new Set();
    const onCall = (callId, name, rawArgs, ts) => {
        if (!callId || seenCalls.has(callId))
            return;
        seenCalls.add(callId);
        const args = parseJsonSafe(rawArgs);
        const n = name.toLowerCase();
        const filePath = str(args.path) ?? str(args.file_path) ?? str(args.filePath) ?? str(args.file);
        const patch = str(args.patch) ?? str(args.input) ?? (typeof args.diff === 'string' ? args.diff : null);
        if (/bash|shell|exec|command|terminal|run/.test(n) && (args.command !== undefined || args.cmd !== undefined)) {
            const cmd = commandText(args.command ?? args.cmd);
            const inline = patchInCommand(cmd);
            if (inline)
                for (const f of parseAgentPatch(inline))
                    b.op(name, f.path, f.change, callId, ts, cmd);
            pending.set(callId, { step: b.step('Bash', oneLine(cmd), callId, ts), cmd: inline ? null : b.command(cmd, callId, ts) });
            return;
        }
        if (patch && patch.includes('*** Begin Patch')) {
            const files = parseAgentPatch(patch);
            for (const f of files)
                b.op(name, f.path, f.change, callId, ts);
            pending.set(callId, { step: b.step('Edit', files.map((f) => relLabel(f.path, cwd)).join('、'), callId, ts), cmd: null });
            return;
        }
        if (filePath && /write|create|save/.test(n) && typeof (args.content ?? args.text) === 'string') {
            b.op(name, filePath, { kind: 'content', after: String(args.content ?? args.text) }, callId, ts);
            pending.set(callId, { step: b.step('Write', relLabel(filePath, cwd), callId, ts), cmd: null });
            return;
        }
        const oldS = str(args.old_string) ?? str(args.oldString) ?? str(args.old_str) ?? str(args.oldText) ?? str(args.search);
        const newS = str(args.new_string) ?? str(args.newString) ?? str(args.new_str) ?? str(args.newText) ?? str(args.replace);
        if (filePath && oldS !== null && newS !== null) {
            b.op(name, filePath, { kind: 'replace', before: null, edits: [{ oldString: oldS, newString: newS, replaceAll: args.replace_all === true || args.replaceAll === true }] }, callId, ts);
            pending.set(callId, { step: b.step('Edit', relLabel(filePath, cwd), callId, ts), cmd: null });
            return;
        }
        const tool = /search/.test(n) && /web|internet|online/.test(n + JSON.stringify(args).slice(0, 80)) ? 'WebSearch' : /fetch|open_url|browse|web_fetch/.test(n) ? 'WebFetch' : /read|view|cat|list|ls|glob|grep|find|search/.test(n) ? 'Read' : name;
        pending.set(callId, { step: b.step(tool, filePath ? relLabel(filePath, cwd) : oneLine(Object.values(args).find((v) => typeof v === 'string') ?? name), callId, ts), cmd: null });
    };
    for (const line of lines.slice(1)) {
        if (!line.trim())
            continue;
        let ev;
        try {
            ev = JSON.parse(line);
        }
        catch {
            continue;
        }
        const type = str(ev.type) ?? '';
        const ts = typeof ev.time === 'number' ? new Date(ev.time).toISOString() : str(ev.time);
        const data = isObj(ev.data) ? ev.data : ev;
        const msg = isObj(data.message) ? data.message : data;
        if (type === 'user/message') {
            const source = isObj(msg.source) ? str(msg.source.kind) : null;
            if (source && source !== 'user' && source !== 'prompt')
                continue;
            b.startTurn(textOf(msg.content), ts);
        }
        else if (type === 'assistant/message') {
            b.say(textOf(msg.content), ts);
            if (Array.isArray(msg.content))
                for (const c of msg.content.filter(isObj))
                    if (c.type === 'tool-call' || c.type === 'tool_call')
                        onCall(str(c.id) ?? str(c.callId) ?? '', str(c.name) ?? 'tool', c.arguments ?? c.input, ts);
        }
        else if (type === 'tool/call') {
            onCall(str(data.callId) ?? str(data.id) ?? '', str(data.name) ?? 'tool', data.arguments, ts);
        }
        else if (type === 'tool/result') {
            const callId = str(isObj(msg.source) ? msg.source.callId : null) ?? str(msg.toolCallId) ?? str(data.callId) ?? '';
            const hit = pending.get(callId);
            if (!hit)
                continue;
            const out = textOf(msg.content);
            const failed = msg.isError === true || isObj(data.error);
            const errText = isObj(data.error) ? `${str(data.error.name) ?? ''} ${str(data.error.reason) ?? str(data.error.code) ?? ''}`.trim() : '';
            if (hit.step) {
                hit.step.result = clipResult(out || errText, STEP_RESULT_MAX);
                hit.step.isError = failed;
            }
            if (hit.cmd) {
                hit.cmd.output = clipResult(out || errText, COMMAND_OUTPUT_MAX);
                hit.cmd.isError = failed;
            }
            pending.delete(callId);
        }
    }
    if (!cwd)
        b.warn('会话记录里没有工作目录');
    return b.done();
}
