import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ObserverHome, Story, Topology } from './types.ts';

/** Package root: dist/src/html.js -> ../.. */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Renders a page as one self-contained HTML file: web/index.html with
 * placeholders replaced by
 *   <!--SP:STYLES-->  web/styles.css inlined
 *   <!--SP:DATA-->    the data as JSON in <script id="sp-story|sp-topo|sp-home" type="application/json">
 *   <!--SP:APP-->     dist/web/src/app.js inlined as a module script
 * The app picks its mode from which data scripts are present. No network needed.
 */
function render(data: [id: 'sp-story' | 'sp-topo' | 'sp-home', value: unknown][], title: string): string {
  const template = readFileSync(join(PACKAGE_ROOT, 'web', 'index.html'), 'utf8');
  const css = readFileSync(join(PACKAGE_ROOT, 'web', 'styles.css'), 'utf8');
  const js = readFileSync(join(PACKAGE_ROOT, 'dist', 'web', 'src', 'app.js'), 'utf8');
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const scripts = data.map(([id, v]) => `<script id="${id}" type="application/json">${json(v)}</script>`).join('\n');
  return template
    .replace('<!--SP:TITLE-->', () => escapeHtml(title))
    .replace('<!--SP:STYLES-->', () => `<style>\n${css}\n</style>`)
    .replace('<!--SP:DATA-->', () => scripts)
    .replace('<!--SP:APP-->', () => `<script type="module">\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`);
}

/** A session page: the work map of the story's sessions (from the project's topology, when known) over its code changes. */
export function renderHtml(story: Story, topo: Topology | null = null): string {
  return render(topo ? [['sp-story', story], ['sp-topo', topo]] : [['sp-story', story]], `${story.product.nameZh} · ${story.repo.name}`);
}

export function renderTopologyHtml(t: Topology): string {
  return render([['sp-topo', t]], `${t.product.nameZh} · ${t.project.name} · 轨迹`);
}

export function renderHomeHtml(h: ObserverHome): string {
  return render([['sp-home', h]], `${h.product.nameZh} · 你的 AI 轨迹`);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** The Story inside a saved session page, or null when the file isn't one. */
export function storyFromHtml(html: string): Story | null {
  const m = /<script id="sp-story" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) return null;
  try {
    const s = JSON.parse(m[1]!) as Story;
    return s?.schemaVersion === 2 ? s : null;
  } catch {
    return null;
  }
}
