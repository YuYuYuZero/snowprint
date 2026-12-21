import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { collectDeliverables, collectSources, producedPaths } from '../src/observer/outcomes.ts';
import type { DigestStep, DigestTurn, SessionDigest } from '../src/observer/digest.ts';

// Under /tmp: prompt paths are only recognised under user-like roots (/Users, /home, /tmp…), not /var/folders.
// Windows paths are recognised by their drive letter, so the normal temp folder works there.
const base = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'sp-outcomes-') : '/tmp/sp-outcomes-');
const root = join(base, 'proj');
const next = join(base, 'notes');
after(() => rmSync(base, { recursive: true, force: true }));

function put(rel: string, body: string, dir = root): void {
  const p = join(dir, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, body);
}

put('games/drum/index.html', '<!doctype html><html><head><title>鼓点闯关</title></head><body><script src="app.js"></script></body></html>');
put('games/drum/app.js', 'console.log(1)');
put('games/kite.html', '<!doctype html><html><head><title>纸鸢</title></head><body></body></html>');
put('games/head.html', '<header>fragment</header>');
put('paper/code/README.md', 'run step 1 then 2');
put('paper/paper.md', '# 层次风险平价在A股中的表现\n\n正文');
put('tools/package.json', '{"name":"gametools"}');
put('tools/build.js', '1');
put('report.md', '# 调研补充版\n\n内容', next);
put('spec.md', '# 母稿', base);

let seq = 0;
function step(tool: string, label: string, result = ''): DigestStep {
  seq++;
  return { n: seq, tool, label, result, isError: false, sidechain: false, timestamp: `2026-12-18T10:00:${String(seq).padStart(2, '0')}.000Z` };
}

function turn(index: number, prompt: string, over: Partial<DigestTurn>): DigestTurn {
  return {
    index,
    prompt,
    title: prompt,
    timestamp: `2026-12-18T10:0${index}:00.000Z`,
    endTimestamp: `2026-12-18T10:0${index}:30.000Z`,
    reply: '好了',
    steps: [],
    files: [],
    attempts: [],
    stats: { toolCalls: 0, lookups: 0, edits: 0, checks: 0, failedChecks: 0, deadEnds: 0, linesKept: 0, verified: false },
    hash: `h${index}`,
    ...over,
  };
}

const longAnswer = `## 结论：推荐 5 个方向\n\n${'这是一段很长的调研说明。'.repeat(40)}`;
const d: SessionDigest = {
  v: 4,
  id: 'S1',
  agent: 'claude-code',
  agentLabel: 'Claude Code',
  title: null,
  cwd: root,
  projectRoot: root,
  isGit: false,
  startedAt: '2026-12-18T10:00:00.000Z',
  endedAt: '2026-12-18T10:09:00.000Z',
  transcriptPath: '/t/S1.jsonl',
  mtimeMs: 0,
  size: 0,
  resumeCommand: null,
  turns: [
    turn(1, `看看 '${join(base, 'spec.md')}' 和 https://github.com/acme/widget ，做个鼓游戏 [图片]`, {
      steps: [step('Read', join(base, 'spec.md')), step('WebFetch', 'https://herdr.dev/docs/plugins/'), step('WebSearch', 'world model survey'), step('Read', join(root, 'games/drum/app.js')), step('Bash', 'curl -s https://me.github.io/proj/games/drum/ | head', 'ok')],
      files: [
        { path: 'games/drum/index.html', created: true },
        { path: 'games/drum/app.js', created: true },
        { path: 'games/kite.html', created: true },
        { path: 'games/head.html', created: true },
      ],
      reply: '已上线：https://me.github.io/proj/games/drum/',
    }),
    turn(2, '写论文和说明', { files: [{ path: 'paper/paper.md', created: true }, { path: 'paper/code/README.md', created: true }, { path: 'tools/build.js', created: false }] }),
    turn(3, '调研一下还缺哪些综述', { reply: longAnswer }),
    turn(4, '存成 md', { elsewhere: [{ path: join(next, 'report.md'), created: true }], reply: longAnswer }),
    turn(5, '再试一次', { reply: `API Error: 500 ${'x'.repeat(400)}` }),
  ],
  units: [],
  links: [],
  checks: [],
  files: [],
};
const intentOf = (s: SessionDigest, t: DigestTurn): string => `i:${s.id}:${t.index}`;

describe('work outcomes', () => {
  const dls = collectDeliverables([d], root, 'proj', intentOf);
  const by = (title: string) => dls.find((x) => x.title === title);

  test('a folder with index.html and its script is one app; single pages stand alone; fragments are not pages', () => {
    const app = by('鼓点闯关')!;
    assert.equal(app.kind, 'app');
    assert.equal(app.entryRel, 'games/drum/index.html');
    assert.equal(app.fileIds.length, 2);
    assert.equal(app.url, 'https://me.github.io/proj/games/drum/', 'deploy address attaches to the app it names');
    assert.equal(by('纸鸢')?.kind, 'page');
    assert.ok(!dls.some((x) => x.kind === 'page' && x.path.endsWith('head.html')));
  });

  test('documents take their heading, or a name with the folder that gives it meaning', () => {
    assert.equal(by('层次风险平价在A股中的表现')?.kind, 'doc');
    assert.ok(by('paper · 说明'), dls.map((x) => x.title).join(' / '));
    assert.equal(by('gametools')?.kind, 'code');
  });

  test('outside files count, answers in the chat count, errors and turns with files do not', () => {
    const report = by('调研补充版')!;
    assert.equal(report.kind, 'doc');
    assert.equal(report.entryRel, null);
    assert.equal(report.entry, join(next, 'report.md'));
    const answers = dls.filter((x) => x.kind === 'answer');
    assert.deepEqual(
      answers.map((x) => x.intentIds[0]),
      ['i:S1:3'],
    );
    assert.equal(answers[0]!.title, '结论：推荐 5 个方向');
  });

  test('sources: what you gave first, then what the AI read and searched; its own outputs and deploy checks excluded', () => {
    const src = collectSources([d], root, producedPaths([d], root), intentOf);
    const given = src.filter((x) => x.fromPrompt).map((x) => x.kind);
    assert.deepEqual(given.sort(), ['file', 'image', 'url']);
    assert.ok(src.findIndex((x) => !x.fromPrompt) > src.findIndex((x) => x.fromPrompt));
    assert.ok(src.some((x) => x.kind === 'url' && x.detail === 'https://herdr.dev/docs/plugins/' && !x.fromPrompt));
    assert.ok(src.some((x) => x.kind === 'search' && x.title === 'world model survey'));
    assert.ok(!src.some((x) => x.detail.endsWith('app.js')), 'a file the work made is an output, not a source');
    assert.ok(!src.some((x) => x.detail.includes('me.github.io')), 'checking its own deployment is not reading material');
    assert.ok(src.some((x) => x.fromPrompt && x.detail === join(base, 'spec.md')));
  });
});
