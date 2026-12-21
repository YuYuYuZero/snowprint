#!/usr/bin/env node
// Local mock of the observer's live endpoints, for UI work on the live paths.
// Serves the fixtures on 127.0.0.1 and changes them over time:
//   /r/   review page: starts rule-only (no explanations), releases the model's
//         output in a few patches over ~10 s, then reports done.
//   /p/   project topology: grows a few nodes every few seconds.
//   /     home: projects + habit profile, activity ticking.
// Usage: npm run build && node scripts/mock-live.mjs [port]
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHtml, renderTopologyHtml, renderHomeHtml } from '../dist/src/html.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => JSON.parse(readFileSync(resolve(root, 'test/fixtures', name), 'utf8'));
const port = Number(process.argv[2] ?? 0);
const HOLD_MS = 20_000;
const nowIso = () => new Date().toISOString();

/** Long-poll channel: get(rev) answers at once when the state moved past rev, else waits. */
function channel(snapshot) {
  let rev = 1;
  const waiters = new Set();
  return {
    get rev() {
      return rev;
    },
    bump() {
      rev++;
      for (const w of waiters) w();
      waiters.clear();
    },
    async wait(clientRev) {
      if (clientRev !== rev) return snapshot(true);
      await new Promise((r) => {
        const done = () => {
          clearTimeout(t);
          r();
        };
        const t = setTimeout(() => {
          waiters.delete(done);
          r();
        }, HOLD_MS);
        waiters.add(done);
      });
      return snapshot(clientRev !== rev);
    },
  };
}

// ---------------------------------------------------------------- review
const full = fixture('sample-story.json');
const staticPath = join(tmpdir(), 'snowprint-mock-review.html');
const review = structuredClone(full);
const explained = full.units.filter((u) => u.explain).map((u) => u.id);
const totalBatches = 4;
review.units = full.units.map((u) => ({ ...u, explain: null }));
review.files = full.files.map((f) => ({ ...f, explain: null }));
review.links = full.links.filter((l) => l.by !== 'llm');
review.tour = [];
review.insights = [];
review.headline = { text: '为 /todos 加了分页、限流和管理面板（规则生成，模型正在解读）', by: 'rule' };
review.llm = { ...full.llm, status: 'running', error: null, progress: { done: 0, total: totalBatches } };
let reviewDone = false;
const reviewCh = channel((moved) => ({
  rev: reviewCh.rev,
  done: reviewDone,
  patch: moved ? pick(review, ['headline', 'units', 'files', 'links', 'tour', 'insights', 'llm', 'requirements', 'risks', 'groups']) : null,
}));
function pick(o, keys) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}
let batch = 0;
function releaseReview() {
  batch++;
  const share = explained.slice(0, Math.ceil((explained.length * batch) / totalBatches));
  const on = new Set(share);
  review.units = full.units.map((u) => (on.has(u.id) ? u : { ...u, explain: null }));
  if (batch >= 2) review.files = full.files;
  if (batch >= 3) {
    review.links = full.links;
    review.insights = full.insights;
  }
  review.llm = { ...review.llm, progress: { done: batch, total: totalBatches } };
  if (batch >= totalBatches) {
    review.tour = full.tour;
    review.headline = full.headline;
    review.requirements = full.requirements;
    review.risks = full.risks;
    review.groups = full.groups;
    review.llm = { ...full.llm, status: 'ok', progress: { done: totalBatches, total: totalBatches } };
    writeFileSync(staticPath, renderHtml({ ...full, live: null }));
    reviewDone = true;
  }
  reviewCh.bump();
  if (!reviewDone) setTimeout(releaseReview, 2500);
}

// ---------------------------------------------------------------- topology
const topoFull = fixture('sample-topology.json');
const byTime = [...topoFull.nodes].sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
let shown = Math.max(8, Math.floor(byTime.length * 0.6));
const topo = () => {
  const ids = new Set(byTime.slice(0, shown).map((n) => n.id));
  const nodes = topoFull.nodes.filter((n) => ids.has(n.id));
  const edges = topoFull.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const last = byTime[shown - 1];
  const growing = shown < byTime.length;
  return {
    ...topoFull,
    nodes,
    edges,
    updatedAt: nowIso(),
    observer: {
      ...topoFull.observer,
      state: 'watching',
      queue: growing ? Math.ceil((byTime.length - shown) / 4) : 0,
      activity: growing && last ? `正在解读：${last.title}` : '空闲，等待下一轮',
      lastEventAt: nowIso(),
    },
    live: { url: `${base()}p/` },
  };
};
const topoCh = channel((moved) => ({ rev: topoCh.rev, topology: moved ? topo() : null }));
function growTopo() {
  if (shown >= byTime.length) return;
  shown = Math.min(byTime.length, shown + 3);
  topoCh.bump();
  setTimeout(growTopo, 3000);
}

// ---------------------------------------------------------------- home
const homeFull = fixture('sample-home.json');
const home = () => ({
  ...homeFull,
  observer: { ...homeFull.observer, state: 'watching', activity: topo().observer.activity, lastEventAt: nowIso() },
  projects: homeFull.projects.map((p, i) => (i === 0 ? { ...p, url: `${base()}p/`, lastActivity: nowIso(), active: shown < byTime.length } : p)),
});
const homeCh = channel((moved) => ({ rev: homeCh.rev, home: moved ? home() : null }));
setInterval(() => homeCh.bump(), 5000).unref();

// ---------------------------------------------------------------- server
let actualPort = 0;
const base = () => `http://127.0.0.1:${actualPort}/`;
const send = (res, type, body) => {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', base());
  const rev = Number(url.searchParams.get('rev') ?? 0);
  const json = (v) => send(res, 'application/json; charset=utf-8', JSON.stringify(v));
  const html = (s) => send(res, 'text/html; charset=utf-8', s);
  try {
    if (url.pathname === '/r/') {
      if (!reviewStarted) {
        reviewStarted = true;
        setTimeout(releaseReview, 2500);
      }
      return html(renderHtml({ ...review, live: reviewDone ? null : { url: `${base()}r/`, staticPath, startedAt: nowIso() } }));
    }
    if (url.pathname === '/r/state') return json(await reviewCh.wait(rev));
    if (url.pathname === '/p/') {
      if (!topoStarted) {
        topoStarted = true;
        setTimeout(growTopo, 3000);
      }
      return html(renderTopologyHtml(topo()));
    }
    if (url.pathname === '/p/state') return json(await topoCh.wait(rev));
    if (url.pathname === '/') return html(renderHomeHtml(home()));
    if (url.pathname === '/state') return json(await homeCh.wait(rev));
    if (url.pathname === '/favicon.ico') return void res.writeHead(204).end();
    res.writeHead(404).end('not found');
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
server.listen(port, '127.0.0.1', () => {
  actualPort = server.address().port;
  console.log(`review   ${base()}r/   (explanations arrive over ~10 s; static copy → ${staticPath})`);
  console.log(`topology ${base()}p/   (grows every 3 s)`);
  console.log(`home     ${base()}`);
});
let reviewStarted = false;
let topoStarted = false;
