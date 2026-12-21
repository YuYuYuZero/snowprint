/**
 * OpenAI Codex CLI sessions: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl
 * (CODEX_HOME defaults to ~/.codex). One JSON record per line:
 *   {timestamp, type: 'session_meta' | 'turn_context' | 'response_item' | 'event_msg', payload}
 * The user's own words come as event_msg/user_message; response_item carries
 * the model's messages, tool calls (shell, apply_patch, MCP…) and their outputs.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { clipResult } from './claude-code.js';
import { COMMAND_OUTPUT_MAX, SessionBuilder, STEP_RESULT_MAX, commandText, isObj, oneLine, parseAgentPatch, parseJsonSafe, patchInCommand, relLabel, str } from './common.js';
export const AGENT_ID = 'codex';
export const AGENT_LABEL = 'Codex';
export function codexSessionRoot() {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex');
    const root = join(home, 'sessions');
    return existsSync(root) ? root : null;
}
export function isCodexTranscript(path) {
    return /rollout-[^/\\]*\.jsonl$/.test(path);
}
export function listCodex(sinceMs) {
    const root = codexSessionRoot();
    if (!root)
        return [];
    const out = [];
    const walk = (dir, depth) => {
        let names = [];
        try {
            names = readdirSync(dir);
        }
        catch {
            return;
        }
        for (const n of names) {
            const p = join(dir, n);
            if (depth < 3 && /^\d+$/.test(n))
                walk(p, depth + 1);
            else if (isCodexTranscript(n)) {
                try {
                    const st = statSync(p);
                    if (st.mtimeMs >= sinceMs)
                        out.push({ path: p, mtimeMs: st.mtimeMs });
                }
                catch {
                    /* vanished */
                }
            }
        }
    };
    walk(root, 0);
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
/** cwd from the session_meta line at the top of the file. */
export function codexCwd(path) {
    let fd = null;
    try {
        fd = openSync(path, 'r');
        const buf = Buffer.alloc(64 * 1024);
        const n = readSync(fd, buf, 0, buf.length, 0);
        for (const line of buf.subarray(0, n).toString('utf8').split('\n').slice(0, 5)) {
            try {
                const r = JSON.parse(line);
                if ((r.type === 'session_meta' || r.type === 'turn_context') && r.payload?.cwd)
                    return r.payload.cwd;
            }
            catch {
                /* partial line */
            }
        }
        const m = buf.subarray(0, n).toString('utf8').match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        return m ? JSON.parse(`"${m[1]}"`) : null;
    }
    catch {
        return null;
    }
    finally {
        if (fd !== null)
            closeSync(fd);
    }
}
const SHELL_TOOLS = /^(shell|shell_command|exec_command|container\.exec|local_shell|bash|run_command)$/;
const HIDDEN_USER = /^\s*<(environment_context|user_instructions|user_shell_command|turn_aborted)|^\s*# AGENTS\.md|^\s*<INSTRUCTIONS>/;
export function parseCodex(path, opts = {}) {
    const text = readFileSync(path, 'utf8');
    let cwd = '';
    let id = basename(path, '.jsonl');
    const records = [];
    for (const line of text.split('\n')) {
        if (!line.trim())
            continue;
        let r;
        try {
            r = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (!isObj(r))
            continue;
        // Older files put the item at the top level instead of under payload.
        const p = isObj(r.payload) ? r.payload : r;
        const type = str(r.type) ?? 'response_item';
        records.push({ ts: str(r.timestamp), type, p });
        if (type === 'session_meta') {
            cwd = str(p.cwd) ?? cwd;
            id = str(p.id) ?? id;
        }
        if (!cwd && type === 'turn_context')
            cwd = str(p.cwd) ?? '';
    }
    const b = new SessionBuilder({ id, agent: AGENT_ID, agentLabel: AGENT_LABEL, transcriptPath: path, cwd, title: null, resumeCommand: opts.resumeCommand ? `cd ${JSON.stringify(cwd)} && ${opts.resumeCommand} resume ${id}` : null });
    const hasUserEvents = records.some((r) => r.type === 'event_msg' && r.p.type === 'user_message');
    const pending = new Map();
    const addPatch = (patch, callId, ts, cmd) => {
        for (const f of parseAgentPatch(patch))
            b.op('apply_patch', f.path, f.change, callId, ts, cmd);
    };
    for (const { ts, type, p } of records) {
        if (type === 'turn_context' && str(p.cwd))
            b.s.cwd = b.s.cwd || str(p.cwd);
        if (type === 'event_msg') {
            if (p.type === 'user_message')
                b.startTurn(str(p.message) ?? '', ts);
            continue;
        }
        if (type !== 'response_item')
            continue;
        const kind = str(p.type);
        if (kind === 'message') {
            const parts = Array.isArray(p.content) ? p.content : [];
            const txt = parts.map((c) => (isObj(c) ? (str(c.text) ?? '') : '')).join('\n');
            if (p.role === 'user') {
                if (!hasUserEvents && !HIDDEN_USER.test(txt))
                    b.startTurn(txt, ts);
            }
            else if (p.role === 'assistant')
                b.say(txt, ts);
            continue;
        }
        if (kind === 'function_call' || kind === 'custom_tool_call' || kind === 'local_shell_call') {
            const name = str(p.name) ?? (kind === 'local_shell_call' ? 'local_shell' : 'tool');
            const callId = str(p.call_id) ?? str(p.id) ?? `call-${b.s.steps.length}`;
            const args = kind === 'custom_tool_call' ? { input: p.input } : kind === 'local_shell_call' ? (isObj(p.action) ? p.action : {}) : parseJsonSafe(p.arguments);
            if (name === 'apply_patch') {
                const patch = str(args.input) ?? str(args.patch) ?? '';
                addPatch(patch, callId, ts, null);
                const files = parseAgentPatch(patch).map((f) => relLabel(f.path, b.s.cwd));
                pending.set(callId, { step: b.step('Edit', files.join('、') || 'apply_patch', callId, ts), cmd: null });
                continue;
            }
            if (SHELL_TOOLS.test(name)) {
                const cmd = commandText(args.command ?? args.cmd ?? args.script);
                const patch = patchInCommand(cmd);
                if (patch)
                    addPatch(patch, callId, ts, cmd);
                pending.set(callId, { step: b.step(patch ? 'Edit' : 'Bash', oneLine(patch ? parseAgentPatch(patch).map((f) => relLabel(f.path, b.s.cwd)).join('、') : cmd), callId, ts), cmd: patch ? null : b.command(cmd, callId, ts) });
                continue;
            }
            const label = oneLine(Object.values(args).find((v) => typeof v === 'string') ?? name);
            const tool = /search/i.test(name) ? 'WebSearch' : /fetch|open|browse/i.test(name) ? 'WebFetch' : name.includes('__') || name.startsWith('mcp') ? `mcp__${name}` : name;
            pending.set(callId, { step: b.step(tool, label, callId, ts), cmd: null });
            continue;
        }
        if (kind === 'web_search_call') {
            const action = isObj(p.action) ? p.action : {};
            b.step('WebSearch', oneLine(action.query ?? action.url ?? '网页搜索'), str(p.id) ?? `ws-${b.s.steps.length}`, ts);
            continue;
        }
        if (kind === 'function_call_output' || kind === 'custom_tool_call_output' || kind === 'local_shell_call_output') {
            const callId = str(p.call_id) ?? '';
            const hit = pending.get(callId);
            if (!hit)
                continue;
            const { output, exitCode } = readOutput(p.output);
            const failed = exitCode !== null ? exitCode !== 0 : /^(error|failed)\b/i.test(output.trim());
            if (hit.step) {
                hit.step.result = clipResult(output, STEP_RESULT_MAX);
                hit.step.isError = failed;
            }
            if (hit.cmd) {
                hit.cmd.output = clipResult(output, COMMAND_OUTPUT_MAX);
                hit.cmd.isError = exitCode === null ? null : exitCode !== 0;
            }
            pending.delete(callId);
        }
    }
    if (!b.s.cwd)
        b.warn('会话记录里没有工作目录');
    return b.done();
}
/** Tool output in its several shapes: plain text, {output, metadata:{exit_code}}, or "Exit code: N … Output: …". */
function readOutput(o) {
    let text = '';
    if (typeof o === 'string')
        text = o;
    else if (isObj(o))
        text = str(o.output) ?? str(o.content) ?? JSON.stringify(o);
    else if (Array.isArray(o))
        text = o.map((c) => (isObj(c) ? (str(c.text) ?? '') : String(c))).join('\n');
    const j = parseJsonSafe(text);
    if (typeof j.output === 'string') {
        const code = isObj(j.metadata) && typeof j.metadata.exit_code === 'number' ? j.metadata.exit_code : null;
        return { output: j.output, exitCode: code };
    }
    const m = text.match(/^(?:Exit code|Process exited with code):?\s*(-?\d+)/m);
    const body = text.match(/\nOutput:\n([\s\S]*)$/);
    return { output: body ? body[1] : text, exitCode: m ? Number(m[1]) : null };
}
