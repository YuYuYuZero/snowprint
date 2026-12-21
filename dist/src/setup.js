/**
 * `snowprint setup`: pick a model provider, paste a key, pick a model, make
 * one tiny test call, save. Works interactively or with flags (for scripts):
 *   setup --provider deepseek --key-stdin [--model m] [--base-url u] [--no-test]
 */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { updateConfigFile } from './config.js';
import { GROUP_LABEL, PRESETS, pickModel, presetOf } from './llm/catalog.js';
import { credentialsPath, keyFor, maskKey, removeKey, saveKey } from './llm/credentials.js';
import { listModels } from './llm/http.js';
import { onPath, providerFor } from './llm/providers.js';
import { PRODUCT } from './product.js';
/** Signed-in agent CLIs: no API key, the summary runs on the account the CLI is logged into. */
const CLI_PROVIDERS = [
    { id: 'claude-code', label: 'Claude Code', agent: 'claude-code' },
    { id: 'codex', label: 'Codex（ChatGPT 账号）', agent: 'codex' },
    { id: 'gemini-cli', label: 'Gemini CLI（Google 账号）', agent: 'gemini' },
    { id: 'qwen-code', label: 'Qwen Code（Qwen 账号）', agent: 'qwen' },
    { id: 'agy', label: 'agy', agent: 'agy' },
];
async function readStdin() {
    let s = '';
    for await (const chunk of process.stdin)
        s += chunk;
    return s.trim();
}
function makeAsk() {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return {
        ask: (q) => rl.question(q),
        async secret(q) {
            // Same input, output muted: what's typed or pasted isn't echoed.
            process.stdout.write(q);
            rl.pause();
            const muted = new Writable({ write: (_c, _e, cb) => cb() });
            const r2 = createInterface({ input: process.stdin, output: muted, terminal: true });
            const v = await r2.question('');
            r2.close();
            process.stdout.write('\n');
            rl.resume();
            return v.trim();
        },
        close: () => rl.close(),
    };
}
function keyStatus(p) {
    if (p.noKey)
        return '不需要 key';
    const k = keyFor(p);
    return k ? `✓ 已有 key（${k.from}，${maskKey(k.key)}）` : '';
}
export function providerList(config) {
    const lines = [];
    let n = 0;
    // Signed-in CLIs first: nothing to paste, the summary runs on the account the CLI already uses.
    lines.push(' 已登录的命令行（不用 API key）');
    for (const c of CLI_PROVIDERS) {
        n++;
        const found = onPath(config.agents[c.agent].command) ? '✓ 已安装' : '未安装';
        lines.push(`  ${String(n).padStart(2)}  ${c.label.padEnd(22 - Math.max(0, [...c.label].filter((ch) => ch.charCodeAt(0) > 255).length))} ${found}${config.llm.provider === c.id ? '  ← 正在用' : ''}`);
    }
    for (const g of ['global', 'cn', 'more']) {
        lines.push(` ${GROUP_LABEL[g]}（填 API key）`);
        for (const p of PRESETS.filter((x) => x.group === g)) {
            n++;
            const cur = config.llm.provider === p.id ? '  ← 正在用' : '';
            lines.push(`  ${String(n).padStart(2)}  ${p.label.padEnd(22 - Math.max(0, [...p.label].filter((c) => c.charCodeAt(0) > 255).length))} ${keyStatus(p)}${cur}`);
        }
    }
    lines.push(`   0  自动：先用已登录的命令行（Claude Code、Codex、Gemini CLI…），再用有 key 的接口${config.llm.provider === 'auto' ? '  ← 正在用' : ''}`);
    return lines.join('\n');
}
function idAt(n) {
    if (n === 0)
        return 'auto';
    const ids = [...CLI_PROVIDERS.map((c) => c.id), ...['global', 'cn', 'more'].flatMap((g) => PRESETS.filter((p) => p.group === g).map((p) => p.id))];
    return ids[n - 1] ?? null;
}
/** Candidate models from a live list: preferred ones first, newest first. */
function rankModels(p, ids) {
    const rest = [...ids];
    const out = [];
    while (rest.length && out.length < 12) {
        const best = pickModel(p, rest);
        if (!best)
            break;
        out.push(best);
        rest.splice(rest.indexOf(best), 1);
    }
    return out;
}
async function testCall(id, config, log) {
    const provider = providerFor(id, config);
    if (!provider)
        return false;
    const a = await provider.available();
    if (!a.ok) {
        log(`✗ ${a.detail}`);
        return false;
    }
    log('发送测试请求…');
    const t0 = Date.now();
    try {
        const r = await provider.run('这是一次连通性测试。请返回 {"ok": true}。', { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, { model: config.llm.model, timeoutMs: 90_000 });
        const ok = r.data?.ok === true;
        log(`${ok ? '✓' : '△'} ${ok ? '能用' : '有回复但格式不对'}：模型 ${r.model ?? '默认'}，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
        if (r.model && config.llm.model && r.model !== config.llm.model && !r.model.startsWith(config.llm.model))
            log(`  注意：你选的 ${config.llm.model} 不可用，实际用了 ${r.model}`);
        return ok;
    }
    catch (e) {
        log(`✗ 测试失败：${e.message}`);
        return false;
    }
}
function saveAutoRead(on) {
    updateConfigFile((c) => {
        c.observer = { ...(c.observer ?? {}), llm: on };
    });
}
const AUTO_READ_NOTE = '只在你点「一键总结」时调用模型；想让观察员自动解读之后的每一轮新对话，运行';
/** Ask whether the observer should read new turns on its own (off unless the user says yes). */
async function askAutoRead(io, config, log) {
    const a = (await io.ask(`\n让观察员自动解读之后的每一轮新对话吗？会在后台持续调用这个模型；不开的话只在你点「一键总结」时调用 [y/N]${config.observer.llm ? '（现在是开启的，回车保持）' : ''}：`))
        .trim()
        .toLowerCase();
    const on = a === '' ? config.observer.llm : a === 'y' || a === 'yes';
    saveAutoRead(on);
    log(on ? '已开启自动解读' : `自动解读关闭：${AUTO_READ_NOTE} ${PRODUCT.cli} setup --auto-read`);
}
function save(id, model, baseUrl) {
    updateConfigFile((c) => {
        const llm = { ...(c.llm ?? {}) };
        llm.enabled = id !== 'off';
        llm.provider = id;
        llm.model = model;
        llm.baseUrl = baseUrl;
        c.llm = llm;
    });
}
export async function runSetup(config, flags, configFile) {
    const log = (m) => console.log(m);
    if (flags.removeKey) {
        log(removeKey(flags.removeKey) ? `已删除 ${flags.removeKey} 的 key` : `没有保存过 ${flags.removeKey} 的 key`);
        return 0;
    }
    if (flags.list) {
        log(providerList(config));
        log(`\n自动解读新轮次：${config.observer.llm ? '开启' : `关闭（${AUTO_READ_NOTE} ${PRODUCT.cli} setup --auto-read）`}`);
        return 0;
    }
    if (flags.autoRead !== null && !flags.provider) {
        saveAutoRead(flags.autoRead);
        log(flags.autoRead ? '已开启自动解读：观察员会在后台解读每一轮新对话（重启观察员后生效）' : '已关闭自动解读：只在点「一键总结」时调用模型（重启观察员后生效）');
        return 0;
    }
    // Scripted: everything from flags.
    if (flags.provider) {
        const id = flags.provider;
        const preset = presetOf(id);
        if (!preset && !['auto', 'off', ...CLI_PROVIDERS.map((c) => c.id)].includes(id)) {
            console.error(`不认识的提供方：${id}。可选：${[...PRESETS.map((p) => p.id), ...CLI_PROVIDERS.map((c) => c.id), 'auto', 'off'].join(' ')}`);
            return 2;
        }
        if (preset?.needsBaseUrl && !flags.baseUrl && !config.llm.baseUrl) {
            console.error('自定义接口需要 --base-url（例如 https://example.com/v1）');
            return 2;
        }
        if (flags.keyStdin && preset) {
            const key = await readStdin();
            if (!key) {
                console.error('标准输入里没有 key');
                return 2;
            }
            saveKey(id, key);
            log(`已保存 key（${maskKey(key)}）到 ${credentialsPath()}`);
        }
        const baseUrl = flags.baseUrl ?? (config.llm.provider === id ? config.llm.baseUrl : null);
        const model = flags.model ?? (config.llm.provider === id ? config.llm.model : null) ?? preset?.defaultModel ?? null;
        save(id, model, baseUrl);
        if (flags.autoRead !== null)
            saveAutoRead(flags.autoRead);
        const next = { ...config, llm: { ...config.llm, enabled: id !== 'off', provider: id, model, baseUrl } };
        log(`已设置：提供方 ${id}${model ? `，模型 ${model}` : ''}（${configFile}）`);
        if (flags.test === true && id !== 'auto' && id !== 'off')
            return (await testCall(id, next, log)) ? 0 : 1;
        return 0;
    }
    if (!process.stdin.isTTY) {
        console.error(`在终端里运行 \`${PRODUCT.cli} setup\` 按提示选择；脚本里用：${PRODUCT.cli} setup --provider <id> --key-stdin [--model <模型>] [--test]`);
        return 2;
    }
    const io = makeAsk();
    try {
        log(`${PRODUCT.nameZh} ${PRODUCT.nameEn} · 设置模型\n`);
        log('观察员用模型来提炼每一轮在做什么、整理成果和关键步骤。不设置也能用，只是只有规则版（标题不够精炼、没有主题聚合）。\n');
        log(providerList(config));
        let id = null;
        while (!id) {
            const a = (await io.ask('\n输入编号（回车不改）：')).trim();
            if (!a)
                return 0;
            id = idAt(Number(a));
            if (!id)
                log('没有这个编号');
        }
        if (id === 'auto' || CLI_PROVIDERS.some((c) => c.id === id)) {
            save(id, null, null);
            log(`已设置：${id}`);
            if (id !== 'auto')
                await testCall(id, { ...config, llm: { ...config.llm, provider: id, model: null, baseUrl: null } }, log);
            await askAutoRead(io, config, log);
            log(`\n下一步：运行 ${PRODUCT.cli}，在页面上选一个会话点「一键总结」`);
            return 0;
        }
        const preset = presetOf(id);
        let baseUrl = config.llm.provider === id ? config.llm.baseUrl : null;
        if (preset.needsBaseUrl || preset.noKey) {
            const a = (await io.ask(`接口地址${baseUrl || preset.baseUrl ? `（回车用 ${baseUrl || preset.baseUrl}）` : '（例如 https://example.com/v1）'}：`)).trim();
            baseUrl = a || baseUrl;
            if (preset.needsBaseUrl && !baseUrl) {
                log('自定义接口需要地址');
                return 2;
            }
        }
        if (!preset.noKey) {
            const k = keyFor(preset);
            log(`\n${preset.label} 的 API key${preset.keyUrl ? `在这里创建：${preset.keyUrl}` : ''}`);
            const key = await io.secret(k ? `粘贴新 key（输入不显示；回车继续用 ${k.from} ${maskKey(k.key)}）：` : '粘贴 API key（输入不显示）：');
            if (key) {
                saveKey(id, key);
                log(`已保存到 ${credentialsPath()}（只有你能读）`);
            }
            else if (!k) {
                log('没有 key，先不保存');
                return 2;
            }
        }
        let model = (config.llm.provider === id ? config.llm.model : null) ?? preset.defaultModel;
        log('\n读取可用模型…');
        const live = await listModels(preset, baseUrl).catch((e) => {
            log(`  取不到模型列表（${e.message}）`);
            return [];
        });
        const ranked = rankModels(preset, live);
        if (ranked.length) {
            if (!model || (live.length && !live.includes(model)))
                model = ranked[0];
            ranked.forEach((m, i) => log(`  ${String(i + 1).padStart(2)}  ${m}${m === model ? '  ← 推荐' : ''}`));
        }
        const a = (await io.ask(`选模型：编号或完整模型名${model ? `（回车用 ${model}）` : ''}：`)).trim();
        if (a)
            model = /^\d+$/.test(a) && ranked[Number(a) - 1] ? ranked[Number(a) - 1] : a;
        if (!model) {
            log('需要一个模型名');
            return 2;
        }
        save(id, model, baseUrl);
        log(`\n已设置：${preset.label} · ${model}（${configFile}）`);
        const t = (await io.ask('发一次很小的测试请求确认能用？只花极少的 token [Y/n]：')).trim().toLowerCase();
        if (t === '' || t === 'y' || t === 'yes')
            await testCall(id, { ...config, llm: { ...config.llm, enabled: true, provider: id, model, baseUrl } }, log);
        await askAutoRead(io, config, log);
        log(`\n下一步：运行 ${PRODUCT.cli}，在页面上选一个会话点「一键总结」。观察员已经在运行的话，换了模型要重启：${PRODUCT.cli} observe stop && ${PRODUCT.cli}`);
        return 0;
    }
    finally {
        io.close();
    }
}
