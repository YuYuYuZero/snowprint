/**
 * Every place sessions come from, behind one interface: Claude Code, Codex,
 * DeepSeek Harness, and chat-app imports. The observer watches their roots,
 * lists recent sessions, and parses whichever one changed.
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { claudeProjectRoots } from '../config.js';
import { canonicalPath, foldPath, isInside } from '../paths.js';
import { importsRoot, isChatFile, parseChat } from './chat.js';
import { parseSession } from './claude-code.js';
import { codexCwd, codexSessionRoot, isCodexTranscript, listCodex, parseCodex } from './codex.js';
import { dshCwd, dshSessionRoots, isDshLog, listDsh, newestLog, parseDsh } from './dsh.js';
function readClaudeCwd(path) {
    let fd = null;
    try {
        fd = openSync(path, 'r');
        const buf = Buffer.alloc(256 * 1024);
        const n = readSync(fd, buf, 0, buf.length, 0);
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
const claude = {
    agent: 'claude-code',
    label: 'Claude Code',
    roots: (config) => claudeProjectRoots(config),
    sessionFile(root, rel) {
        if (!rel.endsWith('.jsonl'))
            return null;
        const parts = rel.split(/[\\/]/);
        // Sub-agent transcripts live in <project>/<sessionId>/subagents/; they belong to the parent session.
        const sub = parts.indexOf('subagents');
        if (sub >= 2)
            return join(root, parts[0], `${parts[sub - 1]}.jsonl`);
        return parts.length === 2 ? join(root, rel) : null;
    },
    list(config, since) {
        const out = [];
        for (const root of claudeProjectRoots(config)) {
            let dirs = [];
            try {
                dirs = readdirSync(root);
            }
            catch {
                continue;
            }
            for (const d of dirs) {
                let files = [];
                try {
                    files = readdirSync(join(root, d)).filter((f) => f.endsWith('.jsonl'));
                }
                catch {
                    continue;
                }
                for (const f of files) {
                    const p = join(root, d, f);
                    try {
                        const st = statSync(p);
                        if (st.mtimeMs >= since)
                            out.push({ path: p, mtimeMs: st.mtimeMs });
                    }
                    catch {
                        /* vanished */
                    }
                }
            }
        }
        return out;
    },
    owns: (path, config) => path.endsWith('.jsonl') && claudeProjectRoots(config).some((r) => isInside(path, r)),
    cwd: readClaudeCwd,
    id: (path) => basename(path, '.jsonl'),
    parse: (path, config) => parseSession(path, { resumeCommand: config.agents['claude-code'].command }),
};
const codex = {
    agent: 'codex',
    label: 'Codex',
    roots: () => {
        const r = codexSessionRoot();
        return r ? [r] : [];
    },
    sessionFile: (root, rel) => (isCodexTranscript(rel) ? join(root, rel) : null),
    list: (_c, since) => listCodex(since),
    owns: (path) => isCodexTranscript(path) && !!codexSessionRoot() && isInside(path, codexSessionRoot()),
    cwd: codexCwd,
    id: (path) => basename(path, '.jsonl').replace(/^rollout-/, 'codex-'),
    parse: (path) => parseCodex(path, { resumeCommand: 'codex' }),
};
const dsh = {
    agent: 'dsh',
    label: 'DeepSeek Harness',
    roots: () => dshSessionRoots(),
    sessionFile(root, rel) {
        if (!isDshLog(rel))
            return null;
        return newestLog(dirname(join(root, rel)));
    },
    list: (_c, since) => listDsh(since),
    owns: (path) => isDshLog(path) && dshSessionRoots().some((r) => isInside(path, r)),
    cwd: dshCwd,
    id: (path) => `dsh-${basename(dirname(path))}`,
    parse: (path) => parseDsh(path),
};
const chats = {
    agent: 'chat',
    label: '聊天应用导入',
    roots: () => {
        const r = importsRoot();
        try {
            mkdirSync(r, { recursive: true });
        }
        catch {
            return [];
        }
        return [r];
    },
    sessionFile: (root, rel) => (rel.endsWith('.json') && rel.split(/[\\/]/).length === 2 ? join(root, rel) : null),
    list(_c, since) {
        const root = importsRoot();
        const out = [];
        if (!existsSync(root))
            return out;
        for (const app of readdirSync(root)) {
            let files = [];
            try {
                files = readdirSync(join(root, app)).filter((f) => f.endsWith('.json'));
            }
            catch {
                continue;
            }
            for (const f of files) {
                const p = join(root, app, f);
                try {
                    const st = statSync(p);
                    if (st.mtimeMs >= since)
                        out.push({ path: p, mtimeMs: st.mtimeMs });
                }
                catch {
                    /* vanished */
                }
            }
        }
        return out;
    },
    owns: (path) => isChatFile(path),
    cwd: (path) => dirname(path),
    id: (path) => `chat-${basename(dirname(path))}-${basename(path, '.json')}`,
    parse: (path) => parseChat(path),
};
export const SOURCES = [claude, codex, dsh, chats];
export function sourceOf(path, config) {
    return SOURCES.find((s) => s.owns(path, config)) ?? null;
}
/** Parses any session; its id is the source's id for the file, so caches and outlines line up. */
export function parseAny(path, config) {
    const s = sourceOf(path, config) ?? claude;
    const raw = s.parse(path, config);
    raw.id = s.id(path);
    // Paths as the agent typed them (/tmp/x) vs. as the disk and git spell them (/private/tmp/x).
    if (raw.cwd && s !== chats) {
        const real = canonicalPath(raw.cwd);
        if (real !== raw.cwd) {
            for (const o of raw.ops)
                if (isInside(o.absPath, raw.cwd))
                    o.absPath = real + o.absPath.slice(raw.cwd.length);
            raw.cwd = real;
        }
    }
    return raw;
}
export function sessionId(path, config) {
    return (sourceOf(path, config) ?? claude).id(path);
}
export function sessionCwd(path, config) {
    return (sourceOf(path, config) ?? claude).cwd(path);
}
/** Recent sessions from every source, newest first. */
export function listAllSessions(config, sinceMs) {
    return SOURCES.flatMap((s) => s.list(config, sinceMs)).sort((a, b) => b.mtimeMs - a.mtimeMs);
}
/** Sessions from the non-Claude agents that ran inside `repoRoot` (Claude Code has its own finder). */
export function otherCandidates(repoRoot, config) {
    const out = [];
    const root = foldPath(canonicalPath(repoRoot));
    for (const s of [codex, dsh]) {
        for (const f of s.list(config, 0)) {
            const cwd = s.cwd(f.path);
            if (!cwd)
                continue;
            // Agents record the path as typed (/tmp/x); git reports the real one (/private/tmp/x).
            const c = foldPath(canonicalPath(cwd));
            if (c === root || c.startsWith(root + sep) || c.startsWith(root + '/'))
                out.push({ id: s.id(f.path), agent: s.agent, transcriptPath: f.path, mtimeMs: f.mtimeMs });
        }
    }
    return out;
}
