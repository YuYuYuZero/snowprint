/**
 * Model providers. Three kinds:
 * - agent CLIs the user already has signed in (Claude Code, agy), run
 *   headless in a scratch directory with no tools and structured output;
 * - the Anthropic API through the official SDK;
 * - every other API-key provider over plain HTTP (http.ts, catalog.ts).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRODUCT } from '../product.js';
import { PRESETS, presetOf } from './catalog.js';
import { keyFor } from './credentials.js';
import { httpProvider, parseJsonLoose, withSchema } from './http.js';
/** Full path of a command, or null. Windows: `where` (finds .cmd/.exe shims too). */
export function onPath(cmd) {
    if (cmd.includes('/') || cmd.includes('\\'))
        return existsSync(cmd) ? cmd : null;
    const r = process.platform === 'win32' ? spawnSync('where', [cmd], { encoding: 'utf8' }) : spawnSync('/bin/sh', ['-c', `command -v ${JSON.stringify(cmd)}`], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] || null : null;
}
function runProcess(cmd, args, stdin, timeoutMs) {
    const cwd = mkdtempSync(join(tmpdir(), 'review-llm-'));
    return new Promise((resolvePromise, reject) => {
        // Windows: npm-installed CLIs are .cmd shims, which only start through the shell.
        const shell = process.platform === 'win32' && !/\.exe$/i.test(cmd);
        const child = spawn(shell ? `"${cmd}"` : cmd, shell ? args.map((a) => `"${a.replace(/"/g, '\\"')}"`) : args, { cwd, shell, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, [`${PRODUCT.envPrefix}_CHILD`]: '1' } });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 3000).unref();
            reject(new Error(`${cmd} 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回`));
        }, timeoutMs);
        // Decode as a stream: a multi-byte character can straddle two chunks.
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        child.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            rmSync(cwd, { recursive: true, force: true });
            resolvePromise({ code, stdout, stderr });
        });
        if (stdin !== null)
            child.stdin.end(stdin);
        else
            child.stdin.end();
    });
}
function lastLines(s, n = 4) {
    return s.trim().split('\n').slice(-n).join(' | ').slice(0, 400);
}
export function claudeCodeProvider(config) {
    const cmd = config.agents['claude-code'].command;
    return {
        name: 'claude-code',
        async available() {
            const p = onPath(cmd);
            return p ? { ok: true, detail: `${cmd}（${p}），使用其已登录的账号` } : { ok: false, detail: `找不到命令 ${cmd}（配置 agents.claude-code.command）` };
        },
        async run(prompt, schema, opts) {
            const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--no-session-persistence', '--tools', ''];
            if (opts.model)
                args.push('--model', opts.model);
            const r = await runProcess(cmd, args, prompt, opts.timeoutMs);
            let out;
            try {
                out = JSON.parse(r.stdout);
            }
            catch {
                throw new Error(`Claude Code 没有返回 JSON（退出码 ${r.code}）：${lastLines(r.stderr || r.stdout)}`);
            }
            if (out.is_error === true)
                throw new Error(`Claude Code 报错：${String(out.result ?? out.api_error ?? '').slice(0, 300)}`);
            const data = out.structured_output ?? (typeof out.result === 'string' ? parseJsonLoose(out.result) : null);
            if (!data)
                throw new Error('Claude Code 没有返回结构化结果');
            const models = Object.keys(out.modelUsage ?? {});
            return { data, model: models[0] ?? opts.model };
        },
    };
}
export function agyProvider(config) {
    const cmd = config.agents.agy.command;
    return {
        name: 'agy',
        async available() {
            const p = onPath(cmd);
            return p ? { ok: true, detail: `${cmd}（${p}），使用其已登录的账号` } : { ok: false, detail: `找不到命令 ${cmd}（配置 agents.agy.command）` };
        },
        async run(prompt, schema, opts) {
            const args = ['-p', prompt, '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--disable-slash-commands'];
            if (opts.model)
                args.push('--model', opts.model);
            const r = await runProcess(cmd, args, null, opts.timeoutMs);
            let out;
            try {
                out = JSON.parse(r.stdout);
            }
            catch {
                throw new Error(`agy 没有返回 JSON（退出码 ${r.code}）：${lastLines(r.stderr || r.stdout)}`);
            }
            if (out.error)
                throw new Error(`agy 报错：${String(out.error).slice(0, 300)}`);
            const structured = out.structured_output ?? (typeof out.json_schema === 'object' && out.json_schema && !('type' in out.json_schema) ? out.json_schema : null);
            const data = structured ?? (typeof out.response === 'string' && out.response.trim() ? parseJsonLoose(out.response) : null);
            if (!data)
                throw new Error(`agy 没有返回结构化结果（状态 ${String(out.status ?? r.code)}）`);
            return { data, model: typeof out.model === 'string' ? out.model : opts.model };
        },
    };
}
/** Signed-in agent CLIs, in the order `auto` tries them: no API key, they use the account the CLI is logged into. */
export const CLI_PROVIDER_IDS = ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'agy'];
/**
 * Codex CLI (`codex exec`) with its ChatGPT sign-in. Read-only sandbox, not
 * saved as a Codex session; the schema goes in the prompt and the last message
 * is read back from a file.
 */
