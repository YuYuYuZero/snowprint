import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as zlib from 'node:zlib';
import { parseChat } from '../src/adapters/chat.ts';
import { parseAgentPatch } from '../src/adapters/common.ts';
import { parseCodex } from '../src/adapters/codex.ts';
import { decodeProjectFolder, parseDsh, readDshLog } from '../src/adapters/dsh.ts';
import { importExport } from '../src/importers.ts';

let tmp = '';
before(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'sp-src-')));
  process.env.SNOWPRINT_HOME = join(tmp, 'home');
});
after(() => {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.SNOWPRINT_HOME;
});

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** A stored (uncompressed) zip, enough for the importer. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const nameB = Buffer.from(name);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameB.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, nameB, data);
    centrals.push(ch, nameB);
    off += 30 + nameB.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe('session sources', () => {
  test('agent patches become file changes', () => {
    const files = parseAgentPatch(['*** Begin Patch', '*** Add File: notes.md', '+# Notes', '+hello', '*** Update File: src/a.ts', '@@ function a', ' const x = 1;', '-const y = 2;', '+const y = 3;', '*** Delete File: old.txt', '*** End Patch'].join('\n'));
    assert.deepEqual(
      files.map((f) => [f.path, f.change.kind]),
      [
        ['notes.md', 'content'],
        ['src/a.ts', 'replace'],
        ['old.txt', 'hunks'],
      ],
    );
    const upd = files[1]!.change;
    assert.ok(upd.kind === 'replace');
    assert.deepEqual(upd.edits[0], { oldString: 'const x = 1;\nconst y = 2;', newString: 'const x = 1;\nconst y = 3;', replaceAll: false });
    assert.equal((files[0]!.change as { after: string }).after, '# Notes\nhello\n');
  });

  test('Codex rollout: prompts, shell commands, patches, replies', () => {
    const cwd = join(tmp, 'proj');
    mkdirSync(cwd, { recursive: true });
    const p = join(tmp, 'rollout-2026-12-20T10-00-00-abc.jsonl');
    const t = (s: number) => `2026-12-20T10:00:${String(s).padStart(2, '0')}.000Z`;
    writeFileSync(
      p,
      jsonl([
        { timestamp: t(0), type: 'session_meta', payload: { id: 'abc-123', cwd, timestamp: t(0) } },
        { timestamp: t(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
        { timestamp: t(1), type: 'event_msg', payload: { type: 'user_message', message: '加一个说明文件，然后跑测试' } },
        { timestamp: t(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '加一个说明文件，然后跑测试' }] } },
        { timestamp: t(3), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c1', input: '*** Begin Patch\n*** Add File: README.md\n+# Proj\n*** End Patch' } },
        { timestamp: t(4), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Success. Updated the following files:\nA README.md' } },
        { timestamp: t(5), type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c2', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'], workdir: cwd }) } },
        { timestamp: t(6), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: JSON.stringify({ output: '1 failing', metadata: { exit_code: 1 } }) } },
        { timestamp: t(7), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '加了 README，测试有 1 个失败。' }] } },
      ]),
    );
    const s = parseCodex(p, { resumeCommand: 'codex' });
    assert.equal(s.turns.length, 1, 'the user message is counted once');
    assert.equal(s.turns[0]!.prompt, '加一个说明文件，然后跑测试');
    assert.equal(s.turns[0]!.reply, '加了 README，测试有 1 个失败。');
    assert.equal(s.cwd, cwd);
    assert.equal(s.ops.length, 1);
    assert.equal(s.ops[0]!.absPath, join(cwd, 'README.md'));
    assert.equal(s.commands.length, 1);
    assert.equal(s.commands[0]!.command, 'npm test');
    assert.equal(s.commands[0]!.isError, true);
    assert.equal(s.commands[0]!.output, '1 failing');
    assert.deepEqual(
      s.steps.map((x) => x.tool),
      ['Edit', 'Bash', '__text'],
    );
    assert.match(s.resumeCommand ?? '', /codex resume abc-123/);
  });

  test('DeepSeek Harness: zstd log with a torn tail, header cwd, tool calls', () => {
    const cwd = join(tmp, 'ds-proj');
    mkdirSync(cwd, { recursive: true });
    const dir = join(tmp, 'dsh', 'sessions', '--x--', 'session-1');
    mkdirSync(dir, { recursive: true });
    const header = { type: 'session', version: 3, id: 'session-1', createdAt: Date.parse('2026-12-20T09:00:00Z'), cwd, isSeeded: false, delegationDepth: 0 };
    const events = [
      { type: 'user/message', seq: 0, time: Date.parse('2026-12-20T09:00:01Z'), data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '把 config.json 的端口改成 8080' }], source: { kind: 'user' } } },
      { type: 'tool/call', seq: 1, time: Date.parse('2026-12-20T09:00:02Z'), data: { turn: 1, step: 1, callId: 't1', name: 'edit_file', arguments: JSON.stringify({ path: 'config.json', old_string: '"port": 3000', new_string: '"port": 8080' }) } },
      { type: 'tool/result', seq: 2, time: Date.parse('2026-12-20T09:00:03Z'), data: { turn: 1, step: 1, message: { id: 'r1', role: 'tool', content: [{ type: 'text', text: 'ok' }], isError: false, source: { kind: 'tool', callId: 't1' }, toolCallId: 't1' } } },
      { type: 'assistant/message', seq: 3, time: Date.parse('2026-12-20T09:00:04Z'), data: { turn: 1, step: 2, message: { id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: '…' }, { type: 'text', text: '端口改好了。' }] } } },
    ];
    const frame1 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'));
    const frame2 = zlib.zstdCompressSync(Buffer.from(jsonl(events)));
    const log = join(dir, 'session.v3.jsonl.zstd');
    writeFileSync(log, Buffer.concat([frame1, frame2]));
    appendFileSync(log, zlib.zstdCompressSync(Buffer.from('{"type":"user/message"')).subarray(0, 9));
    assert.ok(readDshLog(log).includes('端口改好了'));
    const s = parseDsh(log);
    assert.equal(s.cwd, cwd);
    assert.equal(s.turns.length, 1);
    assert.equal(s.turns[0]!.reply, '端口改好了。');
    assert.equal(s.ops.length, 1);
    assert.equal(s.ops[0]!.change.kind, 'replace');
    assert.equal(s.steps[0]!.tool, 'Edit');
  });

  test('DeepSeek Harness folder names decode against the disk', () => {
    const p = join(tmp, 'my-app', 'web-ui');
    mkdirSync(p, { recursive: true });
    const folder = `--${p.replace(/[\\/:]+/g, '-').replace(/^-+/, '')}--`;
    assert.equal(decodeProjectFolder(folder), p);
  });

  test('ChatGPT export: visible branch, tool calls, hidden messages left out', () => {
    const conv = {
      conversation_id: 'conv-1',
      title: '周报模板',
      create_time: 1766220000,
      update_time: 1766223600,
      current_node: 'a2',
      mapping: {
        root: { id: 'root', message: null, parent: null, children: ['sys'] },
        sys: { id: 'sys', message: { author: { role: 'system' }, content: { content_type: 'text', parts: [''] }, metadata: { is_visually_hidden_from_conversation: true } }, parent: 'root', children: ['u1'] },
        u1: { id: 'u1', message: { author: { role: 'user' }, create_time: 1766220000, content: { content_type: 'text', parts: ['帮我算一下上周的数据'] } }, parent: 'sys', children: ['x1', 'old'] },
        old: { id: 'old', message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['被重新生成掉的回答'] }, recipient: 'all' }, parent: 'u1', children: [] },
        x1: { id: 'x1', message: { author: { role: 'assistant' }, create_time: 1766220010, content: { content_type: 'code', text: 'import pandas as pd\nsum([1,2])' }, recipient: 'python' }, parent: 'u1', children: ['t1'] },
        t1: { id: 't1', message: { author: { role: 'tool', name: 'python' }, create_time: 1766220012, content: { content_type: 'execution_output', text: '3' } }, parent: 'x1', children: ['a1'] },
        a1: { id: 'a1', message: { author: { role: 'assistant' }, create_time: 1766220015, content: { content_type: 'text', parts: ['上周合计 3。'] }, recipient: 'all' }, parent: 't1', children: ['u2'] },
        u2: { id: 'u2', message: { author: { role: 'user' }, create_time: 1766223000, content: { content_type: 'text', parts: ['做成周报模板'] } }, parent: 'a1', children: ['a2'] },
        a2: { id: 'a2', message: { author: { role: 'assistant' }, create_time: 1766223600, content: { content_type: 'text', parts: ['# 周报\n- 合计：3'] }, recipient: 'all' }, parent: 'u2', children: [] },
      },
    };
    const zp = join(tmp, 'chatgpt-export.zip');
    writeFileSync(zp, zip({ 'conversations.json': JSON.stringify([conv]), 'user.json': '{}' }));
    const r = importExport(zp, { recentDays: 36500 });
    assert.equal(r.source, 'chatgpt');
    assert.equal(r.written, 1);
    const file = join(r.folder, 'conv-1.json');
    assert.equal(Math.round(statSync(file).mtimeMs / 1000), 1766223600, 'mtime is the last update');
    const s = parseChat(file);
    assert.equal(s.title, '周报模板');
    assert.deepEqual(
      s.turns.map((t) => t.prompt),
      ['帮我算一下上周的数据', '做成周报模板'],
    );
    assert.equal(s.turns[0]!.reply, '上周合计 3。');
    const py = s.steps.find((x) => x.tool === 'Python');
    assert.ok(py && py.result === '3');
    assert.ok(!readFileSync(file, 'utf8').includes('被重新生成掉的回答'));
  });

  test('DeepSeek export v3: chat_sessions with fragments and web search', () => {
    const dir = join(tmp, 'deepseek_data');
    mkdirSync(join(dir, 'chat_sessions'), { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ export_format_version: 3 }));
    writeFileSync(join(dir, 'chat_session_index.json'), JSON.stringify([{ id: 's1', inserted_at: '2026-12-19T08:00:00Z', updated_at: '2026-12-19T08:05:00Z' }]));
    writeFileSync(
      join(dir, 'chat_sessions', 's1.json'),
      JSON.stringify({
        id: 's1',
        title: '查一下沪深300',
        current_message_id: 2,
        inserted_at: '2026-12-19T08:00:00Z',
        messages: [
          { id: 1, parent_id: null, role: 'USER', status: 'FINISHED', inserted_at: '2026-12-19T08:00:00Z', fragments: [{ type: 'REQUEST', content: '沪深300 今天涨了多少？' }] },
          {
            id: 2,
            parent_id: 1,
            role: 'ASSISTANT',
            status: 'FINISHED',
            inserted_at: '2026-12-19T08:00:20Z',
            fragments: [
              { type: 'THINK', content: '先搜索', elapsed_secs: 2 },
              { type: 'TOOL_SEARCH', queries: ['沪深300 今日涨幅'], results: [{ url: 'https://example.com/a', title: '行情', snippet: '上涨 1.2%' }], status: 'FINISHED' },
              { type: 'RESPONSE', content: '今天上涨约 1.2%。' },
            ],
          },
        ],
      }),
    );
    const r = importExport(dir, { recentDays: 36500 });
    assert.equal(r.source, 'deepseek');
    const s = parseChat(join(r.folder, 's1.json'));
    assert.equal(s.agentLabel, 'DeepSeek');
    assert.equal(s.turns[0]!.reply, '今天上涨约 1.2%。');
    const search = s.steps.find((x) => x.tool === 'WebSearch');
    assert.equal(search?.label, '沪深300 今日涨幅');
    assert.match(search?.result ?? '', /上涨 1\.2%/);
    assert.ok(!s.steps.some((x) => x.result.includes('先搜索')), 'thinking is left out');
  });

  test('Claude export: messages, tool use and attachments', () => {
    const f = join(tmp, 'claude-conversations.json');
    writeFileSync(
      f,
      JSON.stringify([
        {
          uuid: 'c-1',
          name: '整理会议纪要',
          created_at: '2026-12-18T02:00:00Z',
          updated_at: '2026-12-18T02:10:00Z',
          chat_messages: [
            { uuid: 'm1', sender: 'human', text: '把附件整理成纪要', created_at: '2026-12-18T02:00:00Z', attachments: [{ file_name: 'meeting.txt' }] },
            {
              uuid: 'm2',
              sender: 'assistant',
              created_at: '2026-12-18T02:01:00Z',
              content: [
                { type: 'tool_use', name: 'artifacts', input: { title: '会议纪要' } },
                { type: 'tool_result', content: [{ type: 'text', text: 'OK' }] },
                { type: 'text', text: '纪要已整理好。' },
              ],
            },
          ],
        },
      ]),
    );
    const r = importExport(f, { recentDays: 36500 });
    assert.equal(r.source, 'claude');
    const s = parseChat(join(r.folder, 'c-1.json'));
    assert.match(s.turns[0]!.prompt, /\[附件 meeting\.txt\]/);
    assert.equal(s.steps.find((x) => x.tool === 'Write')?.label, '会议纪要');
    assert.equal(s.turns[0]!.reply, '纪要已整理好。');
  });
});
