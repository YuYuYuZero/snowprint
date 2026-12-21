/**
 * `snowprint share`: one folder you can zip, send or host — an index, the work
 * maps, the session pages, and copies of the files they preview, with every
 * link rewritten to the copies. The data is cleaned on the way out: your home
 * folder becomes `~`, local command aliases become the tool's own name,
 * secrets and email addresses are masked.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { Config } from './config.ts';
import { renderHtml, renderTopologyHtml } from './html.ts';
import { redact } from './llm/redact.ts';
import { PRODUCT } from './product.ts';
import type { Story, Topology } from './types.ts';

export interface SharePage {
  kind: 'map' | 'session';
  /** File name (without .html). */
  name: string;
  topology: Topology | null;
  story?: Story;
}

export interface ShareResult {
  index: string;
  pages: number;
  files: number;
  bytes: number;
  /** What was left out, and why. */
  skipped: string[];
}

/** Folder names inside the share. */
export const SHARE_DIRS = { maps: '脑图', sessions: '会话', files: '文件' } as const;

const MAX_FILE = 15 * 1024 * 1024;
const MAX_TREE = 120 * 1024 * 1024;
const MAX_TREE_FILES = 4000;
const SKIP_DIR = /^(?:\.|node_modules$|__pycache__$|venv$|target$|\.next$)/;
const SKIP_FILE = /^(?:\.|id_rsa|id_ed25519|id_ecdsa|credentials)|\.(?:pem|p12|pfx|keystore|jks|sqlite3?|db)$/i;
const PAGE_EXT = /^\.(?:html?|svg)$/i;
/** Documents get the same cleaning as the pages; code and pages are copied byte for byte so they keep working. */
const PROSE_EXT = /^\.(?:md|mdx|markdown|txt|csv|tsv|rst|tex|log)$/i;
/** Scratch and tool folders (the map files them under 其他文件): their page comes along, not the whole folder. */
const SCRATCH = /(?:^|\/)(?:_[^/]*|tmp|temp|scratch|work|tools?|scripts?)(?:\/|$)/i;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})\b/g;
const FILE_TLD = /^(?:png|jpe?g|gif|svg|webp|js|mjs|ts|tsx|css|html?|md|json|txt|py)$/i;