export function codexProvider(config) {
    const cmd = config.agents.codex.command;
    return {
        name: 'codex',
        async available() {
            const p = onPath(cmd);
            if (!p)
                return { ok: false, detail: `找不到命令 ${cmd}（npm i -g @openai/codex，再 codex login）` };
            const st = spawnSync(cmd, ['login', 'status'], { encoding: 'utf8', timeout: 15_000, shell: process.platform === 'win32' });
            const out = `${st.stdout ?? ''}${st.stderr ?? ''}`;
            if (st.status !== 0 || /not logged in/i.test(out))
                return { ok: false, detail: `Codex 没有登录：运行 ${cmd} login` };
            return { ok: true, detail: `${cmd}（${p}），${out.trim().split('\n')[0] || '已登录'}` };
        },
        async run(prompt, schema, opts) {
            const attempt = async (model) => {
                const dir = mkdtempSync(join(tmpdir(), 'review-llm-codex-'));
                const outFile = join(dir, 'last.txt');
                try {
                    const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '-o', outFile];
                    if (model)
                        args.push('-m', model);
                    args.push('-');
                    const r = await runProcess(cmd, args, withSchema(prompt, schema), opts.timeoutMs);
                    let text = '';
                    try {
                        text = readFileSync(outFile, 'utf8');
                    }
                    catch {
                        text = '';
                    }
                    return { text, err: r.stderr || r.stdout, code: r.code };
                }
                finally {
                    rmSync(dir, { recursive: true, force: true });
                }
            };
            let model = opts.model ?? codexModelSwap;
            let r = await attempt(model);
            // The model in ~/.codex/config.toml may not be open to this account: use one its catalog lists.
            if (!r.text.trim() && /model_not_found|not supported when using Codex/i.test(r.err)) {
                const pick = codexListedModel(cmd);
                if (pick && pick !== model) {
                    codexModelSwap = pick;
                    model = pick;
                    r = await attempt(pick);
                }
            }
            if (!r.text.trim()) {
                const msg = /"message":"([^"]+)"/.exec(r.err)?.[1];
                throw new Error(`Codex 没有返回结果（退出码 ${r.code}）：${msg ?? lastLines(r.err)}`);
            }
            const data = parseJsonLoose(r.text);
            if (!data)
                throw new Error(`Codex 的回答不是 JSON：${r.text.slice(0, 200)}`);
            return { data, model: model ?? /^model:\s*(\S+)/m.exec(r.err)?.[1] ?? null };
        },
    };
}
/** A model Codex lists for this account (its own catalog), for when the configured one is refused. */
let codexModelSwap = null;
function codexListedModel(cmd) {
    try {
        const r = spawnSync(cmd, ['debug', 'models'], { encoding: 'utf8', timeout: 30_000, shell: process.platform === 'win32' });
        const d = JSON.parse(r.stdout);
        const list = (Array.isArray(d) ? d : (d.models ?? []));
        const ok = list.filter((m) => typeof m.slug === 'string' && m.visibility === 'list').sort((x, y) => (x.priority ?? 99) - (y.priority ?? 99));
        return ok[0]?.slug ?? null;
    }
    catch {
        return null;
    }
}
/**
 * Gemini CLI and Qwen Code (a fork of it): `-p` with the prompt on stdin and
 * `--output-format json`, which wraps the answer as { response }.
 */
