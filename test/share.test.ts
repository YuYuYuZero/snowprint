import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DEFAULT_CONFIG, type Config } from '../src/config.ts';
import { shareCleaner, writeShare, SHARE_DIRS } from '../src/share.ts';
import type { Topology } from '../src/types.ts';

const config = (cmd: string): Config => ({ ...DEFAULT_CONFIG, agents: { ...DEFAULT_CONFIG.agents, 'claude-code': { ...DEFAULT_CONFIG.agents['claude-code'], command: cmd } } });

describe('share', () => {
  test('cleans what leaves the machine', () => {
    const clean = shareCleaner(config('/usr/local/bin/myclaude'));
    assert.equal(clean(`${homedir()}/work/app/index.html`), '~/work/app/index.html');
    assert.equal(clean('ran myclaude -p, then myclaude-ish stays'), 'ran claude -p, then myclaude-ish stays');
    assert.equal(clean('mail me at someone@example.com'), 'mail me at «邮箱已隐藏»');
    assert.equal(clean('logo@2x.png'), 'logo@2x.png');
    assert.ok(!clean('key sk-ant-abcdefghijklmnopqrstuvwxyz0123').includes('abcdefghijklmnop'));
  });

  test('copies a page with its folder and points the map at the copy', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'sp-share-'));
    try {
      const root = join(tmp, 'proj');
      mkdirSync(join(root, 'game', 'img'), { recursive: true });
      mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
      writeFileSync(join(root, 'game', 'index.html'), '<script src="app.js"></script>');
      writeFileSync(join(root, 'game', 'app.js'), 'console.log(1)');
      writeFileSync(join(root, 'game', 'img', 'a.png'), 'png');
      writeFileSync(join(root, 'game', '.env'), 'SECRET=1');
      writeFileSync(join(root, 'game', 'notes.md'), `see ${homedir()}/secret-place and write to a@example.com`);
      writeFileSync(join(root, 'node_modules', 'x', 'big.js'), 'x');
      const fx = JSON.parse(readFileSync(new URL('../../test/fixtures/sample-topology.json', import.meta.url), 'utf8')) as Topology;
      const t: Topology = {
        ...fx,
        project: { ...fx.project, root, name: 'proj' },
        deliverables: [{ id: 'dl:game', kind: 'app', title: '小游戏', path: 'game', entry: join(root, 'game', 'index.html'), entryRel: 'game/index.html', exists: true, url: null, fileIds: [], intentIds: [] } as unknown as Topology['deliverables'][number]],
        sources: [],
        live: null,
      };
      const out = join(tmp, 'share');
      const r = writeShare(out, [{ kind: 'map', name: 'proj', topology: t }], config('claude'), () => {});
      assert.ok(existsSync(r.index));
      const files = join(out, SHARE_DIRS.files, 'proj', 'game');
      assert.ok(existsSync(join(files, 'index.html')) && existsSync(join(files, 'app.js')) && existsSync(join(files, 'img', 'a.png')));
      assert.ok(!existsSync(join(files, '.env')), 'hidden files stay behind');
      assert.equal(readFileSync(join(files, 'notes.md'), 'utf8'), 'see ~/secret-place and write to «邮箱已隐藏»', 'documents are cleaned too');
      assert.ok(!existsSync(join(out, SHARE_DIRS.files, 'proj', 'node_modules')), 'dependencies folders stay behind');
      const html = readFileSync(join(out, SHARE_DIRS.maps, 'proj.html'), 'utf8');
      assert.ok(html.includes(`../${encodeURIComponent(SHARE_DIRS.files)}/proj/game/index.html`), 'the map links to the copy');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
