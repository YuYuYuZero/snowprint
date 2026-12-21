import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pickModel, presetOf, PRESETS } from '../src/llm/catalog.ts';
import { credentialsPath, keyFor, saveKey } from '../src/llm/credentials.ts';
import { httpProvider, listModels } from '../src/llm/http.ts';
import { anthropicProvider } from '../src/llm/providers.ts';

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: Record<string, unknown> | null };
let seen: Seen[] = [];
let handler: (req: Seen, res: ServerResponse) => void = () => {};
let base = '';
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null };
    seen.push(s);
    handler(s, res);
  });
});
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const chat = (content: string) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

let home = '';
before(async () => {
  home = mkdtempSync(join(tmpdir(), 'sp-prov-'));
  process.env.SNOWPRINT_HOME = home;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
  delete process.env.SNOWPRINT_HOME;
});

describe('model providers', () => {
  test('every preset is well formed', () => {
    const ids = new Set<string>();
    for (const p of PRESETS) {
      assert.ok(!ids.has(p.id), `duplicate ${p.id}`);
      ids.add(p.id);
      assert.ok(p.needsBaseUrl || /^https?:\/\//.test(p.baseUrl), `${p.id} base url`);
      assert.ok(p.noKey || p.envKeys.length > 0, `${p.id} env keys`);
    }
    for (const id of ['anthropic', 'openai', 'gemini', 'deepseek', 'doubao', 'qwen', 'kimi', 'zhipu', 'minimax']) assert.ok(ids.has(id), id);
  });

  test('a saved key wins over the environment and stays private', () => {
    const p = presetOf('deepseek')!;
    process.env.DEEPSEEK_API_KEY = 'env-key';
    assert.equal(keyFor(p)?.from, '环境变量 DEEPSEEK_API_KEY');
    saveKey('deepseek', 'saved-key-123456');
    assert.equal(keyFor(p)?.key, 'saved-key-123456');
    if (process.platform !== 'win32') assert.equal(statSync(credentialsPath()).mode & 0o077, 0, 'only the user can read it');
    delete process.env.DEEPSEEK_API_KEY;
  });

  test('OpenAI style: falls back from json_schema to JSON mode on a 400', async () => {
    seen = [];
    saveKey('openai', 'sk-test');
    handler = (req, res) => {
      if ((req.body?.response_format as { type?: string })?.type === 'json_schema') return json(res, 400, { error: { message: 'response_format json_schema is not supported' } });
      json(res, 200, chat('```json\n{"ok": true}\n```'));
    };
    const r = await httpProvider(presetOf('openai')!, { baseUrl: base }).run('hi', SCHEMA, { model: 'gpt-x', timeoutMs: 5000 });
    assert.deepEqual(r.data, { ok: true });
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.url, '/chat/completions');
    assert.equal(seen[0]!.headers.authorization, 'Bearer sk-test');
    assert.equal(seen[0]!.body?.max_completion_tokens, 16000);
    assert.equal((seen[1]!.body?.response_format as { type: string }).type, 'json_object');
    assert.match(String((seen[1]!.body?.messages as { content: string }[])[0]!.content), /JSON Schema/);
  });

  test('a model that is gone is swapped for the best one in the live list', async () => {
    seen = [];
    saveKey('deepseek', 'sk-ds');
    handler = (req, res) => {
      if (req.method === 'GET' && req.url === '/models') return json(res, 200, { data: [{ id: 'deepseek-chat' }, { id: 'deepseek-v5-flash' }, { id: 'deepseek-v5-pro' }] });
      if (req.body?.model === 'deepseek-old') return json(res, 400, { error: { message: 'Model Not Exist' } });
      json(res, 200, chat('{"ok": true}'));
    };
    const r = await httpProvider(presetOf('deepseek')!, { baseUrl: base }).run('hi', SCHEMA, { model: 'deepseek-old', timeoutMs: 5000 });
    assert.equal(r.model, 'deepseek-v5-pro');
    assert.deepEqual(r.data, { ok: true });
    assert.equal((seen.at(-1)!.body?.response_format as { type: string }).type, 'json_object', 'DeepSeek starts at JSON mode');
  });

  test('Gemini: native API with a JSON schema, thoughts left out', async () => {
    seen = [];
    saveKey('gemini', 'g-key');
    handler = (_req, res) => json(res, 200, { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '{"ok":true}' }] }, finishReason: 'STOP' }] });
    const r = await httpProvider(presetOf('gemini')!, { baseUrl: base }).run('hi', SCHEMA, { model: 'gemini-z', timeoutMs: 5000 });
    assert.deepEqual(r.data, { ok: true });
    assert.equal(seen[0]!.url, '/models/gemini-z:generateContent');
    assert.equal(seen[0]!.headers['x-goog-api-key'], 'g-key');
    assert.deepEqual((seen[0]!.body?.generationConfig as { responseJsonSchema: unknown }).responseJsonSchema, SCHEMA);
  });

  test('a rejected key says so', async () => {
    handler = (_req, res) => json(res, 401, { error: { message: 'invalid api key' } });
    await assert.rejects(httpProvider(presetOf('kimi')!, { baseUrl: base }).run('hi', SCHEMA, { model: 'k', timeoutMs: 5000 }), /拒绝了 API key/);
  });

  test('model lists: OpenAI style and Gemini', async () => {
    handler = (req, res) =>
      req.url?.startsWith('/models?')
        ? json(res, 200, { models: [{ name: 'models/gemini-9-pro', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] }] })
        : json(res, 200, { data: [{ id: 'a' }, { id: 'b' }] });
    assert.deepEqual(await listModels(presetOf('qwen')!, base), ['a', 'b']);
    assert.deepEqual(await listModels(presetOf('gemini')!, base), ['gemini-9-pro']);
  });

  test('picking a model skips embeddings, images and small variants', () => {
    assert.equal(pickModel(presetOf('openai')!, ['gpt-6.1-mini', 'text-embedding-3-large', 'gpt-5.5', 'gpt-6.1', 'dall-e-3']), 'gpt-6.1');
    assert.equal(pickModel(presetOf('gemini')!, ['gemini-4-flash', 'gemini-4-pro', 'gemini-4-flash-lite']), 'gemini-4-pro');
    assert.equal(pickModel(presetOf('qwen')!, ['qwen-turbo', 'qwen-plus', 'qwen-max', 'qwen-vl-max']), 'qwen-max');
  });

  test('Anthropic: official SDK, streamed, key from setup', async () => {
    seen = [];
    saveKey('anthropic', 'sk-ant-test');
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      ev('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"ok":true}' } });
      ev('content_block_stop', { type: 'content_block_stop', index: 0 });
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      ev('message_stop', { type: 'message_stop' });
      res.end();
    };
    const r = await anthropicProvider({ baseUrl: base }).run('hi', SCHEMA, { model: null, timeoutMs: 5000 });
    assert.deepEqual(r.data, { ok: true });
    const h = seen[0]!.headers;
    assert.ok(h['x-api-key'] === 'sk-ant-test' || h.authorization === 'Bearer sk-ant-test', 'the saved key is sent');
    assert.equal(seen[0]!.body?.model, 'claude-opus-5-5');
    assert.equal(seen[0]!.body?.stream, true);
    assert.match(String(seen[0]!.headers['anthropic-beta']), /server-side-fallback/);
  });
});
