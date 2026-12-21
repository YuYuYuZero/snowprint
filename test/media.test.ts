import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseSession } from '../src/adapters/claude-code.ts';
import { searchLinks } from '../src/adapters/common.ts';

let tmp = '';
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sp-media-'));
  process.env.SNOWPRINT_HOME = join(tmp, 'home');
});
after(() => {
  delete process.env.SNOWPRINT_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

test('search links: structured result, "Links:" text, and title/URL lines', () => {
  const structured = { results: [{ content: [{ title: 'A', url: 'https://a.example/x' }, { title: 'B', url: 'https://b.example/' }] }] };
  assert.deepEqual(searchLinks(structured, ''), [
    { title: 'A', url: 'https://a.example/x' },
    { title: 'B', url: 'https://b.example/' },
  ]);
  const text = 'Web search results for query: "q"\n\nLinks: [{"title":"Doc","url":"https://docs.example/a"}]\n\nmore';
  assert.deepEqual(searchLinks(null, text), [{ title: 'Doc', url: 'https://docs.example/a' }]);
  assert.deepEqual(searchLinks(null, '选题参考\nhttps://example.com/x\n波动率预测…'), [{ title: '选题参考', url: 'https://example.com/x' }]);
  assert.deepEqual(searchLinks(null, 'no links here'), []);
});

test('Claude Code: pasted images are saved as files, searches keep their result links', () => {
  // A 1×1 PNG.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const at = (s: number) => new Date(Date.UTC(2026, 11, 21, 10, 0, s)).toISOString();
  const base = { sessionId: 's1', cwd: tmp };
  const rows = [
    { ...base, type: 'user', timestamp: at(0), uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: '照这张图做' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] } },
    { ...base, type: 'assistant', timestamp: at(1), uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'ws', name: 'WebSearch', input: { query: '天气 API' } }] } },
    {
      ...base,
      type: 'user',
      timestamp: at(2),
      uuid: 'u2',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ws', content: 'Web search results\n\nLinks: [{"title":"天气文档","url":"https://weather.example/docs"}]' }] },
    },
  ];
  const file = join(tmp, 's1.jsonl');
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const s = parseSession(file);
  const img = s.turns[0]?.images?.[0];
  assert.ok(img && existsSync(img), 'image saved');
  assert.ok(img!.startsWith(join(tmp, 'home', 'images')));
  assert.equal(readFileSync(img!).subarray(1, 4).toString(), 'PNG');
  assert.ok(s.turns[0]!.prompt.includes('[图片]'), 'prompt still marks the image (turn fingerprints unchanged)');
  const ws = s.steps.find((x) => x.tool === 'WebSearch');
  assert.deepEqual(ws?.links, [{ title: '天气文档', url: 'https://weather.example/docs' }]);
  // Parsing again reuses the same file.
  assert.equal(parseSession(file).turns[0]?.images?.[0], img);
});
