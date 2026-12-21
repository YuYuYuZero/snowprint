/**
 * Builds a project's topology from its session digests plus whatever the
 * observer model has distilled. Deterministic: the same inputs give the same
 * graph, so it can be rebuilt on every change.
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { loadExplain } from '../llm/explain.js';
import { PRODUCT } from '../product.js';
import { collectDeliverables, collectSources, producedPaths } from './outcomes.js';
import { outlineHash } from './outline.js';
export function projectKey(root) {
    // ASCII only: the key is a URL path segment.
    const slug = basename(root).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'root';
    return `${slug}-${createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
}
/** Short follow-ups ("继续", "推送吧") say little: until the observer model names the turn, say what it did. */
export function ruleTitle(t, prevTitle) {
    const raw = t.title.replace(/[。.!！?？~～…\s]+$/u, '');
    const len = [...raw].length;
    const vague = len <= 6 || (len <= 10 && /^(继续|接着|好的?|可以|行吧?|嗯|对|是的?|ok|okay|yes|go|continue|推送|提交|再试|试试|开始|重试)/i.test(raw));
    if (!vague)
        return t.title;
    const did = turnGist(t);
    if (did)
        return `${raw}：${did}`;
    return prevTitle && /^(继续|接着|continue)/i.test(raw) ? `接着做：${prevTitle.replace(/^接着做：/, '')}` : t.title;
}
/** What a turn did, in a few words, from the record alone. */
function turnGist(t) {
    const cmds = t.steps.filter((x) => x.tool === 'Bash').map((x) => x.label);
    const ran = (re) => cmds.some((c) => re.test(c));
    const parts = [];
    if (t.files.length) {
        const name = t.files[0].path.split('/').pop() ?? t.files[0].path;
        const created = t.files.every((f) => f.created);
        parts.push(`${created ? '新建' : '改'} ${name}${t.files.length > 1 ? ` 等 ${t.files.length} 个文件` : ''}`);
    }
    if (ran(/\bgit\s+push\b/))
        parts.push('推送到远端');
    else if (ran(/\bgit\s+commit\b/))
        parts.push('提交改动');
    if (ran(/\b(test|pytest|vitest|jest)\b/))
        parts.push(t.stats.failedChecks ? '测试没过' : '跑了测试');
    else if (ran(/\b(build|tsc|compile)\b/))
        parts.push('构建');
    if (!parts.length && t.stats.lookups)
        parts.push(`查阅 ${t.stats.lookups} 处`);
    return parts.length ? parts.slice(0, 2).join('，') : null;
}
export function turnKey(sessionId, index) {
    return `${sessionId}:${index}`;
}
/** Rule-only guess of the domain, used until the observer model has seen the turn. */
export function ruleDomain(t) {
    const p = t.prompt.toLowerCase();
    if (/review|审查|审阅|code ?review|看看.*(代码|改动)|有没有.*问题/.test(p))
        return 'review';
    if (/报错|错误|bug|失败|不工作|不行|为什么|排查|崩溃|error|exception|fail|crash|broken|traceback/.test(p))
        return t.stats.edits ? 'debug' : 'analysis';
    if (/重构|refactor|整理|拆分|rename|重命名/.test(p))
        return 'refactor';
    if (/测试|test/.test(p) && t.stats.edits)
        return 'test';
    if (/部署|deploy|docker|ci\b|配置|安装|install|环境|提交|推送|commit|push|merge|发布|上线|release/.test(p))
        return 'ops';
    if (/文档|readme|写一篇|文章|总结|报告|doc/.test(p) && !t.stats.edits)
        return 'writing';
    if (/设计|方案|架构|design|规划|计划|plan|路线/.test(p) && !t.stats.edits)
        return 'planning';
    if (t.stats.edits > 0)
        return 'build';
    if (t.stats.lookups > 0)
        return 'analysis';
    return 'learning';
}
const STEP_TAG = { plan: 'plan', choice: 'choice', hypothesis: 'hypothesis', 'ruled-out': 'ruled-out', fix: 'fix', workaround: 'workaround', 'dead-end': 'dead-end', assumption: 'assumption' };
export function buildTopology(input) {
    const nodes = new Map();
    const edges = [];
    const edgeSeen = new Set();
    const addEdge = (from, to, kind, time, by, label = null) => {
        if (from === to || !nodes.has(from) || !nodes.has(to))
            return;
        const k = `${from}|${to}|${kind}`;
        if (edgeSeen.has(k))
            return;
        edgeSeen.add(k);
        edges.push({ id: `e${edges.length + 1}`, from, to, kind, label, time, by });
    };
    const node = (n) => {
        const full = {
            detail: null,
            notice: null,
            quote: null,
            sessionId: null,
            turnKey: null,
            file: null,
            status: null,
            weight: 0,
            touches: 0,
            tags: [],
            importance: null,
            domain: null,
            metrics: null,
            tool: null,
            lastTime: n.time,
            ...n,
        };
        nodes.set(full.id, full);
        return full;
    };
    const digests = [...input.digests].sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
    // Latest digest wins for artifact facts (names/code reflect the current tree).
    const latestUnit = new Map();
    for (const d of digests)
        for (const u of d.units)
            latestUnit.set(u.key, { d, u });
    // Pass 1: intents, files, artifacts, checks (rules).
    const artifactTurns = new Map();
    for (const d of digests) {
        let prevIntent = null;
        let prevTitle = null;
        const active = input.activeSessions.has(d.id);
        d.turns.forEach((t, ti) => {
            const tk = turnKey(d.id, t.index);
            const id = `i:${tk}`;
            const ds = input.distills.get(tk);
            const isLast = ti === d.turns.length - 1;
            let status = t.stats.failedChecks > 0 && !t.stats.verified ? 'fail' : t.reply || t.stats.edits ? 'ok' : 'open';
            if (active && isLast)
                status = 'working';
            else if (ds)
                status = ds.intent.correctedByNext ? 'corrected' : ds.intent.outcome === 'failed' ? 'fail' : ds.intent.outcome === 'partial' ? 'partial' : status === 'fail' ? 'fail' : 'ok';
            const durationSec = Math.max(0, Math.round((Date.parse(t.endTimestamp) - Date.parse(t.timestamp)) / 1000)) || 0;
            node({
                id,
                type: 'intent',
                title: ds?.intent.title ?? ruleTitle(t, prevTitle),
                detail: ds ? [ds.intent.detail, ds.intent.outcomeNote && `结果：${ds.intent.outcomeNote}`].filter(Boolean).join('\n') : null,
                quote: t.prompt.slice(0, 800),
                sessionId: d.id,
                turnKey: tk,
                time: t.timestamp,
                lastTime: t.endTimestamp,
                status,
                weight: t.stats.linesKept,
                tags: [ds ? ds.intent.relation : 'new', ...(input.pendingTurns.has(tk) ? ['observing'] : [])],
                domain: ds?.intent.domain ?? ruleDomain(t),
                metrics: { durationSec, toolCalls: t.stats.toolCalls, lookups: t.stats.lookups, edits: t.stats.edits, checks: t.stats.checks, failedChecks: t.stats.failedChecks, deadEnds: t.stats.deadEnds, corrected: ds?.intent.correctedByNext ?? false, verified: t.stats.verified },
                by: ds ? 'llm' : 'rule',
            });
            if (prevIntent)
                addEdge(prevIntent, id, 'next', t.timestamp, 'rule');
            prevIntent = id;
            prevTitle = nodes.get(id).title;
            // Files this turn changed.
            for (const f of t.files) {
                const fid = `f:${f.path}`;
                const ex = nodes.get(fid);
                if (!ex)
                    node({ id: fid, type: 'file', title: f.path.split('/').pop() ?? f.path, detail: f.path, file: f.path, time: t.timestamp, lastTime: t.endTimestamp, touches: 1, by: 'rule' });
                else {
                    ex.touches++;
                    if (t.endTimestamp > ex.lastTime)
                        ex.lastTime = t.endTimestamp;
                }
            }
            // Checks: one node per kind per turn (agents often run the same test a dozen times).
            const byKind = new Map();
            for (const c of d.checks.filter((k) => k.turnIndex === t.index))
                byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);
            for (const [kind, list] of byKind) {
                const last = list[list.length - 1];
                const failed = list.filter((c) => c.ok === false).length;
                const cid = `c:${d.id}:${last.n}`;
                const label = CHECK_LABEL[kind] ?? '检查';
                node({
                    id: cid,
                    type: 'check',
                    title: `${label}${list.length > 1 ? ` ×${list.length}` : ''}${last.ok === false ? '，最后一次失败' : last.ok === true ? (failed ? '，最后通过' : '通过') : ''}`,
                    detail: [list.length > 1 ? `共 ${list.length} 次，失败 ${failed} 次` : null, last.outputTail || null].filter(Boolean).join('\n') || null,
                    quote: last.command,
                    sessionId: d.id,
                    turnKey: tk,
                    time: list[0].timestamp,
                    lastTime: last.timestamp,
                    status: last.ok === false ? 'fail' : last.ok === true ? 'ok' : null,
                    weight: list.length,
                    tool: 'Bash',
                    tags: [kind, ...(last.afterLastEdit ? ['after-last-edit'] : [])],
                    by: 'rule',
                });
                addEdge(id, cid, 'checked', list[0].timestamp, 'rule');
                for (const f of new Set(list.flatMap((c) => c.files)))
                    addEdge(cid, `f:${f}`, 'checked', last.timestamp, 'rule');
            }
            // Unresolved failure → issue (rules), unless the model already describes issues.
            const lastFail = d.checks.filter((k) => k.turnIndex === t.index && k.ok === false && k.afterLastEdit).pop();
            if (lastFail && !t.stats.verified && !(ds && ds.issues.length)) {
                const xid = `x:${tk}:r`;
                node({ id: xid, type: 'issue', title: '最后的检查没通过', detail: lastFail.outputTail || lastFail.command, quote: lastFail.command, sessionId: d.id, turnKey: tk, time: lastFail.timestamp, status: 'open', by: 'rule' });
                const owner = [...nodes.values()].find((n) => n.type === 'check' && n.turnKey === tk && n.tags[0] === lastFail.kind);
                addEdge(owner?.id ?? id, xid, 'raised', lastFail.timestamp, 'rule');
            }
            // Dead ends without a model view: one rule step per file.
            if (!ds && t.attempts.length) {
                const byFile = new Map();
                for (const a of t.attempts)
                    byFile.set(a.file, (byFile.get(a.file) ?? 0) + a.linesAdded);
                let n = 0;
                for (const [file, lines] of byFile) {
                    const sid = `s:${tk}:r${++n}`;
                    node({ id: sid, type: 'step', title: `走不通的改动：${file.split('/').pop()}`, detail: `${lines} 行后来被覆盖`, sessionId: d.id, turnKey: tk, file, time: t.endTimestamp, status: 'superseded', tags: ['dead-end'], by: 'rule' });
                    addEdge(id, sid, 'did', t.timestamp, 'rule');
                }
            }
        });
        // Artifacts with turns that contributed lines.
        for (const u of d.units) {
            for (const [tiStr, lines] of Object.entries(u.turnLines)) {
                if (!lines)
                    continue;
                const tk = turnKey(d.id, Number(tiStr));
                const set = artifactTurns.get(u.key) ?? new Set();
                set.add(tk);
                artifactTurns.set(u.key, set);
            }
        }
    }
    for (const [key, { d, u }] of latestUnit) {
        const turns = artifactTurns.get(key);
        if (!turns || turns.size === 0)
            continue;
        const explain = loadExplain(u.explainKey);
        const times = [...turns].map((tk) => findTurnTime(digests, tk)).filter((x) => !!x);
        const aid = `a:${key}`;
        node({
            id: aid,
            type: 'artifact',
            title: explain?.title ?? u.name,
            detail: explain ? `${explain.what}${explain.why ? '\n' + explain.why : ''}` : u.section ? `${u.section} · ${u.name}` : u.name,
            notice: explain?.notice ?? null,
            quote: u.code.split('\n').slice(0, 14).join('\n'),
            sessionId: d.id,
            file: u.file,
            time: times.reduce((m, x) => (x.start < m ? x.start : m), times[0]?.start ?? d.startedAt),
            lastTime: times.reduce((m, x) => (x.end > m ? x.end : m), times[0]?.end ?? d.endedAt),
            weight: u.linesAdded,
            touches: turns.size,
            tags: [u.kind, ...(u.section ? [`§${u.section}`] : [])],
            importance: explain?.importance ?? null,
            by: explain ? 'llm' : 'rule',
        });
        const fid = `f:${u.file}`;
        if (!nodes.has(fid))
            node({ id: fid, type: 'file', title: u.file.split('/').pop() ?? u.file, detail: u.file, file: u.file, time: nodes.get(aid).time, touches: turns.size, by: 'rule' });
        addEdge(fid, aid, 'contains', nodes.get(aid).time, 'rule');
        for (const tk of turns) {
            const t = findTurn(digests, tk);
            const created = !!t && t.files.some((f) => f.path === u.file && f.created);
            addEdge(`i:${tk}`, aid, created || (u.isNew && turns.size === 1) ? 'made' : 'changed', findTurnTime(digests, tk)?.start ?? d.startedAt, 'rule');
        }
    }
    // Intents → files where no artifact of the file carries the turn (superseded or unnamed work).
    for (const d of digests) {
        for (const t of d.turns) {
            const tk = turnKey(d.id, t.index);
            for (const f of t.files) {
                const hasArtifact = edges.some((e) => e.from === `i:${tk}` && (e.kind === 'made' || e.kind === 'changed') && nodes.get(e.to)?.file === f.path);
                if (!hasArtifact)
                    addEdge(`i:${tk}`, `f:${f.path}`, f.created ? 'made' : 'changed', t.timestamp, 'rule');
            }
        }
    }
    // Code relations.
    for (const d of digests) {
        for (const l of d.links) {
            const from = l.from.startsWith('f:') ? l.from : `a:${l.from}`;
            const to = l.to.startsWith('f:') ? l.to : `a:${l.to}`;
            addEdge(from, to, 'depends', d.endedAt, 'rule', l.label);
        }
    }
    // Pass 2: the observer's view of each turn.
    const intentIds = new Set([...nodes.values()].filter((n) => n.type === 'intent').map((n) => n.id));
    for (const d of digests) {
        for (const t of d.turns) {
            const tk = turnKey(d.id, t.index);
            const ds = input.distills.get(tk);
            if (!ds)
                continue;
            const iid = `i:${tk}`;
            const when = t.timestamp;
            const stepNodeIds = [];
            ds.steps.forEach((s, k) => {
                const sid = `s:${tk}:${k + 1}`;
                const ref = t.steps.find((x) => x.n === s.stepRefs[0]);
                node({ id: sid, type: 'step', title: s.title, detail: s.detail || null, sessionId: d.id, turnKey: tk, time: ref?.timestamp || when, tags: [STEP_TAG[s.kind] ?? s.kind], status: s.kind === 'dead-end' ? 'superseded' : s.kind === 'ruled-out' ? 'ruled-out' : null, tool: ref ? (ref.tool === '__text' ? null : ref.tool) : null, by: 'llm' });
                addEdge(iid, sid, 'did', when, 'llm');
                for (const key of s.artifactKeys)
                    addEdge(sid, `a:${key}`, nodes.get(`a:${key}`) && edges.some((e) => e.from === iid && e.to === `a:${key}` && e.kind === 'made') ? 'made' : 'changed', when, 'llm');
                stepNodeIds.push(sid);
            });
            const concIds = [];
            ds.conclusions.forEach((c, k) => {
                const kid = `k:${tk}:${k + 1}`;
                node({ id: kid, type: 'conclusion', title: c.title, detail: c.detail || null, sessionId: d.id, turnKey: tk, time: t.endTimestamp, by: 'llm' });
                addEdge(iid, kid, 'concluded', t.endTimestamp, 'llm');
                for (const key of c.artifactKeys)
                    addEdge(kid, `a:${key}`, 'about', t.endTimestamp, 'llm');
                for (const f of c.files)
                    addEdge(kid, `f:${f}`, 'about', t.endTimestamp, 'llm');
                concIds.push(kid);
            });
            ds.evidence.forEach((e, k) => {
                const vid = `v:${tk}:${k + 1}`;
                const st = t.steps.find((x) => x.n === e.stepRef);
                if (!st)
                    return;
                node({
                    id: vid,
                    type: 'evidence',
                    title: e.title,
                    detail: e.why || null,
                    quote: (st.result || st.label).slice(0, 700),
                    sessionId: d.id,
                    turnKey: tk,
                    time: st.timestamp || when,
                    tool: st.tool === '__text' ? null : st.tool,
                    tags: [e.stance, ...(st.isError ? ['error'] : [])],
                    status: st.isError ? 'fail' : null,
                    by: 'llm',
                });
                const owner = stepNodeIds.find((sid, idx) => ds.steps[idx].stepRefs.includes(e.stepRef)) ?? iid;
                addEdge(owner, vid, 'found', st.timestamp || when, 'llm');
                const target = e.conclusion >= 0 ? concIds[e.conclusion] : undefined;
                if (target)
                    addEdge(vid, target, 'supports', t.endTimestamp, 'llm', e.stance === 'contradicts' ? '反驳' : null);
            });
            ds.issues.forEach((x, k) => {
                const xid = `x:${tk}:${k + 1}`;
                node({ id: xid, type: 'issue', title: x.title, detail: x.detail || null, sessionId: d.id, turnKey: tk, time: t.endTimestamp, status: 'open', by: 'llm' });
                addEdge(iid, xid, 'raised', t.endTimestamp, 'llm');
                for (const key of x.artifactKeys)
                    addEdge(xid, `a:${key}`, 'about', t.endTimestamp, 'llm');
            });
            if (ds.intent.relatesTo && ds.intent.relation !== 'new' && intentIds.has(ds.intent.relatesTo)) {
                addEdge(iid, ds.intent.relatesTo, ds.intent.relation, when, 'llm');
                if (ds.intent.relation === 'corrects') {
                    const target = nodes.get(ds.intent.relatesTo);
                    if (target && target.status !== 'working') {
                        target.status = 'corrected';
                        if (target.metrics)
                            target.metrics.corrected = true;
                    }
                }
            }
        }
    }
    const sessions = digests.map((d) => ({
        id: d.id,
        agent: d.agent,
        agentLabel: d.agentLabel,
        title: d.title,
        startedAt: d.startedAt,
        endedAt: d.endedAt,
        turns: d.turns.length,
        active: input.activeSessions.has(d.id),
        resumeCommand: d.resumeCommand,
        reviewUrl: d.isGit ? input.reviewUrl(d.id) : null,
    }));
    const intentOf = (d, t) => `i:${turnKey(d.id, t.index)}`;
    const deliverables = collectDeliverables(digests, input.root, input.name, intentOf);
    const sources = collectSources(digests, input.root, producedPaths(digests, input.root), intentOf);
    const outlines = [];
    for (const d of digests) {
        const o = input.outlines?.get(d.id);
        if (o)
            outlines.push({ ...o, stale: o.hash !== outlineHash(d, (i) => input.distills.has(turnKey(d.id, i))) });
    }
    return {
        schemaVersion: 1,
        kind: 'topology',
        product: { nameZh: PRODUCT.nameZh, nameEn: PRODUCT.nameEn, cli: PRODUCT.cli, version: PRODUCT.version },
        project: { key: input.key, root: input.root, name: input.name, isGit: input.isGit },
        updatedAt: new Date().toISOString(),
        sessions,
        nodes: [...nodes.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)),
        edges,
        sources,
        deliverables,
        ...(outlines.length ? { outlines } : {}),
        observer: input.observer,
        live: null,
    };
}
const CHECK_LABEL = { test: '测试', build: '构建', lint: '代码检查', typecheck: '类型检查', run: '运行' };
function findTurn(digests, tk) {
    const [sid, idx] = splitKey(tk);
    return digests.find((d) => d.id === sid)?.turns.find((t) => t.index === idx);
}
function findTurnTime(digests, tk) {
    const t = findTurn(digests, tk);
    return t ? { start: t.timestamp, end: t.endTimestamp } : null;
}
function splitKey(tk) {
    const i = tk.lastIndexOf(':');
    return [tk.slice(0, i), Number(tk.slice(i + 1))];
}
/* ------------------------------------------------------------------ habits */
export function habitProfile(topologies, insights) {
    const intents = topologies.flatMap((t) => t.nodes.filter((n) => n.type === 'intent'));
    const byDomain = new Map();
    for (const n of intents) {
        const d = n.domain ?? 'other';
        byDomain.set(d, [...(byDomain.get(d) ?? []), n]);
    }
    const median = (xs) => {
        if (!xs.length)
            return 0;
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
    };
    const daily = new Map();
    for (const n of intents) {
        const day = localDay(n.time);
        daily.set(day, (daily.get(day) ?? 0) + 1);
    }
    const days = [...daily.keys()].sort();
    const filled = [];
    if (days.length) {
        const start = new Date(days[0] + 'T00:00:00');
        const end = new Date(days[days.length - 1] + 'T00:00:00');
        for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) {
            const k = localDay(d.toISOString());
            filled.push({ day: k, intents: daily.get(k) ?? 0 });
        }
    }
    const times = intents.map((n) => n.time).sort();
    const cited = new Set(insights.flatMap((x) => x.intentIds));
    return {
        from: times[0] ?? null,
        to: times[times.length - 1] ?? null,
        intents: intents.length,
        byDomain: [...byDomain.entries()]
            .map(([domain, ns]) => {
            const withEdits = ns.filter((n) => (n.metrics?.edits ?? 0) > 0);
            return {
                domain,
                intents: ns.length,
                medianDurationSec: median(ns.map((n) => n.metrics?.durationSec ?? 0)),
                correctedRate: ns.filter((n) => n.metrics?.corrected).length / ns.length,
                verifiedRate: withEdits.length ? withEdits.filter((n) => n.metrics?.verified).length / withEdits.length : null,
                deadEnds: ns.reduce((s, n) => s + (n.metrics?.deadEnds ?? 0), 0),
            };
        })
            .sort((a, b) => b.intents - a.intents),
        daily: filled.slice(-60),
        insights,
        intentTitles: Object.fromEntries(intents.filter((n) => cited.has(n.id)).map((n) => [n.id, n.title])),
    };
}
function localDay(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** A copy for a saved file: no links back to this observer run (its port and token end with it). */
export function offlineTopology(t) {
    return { ...t, live: null, sessions: t.sessions.map((ss) => ({ ...ss, reviewUrl: null, active: false })) };
}
/** The observer project a story's sessions ran in: their working directory's repo (or the directory). */
export function storyProjectRoot(story, repoRootOf) {
    const cwd = story.sessions[0]?.cwd;
    return cwd ? (repoRootOf(cwd) ?? cwd) : story.repo.root;
}
