import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { claudeProjectRoots, configPath, homeDataDir, loadConfig, writeDefaultConfig } from './config.js';
import { repoRoot } from './git.js';
import { renderHtml, renderTopologyHtml, storyFromHtml } from './html.js';
import { writeShare } from './share.js';
import { detectProviders, enrichStory } from './llm/index.js';
import { call, clearState, ensureObserver, logPath, readState, running, writeState } from './observer/client.js';
import { buildDigest } from './observer/digest.js';
import { Observer, observerDir } from './observer/observer.js';
import { listAllSessions, sessionCwd, SOURCES } from './adapters/sources.js';
import { importsRoot } from './adapters/chat.js';
import { CHAT_SOURCES, importExport } from './importers.js';
import { isInside } from './paths.js';
import { startServer } from './observer/server.js';
import { buildTopology, projectKey, storyProjectRoot, turnKey } from './observer/topology.js';
import { buildOutlinePrompt, loadOutline, OUTLINE_SCHEMA, outlineContext, outlineHash, saveOutline, validateOutline } from './observer/outline.js';
import { createRunner } from './llm/runner.js';
import { PRODUCT } from './product.js';
import { runSetup } from './setup.js';
import { PRESETS } from './llm/catalog.js';
import { buildStory, listSessions } from './story.js';
import { readdirSync, statSync } from 'node:fs';
import { basename } from 'node:path';
const HELP = `${PRODUCT.nameZh} ${PRODUCT.nameEn} ${PRODUCT.version} —— 旁观你和 AI 的每一次协作，沉淀成可回看的工作脑图

会话来源：Claude Code、Codex、DeepSeek Harness（自动发现），ChatGPT、DeepSeek、Claude 网页/App 的对话（import 导入）

用法
  ${PRODUCT.cli}                      同 observe：启动观察员，打开页面；在页面上选一个会话，点「一键总结」
  ${PRODUCT.cli} observe              启动观察员（后台常驻）并打开「你的 AI 轨迹」
  ${PRODUCT.cli} setup                选模型：已登录的 Claude Code / Codex / Gemini CLI（不用 key），或填一个 API key
                              --auto-read / --no-auto-read：观察员要不要在后台自动解读每一轮新对话（默认不，只在点「一键总结」时调用模型）
  ${PRODUCT.cli} observe start|stop|status|open
  ${PRODUCT.cli} review [仓库路径]     打开最近一次会话的工作脑图，代码改动在最深一层（AI 解读实时填充）
  ${PRODUCT.cli} topo [仓库路径]       把一个项目的工作脑图存成离线 HTML（加 --llm：先让观察员整理最近 5 个会话，--last <n> 改数量）
  ${PRODUCT.cli} share <目录> <仓库…|会话页.html…>
                              把项目脑图和会话页导出到一个可以直接分享的文件夹：index.html、脑图/、会话/、文件/（预览用到的成果副本）。
                              家目录换成 ~，密钥和邮箱打码；不调用模型
  ${PRODUCT.cli} import <导出文件…>    导入 ChatGPT、DeepSeek、Claude 的账号导出（zip 或文件夹），对话也画成脑图
  ${PRODUCT.cli} topo chatgpt|deepseek|claude   导入的对话的脑图（最近 40 个）
  ${PRODUCT.cli} sessions [仓库路径]   列出改过本仓库的 agent 会话
  ${PRODUCT.cli} setup                选模型提供方、填 API key、选模型（Claude、OpenAI、Gemini、DeepSeek、豆包、通义、Kimi、智谱、MiniMax、混元、文心、硅基流动、OpenRouter、Ollama、任意 OpenAI 兼容接口）
                              脚本里：setup --provider <id> --key-stdin [--model <模型>] [--base-url <地址>] [--test]；setup --list 看全部
  ${PRODUCT.cli} doctor               检查会话目录、模型提供方、观察员
  ${PRODUCT.cli} config [--init]      显示（或创建）配置文件

review 选项
  --session <id>     指定会话（id 或前缀，可重复）
  --last <n>         合并最近 n 个会话（默认 1）
  --base <ref>       对比基准（默认：会话开始前的最后一个提交）
  --llm [提供方]     指定模型提供方：auto；已登录的命令行 claude-code、codex、gemini-cli、qwen-code、agy（不用 key）；或 setup --list 里的 API 编号
  --no-llm           只用规则
  --wait             在当前终端等模型解读完，再打开离线页面（不经过观察员）
  --out <file.html>  页面保存位置（默认 ~/${PRODUCT.homeDir}/reviews/）
  --json <file|->    输出 Story JSON（会等模型解读完）
  --no-open          不自动打开浏览器
  --claude-dir <dir> 额外的 Claude Code 配置目录（可重复）
  -q, --quiet        少输出

环境变量
  ${PRODUCT.envPrefix}_LLM=<提供方>  ${PRODUCT.envPrefix}_LLM_MODEL=<模型>  ${PRODUCT.envPrefix}_CONFIG=<配置文件路径>
`;
const BOOL_FLAGS = new Set(['no-open', 'no-llm', 'quiet', 'q', 'help', 'h', 'version', 'v', 'init', 'wait', 'key-stdin', 'test', 'no-test', 'list']);
const PROVIDER_IDS = new Set(['auto', 'off', 'claude-code', 'codex', 'gemini-cli', 'qwen-code', 'agy', ...PRESETS.map((p) => p.id)]);
function parseArgs(argv) {
    const flags = new Map();
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('-')) {
            let [name, value] = a.replace(/^--?/, '').split(/=(.*)/s);
            if (value === undefined && !BOOL_FLAGS.has(name)) {
                const next = argv[i + 1];
                if (name === 'llm') {
                    if (next && !next.startsWith('-') && PROVIDER_IDS.has(next))
                        value = argv[++i];
                    else
                        value = '';
                }
                else if (next !== undefined && !next.startsWith('-'))
                    value = argv[++i];
                else
                    value = '';
            }
            flags.set(name, [...(flags.get(name) ?? []), value ?? '']);
        }
        else
            positional.push(a);
    }
    const cmd = positional.shift() ?? '';
    return { cmd, positional, flags };
}
export async function main(argv) {
    const args = parseArgs(argv);
    const has = (n) => args.flags.has(n);
    const one = (n) => args.flags.get(n)?.at(-1);
    const many = (n) => args.flags.get(n) ?? [];
    if (has('version') || has('v')) {
        console.log(PRODUCT.version);
        return 0;
    }
    if (has('help') || has('h') || args.cmd === 'help') {
        console.log(HELP);
        return 0;
    }
    // No command: the out-of-the-box path — start the observer and open its page.
    if (!args.cmd)
        args.cmd = 'observe';
    const quiet = has('quiet') || has('q');
    const log = (m) => !quiet && console.error(`· ${m}`);
    const { config, path: cfgPath, exists: cfgExists } = loadConfig();
    const repoPath = resolve(args.positional[0] ?? process.cwd());
    const extraClaudeDirs = many('claude-dir');
    switch (args.cmd) {
        case 'review': {
            const llmFlag = one('llm');
            const useLlm = has('no-llm') ? false : has('llm') ? true : config.llm.enabled;
            if (llmFlag)
                config.llm.provider = llmFlag;
            const story = buildStory({
                repoPath,
                config,
                sessionIds: many('session').filter(Boolean),
                last: one('last') ? Number(one('last')) : undefined,
                base: one('base') || undefined,
                extraClaudeDirs,
                log,
            });
            const out = one('out') ? resolve(one('out')) : defaultOutPath(story);
            mkdirSync(join(out, '..'), { recursive: true });
            const json = one('json');
            const foreground = has('wait') || json !== undefined || has('no-open');
            let map;
            const mapOf = () => (map === undefined ? (map = sessionTopology(story, config, log)) : map);
            if (useLlm && config.llm.provider !== 'off' && !foreground) {
                // Hand the story to the observer: the page opens at once and fills in live.
                try {
                    const st = await ensureObserver();
                    const r = await call(st, 'POST', 'api/review', { story, staticPath: out, topology: mapOf() }, 15_000);
                    const data = r.data;
                    if (r.status !== 200 || !data.url)
                        throw new Error(data.error ?? `HTTP ${r.status}`);
                    printSummary(story, out, quiet, true);
                    console.log(`实时页面：${data.url}`);
                    console.log(`（AI 正在后台逐个解读构件，页面会自动填充；完成后保存到上面的文件）`);
                    openInBrowser(data.url);
                    return 0;
                }
                catch (e) {
                    log(`观察员不可用（${e.message}），改为在当前终端等待模型`);
                }
            }
            if (useLlm && config.llm.provider !== 'off') {
                let last = '';
                await enrichStory(story, config, log, () => {
                    const p = story.llm.progress;
                    const line = p ? `模型进度 ${p.done}/${p.total}` : '';
                    if (line && line !== last && !quiet)
                        console.error(`· ${line}`);
                    last = line;
                });
            }
            if (json !== undefined) {
                const text = JSON.stringify(story, null, 2);
                if (json === '-' || json === '')
                    process.stdout.write(text + '\n');
                else
                    writeFileSync(resolve(json), text + '\n');
            }
            if (useLlm && config.llm.provider !== 'off')
                map = await outlinedSessionTopology(story, config, log);
            writeFileSync(out, renderHtml(story, mapOf()));
            printSummary(story, out, quiet);
            if (!has('no-open'))
                openInBrowser(out);
            return 0;
        }
        case 'observe': {
            const sub = args.positional[0] ?? '';
            if (sub === 'run')
                return await runObserver(config);
            if (sub === 'stop') {
                const st = readState();
                if (!st) {
                    console.log('观察员没有在运行。');
                    return 0;
                }
                try {
                    process.kill(st.pid, 'SIGTERM');
                    console.log(`已停止观察员（pid ${st.pid}）。`);
                }
                catch {
                    console.log('观察员已经不在运行。');
                }
                clearState(st.pid);
                return 0;
            }
            if (sub === 'status') {
                const st = await running();
                if (!st) {
                    console.log(`观察员没有在运行。用 \`${PRODUCT.cli} observe\` 启动。`);
                    return 0;
                }
                const r = await call(st, 'GET', 'api/status');
                const d = r.data;
                console.log(`观察员运行中（pid ${st.pid}，自 ${fmtTime(st.startedAt)}）`);
                console.log(`  页面：${d.url}`);
                console.log(`  项目 ${d.projects} 个 · 会话 ${d.sessions} 个 · 待解读 ${d.queue} 轮 · 自动解读 ${d.llm === 'on' ? `开（${d.provider ?? ''}）` : '关（点「一键总结」时才调用模型）'}`);
                if (d.activity)
                    console.log(`  正在：${d.activity}`);
                if (d.error)
                    console.log(`  最近错误：${d.error}`);
                console.log(`  日志：${logPath()}`);
                return 0;
            }
            const st = await ensureObserver();
            const url = `http://127.0.0.1:${st.port}/${st.token}/`;
            if (sub === 'start' && quiet)
                return 0;
            console.log(`观察员运行中：${url}`);
            if (sub !== 'start') {
                console.log(`在页面上选一个会话，点「一键总结」。还没配置模型的话先运行 ${PRODUCT.cli} setup（已登录的 Claude Code、Codex 等不用 key）。`);
                console.log(`所有命令：${PRODUCT.cli} help`);
            }
            if (sub !== 'start' && !has('no-open'))
                openInBrowser(url);
            return 0;
        }
        case 'hook': {
            // Called by agent hooks: must be fast, silent, and never fail the agent.
            if (process.env[`${PRODUCT.envPrefix}_CHILD`])
                return 0;
            const event = args.positional[0] ?? '';
            let payload = {};
            try {
                const text = await readStdin(800);
                payload = text ? JSON.parse(text) : {};
            }
            catch {
                payload = {};
            }
            try {
                let st = await running();
                if (!st && /start/i.test(event))
                    st = await ensureObserver(6000);
                if (st)
                    await call(st, 'POST', 'api/hook', { event, payload }, 1000);
            }
            catch {
                /* never block the agent */
            }
            return 0;
        }
        case 'import': {
            if (args.positional.length === 0) {
                console.log(`把聊天应用的对话导入${PRODUCT.nameZh}：${PRODUCT.cli} import <导出的 zip 或解压后的文件夹>…\n`);
                for (const s of Object.values(CHAT_SOURCES))
                    console.log(`  ${s.label.padEnd(9)} ${s.how}`);
                console.log(`\n导入后：观察员会自动显示最近 ${config.observer.days} 天的对话；全部对话的脑图用 ${PRODUCT.cli} topo chatgpt（或 deepseek、claude）`);
                return 0;
            }
            const forced = one('source');
            if (forced && !(forced in CHAT_SOURCES)) {
                console.error(`--source 可选：${Object.keys(CHAT_SOURCES).join('、')}`);
                return 2;
            }
            let failed = 0;
            for (const input of args.positional) {
                try {
                    const r = importExport(resolve(input), { source: forced, recentDays: config.observer.days });
                    console.log(`${r.label}：导入 ${r.written} 个对话${r.skipped ? `（跳过 ${r.skipped} 个空对话）` : ''}，最近一次 ${r.newest?.slice(0, 10) ?? '—'}`);
                    console.log(`  保存在 ${r.folder}`);
                    console.log(`  最近 ${config.observer.days} 天的 ${r.recent} 个会出现在观察员里；全部对话的脑图：${PRODUCT.cli} topo ${r.source}`);
                }
                catch (e) {
                    failed++;
                    console.error(`${input}：${e.message}`);
                }
            }
            return failed ? 1 : 0;
        }
        case 'topo': {
            const alias = args.positional[0] && args.positional[0] in CHAT_SOURCES ? join(importsRoot(), CHAT_SOURCES[args.positional[0]].folder) : null;
            if (alias && !existsSync(alias)) {
                console.error(`还没有导入 ${args.positional[0]} 的对话：${PRODUCT.cli} import <导出文件>`);
                return 2;
            }
            const root = alias ?? repoRoot(repoPath) ?? repoPath;
            const snap = readSnapshot(root, config, log);
            if (one('llm'))
                config.llm.provider = one('llm');
            if (has('llm') && config.llm.provider !== 'off') {
                // The most recent sessions, newest first (one model call each, cached).
                const ids = [...snap.digests].sort((a, b) => (a.endedAt < b.endedAt ? 1 : -1)).slice(0, Number(one('last') ?? 5) || 5).map((d) => d.id);
                const made = await outlineSnapshot(snap, config, log, ids);
                if (!quiet)
                    console.error(`· 整理了 ${made} 个会话`);
            }
            const html = renderTopologyHtml(topologyOf(snap));
            const outPath = one('out') ? resolve(one('out')) : join(homeDataDir(), 'topology', `${basename(root).replace(/[^\p{L}\p{N}._-]+/gu, '_')}.html`);
            mkdirSync(join(outPath, '..'), { recursive: true });
            writeFileSync(outPath, html);
            console.log(`轨迹拓扑：${outPath}`);
            if (!has('no-open'))
                openInBrowser(outPath);
            return 0;
        }
        case 'sessions': {
            const list = listSessions({ repoPath, config, extraClaudeDirs });
            if (list.length === 0) {
                console.log('没有找到改过这个仓库的会话。');
                console.log(`查找的目录：${[...claudeProjectRoots(config, extraClaudeDirs), ...SOURCES.filter((x) => x.agent !== 'claude-code' && x.agent !== 'chat').flatMap((x) => x.roots(config))].join('、') || '（无）'}`);
                return 0;
            }
            for (const s of list) {
                console.log(`${s.id}  ${fmtTime(s.endedAt)}  ${s.agentLabel}  ${String(s.turns).padStart(3)} 轮  ${String(s.opsInRepo).padStart(4)} 处改动  ${s.title ?? ''}`);
            }
            return 0;
        }
        case 'share': {
            const [dest, ...items] = args.positional;
            if (!dest || !items.length) {
                console.error(`用法：${PRODUCT.cli} share <输出目录> <仓库路径或保存的会话页.html> [更多…]`);
                return 1;
            }
            const pages = [];
            for (const item of items.map((x) => resolve(x))) {
                if (/\.html?$/i.test(item)) {
                    const story = existsSync(item) ? storyFromHtml(readFileSync(item, 'utf8')) : null;
                    if (!story) {
                        console.error(`不是会话页，跳过：${item}`);
                        continue;
                    }
                    const name = basename(item).replace(/\.html?$/i, '').replace(/-\d{8}-\d{6}$|-v\d+(?:\.\d+)*$/, '');
                    pages.push({ kind: 'session', name, story, topology: sessionTopology(story, config, log) });
                }
                else {
                    const root = repoRoot(item) ?? item;
                    if (!existsSync(root)) {
                        console.error(`找不到：${item}`);
                        continue;
                    }
                    pages.push({ kind: 'map', name: basename(root), topology: topologyOf(readSnapshot(root, config, log)) });
                }
            }
            if (!pages.length)
                return 1;
            const out = resolve(dest);
            const r = writeShare(out, pages, config, log);
            console.log(`分享文件夹：${out}`);
            console.log(`  ${r.pages} 个页面，带了 ${r.files} 个文件（${(r.bytes / 1048576).toFixed(1)} MB）；入口：${r.index}`);
            for (const s of r.skipped.slice(0, 12))
                console.log(`  没带：${s}`);
            if (r.skipped.length > 12)
                console.log(`  还有 ${r.skipped.length - 12} 项没带`);
            if (!has('no-open'))
                openInBrowser(r.index);
            return 0;
        }
        case 'doctor': {
            console.log(`配置文件：${cfgPath}${cfgExists ? '' : '（不存在，使用默认值）'}`);
            const roots = claudeProjectRoots(config, extraClaudeDirs);
            console.log(`Claude Code 会话目录：${roots.length ? '\n  ' + roots.join('\n  ') : '（没有找到，设置 agents.claude-code.configDirs）'}`);
            console.log(`模型：${config.llm.enabled ? '默认开启' : '默认关闭（用 --llm 开启）'}，提供方 ${config.llm.provider}${config.llm.model ? `，模型 ${config.llm.model}` : ''}，并发 ${config.llm.concurrency}`);
            const found = await detectProviders(config);
            for (const p of found)
                if (p.available || p.name === config.llm.provider)
                    console.log(`  ${p.available ? '✓' : '✗'} ${p.name.padEnd(12)} ${p.detail}`);
            const idle = found.filter((p) => !p.available && p.name !== config.llm.provider).length;
            if (idle)
                console.log(`  其余 ${idle} 个提供方没有配置（${PRODUCT.cli} setup）`);
            const st = await running();
            console.log(`观察员：${st ? `运行中 http://127.0.0.1:${st.port}/${st.token}/` : '未运行'}；逐轮解读${config.observer.llm ? '开启' : '关闭'}，观察最近 ${config.observer.days} 天`);
            return 0;
        }
        case 'setup': {
            return runSetup(config, { provider: one('provider'), model: one('model'), baseUrl: one('base-url'), keyStdin: has('key-stdin'), test: has('test') ? true : has('no-test') ? false : null, list: has('list'), removeKey: one('remove-key'), autoRead: has('auto-read') ? true : has('no-auto-read') ? false : null }, cfgPath);
        }
        case 'config': {
            if (has('init')) {
                if (existsSync(cfgPath))
                    console.log(`已存在：${cfgPath}`);
                else {
                    writeDefaultConfig(cfgPath);
                    console.log(`已创建：${cfgPath}`);
                }
            }
            console.log(`配置文件：${configPath()}`);
            console.log(JSON.stringify(config, null, 2));
            return 0;
        }
        default:
            console.error(`未知命令：${args.cmd}\n`);
            console.log(HELP);
            return 2;
    }
}
async function runObserver(config) {
    const existing = await running();
    if (existing && existing.pid !== process.pid) {
        console.error(`观察员已在运行（pid ${existing.pid}）`);
        return 0;
    }
    const log = (m) => console.error(`[${new Date().toISOString()}] ${m}`);
    const obs = new Observer(config, log);
    obs.port = await startServer(obs, config.observer.port);
    writeState({ pid: process.pid, port: obs.port, token: obs.token, startedAt: new Date().toISOString(), version: PRODUCT.version });
    log(`观察员已启动：${obs.baseUrl()}`);
    const shutdown = () => {
        obs.stop();
        clearState(process.pid);
        process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    await obs.start();
    return await new Promise(() => { });
}
/** The work map behind a session page: the story's own sessions, in the project they ran in (any age). */
export function sessionTopology(story, config, log) {
    const paths = story.sessions.map((ss) => ss.transcriptPath).filter((p) => existsSync(p));
    if (!paths.length)
        return null;
    try {
        return snapshotTopology(storyProjectRoot(story, repoRoot), config, log, paths);
    }
    catch (e) {
        log(`生成工作脑图失败（${e.message}），页面只显示代码改动`);
        return null;
    }
}
/** The session's work map, after having the observer model outline the session if that is not done yet. */
export async function outlinedSessionTopology(story, config, log) {
    const paths = story.sessions.map((ss) => ss.transcriptPath).filter((p) => existsSync(p));
    if (!paths.length)
        return null;
    try {
        const snap = readSnapshot(storyProjectRoot(story, repoRoot), config, log, paths);
        await outlineSnapshot(snap, config, log, snap.digests.map((d) => d.id));
        return topologyOf(snap);
    }
    catch (e) {
        log(`生成工作脑图失败（${e.message}），页面只显示代码改动`);
        return null;
    }
}
/**
 * Outlines the given sessions that have none, or an out-of-date one (one
 * model call each, cached on disk like the observer's). Returns how many it made.
 */
async function outlineSnapshot(snap, config, log, sessionIds) {
    const hashOf = (d) => outlineHash(d, (i) => snap.distills.has(turnKey(d.id, i)));
    const todo = snap.digests.filter((d) => sessionIds.includes(d.id) && snap.outlines.get(d.id)?.hash !== hashOf(d));
    if (!todo.length)
        return 0;
    const runner = await createRunner(config, log);
    if ('error' in runner) {
        log(`没有整理会话（${runner.error}）`);
        return 0;
    }
    const t = topologyOf(snap);
    let made = 0;
    await Promise.all(todo.map(async (d) => {
        const ctx = outlineContext(t, d.id);
        if (!ctx)
            return;
        try {
            const r = await runner.run(buildOutlinePrompt(ctx, config.lang), OUTLINE_SCHEMA, `整理会话「${d.title ?? d.id.slice(0, 8)}」`);
            const o = validateOutline(r.data, ctx, hashOf(d), r.model);
            saveOutline(o);
            snap.outlines.set(d.id, o);
            made++;
        }
        catch (e) {
            log(`整理会话「${d.title ?? d.id.slice(0, 8)}」失败：${e.message}`);
        }
    }));
    return made;
}
/**
 * A static topology of one project and whatever the observer already distilled:
 * from its recent sessions, or from the given transcripts only.
 */
export function snapshotTopology(root, config, log, transcripts) {
    return topologyOf(readSnapshot(root, config, log, transcripts));
}
function topologyOf(s) {
    return buildTopology({
        key: projectKey(s.root),
        root: s.root,
        name: basename(s.root),
        isGit: s.isGit,
        digests: s.digests,
        distills: s.distills,
        outlines: s.outlines,
        activeSessions: new Set(),
        pendingTurns: new Set(),
        observer: { state: 'snapshot', llm: 'off', provider: null, queue: 0, activity: null, lastEventAt: null, error: null },
        reviewUrl: () => null,
    });
}
function readSnapshot(root, config, log, transcripts) {
    const isGit = !!repoRoot(root);
    const digests = [];
    const distills = new Map();
    const outlines = new Map();
    const since = Date.now() - config.observer.days * 86400_000;
    const paths = transcripts ?? [];
    if (!transcripts) {
        // Chat-app imports are browsed as a whole folder, not just the recent window.
        const chats = isInside(root, importsRoot());
        for (const f of listAllSessions(config, chats ? 0 : since)) {
            const cwd = sessionCwd(f.path, config);
            if (cwd && (repoRoot(cwd) ?? cwd) === root)
                paths.push(f.path);
            // A whole chat history is too much for one map: the newest 40 conversations.
            if (chats && paths.length >= 40)
                break;
        }
    }
    for (const p of paths) {
        const st = statSync(p);
        log(`读取会话 ${basename(p)}`);
        const dg = buildDigest({ transcriptPath: p, projectRoot: root, isGit, config, mtimeMs: st.mtimeMs, size: st.size });
        digests.push(dg);
        const dir = join(observerDir(), 'distill', dg.id);
        if (existsSync(dir))
            for (const x of readdirSync(dir))
                distills.set(`${dg.id}:${x.replace(/\.json$/, '')}`, JSON.parse(readFileSync(join(dir, x), 'utf8')));
        const o = loadOutline(dg.id);
        if (o)
            outlines.set(dg.id, o);
    }
    return { root, isGit, digests, distills, outlines };
}
function readStdin(timeoutMs) {
    return new Promise((resolve) => {
        if (process.stdin.isTTY)
            return resolve('');
        let text = '';
        const timer = setTimeout(() => resolve(text), timeoutMs);
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => (text += c));
        process.stdin.on('end', () => {
            clearTimeout(timer);
            resolve(text);
        });
    });
}
function defaultOutPath(story) {
    const d = new Date(story.generatedAt);
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const safe = story.repo.name.replace(/[^\p{L}\p{N}._-]+/gu, '_');
    return join(homeDataDir(), 'reviews', `${safe}-${stamp}.html`);
}
function printSummary(s, out, quiet, later = false) {
    console.log(`\n${s.headline.text}`);
    if (!quiet) {
        const icon = { high: '!!', medium: '! ', low: '· ' };
        for (const r of s.risks.slice(0, 6))
            console.log(`  ${icon[r.level]} ${r.title}`);
        if (s.llm.status === 'error')
            console.log(`  （模型补充失败：${s.llm.error}）`);
    }
    console.log(`\n${later ? '完成后保存到' : '页面'}：${out}`);
}
function openInBrowser(path) {
    if (process.env[`${PRODUCT.envPrefix}_NO_BROWSER`])
        return;
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    // Windows: `start "" <path>`; the empty title keeps a quoted path from being taken as the title.
    const args = process.platform === 'win32' ? ['/c', 'start', '""', path.replace(/&/g, '^&')] : [path];
    try {
        spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' }).unref();
    }
    catch {
        /* user can open the printed path */
    }
}
function fmtTime(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