export function geminiLikeProvider(id, config) {
    const cmd = config.agents[id].command;
    const label = id === 'gemini' ? 'Gemini CLI' : 'Qwen Code';
    const install = id === 'gemini' ? 'npm i -g @google/gemini-cli，再运行 gemini 登录' : 'npm i -g @qwen-code/qwen-code，再运行 qwen 登录';
    return {
        name: id === 'gemini' ? 'gemini-cli' : 'qwen-code',
        async available() {
            const p = onPath(cmd);
            return p ? { ok: true, detail: `${cmd}（${p}），使用其已登录的账号` } : { ok: false, detail: `找不到命令 ${cmd}（${install}）` };
        },
        async run(prompt, schema, opts) {
            const args = ['-p', '按上面的要求，只输出一个 JSON 对象。', '--output-format', 'json'];
            if (opts.model)
                args.push('-m', opts.model);
            const r = await runProcess(cmd, args, withSchema(prompt, schema), opts.timeoutMs);
            let text = r.stdout;
            let model = opts.model;
            try {
                const out = JSON.parse(r.stdout);
                if (out.error)
                    throw new Error(`${label} 报错：${JSON.stringify(out.error).slice(0, 300)}`);
                if (typeof out.response === 'string')
                    text = out.response;
                const models = out.stats && typeof out.stats === 'object' ? Object.keys(out.stats.models ?? {}) : [];
                model = models[0] ?? model;
            }
            catch (e) {
                if (e.message.startsWith(label))
                    throw e;
            }
            const data = text.trim() ? parseJsonLoose(text) : null;
            if (!data)
                throw new Error(`${label} 没有返回 JSON（退出码 ${r.code}）：${lastLines(r.stderr || r.stdout)}`);
            return { data, model };
        },
    };
}
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
/**
 * Anthropic through the official SDK. Credentials: a key saved by `setup`,
 * else what the SDK finds itself (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
 * or an `ant auth login` profile).
 */
export function anthropicProvider(opts = { baseUrl: null }) {
    const preset = presetOf('anthropic');
    return {
        name: 'anthropic',
        async available() {
            try {
                await import('@anthropic-ai/sdk');
            }
            catch {
                return { ok: false, detail: '未安装 @anthropic-ai/sdk（npm install）' };
            }
            const k = keyFor(preset);
            if (k)
                return { ok: true, detail: `Anthropic API（${k.from}）` };
            if (process.env.ANTHROPIC_AUTH_TOKEN || existsSync(join(homedir(), '.config', 'anthropic')))
                return { ok: true, detail: 'Anthropic API（ant auth login 登录）' };
            return { ok: false, detail: '没有 API key：运行 `snowprint setup`，或设置 ANTHROPIC_API_KEY' };
        },
        async run(prompt, schema, o) {
            const { default: Anthropic } = await import('@anthropic-ai/sdk');
            const k = keyFor(preset);
            const client = new Anthropic({ timeout: o.timeoutMs, maxRetries: 2, ...(k ? { apiKey: k.key } : {}), ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}) });
            const model = o.model ?? DEFAULT_ANTHROPIC_MODEL;
            // Long prompts: stream and collect, so a slow answer doesn't hit the request timeout.
            const stream = client.beta.messages.stream({
                model,
                max_tokens: preset.maxTokens,
                betas: ['server-side-fallback-2026-07-01'],
                fallbacks: 'default',
                output_config: { effort: 'medium', format: { type: 'json_schema', schema: schema } },
                messages: [{ role: 'user', content: prompt }],
            });
            const response = await stream.finalMessage();
            if (response.stop_reason === 'refusal')
                throw new Error('模型拒绝了这次请求');
            if (response.stop_reason === 'max_tokens')
                throw new Error('模型输出超过长度上限');
            const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
            return { data: parseJsonLoose(text), model: response.model };
        },
    };
}
/** The provider for one id: a signed-in CLI or an API preset. */
export function providerFor(id, config) {
    const baseUrl = config.llm.provider === id ? config.llm.baseUrl : null;
    if (id === 'claude-code')
        return claudeCodeProvider(config);
    if (id === 'agy')
        return agyProvider(config);
    if (id === 'codex')
        return codexProvider(config);
    if (id === 'gemini-cli')
        return geminiLikeProvider('gemini', config);
    if (id === 'qwen-code')
        return geminiLikeProvider('qwen', config);
    if (id === 'anthropic')
        return anthropicProvider({ baseUrl });
    const preset = presetOf(id);
    return preset ? httpProvider(preset, { baseUrl }) : null;
}
/**
 * Every provider in the order `auto` tries them: signed-in CLIs first (they
 * cost nothing extra), then API presets. Local and custom endpoints only when
 * chosen explicitly.
 */
export function allProviders(config) {
    const ids = [...CLI_PROVIDER_IDS, ...PRESETS.filter((p) => !p.noKey && !p.needsBaseUrl).map((p) => p.id)];
    return ids.map((id) => providerFor(id, config)).filter((p) => !!p);
}
