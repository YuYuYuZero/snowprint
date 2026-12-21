import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { findLinks, outlineFile, segmentFile } from '../src/units.ts';
import { dominantSource } from '../src/reconcile.ts';
import { buildTopology, habitProfile, offlineTopology, ruleDomain, ruleTitle, storyProjectRoot } from '../src/observer/topology.ts';
import { validateDistill, type Distill } from '../src/observer/distill.ts';
import { buildOutlinePrompt, outlineContext, outlineHash, validateOutline } from '../src/observer/outline.ts';
import type { DigestTurn, SessionDigest } from '../src/observer/digest.ts';
import type { Hunk, Story } from '../src/types.ts';

const PAGE = `<!doctype html>
<html>
<head>
<title>t</title>
</head>
<style>
/* 面板 */
.hud { color: red; }
.hud .score { font-weight: bold; }
</style>
<body>
<div id="hud" class="hud"><span class="score">0</span></div>
<canvas id="stage"></canvas>
<script>
/* ================= 物理 ================= */
const GRAVITY = 9.8;
function step(dt) {
  const v = GRAVITY * dt;
${'  // physics detail\n'.repeat(14)}  return v;
}
function loop() {
  step(1 / 60);
  draw();
${'  // frame detail\n'.repeat(14)}  requestAnimationFrame(loop);
}
/* ================= 画面 ================= */
function draw() {
${'  // paint detail\n'.repeat(14)}  const c = document.getElementById('stage');
  document.querySelector('.score').textContent = String(Math.random());
  return c;
}
loop();
</script>
</body>
</html>`.split('\n');

function addHunk(file: string, lines: string[]): Hunk {
  return {
    id: 'h1',
    file,
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: lines.length,
    lines: lines.map((text, i) => ({ kind: 'add', text, oldNo: null, newNo: i + 1, opId: 'o1', turnId: 's1t1', source: 'ai' })),
    primaryTurnId: 's1t1',
    turnIds: ['s1t1'],
    source: 'ai',
    groupId: 'g1',
    unitIds: [],
  };
}

describe('units', () => {
  test('outline names functions, styles and page sections, with comment sections', () => {
    const blocks = outlineFile('a.html', PAGE);
    const names = blocks.map((b) => b.name);
    assert.ok(names.includes('step()'), names.join(' | '));
    assert.ok(names.includes('loop()'));
    assert.ok(names.includes('draw()'));
    assert.equal(blocks.find((b) => b.name === 'draw()')!.section, '画面');
    assert.equal(blocks.find((b) => b.name === 'step()')!.section, '物理');
    assert.ok(blocks.some((b) => b.kind === 'style' && b.defines.includes('.hud')));
    assert.ok(blocks.some((b) => b.kind === 'markup' && b.defines.includes('#stage')));
    // Blocks cover the file without gaps.
    for (let i = 1; i < blocks.length; i++) assert.equal(blocks[i]!.start, blocks[i - 1]!.end + 1);
  });

  test('a big new file splits into units with calls, styles and lookups between them', () => {
    // Pad so the hunk counts as large.
    const page = [...PAGE.slice(0, -3), ...Array.from({ length: 30 }, (_, i) => `// filler ${i}`), ...PAGE.slice(-3)];
    const h = addHunk('a.html', page);
    let n = 0;
    const units = segmentFile({ file: 'a.html', hunks: [h], content: page, dominantSource, nextId: () => `u${++n}` });
    assert.ok(units.length >= 5, units.map((u) => u.name).join(' | '));
    assert.deepEqual(h.unitIds, units.map((u) => u.id));
    assert.equal(units[0]!.lineStart, 0);
    assert.equal(units[units.length - 1]!.lineEnd, page.length);
    const links = findLinks({ units, contents: new Map([['a.html', page]]), files: ['a.html'] });
    const byName = (name: string) => units.find((u) => u.name === name)!.id;
    const has = (from: string, to: string, kind: string) => links.some((l) => l.from.id === from && l.to.id === to && l.kind === kind);
    assert.ok(has(byName('loop()'), byName('step()'), 'calls'));
    assert.ok(has(byName('loop()'), byName('draw()'), 'calls'));
    const canvas = units.find((u) => u.defines.includes('#stage'))!;
    assert.ok(has(byName('draw()'), canvas.id, 'queries'));
    const css = units.find((u) => u.kind === 'style')!;
    assert.ok(links.some((l) => l.from.id === css.id && l.kind === 'styles'));
  });
});

