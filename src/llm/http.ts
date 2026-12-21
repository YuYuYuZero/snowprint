/**
 * API-key providers over plain HTTP (no SDK needed): every OpenAI-compatible
 * endpoint (OpenAI, DeepSeek, 豆包, 通义, Kimi, 智谱, MiniMax, 混元, 千帆,
 * SiliconFlow, OpenRouter, Ollama, custom) and Google Gemini.
 *
 * Providers differ in what they accept, so each call walks down a short
 * ladder: strict JSON schema, then JSON mode with the schema in the prompt,
 * then plain text with the schema in the prompt. A 400 moves one step down
 * (400s are not billed). A model that no longer exists is swapped for the
 * best current one from the provider's model list, once per run.
 */
import type { Preset } from './catalog.ts';
import { pickModel } from './catalog.ts';
import { keyFor } from './credentials.ts';
import type { Provider, ProviderResult } from './providers.ts';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message);
  }
}

const MODEL_GONE = /model[^.]{0,60}(not[ _]?found|does not exist|not exist|not supported|invalid|unknown|不存在|无效|不支持)|model_not_found|InvalidEndpointOrModel|Unsupported model|unknown model|no such model|模型不存在|is not found for API version/i;

/** Models swapped in this run because the configured one was gone. */
const swapped = new Map<string, string>();

function errorMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string; msg?: string };
    const e = typeof j.error === 'string' ? j.error : j.error?.message;
    return (e ?? j.message ?? j.msg ?? body).toString().slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

async function request(preset: Preset, url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}), signal: AbortSignal.timeout(init.timeoutMs) });
  } catch (e) {
    const err = e as Error;
    if (err.name === 'TimeoutError') throw new Error(`${preset.label} 超过 ${Math.round(init.timeoutMs / 1000)} 秒没有返回`);
    throw new Error(`连不上 ${preset.label}（${new URL(url).host}）：${(err.cause as Error | undefined)?.message ?? err.message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    const msg = errorMessage(text);
    if (res.status === 401 || res.status === 403) throw new HttpError(res.status, text, `${preset.label} 拒绝了 API key（HTTP ${res.status}）：${msg}`);
    if (res.status === 402) throw new HttpError(res.status, text, `${preset.label} 账户余额不足（HTTP 402）：${msg}`);
    if (res.status === 429) throw new HttpError(res.status, text, `${preset.label} 限流或额度用完（HTTP 429）：${msg}`);
    throw new HttpError(res.status, text, `${preset.label} 返回 HTTP ${res.status}：${msg}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${preset.label} 返回的不是 JSON：${text.slice(0, 200)}`);
  }
}

export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    // Some models wrap the object in prose: take the outermost {...}.
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error('模型没有返回 JSON');
  }
}

export function withSchema(prompt: string, schema: object): string {
  return `${prompt}\n\n只输出一个 JSON 对象（json），必须符合下面的 JSON Schema，不要输出任何其他文字或代码块标记：\n${JSON.stringify(schema)}`;
}

/* ------------------------------------------------------------------ OpenAI-compatible */

function openaiBase(preset: Preset, baseUrl: string | null): string {
  return (baseUrl || preset.baseUrl).replace(/\/+$/, '');
}

function authHeaders(preset: Preset): Record<string, string> {
  const k = keyFor(preset);
  return { 'content-type': 'application/json', ...(k ? { authorization: `Bearer ${k.key}` } : {}) };
}

export async function listModels(preset: Preset, baseUrl: string | null, timeoutMs = 20_000): Promise<string[]> {
  if (preset.style === 'gemini') {
    const k = keyFor(preset);
    const out: string[] = [];
    let page = '';
    for (let i = 0; i < 5; i++) {
      const j = (await request(preset, `${(baseUrl || preset.baseUrl).replace(/\/+$/, '')}/models?pageSize=200${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, { method: 'GET', headers: k ? { 'x-goog-api-key': k.key } : {}, timeoutMs })) as {
        models?: { name?: string; supportedGenerationMethods?: string[] }[];
        nextPageToken?: string;
      };
      for (const m of j.models ?? []) if (m.name && (m.supportedGenerationMethods ?? ['generateContent']).includes('generateContent')) out.push(m.name.replace(/^models\//, ''));
      if (!j.nextPageToken) break;
      page = j.nextPageToken;
    }
    return out;
  }
  if (preset.style === 'anthropic') {
    const k = keyFor(preset);
    const j = (await request(preset, `${(baseUrl || preset.baseUrl).replace(/\/+$/, '')}/v1/models?limit=100`, { method: 'GET', headers: { 'anthropic-version': '2023-06-01', ...(k ? { 'x-api-key': k.key } : {}) }, timeoutMs })) as { data?: { id?: string }[] };
    return (j.data ?? []).map((m) => m.id ?? '').filter(Boolean);
  }
  const j = (await request(preset, `${openaiBase(preset, baseUrl)}/models`, { method: 'GET', headers: authHeaders(preset), timeoutMs })) as { data?: { id?: string }[]; models?: { id?: string; name?: string }[] };
  return [...(j.data ?? []), ...(j.models ?? [])].map((m) => ('id' in m && m.id) || ('name' in m && m.name) || '').filter((s): s is string => !!s);
}

type Attempt = { prompt: string; body: Record<string, unknown> };

