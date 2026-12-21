/**
 * End-to-end tests on a synthetic Claude Code transcript and a temp git repo.
 * Nothing here reads the user's real sessions.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { encodeProjectDir } from '../src/adapters/claude-code.ts';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import { applyEnrichment } from '../src/llm/index.ts';
import { validateOutput } from '../src/llm/prompt.ts';
import { redact } from '../src/llm/redact.ts';
import { writesFile } from '../src/reconcile.ts';
import { buildStory } from '../src/story.ts';
import type { DiffLine, Story, Topology } from '../src/types.ts';

delete process.env.CLAUDE_CONFIG_DIR;
const testHome = mkdtempSync(join(tmpdir(), 'review-home-'));
process.env.SNOWPRINT_HOME = testHome;

const config: Config = structuredClone(DEFAULT_CONFIG);
config.agents['claude-code'].configDirs = [];

const tmpRoots: string[] = [];
after(() => {
  for (const d of [...tmpRoots, testHome]) rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
}

function newRepo(name: string, files: Record<string, string>): string {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'review-test-')));
  tmpRoots.push(parent);
  const root = join(parent, name);
  mkdirSync(root);
  sh(root, 'init', '-q');
  for (const [p, c] of Object.entries(files)) write(root, p, c);
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', 'base');
  return root;
}

function write(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
}

/** Builds transcript records in the shape Claude Code writes them. */
class Transcript {
  records: object[] = [];
  private t = Date.now() + 5_000;
  private n = 0;
  constructor(private cwd: string, private sessionId: string) {}
  private ts(): string {
    this.t += 1000;
    return new Date(this.t).toISOString();
  }
  prompt(text: string): this {
    this.records.push({ type: 'user', timestamp: this.ts(), cwd: this.cwd, sessionId: this.sessionId, message: { role: 'user', content: text } });
    return this;
  }
  say(text: string): this {
    this.records.push({ type: 'assistant', timestamp: this.ts(), cwd: this.cwd, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    return this;
  }
  tool(name: string, input: object, result: object | null, opts: { isError?: boolean; output?: string } = {}): this {
    const id = `toolu_${++this.n}`;
    this.records.push({ type: 'assistant', timestamp: this.ts(), cwd: this.cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    this.records.push({
      type: 'user',
      timestamp: this.ts(),
      cwd: this.cwd,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: opts.output ?? 'ok', is_error: opts.isError === true }] },
      ...(result ? { toolUseResult: result } : {}),
    });
    return this;
  }
  save(claudeDir: string): void {
    const dir = join(claudeDir, 'projects', encodeProjectDir(this.cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${this.sessionId}.jsonl`), this.records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
}

function changed(story: Story, file: string): DiffLine[] {
  return story.hunks.filter((h) => h.file === file).flatMap((h) => h.lines.filter((l) => l.kind !== 'ctx'));
}

function lineOf(story: Story, file: string, text: string): DiffLine {
  const l = changed(story, file).find((x) => x.text === text);
  assert.ok(l, `expected a changed line ${JSON.stringify(text)} in ${file}`);
  return l;
}

const APP_BASE = 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n';
const APP_T1 = "function add(a, b) {\n  if (typeof a !== 'number') throw new TypeError('a');\n  return a + b;\n}\nmodule.exports = { add };\n";
const SUB_T1 = 'function sub(a, b) {\n  return a - b;\n}\nmodule.exports = { sub };\n';
const SUB_T2 = 'function sub(first, ...rest) {\n  return rest.reduce((acc, x) => acc - x, first);\n}\nmodule.exports = { sub };\n';

describe('review of a two-turn session', () => {
  let story: Story;
  let root: string;

  before(() => {
    root = newRepo('demo', { 'src/app.js': APP_BASE, 'README.md': '# demo\n' });
    const claudeDir = join(root, '..', 'claude-config');
    const abs = (p: string) => join(root, p);
    const t = new Transcript(root, '11111111-aaaa-4bbb-8ccc-000000000001');
    t.prompt('给 add 加参数校验，并新增 sub 函数')
      .tool('Edit', { file_path: abs('src/app.js'), old_string: '  return a + b;', new_string: "  if (typeof a !== 'number') throw new TypeError('a');\n  return a + b;" }, {
        filePath: abs('src/app.js'),
        oldString: '  return a + b;',
        newString: "  if (typeof a !== 'number') throw new TypeError('a');\n  return a + b;",
        originalFile: APP_BASE,
        userModified: false,
        replaceAll: false,
      })
      .tool('Write', { file_path: abs('src/sub.js'), content: SUB_T1 }, { type: 'create', filePath: abs('src/sub.js'), content: SUB_T1 })
      .tool('Write', { file_path: abs('src/tmp.js'), content: "console.log('scratch');\n" }, { type: 'create', filePath: abs('src/tmp.js'), content: "console.log('scratch');\n" })
      .tool('Bash', { command: 'npm test', description: 'Run tests' }, { stdout: '1 failing', stderr: '', interrupted: false }, { isError: true, output: '1 failing' })
      .say('完成了。所有测试都通过了。')
      .prompt('<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>')
      .prompt('删掉临时文件，再把 sub 改成支持多个参数')
      .tool('Bash', { command: 'rm src/tmp.js' }, { stdout: '', stderr: '', interrupted: false, bashEditDiff: { files: [{ filePath: abs('src/tmp.js'), deleted: true, hunks: [] }] } })
      .tool('Edit', { file_path: abs('src/sub.js'), old_string: 'x', new_string: 'y' }, {
        filePath: abs('src/sub.js'),
        oldString: 'function sub(a, b) {\n  return a - b;\n}',
        newString: 'function sub(first, ...rest) {\n  return rest.reduce((acc, x) => acc - x, first);\n}',
        originalFile: SUB_T1,
        userModified: false,
        replaceAll: false,
      })
      .tool('Bash', { command: "cat > src/gen.txt <<'EOF'\nhello generated\nworld generated\nEOF" }, { stdout: '', stderr: '', interrupted: false, bashEditDiff: { unavailable: true, moreFiles: 0, files: [] } })
      .tool('Bash', { command: 'npm test', description: 'Run tests' }, { stdout: '3 passing', stderr: '', interrupted: false })
      .say('改好了，测试通过。');
    t.save(claudeDir);

    // Working tree after the session, plus one human edit the transcript never saw.
    write(root, 'src/app.js', APP_T1 + '// reviewed by a human\n');
    write(root, 'src/sub.js', SUB_T2);
    write(root, 'src/gen.txt', 'hello generated\nworld generated\n');

    story = buildStory({ repoPath: root, config, extraClaudeDirs: [claudeDir] });
  });

  test('finds the session and splits it into turns', () => {
    assert.equal(story.sessions.length, 1);
    assert.equal(story.turns.length, 2);
    assert.equal(story.requirements.length, 2, 'one requirement per real request');
    assert.match(story.turns[0]!.prompt, /参数校验/);
    assert.equal(story.repo.base.sha, sh(root, 'rev-parse', 'HEAD').trim());
  });

  test('attributes each changed line to the request that produced it', () => {
    assert.deepEqual(story.files.map((f) => f.path).sort(), ['src/app.js', 'src/gen.txt', 'src/sub.js']);
    const guard = lineOf(story, 'src/app.js', "  if (typeof a !== 'number') throw new TypeError('a');");
    assert.equal(guard.source, 'ai');
    assert.equal(guard.turnId, 's1t1');
    const reduce = lineOf(story, 'src/sub.js', '  return rest.reduce((acc, x) => acc - x, first);');
    assert.equal(reduce.turnId, 's1t2');
    const exportLine = lineOf(story, 'src/sub.js', 'module.exports = { sub };');
    assert.equal(exportLine.turnId, 's1t1');
  });

  test('marks lines nobody recorded as unknown', () => {
    const human = lineOf(story, 'src/app.js', '// reviewed by a human');
    assert.equal(human.source, 'unknown');
    assert.equal(human.opId, null);
    assert.ok(story.risks.some((r) => r.kind === 'unattributed'));
  });

  test('credits a heredoc-written file to its command, flagged as inferred', () => {
    const l = lineOf(story, 'src/gen.txt', 'hello generated');
    const op = story.ops.find((o) => o.id === l.opId);
    assert.ok(op);
    assert.equal(op.basis, 'inferred');
    assert.match(op.command ?? '', /cat > src\/gen\.txt/);
    assert.equal(l.turnId, 's1t2');
    assert.ok(story.risks.some((r) => r.kind === 'inferred-attribution'));
  });

  test('records the abandoned scratch file as a superseded attempt', () => {
    const tmpOp = story.ops.find((o) => o.file === 'src/tmp.js' && o.tool === 'Write');
    assert.ok(tmpOp);
    assert.equal(tmpOp.status, 'superseded');
    const a = story.attempts.find((x) => x.opId === tmpOp.id);
    assert.ok(a);
    assert.deepEqual(a.supersededByTurnIds, ['s1t2']);
    assert.ok(!story.files.some((f) => f.path === 'src/tmp.js'));
  });

  test('checks the agent’s claims against what actually ran', () => {
    const t1 = story.claims.find((c) => c.turnId === 's1t1' && c.kind === 'test');
    const t2 = story.claims.find((c) => c.turnId === 's1t2' && c.kind === 'test');
    assert.equal(t1?.verdict, 'contradicted');
    assert.equal(t2?.verdict, 'verified');
    assert.equal(story.risks[0]?.kind, 'contradicted-claim');
    assert.equal(story.risks[0]?.level, 'high');
  });

  test('groups hunks by request and links steps to ops', () => {
    // The human line sits next to an AI line, so it shares that hunk (and group) and is marked per line.
    assert.deepEqual(story.groups.map((g) => g.turnId), ['s1t1', 's1t2']);
    const genStep = story.turns[1]!.steps.find((s) => s.label.includes('gen.txt') || s.tool === 'Bash');
    assert.ok(genStep);
    assert.ok(story.turns[1]!.steps.some((s) => s.opId && story.ops.find((o) => o.id === s.opId)?.basis === 'inferred'));
    assert.ok(story.headline.text.length > 0);
  });
});

describe('a file that already had uncommitted content', () => {
  test('anchors the recorded change and leaves the rest unknown', () => {
    const root = newRepo('pre', { 'README.md': '# pre\n' });
    write(root, 'notes.md', 'alpha\nbeta\ngamma\ndelta\n'); // untracked before the session
    const claudeDir = join(root, '..', 'claude-config');
    new Transcript(root, '22222222-aaaa-4bbb-8ccc-000000000002')
      .prompt('改一下 notes')
      .tool('Bash', { command: "sed -i '' 's/beta/BETA changed/' notes.md" }, {
        stdout: '',
        stderr: '',
        interrupted: false,
        bashEditDiff: { files: [{ filePath: join(root, 'notes.md'), hunks: [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' alpha', '-beta', '+BETA changed', ' gamma', ' delta'] }] }] },
      })
      .say('好了')
      .save(claudeDir);
    write(root, 'notes.md', 'alpha\nBETA changed\ngamma\ndelta\n');
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [claudeDir] });
    const changedLine = lineOf(story, 'notes.md', 'BETA changed');
    assert.equal(changedLine.source, 'ai');
    assert.equal(story.ops.find((o) => o.id === changedLine.opId)?.basis, 'anchored');
    assert.equal(lineOf(story, 'notes.md', 'alpha').source, 'unknown');
    assert.ok(!story.ops.some((o) => o.basis === 'inferred'), 'pre-existing content must not be credited to the command');
  });
});

describe('content written outside line-level records', () => {
  test('attributes heredoc appends chunk by chunk to their own turns', () => {
    const root = newRepo('heredoc', { 'README.md': '# h\n' });
    const claudeDir = join(root, '..', 'claude-config');
    const part1 = ['<!doctype html>', '<title>Paper cut</title>', '<script>', 'const stage = document.querySelector("#stage");', 'function fold(paper) { return paper.map((p) => p * 2); }'];
    const part2 = ['function unfold(paper) { return paper.map((p) => p / 2); }', 'window.addEventListener("load", () => fold([1, 2]));', '</script>'];
    const cmd = (lines: string[], op: string) => `cat ${op} ${join(root, 'page.html')} <<'EOF'\n${lines.join('\n')}\nEOF`;
    new Transcript(root, '44444444-aaaa-4bbb-8ccc-000000000004')
      .prompt('先写页面骨架')
      .tool('Bash', { command: cmd(part1, '>') }, { stdout: '', stderr: '', interrupted: false, bashEditDiff: { unavailable: true, files: [] } })
      .prompt('再补上展开逻辑')
      .tool('Bash', { command: cmd(part2, '>>') }, { stdout: '', stderr: '', interrupted: false, bashEditDiff: { unavailable: true, files: [] } })
      .save(claudeDir);
    write(root, 'page.html', [...part1, ...part2].join('\n') + '\n');
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [claudeDir] });
    const a = lineOf(story, 'page.html', part1[3]!);
    const b = lineOf(story, 'page.html', part2[0]!);
    assert.equal(a.turnId, 's1t1');
    assert.equal(b.turnId, 's1t2');
    assert.equal(story.ops.find((o) => o.id === a.opId)?.basis, 'anchored');
    assert.equal(story.summary.lineSources.unknown, 0);
  });

  test('traces a file assembled from a work directory outside the repo', () => {
    const root = newRepo('assembled', { 'README.md': '# a\n' });
    const work = join(root, '..', 'work', 'game.js');
    const claudeDir = join(root, '..', 'claude-config');
    const code = 'export function score(hits, misses) {\n  const total = hits + misses;\n  return total === 0 ? 0 : Math.round((hits / total) * 100);\n}\n';
    new Transcript(root, '55555555-aaaa-4bbb-8ccc-000000000005')
      .prompt('在工作目录写好再放进仓库')
      .tool('Write', { file_path: work, content: code }, { type: 'create', filePath: work, content: code })
      .tool('Bash', { command: 'mkdir -p demos && cp ../work/game.js demos/game.js' }, { stdout: '', stderr: '', interrupted: false })
      .save(claudeDir);
    write(root, 'demos/game.js', code);
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [claudeDir] });
    const l = lineOf(story, 'demos/game.js', '  const total = hits + misses;');
    const op = story.ops.find((o) => o.id === l.opId);
    assert.equal(l.source, 'ai');
    assert.equal(op?.basis, 'anchored');
    assert.match(op?.command ?? '', /复制自 .*work[\\/]game\.js/);
  });
});

describe('path spelling', { skip: process.platform !== 'darwin' && 'case-insensitive FS only' }, () => {
  test('matches a transcript that spells the repo path in a different case', () => {
    const root = newRepo('CaseRepo', { 'a.txt': 'one\n' });
    const lower = join(root, '..', 'caserepo');
    const claudeDir = join(root, '..', 'claude-config');
    new Transcript(lower, '33333333-aaaa-4bbb-8ccc-000000000003')
      .prompt('加一行')
      .tool('Edit', { file_path: join(lower, 'a.txt'), old_string: 'one', new_string: 'one\ntwo' }, { filePath: join(lower, 'a.txt'), oldString: 'one', newString: 'one\ntwo', originalFile: 'one\n' })
      .save(claudeDir);
    write(root, 'a.txt', 'one\ntwo\n');
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [claudeDir] });
    assert.equal(lineOf(story, 'a.txt', 'two').source, 'ai');
  });
});

describe('helpers', () => {
  test('writesFile tells writers from readers', () => {
    assert.ok(writesFile("cat > src/gen.txt <<'EOF'\nx\nEOF", 'src/gen.txt'));
    assert.ok(writesFile('cp ../work/kite/index.html demos/kite.html', 'demos/kite.html'));
    assert.ok(writesFile('python3 build.py > out/report.md', 'out/report.md'));
    assert.ok(!writesFile('cat src/gen.txt', 'src/gen.txt'));
    assert.ok(!writesFile('grep -n foo src/gen.txt 2>&1', 'src/gen.txt'));
    assert.ok(!writesFile('ls demos/', 'demos/kite.html'));
    assert.ok(!writesFile('cp a.txt b.txt', 'gen.txt'));
    assert.ok(!writesFile('grep -oE "data-x=\\"1\\">listen[^<]{0,30}" index.html | head -1', 'index.html'));
    assert.ok(!writesFile('git add index.html .gitignore && git commit -q -m "init"', 'index.html'));
    assert.ok(writesFile("printf '.DS_Store\\n' > .gitignore", '.gitignore'));
    assert.ok(writesFile("python3 - <<'EOF'\nopen('index.html', 'w').write(html)\nEOF", 'index.html'));
    assert.ok(writesFile("sed -i '' -e 's/a/b/' README.md", 'README.md'));
    assert.ok(!writesFile(`python3 -I -c "h=open('index.html').read();open(sys.argv[1],'w').write(h)" "$T/app.js"`, 'index.html'));
    assert.ok(writesFile(`python3 -c "open('index.html','w').write(x)"`, 'index.html'));
    assert.ok(!writesFile('python3 build.py index.html', 'index.html'));
    assert.ok(!writesFile('grep foo index.html > /tmp/out.txt', 'index.html'));
    assert.ok(writesFile('cat a.txt b.txt > dist/index.html', 'dist/index.html'));
    assert.ok(writesFile('node gen.js | tee out/data.json', 'out/data.json'));
  });

  test('redact masks secrets but keeps code', () => {
    const out = redact('ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwx\nconst password = "hunter2hunter2";\nconst total = a + b;');
    assert.ok(!out.includes('sk-ant-api03'));
    assert.ok(!out.includes('hunter2hunter2'));
    assert.ok(out.includes('const total = a + b;'));
  });

  test('model output is validated before it touches the story', () => {
    const story = {
      groups: [{ id: 'g1', turnId: 's1t1', title: 'old', explanation: null, claimIds: [], by: 'rule' }],
      turns: [{ id: 's1t1' }],
      requirements: [{ id: 'r1', turnId: 's1t1', text: 'x', status: 'changed', groupIds: ['g1'], note: null, by: 'rule' }],
      claims: [],
      evidence: [],
      risks: [],
      summary: { claims: { verified: 0, unverified: 0, contradicted: 0, na: 0 } },
      headline: { text: 'rule', by: 'rule' },
      units: [],
      links: [],
      tour: [],
      insights: [],
    } as unknown as Story;
    const out = validateOutput(
      {
        headline: '新增 sub，并给 add 加校验',
        groups: [{ id: 'g1', title: '参数校验', explanation: '…' }, { id: 'g9', title: 'ghost', explanation: '' }],
        requirements: [{ turnId: 's1t1', text: '新增 sub', status: 'covered', groupIds: ['g1', 'g9'], note: 'diff 里有' }, { turnId: 'nope', text: 'x', status: 'covered', groupIds: [], note: '' }],
        claims: [{ turnId: 's1t1', text: '行为已实现', kind: 'behavior' }],
        risks: [{ level: 'urgent', title: 'bad level', detail: '', groupIds: [] }],
      },
      story,
    );
    assert.equal(out.groups.length, 1);
    assert.equal(out.requirements.length, 1);
    assert.deepEqual(out.requirements[0]!.groupIds, ['g1']);
    assert.equal(out.risks.length, 0);
    applyEnrichment(story, out);
    assert.equal(story.headline.by, 'llm');
    assert.equal(story.groups[0]!.title, '参数校验');
    assert.equal(story.requirements[0]!.status, 'covered');
    assert.equal(story.claims[0]!.verdict, 'na');
  });

  test('rendered page escapes transcript text', { skip: !existsSync(new URL('../web/src/app.js', import.meta.url)) && 'UI not built' }, async () => {
    const { renderHtml } = await import('../src/html.ts');
    const root = newRepo('xss', { 'a.txt': 'one\n' });
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [] });
    story.turns.push({ id: 's1t1', sessionId: 'x', index: 1, prompt: '</script><script>alert(1)</script>', timestamp: '', reply: null, opIds: [], evidenceIds: [], steps: [], stats: { ops: 0, linesAdded: 0, linesRemoved: 0, linesSurviving: 0, commands: 0, commandsFailed: 0 } });
    const html = renderHtml(story);
    assert.ok(!html.includes('</script><script>alert(1)'));
  });

  test('a session page carries its work map next to the code changes', { skip: !existsSync(new URL('../web/src/app.js', import.meta.url)) && 'UI not built' }, async () => {
    const { renderHtml } = await import('../src/html.ts');
    const root = newRepo('both', { 'a.txt': 'one\n' });
    const story = buildStory({ repoPath: root, config, extraClaudeDirs: [] });
    const topo = { schemaVersion: 1, kind: 'topology', project: { name: '</script>x' } } as unknown as Topology;
    const html = renderHtml(story, topo);
    assert.ok(html.includes('<script id="sp-story"') && html.includes('<script id="sp-topo"'));
    assert.ok(!html.includes('</script>x'));
    assert.ok(!renderHtml(story).includes('<script id="sp-topo"'));
  });
});