function turn(index: number, prompt: string, over: Partial<DigestTurn> = {}): DigestTurn {
  return {
    index,
    prompt,
    title: prompt,
    timestamp: `2026-12-18T10:0${index}:00.000Z`,
    endTimestamp: `2026-12-18T10:0${index}:30.000Z`,
    reply: '好了',
    steps: [
      { n: 1, tool: 'Read', label: 'src/a.js', result: 'function add(a, b) { return a - b }', isError: false, sidechain: false, timestamp: `2026-12-18T10:0${index}:05.000Z` },
      { n: 2, tool: 'Edit', label: 'src/a.js', result: 'ok', isError: false, sidechain: false, timestamp: `2026-12-18T10:0${index}:10.000Z` },
    ],
    files: [{ path: 'src/a.js', created: false }],
    attempts: [],
    stats: { toolCalls: 2, lookups: 1, edits: 1, checks: 3, failedChecks: 1, deadEnds: 0, linesKept: 3, verified: true },
    hash: `h${index}`,
    ...over,
  };
}

function digest(id: string, startedAt: string, turns: DigestTurn[]): SessionDigest {
  return {
    v: 4,
    id,
    agent: 'claude-code',
    agentLabel: 'Claude Code',
    title: null,
    cwd: '/r',
    projectRoot: '/r',
    isGit: true,
    startedAt,
    endedAt: startedAt,
    transcriptPath: `/t/${id}.jsonl`,
    mtimeMs: 0,
    size: 0,
    resumeCommand: null,
    turns,
    units: [{ key: 'src/a.js#add()', file: 'src/a.js', name: 'add()', kind: 'function', section: null, isNew: false, linesAdded: 3, turnLines: { [turns[0]!.index]: 3 }, code: 'function add(a, b) {\n  return a + b;\n}', explainKey: `none-${id}` }],
    links: [],
    checks: [
      { n: 1, turnIndex: turns[0]!.index, kind: 'test', command: 'npm test', ok: false, afterLastEdit: false, files: ['src/a.js'], timestamp: turns[0]!.timestamp, outputTail: 'fail' },
      { n: 2, turnIndex: turns[0]!.index, kind: 'test', command: 'npm test', ok: false, afterLastEdit: false, files: [], timestamp: turns[0]!.timestamp, outputTail: 'fail' },
      { n: 3, turnIndex: turns[0]!.index, kind: 'test', command: 'npm test', ok: true, afterLastEdit: true, files: [], timestamp: turns[0]!.endTimestamp, outputTail: 'pass' },
    ],
    files: [{ path: 'src/a.js', status: 'modified' }],
  };
}

