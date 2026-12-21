/**
 * Builds the Story: picks sessions, picks a base, reconciles, classifies
 * evidence, judges claims, groups hunks by intent and derives risks.
 * Everything here is deterministic; the LLM layer only adds to it.
 */
import { basename } from 'node:path';
import { findCandidates } from './adapters/claude-code.js';
import { otherCandidates, parseAny } from './adapters/sources.js';
import { claudeProjectRoots } from './config.js';
import { classifyCommand, extractClaims, judgeClaim, outputTail } from './evidence.js';
import { changedPaths, commitBefore, commitSubject, currentBranch, EMPTY_TREE, headSha, ignoredPaths, repoName, repoRoot, resolveRef } from './git.js';
import { PRODUCT } from './product.js';
import { dominantSource, mentionsFile, reconcile } from './reconcile.js';
import { findLinks, segmentFile } from './units.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { relative } from 'node:path';
import { canonicalPath, isInside, textMentions } from './paths.js';
export function requireRepo(path) {
    const root = repoRoot(path);
    if (!root)
        throw new Error(`${path} 不在 git 仓库里。${PRODUCT.nameZh} 需要用 git 对比改动前后的状态（可以先 git init）。`);
    return root;
}
/** Parses a session and rewrites its paths to the repo's on-disk spelling. */
function load(path, root, config) {
    const s = parseAny(path, config);
    for (const o of s.ops) {
        if (isInside(o.absPath, root))
            o.absPath = canonicalPath(o.absPath, root);
        else {
            // Recorded through a symlink (/tmp → /private/tmp): use the real path if that is in the repo.
            const real = canonicalPath(o.absPath);
            if (isInside(real, root))
                o.absPath = real;
        }
    }
    if (s.cwd && !isInside(s.cwd, root)) {
        const real = canonicalPath(s.cwd);
        if (isInside(real, root))
            s.cwd = real;
    }
    return s;
}
function opsInRepo(s, root) {
    return s.ops.filter((o) => isInside(o.absPath, root)).length;
}
const WRITE_SIGNAL = /(^|[^<0-9&])>{1,2}\s*[^&\s]|\btee\b|\b(cp|mv|rsync|sed\s+-i|perl\s+-[a-z]*i)\b|<</;
/** The session changed this repo: recorded edits, or shell writes run in/at it. */
function touchesRepo(s, root) {
    if (opsInRepo(s, root) > 0)
        return true;
    const here = !!s.cwd && isInside(s.cwd, root);
    return s.commands.some((c) => c.isError !== true && WRITE_SIGNAL.test(c.command) && (here || textMentions(c.command, root)));
}
export function listSessions(opts) {
    const root = requireRepo(opts.repoPath);
    const roots = claudeProjectRoots(opts.config, opts.extraClaudeDirs);
    const parsedById = new Map();
    return [...findCandidates(root, roots), ...otherCandidates(root, opts.config)]
        .map((c) => {
        const s = load(c.transcriptPath, root, opts.config);
        parsedById.set(s.id, s);
        return { id: s.id, agentLabel: s.agentLabel, title: s.title, startedAt: s.startedAt, endedAt: s.endedAt, turns: s.turns.length, opsInRepo: opsInRepo(s, root), transcriptPath: c.transcriptPath };
    })
        .filter((s) => s.opsInRepo > 0 || touchesRepo(parsedById.get(s.id), root))
        .sort((a, b) => (a.endedAt < b.endedAt ? 1 : -1));
}
export function buildStory(opts) {
    const log = opts.log ?? (() => { });
    const root = requireRepo(opts.repoPath);
    const warnings = [];
    const ccCommand = opts.config.agents['claude-code'].command;
    const roots = claudeProjectRoots(opts.config, opts.extraClaudeDirs);
    if (roots.length === 0)
        warnings.push('没有找到 Claude Code 的会话目录（可在配置里设置 agents.claude-code.configDirs）');
    // 1. Sessions
    const candidates = opts.transcripts ? [] : [...findCandidates(root, roots), ...otherCandidates(root, opts.config)].sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!opts.transcripts)
        log(`找到 ${candidates.length} 个可能相关的会话`);
    let sessions = [];
    if (opts.transcripts) {
        sessions = opts.transcripts.map((p) => load(p, root, opts.config));
    }
    else if (opts.sessionIds?.length) {
        for (const want of opts.sessionIds) {
            const hit = candidates.filter((c) => c.id.startsWith(want));
            if (hit.length === 0)
                throw new Error(`没有找到 id 以 ${want} 开头、且与本仓库相关的会话。用 \`${PRODUCT.cli} sessions\` 查看可选会话。`);
            if (hit.length > 1)
                throw new Error(`id 前缀 ${want} 对应多个会话：${hit.map((h) => h.id).join(', ')}`);
            sessions.push(load(hit[0].transcriptPath, root, opts.config));
        }
    }
    else {
        const want = Math.max(1, opts.last ?? 1);
        const parsed = candidates.map((c) => load(c.transcriptPath, root, opts.config)).filter((s) => touchesRepo(s, root));
        parsed.sort((a, b) => (a.endedAt < b.endedAt ? 1 : -1));
        sessions = parsed.slice(0, want);
    }
    sessions.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
    if (sessions.length === 0)
        warnings.push('没有找到改动过本仓库的 agent 会话，下面的改动都无法归因到具体请求');
    for (const s of sessions)
        for (const w of s.warnings)
            warnings.push(`会话 ${s.id.slice(0, 8)}：${w}`);
    // 2. Base
    let baseSha;
    let baseLabel;
    let baseRef;
    if (opts.base) {
        baseSha = resolveRef(root, opts.base);
        if (!baseSha)
            throw new Error(`无法解析 base：${opts.base}`);
        baseRef = opts.base;
        baseLabel = `${opts.base}（${baseSha.slice(0, 7)} ${commitSubject(root, baseSha)}）`;
    }
    else if (sessions.length > 0) {
        baseSha = commitBefore(root, sessions[0].startedAt);
        baseRef = baseSha ?? 'empty';
        baseLabel = baseSha ? `会话开始前的提交 ${baseSha.slice(0, 7)}（${commitSubject(root, baseSha)}）` : '空仓库（会话开始时还没有提交）';
    }
    else {
        baseSha = headSha(root);
        baseRef = baseSha ? 'HEAD' : 'empty';
        baseLabel = baseSha ? `HEAD ${baseSha.slice(0, 7)}（只看未提交的改动）` : '空仓库';
    }
    const base = baseSha ?? EMPTY_TREE;
    // 3. Ids and placed ops
    const turns = [];
    const turnIdOf = (si, ti) => `s${si + 1}t${ti}`;
    const placed = [];
    const opIdByToolUse = new Map();
    sessions.forEach((s, si) => {
        if (s.turns.length === 0)
            s.turns.push({ index: 1, prompt: '（没有记录到用户请求）', timestamp: s.startedAt, reply: null });
        s.ops.forEach((o, k) => {
            const id = `s${si + 1}o${k + 1}`;
            placed.push({ id, sessionId: s.id, turnId: turnIdOf(si, clampTurn(o.turnIndex, s)), raw: o });
            if (!opIdByToolUse.has(o.toolUseId))
                opIdByToolUse.set(o.toolUseId, id);
        });
    });
    placed.sort((a, b) => (a.raw.timestamp < b.raw.timestamp ? -1 : a.raw.timestamp > b.raw.timestamp ? 1 : 0));
    const commandIdByToolUse = new Map();
    const placedCommands = [];
    sessions.forEach((s, si) => {
        s.commands.forEach((c, k) => {
            const id = `s${si + 1}b${k + 1}`;
            commandIdByToolUse.set(c.toolUseId, id);
            placedCommands.push({ id, sessionId: s.id, turnId: turnIdOf(si, clampTurn(c.turnIndex, s)), command: c.command, timestamp: c.timestamp, isError: c.isError, sidechain: c.sidechain });
        });
    });
    placedCommands.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
    // 4. Reconcile against git
    const changed = changedPaths(root, base);
    const opRel = placed.map((p) => relative(root, p.raw.absPath).replace(/\\/g, '/')).filter((r) => r && !r.startsWith('..'));
    const ignored = ignoredPaths(root, [...new Set([...changed, ...opRel])]);
    log(`对账：${placed.length} 处记录的改动，${changed.length} 个变更文件`);
    const rec = reconcile({ root, base, ops: placed, commands: placedCommands, changedPaths: changed, ignored });
    warnings.push(...rec.warnings);
    const opById = new Map(rec.ops.map((o) => [o.id, o]));
    // 5. Evidence
    const evidence = [];
    const evidenceByToolUse = new Map();
    sessions.forEach((s, si) => {
        let n = 0;
        for (const c of s.commands) {
            const kind = classifyCommand(c.command);
            if (kind === 'other')
                continue;
            const turnId = turnIdOf(si, clampTurn(c.turnIndex, s));
            const lastEditInTurn = rec.ops.filter((o) => o.turnId === turnId).reduce((m, o) => (o.timestamp > m ? o.timestamp : m), '');
            const id = `s${si + 1}e${++n}`;
            evidence.push({
                id,
                sessionId: s.id,
                turnId,
                kind,
                command: c.command,
                description: c.description,
                ok: c.isError === null ? null : !c.isError,
                afterLastEdit: c.timestamp >= lastEditInTurn,
                timestamp: c.timestamp,
                outputTail: outputTail(c.output, c.isError === true),
                files: rec.files.filter((f) => mentionsFile(c.command, f.path)).map((f) => f.path),
            });
            evidenceByToolUse.set(c.toolUseId, id);
        }
    });
    // 6. Turns
    const inferredByCommand = new Map();
    for (const o of rec.ops) {
        const m = o.id.match(/^(s\d+b\d+)[fv]\d+$/);
        if (m && !inferredByCommand.has(m[1]))
            inferredByCommand.set(m[1], o.id);
    }
    const stepOpId = (toolUseId) => {
        const direct = opIdByToolUse.get(toolUseId);
        if (direct && opById.has(direct))
            return direct;
        const cmd = commandIdByToolUse.get(toolUseId);
        return cmd ? (inferredByCommand.get(cmd) ?? null) : null;
    };
    sessions.forEach((s, si) => {
        for (const t of s.turns) {
            const id = turnIdOf(si, t.index);
            const tOps = rec.ops.filter((o) => o.turnId === id);
            const tEv = evidence.filter((e) => e.turnId === id);
            const steps = s.steps
                .filter((st) => st.tool !== '__text' && clampTurn(st.turnIndex, s) === t.index)
                .map((st) => ({
                timestamp: st.timestamp,
                tool: st.tool,
                label: st.label,
                opId: stepOpId(st.toolUseId),
                evidenceId: evidenceByToolUse.get(st.toolUseId) ?? null,
                isError: st.isError,
                sidechain: st.sidechain,
            }));
            turns.push({
                id,
                sessionId: s.id,
                index: t.index,
                prompt: clip(t.prompt, 6000),
                timestamp: t.timestamp,
                reply: t.reply ? clip(t.reply, 6000) : null,
                opIds: tOps.map((o) => o.id),
                evidenceIds: tEv.map((e) => e.id),
                steps,
                stats: {
                    ops: tOps.length,
                    linesAdded: sum(tOps.map((o) => o.linesAdded)),
                    linesRemoved: sum(tOps.map((o) => o.linesRemoved)),
                    linesSurviving: sum(tOps.map((o) => o.linesSurviving)),
                    commands: tEv.length,
                    commandsFailed: tEv.filter((e) => e.ok === false).length,
                },
            });
        }
    });
    // 7. Claims
    const claims = [];
    for (const t of turns) {
        const tEv = evidence.filter((e) => e.turnId === t.id);
        for (const c of extractClaims(t.id, t.reply))
            claims.push(judgeClaim(`c${claims.length + 1}`, t.id, c, tEv, 'rule'));
    }
    // 8. Groups
    const groups = [];
    const groupOfTurn = new Map();
    const turnOrder = new Map(turns.map((t, i) => [t.id, i]));
    const hunksSorted = [...rec.hunks].sort((a, b) => (turnOrder.get(a.primaryTurnId ?? '') ?? 1e9) - (turnOrder.get(b.primaryTurnId ?? '') ?? 1e9));
    for (const h of hunksSorted) {
        let g = groupOfTurn.get(h.primaryTurnId);
        if (!g) {
            const turn = turns.find((t) => t.id === h.primaryTurnId);
            g = {
                id: `g${groups.length + 1}`,
                turnId: h.primaryTurnId,
                title: turn ? titleFrom(turn.prompt) : '会话外改动',
                explanation: turn ? null : '这些改动在 agent 会话记录里找不到来源：可能是人工修改、格式化工具，或者未被记录的命令。',
                hunkIds: [],
                files: [],
                linesAdded: 0,
                linesRemoved: 0,
                source: 'unknown',
                claimIds: turn ? claims.filter((c) => c.turnId === turn.id).map((c) => c.id) : [],
                attemptIds: turn ? rec.attempts.filter((a) => a.turnId === turn.id).map((a) => a.id) : [],
                by: 'rule',
            };
            groups.push(g);
            groupOfTurn.set(h.primaryTurnId, g);
        }
        h.groupId = g.id;
        g.hunkIds.push(h.id);
        if (!g.files.includes(h.file))
            g.files.push(h.file);
        g.linesAdded += h.lines.filter((l) => l.kind === 'add').length;
        g.linesRemoved += h.lines.filter((l) => l.kind === 'del').length;
    }
    const hunkById = new Map(rec.hunks.map((h) => [h.id, h]));
    for (const g of groups) {
        const counts = new Map();
        for (const id of g.hunkIds)
            for (const l of hunkById.get(id).lines)
                if (l.kind !== 'ctx' && l.source)
                    counts.set(l.source, (counts.get(l.source) ?? 0) + 1);
        g.source = dominantSource(counts);
    }
    groups.sort((a, b) => (a.turnId === null ? 1 : b.turnId === null ? -1 : (turnOrder.get(a.turnId) ?? 0) - (turnOrder.get(b.turnId) ?? 0)));
    // Stable, readable ids after sorting.
    const renamed = new Map();
    groups.forEach((g, i) => renamed.set(g.id, `g${i + 1}`));
    for (const g of groups)
        g.id = renamed.get(g.id);
    for (const h of rec.hunks)
        h.groupId = renamed.get(h.groupId) ?? h.groupId;
    // 9. Requirements (rule mode: one per turn)
    // A bare slash command ("/snowprint:review") asks the tool for something; it is not a requirement.
    const requirements = turns.flatMap((t, i) => {
        if (/^\/[\w:.-]+\s*$/.test(t.prompt.trim()))
            return [];
        const g = groups.find((x) => x.turnId === t.id);
        return [{ id: `r${i + 1}`, turnId: t.id, text: clip(firstLines(t.prompt, 4), 400), status: g ? 'changed' : 'no-change', groupIds: g ? [g.id] : [], unitIds: [], note: null, by: 'rule' }];
    });
    // 10. Units and links
    const { units, contents } = buildUnits(root, rec.files, rec.hunks);
    const links = findLinks({ units, contents, files: rec.files.map((f) => f.path) });
    log(`拆出 ${units.length} 个构件，${links.length} 条关系`);
    // 11. Summary
    const lineSources = { ai: 0, human: 0, mixed: 0, unknown: 0 };
    for (const h of rec.hunks)
        for (const l of h.lines)
            if (l.kind !== 'ctx' && l.source)
                lineSources[l.source]++;
    const summary = {
        sessions: sessions.length,
        turns: turns.length,
        files: rec.files.length,
        hunks: rec.hunks.length,
        linesAdded: sum(rec.files.map((f) => f.linesAdded)),
        linesRemoved: sum(rec.files.map((f) => f.linesRemoved)),
        lineSources,
        ops: rec.ops.length,
        opsSuperseded: rec.ops.filter((o) => o.status === 'superseded').length,
        commands: evidence.length,
        commandsFailed: evidence.filter((e) => e.ok === false).length,
        claims: {
            verified: claims.filter((c) => c.verdict === 'verified').length,
            unverified: claims.filter((c) => c.verdict === 'unverified').length,
            contradicted: claims.filter((c) => c.verdict === 'contradicted').length,
            na: claims.filter((c) => c.verdict === 'na').length,
        },
    };
    const sessionInfos = sessions.map((s) => ({
        id: s.id,
        agent: s.agent,
        agentLabel: s.agentLabel,
        transcriptPath: s.transcriptPath,
        cwd: s.cwd,
        title: s.title,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        turnCount: s.turns.length,
        resumeCommand: s.resumeCommand,
    }));
    const story = {
        schemaVersion: 2,
        product: { nameZh: PRODUCT.nameZh, nameEn: PRODUCT.nameEn, cli: PRODUCT.cli, version: PRODUCT.version },
        generatedAt: new Date().toISOString(),
        repo: { root, name: repoName(root) || basename(root), branch: currentBranch(root), head: headSha(root), base: { ref: baseRef, sha: baseSha, label: baseLabel } },
        sessions: sessionInfos,
        summary,
        headline: { text: '', by: 'rule' },
        risks: [],
        requirements,
        claims,
        groups,
        files: rec.files,
        hunks: rec.hunks,
        turns,
        ops: rec.ops,
        attempts: rec.attempts,
        evidence,
        units,
        links,
        tour: [],
        insights: [],
        llm: { status: 'off', provider: null, model: null, error: null, progress: null },
        live: null,
        warnings: [...new Set(warnings)],
    };
    story.risks = deriveRisks(story);
    story.headline = ruleHeadline(story);
    return story;
}
const MAX_UNIT_FILE_BYTES = 2_000_000;
/** Splits every changed file's hunks into units; returns them with the file contents used. */
export function buildUnits(root, files, hunks) {
    const units = [];
    const contents = new Map();
    let n = 0;
    const nextId = () => `u${++n}`;
    const hunksByFile = new Map();
    for (const h of hunks)
        hunksByFile.set(h.file, [...(hunksByFile.get(h.file) ?? []), h]);
    for (const f of files) {
        const fh = hunksByFile.get(f.path) ?? [];
        if (fh.length === 0)
            continue;
        let content = null;
        if (!f.binary && f.status !== 'deleted') {
            const abs = join(root, f.path);
            try {
                if (existsSync(abs)) {
                    const buf = readFileSync(abs);
                    if (buf.length <= MAX_UNIT_FILE_BYTES)
                        content = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
                }
            }
            catch {
                content = null;
            }
        }
        if (content)
            contents.set(f.path, content);
        const us = segmentFile({ file: f.path, hunks: fh, content, dominantSource, nextId });
        f.unitIds = us.map((u) => u.id);
        units.push(...us);
    }
    return { units, contents };
}
function clampTurn(i, s) {
    return Math.min(Math.max(1, i), Math.max(1, s.turns.length));
}
const SENSITIVE = [
    [/(^|\/)(package\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|Gemfile|pom\.xml|build\.gradle(\.kts)?)$/, '依赖清单'],
    [/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock)$/, '锁文件'],
    [/(^|\/)(\.github\/workflows\/|\.gitlab-ci|Jenkinsfile|\.circleci\/)/, 'CI 配置'],
    [/(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml|k8s\/|helm\/|terraform\/|.*\.tf$)/, '部署/基础设施'],
    [/(^|\/)(migrations?\/|.*\.sql$)/, '数据库迁移'],
    [/(^|\/)\.env(\.|$)|secrets?|credentials?/i, '密钥/环境变量'],
];
export function deriveRisks(s) {
    const risks = [];
    const add = (r) => risks.push({ ...r, id: `k${risks.length + 1}`, by: 'rule' });
    const aiLines = s.summary.lineSources.ai + s.summary.lineSources.mixed;
    for (const c of s.claims.filter((c) => c.verdict === 'contradicted')) {
        add({ level: 'high', kind: 'contradicted-claim', title: 'agent 的说法和记录矛盾', detail: `“${clip(c.text, 80)}”——${c.reason}`, refs: { claimIds: [c.id], turnIds: [c.turnId], evidenceIds: c.evidenceIds } });
    }
    const checks = s.evidence.filter((e) => ['test', 'build', 'typecheck', 'lint'].includes(e.kind));
    const lastCheck = checks[checks.length - 1];
    const lastOp = s.ops.filter((o) => o.status !== 'superseded').reduce((m, o) => (o.timestamp > m ? o.timestamp : m), '');
    if (aiLines > 0) {
        if (checks.length === 0) {
            add({ level: 'high', kind: 'no-verification', title: '没有任何测试、构建或类型检查记录', detail: `AI 改动了 ${aiLines} 行，但会话里没有运行过测试、构建、类型检查或 lint。`, refs: {} });
        }
        else if (lastCheck && lastCheck.ok === false) {
            add({ level: 'high', kind: 'failing-check', title: '最后一次检查失败了', detail: `\`${clip(lastCheck.command, 80)}\` 失败，之后没有再成功运行过同类检查。`, refs: { evidenceIds: [lastCheck.id], turnIds: [lastCheck.turnId] } });
        }
        else if (lastCheck && lastOp && lastCheck.timestamp < lastOp) {
            const after = s.ops.filter((o) => o.timestamp > lastCheck.timestamp && o.status !== 'superseded');
            add({ level: 'medium', kind: 'stale-verification', title: '最后的修改之后没有再验证', detail: `最后一次检查（\`${clip(lastCheck.command, 60)}\`）之后又有 ${after.length} 处修改，没有重新运行检查。`, refs: { evidenceIds: [lastCheck.id], files: [...new Set(after.map((o) => o.file))] } });
        }
    }
    const unknownHunks = s.hunks.filter((h) => h.lines.some((l) => l.kind !== 'ctx' && l.source === 'unknown'));
    if (unknownHunks.length > 0 && s.sessions.length > 0) {
        const files = [...new Set(unknownHunks.map((h) => h.file))];
        add({ level: 'medium', kind: 'unattributed', title: '有改动找不到来源', detail: `${s.summary.lineSources.unknown} 行改动在会话记录里找不到对应的操作（${files.slice(0, 3).join('、')}${files.length > 3 ? ` 等 ${files.length} 个文件` : ''}），可能是人工修改、会话开始前未提交的内容或未记录的工具。`, refs: { hunkIds: unknownHunks.map((h) => h.id), files } });
    }
    const inferred = s.ops.filter((o) => o.basis === 'inferred');
    if (inferred.length) {
        const n = inferred.reduce((a, o) => a + o.linesSurviving, 0);
        add({ level: 'low', kind: 'inferred-attribution', title: '部分归因是推断的', detail: `${n} 行没有逐行记录，按“写入该文件的命令”归因（${[...new Set(inferred.map((o) => o.file))].slice(0, 3).join('、')}）。这些行建议整体通读。`, refs: { files: [...new Set(inferred.map((o) => o.file))] } });
    }
    const sensitive = new Map();
    for (const f of s.files) {
        for (const [re, label] of SENSITIVE) {
            if (re.test(f.path)) {
                sensitive.set(label, [...(sensitive.get(label) ?? []), f.path]);
                break;
            }
        }
    }
    for (const [label, files] of sensitive) {
        add({ level: label === '密钥/环境变量' || label === '数据库迁移' ? 'high' : 'medium', kind: 'sensitive-file', title: `改动了${label}`, detail: files.slice(0, 5).join('、'), refs: { files } });
    }
    for (const t of s.turns) {
        if (t.stats.ops > 0 && t.stats.linesSurviving === 0 && t.stats.linesAdded > 0) {
            add({ level: 'medium', kind: 'turn-without-result', title: `第 ${t.index} 轮的改动最终都没有留下`, detail: `“${clip(firstLines(t.prompt, 1), 60)}”——这一轮改了 ${t.stats.ops} 处，最终全部被覆盖或回退。确认这是有意的。`, refs: { turnIds: [t.id] } });
        }
    }
    const churn = new Map();
    for (const a of s.attempts)
        churn.set(a.file, (churn.get(a.file) ?? 0) + 1);
    const churny = [...churn.entries()].filter(([, n]) => n >= 3).map(([f]) => f);
    if (churny.length)
        add({ level: 'low', kind: 'churn', title: '有文件被反复改写', detail: `${churny.join('、')} 被反复修改又覆盖，值得重点看最终版本。`, refs: { files: churny } });
    const bigDeletes = s.hunks.filter((h) => h.lines.filter((l) => l.kind === 'del').length >= 60);
    if (bigDeletes.length)
        add({ level: 'low', kind: 'large-deletion', title: '有大段删除', detail: `${bigDeletes.length} 处改动各删除了 60 行以上。`, refs: { hunkIds: bigDeletes.map((h) => h.id) } });
    const order = { high: 0, medium: 1, low: 2 };
    return risks.sort((a, b) => order[a.level] - order[b.level]);
}
export function ruleHeadline(s) {
    const { summary: m } = s;
    if (m.files === 0)
        return { text: s.sessions.length ? '会话结束后，仓库相对基准没有留下改动' : '没有改动', by: 'rule' };
    const agent = s.sessions[0]?.agentLabel ?? 'agent';
    const changedLines = m.lineSources.ai + m.lineSources.mixed + m.lineSources.unknown + m.lineSources.human;
    const aiPct = changedLines ? Math.round(((m.lineSources.ai + m.lineSources.mixed) / changedLines) * 100) : 0;
    const verify = m.claims.contradicted ? `${m.claims.contradicted} 个说法与记录矛盾` : s.risks.some((r) => r.kind === 'no-verification') ? '没有验证记录' : s.risks.some((r) => r.kind === 'failing-check') ? '最后一次检查失败' : s.risks.some((r) => r.kind === 'stale-verification') ? '最后的修改未再验证' : m.commands ? '检查记录正常' : '';
    const parts = [
        s.sessions.length ? `${agent} 在 ${m.turns} 轮请求里改了 ${m.files} 个文件（+${m.linesAdded} −${m.linesRemoved}）` : `${m.files} 个文件有改动（+${m.linesAdded} −${m.linesRemoved}）`,
        s.sessions.length ? `${aiPct}% 的改动行来自 AI` : '',
        verify,
    ].filter(Boolean);
    return { text: parts.join('，'), by: 'rule' };
}
export function titleFrom(prompt) {
    const line = prompt
        .split('\n')
        .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
        .find((l) => l.length > 0) ?? prompt;
    return clip(line.replace(/'\/Users\/[^']+'/g, '…').replace(/\s+/g, ' '), 48);
}
function firstLines(s, n) {
    return s.split('\n').filter((l) => l.trim()).slice(0, n).join('\n');
}
export function clip(s, n) {
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function sum(xs) {
    return xs.reduce((a, b) => a + b, 0);
}
