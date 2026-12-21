/**
 * The observer: watches agent transcripts as they are written, keeps a digest
 * of every recent session, rebuilds each project's topology when something
 * changes, and has the observer model distill finished turns in the
 * background. Also runs review jobs (detailed review pages that fill in live).
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homeDataDir, loadConfig } from '../config.js';
import { listAllSessions, SOURCES, sessionCwd, sessionId } from '../adapters/sources.js';
import { repoRoot } from '../git.js';
import { renderHtml } from '../html.js';
import { saveExplain, loadExplain } from '../llm/explain.js';
import { enrichStory } from '../llm/index.js';
import { createRunner } from '../llm/runner.js';
import { PRODUCT } from '../product.js';
import { buildStory } from '../story.js';
import { presetOf } from '../llm/catalog.js';
import { buildDigest } from './digest.js';
import { buildDistillPrompt, buildHabitPrompt, DISTILL_SCHEMA, HABIT_SCHEMA, validateDistill } from './distill.js';
import { buildOutlinePrompt, loadOutline, OUTLINE_SCHEMA, outlineContext, outlineHash, saveOutline, validateOutline } from './outline.js';
import { buildTopology, habitProfile, offlineTopology, projectKey, storyProjectRoot, turnKey } from './topology.js';
export function observerDir() {
    return join(homeDataDir(), 'observer');
}
const ACTIVE_MS = 150_000;
const IDLE_DONE_MS = 45_000;
/** A one-click summary reads at most this many of a session's newest turns. */
const SUMMARY_MAX_TURNS = 24;
const DEBOUNCE_MS = 1500;
const SWEEP_MS = 20_000;
export class Observer {
    config;
    log;
    token;
    port = 0;
    sessions = new Map();
    projects = new Map();
    distills = new Map();
    /** Session outlines by session id. */
    outlines = new Map();
    jobs = new Map();
    homeRev = 1;
    homeWaiters = new Set();
    queue = [];
    running = new Set();
    /** Sessions (transcript paths) waiting for an outline, and being outlined. */
    outlineQueue = [];
    outlining = new Set();
    runner = null;
    runnerError = null;
    watchers = [];
    timers = new Map();
    cost = new Map();
    lastIngest = new Map();
    sweepTimer = null;
    hookDone = new Set();
    habits = { insights: [], intents: 0, at: 0 };
    habitsRunning = false;
    /** Read and outline new turns on its own (observer.llm); one-click summaries work either way. */
    autoLlm;
    /** One-click summaries, by session id; and the transcripts whose outline was asked for. */
    summaries = new Map();
    forced = new Set();
    info;
    constructor(config, log) {
        this.config = config;
        this.log = log;
        this.token = randomBytes(12).toString('hex');
        this.autoLlm = config.observer.llm && config.llm.enabled && config.llm.provider !== 'off';
        this.info = { state: 'watching', llm: this.autoLlm ? 'on' : 'off', provider: null, queue: 0, activity: '正在启动…', lastEventAt: null, error: null };
        mkdirSync(join(observerDir(), 'digests'), { recursive: true });
        mkdirSync(join(observerDir(), 'distill'), { recursive: true });
        try {
            this.habits = JSON.parse(readFileSync(join(observerDir(), 'habits.json'), 'utf8'));
        }
        catch {
            /* none yet */
        }
    }
    baseUrl() {
        return `http://127.0.0.1:${this.port}/${this.token}/`;
    }
    /**
     * Project files are previewed from a different origin (localhost, not
     * 127.0.0.1): a previewed page keeps its own storage and cannot read the
     * observer's pages or API.
     */
    previewBase() {
        return `http://localhost:${this.port}/${this.token}/f/`;
    }
    /* ------------------------------------------------------------ lifecycle */
    async start() {
        // The model is set up even when the observer doesn't read turns on its own: one-click summaries use it.
        if (this.config.llm.enabled && this.config.llm.provider !== 'off') {
            const r = await createRunner({ ...this.config, llm: { ...this.config.llm, concurrency: Math.min(2, this.config.llm.concurrency) } }, (m) => this.log(m));
            if ('error' in r) {
                this.runnerError = r.error;
                this.info.llm = 'off';
                if (this.autoLlm)
                    this.info.error = r.error;
            }
            else {
                this.runner = r;
                this.info.provider = r.providers[0] ?? null;
            }
        }
        const watched = [];
        for (const source of SOURCES) {
            for (const root of source.roots(this.config)) {
                try {
                    this.watchers.push(watch(root, { recursive: true }, (_ev, name) => name && this.onFsEvent(source, root, String(name))));
                    watched.push(`${source.label} ${root}`);
                }
                catch (e) {
                    this.log(`无法监听 ${root}：${e.message}`);
                }
            }
        }
        // Initial scan, newest first; the page fills in as sessions are read.
        const files = this.listTranscripts();
        this.log(`观察 ${files.length} 个最近 ${this.config.observer.days} 天的会话（${watched.join('、')}）`);
        let n = 0;
        for (const f of files) {
            n++;
            this.setActivity(`正在读取历史会话 ${n}/${files.length}`);
            await this.ingest(f.path, { initial: true });
            await new Promise((r) => setImmediate(r));
        }
        this.setActivity(null);
        this.backfill();
        this.sweepTimer = setInterval(() => this.sweep(), SWEEP_MS);
        this.pump();
    }
    stop() {
        for (const w of this.watchers)
            w.close();
        if (this.sweepTimer)
            clearInterval(this.sweepTimer);
        for (const t of this.timers.values())
            clearTimeout(t);
    }
    listTranscripts() {
        return listAllSessions(this.config, Date.now() - this.config.observer.days * 86400_000);
    }
    onFsEvent(source, root, name) {
        const path = source.sessionFile(root, name);
        if (!path)
            return;
        if (this.timers.has(path))
            return; // already scheduled; it will read the latest state
        // Big git sessions take seconds to digest: space re-reads by a few times that cost.
        const since = Date.now() - (this.lastIngest.get(path) ?? 0);
        const gap = Math.max(DEBOUNCE_MS, 4 * (this.cost.get(path) ?? 0));
        const delay = Math.max(DEBOUNCE_MS, gap - since);
        this.timers.set(path, setTimeout(() => {
            this.timers.delete(path);
            this.lastIngest.set(path, Date.now());
            void this.ingest(path, { initial: false });
        }, delay));
    }
    sweep() {
        // Catch missed events and turn "working" into "done" when a session goes quiet.
        for (const f of this.listTranscripts().slice(0, 200)) {
            const e = this.sessions.get(f.path);
            if (!e || e.mtimeMs !== f.mtimeMs)
                void this.ingest(f.path, { initial: false });
        }
        const now = Date.now();
        for (const e of this.sessions.values()) {
            const idle = now - e.mtimeMs;
            if (e.digest && idle > IDLE_DONE_MS && idle < ACTIVE_MS + SWEEP_MS * 2) {
                const last = e.digest.turns[e.digest.turns.length - 1];
                if (last)
                    this.enqueue(e, last.index, true);
                this.wantOutline(e);
                this.scheduleRebuild(e.projectKey);
            }
        }
        this.pump();
    }
    /** A hook from the agent (e.g. Claude Code `Stop`): the current turn is finished. */
    onHook(event, payload) {
        this.info.lastEventAt = new Date().toISOString();
        const path = typeof payload.transcript_path === 'string' ? payload.transcript_path : null;
        if (!path)
            return;
        void this.ingest(path, { initial: false }).then(() => {
            const e = this.sessions.get(path);
            if (!e?.digest)
                return;
            const last = e.digest.turns[e.digest.turns.length - 1];
            if (last && /stop|end/i.test(event)) {
                this.hookDone.add(turnKey(e.id, last.index));
                this.enqueue(e, last.index, true);
                this.wantOutline(e);
                this.scheduleRebuild(e.projectKey);
                this.pump();
            }
        });
    }
    /* ---------------------------------------------------------------- ingest */
    async ingest(path, opts) {
        let st;
        try {
            st = statSync(path);
        }
        catch {
            return;
        }
        const prev = this.sessions.get(path);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.digest)
            return;
        const cwd = sessionCwd(path, this.config);
        if (!cwd || /[\\/]review-llm-/.test(cwd))
            return;
        const gitRoot = repoRoot(cwd);
        const root = gitRoot ?? cwd;
        const key = projectKey(root);
        const id = sessionId(path, this.config);
        let digest = null;
        const cacheFile = join(observerDir(), 'digests', `${id}.json`);
        try {
            const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
            if (cached.v === 4 && cached.mtimeMs === st.mtimeMs && cached.size === st.size)
                digest = cached;
        }
        catch {
            /* build it */
        }
        if (!digest) {
            try {
                if (!opts.initial)
                    this.setActivity(`正在观察 ${basename(root)}`, 20_000);
                const t0 = Date.now();
                digest = buildDigest({ transcriptPath: path, projectRoot: root, isGit: !!gitRoot, config: this.config, mtimeMs: st.mtimeMs, size: st.size });
                writeFileSync(cacheFile, JSON.stringify(digest));
                this.cost.set(path, Date.now() - t0);
            }
            catch (e) {
                this.log(`读取会话失败 ${path}：${e.message}`);
                return;
            }
        }
        if (digest.turns.length === 0)
            return;
        const entry = { path, id, projectKey: key, mtimeMs: st.mtimeMs, size: st.size, digest };
        this.sessions.set(path, entry);
        let p = this.projects.get(key);
        if (!p) {
            p = { key, root, name: basename(root), isGit: !!gitRoot, sessions: new Set(), rev: 0, topology: null, waiters: new Set(), rebuildTimer: null };
            this.projects.set(key, p);
            this.homeRev++;
        }
        p.sessions.add(path);
        this.loadDistills(entry);
        if (!this.outlines.has(id)) {
            const o = loadOutline(id);
            if (o)
                this.outlines.set(id, o);
        }
        if (!opts.initial) {
            this.info.lastEventAt = new Date().toISOString();
            const last = digest.turns[digest.turns.length - 1];
            this.setActivity(`${p.name} · 第 ${last.index} 轮：${last.title}`, 20_000);
            // Every turn before the last one is finished.
            for (const t of digest.turns.slice(0, -1))
                this.enqueue(entry, t.index, true);
        }
        this.scheduleRebuild(key, opts.initial ? 0 : 200);
        this.pump();
    }
    loadDistills(e) {
        const dir = join(observerDir(), 'distill', e.id);
        if (!existsSync(dir))
            return;
        for (const f of readdirSync(dir)) {
            const idx = Number(f.replace(/\.json$/, ''));
            if (!Number.isInteger(idx))
                continue;
            const tk = turnKey(e.id, idx);
            if (this.distills.has(tk))
                continue;
            try {
                this.distills.set(tk, JSON.parse(readFileSync(join(dir, f), 'utf8')));
            }
            catch {
                /* skip broken */
            }
        }
    }
    /* -------------------------------------------------------------- topology */
    scheduleRebuild(key, delay = 300) {
        const p = this.projects.get(key);
        if (!p)
            return;
        if (p.rebuildTimer)
            clearTimeout(p.rebuildTimer);
        p.rebuildTimer = setTimeout(() => {
            p.rebuildTimer = null;
            this.rebuild(p);
        }, delay);
    }
    rebuild(p) {
        const digests = [...p.sessions].map((s) => this.sessions.get(s)?.digest).filter((d) => !!d);
        const now = Date.now();
        const active = new Set([...p.sessions].map((s) => this.sessions.get(s)).filter((e) => e && now - e.mtimeMs < ACTIVE_MS && !this.hookDone.has(turnKey(e.id, e.digest?.turns.at(-1)?.index ?? 0))).map((e) => e.id));
        const pending = new Set([...this.queue.map((q) => q.tk), ...this.running]);
        try {
            p.topology = buildTopology({
                key: p.key,
                root: p.root,
                name: p.name,
                isGit: p.isGit,
                digests,
                distills: this.distills,
                outlines: this.outlines,
                activeSessions: active,
                pendingTurns: pending,
                observer: { ...this.info, queue: this.load() },
                reviewUrl: (sid) => `${this.baseUrl()}p/${p.key}/review/${sid}`,
            });
            p.topology.live = { url: `${this.baseUrl()}p/${p.key}/`, preview: `${this.previewBase()}${p.key}/`, api: `${this.baseUrl()}api/` };
        }
        catch (e) {
            this.log(`构建拓扑失败 ${p.name}：${e.stack}`);
            return;
        }
        p.rev++;
        this.homeRev++;
        for (const w of p.waiters)
            w();
        p.waiters.clear();
        for (const w of this.homeWaiters)
            w();
        this.homeWaiters.clear();
    }
    topology(key) {
        const p = this.projects.get(key);
        if (p && !p.topology)
            this.rebuild(p);
        return p;
    }
    home() {
        const tops = [...this.projects.values()].map((p) => p.topology).filter((t) => !!t);
        const projects = [...this.projects.values()]
            .map((p) => {
            const t = p.topology;
            const intents = t?.nodes.filter((n) => n.type === 'intent') ?? [];
            const domains = {};
            for (const n of intents)
                domains[n.domain ?? 'other'] = (domains[n.domain ?? 'other'] ?? 0) + 1;
            const last = intents.reduce((m, n) => (n.lastTime > m ? n.lastTime : m), '');
            return {
                key: p.key,
                name: p.name,
                root: p.root,
                sessions: p.sessions.size,
                turns: intents.length,
                lastActivity: last,
                active: t?.sessions.some((s) => s.active) ?? false,
                url: `${this.baseUrl()}p/${p.key}/`,
                domains,
            };
        })
            .filter((p) => p.turns > 0)
            .sort((a, b) => (a.lastActivity < b.lastActivity ? 1 : -1));
        return {
            schemaVersion: 1,
            kind: 'home',
            product: { nameZh: PRODUCT.nameZh, nameEn: PRODUCT.nameEn, cli: PRODUCT.cli, version: PRODUCT.version },
            observer: { ...this.info, queue: this.load() },
            projects,
            profile: habitProfile(tops, this.habits.insights),
            sessions: this.homeSessions(),
            summaries: Object.fromEntries([...this.summaries].map(([id, { path: _p, ...s }]) => [id, s])),
            model: this.runner
                ? { ready: true, label: modelLabel(this.runner.last().provider ?? this.runner.providers[0] ?? null, this.runner.last().model, this.config), hint: null }
                : { ready: false, label: null, hint: this.runnerError },
        };
    }
    homeSessions() {
        return [...this.sessions.values()]
            .filter((e) => e.digest?.turns.length && this.projects.has(e.projectKey))
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, 80)
            .map((e) => {
            const d = e.digest;
            const p = this.projects.get(e.projectKey);
            const toRead = this.turnsToRead(e).length;
            const summarized = this.outlines.has(e.id);
            const current = summarized && !toRead && this.outlineFresh(e);
            return {
                id: e.id,
                projectKey: p.key,
                projectName: p.name,
                title: (d.title ?? d.turns[0].title).replace(/\s*\[图片\]/g, '').trim() || '（只有图片）',
                agentLabel: d.agentLabel,
                turns: d.turns.length,
                lastTime: d.turns.at(-1).endTimestamp || new Date(e.mtimeMs).toISOString(),
                summarized,
                calls: current ? 0 : toRead + 1,
                url: this.sessionUrl(e),
            };
        });
    }
    sessionUrl(e) {
        return `${this.baseUrl()}p/${e.projectKey}/#session=${encodeURIComponent(e.id)}`;
    }
    /** Turns of a session the model hasn't read (or read before they changed), newest last. */
    turnsToRead(e) {
        const d = e.digest;
        if (!d)
            return [];
        return d.turns
            .filter((t) => (t.reply || t.steps.length) && this.distills.get(turnKey(e.id, t.index))?.hash !== t.hash)
            .slice(-SUMMARY_MAX_TURNS)
            .map((t) => t.index);
    }
    outlineFresh(e) {
        const d = e.digest;
        return !!d && this.outlines.get(e.id)?.hash === outlineHash(d, (i) => this.distills.has(turnKey(e.id, i)));
    }
    bumpHome() {
        this.homeRev++;
        for (const w of this.homeWaiters)
            w();
        this.homeWaiters.clear();
    }
    /** The model runner, set up now if it wasn't at start (the user may have run `setup` since). */
    async ensureRunner() {
        if (this.runner)
            return this.runner;
        const { config } = loadConfig();
        if (!config.llm.enabled || config.llm.provider === 'off')
            return { error: `模型是关着的。在终端运行 ${PRODUCT.cli} setup 选一个模型（填 API key 即可），再点一次。` };
        const r = await createRunner({ ...config, llm: { ...config.llm, concurrency: Math.min(2, config.llm.concurrency) } }, (m) => this.log(m));
        if ('error' in r) {
            this.runnerError = r.error;
            this.bumpHome();
            return { error: `${r.error}。在终端运行 ${PRODUCT.cli} setup 选一个模型，再点一次。` };
        }
        this.runner = r;
        this.runnerError = null;
        this.info.provider = r.providers[0] ?? null;
        this.info.llm = this.autoLlm ? 'on' : 'off';
        this.bumpHome();
        return r;
    }
    /**
     * One-click summary of a session: read its unread turns (newest first, at most
     * SUMMARY_MAX_TURNS), then outline it; progress shows on the home page.
     */
    async summarize(id) {
        const e = [...this.sessions.values()].find((x) => x.id === id);
        if (!e?.digest?.turns.length)
            return { error: '没有找到这个会话，刷新页面再试。' };
        const url = this.sessionUrl(e);
        const cur = this.summaries.get(id);
        if (cur && (cur.phase === 'reading' || cur.phase === 'outlining'))
            return { url, state: cur };
        const r = await this.ensureRunner();
        if ('error' in r)
            return { error: r.error };
        const read = this.turnsToRead(e);
        if (!read.length && this.outlineFresh(e)) {
            const st = { phase: 'done', done: 0, total: 0, error: null, url };
            this.summaries.set(id, { ...st, path: e.path });
            this.bumpHome();
            return { url, state: st };
        }
        this.forced.add(e.path);
        for (const i of read)
            this.enqueue(e, i, true, true);
        const st = { phase: read.length ? 'reading' : 'outlining', done: 0, total: read.length, error: null, url };
        this.summaries.set(id, { ...st, path: e.path });
        if (!read.length)
            this.queueOutline(e);
        this.setActivity(`正在总结：${e.digest.title ?? e.digest.turns[0].title}`);
        this.bumpHome();
        this.pump();
        return { url, state: st };
    }
    hasTurnWork(path) {
        const e = this.sessions.get(path);
        if (!e)
            return false;
        const prefix = `${e.id}:`;
        return this.queue.some((q) => q.tk.startsWith(prefix)) || [...this.running].some((tk) => tk.startsWith(prefix));
    }
    queueOutline(e) {
        if (this.outlining.has(e.path) || this.outlineQueue.includes(e.path))
            return;
        this.outlineQueue.unshift(e.path);
        this.info.queue = this.load();
    }
    /** After one of a summarized session's turns is read: count it, and outline once all are. */
    advanceSummary(e) {
        const s = this.summaries.get(e.id);
        if (!s || s.phase !== 'reading')
            return;
        const prefix = `${e.id}:`;
        const left = this.queue.filter((q) => q.tk.startsWith(prefix)).length + [...this.running].filter((tk) => tk.startsWith(prefix)).length;
        s.done = Math.max(0, s.total - left);
        if (!left) {
            s.phase = 'outlining';
            this.queueOutline(e);
        }
        this.bumpHome();
    }
    finishSummary(path, ok) {
        this.forced.delete(path);
        const e = this.sessions.get(path);
        const s = e && this.summaries.get(e.id);
        if (!s || s.phase !== 'outlining')
            return;
        s.phase = ok ? 'done' : 'error';
        s.error = ok ? null : (this.info.error ?? '没能整理这个会话，看一下观察员日志。');
        this.bumpHome();
    }
    /* ---------------------------------------------------------------- distill */
    enqueue(e, index, live, force = false) {
        if (!(force ? this.runner : this.info.llm === 'on') || !e.digest)
            return;
        const t = e.digest.turns.find((x) => x.index === index);
        if (!t || (!t.reply && t.steps.length === 0))
            return;
        const tk = turnKey(e.id, index);
        const have = this.distills.get(tk);
        if (have && have.hash === t.hash)
            return;
        if (this.running.has(tk))
            return;
        const existing = this.queue.find((q) => q.tk === tk);
        if (existing) {
            existing.live ||= live;
            return;
        }
        this.queue.push({ tk, path: e.path, index, live, time: t.timestamp });
        this.info.queue = this.load();
    }
    backfill() {
        if (this.info.llm !== 'on')
            return;
        for (const p of this.projects.values()) {
            const turns = [];
            for (const path of p.sessions) {
                const e = this.sessions.get(path);
                if (!e?.digest)
                    continue;
                const last = e.digest.turns.length - 1;
                e.digest.turns.forEach((t, i) => {
                    if (i === last && Date.now() - e.mtimeMs < IDLE_DONE_MS)
                        return;
                    if (!this.distills.has(turnKey(e.id, t.index)))
                        turns.push({ e, index: t.index, time: t.timestamp });
                });
            }
            turns.sort((a, b) => (a.time < b.time ? 1 : -1));
            for (const t of turns.slice(0, this.config.observer.backfillTurns))
                this.enqueue(t.e, t.index, false);
            const recent = [...p.sessions]
                .map((s) => this.sessions.get(s))
                .filter((e) => !!e?.digest)
                .sort((a, b) => b.mtimeMs - a.mtimeMs)
                .slice(0, this.config.observer.backfillOutlines);
            for (const e of recent)
                this.wantOutline(e);
        }
        this.pump();
    }
    /**
     * Queue a session for an outline once it has gone quiet and the observer has
     * read its finished turns, unless the outline on hand is already up to date.
     */
    wantOutline(e) {
        const d = e.digest;
        if (!this.runner || !d?.turns.length)
            return;
        const last = d.turns[d.turns.length - 1];
        if (Date.now() - e.mtimeMs < IDLE_DONE_MS && !this.hookDone.has(turnKey(e.id, last.index)))
            return;
        const prefix = `${e.id}:`;
        if (this.queue.some((q) => q.tk.startsWith(prefix)) || [...this.running].some((tk) => tk.startsWith(prefix)))
            return;
        if (this.outlines.get(e.id)?.hash === outlineHash(d, (i) => this.distills.has(turnKey(e.id, i))))
            return;
        if (this.outlining.has(e.path) || this.outlineQueue.includes(e.path))
            return;
        this.outlineQueue.push(e.path);
        this.info.queue = this.load();
    }
    load() {
        return this.queue.length + this.running.size + this.outlineQueue.length + this.outlining.size;
    }
    pump() {
        if (!this.runner)
            return;
        const busy = () => this.running.size + this.outlining.size;
        while (busy() < 2 && this.queue.length) {
            // Live turns first, newest first.
            this.queue.sort((a, b) => Number(b.live) - Number(a.live) || (a.time < b.time ? 1 : -1));
            const task = this.queue.shift();
            this.running.add(task.tk);
            void this.distill(task).finally(() => {
                this.running.delete(task.tk);
                const e = this.sessions.get(task.path);
                if (e) {
                    this.advanceSummary(e);
                    this.wantOutline(e);
                }
                this.settle();
            });
        }
        // Outlines once the turns they build on are read; one asked for from the home page doesn't wait for other sessions.
        while (busy() < 2 && this.outlineQueue.length) {
            const asked = this.outlineQueue.findIndex((p) => this.forced.has(p) && !this.hasTurnWork(p));
            if (asked < 0 && this.queue.length)
                break;
            const path = this.outlineQueue.splice(asked < 0 ? 0 : asked, 1)[0];
            this.outlining.add(path);
            void this.outline(path)
                .then((ok) => this.finishSummary(path, ok), () => this.finishSummary(path, false))
                .finally(() => {
                this.outlining.delete(path);
                this.settle();
            });
        }
        this.info.queue = this.load();
    }
    settle() {
        this.info.queue = this.load();
        if (this.load() === 0) {
            this.setActivity(null);
            void this.refreshHabits();
        }
        this.pump();
    }
    /** The observer's outline of one session: short input titles, results and their key steps. */
    async outline(path) {
        const e = this.sessions.get(path);
        const d = e?.digest;
        const p = e && this.projects.get(e.projectKey);
        if (!e || !d || !p || !this.runner)
            return false;
        this.rebuild(p);
        const ctx = p.topology && outlineContext(p.topology, e.id);
        if (!ctx)
            return false;
        let ok = false;
        const hash = outlineHash(d, (i) => this.distills.has(turnKey(e.id, i)));
        this.setActivity(`观察员正在整理：${d.title ?? p.name}`);
        try {
            const r = await this.runner.run(buildOutlinePrompt(ctx, this.config.lang), OUTLINE_SCHEMA, `观察员 · 整理 ${p.name} 的一次会话`);
            const o = validateOutline(r.data, ctx, hash, r.model);
            this.outlines.set(e.id, o);
            saveOutline(o);
            this.info.error = null;
            ok = true;
        }
        catch (err) {
            this.info.error = `整理「${d.title ?? p.name}」失败：${err.message}`.slice(0, 300);
            this.log(this.info.error);
        }
        this.scheduleRebuild(p.key, 50);
        return ok;
    }
    async distill(task) {
        const e = this.sessions.get(task.path);
        const d = e?.digest;
        const t = d?.turns.find((x) => x.index === task.index);
        if (!e || !d || !t || !this.runner)
            return;
        const p = this.projects.get(e.projectKey);
        if (!p)
            return;
        this.setActivity(`观察员正在解读：${t.title}`);
        this.scheduleRebuild(p.key, 50);
        const recent = (p.topology?.nodes ?? [])
            .filter((n) => n.type === 'intent' && n.time < t.timestamp)
            .slice(-10)
            .map((n) => ({ id: n.id, title: n.title, domain: n.domain, when: n.time }));
        const units = d.units
            .filter((u) => (u.turnLines[t.index] ?? 0) > 0)
            .sort((a, b) => (b.turnLines[t.index] ?? 0) - (a.turnLines[t.index] ?? 0))
            .map((u) => ({ unit: u, explained: loadExplain(u.explainKey) }));
        const next = d.turns.find((x) => x.index > t.index);
        const ctx = { project: p.name, lang: this.config.lang, recent, session: d, turn: t, nextPrompt: next?.prompt ?? null, units };
        try {
            const r = await this.runner.run(buildDistillPrompt(ctx), DISTILL_SCHEMA, `观察员 · ${p.name} 第 ${t.index} 轮`);
            const out = validateDistill(r.data, ctx);
            this.distills.set(task.tk, out);
            const dir = join(observerDir(), 'distill', e.id);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${t.index}.json`), JSON.stringify(out));
            for (const [key, ex] of Object.entries(out.artifacts)) {
                const u = d.units.find((x) => x.key === key);
                if (u)
                    saveExplain(u.explainKey, ex);
            }
            this.info.error = null;
            this.info.provider = r.provider;
        }
        catch (err) {
            this.info.error = `解读「${t.title}」失败：${err.message}`.slice(0, 300);
            this.log(this.info.error);
        }
        this.scheduleRebuild(p.key, 50);
    }
    async refreshHabits() {
        if (!this.runner || this.habitsRunning)
            return;
        const tops = [...this.projects.values()].map((p) => p.topology).filter((t) => !!t);
        const intents = tops.flatMap((t) => t.nodes.filter((n) => n.type === 'intent' && n.by === 'llm').map((n) => ({ n, project: t.project.name, key: t.project.key })));
        if (intents.length < 8)
            return;
        if (intents.length - this.habits.intents < 8 && Date.now() - this.habits.at < 86400_000)
            return;
        this.habitsRunning = true;
        try {
            const recent = intents.sort((a, b) => (a.n.time < b.n.time ? 1 : -1)).slice(0, 80);
            const prompt = buildHabitPrompt(this.config.lang, recent.map(({ n, project }) => ({ id: n.id, project, title: n.title, domain: n.domain, when: n.time, metrics: { ...n.metrics } })));
            const r = await this.runner.run(prompt, HABIT_SCHEMA, '观察员 · 使用习惯');
            const ids = new Set(recent.map((x) => x.n.id));
            const keyOf = new Map(recent.map((x) => [x.n.id, x.key]));
            /** The project most of an insight's intents come from, if it is a clear majority. */
            const majority = (list) => {
                const count = new Map();
                for (const id of list) {
                    const k = keyOf.get(id);
                    if (k)
                        count.set(k, (count.get(k) ?? 0) + 1);
                }
                const best = [...count].sort((a, b) => b[1] - a[1])[0];
                return best && best[1] * 2 > list.length ? best[0] : null;
            };
            const raw = (r.data?.insights ?? []);
            const insights = (Array.isArray(raw) ? raw : [])
                .filter((x) => typeof x.title === 'string' && x.title)
                .slice(0, 4)
                .map((x) => ({
                title: String(x.title),
                detail: String(x.detail ?? ''),
                domain: typeof x.domain === 'string' && x.domain !== 'none' ? x.domain : null,
                intentIds: (Array.isArray(x.intentIds) ? x.intentIds : []).map(String).filter((id) => ids.has(id)),
            }))
                .map((x) => ({ ...x, projectKey: majority(x.intentIds) }));
            this.habits = { insights, intents: intents.length, at: Date.now() };
            writeFileSync(join(observerDir(), 'habits.json'), JSON.stringify(this.habits));
            this.homeRev++;
            for (const w of this.homeWaiters)
                w();
            this.homeWaiters.clear();
        }
        catch (err) {
            this.log(`习惯总结失败：${err.message}`);
        }
        finally {
            this.habitsRunning = false;
        }
    }
    activityTimer = null;
    /** What the page shows as "正在…"; transient messages clear themselves. */
    setActivity(a, ttlMs = 0) {
        this.info.activity = a;
        if (this.activityTimer)
            clearTimeout(this.activityTimer);
        this.activityTimer = null;
        if (a && ttlMs) {
            this.activityTimer = setTimeout(() => {
                if (this.info.activity === a) {
                    this.info.activity = this.running.size ? this.info.activity : null;
                    this.homeRev++;
                    for (const w of this.homeWaiters)
                        w();
                    this.homeWaiters.clear();
                }
            }, ttlMs);
        }
    }
    /* ----------------------------------------------------------- review jobs */
    /** Starts filling a review story in the background; returns the job. */
    startReview(story, staticPath, topology = null, useLlm = true) {
        const id = randomBytes(6).toString('hex');
        const job = { id, story, staticPath, topology, rev: 1, done: false, waiters: new Set(), createdAt: Date.now() };
        story.live = { url: `${this.baseUrl()}r/${id}/`, staticPath, startedAt: new Date().toISOString() };
        this.jobs.set(id, job);
        const bump = () => {
            job.rev++;
            for (const w of job.waiters)
                w();
            job.waiters.clear();
        };
        void (async () => {
            // Follow the story's sessions (even older ones), so their outline is made and the map stays live.
            for (const ss of story.sessions)
                if (ss.transcriptPath && ![...this.sessions.values()].some((e) => e.id === ss.id))
                    await this.ingest(ss.transcriptPath, { initial: true });
            for (const ss of story.sessions) {
                const e = [...this.sessions.values()].find((x) => x.id === ss.id);
                if (e)
                    this.wantOutline(e);
            }
            this.pump();
            // The model is used only when it is switched on: a review opened from the map follows the config.
            if (useLlm) {
                try {
                    await enrichStory(story, this.config, (m) => this.log(`[审阅 ${story.repo.name}] ${m}`), bump);
                }
                catch (e) {
                    story.llm = { ...story.llm, status: 'error', error: e.message };
                }
            }
            else
                story.llm = { status: 'off', provider: null, model: null, error: null, progress: null };
            // The saved page should carry the outline: wait for it a while if it is being made.
            const paths = new Set([...this.sessions.values()].filter((e) => story.sessions.some((ss) => ss.id === e.id)).map((e) => e.path));
            for (let waited = 0; waited < 360_000 && [...paths].some((x) => this.outlining.has(x) || this.outlineQueue.includes(x)); waited += 2000)
                await new Promise((r) => setTimeout(r, 2000));
            const live = story.live;
            story.live = null;
            try {
                mkdirSync(dirname(staticPath), { recursive: true });
                const topo = this.mapFor(job);
                writeFileSync(staticPath, renderHtml(story, topo ? offlineTopology(topo) : null));
            }
            catch (e) {
                this.log(`写审阅页失败：${e.message}`);
            }
            story.live = live;
            job.done = true;
            bump();
        })();
        // Forget old jobs.
        for (const [k, j] of this.jobs)
            if (j.done && Date.now() - j.createdAt > 6 * 3600_000)
                this.jobs.delete(k);
        return job;
    }
    /** A review's work map: the observer's live one when it follows the story's sessions, else the one sent along. */
    mapFor(job) {
        const t = this.topology(projectKey(storyProjectRoot(job.story, repoRoot)))?.topology;
        return t && job.story.sessions.some((ss) => t.sessions.some((x) => x.id === ss.id)) ? t : job.topology;
    }
    /** Builds and starts a review for one observed session. */
    reviewSession(key, sessionId) {
        const p = this.projects.get(key);
        if (!p || !p.isGit)
            return null;
        const entry = [...p.sessions].map((s) => this.sessions.get(s)).find((e) => e?.id === sessionId);
        if (!entry)
            return null;
        const story = buildStory({ repoPath: p.root, config: this.config, transcripts: [entry.path] });
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const staticPath = join(homeDataDir(), 'reviews', `${p.name.replace(/[^\p{L}\p{N}._-]+/gu, '_')}-${stamp}.html`);
        return this.startReview(story, staticPath, null, this.config.llm.enabled && this.config.llm.provider !== 'off');
    }
    liveState(job) {
        const s = job.story;
        return {
            rev: job.rev,
            done: job.done,
            patch: {
                headline: s.headline,
                risks: s.risks,
                requirements: s.requirements,
                claims: s.claims,
                groups: s.groups,
                summary: s.summary,
                files: s.files,
                units: s.units,
                links: s.links,
                tour: s.tour,
                insights: s.insights,
                llm: s.llm,
                live: job.done ? null : s.live,
            },
        };
    }
}
/** Reads the session's working directory from the first records of a transcript. */
export function readCwd(path, config) {
    return config ? sessionCwd(path, config) : sessionCwd(path, loadConfig().config);
}
/** "DeepSeek 深度求索 · deepseek-v4-pro", "Claude Code". */
function modelLabel(provider, model, config) {
    if (!provider)
        return null;
    const preset = presetOf(provider);
    const CLI = { 'claude-code': 'Claude Code', codex: 'Codex（ChatGPT 账号）', 'gemini-cli': 'Gemini CLI', 'qwen-code': 'Qwen Code', agy: 'agy' };
    const name = CLI[provider] ?? preset?.label ?? provider;
    const m = model ?? config.llm.model ?? preset?.defaultModel ?? null;
    return m ? `${name} · ${m}` : name;
}
