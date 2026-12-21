/**
 * One place that calls models: picks the first provider that works, runs at
 * most `llm.concurrency` calls at once, caches every answer on disk, and
 * falls back to the next provider when a call fails.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homeDataDir } from '../config.js';
import { allProviders, providerFor } from './providers.js';
export function cacheDir() {
    return join(homeDataDir(), 'cache');
}
function pick(config) {
    if (config.llm.provider === 'auto')
        return allProviders(config);
    const one = providerFor(config.llm.provider, config);
    return one ? [one] : [];
}
/** Returns a runner, or an error message saying why no model can be used. */
export async function createRunner(config, log) {
    if (config.llm.provider === 'off')
        return { error: '模型已关闭（llm.provider = off）' };
    const candidates = pick(config);
    if (candidates.length === 0)
        return { error: `未知的模型提供方：${config.llm.provider}` };
    const usable = [];
    const reasons = [];
    for (const p of candidates) {
        const a = await p.available();
        if (a.ok)
            usable.push(p);
        else
            reasons.push(`${p.name}：${a.detail}`);
    }
    if (usable.length === 0)
        return { error: `没有可用的模型提供方（${reasons.join('；')}）` };
    const limit = Math.max(1, config.llm.concurrency || 1);
    let active = 0;
    const waiting = [];
    const acquire = () => new Promise((r) => (active < limit ? (active++, r()) : waiting.push(() => (active++, r()))));
    const release = () => {
        active--;
        waiting.shift()?.();
    };
    let lastInfo = { provider: null, model: null };
    // Providers that failed hard (not found, not logged in…) are skipped for the rest of the run.
    const dead = new Set();
    return {
        providers: usable.map((p) => p.name),
        last: () => lastInfo,
        async run(prompt, schema, label) {
            const errors = [];
            for (const p of usable) {
                if (dead.has(p.name))
                    continue;
                const key = createHash('sha256').update(JSON.stringify([p.name, config.llm.model, prompt, schema])).digest('hex').slice(0, 32);
                const file = join(cacheDir(), `llm-${key}.json`);
                if (existsSync(file)) {
                    try {
                        const { raw, model } = JSON.parse(readFileSync(file, 'utf8'));
                        lastInfo = { provider: p.name, model: model ?? null };
                        return { data: raw, cached: true, provider: p.name, model: model ?? null };
                    }
                    catch {
                        /* fall through and call again */
                    }
                }
                await acquire();
                const started = Date.now();
                try {
                    log(`${label}：调用 ${p.name}${config.llm.model ? ' · ' + config.llm.model : ''}…`);
                    const r = await p.run(prompt, schema, { model: config.llm.model, timeoutMs: config.llm.timeoutSeconds * 1000 });
                    log(`${label}：完成，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
                    mkdirSync(cacheDir(), { recursive: true });
                    writeFileSync(file, JSON.stringify({ raw: r.data, model: r.model }));
                    lastInfo = { provider: p.name, model: r.model ?? null };
                    return { data: r.data, cached: false, provider: p.name, model: r.model ?? null };
                }
                catch (e) {
                    const msg = e.message;
                    errors.push(`${p.name}：${msg}`);
                    log(`${label}：${p.name} 失败：${msg}`);
                    if (/ENOENT|找不到命令|Not logged in|not logged in|location is not supported|没有 API|拒绝了 API key|余额不足|连不上|没有指定模型/i.test(msg))
                        dead.add(p.name);
                }
                finally {
                    release();
                }
            }
            throw new Error(errors.join('；') || '没有可用的模型提供方');
        },
    };
}