function openaiAttempts(preset: Preset, prompt: string, schema: object): Attempt[] {
  const limit = { [preset.maxTokensField ?? 'max_tokens']: preset.maxTokens };
  const steps: Attempt[] = [];
  if (preset.jsonSchema) steps.push({ prompt, body: { ...limit, response_format: { type: 'json_schema', json_schema: { name: 'result', schema, strict: false } } } });
  steps.push({ prompt: withSchema(prompt, schema), body: { ...limit, response_format: { type: 'json_object' } } });
  steps.push({ prompt: withSchema(prompt, schema), body: {} });
  return steps;
}

function openaiText(j: unknown): string {
  const c = (j as { choices?: { message?: { content?: unknown; refusal?: string }; finish_reason?: string }[] }).choices?.[0];
  if (!c) throw new Error('返回里没有 choices');
  if (c.finish_reason === 'length') throw new Error('模型输出超过长度上限');
  const content = c.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => (typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''))).join('') : '';
  if (!text.trim()) throw new Error(c.message?.refusal ? `模型拒绝了这次请求：${c.message.refusal}` : '模型返回了空内容');
  return text;
}

function geminiAttempts(preset: Preset, prompt: string, schema: object): Attempt[] {
  const base = { maxOutputTokens: preset.maxTokens };
  return [
    { prompt, body: { generationConfig: { ...base, responseMimeType: 'application/json', responseJsonSchema: schema } } },
    { prompt: withSchema(prompt, schema), body: { generationConfig: { ...base, responseMimeType: 'application/json' } } },
    { prompt: withSchema(prompt, schema), body: { generationConfig: base } },
  ];
}

function geminiText(j: unknown): string {
  const r = j as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };
  if (r.promptFeedback?.blockReason) throw new Error(`Gemini 拒绝了这次请求：${r.promptFeedback.blockReason}`);
  const c = r.candidates?.[0];
  if (!c) throw new Error('返回里没有 candidates');
  if (c.finishReason === 'MAX_TOKENS') throw new Error('模型输出超过长度上限');
  const text = (c.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
  if (!text.trim()) throw new Error(`模型返回了空内容（${c.finishReason ?? '未知原因'}）`);
  return text;
}

export function httpProvider(preset: Preset, opts: { baseUrl: string | null }): Provider {
  const base = preset.style === 'gemini' ? (opts.baseUrl || preset.baseUrl).replace(/\/+$/, '') : openaiBase(preset, opts.baseUrl);
  const call = async (model: string, a: Attempt, timeoutMs: number): Promise<string> => {
    if (preset.style === 'gemini') {
      const k = keyFor(preset);
      const j = await request(preset, `${base}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(k ? { 'x-goog-api-key': k.key } : {}) },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: a.prompt }] }], ...a.body }),
        timeoutMs,
      });
      return geminiText(j);
    }
    const j = await request(preset, `${base}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(preset),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: a.prompt }], ...a.body }),
      timeoutMs,
    });
    return openaiText(j);
  };

  return {
    name: preset.id,
    async available() {
      if (preset.needsBaseUrl && !opts.baseUrl) return { ok: false, detail: `没有接口地址：运行 \`snowprint setup\` 选「${preset.label}」并填地址` };
      if (preset.noKey) return { ok: true, detail: `${preset.label}（${base}）` };
      const k = keyFor(preset);
      if (!k) return { ok: false, detail: `没有 API key：运行 \`snowprint setup\`${preset.envKeys[0] ? `，或设置环境变量 ${preset.envKeys[0]}` : ''}` };
      return { ok: true, detail: `${preset.label}（${k.from}）` };
    },
    async run(prompt, schema, o): Promise<ProviderResult> {
      const started = Date.now();
      const left = () => Math.max(5_000, o.timeoutMs - (Date.now() - started));
      let model = swapped.get(preset.id) ?? o.model ?? preset.defaultModel;
      let triedSwap = false;
      if (!model) {
        model = pickModel(preset, await listModels(preset, opts.baseUrl).catch(() => []));
        if (!model) throw new Error(`没有指定模型：运行 \`snowprint setup\` 为 ${preset.label} 选一个模型`);
        swapped.set(preset.id, model);
      }
      const attempts = preset.style === 'gemini' ? geminiAttempts(preset, prompt, schema) : openaiAttempts(preset, prompt, schema);
      let last: Error | null = null;
      for (let i = 0; i < attempts.length; i++) {
        try {
          const text = await call(model, attempts[i]!, left());
          return { data: parseJsonLoose(text), model };
        } catch (e) {
          last = e as Error;
          if (!(e instanceof HttpError)) {
            // A reply that isn't JSON: the next step puts the schema in the prompt.
            if (/没有返回 JSON|Unexpected token|JSON/.test(last.message) && i < attempts.length - 1) continue;
            throw last;
          }
          const gone = e.status === 404 || MODEL_GONE.test(e.body);
          if (gone && !triedSwap) {
            triedSwap = true;
            const next = pickModel(preset, (await listModels(preset, opts.baseUrl).catch(() => [])).filter((id) => id !== model));
            if (!next) throw new Error(`${preset.label} 没有模型 ${model}，也没能取到可用模型列表：运行 \`snowprint setup\` 换一个模型`);
            swapped.set(preset.id, next);
            model = next;
            i = -1;
            continue;
          }
          if ((e.status === 400 || e.status === 422) && i < attempts.length - 1) continue;
          throw last;
        }
      }
      throw last ?? new Error(`${preset.label} 调用失败`);
    },
  };
}

/** The model a provider ended up using in this run, when it had to swap. */
export function swappedModel(presetId: string): string | null {
  return swapped.get(presetId) ?? null;
}