describe('topology', () => {
  const observer = { state: 'snapshot' as const, llm: 'off' as const, provider: null, queue: 0, activity: null, lastEventAt: null, error: null };
  const d1 = digest('S1', '2026-12-18T10:00:00.000Z', [turn(1, '修复 add 的 bug：结果不对')]);
  const d2 = digest('S2', '2026-12-18T11:00:00.000Z', [turn(1, '还是不对，你再看看 add')]);

  test('an outline keeps only refs that exist, mapped to real ids', () => {
    const t = buildTopology({ key: 'k', root: '/r', name: 'r', isGit: true, digests: [d1], distills: new Map(), activeSessions: new Set(), pendingTurns: new Set(), observer, reviewUrl: () => null });
    const ctx = outlineContext(t, 'S1')!;
    assert.equal(ctx.refs.get('r1'), 'i:S1:1');
    assert.ok(buildOutlinePrompt(ctx, 'zh').includes('"ref": "r1"'));
    const raw = {
      title: '修好 add',
      inputs: [
        { ref: 'r1', title: '修复 add 结果不对', domain: 'debug', keep: true },
        { ref: 'r9', title: '不存在的一轮', domain: 'build', keep: true },
      ],
      results: [
        {
          refs: ['d99'],
          kind: 'finding',
          title: 'add 的根因',
          summary: '参数没做类型检查',
          status: 'done',
          steps: [{ title: '定位根因', detail: '对比输入输出', kind: 'investigate', refs: ['r1', 'r7'], kids: [{ title: '复现', detail: '', kind: 'nonsense', refs: ['r1'] }] }],
        },
        { refs: [], kind: 'decision', title: '', summary: '', status: 'done', steps: [] },
      ],
      drop: ['d42'],
      open: [{ title: '没验证', detail: '改完没跑测试', refs: ['r1'] }],
    };
    const o = validateOutline(raw, ctx, 'h1', 'm');
    assert.deepEqual(Object.keys(o.inputs), ['i:S1:1']);
    assert.equal(o.inputs['i:S1:1']!.domain, 'debug');
    assert.equal(o.results.length, 1, 'a result without a title is dropped');
    assert.deepEqual(o.results[0]!.refs, []);
    assert.deepEqual(o.results[0]!.steps[0]!.intentIds, ['i:S1:1']);
    assert.equal(o.results[0]!.steps[0]!.kids[0]!.kind, 'build', 'unknown kinds fall back');
    assert.deepEqual(o.drop, []);
    assert.deepEqual(o.open[0]!.intentIds, ['i:S1:1']);
  });

  test('an outline made from older turns is marked stale', () => {
    const fresh = outlineHash(d1, () => false);
    const mk = (hash: string) =>
      buildTopology({ key: 'k', root: '/r', name: 'r', isGit: true, digests: [d1], distills: new Map(), outlines: new Map([['S1', { sessionId: 'S1', hash, stale: false, model: null, madeAt: '', title: 't', inputs: {}, results: [], drop: [], open: [] }]]), activeSessions: new Set(), pendingTurns: new Set(), observer, reviewUrl: () => null });
    assert.equal(mk(fresh).outlines?.[0]?.stale, false);
    assert.equal(mk('old').outlines?.[0]?.stale, true);
    assert.notEqual(outlineHash(d1, () => true), fresh, 'reading a turn changes what the outline builds on');
  });

  test('a saved session page keeps no links back to the observer run', () => {
    const t = buildTopology({ key: 'k', root: '/r', name: 'r', isGit: true, digests: [d1], distills: new Map(), activeSessions: new Set(['S1']), pendingTurns: new Set(), observer, reviewUrl: (sid) => `http://127.0.0.1:1/t/p/k/review/${sid}` });
    t.live = { url: 'http://127.0.0.1:1/t/p/k/', preview: 'http://localhost:1/t/f/k/', api: 'http://127.0.0.1:1/t/api/' };
    const off = offlineTopology(t);
    assert.equal(off.live, null);
    assert.ok(off.sessions.every((ss) => ss.reviewUrl === null && !ss.active));
    assert.ok(t.live && t.sessions[0]!.reviewUrl, 'the live topology itself is untouched');
  });

  test("a story's map comes from the project its session ran in", () => {
    const story = { repo: { root: '/w/app' }, sessions: [{ cwd: '/w' }] } as unknown as Story;
    assert.equal(storyProjectRoot(story, () => null), '/w');
    assert.equal(storyProjectRoot(story, (d) => (d === '/w' ? '/w' : null)), '/w');
    assert.equal(storyProjectRoot({ ...story, sessions: [] } as Story, () => null), '/w/app');
  });

  test('sessions merge on shared artifacts; checks collapse per kind', () => {
    const t = buildTopology({ key: 'k', root: '/r', name: 'r', isGit: true, digests: [d2, d1], distills: new Map(), activeSessions: new Set(), pendingTurns: new Set(), observer, reviewUrl: () => null });
    const art = t.nodes.find((n) => n.id === 'a:src/a.js#add()')!;
    assert.equal(art.touches, 2);
    assert.ok(t.edges.some((e) => e.from === 'i:S1:1' && e.to === art.id));
    assert.ok(t.edges.some((e) => e.from === 'i:S2:1' && e.to === art.id));
    const checks = t.nodes.filter((n) => n.type === 'check' && n.sessionId === 'S1');
    assert.equal(checks.length, 1);
    assert.match(checks[0]!.title, /×3/);
    assert.equal(checks[0]!.status, 'ok');
    assert.equal(t.nodes.find((n) => n.id === 'i:S1:1')!.domain, 'debug');
    assert.equal(ruleDomain(turn(1, '提交并推送到 main', { stats: { ...turn(1, '').stats, edits: 0 } })), 'ops');
  });

  test('observer distill adds anchored evidence, conclusions and a correction', () => {
    const ctx = { project: 'r', lang: 'zh' as const, recent: [{ id: 'i:S1:1', title: '修复 add', domain: 'debug', when: '' }], session: d2, turn: d2.turns[0]!, nextPrompt: null, units: [{ unit: d2.units[0]!, explained: null }] };
    const out: Distill = validateDistill(
      {
        intent: { title: '再查 add', detail: '', domain: 'debug', relation: 'corrects', relatesTo: 'i:S1:1', outcome: 'done', outcomeNote: '', correctedByNext: false },
        steps: [
          { title: '怀疑减号', detail: '', kind: 'hypothesis', stepRefs: [1, 99], artifactKeys: ['src/a.js#add()', 'nope'] },
          { title: '排除缓存问题', detail: '', kind: 'ruled-out', stepRefs: [2], artifactKeys: [] },
        ],
        evidence: [
          { stepRef: 1, title: '用的是减号', why: '加法写成了减法', conclusion: 0, stance: 'supports' },
          { stepRef: 42, title: '不存在的步骤', why: '', conclusion: -1, stance: 'supports' },
        ],
        conclusions: [{ title: '根因：运算符写错', detail: '', artifactKeys: ['src/a.js#add()'], files: ['src/a.js'] }],
        issues: [],
        artifacts: [{ key: 'src/a.js#add()', title: '加法', what: '两数相加', why: '核心', notice: '', importance: 3 }],
      },
      ctx,
    );
    assert.equal(out.evidence.length, 1, 'evidence must point at a real step');
    assert.deepEqual(out.steps[0]!.stepRefs, [1]);
    assert.deepEqual(out.steps[0]!.artifactKeys, ['src/a.js#add()']);
    const t = buildTopology({ key: 'k', root: '/r', name: 'r', isGit: true, digests: [d1, d2], distills: new Map([['S2:1', out]]), activeSessions: new Set(), pendingTurns: new Set(), observer, reviewUrl: () => null });
    const ev = t.nodes.find((n) => n.type === 'evidence')!;
    assert.equal(ev.quote, 'function add(a, b) { return a - b }', 'quote comes from the record, not the model');
    assert.equal(ev.tool, 'Read');
    assert.ok(t.edges.some((e) => e.kind === 'supports' && e.from === ev.id));
    assert.ok(t.edges.some((e) => e.kind === 'corrects' && e.from === 'i:S2:1' && e.to === 'i:S1:1'));
    assert.equal(t.nodes.find((n) => n.id === 'i:S1:1')!.status, 'corrected');
    const ruled = t.nodes.find((n) => n.type === 'step' && n.title === '排除缓存问题')!;
    assert.equal(ruled.status, 'ruled-out', 'a ruled-out hypothesis is settled, not failed');
    assert.deepEqual(ruled.tags, ['ruled-out']);
    const profile = habitProfile([t], []);
    const dbg = profile.byDomain.find((x) => x.domain === 'debug')!;
    assert.equal(dbg.intents, 2);
    assert.equal(dbg.correctedRate, 0.5);
  });
});

describe('rule titles', () => {
  test('a short follow-up is titled by what the turn did, never by its number', () => {
    assert.equal(ruleTitle(turn(2, '继续'), '修复 add 的 bug'), '继续：改 a.js');
    const push = turn(3, '推送吧。', {
      files: [],
      steps: [{ n: 1, tool: 'Bash', label: 'git push origin main', result: 'ok', isError: false, sidechain: false, timestamp: '2026-12-18T10:03:05.000Z' }],
    });
    assert.equal(ruleTitle(push, null), '推送吧：推送到远端');
    // Nothing to say about it: fall back to the previous request for 继续.
    assert.equal(ruleTitle(turn(4, '继续', { files: [], steps: [], stats: { ...turn(4, 'x').stats, lookups: 0 } }), '修复 add 的 bug'), '接着做：修复 add 的 bug');
  });

  test('a real request keeps its own words', () => {
    assert.equal(ruleTitle(turn(1, '修复 add 的 bug：结果不对'), null), '修复 add 的 bug：结果不对');
  });
});