/** The cleaning applied to every string that leaves the machine. */
export function shareCleaner(config: Config): (s: string) => string {
  const home = homedir();
  // Your local command names (kept in your config) become the tool's own name.
  const aliases = [
    [basename(config.agents['claude-code'].command || 'claude'), 'claude'],
    [basename(config.agents.agy.command || 'agy'), 'agy'],
  ].filter(([a, b]) => a && a !== b) as [string, string][];
  const alias = aliases.map(([a, b]) => [new RegExp(`(?<![\\w-])${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), b] as const);
  return (s: string): string => {
    if (!s) return s;
    let o = home && home !== '/' ? s.split(home).join('~') : s;
    for (const [re, to] of alias) o = o.replace(re, to);
    o = redact(o);
    return o.replace(EMAIL, (m, tld: string) => (FILE_TLD.test(tld) ? m : '«邮箱已隐藏»'));
  };
}

function deepClean<T>(v: T, f: (s: string) => string): T {
  if (typeof v === 'string') return f(v) as T;
  if (Array.isArray(v)) return v.map((x) => deepClean(x, f)) as T;
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = deepClean(x, f);
    return o as T;
  }
  return v;
}

/** On the main line: the observer's call, else what was made or decided and didn't fail (the map's rule). */
const mainLine = (r: { core?: boolean; kind: string; status: string }): boolean => r.core ?? ((r.kind === 'deliverable' || r.kind === 'decision') && r.status !== 'failed');
const encodeRel = (rel: string): string => rel.split('/').map(encodeURIComponent).join('/');
const safeName = (s: string): string => s.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'untitled';
const inside = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Folders never copied as a whole: they hold far more than one piece of work. */
function tooBroad(dir: string): boolean {
  const home = homedir();
  return dir === '/' || dir === home || ['Desktop', 'Documents', 'Downloads', 'Library'].some((x) => dir === join(home, x));
}

export function writeShare(outDir: string, pages: SharePage[], config: Config, log: (m: string) => void): ShareResult {
  const clean = shareCleaner(config);
  const filesDir = join(outDir, SHARE_DIRS.files);
  for (const d of Object.values(SHARE_DIRS)) mkdirSync(join(outDir, d), { recursive: true });
  const skipped: string[] = [];
  let files = 0;
  let bytes = 0;

  // Where each copied file lives inside 文件/: by project, then its path in the project.
  const rootKeys = new Map<string, string>();
  const keyOf = (root: string): string => {
    let k = rootKeys.get(root);
    if (!k) {
      const base = safeName(basename(root));
      k = [...rootKeys.values()].includes(base) ? `${base}-${createHash('sha1').update(root).digest('hex').slice(0, 6)}` : base;
      rootKeys.set(root, k);
    }
    return k;
  };
  const copied = new Map<string, string>();
  const destOf = (abs: string, root: string): string => {
    if (inside(abs, root)) return `${keyOf(root)}/${relative(root, abs).split(sep).join('/')}`;
    const d = dirname(abs);
    return `${keyOf(root)}/_外部/${createHash('sha1').update(d).digest('hex').slice(0, 6)}-${safeName(basename(d))}/${basename(abs)}`;
  };
  const copyOne = (abs: string, root: string): boolean => {
    if (copied.has(abs)) return true;
    try {
      const st = statSync(abs);
      if (!st.isFile()) return false;
      if (st.size > MAX_FILE) {
        skipped.push(`${clean(abs)}（${Math.round(st.size / 1048576)} MB，超过 ${MAX_FILE / 1048576} MB）`);
        return false;
      }
      const rel = destOf(abs, root);
      mkdirSync(dirname(join(filesDir, rel)), { recursive: true });
      if (PROSE_EXT.test(extname(abs)) && st.size < 4 * 1024 * 1024) writeFileSync(join(filesDir, rel), clean(readFileSync(abs, 'utf8')));
      else copyFileSync(abs, join(filesDir, rel));
      copied.set(abs, rel);
      files++;
      bytes += st.size;
      return true;
    } catch {
      return false;
    }
  };
  /** A page's folder, so its scripts, styles and images come along. Only inside the project, and only when it isn't huge. */
  const trees = new Set<string>();
  const copyTree = (dir: string, root: string): boolean => {
    if (trees.has(dir)) return true;
    if (!inside(dir, root) || tooBroad(dir)) return false;
    const list: string[] = [];
    let size = 0;
    const walk = (d: string): boolean => {
      let names: string[];
      try {
        names = readdirSync(d);
      } catch {
        return true;
      }
      for (const n of names) {
        const p = join(d, n);
        let st;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || inside(p, outDir)) continue; // never the share itself
        if (st.isDirectory()) {
          if (SKIP_DIR.test(n)) continue;
          if (!walk(p)) return false;
        } else if (st.isFile() && !SKIP_FILE.test(n) && st.size <= MAX_FILE) {
          list.push(p);
          size += st.size;
          if (size > MAX_TREE || list.length > MAX_TREE_FILES) return false;
        }
      }
      return true;
    };
    if (!walk(dir)) {
      skipped.push(`${clean(dir)}/ 整个文件夹太大，只带了页面本身`);
      return false;
    }
    for (const p of list) copyOne(p, root);
    trees.add(dir);
    return true;
  };

  const written: { page: SharePage; href: string; title: string; sub: string; points: string[] }[] = [];
  for (const page of pages) {
    const t = page.topology;
    const fileMap: Record<string, string> = {};
    const link = (abs: string) => {
      const rel = copied.get(abs);
      if (rel) fileMap[clean(abs)] = `../${encodeRel(`${SHARE_DIRS.files}/${rel}`)}`;
    };
    if (t) {
      const root = t.project.root;
      for (const d of t.deliverables) {
        if (!d.entry || !d.exists || !existsSync(d.entry)) continue;
        if (PAGE_EXT.test(extname(d.entry)) && !SCRATCH.test(relative(root, dirname(d.entry)).split(sep).join('/'))) copyTree(dirname(d.entry), root);
        copyOne(d.entry, root);
        link(d.entry);
      }
      // Files you gave and the project's own files the AI read; nothing else from your disk.
      for (const x of t.sources ?? []) {
        if (!((x.kind === 'file' && (x.fromPrompt || inside(x.detail, root))) || (x.kind === 'image' && isAbsolute(x.detail))) || SKIP_FILE.test(basename(x.detail))) continue;
        if (copyOne(x.detail, root)) link(x.detail);
      }
    }
    const product = { nameZh: PRODUCT.nameZh, nameEn: PRODUCT.nameEn, cli: PRODUCT.cli, version: PRODUCT.version };
    const topo = t ? { ...deepClean(t, clean), product, live: null, shared: { files: fileMap } } : null;
    const dir = page.kind === 'map' ? SHARE_DIRS.maps : SHARE_DIRS.sessions;
    const name = safeName(page.name);
    let html: string;
    let title: string;
    let sub: string;
    let points: string[];
    if (page.kind === 'session' && page.story) {
      const story: Story = { ...deepClean(page.story, clean), product, live: null, shared: true };
      html = renderHtml(story, topo);
      title = topo?.outlines?.[0]?.title || story.sessions[0]?.title || story.repo.name;
      sub = [story.repo.name, `${story.files.length} 个文件改动`].join(' · ');
      points = (topo?.outlines?.[0]?.results ?? []).filter(mainLine).map((r) => r.title);
    } else if (topo) {
      html = renderTopologyHtml(topo);
      title = topo.project.name;
      sub = [`${topo.sessions.length} 个会话`, topo.outlines?.length ? `${topo.outlines.length} 个已整理` : null].filter(Boolean).join(' · ');
      points = (topo.outlines ?? []).flatMap((o) => o.results.filter(mainLine).map((r) => r.title)).slice(0, 6);
    } else continue;
    writeFileSync(join(outDir, dir, `${name}.html`), html);
    written.push({ page, href: encodeRel(`${dir}/${name}.html`), title: clean(title), sub: clean(sub), points: points.map(clean) });
    log(`${dir}/${name}.html`);
  }

  const index = join(outDir, 'index.html');
  writeFileSync(index, indexHtml(written));
  return { index, pages: written.length, files, bytes, skipped };
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function indexHtml(items: { page: SharePage; href: string; title: string; sub: string; points: string[] }[]): string {
  const card = (x: (typeof items)[number]) =>
    `<a class="card" href="${x.href}"><div class="t">${esc(x.title)}</div><div class="s">${esc(x.sub)}</div>${x.points.length ? `<div class="p">${x.points.map((p) => `<span>${esc(p)}</span>`).join('')}</div>` : ''}</a>`;
  const section = (title: string, note: string, xs: typeof items) => (xs.length ? `<section><h2>${title}</h2><p class="note">${note}</p><div class="grid">${xs.map(card).join('')}</div></section>` : '');
  const maps = items.filter((x) => x.page.kind === 'map');
  const sessions = items.filter((x) => x.page.kind === 'session');
  const date = new Date().toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${PRODUCT.nameZh} ${PRODUCT.nameEn} · 成果</title>
<style>
:root { --bg: #f5f5f7; --card: rgba(255,255,255,.72); --text: #1d1d1f; --muted: #6e6e73; --hair: rgba(0,0,0,.08); --accent: #0071e3; }
@media (prefers-color-scheme: dark) { :root { --bg: #000; --card: rgba(28,28,30,.72); --text: #f5f5f7; --muted: #98989d; --hair: rgba(255,255,255,.1); --accent: #0a84ff; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif; color: var(--text);
  background: radial-gradient(1200px 600px at 10% -10%, rgba(0,113,227,.10), transparent), radial-gradient(900px 500px at 100% 0%, rgba(175,82,222,.08), transparent), var(--bg); min-height: 100vh; }
main { max-width: 1080px; margin: 0 auto; padding: 56px 28px 80px; }
header h1 { margin: 0; font-size: 34px; letter-spacing: -.02em; }
header p { margin: 8px 0 0; color: var(--muted); }
section { margin-top: 40px; }
h2 { margin: 0; font-size: 20px; letter-spacing: -.01em; }
.note { margin: 4px 0 14px; color: var(--muted); font-size: 13px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
.card { display: block; padding: 16px 18px; border-radius: 16px; background: var(--card); backdrop-filter: blur(20px) saturate(1.6); -webkit-backdrop-filter: blur(20px) saturate(1.6);
  box-shadow: 0 0 0 .5px var(--hair), 0 8px 24px rgba(0,0,0,.06); color: inherit; text-decoration: none; transition: transform .2s, box-shadow .2s; }
.card:hover { transform: translateY(-2px); box-shadow: 0 0 0 .5px var(--hair), 0 14px 32px rgba(0,0,0,.10); }
.t { font-weight: 600; font-size: 16px; }
.s { color: var(--muted); font-size: 12.5px; margin-top: 2px; }
.p { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.p span { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: color-mix(in srgb, var(--accent) 10%, transparent); color: var(--accent); }
footer { margin-top: 48px; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
<header><h1>${PRODUCT.nameZh} ${PRODUCT.nameEn}</h1><p>和 AI 一起完成的工作：左边是输入，右边是成果和做出它们的关键步骤。点开任一张卡片。</p></header>
${section('工作脑图', '每个项目一张：输入 → 成果 → 关键步骤，旁支里是次要成果和待处理。', maps)}
${section('会话', '单次会话的工作脑图，代码改动在最深一层，可以逐行看。', sessions)}
<footer>${PRODUCT.nameZh} ${PRODUCT.nameEn} ${PRODUCT.version} 生成于 ${date}。页面预览用到的文件在「${SHARE_DIRS.files}」文件夹里；整个文件夹可以直接打包发送，或放到任意静态网站上。</footer>
</main>
</body>
</html>
`;
}
