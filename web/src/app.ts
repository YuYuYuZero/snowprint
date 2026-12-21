/**
 * Snowprint page. One script, three modes, picked by the data script the page carries:
 *   <script id="sp-story">  review of one session's change (Story)
 *   <script id="sp-topo">   the observer's growing map of one project (Topology)
 *   <script id="sp-home">   the observer's home: the projects it knows (ObserverHome)
 * Plain DOM + SVG, no runtime imports. Works from file:// (static) and from the
 * observer's local server (live: long-polls for updates).
 *
 * Trust principle: anything produced by a model is tagged "AI"; facts from the
 * transcript or git and rule-derived results are shown plain.
 */
import type {
  Attempt,
  HomeSession,
  TourStep,
  DeliverableKind,
  Claim,
  ClaimKind,
  ClaimVerdict,
  DiffLine,
  Domain,
  Evidence,
  EvidenceKind,
  FileChange,
  HabitProfile,
  Hunk,
  IntentGroup,
  IntentMetrics,
  Link,
  LinkKind,
  LiveState,
  NodeRef,
  ObserverHome,
  ObserverInfo,
  Op,
  OpStatus,
  Requirement,
  RequirementStatus,
  Risk,
  RiskLevel,
  SourceKind,
  Story,
  TopoEdge,
  TopoEdgeKind,
  TopoLiveState,
  TopoNode,
  TopoNodeType,
  TopoOutlineResult,
  TopoOutlineStep,
  OutlineResultKind,
  OutlineStepKind,
  TopoDeliverable,
  TopoSession,
  TopoSource,
  TopoStatus,
  Topology,
  Turn,
  TurnStep,
  Unit,
  UnitKind,
} from '../../src/types.ts';

// ---------------------------------------------------------------------------
// Tiny DOM helpers. Strings always become text nodes, never HTML.

type Child = Node | string | number | null | undefined | false | Child[];
type Props = Record<string, unknown>;

const BOOL_PROPS = new Set(['open', 'hidden', 'disabled', 'checked', 'readOnly', 'selected']);

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key === 'dataset') Object.assign(el.dataset, value as Record<string, string>);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      else if (BOOL_PROPS.has(key)) (el as unknown as Record<string, boolean>)[key] = Boolean(value);
      else if (key === 'value') (el as unknown as { value: string }).value = String(value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(el, children);
  return el;
}

function append(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(parent, c);
    else if (c instanceof Node) parent.appendChild(c);
    else parent.appendChild(document.createTextNode(String(c)));
  }
}

/** Replaces an element's children, skipping null/false like h(). */
function fill(el: ParentNode, ...children: Child[]): void {
  el.replaceChildren();
  append(el as unknown as Node, children);
}

const SVGNS = 'http://www.w3.org/2000/svg';
type SAttrs = Record<string, string | number | null | undefined | false>;

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: SAttrs | null, ...children: (Node | string | null | undefined | false)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVGNS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, String(v));
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(c));
  return el;
}

function isDefined<T>(x: T | null | undefined): x is T {
  return x !== null && x !== undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

const reducedMotion = (): boolean => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

// ---------------------------------------------------------------------------
// Formatting helpers

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtTime(iso: string | null | undefined, mode: 'full' | 'time' | 'day' = 'full'): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (mode === 'time') return `${hm}:${pad(d.getSeconds())}`;
  if (mode === 'day') return day;
  return `${day} ${hm}`;
}

function fmtRange(a: string, b: string): string {
  const da = new Date(a);
  const db = new Date(b);
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return `${a} – ${b}`;
  const sameDay = da.toDateString() === db.toDateString();
  return sameDay ? `${fmtTime(a)}–${pad(db.getHours())}:${pad(db.getMinutes())}` : `${fmtTime(a)} – ${fmtTime(b)}`;
}

function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const sec = Math.max(0, (Date.now() - t) / 1000);
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  if (sec < 86400 * 30) return `${Math.floor(sec / 86400)} 天前`;
  return fmtTime(iso, 'day');
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Rough rendered width of a string: CJK ≈ 1em, ASCII ≈ 0.58em. */
function textWidth(str: string, px: number): number {
  let w = 0;
  for (const ch of str) w += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.58;
  return w * px;
}

/** Truncates so the string fits in `maxPx` at font size `px`. */
function fitText(str: string, px: number, maxPx: number): string {
  const one = str.replace(/\s+/g, ' ').trim();
  if (textWidth(one, px) <= maxPx) return one;
  let out = '';
  let w = textWidth('…', px);
  for (const ch of one) {
    const cw = (ch.charCodeAt(0) > 0x2e80 ? 1 : 0.58) * px;
    if (w + cw > maxPx) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Wraps text into at most `maxLines` lines of `maxPx`; the last line ends in … when it doesn't all fit. */
function wrapText(str: string, px: number, maxPx: number, maxLines: number): string[] {
  const one = str.replace(/\s+/g, ' ').trim();
  if (!one || maxLines < 1) return [];
  const chars = [...one];
  const out: string[] = [];
  let line = '';
  let w = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cw = textWidth(ch, px);
    if (w + cw <= maxPx) {
      line += ch;
      w += cw;
      continue;
    }
    if (out.length === maxLines - 1) {
      out.push(fitText(line + chars.slice(i).join(''), px, maxPx));
      return out;
    }
    // Don't split a latin word when a space is near.
    let cut = line.length;
    const sp = line.lastIndexOf(' ');
    if (/[\w.-]/.test(ch) && sp > 0 && line.length - sp < 14) cut = sp + 1;
    out.push(line.slice(0, cut).trimEnd());
    line = (line.slice(cut) + ch).trimStart();
    w = textWidth(line, px);
  }
  if (line) out.push(line);
  return out;
}

/** Names as one summary line: "a、b、c" (empty and repeated ones left out). */
function joinNames(xs: (string | null | undefined)[], sep = '、'): string {
  return [...new Set(xs.map((x) => (x ?? '').trim()).filter(Boolean))].join(sep);
}

function pct(n: number, total: number): number {
  return total > 0 ? Math.round((n / total) * 1000) / 10 : 0;
}

function basename(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

// ---------------------------------------------------------------------------
// Toast, clipboard, help (shared by all modes)

let toastEl: HTMLElement | null = null;
let toastTimer: number | undefined;
let helpEl: HTMLElement | null = null;

function toast(msg: string, kind: 'info' | 'ok' | 'warn' = 'info', ms = 2400): void {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.className = `toast show t-${kind}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    if (toastEl) toastEl.className = 'toast';
  }, ms);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  const ta = h('textarea', { class: 'clip-helper', readOnly: true });
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function copyButton(text: () => string, label = '复制', done = '已复制'): HTMLButtonElement {
  return h(
    'button',
    {
      class: 'btn btn-sm',
      onClick: async () => {
        const ok = await copyText(text());
        toast(ok ? done : '复制失败，请手动选中复制', ok ? 'ok' : 'warn');
      },
    },
    label,
  );
}

function renderHelpPanel(title: string, rows: [string, string][], foot: string): HTMLElement {
  const row = ([k, d]: [string, string]): HTMLElement =>
    h(
      'tr',
      null,
      h(
        'td',
        null,
        k.split(' / ').map((part, i) => [i ? ' / ' : '', h('kbd', null, part)]),
      ),
      h('td', null, d),
    );
  helpEl = h(
    'div',
    {
      class: 'help',
      role: 'dialog',
      'aria-label': title,
      onClick: (e: Event) => {
        if (e.target === helpEl) toggleHelp();
      },
    },
    h('div', { class: 'help-card' }, h('h2', null, title), h('table', null, h('tbody', null, rows.map(row))), h('p', { class: 'muted small' }, foot)),
  );
  return helpEl;
}

function toggleHelp(): void {
  helpEl?.classList.toggle('show');
}

function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement;
}

function isHttp(): boolean {
  return location.protocol === 'http:' || location.protocol === 'https:';
}

function brand(p: { nameZh: string; nameEn: string; version: string }, href?: string): HTMLElement {
  const inner = [h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('span', { class: 'brand-name' }, p.nameZh), h('span', { class: 'brand-sub' }, p.nameEn)];
  return href
    ? h('a', { class: 'brand', href, title: `${p.nameZh} ${p.nameEn} ${p.version}` }, inner)
    : h('div', { class: 'brand', title: `${p.nameZh} ${p.nameEn} ${p.version}` }, inner);
}

function readData<T>(id: string): T | null {
  const raw = document.getElementById(id)?.textContent;
  if (!raw) return null;
  return JSON.parse(raw) as T;
}

// ---------------------------------------------------------------------------
// Graph engine: positioned nodes + edges → interactive SVG.
// Layouts live elsewhere (layoutReviewGraph, layoutTopology); the engine renders,
// tweens between scenes (enter / exit / move), and handles pan + zoom, hover
// neighbourhoods, selection, search marks, a time cut and camera animation.

/** zone: a rounded background region drawn behind cards (a mind-map branch shown as an area). */
type GShape = 'dot' | 'card' | 'hull' | 'file' | 'zone';

interface GNode {
  id: string;
  shape: GShape;
  x: number;
  y: number;
  /** Circle radius (dot / file / hull); cards: half their height. */
  r: number;
  /** Card size (0 for circles). */
  w: number;
  h: number;
  label: string;
  sub: string | null;
  /** Big text inside a collapsed file node (e.g. the unit count). */
  badge: string | null;
  /** Small tag at the left of a card ("计划", "✓"). */
  tag: string | null;
  cls: string;
  tip: string | null;
  /** Hull the node sits in (for bundling and dimming). */
  parent: string | null;
  /** Lower-case text the search matches. */
  hay: string;
  /** Epoch ms when it appeared, for the time scrubber; 0 = always. */
  time: number;
  pulse: boolean;
  /** Short big label shown instead of the details when zoomed far out (cards). */
  far: string | null;
  /** Label priority for decluttering dot labels (higher keeps its label). */
  prio: number;
  /** Cards: text of the fold knob (mind map), or null for none. */
  fold: string | null;
  /** Cards: which edge the fold knob sits on (1 right, -1 left). */
  foldSide: number;
  /** Cards: text of a link pill in the top-right corner ("预览"), or null. */
  link: string | null;
  /** Cards: a picture shown at the right end of the card (pasted images). */
  thumb: string | null;
  /** Cards: line height of a multi-line label. */
  lh: number;
  /** Cards: summary lines under the title (what the card holds), joined by newlines. */
  desc: string | null;
}

type GRoute = 'curve' | 'bundle' | 'lane' | 'arc' | 'drop' | 'side' | 'gutter';

interface GEdge {
  id: string;
  from: string;
  to: string;
  cls: string;
  label: string | null;
  width: number;
  route: GRoute;
  /** arc: height factor; curve: bend factor; side / gutter: sign picks left (-) or right (+). */
  bend: number;
  time: number;
  /** Arrow marker key (see GraphOpts.arrows), or null. */
  arrow: string | null;
}

function gnode(p: Partial<GNode> & { id: string; shape: GShape; label: string }): GNode {
  return { x: 0, y: 0, r: 6, w: 0, h: 0, sub: null, badge: null, tag: null, cls: '', tip: null, parent: null, hay: '', time: 0, pulse: false, far: null, prio: 0, fold: null, foldSide: 1, link: null, thumb: null, lh: 15, desc: null, ...p };
}

function gedge(p: Partial<GEdge> & { id: string; from: string; to: string }): GEdge {
  return { cls: '', label: null, width: 1, route: 'curve', bend: 1, time: 0, arrow: null, ...p };
}

interface GraphOpts {
  onSelect?: (id: string | null) => void;
  onActivate?: (id: string) => void;
  /** A click on a card's fold knob (shift: the whole subtree). */
  onFold?: (id: string, deep: boolean) => void;
  /** A card's link pill was clicked. */
  onLink?: (id: string) => void;
  onBand?: (band: 'far' | 'mid' | 'near') => void;
  onCamera?: () => void;
  /** The user starts moving the camera (drag, wheel, double-click zoom): once per gesture. */
  onGesture?: () => void;
  /** A press on a card or the background is about to change the selection. */
  onBeforeSelect?: () => void;
  /** Marker keys to define arrowheads for (CSS class gm-<key> colours them). */
  arrows?: string[];
  /** Zoom levels where the semantic band changes. */
  bands?: [number, number];
  /** How much file / cluster titles grow when zoomed far out (they are decluttered at that size). */
  farLabelScale?: number;
  /** Extra nodes that belong to a node's highlight (e.g. a whole turn column). */
  hood?: (id: string) => string[];
  minK?: number;
  maxK?: number;
}

interface GPos {
  x: number;
  y: number;
  r: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const easeOut = (t: number): number => 1 - (1 - t) ** 3;
const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

class Graph {
  readonly el: HTMLElement;
  readonly svg: SVGSVGElement;
  private vp: SVGGElement;
  private gHull: SVGGElement;
  private gEdge: SVGGElement;
  private gNode: SVGGElement;
  private gOver: SVGGElement;
  nodes = new Map<string, GNode>();
  edges = new Map<string, GEdge>();
  private nodeEls = new Map<string, SVGGElement>();
  private edgeEls = new Map<string, SVGPathElement>();
  private incident = new Map<string, string[]>();
  private cur = new Map<string, GPos>();
  private dying: SVGGElement[] = [];
  cam = { x: 0, y: 0, k: 1 };
  private camRaf = 0;
  private tweenRaf = 0;
  private hoverId: string | null = null;
  private fixed: { nodes: Set<string>; edges: Set<string> } | null = null;
  private litNodes = new Set<string>();
  private litEdges = new Set<string>();
  private marks = new Map<string, Set<string>>();
  private hits: Set<string> | null = null;
  private cut: number | null = null;
  private labelEls: SVGElement[] = [];
  /** Labels hidden (until hover) because they would collide with others: at normal size / when zoomed far out. */
  private lx = new Set<string>();
  private lxf = new Set<string>();
  private ghostEl: SVGPathElement | null = null;
  selected: string | null = null;
  band: 'far' | 'mid' | 'near' | '' = '';
  private opts: GraphOpts;
  private drag: { x: number; y: number; cx: number; cy: number; id: string | null; moved: boolean; fold: boolean; link: boolean; deep: boolean } | null = null;
  /** True once the reader panned or zoomed by hand. */
  touched = false;
  private svgScale: number;

  constructor(opts: GraphOpts = {}) {
    this.opts = opts;
    this.svg = s('svg', { class: 'gx-svg', role: 'img', 'aria-label': '关系网络' });
    this.svgScale = opts.farLabelScale ?? 2.2;
    const defs = s('defs');
    for (const key of [...(opts.arrows ?? []), 'ghost']) {
      defs.append(
        s(
          'marker',
          { id: `gm-${key}`, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' },
          s('path', { d: 'M0,1 L10,5 L0,9 z', class: `gm gm-${key}` }),
        ),
      );
    }
    this.vp = s('g', { class: 'gx-vp' });
    this.gHull = s('g', { class: 'gx-hulls' });
    this.gEdge = s('g', { class: 'gx-edges' });
    this.gNode = s('g', { class: 'gx-nodes' });
    this.gOver = s('g', { class: 'gx-over' });
    this.vp.append(this.gHull, this.gEdge, this.gNode, this.gOver);
    this.svg.append(defs, this.vp);
    this.el = h('div', { class: 'gx' }, this.svg);
    this.el.style.setProperty('--fls', String(this.svgScale));
    this.bind();
  }

  // ---- scene --------------------------------------------------------------

  setScene(nodes: GNode[], edges: GEdge[], o: { animate?: number; enterFrom?: (n: GNode) => string | null; exitTo?: (id: string) => string | null } = {}): void {
    const dur = reducedMotion() ? 0 : (o.animate ?? 0);
    cancelAnimationFrame(this.tweenRaf);
    for (const d of this.dying) d.remove();
    this.dying = [];
    const prev = new Map(this.cur);
    const next = new Map(nodes.map((n) => [n.id, n]));

    const removed: { el: SVGGElement; a: GPos; b: GPos }[] = [];
    for (const [id, el] of this.nodeEls) {
      if (next.has(id)) continue;
      const a = prev.get(id) ?? { x: 0, y: 0, r: 0 };
      const to = o.exitTo?.(id);
      const tn = to ? next.get(to) : undefined;
      removed.push({ el, a, b: tn ? { x: tn.x, y: tn.y, r: a.r } : a });
      this.nodeEls.delete(id);
    }

    const from = new Map<string, GPos & { s: number }>();
    for (const n of nodes) {
      const p = prev.get(n.id);
      if (p) from.set(n.id, { ...p, s: 1 });
      else {
        const src = o.enterFrom?.(n) ?? null;
        const sp = src ? (prev.get(src) ?? next.get(src)) : undefined;
        from.set(n.id, { x: sp?.x ?? n.x, y: sp?.y ?? n.y, r: n.r, s: dur ? 0 : 1 });
      }
    }

    this.nodes = next;
    this.lx = declutterLabels(nodes, 1);
    this.lxf = declutterLabels(nodes, this.opts.farLabelScale ?? 2.2);
    this.edges = new Map(edges.map((e) => [e.id, e]));
    this.incident = new Map();
    for (const e of edges) {
      if (!next.has(e.from) || !next.has(e.to)) continue;
      (this.incident.get(e.from) ?? this.incident.set(e.from, []).get(e.from)!).push(e.id);
      (this.incident.get(e.to) ?? this.incident.set(e.to, []).get(e.to)!).push(e.id);
    }

    for (const n of nodes) {
      let el = this.nodeEls.get(n.id);
      const layer = n.shape === 'hull' || n.shape === 'zone' ? this.gHull : this.gNode;
      if (!el || el.dataset['shape'] !== n.shape) {
        const fresh = this.makeNode(n);
        if (el) el.remove();
        el = fresh;
        this.nodeEls.set(n.id, el);
      } else {
        this.refreshNode(el, n);
      }
      if (el.parentNode !== layer) layer.append(el);
    }

    const keepEdges = new Set<string>();
    for (const e of edges) {
      if (!next.has(e.from) || !next.has(e.to)) continue;
      keepEdges.add(e.id);
      let p = this.edgeEls.get(e.id);
      const fresh = !p;
      if (!p) {
        p = s('path', { 'data-id': e.id });
        this.edgeEls.set(e.id, p);
        this.gEdge.append(p);
      }
      p.setAttribute('class', `ge ${e.cls}${dur && fresh && prev.size ? ' ge-enter' : ''}`);
      p.setAttribute('stroke-width', String(e.width));
      if (e.arrow) p.setAttribute('marker-end', `url(#gm-${e.arrow})`);
      else p.removeAttribute('marker-end');
    }
    for (const [id, p] of this.edgeEls) {
      if (!keepEdges.has(id)) {
        p.remove();
        this.edgeEls.delete(id);
      }
    }

    this.clearEdgeLabels();
    if (this.selected && !next.has(this.selected)) this.selected = null;
    if (this.hoverId && !next.has(this.hoverId)) this.hoverId = null;
    for (const set of this.marks.values()) for (const id of [...set]) if (!next.has(id)) set.delete(id);
    for (const id of [...this.cur.keys()]) if (!next.has(id)) this.cur.delete(id);

    if (!dur) {
      for (const n of nodes) this.cur.set(n.id, { x: n.x, y: n.y, r: n.r });
      for (const n of nodes) this.place(n.id, n.x, n.y, 1, 1);
      for (const r of removed) r.el.remove();
      this.drawEdges();
    } else {
      this.dying = removed.map((r) => r.el);
      const t0 = performance.now();
      const frame = (now: number): void => {
        const t = Math.min(1, (now - t0) / dur);
        const e = easeOut(t);
        for (const n of nodes) {
          const f = from.get(n.id)!;
          const x = f.x + (n.x - f.x) * e;
          const y = f.y + (n.y - f.y) * e;
          const r = f.r + (n.r - f.r) * e;
          const sc = f.s + (1 - f.s) * e;
          this.cur.set(n.id, { x, y, r: r * sc });
          this.place(n.id, x, y, (n.r ? r / n.r : 1) * sc, f.s < 1 ? e : 1);
        }
        for (const r of removed) {
          r.el.setAttribute('transform', `translate(${(r.a.x + (r.b.x - r.a.x) * e).toFixed(1)},${(r.a.y + (r.b.y - r.a.y) * e).toFixed(1)}) scale(${(1 - 0.6 * e).toFixed(3)})`);
          r.el.style.opacity = String(1 - e);
        }
        this.drawEdges();
        if (t < 1) this.tweenRaf = requestAnimationFrame(frame);
        else {
          for (const r of removed) r.el.remove();
          this.dying = [];
          window.setTimeout(() => {
            for (const p of this.edgeEls.values()) p.classList.remove('ge-enter');
          }, 400);
        }
      };
      // First frame synchronously so nothing flashes at its final spot.
      frame(performance.now());
    }

    for (const [cls, set] of this.marks) for (const id of set) this.nodeEls.get(id)?.classList.add(cls);
    if (this.selected) {
      this.nodeEls.get(this.selected)?.classList.add('sel');
      if (!this.fixedByCaller) {
        const nb = this.neighbours(this.selected);
        this.fixed = { nodes: nb.nodes, edges: nb.edges };
      }
    }
    this.litNodes.clear();
    this.litEdges.clear();
    this.applyLit();
    this.applyHits();
    this.applyCut();
  }

  private fixedByCaller = false;

  /** Updates labels/classes of existing nodes without moving anything. */
  patchNodes(nodes: GNode[]): void {
    for (const n of nodes) {
      const old = this.nodes.get(n.id);
      const el = this.nodeEls.get(n.id);
      if (!old || !el || old.shape !== n.shape) continue;
      n.x = old.x;
      n.y = old.y;
      this.nodes.set(n.id, n);
      this.refreshNode(el, n);
      if (n.id === this.selected) el.classList.add('sel');
    }
    for (const [cls, set] of this.marks) for (const id of set) this.nodeEls.get(id)?.classList.add(cls);
    for (const id of this.litNodes) this.nodeEls.get(id)?.classList.add('on');
    this.applyHits();
    this.applyCut();
  }

  private sig(n: GNode): string {
    return [n.shape, n.label, n.sub, n.badge, n.tag, n.w, n.h, Math.round(n.r), n.tip, n.pulse, n.far, n.fold, n.foldSide, n.link, n.lh, n.desc].join('\u0001');
  }

  private makeNode(n: GNode): SVGGElement {
    const g = s('g', { 'data-id': n.id, 'data-shape': n.shape });
    this.refreshNode(g, n);
    return g;
  }

  private refreshNode(g: SVGGElement, n: GNode): void {
    const keep = ['on', 'hit', 'gone', 'sel'].filter((c) => g.classList.contains(c));
    if (this.lx.has(n.id)) keep.push('lx');
    if (this.lxf.has(n.id)) keep.push('lxf');
    g.setAttribute('class', `gn gn-${n.shape} ${n.cls} ${keep.join(' ')}`);
    const sig = this.sig(n);
    if (g.dataset['sig'] === sig) return;
    g.dataset['sig'] = sig;
    if (n.shape === 'zone') {
      // Updated in place (not rebuilt) so the box and its title row ease to their new size and spot.
      let rect = g.querySelector<SVGRectElement>('rect.gz-r');
      let head = g.querySelector<SVGGElement>('g.gz-h');
      if (!rect || !head) {
        rect = s('rect', { class: 'gz-r', rx: 18 }) as SVGRectElement;
        head = s('g', { class: 'gn-fold gz-h' }) as SVGGElement;
        g.replaceChildren(rect, head);
      }
      const geo = { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h };
      for (const [k, v] of Object.entries(geo)) rect.setAttribute(k, v.toFixed(1));
      const open = n.fold === '−';
      const tw = textWidth(n.label, 15) * 1.05;
      const sw = n.sub ? textWidth(n.sub, 11.5) : 0;
      const bx = 16 + tw + (sw ? 8 + sw : 0) + 16;
      head.classList.toggle('open', open);
      head.style.transform = `translate(${geo.x.toFixed(1)}px, ${geo.y.toFixed(1)}px)`;
      head.replaceChildren(
        s('rect', { class: 'gz-hit', width: bx + 18, height: M_ZHEAD, rx: 12 }),
        s('text', { class: 'gz-t', x: 16, y: M_ZHEAD / 2 + 4.5 }, s('tspan', { class: 'gz-tl' }, n.label), s('tspan', { class: 'gz-ts', dx: 8 }, n.sub ?? '')),
        s('g', { class: 'gz-b', transform: `translate(${bx},${M_ZHEAD / 2})` }, s('circle', { r: 9 }), s('path', { d: open ? 'M-3.5 -1.5 L0 2 L3.5 -1.5' : 'M-1.5 -3.5 L2 0 L-1.5 3.5' })),
      );
      if (n.desc && !open) head.append(s('text', { class: 'gz-d', x: 16, y: M_ZHEAD + 7 }, n.desc));
      return;
    }
    g.replaceChildren();
    const r = n.r;
    switch (n.shape) {
      case 'dot':
        if (n.pulse) g.append(s('circle', { class: 'gn-p', r: r + 2 }));
        g.append(s('circle', { class: 'gn-c', r }));
        if (n.label) g.append(s('text', { class: 'gn-l', x: r + 4, y: 3.6 }, n.label));
        break;
      case 'file':
        if (n.pulse) g.append(s('circle', { class: 'gn-p', r: r + 3 }));
        g.append(s('circle', { class: 'gn-ring', r: r + 4 }), s('circle', { class: 'gn-c', r }));
        if (n.badge) g.append(s('text', { class: 'gn-b', y: r > 22 ? 6 : 4, 'text-anchor': 'middle' }, n.badge));
        g.append(s('text', { class: 'gn-l', y: r + 8, 'text-anchor': 'middle', 'dominant-baseline': 'hanging' }, n.label));
        if (n.sub) g.append(s('text', { class: 'gn-s', y: r + 24, 'text-anchor': 'middle', 'dominant-baseline': 'hanging' }, n.sub));
        break;
      case 'hull':
        g.append(s('circle', { class: 'gn-h', r }));
        g.append(s('text', { class: 'gn-l', y: -r - (n.sub ? 22 : 9), 'text-anchor': 'middle' }, n.label));
        if (n.sub) g.append(s('text', { class: 'gn-s', y: -r - 8, 'text-anchor': 'middle' }, n.sub));
        if (n.badge) g.append(s('text', { class: 'gn-b', y: 7, 'text-anchor': 'middle' }, n.badge));
        break;
      case 'card': {
        const w = n.w;
        const hh = n.h;
        const x0 = -w / 2;
        if (n.pulse) g.append(s('rect', { class: 'gn-p', x: x0 - 3, y: -hh / 2 - 3, width: w + 6, height: hh + 6, rx: Math.min(12, hh / 2 + 3) }));
        g.append(s('rect', { class: 'gn-r', x: x0, y: -hh / 2, width: w, height: hh, rx: Math.min(9, hh / 2) }));
        g.append(s('rect', { class: 'gn-st', x: x0 + 1, y: -hh / 2 + 4, width: 3, height: Math.max(4, hh - 8), rx: 1.5 }));
        // Text block (label lines, summary lines, sub) centred vertically; the tag sits on the first line.
        const lines = n.label.split('\n');
        const desc = n.desc ? n.desc.split('\n') : [];
        const lh = n.lh;
        const top = -(lines.length * lh + desc.length * M_DLH + (desc.length ? 3 : 0) + (n.sub ? 14 : 0)) / 2;
        const base = top + lh * 0.74;
        let tx = x0 + 10;
        if (n.tag) {
          const tw = Math.max(18, textWidth(n.tag, 10) + 9);
          g.append(s('rect', { class: 'gn-tg', x: tx, y: base - 11.6, width: tw, height: 16, rx: 4 }), s('text', { class: 'gn-tt', x: tx + tw / 2, y: base - 0.2, 'text-anchor': 'middle' }, n.tag));
          tx += tw + 6;
        }
        lines.forEach((ln, i) => g.append(s('text', { class: 'gn-l', x: i ? x0 + 10 : tx, y: base + i * lh }, ln)));
        const dTop = top + lines.length * lh + 3;
        desc.forEach((ln, i) => g.append(s('text', { class: 'gn-d', x: x0 + 10, y: dTop + i * M_DLH + 11 }, ln)));
        if (n.sub) g.append(s('text', { class: 'gn-s', x: x0 + 10, y: dTop + desc.length * M_DLH - (desc.length ? 0 : 3) + 10.5 }, n.sub));
        if (n.far) g.append(s('text', { class: 'gn-fl', x: 0, y: 0, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, n.far));
        if (n.thumb) {
          const side = Math.max(24, hh - 10);
          const tx0 = w / 2 - 6 - side * 1.4;
          g.append(
            s('image', { class: 'gn-thumb', href: n.thumb, x: tx0, y: -side / 2, width: side * 1.4, height: side, preserveAspectRatio: 'xMidYMid slice' }),
            s('rect', { class: 'gn-thumb-r', x: tx0, y: -side / 2, width: side * 1.4, height: side, rx: 5 }),
          );
        }
        if (n.link) {
          const lw = textWidth(n.link, 10) + 22;
          g.append(
            s(
              'g',
              { class: 'gn-link', transform: `translate(${(w / 2 - 9 - lw).toFixed(1)},${(-hh / 2 + 7).toFixed(1)})` },
              s('rect', { width: lw, height: 18, rx: 9 }),
              s('text', { x: 9, y: 12.6 }, n.link),
              s('path', { class: 'gn-link-ar', d: `M${lw - 12.5} 12.5 L${lw - 7.5} 7.5 M${lw - 11.5} 7.5 H${lw - 7.5} V11.5` }),
            ),
          );
        }
        if (n.fold !== null) {
          const pw = Math.max(18, textWidth(n.fold, 10) + 9);
          g.append(
            s(
              'g',
              { class: `gn-fold${n.fold === '−' ? ' open' : ''}`, transform: `translate(${((n.foldSide * w) / 2).toFixed(1)},0)` },
              s('rect', { x: -pw / 2, y: -8.5, width: pw, height: 17, rx: 8.5 }),
              s('text', { y: 3.7, 'text-anchor': 'middle' }, n.fold),
            ),
          );
        }
        break;
      }
    }
    if (n.tip) g.append(s('title', null, n.tip));
  }

  private place(id: string, x: number, y: number, sc: number, op: number): void {
    const el = this.nodeEls.get(id);
    if (!el) return;
    el.setAttribute('transform', Math.abs(sc - 1) < 0.002 ? `translate(${x.toFixed(1)},${y.toFixed(1)})` : `translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${Math.max(0.001, sc).toFixed(3)})`);
    if (op >= 1) el.style.removeProperty('opacity');
    else el.style.opacity = op.toFixed(3);
  }

  // ---- edges --------------------------------------------------------------

  private drawEdges(): void {
    for (const [id, p] of this.edgeEls) {
      const e = this.edges.get(id);
      const g = e ? this.geom(e) : null;
      if (!g) {
        p.removeAttribute('d');
        continue;
      }
      p.setAttribute('d', pathD(g));
    }
  }

  /** Cubic Bézier control polygon [x0,y0,c1x,c1y,c2x,c2y,x1,y1] for an edge, or null. */
  geom(e: GEdge): Bez | null {
    const a = this.cur.get(e.from);
    const b = this.cur.get(e.to);
    const na = this.nodes.get(e.from);
    const nb = this.nodes.get(e.to);
    if (!a || !b || !na || !nb) return null;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let c1x = 0;
    let c1y = 0;
    let c2x = 0;
    let c2y = 0;
    let route = e.route;
    if (route === 'bundle') {
      const pa = na.parent && na.parent !== nb.parent ? this.cur.get(na.parent) : undefined;
      const pb = nb.parent && na.parent !== nb.parent ? this.cur.get(nb.parent) : undefined;
      if (pa || pb) {
        const A = pa ?? a;
        const B = pb ?? b;
        const ux = B.x - A.x;
        const uy = B.y - A.y;
        const ul = Math.hypot(ux, uy) || 1;
        c1x = pa ? pa.x + (ux / ul) * pa.r * 0.92 : a.x + dx * 0.3;
        c1y = pa ? pa.y + (uy / ul) * pa.r * 0.92 : a.y + dy * 0.3;
        c2x = pb ? pb.x - (ux / ul) * pb.r * 0.92 : b.x - dx * 0.3;
        c2y = pb ? pb.y - (uy / ul) * pb.r * 0.92 : b.y - dy * 0.3;
        // Keep a little of the straight line so bundles fan out near their ends.
        c1x = c1x * 0.85 + (a.x + dx * 0.33) * 0.15;
        c1y = c1y * 0.85 + (a.y + dy * 0.33) * 0.15;
        c2x = c2x * 0.85 + (b.x - dx * 0.33) * 0.15;
        c2y = c2y * 0.85 + (b.y - dy * 0.33) * 0.15;
      } else route = 'curve';
    }
    if (route === 'side' || route === 'gutter') {
      const sgn = route === 'gutter' ? (b.x < a.x - 4 ? -1 : 1) : e.bend < 0 ? -1 : 1;
      const sa = na.r ? a.r / na.r : 1;
      const hwA = na.shape === 'card' ? (na.w / 2) * sa : a.r + 1;
      const x0 = a.x + sgn * hwA;
      if (route === 'side') {
        const sb = nb.r ? b.r / nb.r : 1;
        const hwB = nb.shape === 'card' ? (nb.w / 2) * sb : b.r + 1;
        const x1 = b.x + sgn * (hwB + (e.arrow ? 2 : 0));
        const out = 16 + Math.min(70, Math.abs(dy) * 0.16);
        const edge = sgn < 0 ? Math.min(x0, x1) : Math.max(x0, x1);
        return [x0, a.y, edge + sgn * out, a.y, edge + sgn * out, b.y, x1, b.y];
      }
      c1x = x0 + sgn * 36;
      c1y = a.y + 6;
      c2x = b.x;
      c2y = b.y - Math.max(50, (b.y - a.y) * 0.5);
      const [ex, ey] = this.trim(nb, b, c2x, c2y, e.arrow ? 2 : 0);
      return [x0, a.y, c1x, c1y, c2x, c2y, ex, ey];
    }
    if (route === 'lane') {
      const k = Math.max(36, Math.abs(dx) * 0.5);
      const sx = Math.sign(dx) || 1;
      c1x = a.x + sx * k;
      c1y = a.y;
      c2x = b.x - sx * k;
      c2y = b.y;
    } else if (route === 'drop') {
      const k = Math.max(24, Math.abs(dy) * 0.5);
      const sy = Math.sign(dy) || 1;
      c1x = a.x;
      c1y = a.y + sy * k;
      c2x = b.x;
      c2y = b.y - sy * k;
    } else if (route === 'arc') {
      const lift = Math.min(260, Math.max(30, Math.abs(dx) * 0.22 * e.bend));
      const top = Math.min(a.y - (na.h || na.r * 2) / 2, b.y - (nb.h || nb.r * 2) / 2);
      c1x = a.x + dx * 0.15;
      c2x = b.x - dx * 0.15;
      c1y = top - lift;
      c2y = top - lift;
    } else if (route === 'curve') {
      const off = len * 0.12 * e.bend;
      const mx = (a.x + b.x) / 2 + (-dy / len) * off;
      const my = (a.y + b.y) / 2 + (dx / len) * off;
      c1x = a.x + ((mx - a.x) * 2) / 3;
      c1y = a.y + ((my - a.y) * 2) / 3;
      c2x = b.x + ((mx - b.x) * 2) / 3;
      c2y = b.y + ((my - b.y) * 2) / 3;
    }
    const [x0, y0] = this.trim(na, a, c1x, c1y, 0);
    const [x1, y1] = this.trim(nb, b, c2x, c2y, e.arrow ? 2 : 0);
    return [x0, y0, c1x, c1y, c2x, c2y, x1, y1];
  }

  private trim(n: GNode, p: GPos, tx: number, ty: number, extra: number): [number, number] {
    const dx = tx - p.x;
    const dy = ty - p.y;
    const L = Math.hypot(dx, dy) || 1;
    if (n.shape === 'card') {
      const sc = n.r ? p.r / n.r : 1;
      const hw = (n.w / 2) * sc;
      const hh = (n.h / 2) * sc;
      const t = Math.min(hw / Math.max(1e-6, Math.abs(dx)), hh / Math.max(1e-6, Math.abs(dy)), 1);
      return [p.x + dx * t + (dx / L) * extra, p.y + dy * t + (dy / L) * extra];
    }
    const rr = p.r + (n.shape === 'file' ? 4 : 1) + extra;
    return [p.x + (dx / L) * rr, p.y + (dy / L) * rr];
  }

  // ---- highlight, marks, search, time --------------------------------------

  neighbours(id: string): { nodes: Set<string>; edges: Set<string> } {
    const nodes = new Set<string>([id]);
    const edges = new Set<string>();
    for (const eid of this.incident.get(id) ?? []) {
      const e = this.edges.get(eid);
      if (!e || this.edgeGone(e)) continue;
      edges.add(eid);
      nodes.add(e.from);
      nodes.add(e.to);
    }
    const extra = this.opts.hood?.(id) ?? [];
    if (extra.length) {
      const group = new Set([id, ...extra.filter((x) => this.nodes.has(x))]);
      for (const x of group) {
        nodes.add(x);
        for (const eid of this.incident.get(x) ?? []) {
          const e = this.edges.get(eid);
          if (e && !this.edgeGone(e) && group.has(e.from) && group.has(e.to)) edges.add(eid);
        }
      }
    }
    for (const nid of [...nodes]) {
      const p = this.nodes.get(nid)?.parent;
      if (p) nodes.add(p);
    }
    return { nodes, edges };
  }

  /** Persistent highlight (shown when nothing is hovered). null = none. */
  setFixed(nodes: Set<string> | null, edges?: Set<string> | null): void {
    this.fixedByCaller = !!nodes;
    this.fixed = nodes ? { nodes, edges: edges ?? new Set() } : null;
    this.applyLit();
  }

  private applyLit(): void {
    const hov = this.hoverId ? this.nodes.get(this.hoverId) : undefined;
    const set = hov && hov.shape !== 'hull' ? this.neighbours(hov.id) : this.fixed;
    const nodes = set?.nodes ?? new Set<string>();
    const edges = set?.edges ?? new Set<string>();
    for (const id of this.litNodes) if (!nodes.has(id)) this.nodeEls.get(id)?.classList.remove('on');
    for (const id of this.litEdges) if (!edges.has(id)) this.edgeEls.get(id)?.classList.remove('on');
    for (const id of nodes) this.nodeEls.get(id)?.classList.add('on');
    for (const id of edges) this.edgeEls.get(id)?.classList.add('on');
    this.litNodes = new Set(nodes);
    this.litEdges = new Set(edges);
    this.el.classList.toggle('lit', !!set);
  }

  /** Puts CSS class `cls` on exactly these nodes. */
  mark(cls: string, ids: Iterable<string>): void {
    const prev = this.marks.get(cls) ?? new Set<string>();
    const next = new Set(ids);
    for (const id of prev) if (!next.has(id)) this.nodeEls.get(id)?.classList.remove(cls);
    for (const id of next) this.nodeEls.get(id)?.classList.add(cls);
    this.marks.set(cls, next);
  }

  setHits(hits: Set<string> | null): void {
    this.hits = hits;
    this.applyHits();
  }

  private applyHits(): void {
    this.el.classList.toggle('srch', !!this.hits);
    for (const [id, el] of this.nodeEls) el.classList.toggle('hit', !!this.hits?.has(id));
  }

  setTimeCut(t: number | null): void {
    this.cut = t;
    this.applyCut();
  }

  nodeGone(id: string): boolean {
    const n = this.nodes.get(id);
    return !!n && this.cut !== null && n.time > this.cut;
  }

  private edgeGone(e: GEdge): boolean {
    return this.cut !== null && (e.time > this.cut || this.nodeGone(e.from) || this.nodeGone(e.to));
  }

  private applyCut(): void {
    for (const [id, el] of this.nodeEls) el.classList.toggle('gone', this.nodeGone(id));
    for (const [id, p] of this.edgeEls) {
      const e = this.edges.get(id);
      p.classList.toggle('gone', !!e && this.edgeGone(e));
    }
  }

  select(id: string | null): void {
    if (this.selected) this.nodeEls.get(this.selected)?.classList.remove('sel');
    this.selected = id && this.nodes.has(id) ? id : null;
    if (this.selected) {
      this.nodeEls.get(this.selected)?.classList.add('sel');
      const nb = this.neighbours(this.selected);
      this.fixedByCaller = false;
      this.fixed = { nodes: nb.nodes, edges: nb.edges };
    } else {
      this.fixedByCaller = false;
      this.fixed = null;
    }
    this.applyLit();
  }

  private clearEdgeLabels(): void {
    for (const l of this.labelEls) l.remove();
    this.labelEls = [];
  }

  private showEdgeLabels(id: string | null): void {
    this.clearEdgeLabels();
    if (!id) return;
    let n = 0;
    const k = this.cam.k;
    const fs = 11 * Math.min(1 / k, 2.5);
    const placed: [number, number, number, number][] = [];
    for (const eid of this.incident.get(id) ?? []) {
      const e = this.edges.get(eid);
      if (!e?.label || this.edgeGone(e)) continue;
      const g = this.geom(e);
      if (!g) continue;
      // Skip edges too short on screen to carry a label, and labels that would collide.
      if (Math.hypot(g[6] - g[0], g[7] - g[1]) * k < 70) continue;
      const mx = 0.125 * g[0] + 0.375 * g[2] + 0.375 * g[4] + 0.125 * g[6];
      const my = 0.125 * g[1] + 0.375 * g[3] + 0.375 * g[5] + 0.125 * g[7];
      const text = truncate(e.label, 26);
      const hw = (textWidth(text, 11) / 2) * (fs / 11) + 3;
      const box: [number, number, number, number] = [mx - hw, my - 3 - fs, mx + hw, my];
      if (placed.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) continue;
      placed.push(box);
      const t = s('text', { class: `gel ${e.cls}`, x: mx.toFixed(1), y: (my - 3).toFixed(1), 'text-anchor': 'middle' }, text);
      this.gOver.append(t);
      this.labelEls.push(t);
      if (++n >= 16) break;
    }
  }

  /** A temporary dashed arc between two nodes (e.g. a tour hop with no edge). */
  ghost(fromId: string | null, toId: string | null): void {
    this.ghostEl?.remove();
    this.ghostEl = null;
    if (!fromId || !toId || fromId === toId) return;
    const g = this.geom(gedge({ id: '_ghost', from: fromId, to: toId, route: 'curve', bend: 1.6, arrow: 'ghost' }));
    if (!g) return;
    this.ghostEl = s('path', { class: 'ge-ghost', d: pathD(g), 'marker-end': 'url(#gm-ghost)' });
    this.gOver.append(this.ghostEl);
  }

  /** Shortest path (undirected, visible edges) between two nodes, up to `maxHops`. */
  path(a: string, b: string, maxHops = 5, via?: (id: string) => boolean): { nodes: Set<string>; edges: Set<string> } | null {
    if (!this.nodes.has(a) || !this.nodes.has(b)) return null;
    const prev = new Map<string, [string, string]>();
    const seen = new Set([a]);
    let frontier = [a];
    for (let hop = 0; hop < maxHops && frontier.length; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const eid of this.incident.get(id) ?? []) {
          const e = this.edges.get(eid);
          if (!e || this.edgeGone(e)) continue;
          const o = e.from === id ? e.to : e.from;
          if (seen.has(o) || (via && o !== b && !via(o))) continue;
          seen.add(o);
          prev.set(o, [id, eid]);
          if (o === b) {
            const nodes = new Set([b]);
            const edges = new Set<string>();
            let c = b;
            while (c !== a) {
              const [p, pe] = prev.get(c)!;
              nodes.add(p);
              edges.add(pe);
              c = p;
            }
            return { nodes, edges };
          }
          next.push(o);
        }
      }
      frontier = next;
    }
    return null;
  }

  // ---- camera ---------------------------------------------------------------

  size(): { w: number; h: number } {
    const r = this.svg.getBoundingClientRect();
    return { w: r.width || 800, h: r.height || 600 };
  }

  private applyCam(): void {
    const { x, y, k } = this.cam;
    this.vp.setAttribute('transform', `translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${k.toFixed(4)})`);
    this.el.style.setProperty('--ik', (1 / k).toFixed(4));
    const [b1, b2] = this.opts.bands ?? [0.5, 1.05];
    const band = k < b1 ? 'far' : k < b2 ? 'mid' : 'near';
    if (band !== this.band) {
      if (this.band) this.el.classList.remove(`zk-${this.band}`);
      this.el.classList.add(`zk-${band}`);
      this.band = band;
      this.opts.onBand?.(band);
    }
    this.opts.onCamera?.();
  }

  setCam(x: number, y: number, k: number): void {
    cancelAnimationFrame(this.camRaf);
    this.cam = { x, y, k };
    this.applyCam();
  }

  private clampK(k: number): number {
    return Math.max(this.opts.minK ?? 0.08, Math.min(this.opts.maxK ?? 3, k));
  }

  zoomAt(px: number, py: number, f: number): void {
    cancelAnimationFrame(this.camRaf);
    const k = this.clampK(this.cam.k * f);
    const r = k / this.cam.k;
    this.cam = { x: px - (px - this.cam.x) * r, y: py - (py - this.cam.y) * r, k };
    this.applyCam();
  }

  zoomBy(f: number): void {
    const { w, h: hh } = this.size();
    this.touched = true;
    this.zoomAt(w / 2, hh / 2, f);
  }

  animateCam(to: { x: number; y: number; k: number }, dur = 520): void {
    cancelAnimationFrame(this.camRaf);
    if (reducedMotion() || dur <= 0) {
      this.cam = to;
      this.applyCam();
      return;
    }
    const from = { ...this.cam };
    const t0 = performance.now();
    const frame = (now: number): void => {
      const t = Math.min(1, (now - t0) / dur);
      const e = easeInOut(t);
      // Zoom in log space so the motion feels even.
      const k = Math.exp(Math.log(from.k) + (Math.log(to.k) - Math.log(from.k)) * e);
      this.cam = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k };
      this.applyCam();
      if (t < 1) this.camRaf = requestAnimationFrame(frame);
    };
    this.camRaf = requestAnimationFrame(frame);
  }

  extent(n: GNode): Box {
    const { x, y } = n;
    if (n.shape === 'card' || n.shape === 'zone') return { x0: x - n.w / 2, y0: y - n.h / 2, x1: x + n.w / 2, y1: y + n.h / 2 };
    const r = n.r;
    if (n.shape === 'dot') return { x0: x - r, y0: y - r, x1: x + r + Math.min(110, textWidth(n.label, 11) + 6), y1: y + r };
    if (n.shape === 'hull') return { x0: x - r, y0: y - r - (n.sub ? 32 : 18), x1: x + r, y1: y + r };
    return { x0: x - r - 4, y0: y - r - 4, x1: x + r + 4, y1: y + r + (n.sub ? 36 : 22) };
  }

  bbox(ids?: Iterable<string>): Box | null {
    let b: Box | null = null;
    const list = ids ? [...ids] : [...this.nodes.keys()].filter((id) => !this.nodeGone(id));
    for (const id of list) {
      const n = this.nodes.get(id);
      if (!n) continue;
      const e = this.extent(n);
      b = b ? { x0: Math.min(b.x0, e.x0), y0: Math.min(b.y0, e.y0), x1: Math.max(b.x1, e.x1), y1: Math.max(b.y1, e.y1) } : e;
    }
    return b;
  }

  /** Camera that frames `box` inside the free part of the viewport. */
  camFor(box: Box, o: { pad?: number; maxK?: number; minK?: number; k?: number; right?: number; bottom?: number; top?: number } = {}): { x: number; y: number; k: number } {
    const { w, h: hh } = this.size();
    const pad = o.pad ?? 48;
    const top = o.top ?? 0;
    const aw = Math.max(80, w - (o.right ?? 0) - pad * 2);
    const ah = Math.max(80, hh - (o.bottom ?? 0) - top - pad * 2);
    const bw = Math.max(1, box.x1 - box.x0);
    const bh = Math.max(1, box.y1 - box.y0);
    const k = this.clampK(o.k ?? Math.max(o.minK ?? 0, Math.min(o.maxK ?? 1.6, aw / bw, ah / bh)));
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    return { x: pad + aw / 2 - cx * k, y: top + pad + ah / 2 - cy * k, k };
  }

  focus(ids: string[], o: { pad?: number; maxK?: number; minK?: number; k?: number; right?: number; bottom?: number; top?: number; dur?: number } = {}): void {
    const box = this.bbox(ids);
    if (!box) return;
    this.animateCam(this.camFor(box, o), o.dur ?? 560);
  }

  fit(o: { right?: number; bottom?: number; top?: number; dur?: number; maxK?: number } = {}): void {
    const box = this.bbox();
    if (!box) return;
    const cam = this.camFor(box, { pad: 36, maxK: o.maxK ?? 1.2, right: o.right, bottom: o.bottom, top: o.top });
    if (o.dur === 0) this.setCam(cam.x, cam.y, cam.k);
    else this.animateCam(cam, o.dur ?? 450);
  }

  /** Is the node inside the visible viewport? */
  onScreen(id: string, margin = 0): boolean {
    const p = this.cur.get(id);
    if (!p) return false;
    const { w, h: hh } = this.size();
    const x = p.x * this.cam.k + this.cam.x;
    const y = p.y * this.cam.k + this.cam.y;
    return x >= margin && y >= margin && x <= w - margin && y <= hh - margin;
  }

  // ---- input ----------------------------------------------------------------

  private idAt(target: EventTarget | null): string | null {
    const g = target instanceof Element ? target.closest('.gn') : null;
    return g?.getAttribute('data-id') ?? null;
  }

  private bind(): void {
    const svg = this.svg;
    svg.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.touched = true;
        this.opts.onGesture?.();
        const r = svg.getBoundingClientRect();
        const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-dy * (e.ctrlKey ? 0.012 : 0.0018)));
      },
      { passive: false },
    );
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      cancelAnimationFrame(this.camRaf);
      const fold = e.target instanceof Element && !!e.target.closest('.gn-fold');
      const link = e.target instanceof Element && !!e.target.closest('.gn-link');
      this.drag = { x: e.clientX, y: e.clientY, cx: this.cam.x, cy: this.cam.y, id: this.idAt(e.target), moved: false, fold, link, deep: e.shiftKey };
    });
    svg.addEventListener('pointermove', (e) => {
      const d = this.drag;
      if (d) {
        const dx = e.clientX - d.x;
        const dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) > 4) {
          d.moved = true;
          this.touched = true;
          this.opts.onGesture?.();
          svg.setPointerCapture(e.pointerId);
          this.el.classList.add('panning');
        }
        if (d.moved) {
          this.cam.x = d.cx + dx;
          this.cam.y = d.cy + dy;
          this.applyCam();
        }
        return;
      }
      this.hover(this.idAt(e.target));
    });
    const end = (e: PointerEvent): void => {
      const d = this.drag;
      this.drag = null;
      this.el.classList.remove('panning');
      if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
      if (!d || d.moved || e.type === 'pointercancel') return;
      const id = d.id;
      if (d.fold && id && this.opts.onFold) {
        this.opts.onFold(id, d.deep);
        return;
      }
      if (d.link && id && this.opts.onLink) {
        this.opts.onLink(id);
        return;
      }
      this.opts.onBeforeSelect?.();
      this.select(id);
      this.opts.onSelect?.(id);
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('pointerleave', () => {
      if (!this.drag) this.hover(null);
    });
    svg.addEventListener('dblclick', (e) => {
      if (e.target instanceof Element && e.target.closest('.gn-fold, .gn-link')) return;
      const id = this.idAt(e.target);
      if (id) this.opts.onActivate?.(id);
      else {
        const r = svg.getBoundingClientRect();
        this.touched = true;
        this.opts.onGesture?.();
        this.zoomAt(e.clientX - r.left, e.clientY - r.top, 1.6);
      }
    });
  }

  private hover(id: string | null): void {
    if (id === this.hoverId) return;
    this.hoverId = id;
    this.applyLit();
    this.showEdgeLabels(id && this.nodes.get(id)?.shape !== 'hull' ? id : null);
  }
}

type Bez = [number, number, number, number, number, number, number, number];

function pathD(g: Bez): string {
  const f = (v: number): string => v.toFixed(1);
  return `M${f(g[0])} ${f(g[1])}C${f(g[2])} ${f(g[3])} ${f(g[4])} ${f(g[5])} ${f(g[6])} ${f(g[7])}`;
}

/** Floating panel shell used by graph views: header with close, scrollable body. */
/** Room the floating side panel takes on the right (its width plus margin). */
const PANEL_W = 404;

function graphPanel(onClose: () => void): { el: HTMLElement; body: HTMLElement; open: (content: Child[]) => void; close: () => void; isOpen: () => boolean } {
  const body = h('div', { class: 'gp-body' });
  const el = h('aside', { class: 'gp', 'aria-hidden': 'true' }, h('button', { class: 'btn btn-ghost btn-icon gp-x', title: '关闭（Esc）', 'aria-label': '关闭', onClick: onClose }, '✕'), body);
  return {
    el,
    body,
    open: (content) => {
      const top = body.scrollTop;
      const same = el.classList.contains('open');
      body.replaceChildren();
      append(body, content);
      el.classList.add('open');
      el.setAttribute('aria-hidden', 'false');
      if (same) body.scrollTop = 0;
      else body.scrollTop = top * 0;
    },
    close: () => {
      el.classList.remove('open');
      el.setAttribute('aria-hidden', 'true');
    },
    isOpen: () => el.classList.contains('open'),
  };
}

// ---------------------------------------------------------------------------
// Layout primitives (deterministic: seeded, no Math.random)

/**
 * Greedy label placement in world space. Labels and positions scale together,
 * so a collision is the same at every zoom: hide the lower-priority dot labels
 * that would overlap a card, a cluster title or a stronger label (they still
 * show on hover, selection and search).
 */
function declutterLabels(nodes: GNode[], scale: number): Set<string> {
  type B = [number, number, number, number, string];
  const cell = 80;
  const grid = new Map<string, B[]>();
  const keys = (b: B): string[] => {
    const out: string[] = [];
    for (let gx = Math.floor(b[0] / cell); gx <= Math.floor(b[2] / cell); gx++) for (let gy = Math.floor(b[1] / cell); gy <= Math.floor(b[3] / cell); gy++) out.push(`${gx},${gy}`);
    return out;
  };
  const add = (b: B): void => {
    for (const k of keys(b)) (grid.get(k) ?? grid.set(k, []).get(k)!).push(b);
  };
  const hits = (b: B): boolean => {
    for (const k of keys(b)) for (const o of grid.get(k) ?? []) if (o[4] !== b[4] && o[0] < b[2] && o[2] > b[0] && o[1] < b[3] && o[3] > b[1]) return true;
    return false;
  };
  // Fixed obstacles: cards and node bodies.
  for (const n of nodes) {
    if (n.shape === 'card') add([n.x - n.w / 2, n.y - n.h / 2, n.x + n.w / 2, n.y + n.h / 2, n.id]);
    else if (n.shape === 'dot' || n.shape === 'file') add([n.x - n.r, n.y - n.r, n.x + n.r, n.y + n.r, n.id]);
  }
  // Titles of clusters and file nodes (they grow by `scale` when zoomed out), strongest first.
  const hidden = new Set<string>();
  const titled = nodes.filter((n) => (n.shape === 'hull' || n.shape === 'file') && n.label).sort((a, b) => b.prio - a.prio || b.r - a.r || (a.id < b.id ? -1 : 1));
  for (const n of titled) {
    const fs = 12.5 * scale;
    const hw = (textWidth(n.label, 12.5) * scale) / 2 + 3;
    const b: B = n.shape === 'hull' ? [n.x - hw, n.y - n.r - 9 - fs - (scale === 1 && n.sub ? 14 : 0), n.x + hw, n.y - n.r - 4, n.id] : [n.x - hw, n.y + n.r + 6, n.x + hw, n.y + n.r + 8 + fs + (scale === 1 && n.sub ? 14 : 0), n.id];
    if (hits(b)) hidden.add(n.id);
    else add(b);
  }
  if (scale !== 1) return hidden;
  const dots = nodes.filter((n) => n.shape === 'dot' && n.label).sort((a, b) => b.prio - a.prio || b.r - a.r || (a.id < b.id ? -1 : 1));
  for (const n of dots) {
    const b: B = [n.x + n.r + 2, n.y - 7, n.x + n.r + 6 + textWidth(n.label, 11), n.y + 6, n.id];
    if (hits(b)) hidden.add(n.id);
    else add(b);
  }
  return hidden;
}

function hashStr(str: string): number {
  let x = 2166136261;
  for (let i = 0; i < str.length; i++) {
    x ^= str.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return x >>> 0;
}

// ===========================================================================
// MIND MAP — any session data as a left-to-right tree (脑图).
// An adapter builds an MNode tree (root → turns → same-kind groups → items);
// MindMap folds it (2–3 levels open at first), lays it out as a tidy tree and
// hands positioned cards + edges to a Graph. Relations that are not part of
// the tree (evidence → conclusion, calls, corrections…) ride along as cross
// edges, re-attached to the nearest visible ancestor and shown on hover.

/** area: an input region (输入 / 本地文件 / 外部信息) drawn as a titled box; its items sit in its own column. */
type MKind = 'root' | 'session' | 'phase' | 'intent' | 'group' | 'item' | 'out' | 'area';

interface MNode {
  id: string;
  /** Key of the underlying object (topology node id, review key); null for synthetic groups. */
  ref: string | null;
  kind: MKind;
  title: string;
  sub: string | null;
  tag: string | null;
  cls: string;
  tip: string | null;
  hay: string;
  time: number;
  kids: MNode[];
  pulse?: boolean;
  /** Big label when zoomed far out. */
  far?: string | null;
  /** Open at first regardless of depth (e.g. the latest session). */
  open?: boolean;
  /** Folded at first regardless of depth (long lists, composition). */
  closed?: boolean;
  /** On the root only: this branch grows to the left (inputs). */
  side?: 'left';
  /** Text of a link pill on the card ("预览", "打开"). */
  link?: string | null;
  /** A picture at the right end of the card. */
  thumb?: string | null;
  /** Areas: the colour key (ask / local / link / side). */
  zone?: string;
  /** Areas: set aside — no line to the hub, for what isn't on the main line. */
  detached?: boolean;
  /** What the node holds, in a sentence or a list of names: shown on the card so it reads without unfolding. */
  digest?: string | null;
}

/** Padding of an area around its cards, and the height of its title row. */
const M_ZPAD = 14;
const M_ZHEAD = 34;

interface MLink {
  /** Tree ids or refs (a ref resolves to its first placement). */
  from: string;
  to: string;
  cls: string;
  label: string | null;
  arrow: string | null;
  /** Drawn without hover (corrections). */
  always?: boolean;
}

function mnode(p: Partial<MNode> & { id: string; kind: MKind; title: string }): MNode {
  return { ref: null, sub: null, tag: null, cls: '', tip: null, hay: '', time: 0, kids: [], ...p };
}

const M_W: Record<MKind, number> = { root: 320, session: 276, phase: 260, intent: 284, group: 244, item: 260, out: 312, area: 0 };
const M_FS: Record<MKind, number> = { root: 15.5, session: 13.5, phase: 13, intent: 13, group: 12, item: 12, out: 14, area: 13 };
const M_GAP: Record<MKind, number> = { root: 0, session: 22, phase: 18, intent: 12, group: 9, item: 6, out: 18, area: 16 };
const M_HGAP = 64;

const M_LH: Record<MKind, number> = { root: 20, session: 17, phase: 16, intent: 17, group: 15, item: 15, out: 18, area: 18 };
/** A card's summary lines: line height, font size, and how many lines each kind of card shows. */
const M_DLH = 15;
const M_DFS = 11;
const M_DMAX: Record<MKind, number> = { root: 2, session: 2, phase: 2, intent: 3, group: 2, item: 2, out: 3, area: 1 };
/** Height of a folded area's summary row. */
const M_ZDH = 18;

/** Summary lines of a card. */
function mDesc(n: MNode): string[] {
  if (!n.digest || n.kind === 'area') return [];
  const knob = n.kids.length ? 14 : 0;
  return wrapText(n.digest, M_DFS, M_W[n.kind] - 22 - knob, M_DMAX[n.kind]);
}

/** A folded area's summary row. */
function areaDigest(n: MNode): string | null {
  return n.digest ? fitText(n.digest, M_DFS, 340) : null;
}

/** Width of a card's link pill (see Graph card rendering). */
function linkW(text: string | null | undefined): number {
  return text ? textWidth(text, 10) + 22 + 8 : 0;
}

/** Title lines of a card: up to two for the big nodes (the second line runs under the tag), one for the rest. */
function mLines(n: MNode): string[] {
  const fs = M_FS[n.kind];
  const w = M_W[n.kind];
  const tagW = n.tag ? Math.max(18, textWidth(n.tag, 10) + 9) + 6 : 0;
  const knob = n.kids.length ? 14 : 0;
  const first = w - 22 - tagW - knob - linkW(n.link);
  if (n.kind === 'group' || n.kind === 'item' || textWidth(n.title, fs) <= first) return [fitText(n.title, fs, first)];
  // Balanced break: aim a little past half, never past what fits on the first line.
  const total = textWidth(n.title, fs);
  const aim = Math.min(first, Math.max(total * 0.55, total - (w - 22 - knob)));
  let cut = 0;
  let acc = 0;
  let hard = 0;
  for (const ch of n.title) {
    const cw = textWidth(ch, fs);
    if (acc + cw > first) break;
    acc += cw;
    hard += ch.length;
    if (acc <= aim) cut = hard;
  }
  // Prefer breaking after punctuation or a space between the aim and the hard limit.
  const head = n.title.slice(0, hard);
  const soft = Math.max(...[' ', '，', '、', '：', '/', '·', '-'].map((p) => head.lastIndexOf(p)));
  if (soft + 1 >= cut * 0.8) cut = soft + 1;
  if (!cut) cut = hard;
  return [n.title.slice(0, cut).trimEnd(), fitText(n.title.slice(cut).trim(), fs, w - 22 - knob)];
}

/** A folded area: its title row as a small box. */
function areaHeadW(n: MNode, folded = false): number {
  const head = Math.max(150, textWidth(n.title, 15) * 1.05 + textWidth(n.sub ?? '', 11.5) + 76);
  const d = folded ? areaDigest(n) : null;
  return d ? Math.max(head, textWidth(d, M_DFS) + 34) : head;
}

function mSize(n: MNode): { w: number; h: number } {
  if (n.kind === 'area') return { w: areaHeadW(n), h: M_ZHEAD };
  const w = M_W[n.kind];
  const dl = mDesc(n).length;
  const extra = (mLines(n).length - 1) * M_LH[n.kind] + (dl ? dl * M_DLH + 3 : 0);
  switch (n.kind) {
    case 'root':
      return { w, h: (n.sub ? 64 : 46) + extra };
    case 'out':
      return { w, h: (n.sub ? 58 : 42) + extra };
    case 'session':
    case 'intent':
      return { w, h: (n.sub ? 54 : 40) + extra };
    case 'phase':
      return { w, h: (n.sub ? 48 : 36) + extra };
    case 'group':
      return { w, h: (n.sub ? 42 : 30) + extra };
    default:
      return { w, h: (n.sub ? 44 : 30) + extra };
  }
}

/** "计划 2 · 选择 1": counts per label, most first. */
interface Piece {
  section: string | null;
  kind: string;
  kindLabel: string;
  node: MNode;
}

/**
 * Many pieces of one file: fold them by the section they sit in (named by the
 * explainer, e.g. 游戏 HUD), so each group has a telling title; big sections
 * fold again by kind. Without usable sections, fold by kind only.
 */
function foldPieces(scope: string, items: Piece[], cat: string, min = 10): MNode[] {
  if (items.length < min) return items.map((x) => x.node);
  const grp = (id: string, title: string, sub: string | null, kids: MNode[]): MNode =>
    kids.length === 1
      ? kids[0]!
      : mnode({ id, kind: 'group', title, sub, cls: `mg mg-${cat}`, kids, digest: joinNames(kids.slice(0, 8).map((k) => k.title)), time: kids.reduce((m, k) => (k.time && (!m || k.time < m) ? k.time : m), 0), tip: sub ? `${title}\n${sub}` : title });
  const byKind = (sc: string, xs: Piece[]): MNode[] => {
    const m = new Map<string, Piece[]>();
    for (const x of xs) (m.get(x.kind) ?? m.set(x.kind, []).get(x.kind)!).push(x);
    if (m.size < 2) return xs.map((x) => x.node);
    return [...m].map(([k, g]) => grp(`${sc}:${k}`, g[0]!.kindLabel, null, g.map((x) => x.node)));
  };
  const secs = new Map<string, Piece[]>();
  for (const x of items) if (x.section) (secs.get(x.section) ?? secs.set(x.section, []).get(x.section)!).push(x);
  const covered = [...secs.values()].reduce((n, g) => n + g.length, 0);
  if (secs.size < 2 || covered < items.length * 0.6 || secs.size > items.length * 0.6) return byKind(scope, items);
  const out = [...secs].map(([name, g]) => grp(`${scope}:§${name}`, name, tally(g, (x) => x.kindLabel, 3), g.length > 12 ? byKind(`${scope}:§${name}`, g) : g.map((x) => x.node)));
  const rest = items.filter((x) => !x.section);
  if (rest.length) out.push(grp(`${scope}:§`, '其他', tally(rest, (x) => x.kindLabel, 3), rest.map((x) => x.node)));
  // Items arrive most important first, so the first sections matter most; fold the long tail.
  const keep = 10;
  if (out.length <= keep + 2) return out;
  const tail = out.slice(keep);
  const names = tail.map((n) => n.title);
  return [...out.slice(0, keep), grp(`${scope}:§…`, `其余 ${tail.length} 个分区`, truncate(names.join('、'), 40), tail)];
}

function tally<T>(xs: T[], label: (x: T) => string, max = 4): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(label(x), (m.get(label(x)) ?? 0) + 1);
  return [...m]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([k, n]) => (n > 1 ? `${k} ${n}` : k))
    .join(' · ');
}

/** A readable name for code that only has a line range: its first telling line. */
function codeGist(code: string | null | undefined): string | null {
  if (!code) return null;
  for (const raw of code.split('\n')) {
    const ln = raw.trim();
    if (!ln || /^(\/\/|\/\*|\*|#(?!\w)|<!--|-->|[{}()[\];,]+$)/.test(ln)) continue;
    const tag = /^<([a-zA-Z][\w-]*)([^>]*)/.exec(ln);
    if (tag) {
      const attrs = tag[2] ?? '';
      const id = /\bid=["']([^"']+)/.exec(attrs)?.[1];
      const cl = /\bclass=["']([^"'\s]+)/.exec(attrs)?.[1];
      return `<${tag[1]}${id ? `#${id}` : cl ? `.${cl}` : ''}>`;
    }
    const fn = /(?:function\*?\s+|const\s+|let\s+|var\s+|def\s+|class\s+|async\s+function\s+)([A-Za-z_$][\w$]*)/.exec(ln);
    if (fn) return fn[1]!;
    const css = /^([^{]{1,60})\{/.exec(ln);
    if (css) return `${css[1]!.trim()} 样式`;
    return truncate(ln, 30);
  }
  return null;
}

class MindMap {
  root: MNode | null = null;
  readonly expanded = new Set<string>();
  readonly byId = new Map<string, MNode>();
  readonly parent = new Map<string, string>();
  readonly depth = new Map<string, number>();
  /** ref → tree ids carrying it; the first is its primary placement. */
  readonly byRef = new Map<string, string[]>();
  visible = new Set<string>();
  pos = new Map<string, { x: number; y: number }>();
  /** -1 for nodes in a left (input) branch, 1 otherwise. */
  readonly side = new Map<string, number>();
  /** Column a node sits in: tree depth, except that an area's items share the area's column. */
  readonly col = new Map<string, number>();
  levels: number;
  private seen = new Set<string>();
  private leafN = new Map<string, number>();
  private hayOf = new Map<string, string>();
  private links: MLink[] = [];

  constructor(
    readonly graph: Graph,
    private opts: { levels?: number; maxVisible?: number } = {},
  ) {
    this.levels = opts.levels ?? 3;
  }

  /** Installs a (new version of the) tree. Fold state survives; nodes never seen before get the default fold. Returns their ids. */
  setTree(root: MNode, links: MLink[]): string[] {
    this.root = root;
    this.links = links;
    this.byId.clear();
    this.parent.clear();
    this.depth.clear();
    this.byRef.clear();
    this.leafN.clear();
    this.hayOf.clear();
    this.side.clear();
    this.col.clear();
    const walk = (n: MNode, d: number, p: string | null): number => {
      this.byId.set(n.id, n);
      this.depth.set(n.id, d);
      const pn = p ? this.byId.get(p) : undefined;
      this.col.set(n.id, !p ? 0 : (this.col.get(p) ?? 0) + (pn?.kind === 'area' ? 0 : 1));
      this.side.set(n.id, d === 0 ? 1 : d === 1 ? (n.side === 'left' ? -1 : 1) : (this.side.get(p!) ?? 1));
      this.hayOf.set(n.id, `${n.title} ${n.sub ?? ''} ${n.tag ?? ''} ${n.hay}`.toLowerCase());
      if (p) this.parent.set(n.id, p);
      if (n.ref) (this.byRef.get(n.ref) ?? this.byRef.set(n.ref, []).get(n.ref)!).push(n.id);
      let c = 0;
      for (const k of n.kids) c += walk(k, d + 1, n.id);
      const leaves = n.kids.length ? c : 1;
      this.leafN.set(n.id, leaves);
      return leaves;
    };
    walk(root, 0, null);
    const first = this.seen.size === 0;
    const fresh = [...this.byId.keys()].filter((id) => !this.seen.has(id));
    if (first) {
      let L = this.opts.levels ?? 3;
      while (L > 2 && this.countAt(L) > (this.opts.maxVisible ?? 80)) L--;
      this.levels = L;
    }
    for (const id of fresh) this.defaultFold(id, true);
    for (const id of fresh) this.seen.add(id);
    return first ? [] : fresh;
  }

  private defaultFold(id: string, respectOpen: boolean): void {
    const n = this.byId.get(id);
    if (!n?.kids.length) return;
    // Areas keep their own default at every level: 输入 open, the material folded.
    if (n.kind === 'area') {
      if (n.open) this.expanded.add(id);
      else this.expanded.delete(id);
      return;
    }
    if (respectOpen && n.closed) return;
    if ((respectOpen && n.open) || (this.col.get(id) ?? 0) < this.levels - 1) this.expanded.add(id);
  }

  private countAt(levels: number): number {
    let c = 0;
    const walk = (n: MNode, d: number): void => {
      c++;
      if (n.kind === 'area') {
        if (n.open) for (const k of n.kids) walk(k, d);
        return;
      }
      if (n.kids.length && !n.closed && (n.open || d < levels - 1)) for (const k of n.kids) walk(k, d + 1);
    };
    if (this.root) walk(this.root, 0);
    return c;
  }

  /** Shows exactly `levels` levels (1 = only the root). */
  expandTo(levels: number): void {
    this.levels = Math.max(1, levels);
    this.expanded.clear();
    for (const id of this.byId.keys()) this.defaultFold(id, false);
  }

  isOpen(id: string): boolean {
    return this.expanded.has(id) && !!this.byId.get(id)?.kids.length;
  }

  /** Flips a node (deep: opens its whole subtree). Returns the new state. */
  toggle(id: string, deep = false): boolean {
    const n = this.byId.get(id);
    if (!n?.kids.length) return false;
    if (this.expanded.has(id) && !deep) {
      this.expanded.delete(id);
      return false;
    }
    const open = (m: MNode): void => {
      if (!m.kids.length) return;
      this.expanded.add(m.id);
      if (deep) m.kids.forEach(open);
    };
    open(n);
    return true;
  }

  /** Opens every ancestor of a tree node; true when something changed. */
  openTo(id: string): boolean {
    let changed = false;
    for (let c = this.parent.get(id); c; c = this.parent.get(c)) {
      if (!this.expanded.has(c)) {
        this.expanded.add(c);
        changed = true;
      }
    }
    return changed;
  }

  /** Tree id for a tree id or a ref (its first placement). */
  primary(x: string): string | null {
    return this.byId.has(x) ? x : (this.byRef.get(x)?.[0] ?? null);
  }

  refOf(id: string): string {
    return this.byId.get(id)?.ref ?? id;
  }

  leaves(id: string): number {
    return this.leafN.get(id) ?? 0;
  }

  /** Nearest visible node at or above a tree node. */
  visAnc(id: string): string | null {
    let c: string | undefined = id;
    while (c && !this.visible.has(c)) c = this.parent.get(c);
    return c ?? null;
  }

  isAnc(a: string, b: string): boolean {
    for (let c = this.parent.get(b); c; c = this.parent.get(c)) if (c === a) return true;
    return false;
  }

  visibleKids(id: string): string[] {
    return this.isOpen(id) ? (this.byId.get(id)?.kids ?? []).map((k) => k.id) : [];
  }

  /** Size a node takes in the layout: a folded area is its title row plus its summary row. */
  private box(n: MNode): { w: number; h: number } {
    if (n.kind !== 'area' || this.isOpen(n.id)) return mSize(n);
    return { w: areaHeadW(n, true), h: M_ZHEAD + (areaDigest(n) ? M_ZDH : 0) };
  }

  /** Pans (and, if needed, zooms out a little) so a node and its open children sit in the free viewport. */
  reveal(id: string, o: { right?: number; bottom?: number; top?: number } = {}): void {
    const g = this.graph;
    const box = g.bbox([id, ...this.visibleKids(id)]);
    if (!box) return;
    const { w, h: hh } = g.size();
    const pad = 40;
    const right = w - (o.right ?? 0) - pad;
    const bottom = hh - (o.bottom ?? 0) - pad;
    const top = (o.top ?? 70) + pad;
    let { x, y, k } = g.cam;
    const fits = (kk: number): boolean => (box.x1 - box.x0) * kk <= right - pad && (box.y1 - box.y0) * kk <= bottom - top;
    if (!fits(k)) {
      const kk = Math.min((right - pad) / Math.max(1, box.x1 - box.x0), (bottom - top) / Math.max(1, box.y1 - box.y0));
      if (kk >= 0.55) k = kk;
    }
    // Screen box at the (possibly new) zoom, keeping the node where it is when only zoom changes.
    const n = g.nodes.get(id);
    if (k !== g.cam.k && n) {
      const sx = n.x * g.cam.k + g.cam.x;
      const sy = n.y * g.cam.k + g.cam.y;
      x = sx - n.x * k;
      y = sy - n.y * k;
    }
    // The far edge first, then the node's own edge, so the node itself always stays visible.
    if ((this.side.get(id) ?? 1) > 0) {
      if (box.x1 * k + x > right) x -= box.x1 * k + x - right;
      if (box.x0 * k + x < pad) x += pad - (box.x0 * k + x);
    } else {
      if (box.x0 * k + x < pad) x += pad - (box.x0 * k + x);
      if (box.x1 * k + x > right) x -= box.x1 * k + x - right;
    }
    if ((box.y1 - box.y0) * k <= bottom - top) {
      if (box.y1 * k + y > bottom) y -= box.y1 * k + y - bottom;
      if (box.y0 * k + y < top) y += top - (box.y0 * k + y);
    } else if (n) {
      // Taller than the screen: keep the node itself in the middle.
      y = (top + bottom) / 2 - n.y * k;
    }
    if (Math.abs(x - g.cam.x) > 1 || Math.abs(y - g.cam.y) > 1 || k !== g.cam.k) g.animateCam({ x, y, k }, 420);
  }

  /**
   * Tidy layout of the visible tree: the root in the middle, its right branches
   * grow to the right (left-aligned columns), its left branches to the left
   * (columns aligned toward the root). `anchor` keeps its old position.
   */
  layout(anchor: string | null): void {
    const root = this.root;
    if (!root) return;
    this.visible = new Set();
    const colR: number[] = [];
    const colL: number[] = [];
    const walkV = (n: MNode, d: number): void => {
      this.visible.add(n.id);
      const area = n.kind === 'area';
      if (d > 0 && (!area || !this.isOpen(n.id))) {
        const col = (this.side.get(n.id) ?? 1) < 0 ? colL : colR;
        col[d] = Math.max(col[d] ?? 0, this.box(n).w);
      }
      if (this.isOpen(n.id)) for (const k of n.kids) walkV(k, area ? d : d + 1);
    };
    walkV(root, 0);
    const rw = mSize(root).w;
    // edgeR[d]: left x of right column d; edgeL[d]: right x of left column d.
    const edgeR: number[] = [rw / 2];
    const edgeL: number[] = [-rw / 2];
    for (let d = 1; d < Math.max(colR.length, colL.length); d++) {
      edgeR[d] = edgeR[d - 1]! + (d > 1 ? (colR[d - 1] ?? 0) : 0) + M_HGAP;
      edgeL[d] = edgeL[d - 1]! - (d > 1 ? (colL[d - 1] ?? 0) : 0) - M_HGAP;
    }
    const open = (n: MNode): boolean => this.isOpen(n.id);
    const gap = (a: MNode, b: MNode): number => (b.detached ? M_ZPAD * 2 + 40 : a.kind === 'area' || b.kind === 'area' ? M_ZPAD * 2 + 14 : M_GAP[b.kind] + (open(a) || open(b) ? 12 : 0));
    const block = new Map<string, number>();
    const size = (n: MNode): number => {
      let b = this.box(n).h;
      if (n.kind === 'area' && open(n)) {
        // Title row, then the items in this same column.
        let sum = 0;
        n.kids.forEach((k, i) => {
          sum += size(k) + (i ? gap(n.kids[i - 1]!, k) : 0);
        });
        b = M_ZHEAD + 6 + sum;
      } else if (open(n)) {
        let sum = 0;
        n.kids.forEach((k, i) => {
          sum += size(k) + (i ? gap(n.kids[i - 1]!, k) : 0);
        });
        b = Math.max(b, sum);
      }
      block.set(n.id, b);
      return b;
    };
    size(root);
    const next = new Map<string, { x: number; y: number }>();
    const column = (kids: MNode[], d: number, top: number): void => {
      let t = top;
      kids.forEach((k, i) => {
        if (i) t += gap(kids[i - 1]!, k);
        place(k, d, t);
        t += block.get(k.id)!;
      });
    };
    const span = (kids: MNode[]): number => kids.reduce((sum, k, i) => sum + block.get(k.id)! + (i ? gap(kids[i - 1]!, k) : 0), 0);
    const place = (n: MNode, d: number, top: number): void => {
      const b = block.get(n.id)!;
      const w = this.box(n).w;
      const x = (this.side.get(n.id) ?? 1) < 0 ? edgeL[d]! - w / 2 : edgeR[d]! + w / 2;
      if (n.kind === 'area') {
        // Its spot is the title row, so folding keeps the title still.
        next.set(n.id, { x, y: top + M_ZHEAD / 2 });
        if (open(n)) column(n.kids, d, top + M_ZHEAD + 6);
        return;
      }
      next.set(n.id, { x, y: top + b / 2 });
      if (!open(n)) return;
      column(n.kids, d + 1, top + (b - span(n.kids)) / 2);
    };
    next.set(root.id, { x: 0, y: 0 });
    if (open(root)) {
      const right = root.kids.filter((k) => k.side !== 'left');
      const left = root.kids.filter((k) => k.side === 'left');
      column(right, 1, -span(right) / 2);
      column(left, 1, -span(left) / 2);
    }
    // A fold never yanks the view: the anchor keeps its old spot.
    const a = anchor ? this.pos.get(anchor) : undefined;
    const b = anchor ? next.get(anchor) : undefined;
    if (a && b) {
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      for (const p of next.values()) {
        p.x += dx;
        p.y += dy;
      }
    }
    this.pos = next;
  }

  scene(): { nodes: GNode[]; edges: GEdge[] } {
    const nodes: GNode[] = [];
    const edges: GEdge[] = [];
    const tone = new Map<string, string>();
    for (const id of this.visible) {
      const n = this.byId.get(id)!;
      const p = this.pos.get(id)!;
      const { w, h: hh } = mSize(n);
      const up = this.parent.get(id);
      const upN = up ? this.byId.get(up) : undefined;
      // Items in an area hang off the hub (unless the area is set aside); the area itself is drawn below as a box.
      const par = upN?.kind === 'area' ? (upN.detached ? undefined : this.parent.get(up!)) : up;
      if (n.kind === 'area') {
        nodes.unshift(this.areaNode(n, p));
        if (!this.isOpen(id) && par && !n.detached) edges.push(gedge({ id: `mt:${id}`, from: par, to: id, route: 'lane', cls: `mt mt-area`, width: 1.5, time: 0 }));
        continue;
      }
      const tn = /\b(?:dm|t)-[\w-]+/.exec(n.cls)?.[0] ?? (par ? tone.get(par) : undefined) ?? '';
      tone.set(id, tn);
      const twoSided = n.kind === 'root' && n.kids.some((k) => k.side === 'left');
      const kids = n.kids.length > 0 && !twoSided;
      const isOpen = this.isOpen(id);
      const leaves = this.leafN.get(id) ?? 0;
      const knob = kids ? 14 : 0;
      nodes.push(
        gnode({
          id,
          shape: 'card',
          x: p.x,
          y: p.y,
          w,
          h: hh,
          r: hh / 2,
          label: mLines(n).join('\n'),
          lh: M_LH[n.kind],
          desc: mDesc(n).join('\n') || null,
          sub: n.sub ? fitText(n.sub, 10, w - 22 - knob) : null,
          tag: n.tag,
          cls: `mm mm-${n.kind} ${n.cls}${isOpen ? ' mm-open' : ''}${n.far ? ' has-far' : ''}`,
          tip: n.tip ?? n.title,
          hay: this.hayOf.get(id) ?? '',
          time: n.time,
          pulse: !!n.pulse,
          far: n.far ? fitText(n.far, 22, w - 16) : null,
          fold: kids ? (isOpen ? '−' : String(n.kids.length)) : null,
          foldSide: this.side.get(id) ?? 1,
          link: n.link ?? null,
          thumb: n.thumb ?? null,
        }),
      );
      if (par) edges.push(gedge({ id: `mt:${id}`, from: par, to: id, route: 'lane', cls: `mt mt-${n.kind} ${tn}`, width: n.kind === 'item' ? 1.2 : n.kind === 'group' ? 1.5 : 2.2, time: n.time }));
    }
    const done = new Set<string>();
    for (const l of this.links) {
      const a = this.primary(l.from);
      const b = this.primary(l.to);
      if (!a || !b) continue;
      const va = this.visAnc(a);
      const vb = this.visAnc(b);
      if (!va || !vb || va === vb || this.isAnc(va, vb) || this.isAnc(vb, va)) continue;
      const key = `${va}>${vb}>${l.cls}`;
      if (done.has(key)) continue;
      done.add(key);
      const sameCol = this.col.get(va) === this.col.get(vb) && this.side.get(va) === this.side.get(vb);
      const left = (this.side.get(va) ?? 1) < 0;
      edges.push(
        gedge({
          id: `mx:${key}`,
          from: va,
          to: vb,
          route: sameCol ? 'side' : 'curve',
          bend: sameCol ? (left ? -1 : 1) : 0.7,
          cls: `mx ${l.cls}${l.always ? ' mx-always' : ''}${a !== va || b !== vb ? ' mx-agg' : ''}`,
          label: l.label,
          arrow: l.arrow,
          width: l.always ? 1.8 : 1.4,
        }),
      );
    }
    return { nodes, edges };
  }

  /** An area as a box: around its visible items when open, just the title row when folded. */
  private areaNode(n: MNode, p: { x: number; y: number }): GNode {
    const head = this.box(n);
    let x0 = p.x - head.w / 2;
    let x1 = p.x + head.w / 2;
    let y0 = p.y - M_ZHEAD / 2;
    let y1 = p.y - M_ZHEAD / 2 + head.h;
    if (this.isOpen(n.id)) {
      const walk = (m: MNode): void => {
        const q = this.pos.get(m.id);
        if (!q || !this.visible.has(m.id)) return;
        const { w, h: mh } = mSize(m);
        x0 = Math.min(x0, q.x - w / 2 - (m.kids.length ? 10 : 0) - M_ZPAD);
        x1 = Math.max(x1, q.x + w / 2 + M_ZPAD);
        y1 = Math.max(y1, q.y + mh / 2 + M_ZPAD);
        if (this.isOpen(m.id)) for (const k of m.kids) walk(k);
      };
      for (const k of n.kids) walk(k);
      // Title row aligned with the cards' left edge.
      y0 -= 4;
    }
    const left = (this.side.get(n.id) ?? 1) < 0;
    if (!this.isOpen(n.id) && left) x0 = x1 - head.w;
    return gnode({
      id: n.id,
      shape: 'zone',
      x: (x0 + x1) / 2,
      y: (y0 + y1) / 2,
      w: x1 - x0,
      h: y1 - y0,
      r: 0,
      label: n.title,
      sub: n.sub,
      desc: this.isOpen(n.id) ? null : areaDigest(n),
      fold: this.isOpen(n.id) ? '−' : '+',
      cls: `gz gz-${n.zone ?? 'x'}${this.isOpen(n.id) ? ' gz-open' : ' gz-closed'}`,
      tip: n.tip ?? n.title,
      hay: this.hayOf.get(n.id) ?? '',
    });
  }

  /** Lays out and pushes the scene; new nodes grow out of their parent, folded ones shrink into it. */
  render(o: { animate?: number; anchor?: string | null } = {}): void {
    const before = new Set(this.visible);
    this.layout(o.anchor ?? null);
    const { nodes, edges } = this.scene();
    this.graph.setScene(nodes, edges, {
      animate: o.animate ?? 380,
      enterFrom: (n) => {
        let p = this.parent.get(n.id);
        while (p && !before.has(p)) p = this.parent.get(p);
        return p ?? null;
      },
      exitTo: (id) => this.visAnc(id),
    });
  }

  /** The visible node nearest the middle of the viewport. */
  centreNode(): string | null {
    const { w, h: hh } = this.graph.size();
    const cam = this.graph.cam;
    const cx = (w / 2 - cam.x) / cam.k;
    const cy = (hh / 2 - cam.y) / cam.k;
    let best: string | null = null;
    let bd = Infinity;
    for (const id of this.visible) {
      const p = this.pos.get(id);
      if (!p) continue;
      const d = (p.x - cx) ** 2 + (p.y - cy) ** 2;
      if (d < bd) [best, bd] = [id, d];
    }
    return best;
  }

  /** Camera on the root: the whole width when it fits, else the root a little left of centre (inputs to its left). */
  home(o: { k?: number; dur?: number; right?: number } = {}): void {
    if (!this.root) return;
    const p = this.pos.get(this.root.id);
    if (!p) return;
    const { w, h: hh } = this.graph.size();
    const k = o.k ?? 0.9;
    const avail = w - (o.right ?? 0) - 72;
    const box = this.graph.bbox([...this.visible]);
    const hasLeft = this.root.kids.some((c) => c.side === 'left' && this.visible.has(c.id));
    let x: number;
    if (box && (box.x1 - box.x0) * k <= avail) x = 36 + (avail - (box.x1 - box.x0) * k) / 2 - box.x0 * k;
    else if (hasLeft && box) x = Math.min(36 - box.x0 * k, (w - (o.right ?? 0)) * 0.42 - p.x * k);
    else x = 36 - (p.x - mSize(this.root).w / 2) * k;
    const cam = { x, y: hh / 2 - p.y * k, k };
    if (o.dur === 0) this.graph.setCam(cam.x, cam.y, cam.k);
    else this.graph.animateCam(cam, o.dur ?? 480);
  }

  /** Every tree node matching all terms, in tree order; `shown` = where they are visible (or folded into). */
  search(q: string): { hits: string[]; shown: Set<string> } | null {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return null;
    const hits: string[] = [];
    for (const [id, hay] of this.hayOf) if (terms.every((t) => hay.includes(t))) hits.push(id);
    const shown = new Set<string>();
    for (const id of hits) {
      const v = this.visAnc(id);
      if (v) shown.add(v);
    }
    return { hits, shown };
  }

  /** Keyboard move: → opens or steps in, ← folds or steps out, ↑ / ↓ move within the column. */
  step(id: string, dir: 'left' | 'right' | 'up' | 'down'): { id: string; changed: boolean } {
    const n = this.byId.get(id);
    if (!n) return { id, changed: false };
    const nearest = (ids: string[], y: number): string | null => ids.reduce<string | null>((best, k) => (best === null || Math.abs(this.pos.get(k)!.y - y) < Math.abs(this.pos.get(best)!.y - y) ? k : best), null);
    if (n.kind === 'root' && n.kids.some((k) => k.side === 'left') && (dir === 'left' || dir === 'right')) {
      if (!this.isOpen(id)) {
        this.expanded.add(id);
        return { id, changed: true };
      }
      const ids = n.kids.filter((k) => (k.side === 'left') === (dir === 'left')).map((k) => k.id);
      return { id: nearest(ids, this.pos.get(id)!.y) ?? id, changed: false };
    }
    // In a left branch, "outward" is to the left.
    if ((this.side.get(id) ?? 1) < 0 && (dir === 'left' || dir === 'right')) dir = dir === 'left' ? 'right' : 'left';
    if (dir === 'right') {
      if (!n.kids.length) return { id, changed: false };
      if (!this.isOpen(id)) {
        this.expanded.add(id);
        return { id, changed: true };
      }
      const kids = n.kids.map((k) => k.id);
      const p0 = this.pos.get(id)!;
      const mid = kids.reduce((best, k) => (Math.abs(this.pos.get(k)!.y - p0.y) < Math.abs(this.pos.get(best)!.y - p0.y) ? k : best), kids[0]!);
      return { id: mid, changed: false };
    }
    if (dir === 'left') {
      if (this.isOpen(id) && n.kind !== 'root') {
        this.expanded.delete(id);
        return { id, changed: true };
      }
      return { id: this.parent.get(id) ?? id, changed: false };
    }
    const d = this.depth.get(id);
    const p0 = this.pos.get(id)!;
    let best: string | null = null;
    let bd = Infinity;
    for (const v of this.visible) {
      if (v === id || this.depth.get(v) !== d || this.side.get(v) !== this.side.get(id)) continue;
      const dy = this.pos.get(v)!.y - p0.y;
      if (dir === 'down' ? dy <= 0 : dy >= 0) continue;
      if (Math.abs(dy) < bd) [best, bd] = [v, Math.abs(dy)];
    }
    return { id: best ?? id, changed: false };
  }
}

// ===========================================================================
// REVIEW MODE — one session's change: overview, 改动 (annotated units), 过程, 脑图

const SOURCE_LABEL: Record<SourceKind, string> = { ai: 'AI', mixed: '人机混合', human: '人工', unknown: '未知来源' };
const SOURCE_ORDER: SourceKind[] = ['ai', 'mixed', 'human', 'unknown'];

type Basis = Op['basis'];
const BASIS_LABEL: Record<Exclude<Basis, 'recorded'>, string> = { anchored: '锚定', inferred: '推断' };

const REQ_STATUS: Record<RequirementStatus, { icon: string; label: string }> = {
  covered: { icon: '✓', label: '已覆盖' },
  partial: { icon: '◐', label: '部分覆盖' },
  missing: { icon: '✗', label: '未处理' },
  unclear: { icon: '?', label: '不确定' },
  changed: { icon: '•', label: '有改动（未做语义核对）' },
  'no-change': { icon: '○', label: '无代码改动' },
};

const VERDICT: Record<ClaimVerdict, string> = { verified: '已验证', unverified: '未验证', contradicted: '矛盾', na: '不适用' };
const CLAIM_KIND: Record<ClaimKind, string> = { test: '测试', build: '构建', lint: '代码检查', typecheck: '类型检查', behavior: '行为', other: '其他' };
const EV_KIND: Record<EvidenceKind, string> = { test: '测试', build: '构建', lint: '代码检查', typecheck: '类型检查', run: '运行', git: 'git', other: '命令' };
const OP_STATUS: Record<OpStatus, string> = { kept: '保留', partial: '部分保留', superseded: '被覆盖', unapplied: '未能还原', outside: '仓库外' };
const RISK_LEVEL: Record<RiskLevel, string> = { high: '高', medium: '中', low: '低' };
const RISK_ORDER: Record<RiskLevel, number> = { high: 0, medium: 1, low: 2 };
const FILE_MARK: Record<FileChange['status'], string> = { added: 'A', modified: 'M', deleted: 'D' };
const UNIT_KIND: Record<UnitKind, string> = {
  function: '函数',
  class: '类型',
  variable: '变量',
  imports: '引入',
  handler: '事件',
  style: '样式',
  markup: '结构',
  script: '脚本',
  doc: '文档',
  config: '配置',
  block: '片段',
};
/** Out / in phrasing per link kind: "调用 → X", "被 X 调用". */
const LINK_WORDS: Record<LinkKind, { out: string; in: string; name: string }> = {
  calls: { out: '调用', in: '被 {x} 调用', name: '调用' },
  uses: { out: '用到', in: '被 {x} 用到', name: '使用' },
  styles: { out: '样式作用于', in: '样式来自 {x}', name: '样式' },
  queries: { out: '查找', in: '被 {x} 查找', name: '查找元素' },
  imports: { out: '引入', in: '被 {x} 引入', name: '引入 / 链接' },
  related: { out: '关联', in: '关联 {x}', name: 'AI 指出的关系' },
};
const LINK_KINDS: LinkKind[] = ['calls', 'uses', 'styles', 'queries', 'imports', 'related'];
/** Hunks longer than this show their units' code collapsed. */
const LONG_HUNK = 80;
/** Lines shown before "展开全部" in a plain long hunk. */
const PREVIEW_LINES = 40;

type Zoom = 1 | 2 | 3;
type View = 'doc' | 'graph';
type EditorScheme = 'vscode' | 'cursor' | 'idea' | 'none';
interface Prefs {
  zoom: Zoom;
  editor: EditorScheme;
  colorBy: 'turn' | 'source';
  /** Graph view layout: the mind map (default) or the relation network. */
  graphLayout: 'mind' | 'net';
}
interface CommentEntry {
  key: string;
  hunkId: string;
  file: string;
  line: number | null;
  lineLabel: string;
  text: string;
  updatedAt: string;
  /** Set for comments on a whole unit. */
  unitId?: string;
}
interface Saved {
  comments: Record<string, CommentEntry>;
  note: string;
}

let story!: Story;
let turnById = new Map<string, Turn>();
let opById = new Map<string, Op>();
let hunkById = new Map<string, Hunk>();
let groupById = new Map<string, IntentGroup>();
let evById = new Map<string, Evidence>();
let claimById = new Map<string, Claim>();
let attemptById = new Map<string, Attempt>();
let fileByPath = new Map<string, FileChange>();
let groupByTurn = new Map<string, IntentGroup>();
let sessionIndex = new Map<string, number>();
let unitById = new Map<string, Unit>();
let turnOrder = new Map<string, number>();
/** Links by node key (`u:<id>` / `f:<path>`). */
let linksOut = new Map<string, Link[]>();
let linksIn = new Map<string, Link[]>();

const PREFS_KEY = 'sp:prefs';
let prefs: Prefs = { zoom: 2, editor: 'vscode', colorBy: 'turn', graphLayout: 'mind' };
let storeKey = '';
let saved: Saved = { comments: {}, note: '' };
let view: View = 'doc';
let docScrollY = 0;

let feedbackCountEl: HTMLElement | null = null;
let drawerEl: HTMLElement | null = null;
let backdropEl: HTMLElement | null = null;
/** The topbar's 脑图 / 代码改动 switch (session pages with a map). */
let viewButtons: HTMLButtonElement[] = [];

function index<T extends { id: string }>(xs: readonly T[] | undefined): Map<string, T> {
  return new Map((xs ?? []).map((x) => [x.id, x]));
}

function nodeKey(ref: NodeRef): string {
  return ref.type === 'unit' ? `u:${ref.id}` : `f:${ref.id}`;
}

/** Fills defaults so older or partial stories render (every hunk gets ≥ 1 unit). */
function normalizeStory(st: Story): void {
  st.hunks = st.hunks ?? [];
  st.files = st.files ?? [];
  st.units = st.units ?? [];
  st.links = st.links ?? [];
  st.tour = st.tour ?? [];
  st.insights = st.insights ?? [];
  st.live = st.live ?? null;
  st.requirements = st.requirements ?? [];
  st.risks = st.risks ?? [];
  st.groups = st.groups ?? [];
  st.evidence = st.evidence ?? [];
  st.llm = st.llm ?? { status: 'off', provider: null, model: null, error: null, progress: null };
  for (const r of st.requirements) r.unitIds = r.unitIds ?? [];
  for (const e of st.evidence) e.files = e.files ?? [];
  const known = new Set(st.units.map((u) => u.id));
  for (const hk of st.hunks) {
    hk.unitIds = (hk.unitIds ?? []).filter((id) => known.has(id));
    if (!hk.unitIds.length) {
      const u = synthUnit(hk);
      st.units.push(u);
      known.add(u.id);
      hk.unitIds = [u.id];
    }
  }
  const byFile = new Map<string, string[]>();
  for (const hk of st.hunks) for (const id of hk.unitIds) (byFile.get(hk.file) ?? byFile.set(hk.file, []).get(hk.file)!).push(id);
  for (const f of st.files) {
    f.explain = f.explain ?? null;
    f.unitIds = (f.unitIds ?? []).filter((id) => known.has(id));
    if (!f.unitIds.length) f.unitIds = byFile.get(f.path) ?? [];
  }
}

function synthUnit(hk: Hunk): Unit {
  let added = 0;
  let removed = 0;
  let from: number | null = null;
  let to: number | null = null;
  for (const ln of hk.lines) {
    if (ln.kind === 'add') added++;
    if (ln.kind === 'del') removed++;
    if (ln.newNo !== null) {
      from ??= ln.newNo;
      to = ln.newNo;
    }
  }
  return {
    id: `_u-${hk.id}`,
    file: hk.file,
    hunkId: hk.id,
    kind: 'block',
    name: from !== null ? `第 ${from}–${to} 行` : '删除的行',
    section: null,
    lineStart: 0,
    lineEnd: hk.lines.length,
    newFrom: from,
    newTo: to,
    linesAdded: added,
    linesRemoved: removed,
    turnId: hk.primaryTurnId,
    source: hk.source,
    defines: [],
    explain: null,
  };
}

function rebuildIndexes(): void {
  normalizeStory(story);
  turnById = index(story.turns);
  opById = index(story.ops);
  hunkById = index(story.hunks);
  groupById = index(story.groups);
  evById = index(story.evidence);
  claimById = index(story.claims);
  attemptById = index(story.attempts);
  unitById = index(story.units);
  fileByPath = new Map((story.files ?? []).map((f) => [f.path, f]));
  groupByTurn = new Map();
  for (const g of story.groups ?? []) if (g.turnId && !groupByTurn.has(g.turnId)) groupByTurn.set(g.turnId, g);
  sessionIndex = new Map((story.sessions ?? []).map((s, i) => [s.id, i]));
  turnOrder = new Map((story.turns ?? []).map((t, i) => [t.id, i]));
  linksOut = new Map();
  linksIn = new Map();
  for (const l of story.links) {
    const a = nodeKey(l.from);
    const b = nodeKey(l.to);
    if (a === b) continue;
    (linksOut.get(a) ?? linksOut.set(a, []).get(a)!).push(l);
    (linksIn.get(b) ?? linksIn.set(b, []).get(b)!).push(l);
  }
}

function initReview(st: Story): void {
  story = st;
  rebuildIndexes();
  prefs = loadPrefs();
  storeKey = `sp:review:${story.repo.root}:${story.sessions.map((s) => s.id).join(',')}`;
  saved = loadSaved();
}

// ---------------------------------------------------------------------------
// Persistence (localStorage works for file:// pages in Chrome too)

function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>;
    const zoom: Zoom = p.zoom === 1 || p.zoom === 3 ? p.zoom : 2;
    const editor: EditorScheme = p.editor === 'cursor' || p.editor === 'idea' || p.editor === 'none' ? p.editor : 'vscode';
    return { zoom, editor, colorBy: p.colorBy === 'source' ? 'source' : 'turn', graphLayout: p.graphLayout === 'net' ? 'net' : 'mind' };
  } catch {
    return { zoom: 2, editor: 'vscode', colorBy: 'turn', graphLayout: 'mind' };
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: keep in memory */
  }
}

function loadSaved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(storeKey) ?? 'null') as Saved | null;
    if (s && typeof s === 'object' && s.comments) return { comments: s.comments, note: s.note ?? '' };
  } catch {
    /* ignore */
  }
  return { comments: {}, note: '' };
}

let saveTimer: number | undefined;
function persist(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(storeKey, JSON.stringify(saved));
    } catch {
      toast('浏览器不允许保存评论，刷新后会丢失', 'warn');
    }
  }, 250);
}

// ---------------------------------------------------------------------------
// Story helpers

function turnLabel(t: Turn | undefined): string {
  if (!t) return '会话外';
  const n = `第 ${t.index} 轮`;
  if ((story.sessions?.length ?? 0) <= 1) return n;
  return `会话 ${(sessionIndex.get(t.sessionId) ?? 0) + 1} · ${n}`;
}

function groupTitle(g: IntentGroup): string {
  return g.turnId === null ? g.title || '会话外改动' : g.title;
}

function unitTitle(u: Unit): string {
  return u.explain?.title || u.name;
}

/** Name used in relation chips: the code name, unless it is just a line range. */
function unitRefName(u: Unit): string {
  return u.kind === 'block' && u.explain ? u.explain.title : u.name;
}

function unitRange(u: Unit): string {
  if (u.newFrom === null) return '仅删除';
  return u.newTo !== null && u.newTo !== u.newFrom ? `${u.newFrom}–${u.newTo}` : String(u.newFrom);
}

function refName(ref: NodeRef): string {
  if (ref.type === 'unit') {
    const u = unitById.get(ref.id);
    return u ? unitRefName(u) : ref.id;
  }
  return basename(ref.id);
}

// ---------------------------------------------------------------------------
// Small components

function aiTag(by: 'rule' | 'llm' | undefined, text = 'AI 解释'): HTMLElement | null {
  return by === 'llm' ? h('span', { class: 'tag-ai', title: '由模型生成的解释，没有经过规则核验' }, text) : null;
}

function dot(source: SourceKind | null): HTMLElement {
  return h('i', { class: `dot src-${source ?? 'none'}`, 'aria-hidden': 'true' });
}

function sourceBadge(source: SourceKind): HTMLElement {
  return h('span', { class: `src-badge src-${source}`, title: '这些行的来源' }, dot(source), SOURCE_LABEL[source]);
}

function diffStat(added: number, removed: number): HTMLElement {
  return h('span', { class: 'stat' }, h('span', { class: 'plus' }, `+${added}`), h('span', { class: 'minus' }, `−${removed}`));
}

function chip(text: Child, cls = ''): HTMLElement {
  return h('span', { class: `chip ${cls}` }, text);
}

function turnChip(turnId: string | null): HTMLElement | null {
  if (!turnId) return chip('会话外', 'chip-muted');
  const t = turnById.get(turnId);
  if (!t) return null;
  return h(
    'button',
    {
      class: 'chip chip-turn',
      title: `${turnLabel(t)}请求：${truncate(t.prompt, 160)}`,
      onClick: (e: Event) => {
        e.stopPropagation();
        revealTurn(t.id);
      },
    },
    turnLabel(t),
  );
}

function fileChip(path: string): HTMLElement {
  const f = fileByPath.get(path);
  return h(
    'button',
    {
      class: 'chip chip-file mono',
      title: f?.explain ? `${path}\n${f.explain.role}` : path,
      onClick: (e: Event) => {
        e.stopPropagation();
        revealFile(path);
      },
    },
    basename(path),
  );
}

function evState(ev: Evidence): 'ok' | 'fail' | 'unk' {
  return ev.ok === true ? 'ok' : ev.ok === false ? 'fail' : 'unk';
}

function evIcon(ev: Evidence): string {
  const st = evState(ev);
  return st === 'ok' ? '✓' : st === 'fail' ? '✗' : '?';
}

const evChipIdsUsed = new Set<string>();
/** DOM id for the first chip of an evidence item shown under a claim (ids must stay unique). */
function claimEvidenceId(evId: string): string | undefined {
  if (evChipIdsUsed.has(evId)) return undefined;
  evChipIdsUsed.add(evId);
  return `evc-${evId}`;
}

function evidenceChip(id: string): HTMLElement | null {
  const ev = evById.get(id);
  if (!ev) return null;
  const st = evState(ev);
  const result = st === 'ok' ? '成功（退出码 0）' : st === 'fail' ? '失败' : '未知（可能被中断）';
  return h(
    'details',
    { class: `ev ev-${st}`, id: claimEvidenceId(ev.id), dataset: { ev: ev.id } },
    h(
      'summary',
      null,
      h('span', { class: `pill ev-pill-${st}` }, `${evIcon(ev)} ${EV_KIND[ev.kind]}`),
      h('code', { class: 'ev-cmd', title: ev.command }, ev.command),
      ev.afterLastEdit ? null : h('span', { class: 'pill pill-warn', title: '这条命令之后代码又被修改过' }, '在最后一次修改之前运行'),
      h('span', { class: 'muted small' }, fmtTime(ev.timestamp, 'time')),
    ),
    h(
      'div',
      { class: 'ev-body' },
      h('div', { class: 'small' }, `${turnLabel(turnById.get(ev.turnId))} · 结果：${result}`, ev.description ? ` · ${ev.description}` : ''),
      ev.files.length ? h('div', { class: 'chips ev-files' }, h('span', { class: 'muted small' }, '涉及'), ev.files.filter((f) => fileByPath.has(f)).map(fileChip)) : null,
      ev.outputTail ? h('pre', { class: 'output' }, ev.outputTail) : h('div', { class: 'muted small' }, '没有输出。'),
    ),
  );
}

/** Older stories may lack `basis`; treat them as recorded. */
function basisOf(op: Op | undefined): Basis {
  return op?.basis ?? 'recorded';
}

function basisTip(op: Op): string {
  if (basisOf(op) === 'anchored') return '记录无法逐步重放，按最终文件中原样出现的内容归因';
  if (basisOf(op) === 'inferred') return `没有逐行记录，按写入该文件的命令归因：${truncate(op.command ?? op.tool, 80)}`;
  return '';
}

function basisBadge(op: Op | undefined): HTMLElement | null {
  const b = basisOf(op);
  if (!op || b === 'recorded') return null;
  return h('span', { class: `basis basis-${b}`, title: basisTip(op) }, BASIS_LABEL[b]);
}

/** One badge per non-recorded basis present in lines[from, to), with the line count. */
function basisBadges(lines: DiffLine[], from = 0, to = lines.length): HTMLElement[] {
  const byBasis = new Map<Basis, { op: Op; n: number }>();
  for (let i = from; i < to; i++) {
    const ln = lines[i];
    if (!ln || ln.kind === 'ctx' || !ln.opId) continue;
    const op = opById.get(ln.opId);
    const b = basisOf(op);
    if (!op || b === 'recorded') continue;
    const cur = byBasis.get(b);
    if (cur) cur.n++;
    else byBasis.set(b, { op, n: 1 });
  }
  return [...byBasis.entries()].map(([b, { op, n }]) => h('span', { class: `basis basis-${b}`, title: basisTip(op) }, `${BASIS_LABEL[b as 'anchored' | 'inferred']} ${n} 行`));
}

function opTitle(op: Op): string {
  const parts = [`${op.tool} ${op.file}`, `新增 ${op.linesAdded} 行 · 删除 ${op.linesRemoved} 行 · 最终保留 ${op.linesSurviving} 行`];
  if (basisOf(op) !== 'recorded') parts.push(`归因方式：${basisTip(op)}`);
  if (op.supersededBy.length) {
    const by = op.supersededBy.map((id) => turnLabel(turnById.get(opById.get(id)?.turnId ?? ''))).filter((v, i, a) => a.indexOf(v) === i);
    parts.push(`后来被${by.join('、')}的修改覆盖`);
  }
  if (op.userModified) parts.push('你在接受前修改过 agent 的提议');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Top bar

let llmSlot: HTMLElement | null = null;
let progressBar: HTMLElement | null = null;

function renderTopbar(hasMap: boolean): HTMLElement {
  const p = story.product;
  const repo = story.repo;
  const sessions = story.sessions ?? [];

  let sessionsEl: HTMLElement;
  if (sessions.length === 0) {
    sessionsEl = h('span', { class: 'tb-sessions muted' }, '没有找到会话记录');
  } else if (sessions.length === 1) {
    const ss = sessions[0]!;
    sessionsEl = h(
      'span',
      { class: 'tb-sessions', title: `${ss.agentLabel} 会话 ${ss.id}\n${ss.transcriptPath}` },
      h('span', { class: 'agent' }, ss.agentLabel),
      h('span', { class: 'tb-title' }, ss.title ?? ss.id.slice(0, 8)),
      h('span', { class: 'muted' }, fmtRange(ss.startedAt, ss.endedAt)),
    );
  } else {
    sessionsEl = h(
      'span',
      { class: 'tb-sessions', title: sessions.map((ss) => `${ss.agentLabel} · ${ss.title ?? ss.id} · ${fmtRange(ss.startedAt, ss.endedAt)}`).join('\n') },
      h('span', { class: 'agent' }, `${sessions.length} 个会话`),
      h('span', { class: 'muted' }, fmtRange(sessions[0]!.startedAt, sessions[sessions.length - 1]!.endedAt)),
    );
  }

  viewButtons = hasMap
    ? [
        h('button', { class: 'zbtn', dataset: { v: 'graph' }, title: '工作脑图：输入、成果和关键步骤（g）', onClick: () => setView('graph') }, '脑图'),
        h('button', { class: 'zbtn', dataset: { v: 'doc' }, title: '逐行看代码改动和 AI 批注（c）', onClick: () => setView('doc') }, '代码改动', h('span', { class: 'zcount' }, String(story.summary.files))),
      ]
    : [];
  const views = hasMap ? h('div', { class: 'zoom', role: 'group', 'aria-label': '视图' }, viewButtons) : null;

  const editor = h(
    'select',
    {
      class: 'sel sel-editor',
      title: '点「打开」时使用的编辑器',
      onChange: (e: Event) => {
        prefs.editor = (e.target as HTMLSelectElement).value as EditorScheme;
        savePrefs();
        refreshEditorLinks();
      },
    },
    ...(
      [
        ['vscode', 'VS Code'],
        ['cursor', 'Cursor'],
        ['idea', 'JetBrains'],
        ['none', '不显示打开链接'],
      ] as const
    ).map(([v, label]) => h('option', { value: v, selected: prefs.editor === v }, label)),
  );

  feedbackCountEl = h('span', { class: 'badge-count' });
  const feedbackBtn = h('button', { class: 'btn btn-primary', onClick: openDrawer, title: '汇总评论，发回 agent（F）' }, '反馈给 agent', feedbackCountEl);
  llmSlot = h('span', { class: 'llm-slot' });
  progressBar = h('i');
  refreshLlmBadge();

  const home = story.live && isHttp() ? new URL('../../', story.live.url).href : undefined;
  return h(
    'header',
    { class: 'topbar' },
    brand(p, home),
    h('div', { class: 'tb-repo' }, h('strong', null, repo.name), repo.branch ? h('span', { class: 'muted' }, repo.branch) : null),
    sessionsEl,
    llmSlot,
    h('span', { class: 'grow' }),
    views,
    story.shared ? null : editor,
    h('button', { class: 'btn btn-ghost btn-icon', onClick: toggleHelp, title: '快捷键（?）', 'aria-label': '快捷键' }, '?'),
    feedbackBtn,
    h('div', { class: 'tb-progress', 'aria-hidden': 'true' }, progressBar),
  );
}

function llmBadge(): HTMLElement {
  const l = story.llm;
  const who = [l.provider, l.model].filter(Boolean).join(' · ');
  const prog = l.progress;
  switch (l.status) {
    case 'running': {
      const txt = prog ? `AI 解读中 ${prog.done}/${prog.total}` : 'AI 解读中';
      const bar = h('span', { class: 'llm-bar' }, h('i', { style: `width:${prog && prog.total ? pct(prog.done, prog.total) : 8}%` }));
      return h('span', { class: 'llm llm-run', title: `${who ? `${who}\n` : ''}模型正在后台逐段解读，页面会自动更新` }, h('i', { class: 'live-dot' }), txt, bar);
    }
    case 'ok':
      return h('span', { class: 'llm llm-ok', title: '标有「AI」的内容由这个模型生成' }, `模型解释：${who || '已开启'}`);
    case 'cached':
      return h('span', { class: 'llm llm-ok', title: '使用了上次生成的解释（输入没有变化）' }, `模型解释：${who || '已开启'}（缓存）`);
    case 'partial':
      return h('span', { class: 'llm llm-warn', title: l.error ?? '部分批次失败' }, `模型解释：部分完成${prog ? ` ${prog.done}/${prog.total}` : ''}`);
    case 'error':
      return h('span', { class: 'llm llm-error', title: l.error ?? '' }, `模型解释失败${who ? `（${who}）` : ''}`);
    default:
      return h('span', { class: 'llm llm-off', title: '只展示记录中的事实和规则推导的结果' }, '模型解释：未开启');
  }
}

function refreshLlmBadge(): void {
  llmSlot?.replaceChildren(llmBadge());
  const prog = story.llm.progress;
  const running = story.llm.status === 'running';
  if (progressBar) {
    progressBar.parentElement?.classList.toggle('on', running);
    progressBar.style.width = running && prog && prog.total ? `${pct(prog.done, prog.total)}%` : running ? '6%' : '100%';
  }
}

// ---------------------------------------------------------------------------
// Side navigation


// ---------------------------------------------------------------------------
// Overview

/** Top of the code changes: what changed, against what, and where each line came from. */
function renderCodeHead(): HTMLElement {
  const sm = story.summary;
  const base = story.repo.base;
  return h(
    'section',
    { id: 'code-head', class: 'section code-head' },
    h(
      'div',
      { class: 'ch-row' },
      ts ? h('button', { class: 'btn ch-back', title: '回到工作脑图（g 或 Esc）', onClick: () => setView('graph') }, '← 脑图') : null,
      h('h1', { class: 'ch-title' }, '代码改动'),
      h(
        'div',
        { class: 'chips stats' },
        chip(`${sm.files} 个文件`),
        chip(diffStat(sm.linesAdded, sm.linesRemoved)),
        chip(`${story.units.length} 个构件`),
        sm.commandsFailed ? chip([`${sm.commands} 条命令`, h('span', { class: 'minus' }, ` · ${sm.commandsFailed} 条失败`)]) : null,
      ),
    ),
    (story.sessions?.length ?? 0) === 0
      ? h('div', { class: 'banner' }, h('strong', null, '没有找到这个仓库对应的 agent 会话记录。'), ' 改动无法归因到具体请求，下面全部列为「会话外改动」。')
      : null,
    h(
      'p',
      { class: 'muted small ch-note' },
      `对比 ${base.label}${base.sha ? `（${base.sha.slice(0, 7)}）` : ''}。按你的每次请求分组；每段代码带 AI 批注，左边的色条标出它来自哪一轮、哪次工具调用。点行号可以评论这一行，评论会汇总到「反馈给 agent」。`,
    ),
    renderSourceBar(),
  );
}

/** Changed lines credited to AI only through an inferred (command-level) op. */
function countInferredAiLines(): number {
  let n = 0;
  for (const hk of story.hunks) {
    for (const ln of hk.lines) {
      if (ln.kind !== 'ctx' && ln.source === 'ai' && ln.opId && basisOf(opById.get(ln.opId)) === 'inferred') n++;
    }
  }
  return n;
}

let inferredCache: number | null = null;

function renderSourceBar(): HTMLElement {
  const src = story.summary.lineSources;
  inferredCache ??= countInferredAiLines();
  const inferred = Math.min(inferredCache, src.ai ?? 0);
  const segs: { cls: string; label: string; n: number; tip?: string }[] = [
    { cls: 'src-ai', label: inferred ? 'AI（有记录）' : 'AI', n: (src.ai ?? 0) - inferred },
    ...(inferred ? [{ cls: 'src-ai-inferred', label: 'AI（推断）', n: inferred, tip: '没有逐行记录，按 agent 运行的写文件命令归因' }] : []),
    ...SOURCE_ORDER.filter((k) => k !== 'ai').map((k) => ({ cls: `src-${k}`, label: SOURCE_LABEL[k], n: src[k] ?? 0 })),
  ];
  const total = segs.reduce((n, sg) => n + sg.n, 0);
  const bar = h('div', { class: 'srcbar', role: 'img', 'aria-label': segs.map((sg) => `${sg.label} ${sg.n} 行`).join('，') });
  if (total === 0) bar.appendChild(h('span', { class: 'seg seg-empty' }));
  for (const sg of segs) {
    if (sg.n <= 0) continue;
    bar.appendChild(h('span', { class: `seg ${sg.cls}`, style: `flex-grow:${sg.n}`, title: `${sg.label}：${sg.n} 行（${pct(sg.n, total)}%）${sg.tip ? `\n${sg.tip}` : ''}` }));
  }
  return h(
    'div',
    { class: 'srcbox' },
    h('div', { class: 'srcbox-title' }, '改动行的来源', h('span', { class: 'muted small' }, `共 ${total} 行（新增 + 删除）`)),
    bar,
    h(
      'div',
      { class: 'legend' },
      segs.map((sg) => h('span', { class: 'lg', title: sg.tip }, h('i', { class: `dot ${sg.cls}`, 'aria-hidden': 'true' }), `${sg.label} ${sg.n} 行`, total ? h('span', { class: 'muted' }, ` ${pct(sg.n, total)}%`) : null)),
    ),
  );
}

/** Where clicking a risk should take the reader: prefer places visible at zoom 2, fall back to the process view. */
function riskTarget(r: Risk, evInGroups: Set<string>): string | null {
  const R = r.refs ?? {};
  const ev = R.evidenceIds?.[0];
  if (R.unitIds?.[0] && unitById.has(R.unitIds[0])) return `unit-${R.unitIds[0]}`;
  if (R.hunkIds?.[0] && hunkById.has(R.hunkIds[0])) return `hunk-${R.hunkIds[0]}`;
  if (R.claimIds?.[0] && claimById.has(R.claimIds[0])) return `claim-${R.claimIds[0]}`;
  if (ev && evInGroups.has(ev)) return `evc-${ev}`;
  if (R.groupIds?.[0] && groupById.has(R.groupIds[0])) return `grp-${R.groupIds[0]}`;
  if (ev && evById.has(ev)) return `ev-${ev}`;
  if (R.turnIds?.[0]) {
    const g = groupByTurn.get(R.turnIds[0]);
    return g ? `grp-${g.id}` : `turn-${R.turnIds[0]}`;
  }
  if (R.files?.[0]) {
    const hid = fileByPath.get(R.files[0])?.hunkIds[0];
    return hid ? `hunk-${hid}` : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Groups

interface GroupView {
  el: HTMLElement;
  head: HTMLElement;
  expl: HTMLElement;
  claims: HTMLElement;
}
const groupViews = new Map<string, GroupView>();
let groupsSectionEl: HTMLElement | null = null;

function renderGroups(): HTMLElement {
  const groups = story.groups ?? [];
  groupViews.clear();
  unitViews.clear();
  hunkCommentBoxes.clear();
  hunkWraps.clear();
  fileStrips.clear();
  hunkCodeToggles.clear();
  const sec = h(
    'section',
    { id: 'groups', class: 'section' },
    h('h2', null, '改动', h('span', { class: 'count' }, `${groups.length} 组`), h('span', { class: 'muted small' }, '按请求分组，每段代码拆成有名字的构件；左侧色条表示这一行的来源')),
  );
  if (!(story.files ?? []).length || !groups.length) {
    sec.appendChild(h('div', { class: 'empty-state' }, h('div', { class: 'empty-title' }, '没有发现改动'), h('div', { class: 'muted' }, `基准 ${story.repo.base.label} 和当前工作区的内容一致。`)));
  } else {
    evChipIdsUsed.clear();
    groups.forEach((g, i) => sec.appendChild(renderGroup(g, i)));
  }
  if (groupsSectionEl) groupsSectionEl.replaceWith(sec);
  groupsSectionEl = sec;
  return sec;
}

function renderGroup(g: IntentGroup, i: number): HTMLElement {
  const card = h('article', { class: `grp src-${g.source}${g.turnId === null ? ' grp-unattributed' : ''}`, id: `grp-${g.id}`, dataset: { idx: String(i) } });
  const head = h('header', {
    class: 'grp-head',
    onClick: () => {
      if (prefs.zoom === 1) {
        setZoom(2);
        reveal(card.id);
      }
    },
  });
  const expl = h('div', { class: 'grp-expl-slot' });
  const claims = h('div', { class: 'grp-claims-slot' });
  const gv: GroupView = { el: card, head, expl, claims };
  groupViews.set(g.id, gv);
  fillGroup(gv, g);

  const turn = g.turnId ? turnById.get(g.turnId) : undefined;
  const body = h('div', { class: 'grp-body' }, expl);
  if (turn) body.appendChild(renderTurnQuote(g, turn));
  body.appendChild(renderGroupFiles(g));
  body.appendChild(claims);
  const attempts = renderAttempts(g.attemptIds);
  if (attempts) body.appendChild(attempts);
  if (turn) body.appendChild(h('div', { class: 'grp-process zoom-3-only' }, h('div', { class: 'sub-title' }, `${turnLabel(turn)}里 agent 做了什么`), renderSteps(turn, false)));
  const hunks = g.hunkIds.map((id) => hunkById.get(id)).filter(isDefined);
  const seenFiles = new Set<string>();
  if (hunks.length)
    body.appendChild(
      h(
        'div',
        { class: 'hunks' },
        hunks.map((hk) => {
          const first = !seenFiles.has(hk.file);
          seenFiles.add(hk.file);
          return renderHunk(hk, first);
        }),
      ),
    );
  else body.appendChild(h('p', { class: 'muted small' }, '这一组的改动都并入了其他组的代码块。'));
  card.append(head, body);
  return card;
}

/** (Re)fills the parts of a group that live updates may change. */
function fillGroup(gv: GroupView, g: IntentGroup): void {
  const turn = g.turnId ? turnById.get(g.turnId) : undefined;
  const claims = g.claimIds.map((id) => claimById.get(id)).filter(isDefined);
  fill(gv.head,
    h('div', { class: 'grp-title-row' }, dot(g.source), h('h3', { class: 'grp-title', title: groupTitle(g) }, groupTitle(g)), aiTag(g.by)),
    h(
      'div',
      { class: 'grp-meta' },
      turn
        ? h(
            'button',
            {
              class: 'chip chip-turn',
              title: `展开${turnLabel(turn)}的请求和 agent 回复`,
              onClick: (e: Event) => {
                e.stopPropagation();
                if (prefs.zoom === 1) setZoom(2);
                const d = document.getElementById(`tq-${g.id}`);
                if (d instanceof HTMLDetailsElement) {
                  d.open = !d.open || prefs.zoom === 1;
                  if (d.open) reveal(d.id);
                }
              },
            },
            `来自${turnLabel(turn)}请求`,
          )
        : chip('没有对应的请求', 'chip-muted'),
      chip(`${g.files.length} 个文件`),
      diffStat(g.linesAdded, g.linesRemoved),
      sourceBadge(g.source),
      claims.length ? claimsMini(claims) : null,
      g.attemptIds.length ? chip(`弯路 ${g.attemptIds.length} 处`, 'chip-attempt') : null,
    ),
  );
  fill(gv.expl,
    g.explanation ? h('p', { class: 'grp-expl' }, g.explanation, ' ', aiTag(g.by)) : null,
    g.turnId === null ? h('p', { class: 'grp-expl muted' }, '这些改动在会话记录里找不到来源：可能是你手动改的，也可能来自其他工具或其他会话。') : null,
  );
  gv.claims.replaceChildren(claims.length ? renderClaims(claims) : '');
}

function claimsMini(claims: Claim[]): HTMLElement {
  const count = (v: ClaimVerdict): number => claims.filter((c) => c.verdict === v).length;
  const parts: HTMLElement[] = [];
  if (count('verified')) parts.push(h('span', { class: 'v-verified-text' }, `✓${count('verified')}`));
  if (count('unverified')) parts.push(h('span', { class: 'v-unverified-text' }, `?${count('unverified')}`));
  if (count('contradicted')) parts.push(h('span', { class: 'v-contradicted-text' }, `✗${count('contradicted')}`));
  if (count('na')) parts.push(h('span', { class: 'muted' }, `–${count('na')}`));
  return h('span', { class: 'chip', title: 'agent 说法的核验结果：已验证 / 未验证 / 矛盾' }, '说法 ', parts);
}

function renderTurnQuote(g: IntentGroup, turn: Turn): HTMLElement {
  return h(
    'details',
    { class: 'turn-quote', id: `tq-${g.id}` },
    h('summary', null, h('span', { class: 'tq-label' }, '你的请求'), h('span', { class: 'tq-preview' }, truncate(cleanPrompt(turn.prompt), 80)), h('span', { class: 'muted small' }, fmtTime(turn.timestamp))),
    h('div', { class: 'tq-body' }, h('div', { class: 'sub-title' }, '你的请求'), h('blockquote', { class: 'prompt' }, cleanPrompt(turn.prompt))),
    turn.reply ? h('div', { class: 'tq-body' }, h('div', { class: 'sub-title' }, 'agent 的回复'), h('div', { class: 'reply-text' }, turn.reply)) : null,
  );
}

function renderGroupFiles(g: IntentGroup): HTMLElement {
  const hunksOfGroup = g.hunkIds.map((id) => hunkById.get(id)).filter(isDefined);
  return h(
    'ul',
    { class: 'grp-files' },
    g.files.map((path) => {
      const f = fileByPath.get(path);
      const inGroup = hunksOfGroup.filter((hk) => hk.file === path);
      const added = inGroup.reduce((n, hk) => n + hk.lines.filter((l) => l.kind === 'add').length, 0);
      const removed = inGroup.reduce((n, hk) => n + hk.lines.filter((l) => l.kind === 'del').length, 0);
      const units = inGroup.reduce((n, hk) => n + hk.unitIds.length, 0);
      const first = inGroup[0];
      return h(
        'li',
        null,
        f ? h('span', { class: `fmark fm-${f.status}`, title: f.status }, FILE_MARK[f.status]) : null,
        h(
          'button',
          {
            class: 'linklike mono',
            disabled: !first,
            onClick: () => {
              if (first) reveal(`hunk-${first.id}`);
            },
          },
          path,
        ),
        diffStat(added, removed),
        units > 1 ? h('span', { class: 'muted small' }, `${units} 个构件`) : null,
        f?.explain ? h('span', { class: 'gf-role', title: f.explain.summary }, f.explain.role) : null,
        f?.binary ? chip('二进制文件', 'chip-muted') : null,
      );
    }),
  );
}

function renderClaims(claims: Claim[]): HTMLElement {
  return h(
    'div',
    { class: 'claims' },
    h('div', { class: 'sub-title' }, 'agent 的说法', h('span', { class: 'muted small' }, '与运行记录逐条核对')),
    claims.map((c) =>
      h(
        'div',
        { class: `claim v-${c.verdict}`, id: `claim-${c.id}` },
        h('span', { class: 'verdict' }, VERDICT[c.verdict]),
        h(
          'div',
          { class: 'claim-main' },
          h('div', { class: 'claim-text' }, h('q', null, c.text), h('span', { class: 'claim-kind' }, CLAIM_KIND[c.kind] ?? c.kind), aiTag(c.by)),
          h('div', { class: 'claim-reason' }, c.reason),
          c.evidenceIds.length ? h('div', { class: 'evs' }, c.evidenceIds.map(evidenceChip)) : null,
        ),
      ),
    ),
  );
}

function renderAttempts(ids: string[]): HTMLElement | null {
  const atts = ids.map((id) => attemptById.get(id)).filter(isDefined);
  if (!atts.length) return null;
  return h(
    'details',
    { class: 'attempts' },
    h('summary', null, h('span', { class: 'chip chip-attempt' }, `弯路 ${atts.length} 处`), h('span', { class: 'muted small' }, '这些改动后来被覆盖或撤回了，没有留在最终代码里')),
    atts.map((a) =>
      h(
        'div',
        { class: 'attempt', id: `att-${a.id}` },
        h(
          'div',
          { class: 'attempt-head' },
          h('span', { class: `tool tool-${a.tool.toLowerCase()}` }, a.tool),
          h('code', null, a.file),
          diffStat(a.linesAdded, a.linesRemoved),
          a.supersededByTurnIds.length ? h('span', { class: 'muted small' }, `被${a.supersededByTurnIds.map((t) => turnLabel(turnById.get(t))).join('、')}覆盖`) : null,
        ),
        a.note ? h('div', { class: 'attempt-note' }, a.note) : null,
        a.preview.length ? h('pre', { class: 'attempt-preview' }, a.preview.join('\n')) : null,
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Hunks and units

interface UnitView {
  id: string;
  hk: Hunk;
  el: HTMLElement;
  head: HTMLElement;
  rel: HTMLElement;
  note: HTMLElement;
  code: HTMLElement;
  cmts: HTMLElement;
  /** closed: header only; preview: first lines + "展开全部"; open: all lines. */
  state: 'closed' | 'preview' | 'open';
  tbody: HTMLElement | null;
  more: HTMLElement | null;
  rendered: number;
}

const unitViews = new Map<string, UnitView>();
const hunkCommentBoxes = new Map<string, HTMLElement>();
const hunkWraps = new Map<string, HTMLElement>();
const fileStrips = new Map<string, HTMLElement[]>();
const hunkCodeToggles = new Map<string, HTMLButtonElement>();

function unitsOf(hk: Hunk): Unit[] {
  return hk.unitIds.map((id) => unitById.get(id)).filter(isDefined);
}

function unitLinks(key: string): { out: Link[]; inn: Link[] } {
  return { out: linksOut.get(key) ?? [], inn: linksIn.get(key) ?? [] };
}

/** A single unexplained, unlinked unit: render the hunk like a plain diff. */
function isPlain(hk: Hunk, u: Unit): boolean {
  if (hk.unitIds.length !== 1 || u.explain) return false;
  const { out, inn } = unitLinks(`u:${u.id}`);
  return out.length === 0 && inn.length === 0;
}

function renderHunk(hk: Hunk, firstOfFile: boolean): HTMLElement {
  const turn = hk.primaryTurnId ? turnById.get(hk.primaryTurnId) : undefined;
  const f = fileByPath.get(hk.file);
  const wrap = h('div', { class: `hunk src-${hk.source}`, id: `hunk-${hk.id}` });
  hunkWraps.set(hk.id, wrap);
  const units = unitsOf(hk);
  const long = hk.lines.length > LONG_HUNK;

  const editorLink = h('a', { class: 'editor-link', dataset: { path: hk.file, line: String(Math.max(1, hk.newStart || hk.oldStart || 1)) }, title: '在编辑器中打开' }, '打开');
  updateEditorLink(editorLink);
  const codeToggle = h('button', { class: 'btn btn-sm btn-ghost hunk-code-toggle', onClick: () => toggleFileCode(hk.file), title: '展开 / 收起这个文件所有构件的代码' }, '展开全部代码');
  hunkCodeToggles.set(hk.id, codeToggle);

  const others = hk.turnIds.filter((t) => t !== hk.primaryTurnId);
  const head = h(
    'div',
    { class: 'hunk-head' },
    f ? h('span', { class: `fmark fm-${f.status}`, title: f.status }, FILE_MARK[f.status]) : null,
    h('span', { class: 'hunk-file mono', title: hk.file }, hk.file),
    h('code', { class: 'hunk-range' }, `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`),
    turn ? turnChip(turn.id) : chip('会话外', 'chip-muted'),
    others.length ? h('span', { class: 'chip chip-muted', title: `还包含：${others.map((t) => turnLabel(turnById.get(t))).join('、')}` }, `+${others.length} 轮`) : null,
    sourceBadge(hk.source),
    basisBadges(hk.lines),
    units.length > 1 ? h('span', { class: 'chip chip-soft', title: '这段改动被拆成的构件数' }, `${units.length} 个构件`) : null,
    h('span', { class: 'grow' }),
    codeToggle,
    editorLink,
    h('button', { class: 'btn btn-sm', onClick: () => addComment(hk, null), title: '对整段代码写评论' }, '评论'),
  );
  wrap.appendChild(head);

  if (firstOfFile) {
    const strip = h('div', { class: 'file-strip' });
    (fileStrips.get(hk.file) ?? fileStrips.set(hk.file, []).get(hk.file)!).push(strip);
    fillFileStrip(strip, hk.file);
    wrap.appendChild(strip);
  }

  const list = h('div', { class: 'units' });
  let lastSection: string | null = null;
  for (const u of units) {
    if (u.section && u.section !== lastSection) list.appendChild(h('div', { class: 'unit-sec' }, h('span', null, u.section)));
    lastSection = u.section ?? lastSection;
    list.appendChild(renderUnit(hk, u, long));
  }
  wrap.appendChild(list);

  const box = h('div', { class: 'hunk-comments' });
  hunkCommentBoxes.set(hk.id, box);
  wrap.appendChild(box);
  renderHunkComments(hk);
  refreshHunkToggle(hk);
  return wrap;
}

function renderUnit(hk: Hunk, u: Unit, long: boolean): HTMLElement {
  const plain = isPlain(hk, u);
  const v: UnitView = {
    id: u.id,
    hk,
    el: h('div', { id: `unit-${u.id}`, dataset: { unit: u.id } }),
    head: h('div', { class: 'unit-head' }),
    rel: h('div', { class: 'unit-rel' }),
    note: h('aside', { class: 'unit-note' }),
    code: h('div', { class: 'unit-code', hidden: true }),
    cmts: h('div', { class: 'unit-cmts' }),
    state: !long ? 'open' : plain ? 'preview' : 'closed',
    tbody: null,
    more: null,
    rendered: 0,
  };
  unitViews.set(u.id, v);
  v.head.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button, a, .rel')) return;
    setUnitCode(v, v.state !== 'open');
  });
  v.el.append(h('div', { class: 'unit-main' }, v.head, v.rel, v.code), v.note, v.cmts);
  fillUnit(v);
  renderUnitCode(v);
  return v.el;
}

/** (Re)fills header, note and relations of a unit; keeps its code and comments. */
function fillUnit(v: UnitView): void {
  const u = unitById.get(v.id);
  if (!u) return;
  const ex = u.explain;
  const imp = ex?.importance ?? 2;
  const plain = isPlain(v.hk, u);
  v.el.className = `unit kind-${u.kind} imp-${imp}${plain ? ' plain' : ''}${ex ? ' has-note' : ''}${v.state === 'open' ? ' code-open' : ''}`;
  const total = u.lineEnd - u.lineStart;
  const editorLink = h('a', { class: 'editor-link unit-open', dataset: { path: u.file, line: String(Math.max(1, u.newFrom ?? v.hk.newStart ?? 1)) }, title: '在编辑器中打开这一段' }, '打开');
  updateEditorLink(editorLink);
  const firstOp = (() => {
    for (let i = u.lineStart; i < u.lineEnd; i++) {
      const ln = v.hk.lines[i];
      if (ln && ln.kind !== 'ctx' && ln.opId) return opById.get(ln.opId);
    }
    return undefined;
  })();
  fill(v.head,
    h('span', { class: `uk uk-${u.kind}`, title: `构件类型：${UNIT_KIND[u.kind] ?? u.kind}` }, UNIT_KIND[u.kind] ?? u.kind),
    h('span', { class: 'unit-title' }, ex ? ex.title : u.name),
    ex && ex.title !== u.name ? h('code', { class: 'unit-name' }, u.name) : null,
    imp === 3 && ex ? h('span', { class: 'core-badge', title: 'AI 判断：核心逻辑，值得细看' }, '核心') : null,
    h('span', { class: 'unit-range mono', title: u.newFrom === null ? '只删除了行' : `新文件第 ${unitRange(u)} 行` }, u.newFrom === null ? '仅删除' : `L${unitRange(u)}`),
    diffStat(u.linesAdded, u.linesRemoved),
    h('span', { class: 'unit-src', title: `来源：${SOURCE_LABEL[u.source]}${u.turnId ? ` · ${turnLabel(turnById.get(u.turnId))}` : ''}${firstOp ? ` · ${firstOp.tool}` : ''}` }, dot(u.source)),
    basisBadges(v.hk.lines, u.lineStart, u.lineEnd),
    h('span', { class: 'grow' }),
    h(
      'button',
      { class: `code-toggle${v.state === 'open' ? ' on' : ''}`, title: v.state === 'open' ? '收起代码（o）' : '展开代码（o）', onClick: () => setUnitCode(v, v.state !== 'open') },
      v.state === 'open' ? '收起' : `代码 ${total} 行`,
    ),
    editorLink,
    h('button', { class: 'btn btn-sm btn-ghost unit-cmt', onClick: () => addUnitComment(v), title: '评论这个构件' }, '评论'),
  );

  if (ex) {
    fill(
      v.note,
      h('div', { class: 'un-what' }, ex.what),
      ex.why ? h('div', { class: 'un-why' }, h('span', { class: 'un-lead' }, '为什么'), ex.why) : null,
      ex.notice ? h('div', { class: 'un-notice' }, h('span', { class: 'un-lead' }, '留意'), ex.notice) : null,
      h('span', { class: 'un-by', title: '由模型生成的解释，没有经过规则核验' }, 'AI 批注'),
    );
  } else v.note.replaceChildren();
  fillRelations(v.rel, `u:${u.id}`);
}

/** Relation chips for a node (unit or file): outgoing first, then incoming. */
function fillRelations(slot: HTMLElement, key: string): void {
  const { out, inn } = unitLinks(key);
  slot.replaceChildren();
  if (!out.length && !inn.length) return;
  const groups: { dir: 'out' | 'in'; kind: LinkKind; links: Link[] }[] = [];
  for (const [dir, list] of [
    ['out', out],
    ['in', inn],
  ] as const) {
    for (const kind of LINK_KINDS) {
      const ls = list.filter((l) => l.kind === kind);
      if (ls.length) groups.push({ dir, kind, links: ls.sort((a, b) => b.weight - a.weight) });
    }
  }
  const chipFor = (l: Link, dir: 'out' | 'in', extra = ''): HTMLElement => {
    const other = dir === 'out' ? l.to : l.from;
    const name = refName(other);
    const w = LINK_WORDS[l.kind];
    const text = l.kind === 'related' ? (dir === 'out' ? `${truncate(l.label, 14)} → ${name}` : `${name} → ${truncate(l.label, 14)}`) : dir === 'out' ? `${w.out} → ${name}${extra}` : w.in.replace('{x}', `${name}${extra}`);
    return h(
      'button',
      {
        class: `rel lk-${l.kind} rel-${dir}${l.by === 'llm' ? ' rel-ai' : ''}`,
        title: `${l.label}${l.weight > 1 ? `（${l.weight} 处）` : ''}${l.by === 'llm' ? '\nAI 指出的关系' : ''}\n点击跳到 ${name}`,
        onClick: (e: Event) => {
          e.stopPropagation();
          revealRef(other);
        },
      },
      text,
    );
  };
  let shown = 0;
  const hiddenChips: HTMLElement[] = [];
  for (const g of groups) {
    const chips: HTMLElement[] = [];
    if (g.links.length > 2) {
      const all = g.links.map((l) => chipFor(l, g.dir));
      const sum = h(
        'button',
        {
          class: `rel lk-${g.kind} rel-${g.dir} rel-sum`,
          title: `${g.links.length} 条：${g.links.map((l) => refName(g.dir === 'out' ? l.to : l.from)).join('、')}\n点击展开`,
          onClick: (e: Event) => {
            e.stopPropagation();
            sum.replaceWith(...all);
          },
        },
        g.dir === 'out'
          ? `${LINK_WORDS[g.kind].out} → ${refName(g.links[0]!.to)} 等 ${g.links.length} 处`
          : LINK_WORDS[g.kind].in.replace('{x}', `${refName(g.links[0]!.from)} 等 ${g.links.length} 处`),
      );
      chips.push(sum);
    } else for (const l of g.links) chips.push(chipFor(l, g.dir));
    for (const c of chips) {
      if (shown < 6) slot.appendChild(c);
      else hiddenChips.push(c);
      shown++;
    }
  }
  if (hiddenChips.length) {
    const more = h(
      'button',
      {
        class: 'rel rel-more',
        onClick: (e: Event) => {
          e.stopPropagation();
          more.replaceWith(...hiddenChips);
        },
      },
      `还有 ${hiddenChips.length} 条关系`,
    );
    slot.appendChild(more);
  }
}

function fillFileStrip(strip: HTMLElement, path: string): void {
  const f = fileByPath.get(path);
  const key = `f:${path}`;
  const rel = h('div', { class: 'unit-rel' });
  fillRelations(rel, key);
  const has = !!f?.explain || rel.childElementCount > 0;
  strip.hidden = !has;
  fill(strip,
    f?.explain
      ? h('div', { class: 'fs-main' }, h('span', { class: 'fs-role' }, f.explain.role), aiTag('llm', 'AI'), f.explain.summary ? h('p', { class: 'fs-summary' }, f.explain.summary) : null)
      : null,
    rel.childElementCount ? rel : null,
  );
}

function setUnitCode(v: UnitView, open: boolean): void {
  v.state = open ? 'open' : 'closed';
  renderUnitCode(v);
  fillUnit(v);
  refreshHunkToggle(v.hk);
}

function renderUnitCode(v: UnitView): void {
  const u = unitById.get(v.id);
  if (!u) return;
  if (v.state === 'closed') {
    v.code.hidden = true;
    return;
  }
  v.code.hidden = false;
  const total = u.lineEnd - u.lineStart;
  const want = v.state === 'preview' ? Math.min(PREVIEW_LINES, total) : total;
  if (!v.tbody) {
    v.tbody = h('tbody');
    v.code.appendChild(h('div', { class: 'hunk-body' }, h('table', { class: 'diff' }, v.tbody)));
  }
  if (want > v.rendered) {
    const frag = document.createDocumentFragment();
    for (let i = u.lineStart + v.rendered; i < u.lineStart + want; i++) {
      const ln = v.hk.lines[i];
      if (ln) frag.appendChild(renderLine(v.hk, ln, i));
    }
    v.tbody.appendChild(frag);
    v.rendered = want;
    markCommentRows(v.hk);
  }
  if (v.state === 'preview' && want < total) {
    if (!v.more) {
      v.more = h('button', { class: 'hunk-more', onClick: () => setUnitCode(v, true) }, `展开全部 ${total} 行`);
      v.code.appendChild(v.more);
    }
  } else if (v.more) {
    v.more.remove();
    v.more = null;
  }
}

function refreshHunkToggle(hk: Hunk): void {
  const b = hunkCodeToggles.get(hk.id);
  if (!b) return;
  const units = unitsOf(hk);
  const long = hk.lines.length > LONG_HUNK;
  b.hidden = !long || (units.length === 1 && units[0] ? isPlain(hk, units[0]) : false);
  const anyClosed = fileUnitViews(hk.file).some((v) => v.state !== 'open');
  b.textContent = anyClosed ? '展开全部代码' : '收起全部代码';
}

function fileUnitViews(path: string): UnitView[] {
  return [...unitViews.values()].filter((v) => v.hk.file === path);
}

function toggleFileCode(path: string): void {
  const views = fileUnitViews(path);
  const open = views.some((v) => v.state !== 'open');
  for (const v of views) {
    v.state = open ? 'open' : 'closed';
    renderUnitCode(v);
    fillUnit(v);
  }
  for (const hk of story.hunks) if (hk.file === path) refreshHunkToggle(hk);
}

function lineTitle(ln: DiffLine, file: string): string {
  if (ln.kind === 'ctx') return '';
  const t = ln.turnId ? turnById.get(ln.turnId) : undefined;
  const op = ln.opId ? opById.get(ln.opId) : undefined;
  const parts = [t ? turnLabel(t) : '会话外', op ? op.tool : ln.source === 'unknown' ? '来源未知' : '', file];
  if (ln.source) parts.push(SOURCE_LABEL[ln.source]);
  if (op?.userModified) parts.push('你改过 agent 的提议');
  const line = parts.filter(Boolean).join(' · ');
  return op && basisOf(op) !== 'recorded' ? `${line}\n${BASIS_LABEL[basisOf(op) as 'anchored' | 'inferred']}：${basisTip(op)}` : line;
}

function renderLine(hk: Hunk, ln: DiffLine, i: number): HTMLElement {
  const title = lineTitle(ln, hk.file);
  const numTitle = `${title ? `${title}\n` : ''}点击评论这一行`;
  const onNum = (): void => addComment(hk, ln, i);
  const op = ln.kind !== 'ctx' && ln.opId ? opById.get(ln.opId) : undefined;
  const basis = op ? basisOf(op) : 'recorded';
  const prev = hk.lines[i - 1];
  const firstOfRun = basis !== 'recorded' && !(prev && prev.kind !== 'ctx' && prev.opId === ln.opId);
  return h(
    'tr',
    { class: `ln ${ln.kind}${ln.source ? ` src-${ln.source}` : ''}${basis !== 'recorded' ? ` by-${basis}` : ''}`, title: title || undefined, dataset: { i: String(i) } },
    h('td', { class: 'mk', 'aria-hidden': 'true' }),
    h('td', { class: 'no', title: numTitle, onClick: onNum }, ln.oldNo ?? ''),
    h('td', { class: 'no', title: numTitle, onClick: onNum }, ln.newNo ?? ''),
    h('td', { class: 'sg', 'aria-hidden': 'true' }, ln.kind === 'add' ? '+' : ln.kind === 'del' ? '−' : ' '),
    h('td', { class: 'code' }, ln.text === '' ? '​' : ln.text, firstOfRun ? basisBadge(op) : null),
  );
}

/** Small read-only code excerpt (graph panel, tour card). */
function codeExcerpt(u: Unit, max: number): HTMLElement {
  const hk = hunkById.get(u.hunkId);
  const rows: HTMLElement[] = [];
  if (hk) {
    let n = 0;
    for (let i = u.lineStart; i < u.lineEnd && n < max; i++) {
      const ln = hk.lines[i];
      if (!ln) continue;
      if (n === 0 && !ln.text.trim()) continue;
      rows.push(
        h(
          'tr',
          { class: `ln ${ln.kind}${ln.source ? ` src-${ln.source}` : ''}` },
          h('td', { class: 'mk' }),
          h('td', { class: 'no' }, ln.newNo ?? ln.oldNo ?? ''),
          h('td', { class: 'code' }, ln.text === '' ? '​' : ln.text),
        ),
      );
      n++;
    }
  }
  const more = u.lineEnd - u.lineStart - rows.length;
  return h('div', { class: 'excerpt' }, h('table', { class: 'diff' }, h('tbody', null, rows)), more > 0 ? h('div', { class: 'excerpt-more muted small' }, `…还有 ${more} 行`) : null);
}

function editorHref(path: string, line: string): string | null {
  if (shareFiles || story.shared) return null; // a shared copy: the author's editor and disk aren't there
  const root = story.repo.root.replace(/\/+$/, '');
  const abs = `${root}/${path}`;
  switch (prefs.editor) {
    case 'none':
      return null;
    case 'cursor':
      return `cursor://file${encodeURI(abs)}:${line}`;
    case 'idea':
      return `idea://open?file=${encodeURIComponent(abs)}&line=${line}`;
    default:
      return `vscode://file${encodeURI(abs)}:${line}`;
  }
}

function updateEditorLink(a: HTMLElement): void {
  const href = editorHref(a.dataset['path'] ?? '', a.dataset['line'] ?? '1');
  if (href) {
    a.setAttribute('href', href);
    a.hidden = false;
  } else {
    a.removeAttribute('href');
    a.hidden = true;
  }
}

function refreshEditorLinks(): void {
  document.querySelectorAll<HTMLElement>('a.editor-link').forEach(updateEditorLink);
}

// ---------------------------------------------------------------------------
// Comments (line, unit or whole hunk; stored per hunk)

function commentKey(hk: Hunk, ln: DiffLine | null): string {
  if (!ln) return hk.id;
  return ln.newNo !== null ? `${hk.id}@n${ln.newNo}` : `${hk.id}@o${ln.oldNo ?? 0}`;
}

const lineKeyUnitCache = new Map<string, Map<string, string>>();

/** Unit that holds the line a comment key points at. */
function unitForKey(hk: Hunk, key: string): string | null {
  let m = lineKeyUnitCache.get(hk.id);
  if (!m) {
    m = new Map();
    for (const u of unitsOf(hk)) for (let i = u.lineStart; i < u.lineEnd; i++) {
      const ln = hk.lines[i];
      if (ln) m.set(commentKey(hk, ln), u.id);
    }
    lineKeyUnitCache.set(hk.id, m);
  }
  return m.get(key) ?? null;
}

function addComment(hk: Hunk, ln: DiffLine | null, _i?: number): void {
  const key = commentKey(hk, ln);
  if (!saved.comments[key]) {
    const line = ln ? (ln.newNo ?? ln.oldNo) : hk.newStart || hk.oldStart || null;
    const lineLabel = ln ? (ln.newNo !== null ? `第 ${ln.newNo} 行` : `原第 ${ln.oldNo ?? '?'} 行（已删除）`) : '整段';
    saved.comments[key] = { key, hunkId: hk.id, file: hk.file, line, lineLabel, text: '', updatedAt: new Date().toISOString() };
  }
  renderHunkComments(hk);
  focusComment(key);
}

function addUnitComment(v: UnitView): void {
  const u = unitById.get(v.id);
  if (!u) return;
  const key = `${v.hk.id}@u${u.id}`;
  if (!saved.comments[key]) {
    saved.comments[key] = {
      key,
      hunkId: v.hk.id,
      file: u.file,
      line: u.newFrom,
      lineLabel: `${unitTitle(u)} · ${u.newFrom === null ? '仅删除' : `第 ${unitRange(u)} 行`}`,
      text: '',
      updatedAt: new Date().toISOString(),
      unitId: u.id,
    };
  }
  renderHunkComments(v.hk);
  focusComment(key);
}

function focusComment(key: string): void {
  const ta = document.querySelector<HTMLTextAreaElement>(`.cmt[data-key="${CSS.escape(key)}"] textarea`);
  ta?.focus();
}

function renderHunkComments(hk: Hunk): void {
  const box = hunkCommentBoxes.get(hk.id);
  if (!box) return;
  const entries = Object.values(saved.comments)
    .filter((c) => c.hunkId === hk.id)
    .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  const perUnit = new Map<string, CommentEntry[]>();
  const whole: CommentEntry[] = [];
  for (const c of entries) {
    const uid = c.unitId ?? (c.key === hk.id ? null : unitForKey(hk, c.key));
    if (uid && unitViews.has(uid)) (perUnit.get(uid) ?? perUnit.set(uid, []).get(uid)!).push(c);
    else whole.push(c);
  }
  for (const uid of hk.unitIds) {
    const v = unitViews.get(uid);
    if (!v) continue;
    const list = perUnit.get(uid) ?? [];
    // Leave the editor being typed in alone.
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && v.cmts.contains(active)) {
      const keep = new Set(list.map((c) => c.key));
      const present = new Set([...v.cmts.querySelectorAll<HTMLElement>('.cmt')].map((e) => e.dataset['key'] ?? ''));
      if ([...keep].every((k) => present.has(k)) && present.size === keep.size) continue;
    }
    v.cmts.replaceChildren(...list.map((c) => commentEditor(c, hk)));
  }
  box.replaceChildren(...whole.map((c) => commentEditor(c, hk)));
  markCommentRows(hk);
  hunkWraps.get(hk.id)?.classList.toggle('has-hunk-cmt', entries.some((c) => c.key === hk.id));
  updateFeedbackCount();
}

function markCommentRows(hk: Hunk): void {
  const keys = new Set(Object.values(saved.comments).filter((c) => c.hunkId === hk.id).map((c) => c.key));
  hunkWraps.get(hk.id)?.querySelectorAll<HTMLElement>('tr.ln').forEach((tr) => {
    const ln = hk.lines[Number(tr.dataset['i'])];
    tr.classList.toggle('has-cmt', !!ln && keys.has(commentKey(hk, ln)));
  });
}

function commentEditor(c: CommentEntry, hk: Hunk): HTMLElement {
  const ta = h('textarea', { class: 'cmt-input', rows: 2, placeholder: '写下你希望 agent 怎么改……（失去焦点时空评论会被删除）' });
  ta.value = c.text;
  const autosize = (): void => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`;
  };
  ta.addEventListener('input', () => {
    c.text = ta.value;
    c.updatedAt = new Date().toISOString();
    persist();
    updateFeedbackCount();
    autosize();
  });
  ta.addEventListener('blur', () => {
    if (!c.text.trim()) {
      delete saved.comments[c.key];
      persist();
      renderHunkComments(hk);
    }
    flushDeferred();
  });
  requestAnimationFrame(autosize);
  return h(
    'div',
    { class: 'cmt', dataset: { key: c.key } },
    h(
      'div',
      { class: 'cmt-head' },
      h('span', { class: 'cmt-label' }, `💬 ${c.file} · ${c.lineLabel}`),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          class: 'btn btn-sm btn-ghost',
          onMousedown: (e: Event) => e.preventDefault(),
          onClick: () => {
            delete saved.comments[c.key];
            persist();
            renderHunkComments(hk);
          },
        },
        '删除',
      ),
    ),
    ta,
  );
}

function activeComments(): CommentEntry[] {
  return Object.values(saved.comments)
    .filter((c) => c.text.trim())
    .sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

function updateFeedbackCount(): void {
  if (!feedbackCountEl) return;
  const n = activeComments().length;
  feedbackCountEl.textContent = n ? String(n) : '';
  feedbackCountEl.hidden = n === 0;
  if (drawerEl?.classList.contains('open')) refreshDrawerPreview();
}

/** "file:line", "file:start-end" for whole-hunk / unit comments, or a note for deleted lines. */
function commentWhere(c: CommentEntry): string {
  const hk = hunkById.get(c.hunkId);
  if (c.unitId) {
    const u = unitById.get(c.unitId);
    if (u && u.newFrom !== null) return `${c.file}:${u.newFrom}${u.newTo !== null && u.newTo !== u.newFrom ? `-${u.newTo}` : ''}（${u.name}）`;
    return `${c.file}（${u?.name ?? '构件'}）`;
  }
  if (c.key === c.hunkId && hk) {
    const start = hk.newLines > 0 ? hk.newStart : hk.oldStart;
    const n = hk.newLines > 0 ? hk.newLines : hk.oldLines;
    return n > 1 ? `${c.file}:${start}-${start + n - 1}` : `${c.file}:${start}`;
  }
  if (c.key.includes('@o')) return `${c.file}（原第 ${c.line ?? '?'} 行，已删除）`;
  return c.line ? `${c.file}:${c.line}` : c.file;
}

function buildFeedback(): string {
  const entries = activeComments();
  const note = saved.note.trim();
  if (!entries.length && !note) return '';
  const lines: string[] = [];
  if (entries.length) {
    lines.push('请根据以下审阅意见修改：');
    entries.forEach((c, i) => {
      lines.push(`${i + 1}. ${commentWhere(c)} — ${c.text.trim().replace(/\s*\n\s*/g, ' / ')}`);
    });
  }
  if (note) {
    if (lines.length) lines.push('');
    lines.push(entries.length ? '补充说明：' : '审阅意见：');
    lines.push(note);
  }
  return lines.join('\n');
}

function revealComment(c: CommentEntry): void {
  setView('doc');
  const el = document.querySelector<HTMLElement>(`.cmt[data-key="${CSS.escape(c.key)}"]`);
  if (el?.id) reveal(el.id);
  else if (el) {
    el.id = `cmt-${hashStr(c.key).toString(36)}`;
    reveal(el.id);
  } else reveal(`hunk-${c.hunkId}`);
}

// ---------------------------------------------------------------------------
// Feedback drawer

let drawerPreview: HTMLElement | null = null;
let drawerList: HTMLElement | null = null;
let drawerCopyBtn: HTMLButtonElement | null = null;

function renderDrawer(): HTMLElement {
  backdropEl = h('div', { class: 'backdrop', onClick: closeDrawer });
  const note = h('textarea', { class: 'note-input', rows: 3, placeholder: '整体意见（可选），会附在反馈末尾' });
  note.value = saved.note;
  note.addEventListener('input', () => {
    saved.note = note.value;
    persist();
    refreshDrawerPreview();
  });
  drawerList = h('ul', { class: 'fb-list' });
  drawerPreview = h('pre', { class: 'fb-preview' });
  drawerCopyBtn = h(
    'button',
    {
      class: 'btn btn-primary',
      onClick: async () => {
        const text = buildFeedback();
        if (!text) return toast('还没有可复制的反馈', 'warn');
        const ok = await copyText(text);
        toast(ok ? '反馈已复制' : '复制失败，请手动选中预览里的文字复制', ok ? 'ok' : 'warn');
      },
    },
    '复制反馈',
  );

  let clearArmed = false;
  const clearBtn = h('button', { class: 'btn btn-ghost btn-sm' }, '清空全部评论');
  clearBtn.addEventListener('click', () => {
    if (!clearArmed) {
      clearArmed = true;
      clearBtn.textContent = '再点一次确认清空';
      window.setTimeout(() => {
        clearArmed = false;
        clearBtn.textContent = '清空全部评论';
      }, 3000);
      return;
    }
    saved.comments = {};
    persist();
    for (const hk of story.hunks) renderHunkComments(hk);
    refreshDrawerPreview();
    clearArmed = false;
    clearBtn.textContent = '清空全部评论';
    toast('评论已清空');
  });

  const resumes = (story.sessions ?? []).filter((ss) => ss.resumeCommand);
  drawerEl = h(
    'aside',
    { class: 'drawer', role: 'dialog', 'aria-label': '反馈给 agent', 'aria-hidden': 'true' },
    h('div', { class: 'drawer-head' }, h('h2', null, '反馈给 agent'), h('button', { class: 'btn btn-ghost btn-icon', onClick: closeDrawer, title: '关闭（Esc）', 'aria-label': '关闭' }, '✕')),
    h('p', { class: 'muted small' }, '把你在代码上的评论汇总成一条消息，复制后发回 agent 的会话，让它接着改。'),
    h('div', { class: 'sub-title' }, '评论'),
    drawerList,
    h('div', { class: 'sub-title' }, '整体意见'),
    note,
    h('div', { class: 'sub-title' }, '将要发送的内容'),
    drawerPreview,
    h('div', { class: 'drawer-actions' }, drawerCopyBtn, clearBtn),
    resumes.length
      ? h(
          'div',
          { class: 'resume-box' },
          h('div', { class: 'sub-title' }, '回到原会话'),
          resumes.map((ss) =>
            h(
              'div',
              { class: 'resume' },
              h('div', { class: 'small muted' }, `${ss.agentLabel}${resumes.length > 1 ? ` · ${ss.title ?? ss.id.slice(0, 8)}` : ''}`),
              h('code', { class: 'resume-cmd' }, ss.resumeCommand ?? ''),
              copyButton(() => ss.resumeCommand ?? '', '复制继续命令', '继续命令已复制'),
            ),
          ),
          h('p', { class: 'muted small' }, '用法：在终端运行继续命令回到原会话，再把反馈粘贴进去。'),
        )
      : h('p', { class: 'muted small' }, '没有可继续的会话；可以把反馈粘贴到任意 agent 里。'),
  );
  return h('div', null, backdropEl, drawerEl);
}

function refreshDrawerPreview(): void {
  if (!drawerList || !drawerPreview || !drawerCopyBtn) return;
  const entries = activeComments();
  drawerList.replaceChildren(
    ...(entries.length
      ? entries.map((c) =>
          h(
            'li',
            null,
            h(
              'button',
              {
                class: 'fb-item',
                onClick: () => {
                  closeDrawer();
                  revealComment(c);
                },
              },
              h('span', { class: 'mono small' }, commentWhere(c)),
              h('span', { class: 'fb-text' }, c.text.trim()),
            ),
          ),
        )
      : [h('li', { class: 'muted small' }, '还没有评论。在任意构件上点「评论」，或者点行号评论某一行。')]),
  );
  const text = buildFeedback();
  drawerPreview.textContent = text || '（空）';
  drawerPreview.classList.toggle('muted', !text);
  drawerCopyBtn.disabled = !text;
}

function openDrawer(): void {
  if (!drawerEl || !backdropEl) return;
  refreshDrawerPreview();
  drawerEl.classList.add('open');
  drawerEl.setAttribute('aria-hidden', 'false');
  backdropEl.classList.add('show');
}

function closeDrawer(): void {
  if (!drawerEl || !backdropEl) return;
  drawerEl.classList.remove('open');
  drawerEl.setAttribute('aria-hidden', 'true');
  backdropEl.classList.remove('show');
}

// ---------------------------------------------------------------------------
// Process

function renderSteps(turn: Turn, withIds: boolean): HTMLElement {
  if (!turn.steps.length) return h('p', { class: 'muted small' }, '这一轮没有工具调用。');
  return h('ol', { class: 'steps' }, turn.steps.map((st) => renderStep(st, withIds)));
}

function renderStep(st: TurnStep, withIds: boolean): HTMLElement {
  const op = st.opId ? opById.get(st.opId) : undefined;
  const ev = st.evidenceId ? evById.get(st.evidenceId) : undefined;
  const cls = ['step'];
  if (st.isError) cls.push('is-error');
  if (st.sidechain) cls.push('is-side');
  if (op) cls.push(`op-${op.status}`);
  const id = withIds ? (ev ? `ev-${ev.id}` : op ? `op-${op.id}` : undefined) : undefined;
  const li = h(
    'li',
    { class: cls.join(' '), id },
    h('span', { class: 'step-time' }, fmtTime(st.timestamp, 'time')),
    h('span', { class: `tool tool-${st.tool.toLowerCase()}` }, st.tool),
    h('span', { class: 'step-label mono', title: st.label }, st.label),
    st.sidechain ? h('span', { class: 'pill pill-side', title: '在子 agent 里执行' }, '子 agent') : null,
    op ? h('span', { class: `pill op-pill op-${op.status}`, title: opTitle(op) }, `${OP_STATUS[op.status]} +${op.linesAdded} −${op.linesRemoved}`) : null,
    op?.userModified ? h('span', { class: 'pill pill-mixed', title: '你在接受前修改过 agent 的提议' }, '你改过') : null,
    basisBadge(op),
    ev ? h('span', { class: `pill ev-pill-${evState(ev)}`, title: ev.afterLastEdit ? '' : '这条命令之后代码又被修改过' }, `${evIcon(ev)} ${EV_KIND[ev.kind]}`) : null,
    ev && !ev.afterLastEdit ? h('span', { class: 'pill pill-warn' }, '修改前') : null,
    st.isError && !ev ? h('span', { class: 'pill ev-pill-fail' }, '✗ 出错') : null,
  );
  if (withIds && ev?.outputTail) li.appendChild(h('details', { class: 'step-out' }, h('summary', null, '输出'), h('pre', { class: 'output' }, ev.outputTail)));
  return li;
}

// ---------------------------------------------------------------------------
// Footer, help

function renderFooter(): HTMLElement {
  const p = story.product;
  return h(
    'footer',
    { class: 'footer' },
    (story.warnings ?? []).length ? h('div', { class: 'warnings' }, h('div', { class: 'sub-title' }, '生成时的提示'), h('ul', null, story.warnings.map((w) => h('li', null, '⚠ ', w)))) : null,
    h('p', { class: 'muted small' }, '标有「AI」的内容由模型生成，没有经过规则核验；其余内容来自会话记录、git 或规则推导。'),
    h(
      'p',
      { class: 'muted small' },
      `由 ${p.nameZh} ${p.nameEn} ${p.version} 生成 · ${fmtTime(story.generatedAt)}`,
      (story.sessions ?? []).map((ss) => [' · ', h('span', { class: 'mono', title: ss.transcriptPath }, `${ss.agentLabel} ${ss.id.slice(0, 8)}`)]),
    ),
  );
}

function renderReviewHelp(hasMap: boolean): HTMLElement {
  const map: [string, string][] = hasMap
    ? [
        ['g / c', '在工作脑图和代码改动之间切换'],
        ['/', '脑图里搜索要求、成果、资料、步骤'],
        ['1–4', '脑图展开到第几层'],
        ['← → ↑ ↓', '脑图里展开 / 收起、在节点间移动'],
        ['空格', '展开 / 收起选中的节点（Shift：整枝）'],
        ['Enter', '在窗口里预览选中的成果；在步骤、文件、构件、风险上：在脑图上方打开它的代码改动'],
        ['t', 'AI 导览：在脑图上按阅读顺序走一遍关键代码（← → 换步）'],
        ['⌘Z / 退格', '撤销上一步（包括打开、关上代码改动）'],
        ['⇧⌘Z', '重做'],
      ]
    : [];
  return renderHelpPanel(
    '快捷键',
    [
      ...map,
      ['j / k', '代码改动里：下一组 / 上一组'],
      ['n / p', '下一个 / 上一个构件'],
      ['o', '展开 / 收起当前构件的代码'],
      ['f', '打开反馈面板'],
      ['Esc', hasMap ? '关闭窗口、面板；在代码改动里：回到脑图' : '关闭面板'],
      ['?', '显示 / 隐藏这个帮助'],
    ],
    hasMap
      ? '脑图左边是输入，右边是成果和完成它们的关键步骤，「待处理」里是遗留问题和 AI 审出的代码风险；代码在最深一层：在步骤、文件、构件上点「看代码改动」，代码改动会盖在脑图上方打开，Esc 或「回到脑图」回去，脑图原样还在。点代码的行号可以评论，评论汇总后发回 agent。'
      : '点代码的行号可以评论这一行，点构件上的「评论」评论整段；悬停在一行上可以看到它来自哪一轮、哪次操作。',
  );
}

// ---------------------------------------------------------------------------
// Views, zoom, reveal, navigation

function updateViewButtons(): void {
  for (const b of viewButtons) b.setAttribute('aria-pressed', String(b.dataset['v'] === view));
}

/** Session pages: 'graph' is the work map, 'doc' the code changes under it. */
function setView(v: View): void {
  if (v === 'graph' && !ts) v = 'doc';
  if (v !== view) {
    record('sheet');
    if (v === 'graph') {
      docScrollY = window.scrollY;
      document.body.classList.add('view-graph');
      document.body.classList.remove('view-sheet');
    } else {
      endMapTour();
      document.body.classList.remove('view-graph');
      // With a map, the code changes open as a sheet over it: the map stays where it was.
      document.body.classList.toggle('view-sheet', !!ts);
      window.scrollTo(0, docScrollY);
    }
    view = v;
  }
  updateViewButtons();
}

/** How much of the code changes shows: 2 = units and their code, 3 = also each turn's process. */
function setZoom(z: Zoom): void {
  prefs.zoom = z;
  document.body.classList.remove('zoom-1', 'zoom-2', 'zoom-3');
  document.body.classList.add(`zoom-${z}`);
}

function isShown(el: Element): boolean {
  return el.getClientRects().length > 0;
}

function openAncestors(el: HTMLElement): void {
  if (el instanceof HTMLDetailsElement) el.open = true;
  let p = el.parentElement;
  while (p) {
    if (p instanceof HTMLDetailsElement) p.open = true;
    p = p.parentElement;
  }
}

function flash(el: HTMLElement): void {
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
  window.setTimeout(() => el.classList.remove('flash'), 1800);
}

function reveal(id: string): void {
  if (view === 'graph') setView('doc');
  const el = document.getElementById(id);
  if (!el) {
    toast('找不到对应的位置', 'warn');
    return;
  }
  openAncestors(el);
  const codeHost = el.closest('.unit-code');
  if (codeHost instanceof HTMLElement && codeHost.hidden) {
    const uid = codeHost.closest<HTMLElement>('.unit')?.dataset['unit'];
    const v = uid ? unitViews.get(uid) : undefined;
    if (v) setUnitCode(v, true);
  }
  for (const z of [2, 3] as Zoom[]) {
    if (isShown(el)) break;
    if (z > prefs.zoom) setZoom(z);
  }
  if (!isShown(el)) {
    toast('当前层级下看不到这一项', 'warn');
    return;
  }
  const tall = el.getBoundingClientRect().height > window.innerHeight * 0.6;
  el.scrollIntoView({ behavior: 'smooth', block: tall ? 'start' : 'center' });
  flash(el);
}

function revealUnit(id: string, o: { code?: boolean } = {}): void {
  const v = unitViews.get(id);
  if (!v) {
    toast('找不到这个构件', 'warn');
    return;
  }
  if (view === 'graph') setView('doc');
  if (o.code && v.state !== 'open') setUnitCode(v, true);
  reveal(`unit-${id}`);
}

function revealFile(path: string): void {
  const f = fileByPath.get(path);
  const hid = f?.hunkIds.find((id) => hunkWraps.has(id));
  if (hid) reveal(`hunk-${hid}`);
  else toast('这个文件没有可显示的改动', 'warn');
}

function revealRef(ref: NodeRef): void {
  if (ref.type === 'unit') revealUnit(ref.id);
  else revealFile(ref.id);
}

function revealTurn(turnId: string): void {
  const g = groupByTurn.get(turnId);
  if (g && document.getElementById(`tq-${g.id}`)) {
    if (prefs.zoom === 1) setZoom(2);
    reveal(`tq-${g.id}`);
  } else {
    reveal(`turn-${turnId}`);
  }
}

function topOffset(): number {
  const bar = document.querySelector('.topbar');
  return (bar?.getBoundingClientRect().height ?? 52) + 12;
}

function currentIndex(els: HTMLElement[]): number {
  const offset = topOffset();
  let cur = -1;
  els.forEach((c, i) => {
    if (c.getBoundingClientRect().top <= offset + 2) cur = i;
  });
  return cur;
}

function navTo(els: HTMLElement[], dir: 1 | -1): void {
  if (!els.length) return;
  const cur = currentIndex(els);
  let next = cur + dir;
  if (dir === -1 && cur >= 0) {
    const top = els[cur]!.getBoundingClientRect().top;
    if (top < topOffset() - 6) next = cur;
  }
  next = Math.max(0, Math.min(els.length - 1, next));
  const el = els[next]!;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  flash(el);
}

function navGroup(dir: 1 | -1): void {
  navTo([...document.querySelectorAll<HTMLElement>('article.grp')], dir);
}

function navUnit(dir: 1 | -1): void {
  if (prefs.zoom === 1) setZoom(2);
  navTo([...document.querySelectorAll<HTMLElement>('.unit')].filter(isShown), dir);
}

function toggleCurrentUnitCode(): void {
  const y = topOffset() + 40;
  const units = [...document.querySelectorAll<HTMLElement>('.unit')].filter(isShown);
  const el = units.find((u) => u.getBoundingClientRect().bottom > y);
  const v = el?.dataset['unit'] ? unitViews.get(el.dataset['unit']) : undefined;
  if (!v || !el) return;
  setUnitCode(v, v.state !== 'open');
  if (el.getBoundingClientRect().top < topOffset()) el.scrollIntoView({ block: 'start' });
}

/** Keys of the code changes; on the map, the map's own keys apply (setupTopoKeys). */
function setupReviewKeys(): void {
  document.addEventListener('keydown', (e) => {
    if (view === 'graph') return;
    if (e.key === 'Escape') {
      if (helpEl?.classList.contains('show')) toggleHelp();
      else if (drawerEl?.classList.contains('open')) closeDrawer();
      else if (isTyping(e.target)) (e.target as HTMLElement).blur();
      else if (ts) setView('graph');
      // One Esc does one thing: the map's own Esc (closing its panel) must not run too.
      e.stopImmediatePropagation();
      return;
    }
    if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case 'g':
        if (!ts) return;
        setView('graph');
        break;
      case 'j':
      case 'k':
        navGroup(e.key === 'j' ? 1 : -1);
        break;
      case 'n':
      case 'p':
        navUnit(e.key === 'n' ? 1 : -1);
        break;
      case 'o':
        toggleCurrentUnitCode();
        break;
      case 'f':
        openDrawer();
        break;
      case '?':
        toggleHelp();
        break;
      default:
        return;
    }
    e.preventDefault();
  });
}

// ---------------------------------------------------------------------------
// Live updates (review page served by the local server while the model works)

let liveStaticPath: string | null = null;
let liveStatusEl: HTMLElement | null = null;
let deferredGroups = false;

function typingInMain(): boolean {
  const a = document.activeElement;
  return a instanceof HTMLTextAreaElement && !!a.closest('.main');
}

function flushDeferred(): void {
  window.setTimeout(() => {
    if (!deferredGroups || typingInMain()) return;
    deferredGroups = false;
    withAnchor(() => rerenderGroupsKeepingState());
  }, 0);
}

function groupsSig(): string {
  return (story.groups ?? []).map((g) => `${g.id}:${g.hunkIds.join(',')}`).join('|');
}

function rerenderGroupsKeepingState(): void {
  const open = new Map([...unitViews].map(([id, v]) => [id, v.state]));
  renderGroups();
  for (const [id, stt] of open) {
    const v = unitViews.get(id);
    if (v && v.state !== stt) {
      v.state = stt;
      renderUnitCode(v);
      fillUnit(v);
    }
  }
  for (const hk of story.hunks) refreshHunkToggle(hk);
}

/** Runs DOM updates while keeping what the reader looks at in place. */
function withAnchor(fn: () => void): void {
  let anchor: { el: Element; top: number } | null = null;
  // While the reader types a comment, keep that box still; otherwise keep the top of the view still.
  const active = document.activeElement;
  if (view === 'doc' && active instanceof HTMLElement && isTyping(active) && active.closest('.main')) {
    const r = active.getBoundingClientRect();
    if (r.bottom > 0 && r.top < window.innerHeight) anchor = { el: active, top: r.top };
  }
  if (view === 'doc' && !anchor) {
    const y = topOffset() + 8;
    for (const el of document.querySelectorAll('.unit, .hunk-head, .grp-head, .turn, #process > h2')) {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.bottom > y) {
        if (r.top < window.innerHeight) anchor = { el, top: r.top };
        break;
      }
    }
  }
  fn();
  if (anchor && anchor.el.isConnected) {
    const d = anchor.el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(d) > 0.5) window.scrollBy(0, d);
  }
}

function applyPatch(patch: NonNullable<LiveState['patch']>): void {
  const before = groupsSig();
  Object.assign(story, patch);
  rebuildIndexes();
  lineKeyUnitCache.clear();
  inferredCache = null;
  refreshLlmBadge();
  withAnchor(() => {
    document.getElementById('code-head')?.replaceWith(renderCodeHead());
    if (groupsSig() !== before) {
      if (typingInMain()) deferredGroups = true;
      else rerenderGroupsKeepingState();
    } else {
      evChipIdsUsed.clear();
      for (const g of story.groups) {
        const gv = groupViews.get(g.id);
        if (gv) fillGroup(gv, g);
      }
      for (const v of unitViews.values()) fillUnit(v);
      for (const [path, strips] of fileStrips) for (const st of strips) fillFileStrip(st, path);
      for (const hk of story.hunks) refreshHunkToggle(hk);
    }
  });
  refreshMapAfterPatch();
}

/** The AI's findings and tour arrive while the page is open: show them on the map. */
let mapRiskSig = '';
function refreshMapAfterPatch(): void {
  if (!ts?.code) return;
  refreshTourButton();
  const sig = story.risks.map((r) => `${r.id}:${r.level}:${r.title}`).join('|');
  if (sig === mapRiskSig) return;
  mapRiskSig = sig;
  const sel = ts.graph.selected;
  const anchor = sel && ts.mind.visible.has(sel) ? sel : ts.mind.centreNode();
  buildTopoMind();
  ts.mind.render({ animate: 400, anchor });
  applyTopoSearch();
}

function setLiveStatus(state: 'ok' | 'retry' | 'lost'): void {
  if (!liveStatusEl) {
    liveStatusEl = h('span', { class: 'live-conn' });
    llmSlot?.after(liveStatusEl);
  }
  liveStatusEl.className = `live-conn lc-${state}`;
  liveStatusEl.textContent = state === 'ok' ? '' : state === 'retry' ? '重新连接中…' : '实时连接中断';
  liveStatusEl.title =
    state === 'lost' ? `连不上实时服务。如果解读已经结束，结果在：${liveStaticPath ?? '静态页面'}` : state === 'retry' ? '连接出错，稍后自动重试' : '';
  liveStatusEl.hidden = state === 'ok';
}

async function liveLoop(): Promise<void> {
  const live = story.live;
  if (!live) return;
  let rev = 0;
  let delay = 1000;
  let fails = 0;
  for (;;) {
    try {
      const res = await fetch(new URL(`state?rev=${rev}`, live.url).href, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const st = (await res.json()) as LiveState;
      fails = 0;
      delay = 1000;
      setLiveStatus('ok');
      if (st.patch) applyPatch(st.patch);
      const moved = st.rev !== rev;
      rev = st.rev;
      if (st.done) {
        liveDone();
        return;
      }
      if (!st.patch && !moved) await sleep(300);
    } catch {
      fails++;
      setLiveStatus(fails >= 4 ? 'lost' : 'retry');
      await sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }
}

function liveDone(): void {
  refreshLlmBadge();
  const failed = story.llm.status === 'error' || story.llm.status === 'off';
  toast(failed ? '模型没有解读成功，页面保留规则生成的结果' : 'AI 解读完成', failed ? 'warn' : 'ok', 3200);
  const path = liveStaticPath;
  if (!path) return;
  const card = h(
    'div',
    { class: 'done-card', role: 'status' },
    h('div', { class: 'done-head' }, h('span', { class: 'ok-mark' }, '✓'), h('strong', null, failed ? '已保存' : 'AI 解读完成'), h('span', { class: 'grow' }), h('button', { class: 'btn btn-ghost btn-icon', 'aria-label': '关闭', onClick: () => card.remove() }, '✕')),
    h('div', { class: 'small muted' }, failed ? '这一页已保存为静态页面，之后直接打开它即可：' : '带解读的结果已保存为静态页面，之后直接打开它即可：'),
    h('code', { class: 'done-path' }, path),
    h('div', { class: 'done-actions' }, copyButton(() => path, '复制路径', '路径已复制')),
  );
  document.body.appendChild(card);
}

// ---------------------------------------------------------------------------
// Review main

/**
 * A session page: the work map of the story's sessions, with their code changes
 * as the deepest level (the "doc" view). Without a topology, just the code changes.
 */
function reviewMain(st: Story, topo: Topology | null): void {
  initReview(st);
  const app = document.getElementById('app');
  if (!app) throw new Error('页面结构不完整（缺少 #app）。');
  toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
  document.body.classList.add('mode-review');
  const sids = story.sessions.map((ss) => ss.id).filter((id) => topo?.sessions.some((x) => x.id === id));
  const host = topo && sids.length ? createWorkMap(topo, { only: sids, code: true }) : null;
  // With a map, the code changes are a sheet over it: a bar to close it, and the map dimmed behind.
  const sheetBar = host
    ? h(
        'div',
        { class: 'sheet-bar' },
        h('span', { class: 'sheet-title' }, '代码改动', h('span', { class: 'muted small' }, ` · ${story.summary.files} 个文件，逐行看来源和 AI 批注`)),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn btn-ghost btn-sm', title: '撤销上一步（⌘Z）', onClick: () => undoView() }, '↶ 上一步'),
        h('button', { class: 'btn btn-sm', title: '回到脑图（Esc）', onClick: () => setView('graph') }, '回到脑图'),
      )
    : null;
  app.replaceChildren(
    renderTopbar(!!host),
    h('div', { class: 'layout' }, h('main', { class: 'main' }, sheetBar, renderCodeHead(), renderGroups(), renderFooter())),
    ...(host ? [h('div', { class: 'sheet-bg', title: '回到脑图', onClick: () => setView('graph') }), host] : []),
    renderDrawer(),
    renderReviewHelp(!!host),
    toastEl,
  );
  setZoom(2);
  updateFeedbackCount();
  setupReviewKeys();
  document.title = `${story.product.nameZh} · ${story.repo.name}`;
  if (host) {
    setView('graph');
    startWorkMap();
  }
  if (story.live && isHttp()) {
    liveStaticPath = story.live.staticPath;
    void liveLoop();
  }
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash.startsWith('unit=')) requestAnimationFrame(() => showCodeAt(`unit-${hash.slice(5)}`));
  else if (hash === 'code') setView('doc');
  else if (hash === 'tour') startMapTour(0);
}

// ===========================================================================
// TOPOLOGY MODE — the observer's growing map of a project
//
// Time flows left → right. Each session is a lane; its intents sit on the
// lane's spine. Under each intent hangs the turn's reasoning column
// (plan / hypotheses → evidence → conclusions → fixes); checks and issues sit
// above it. Files and their artifacts live in the material region below,
// clustered by file; artifacts touched by many turns are bigger and central.

const DOMAIN_NAME: Record<Domain, string> = {
  build: '实现功能',
  debug: '调试排查',
  review: '代码审查',
  refactor: '重构整理',
  test: '测试验证',
  ops: '部署运维',
  analysis: '分析调研',
  writing: '写作文档',
  design: '设计',
  learning: '学习问答',
  planning: '规划决策',
  other: '其他',
};
const DOMAIN_SHORT: Record<Domain, string> = {
  build: '实现',
  debug: '调试',
  review: '审查',
  refactor: '重构',
  test: '测试',
  ops: '运维',
  analysis: '分析',
  writing: '写作',
  design: '设计',
  learning: '问答',
  planning: '规划',
  other: '其他',
};
const DOMAINS = Object.keys(DOMAIN_NAME) as Domain[];
const TOPO_TYPE: Record<TopoNodeType, string> = { intent: '意图', step: '步骤', evidence: '证据', conclusion: '结论', artifact: '构件', file: '文件', check: '检查', issue: '问题' };
const TOPO_STATUS: Record<TopoStatus, string> = { ok: '完成', fail: '失败', partial: '部分完成', open: '待处理', corrected: '被纠正', superseded: '已被取代', 'ruled-out': '已排除', working: '进行中' };
const STEP_TAG: Record<string, string> = { plan: '计划', choice: '选择', hypothesis: '假设', 'ruled-out': '已排除', fix: '修复', workaround: '绕行', 'dead-end': '弯路', assumption: '前提' };
const TOOL_TAG: Record<string, string> = { Read: '读', Grep: '搜', Glob: '找', Bash: '$', WebFetch: '网页', WebSearch: '搜网', Edit: '改', Write: '写', MultiEdit: '改', Task: '子任务', NotebookRead: '读' };
/** Edge words: [from-side phrase, to-side phrase]. */
const TOPO_EDGE: Record<TopoEdgeKind, [string, string]> = {
  next: ['下一轮', '上一轮'],
  continues: ['接着做', '被后来接着做'],
  refines: ['调整了', '被后来调整'],
  corrects: ['纠正了', '被后来纠正'],
  reverts: ['撤销了', '被后来撤销'],
  did: ['做了', '属于'],
  made: ['新建', '由它新建'],
  changed: ['修改', '被它修改'],
  checked: ['验证', '被它验证'],
  raised: ['引出问题', '来自'],
  found: ['找到证据', '由它找到'],
  supports: ['支持', '证据'],
  concluded: ['得出结论', '来自'],
  about: ['指向', '被提到'],
  contains: ['包含', '属于文件'],
  depends: ['依赖', '被依赖'],
};
const TOPO_ARROWS = ['corrects', 'continues', 'refines', 'reverts', 'supports', 'contra', 'about', 'made', 'changed', 'next', 'raised'];

interface TState {
  topo: Topology;
  graph: Graph;
  panel: ReturnType<typeof graphPanel>;
  byId: Map<string, TopoNode>;
  out: Map<string, TopoEdge[]>;
  inn: Map<string, TopoEdge[]>;
  turnIntent: Map<string, string>;
  sessionIdx: Map<string, number>;
  search: HTMLInputElement;
  info: HTMLElement;
  scrub: { input: HTMLInputElement; label: HTMLElement; ticks: HTMLElement; play: HTMLButtonElement; times: number[]; timer: number };
  status: HTMLElement;
  newChip: HTMLElement;
  legend: HTMLElement;
  host: HTMLElement;
  freshTimer: number;
  mind: MindMap;
  /** Sessions the map is rooted at, or null for the whole project. */
  only: string[] | null;
  /** A session page: the page also holds these sessions' code changes (the global story). */
  code: boolean;
  crumb: HTMLElement;
  /** Which search hit Enter goes to next. */
  hitIdx: number;
  /** AI tour on the map (session pages): the card, its button, the current stop (-1: off). */
  tourCard: HTMLElement;
  tourBtn: HTMLButtonElement;
  tourIdx: number;
  /** What the side panel shows (the key openTopoPanel was given), or null when it is closed. */
  panelKey: string | null;
  /** Everything the reader did to the view, to step back through (and forward again). */
  undo: ViewSnap[];
  redo: ViewSnap[];
  undoBtn: HTMLButtonElement;
  redoBtn: HTMLButtonElement;
  lastRec: { kind: string; at: number };
}

let ts: TState | null = null;

/** The view at one moment: which part of the map, what is open and selected, where the camera is. */
interface ViewSnap {
  only: string[] | null;
  levels: number;
  expanded: string[];
  sel: string | null;
  panel: string | null;
  cam: { x: number; y: number; k: number };
  search: string;
  scrub: string;
  /** Session pages: the code changes are open over the map. */
  sheet: boolean;
}
let restoring = false;

function snapView(): ViewSnap | null {
  if (!ts) return null;
  const c = ts.graph.cam;
  return { only: ts.only ? [...ts.only] : null, levels: ts.mind.levels, expanded: [...ts.mind.expanded], sel: ts.graph.selected, panel: ts.panel.isOpen() ? ts.panelKey : null, cam: { x: c.x, y: c.y, k: c.k }, search: ts.search.value, scrub: ts.scrub.input.value, sheet: ts.code && view === 'doc' };
}

/**
 * Remembers the view before an operation so it can be undone. A run of the same gesture
 * (panning, typing a search, scrubbing, a double click) counts as one step.
 */
function record(kind = 'op'): void {
  if (!ts || restoring || !ts.mind.root) return;
  const now = Date.now();
  const last = ts.lastRec;
  const run = last.kind === kind && now - last.at < (kind === 'cam' || kind === 'search' || kind === 'scrub' ? 1500 : 450);
  ts.lastRec = { kind, at: now };
  if (run) return;
  const s = snapView();
  if (!s) return;
  ts.undo.push(s);
  if (ts.undo.length > 300) ts.undo.shift();
  ts.redo.length = 0;
  refreshUndoButtons();
}

function refreshUndoButtons(): void {
  if (!ts) return;
  ts.undoBtn.disabled = !ts.undo.length && !modalClose;
  ts.redoBtn.disabled = !ts.redo.length;
}

function restoreView(s: ViewSnap): void {
  if (!ts) return;
  restoring = true;
  try {
    if (ts.tourIdx >= 0) endMapTour();
    const same = JSON.stringify(s.only) === JSON.stringify(ts.only);
    if (!same) {
      ts.only = s.only;
      ts.mind = new MindMap(ts.graph, { levels: 3, maxVisible: 80 });
      buildTopoMind();
      if (!ts.code) history.replaceState(null, '', s.only?.length === 1 ? `#session=${encodeURIComponent(s.only[0]!)}` : `${location.pathname}${location.search}`);
    }
    ts.mind.levels = s.levels;
    ts.mind.expanded.clear();
    for (const id of s.expanded) if (ts.mind.byId.has(id)) ts.mind.expanded.add(id);
    ts.mind.render({ animate: same ? 320 : 0 });
    ts.search.value = s.search;
    ts.scrub.input.value = s.scrub;
    applyScrub();
    applyTopoSearch();
    ts.graph.select(s.sel && ts.mind.byId.has(s.sel) ? s.sel : null);
    if (s.panel) openTopoPanel(s.panel);
    else {
      ts.panel.close();
      ts.panelKey = null;
    }
    ts.graph.animateCam(s.cam, 380);
    if (ts.code) setView(s.sheet ? 'doc' : 'graph');
  } finally {
    restoring = false;
  }
}

/** Steps back one operation (an open window closes first). */
function undoView(): void {
  if (!ts) return;
  if (modalClose) {
    modalClose();
    return;
  }
  const s = ts.undo.pop();
  if (!s) {
    toast('已经回到最开始了');
    return;
  }
  const cur = snapView();
  if (cur) ts.redo.push(cur);
  restoreView(s);
  ts.lastRec = { kind: 'undo', at: Date.now() };
  refreshUndoButtons();
}

function redoView(): void {
  if (!ts) return;
  const s = ts.redo.pop();
  if (!s) return;
  const cur = snapView();
  if (cur) ts.undo.push(cur);
  restoreView(s);
  ts.lastRec = { kind: 'redo', at: Date.now() };
  refreshUndoButtons();
}

/** ⌘Z / Ctrl+Z steps back, ⇧⌘Z / Ctrl+Y forward, Backspace steps back too: on the map and over the code. */
function setupUndoKeys(): void {
  document.addEventListener(
    'keydown',
    (e) => {
      if (!ts || isTyping(e.target)) return;
      const k = e.key.toLowerCase();
      const mod = e.metaKey || e.ctrlKey;
      if ((mod && k === 'z') || (mod && k === 'y') || (!mod && !e.altKey && e.key === 'Backspace')) {
        e.preventDefault();
        e.stopPropagation();
        if (k === 'y' || (k === 'z' && e.shiftKey)) redoView();
        else undoView();
      }
    },
    true,
  );
}

function turnKeyOf(n: TopoNode): string | null {
  if (n.turnKey) return n.turnKey;
  if (n.type === 'intent' && n.id.startsWith('i:')) return n.id.slice(2);
  return null;
}

function indexTopo(t: Topology): Pick<TState, 'byId' | 'out' | 'inn' | 'turnIntent' | 'sessionIdx'> {
  const byId = new Map(t.nodes.map((n) => [n.id, n]));
  const out = new Map<string, TopoEdge[]>();
  const inn = new Map<string, TopoEdge[]>();
  for (const e of t.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    (inn.get(e.to) ?? inn.set(e.to, []).get(e.to)!).push(e);
  }
  const turnIntent = new Map<string, string>();
  for (const n of t.nodes) if (n.type === 'intent') {
    const k = turnKeyOf(n);
    if (k) turnIntent.set(k, n.id);
  }
  const sessions = [...t.sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const sessionIdx = new Map(sessions.map((ss, i) => [ss.id, i]));
  return { byId, out, inn, turnIntent, sessionIdx };
}

/** The intent a node hangs off (its turn), or null. */
function intentOfNode(n: TopoNode, ix: Pick<TState, 'byId' | 'inn' | 'turnIntent'>): string | null {
  if (n.type === 'intent') return n.id;
  const k = turnKeyOf(n);
  const viaKey = k ? ix.turnIntent.get(k) : undefined;
  if (viaKey) return viaKey;
  for (const e of ix.inn.get(n.id) ?? []) {
    const src = ix.byId.get(e.from);
    if (src?.type === 'intent' && ['did', 'found', 'concluded', 'raised', 'checked'].includes(e.kind)) return src.id;
  }
  for (const e of ix.inn.get(n.id) ?? []) {
    const src = ix.byId.get(e.from);
    if (src && src.type !== 'intent' && src.type !== 'artifact' && src.type !== 'file') {
      const k2 = turnKeyOf(src);
      const via = k2 ? ix.turnIntent.get(k2) : undefined;
      if (via) return via;
    }
  }
  return null;
}

function sessionLabel(t: Topology, sid: string | null): string {
  if (!sid) return '';
  const ss = t.sessions.find((x) => x.id === sid);
  const first = t.nodes.filter((n) => n.type === 'intent' && n.sessionId === sid).sort((a, b) => a.time.localeCompare(b.time))[0];
  return truncate(ss?.title || first?.title || '未命名会话', 18);
}

function isContra(e: TopoEdge): boolean {
  return e.kind === 'supports' && !!e.label && /否定|矛盾|反驳|推翻|排除|不支持|contradict|refute/i.test(e.label);
}

function colRank(n: TopoNode): number {
  if (n.type === 'step') {
    const tg = n.tags[0] ?? '';
    if (tg === 'plan') return 0;
    if (tg === 'hypothesis' || tg === 'ruled-out' || tg === 'assumption') return 1;
    if (tg === 'fix' || tg === 'workaround' || tg === 'dead-end') return 5;
    return 2;
  }
  if (n.type === 'evidence') return 3;
  if (n.type === 'conclusion') return 4;
  return 6;
}


type TIndex = Pick<TState, 'byId' | 'out' | 'inn' | 'turnIntent' | 'sessionIdx'>;

/** Artifacts named only by a line range get a name from their code. */
function artifactTitle(n: TopoNode): string {
  return /第 \d+–\d+ 行$/.test(n.title) ? (codeGist(n.quote) ?? n.title) : n.title;
}

/** Evidence grouped by how it was found. */
function evidenceSource(tool: string | null): string {
  if (!tool) return '其他';
  if (tool === 'Bash') return '命令输出';
  if (tool === 'Read' || tool === 'NotebookRead') return '读文件';
  if (/Grep|Glob|Search/.test(tool)) return '搜索';
  if (/Fetch|Web/.test(tool)) return '网页';
  if (/Agent|Task|Subagent/.test(tool)) return '子任务';
  if (tool === 'AskUserQuestion') return '你的回答';
  return tool;
}

/** One line under an intent: when, how it went, how much happened. */
function intentGist(n: TopoNode): string {
  const parts = [fmtTime(n.time)];
  if (n.status && n.status !== 'ok') parts.push(TOPO_STATUS[n.status]);
  const m = n.metrics;
  if (m) {
    if (m.durationSec >= 30) parts.push(fmtDur(m.durationSec));
    if (m.edits) parts.push(`改 ${m.edits} 处`);
    else if (m.lookups) parts.push(`查 ${m.lookups} 次`);
    if (m.verified) parts.push('已验证');
  }
  return parts.join(' · ');
}

const CONCLUSION_GROUP: Partial<Record<Domain, string>> = { debug: '根因与结论', review: '审查发现', planning: '做出的决定', learning: '得到的答案' };

const OUT_KIND: Record<DeliverableKind, string> = { page: '页面', app: '应用', doc: '文档', deck: '演示', sheet: '表格', image: '图片', code: '代码', data: '数据', site: '站点', answer: '回答' };
const OUT_GROUP: Record<DeliverableKind, string> = { page: '页面与应用', app: '页面与应用', doc: '文档', deck: '演示文稿', sheet: '表格', image: '图片', code: '代码', data: '数据', site: '线上站点', answer: '对话里的回答' };

type PreviewKind = 'frame' | 'image' | 'text' | 'app' | 'editor' | 'none';

/** On a shared copy: local paths → the copied files next to the page. Null on the author's own pages. */
let shareFiles: Record<string, string> | null = null;

/** A local file as a link: on the author's machine its file:// URL; on a shared copy the copy, or nothing. */
function fileUrl(abs: string): string | null {
  if (shareFiles) return shareFiles[abs] ?? null;
  // Windows paths (C:\\Users\\…) become file:///C:/Users/…
  const p = abs.replace(/\\/g, '/');
  const drive = /^[A-Za-z]:\//.test(p);
  return `file://${drive ? '/' : ''}${p
    .split('/')
    .map((x, i) => (drive && i === 0 ? x : encodeURIComponent(x)))
    .join('/')}`;
}

function encodeRel(rel: string): string {
  return rel
    .split('/')
    .map((x) => encodeURIComponent(x))
    .join('/');
}

/** How a result can be looked at, and where. */
function dlPreview(t: Topology, d: TopoDeliverable): { kind: PreviewKind; href: string | null } {
  const ext = /\.[a-z0-9]+$/i.exec(d.entryRel ?? d.entry ?? '')?.[0]?.toLowerCase() ?? '';
  const local = d.entry && d.exists ? (t.live ? `${t.live.preview}${d.entryRel ? encodeRel(d.entryRel) : `@${encodeRel(d.entry)}`}` : fileUrl(d.entry)) : null;
  if (d.kind === 'site') return { kind: 'frame', href: d.url };
  if (d.kind === 'answer') return { kind: 'text', href: null };
  if (/^\.(html?|pdf|svg)$/.test(ext)) return { kind: local || d.url ? 'frame' : 'none', href: local ?? d.url };
  if (/^\.(png|jpe?g|gif|webp|avif)$/.test(ext)) return { kind: local ? 'image' : 'none', href: local };
  if (/^\.(md|mdx|txt|rst|csv|tsv|tex)$/.test(ext)) return { kind: local || d.excerpt ? 'text' : 'none', href: local };
  if (/^\.(docx?|pptx?|key|xlsx?|numbers|pages|rtf)$/.test(ext)) return { kind: local ? 'app' : 'none', href: local };
  if (d.entry && d.exists) {
    // A shared copy has no editor to open: show the copied file as text.
    if (shareFiles) return shareFiles[d.entry] ? { kind: 'text', href: shareFiles[d.entry]! } : { kind: 'none', href: null };
    return { kind: 'editor', href: `vscode://file${encodeURI(d.entry)}` };
  }
  return { kind: d.url ? 'frame' : 'none', href: d.url };
}

function dlLinkText(t: Topology, d: TopoDeliverable): string | null {
  if (d.kind === 'answer') return null;
  const k = dlPreview(t, d).kind;
  return k === 'none' ? null : k === 'app' || k === 'editor' ? '打开' : '预览';
}

/** Where a source opens: the page, the file (through the preview origin when live), the folder. */
function srcHref(t: Topology, x: TopoSource): string | null {
  if (x.kind === 'url') return x.detail;
  if (x.kind === 'file' || (x.kind === 'image' && /^([a-zA-Z]:)?[\\/]/.test(x.detail))) return t.live ? `${t.live.preview}@${encodeRel(x.detail)}` : fileUrl(x.detail);
  if (x.kind === 'dir') return t.live ? null : fileUrl(x.detail);
  return null;
}

function srcTag(x: TopoSource): string {
  if (x.kind === 'url') return x.title.startsWith('GitHub') ? 'GitHub' : '网页';
  if (x.kind === 'search') return '搜索';
  if (x.kind === 'image') return '图片';
  if (x.kind === 'dir') return '文件夹';
  const ext = /\.[a-z0-9]+$/i.exec(x.detail)?.[0]?.toLowerCase() ?? '';
  if (/^\.(md|mdx|txt|rst|docx?|pages|rtf)$/.test(ext)) return '文档';
  if (ext === '.pdf') return 'PDF';
  if (/^\.(png|jpe?g|gif|webp|svg|heic)$/.test(ext)) return '图片';
  if (/^\.(xlsx?|csv|tsv|numbers)$/.test(ext)) return '表格';
  if (/^\.(pptx?|key)$/.test(ext)) return '演示';
  if (/^\.(json|ya?ml|toml|xml)$/.test(ext)) return '数据';
  if (/^\.(html?|m?js|tsx?|jsx|css|py|go|rs|java|swift|sh|rb)$/.test(ext)) return '代码';
  return '文件';
}

function srcSub(x: TopoSource): string | null {
  const times = x.count > 1 ? (x.kind === 'url' ? `打开 ${x.count} 次` : x.kind === 'search' ? `搜了 ${x.count} 次` : `读了 ${x.count} 次`) : null;
  if (x.kind === 'file' || x.kind === 'dir') {
    const segs = x.detail.split('/').filter(Boolean);
    const dir = segs.slice(-3, -1).join('/');
    return [dir ? `…/${dir}` : null, times].filter(Boolean).join(' · ') || null;
  }
  if (x.kind === 'url') {
    try {
      return [new URL(x.detail).hostname.replace(/^www\./, ''), times].filter(Boolean).join(' · ');
    } catch {
      return times;
    }
  }
  return times;
}

/** Your words without the paths, links and image markers (those are listed as sources). */
/** Your words as written: without the markers the agent's input box wraps pasted text in. */
function cleanPrompt(s: string): string {
  return s.replace(/<\/?pasted_content\b[^>]*>\s*/g, '').trim();
}

function askTitle(prompt: string): string {
  const t = cleanPrompt(prompt)
    .replace(/(?:https?|file):\/\/[^\s<>"'`，。；、）)\]]+/g, ' ')
    .replace(/['"`「]?(?:\/(?:Users|home|Volumes|opt|srv|mnt|data|tmp)\/|~\/)[^\s'"`，。；）)」]+['"`」]?/g, ' ')
    .replace(/\[(?:图片|Image\s*#?\d*|Pasted text\s*#?\d*[^\]]*)\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，、。:：;；]+/, '')
    .trim();
  return t || (/\[(?:图片|Image #\d+)\]/.test(prompt) ? '（一张图片）' : '（一个链接或文件）');
}

/** A message with nothing new in it: "继续", "好的", a bare slash command. */
function isFiller(prompt: string): boolean {
  const p = cleanPrompt(prompt).replace(/\[图片\]/g, '').trim();
  if (/^\/[\w:.-]+$/.test(p)) return true;
  return /^(继续|接着(做|来)?|好的?呀?|可以|行|嗯+|对|是的?|ok|okay|yes|go on|continue|go ahead|开始吧?|继续吧)[。.!！~～\s]*$/i.test(p);
}

/** A message cut to its key point, until the observer names it: no politeness, numbering, paths or links. */
function ruleShort(prompt: string, max = 16): string {
  let t = askTitle(prompt).replace(/^[.…·\s'"`「」]+/, '');
  t = t.replace(/^[0-9一二三四五六七八九十]+[.、)）]\s*/, '');
  const FILL = /^(?:那么?|那你|你|您|请你?|麻烦你?|帮我|帮忙|我觉得|我想|我希望|我们|现在|然后|另外|以及|还有|并且|再|先|好的?|嗯|ok|就|也|可以|能不能|可不可以|是不是)[，,、：:\s]*/i;
  for (let i = 0; i < 4 && FILL.test(t); i++) t = t.replace(FILL, '');
  const m = /^(.{3,}?)[，,。！？!?；;：:\n]/.exec(t);
  const s = (m?.[1] ?? t).trim() || t;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A request in one short line: the observer's summary (or a rule title for "继续" and the like), else the first clause of your words. */
function askGist(n: TopoNode, max = 22): string {
  // The observer's title, or a rule title for a vague prompt ("继续" → "继续：改 app.js 等 5 个文件").
  const ruled = n.by === 'llm' || (n.quote ?? '').trim().length <= 10;
  const words = askTitle(n.quote ?? n.title).replace(/^[.…·\s'"`「」]+/, '');
  const t = ruled ? cleanPrompt(n.title) : (/^(.{4,48}?)[。！？!?；;\n]/.exec(words)?.[1] ?? words);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Outline results, steps and open problems on the current map, by tree ref (for panels and activation). */
interface OlEntry {
  kind: 'result' | 'step' | 'open';
  title: string;
  detail: string;
  intentIds: string[];
  /** Files the step's requests changed (within its result). */
  files: string[];
  stepKind?: OutlineStepKind;
  resultKind?: OutlineResultKind;
  /** The result a step belongs to. */
  result: string | null;
  status: TopoOutlineResult['status'] | null;
  members?: string[];
}
const olIndex = new Map<string, OlEntry>();
/** For each request, the outline steps on the map that came from it. */
const olByIntent = new Map<string, string[]>();
/** Each request's short title as shown on the left. */
const inputTitles = new Map<string, string>();

const OL_STEP: Record<OutlineStepKind, string> = { research: '调研', design: '设计', build: '实现', fix: '修复', investigate: '排查', verify: '验证', release: '发布', decide: '决定', write: '撰写' };
/** Which of a result's pieces stands for it (the one worth previewing first). */
const PREVIEW_ORDER: DeliverableKind[] = ['page', 'app', 'site', 'deck', 'doc', 'sheet', 'image', 'data', 'code', 'answer'];
const RESULT_TAG: Record<OutlineResultKind, string> = { deliverable: '成果', decision: '决定', finding: '发现', answer: '回答' };
const RESULT_STATUS: Record<TopoOutlineResult['status'], string> = { done: '完成', partial: '部分完成', failed: '没做成', unclear: '状态不明' };
/** A run of requests of one kind of work, as one step (before the observer has outlined the session). */
const PHASE_TITLE: Record<Domain, string> = {
  build: '实现',
  debug: '排查与修复',
  review: '审查',
  refactor: '重构',
  test: '测试',
  ops: '提交与发布',
  analysis: '分析调研',
  writing: '撰写',
  design: '设计',
  learning: '问答',
  planning: '规划',
  other: '其他',
};

/**
 * The work map: your requests and the material the work drew on, on the left;
 * the hub (the project, or one session); on the right every result — pages,
 * documents, code, conclusions — each opening into the key steps that made
 * it, and from there into the thinking, evidence and checks of each step.
 */
function workMapTree(t: Topology, ix: TIndex, only: string[] | null, risks: Risk[]): { root: MNode; links: MLink[] } {
  const ms = (iso: string): number => Date.parse(iso) || 0;
  const byId = ix.byId;
  const intentsBy = new Map<string, TopoNode[]>();
  const kidsOf = new Map<string, TopoNode[]>();
  for (const n of t.nodes) {
    if (n.type === 'intent') {
      const k = n.sessionId ?? '';
      (intentsBy.get(k) ?? intentsBy.set(k, []).get(k)!).push(n);
      continue;
    }
    if (n.type === 'artifact' || n.type === 'file') continue;
    const iid = intentOfNode(n, ix);
    if (iid) (kidsOf.get(iid) ?? kidsOf.set(iid, []).get(iid)!).push(n);
  }
  for (const l of intentsBy.values()) l.sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  const touched = new Map<string, Map<string, TopoEdgeKind>>();
  for (const e of t.edges) {
    if (e.kind !== 'made' && e.kind !== 'changed') continue;
    const to = byId.get(e.to);
    const from = byId.get(e.from);
    if (!to || !from || (to.type !== 'artifact' && to.type !== 'file')) continue;
    const iid = intentOfNode(from, ix);
    if (!iid) continue;
    const m = touched.get(iid) ?? touched.set(iid, new Map()).get(iid)!;
    if (m.get(to.id) !== 'made') m.set(to.id, e.kind);
  }

  // Which sessions, and which requests, the map covers.
  const sess = t.sessions.filter((ss) => intentsBy.has(ss.id)).sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  const known = new Set(sess.map((ss) => ss.id));
  const stray = [...intentsBy.keys()].filter((k) => !known.has(k));
  const all: [string, TopoSession | undefined][] = [...sess.map((ss) => [ss.id, ss] as [string, TopoSession]), ...stray.map((k) => [k, undefined] as [string, undefined])];
  const pick = only ? all.filter(([id]) => only.includes(id)) : all;
  const asks = pick.flatMap(([id]) => intentsBy.get(id) ?? []);
  const keep = new Set(asks.map((n) => n.id));

  const placed = new Set<string>();
  const tid = (ref: string, scope: string): string => {
    if (!placed.has(ref)) {
      placed.add(ref);
      return ref;
    }
    return `${ref}~${scope}`;
  };
  const minTime = (kids: MNode[]): number => kids.reduce((m, k) => (k.time && (!m || k.time < m) ? k.time : m), 0);
  const group = (id: string, title: string, sub: string | null, cat: string, kids: MNode[], extra: Partial<MNode> = {}): MNode =>
    mnode({ id, kind: 'group', title, sub, cls: `mg mg-${cat}`, kids, time: minTime(kids), tip: sub ? `${title}\n${sub}` : title, ...extra });
  /** One item stays itself; two or more fold under a group. */
  const fold = (id: string, title: string, sub: string | null, cat: string, kids: MNode[], extra: Partial<MNode> = {}): MNode[] => (kids.length > 1 ? [group(id, title, sub, cat, kids, extra)] : kids);
  /** Many items of a few kinds: fold each kind with 2+ items into its own group. */
  const byKind = (scope: string, items: { key: string; label: string; node: MNode }[], cat: string, min = 7): MNode[] => {
    if (items.length < min) return items.map((x) => x.node);
    const m = new Map<string, { label: string; nodes: MNode[] }>();
    for (const x of items) (m.get(x.key) ?? m.set(x.key, { label: x.label, nodes: [] }).get(x.key)!).nodes.push(x.node);
    if (m.size < 2 || [...m.values()].every((g) => g.nodes.length < 2)) return items.map((x) => x.node);
    return [...m].map(([k, g]) => (g.nodes.length === 1 ? g.nodes[0]! : group(`${scope}:${k}`, g.label, null, cat, g.nodes)));
  };

  const item = (n: TopoNode, scope: string, domain: Domain): MNode => {
    const st = n.status;
    let tag: string | null = null;
    let sub: string | null = null;
    let title = n.title;
    let cls = `tn tn-${n.type} st-${st ?? 'none'}`;
    switch (n.type) {
      case 'step':
        tag = STEP_TAG[n.tags[0] ?? ''] ?? '步骤';
        cls += ` sg-${n.tags[0] ?? 'step'}`;
        break;
      case 'evidence': {
        tag = n.tool ? (TOOL_TAG[n.tool] ?? n.tool.slice(0, 4)) : '证据';
        const q = (n.quote ?? '').split('\n').find((ln) => ln.trim());
        sub = q ? q.trim() : null;
        cls += ` tool-${(n.tool ?? 'x').toLowerCase()}${n.tags.includes('contradicts') ? ' ev-contra' : ''}`;
        break;
      }
      case 'conclusion':
        tag = domain === 'debug' ? '根因' : domain === 'review' ? '发现' : domain === 'planning' ? '决定' : '结论';
        break;
      case 'check':
        tag = st === 'fail' ? '✗' : st === 'ok' ? '✓' : st === 'partial' ? '½' : '?';
        break;
      case 'issue':
        tag = '!';
        break;
      case 'artifact':
        tag = UNIT_KIND[n.tags[0] as UnitKind] ?? '构件';
        title = artifactTitle(n);
        cls = `tn tn-artifact mm-art uk-${n.tags[0] ?? 'block'} imp-${n.importance ?? 'x'} st-${st ?? 'none'}`;
        sub = [n.importance === 3 ? '核心' : null, n.touches > 1 ? `改过 ${n.touches} 次` : null].filter(Boolean).join(' · ') || null;
        break;
      case 'file':
        tag = '文件';
        title = basename(n.file ?? n.title);
        cls = 'tn mm-file';
        sub = n.touches > 1 ? `改过 ${n.touches} 次` : null;
        break;
    }
    if (n.notice) cls += ' has-notice';
    if (n.by === 'llm') cls += ' by-llm';
    return mnode({
      id: tid(n.id, scope),
      ref: n.id,
      kind: 'item',
      title,
      digest: n.type !== 'file' && n.detail && n.detail !== n.title ? n.detail : null,
      sub,
      tag,
      cls,
      tip: `${TOPO_TYPE[n.type]}：${n.title}${n.detail ? `\n${truncate(n.detail, 160)}` : ''}`,
      hay: `${n.title} ${n.detail ?? ''} ${n.quote ?? ''} ${n.tool ?? ''} ${n.file ?? ''}`,
      time: ms(n.time),
      pulse: st === 'working',
    });
  };

  const pieces = (scope: string, arts: TopoNode[], d: Domain, itemScope: string): MNode[] =>
    foldPieces(
      scope,
      [...arts]
        .sort((a, b) => (b.importance ?? 2) - (a.importance ?? 2) || b.touches - a.touches || a.time.localeCompare(b.time))
        .map((a) => ({ section: a.tags.find((x) => x.startsWith('§'))?.slice(1) ?? null, kind: a.tags[0] ?? 'block', kindLabel: UNIT_KIND[a.tags[0] as UnitKind] ?? '片段', node: item(a, itemScope, d) })),
      'file',
      9,
    );

  const pathOf = (x: TopoNode): string => x.file ?? (x.type === 'file' ? x.id.slice(2) : x.id.slice(2).split('#')[0]!);
  const byImportance = (a: TopoNode, b: TopoNode): number => (b.importance ?? 2) - (a.importance ?? 2) || b.touches - a.touches || a.time.localeCompare(b.time);

  /** What a set of requests changed, limited to one result's files: files, each with its pieces. */
  const changes = (iids: string[], d: Domain, scope: string, files: Set<string> | null): { kids: MNode[]; digest: string; nFiles: number; nArts: number } => {
    const byFile = new Map<string, { file: TopoNode | null; arts: Map<string, TopoNode> }>();
    for (const iid of iids) {
      for (const id of touched.get(iid)?.keys() ?? []) {
        const x = byId.get(id)!;
        const path = pathOf(x);
        if (files && !files.has(`f:${path}`)) continue;
        const g = byFile.get(path) ?? byFile.set(path, { file: null, arts: new Map() }).get(path)!;
        if (x.type === 'file') g.file = x;
        else g.arts.set(x.id, x);
      }
    }
    if (!byFile.size) return { kids: [], digest: '', nFiles: 0, nArts: 0 };
    const gs = `${scope}:chg`;
    let nArts = 0;
    const out: MNode[] = [];
    const sorted = [...byFile].sort((a, b) => b[1].arts.size - a[1].arts.size || a[0].localeCompare(b[0]));
    for (const [path, g] of sorted) {
      const fileRef = g.file?.id ?? `f:${path}`;
      if (!g.arts.size) {
        out.push(g.file ? item(g.file, scope, d) : mnode({ id: tid(fileRef, scope), ref: fileRef, kind: 'item', title: basename(path), tag: '文件', cls: 'tn mm-file', hay: path, tip: path }));
        continue;
      }
      nArts += g.arts.size;
      const arts = [...g.arts.values()].sort(byImportance);
      out.push(group(tid(fileRef, scope), basename(path), `${g.arts.size} 个构件`, 'file', pieces(`${gs}:${path}`, arts, d, scope), { ref: fileRef, tag: '文件', hay: path, tip: path, digest: joinNames(arts.slice(0, 5).map(artifactTitle)) }));
    }
    // One file: its pieces stand for it.
    const kids = out.length === 1 && out[0]!.kind === 'group' ? out[0]!.kids : out;
    const digest =
      joinNames(
        sorted.slice(0, 3).map(([path, g]) => {
          const top = [...g.arts.values()].sort(byImportance).slice(0, 2).map(artifactTitle);
          return top.length ? `${basename(path)}（${top.join('、')}）` : basename(path);
        }),
      ) + (sorted.length > 3 ? ` 等 ${sorted.length} 个文件` : '');
    return { kids, digest, nFiles: byFile.size, nArts };
  };

  /** What a set of requests amounts to, for a card's fact line. */
  interface Facts {
    how: number;
    ev: number;
    contra: number;
    paths: string[];
    checks: number;
    failed: number;
  }
  const recordOf = (iids: string[]): TopoNode[] => [...new Set(iids)].flatMap((i) => kidsOf.get(i) ?? []);
  const noted = (k: TopoNode): boolean => k.by === 'llm' || k.tags.includes('dead-end');
  const factsOf = (iids: string[], files: Set<string> | null): Facts => {
    const kids = recordOf(iids);
    const evs = kids.filter((k) => k.type === 'evidence' && noted(k));
    const checks = kids.filter((k) => k.type === 'check');
    const paths = new Set<string>();
    for (const i of new Set(iids))
      for (const id of touched.get(i)?.keys() ?? []) {
        const p = pathOf(byId.get(id)!);
        if (!files || files.has(`f:${p}`)) paths.add(p);
      }
    return { how: kids.filter((k) => k.type === 'step' && noted(k)).length, ev: evs.length, contra: evs.filter((e) => e.tags.includes('contradicts')).length, paths: [...paths], checks: checks.length, failed: checks.filter((c) => c.status === 'fail').length };
  };
  const factLine = (f: Facts, o: { steps?: number; subs?: number } = {}): string | null =>
    [
      o.steps ? `${o.steps} 步` : null,
      o.subs ? `${o.subs} 个子步骤` : null,
      f.paths.length ? `改 ${basename(f.paths[0]!)}${f.paths.length > 1 ? ` 等 ${f.paths.length} 个文件` : ''}` : null,
      f.checks ? (f.failed ? `检查 ${f.failed} 项没过` : `检查 ${f.checks} 项通过`) : null,
      f.ev ? `依据 ${f.ev}${f.contra ? `（${f.contra} 条否定）` : ''}` : null,
      !o.subs && !o.steps && f.how ? `做法 ${f.how}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || null;

  /**
   * A step's children are its dimensions: 做法 (its sub-steps and recorded approach), 依据, 改了什么, 检查.
   * A dimension that is alone needs no heading: its items hang straight off the step.
   */
  const details = (iids: string[], scope: string, files: Set<string> | null, subs: MNode[] = [], o: { how?: boolean; changes?: boolean; grouped?: boolean } = {}): MNode[] => {
    const its = [...new Set(iids)].map((i) => byId.get(i)).filter(isDefined);
    const d = its[0]?.domain ?? 'other';
    const kids = recordOf(its.map((n) => n.id));
    const of = (type: TopoNodeType, llmOnly: boolean): TopoNode[] => kids.filter((k) => k.type === type && (!llmOnly || noted(k))).sort((a, b) => colRank(a) - colRank(b) || a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
    const gid = (cat: string): string => `g:${scope}:${cat}`;
    const dims: { id: string; title: string; sub: string | null; cat: string; kids: MNode[]; digest: string }[] = [];
    const how = of('step', true);
    const label = (x: TopoNode): string => STEP_TAG[x.tags[0] ?? ''] ?? '步骤';
    if (subs.length || (how.length && o.how !== false)) {
      const recorded = byKind(gid('how'), how.map((x) => ({ key: x.tags[0] ?? 'step', label: label(x), node: item(x, scope, d) })), 'steps');
      dims.push({ id: gid('how'), title: '做法', sub: [subs.length ? `${subs.length} 个子步骤` : null, how.length ? tally(how, label) : null].filter(Boolean).join(' · ') || null, cat: 'steps', kids: [...subs, ...recorded], digest: joinNames([...subs.map((x) => x.title), ...how.map((x) => x.title)], '；') });
    }
    const ev = of('evidence', true);
    if (ev.length) {
      const contra = ev.filter((e) => e.tags.includes('contradicts')).length;
      dims.push({ id: gid('ev'), title: '依据', sub: [tally(ev, (e) => evidenceSource(e.tool), 3), contra ? `${contra} 条否定` : null].filter(Boolean).join(' · '), cat: 'ev', kids: ev.map((e) => item(e, scope, d)), digest: joinNames(ev.slice(0, 3).map((e) => e.title), '；') });
    }
    const chg = o.changes === false ? { kids: [], digest: '', nFiles: 0, nArts: 0 } : changes(its.map((n) => n.id), d, scope, files);
    if (chg.kids.length) dims.push({ id: `${scope}:chg`, title: '改了什么', sub: `${chg.nFiles} 个文件${chg.nArts ? ` · ${chg.nArts} 个构件` : ''}`, cat: 'chg', kids: chg.kids, digest: chg.digest });
    const checks = of('check', false);
    if (checks.length) {
      const failed = checks.filter((c) => c.status === 'fail').length;
      dims.push({ id: gid('check'), title: '检查', sub: failed ? `${failed} 项最后没通过` : `${checks.length} 项都通过了`, cat: 'check', kids: checks.map((c) => item(c, scope, d)), digest: joinNames(checks.slice(0, 4).map((c) => `${c.status === 'fail' ? '✗' : c.status === 'ok' ? '✓' : '·'} ${c.title}`), '  ') });
    }
    if (dims.length === 1 && !o.grouped) return dims[0]!.kids;
    return dims.map((x) => group(x.id, x.title, x.sub, x.cat, x.kids, { digest: x.digest || null }));
  };

  /** A request as a step, named by what it did (the observer's summary, else the record): never by your words. */
  const doneTitle = (n: TopoNode, files: Set<string> | null): string => {
    if (n.by === 'llm') return n.title;
    const hit = [...(touched.get(n.id) ?? new Map<string, TopoEdgeKind>())].map(([id, k]) => ({ x: byId.get(id)!, k })).filter(({ x }) => !files || files.has(`f:${pathOf(x)}`));
    const made = hit.length > 0 && hit.every((h) => h.k === 'made');
    const named = hit
      .filter(({ x }) => x.type === 'artifact' && x.by === 'llm')
      .sort((a, b) => (b.x.importance ?? 2) - (a.x.importance ?? 2) || b.x.weight - a.x.weight)
      .map(({ x }) => x.title);
    const names = [...new Set(hit.map(({ x }) => basename(x.file ?? x.title)))];
    if (named.length) return `${made ? '新建' : '修改'}${[...new Set(named)].slice(0, 2).join('、')}${named.length > 2 ? ' 等' : ''}`;
    if (names.length) return `${made ? '新建' : '修改'} ${names[0]}${names.length > 1 ? ` 等 ${names.length} 个文件` : ''}`;
    const did = /：(.+)$/.exec(n.title)?.[1];
    return did ?? DOMAIN_NAME[n.domain ?? 'other'];
  };

  /** One request as a step on the right (when the observer hasn't outlined its session yet). */
  const ruleStep = (n: TopoNode, scope: string, files: Set<string> | null): MNode =>
    mnode({
      id: tid(n.id, scope),
      ref: n.id,
      kind: 'intent',
      title: doneTitle(n, files),
      digest: n.by === 'llm' && n.detail ? n.detail : null,
      sub: [n.by === 'llm' ? null : fmtTime(n.time), factLine(factsOf([n.id], files))].filter(Boolean).join(' · ') || intentGist(n),
      tag: DOMAIN_SHORT[n.domain ?? 'other'],
      cls: `tn tn-intent dm-${n.domain ?? 'other'} st-${n.status ?? 'ok'}${n.by === 'llm' ? ' by-llm' : ''}`,
      tip: n.title,
      hay: `${n.quote ?? ''} ${n.detail ?? ''}`,
      time: ms(n.time),
      pulse: n.status === 'working',
      kids: details([n.id], `${scope}>${n.id}`, files),
    });

  /** Rule steps for a result: back-to-back requests of one kind of work fold into one step. */
  const ruleSteps = (its: TopoNode[], scope: string, files: Set<string> | null): MNode[] => {
    const runs: TopoNode[][] = [];
    for (const n of [...its].sort((a, b) => a.time.localeCompare(b.time))) {
      const last = runs[runs.length - 1];
      if (last && (last[0]!.domain ?? 'other') === (n.domain ?? 'other')) last.push(n);
      else runs.push([n]);
    }
    return runs.map((run) => {
      if (run.length === 1) return ruleStep(run[0]!, scope, files);
      const d = run[0]!.domain ?? 'other';
      const kids = run.map((n) => ruleStep(n, scope, files));
      return group(`ph:${scope}:${run[0]!.id}`, PHASE_TITLE[d], `${run.length} 次 · ${fmtTime(run[0]!.time)}`, 'steps', kids, { kind: 'phase', tag: DOMAIN_SHORT[d], digest: joinNames(kids.map((k) => k.title), ' → ') });
    });
  };

  // ---- right: results, each opening into the key steps that made it
  olIndex.clear();
  olByIntent.clear();
  inputTitles.clear();
  const outlines = (t.outlines ?? []).filter((o) => pick.some(([id]) => id === o.sessionId));
  const olInput = new Map<string, { title: string; domain: Domain | null; keep: boolean }>();
  for (const o of outlines) for (const [iid, v] of Object.entries(o.inputs)) olInput.set(iid, v);
  const olTheme = new Map<string, string>();
  for (const o of outlines) for (const th of o.themes ?? []) for (const iid of th.intentIds) olTheme.set(iid, th.title);
  /** Requests an outline already covers (later ones arrived after it was made). */
  const outlined = new Set(olInput.keys());
  const dropped = new Set(outlines.flatMap((o) => o.drop));
  const dls = (t.deliverables ?? []).filter((d) => (d.kind === 'site' ? !only : d.intentIds.some((i) => keep.has(i))) && !dropped.has(d.id) && !(d.kind === 'answer' && byId.get(d.intentIds[0] ?? '')?.domain === 'ops'));
  const dlById = new Map(dls.map((d) => [d.id, d]));
  const timeOf = (iids: string[]): number => iids.reduce((m, i) => Math.min(m, ms(byId.get(i)?.time ?? '') || Infinity), Infinity);
  /** Results each request led to (tree refs), and their titles: for hover links and the input cards. */
  const led = new Map<string, string[]>();
  const addLed = (iid: string, ref: string): void => {
    if (!keep.has(iid)) return;
    const l = led.get(iid) ?? led.set(iid, []).get(iid)!;
    if (!l.includes(ref)) l.push(ref);
  };
  const titleOf = new Map<string, string>();

  interface Res {
    key: string;
    title: string;
    summary: string | null;
    kind: OutlineResultKind;
    status: TopoOutlineResult['status'] | null;
    dls: TopoDeliverable[];
    steps: TopoOutlineStep[];
    /** Requests not in any outline (new since, or the session has none): rule steps. */
    extra: TopoNode[];
    rank: number;
    /** The session it came from (outlined results only). */
    sid: string | null;
    /** The observer's call: on the main line or not (null: decide by kind and status). */
    core: boolean | null;
  }
  const res = new Map<string, Res>();
  const claimed = new Set<string>();
  const sessRank = new Map(pick.map(([id], i) => [id, i]));
  for (const o of outlines) {
    o.results.forEach((r, i) => {
      const ds = r.refs
        .map((x) => dlById.get(x))
        .filter(isDefined)
        .sort((a, b) => PREVIEW_ORDER.indexOf(a.kind) - PREVIEW_ORDER.indexOf(b.kind));
      for (const x of r.refs) claimed.add(x);
      const key = ds[0]?.id ?? r.id;
      const rank = (sessRank.get(o.sessionId) ?? 0) * 100 + i;
      const ex = res.get(key);
      if (ex) {
        // The same result in another session: newest naming wins, steps add up.
        if (rank < ex.rank) Object.assign(ex, { title: r.title, summary: r.summary, status: r.status, rank });
        if (r.core !== undefined) ex.core = (ex.core ?? false) || r.core;
        for (const d of ds) if (!ex.dls.includes(d)) ex.dls.push(d);
        ex.steps.push(...r.steps);
      } else res.set(key, { key, title: r.title, summary: r.summary || null, kind: r.kind, status: r.status, dls: ds, steps: [...r.steps], extra: [], rank, sid: o.sessionId, core: r.core ?? null });
    });
  }
  // Results the outlines don't cover: deliverables (and newer requests on outlined ones).
  for (const d of dls) {
    const fresh = d.intentIds.filter((i) => keep.has(i) && !outlined.has(i)).map((i) => byId.get(i)).filter(isDefined);
    if (claimed.has(d.id)) {
      if (!fresh.length) continue;
      const owner = [...res.values()].find((r) => r.dls.includes(d));
      if (owner) owner.extra.push(...fresh.filter((n) => !owner.extra.includes(n)));
      continue;
    }
    if (!fresh.length && d.intentIds.some((i) => outlined.has(i))) continue; // the outline left it out on purpose
    const its = d.intentIds.filter((i) => keep.has(i)).map((i) => byId.get(i)).filter(isDefined);
    res.set(d.id, { key: d.id, title: d.title, summary: null, kind: d.kind === 'answer' ? 'answer' : 'deliverable', status: null, dls: [d], steps: [], extra: its, rank: 10_000 + res.size, sid: null, core: null });
  }
  // Conclusions the observer drew in sessions it hasn't outlined.
  const loose = t.nodes.filter((n) => n.type === 'conclusion' && !claimed.has(n.id) && keep.has(intentOfNode(n, ix) ?? '') && !outlined.has(intentOfNode(n, ix) ?? '')).sort((a, b) => a.time.localeCompare(b.time));
  const answered = new Set(dls.filter((d) => d.kind === 'answer').flatMap((d) => d.intentIds));

  const isAux = (d: TopoDeliverable): boolean => d.kind === 'code' && /(^|\/)(_[^/]*|\.[^/]+|tmp|temp|scratch|work|tools?|scripts?)\/?$/i.test(d.path);

  /** What a result is made of: its files, each with its pieces. */
  const comp = (d: TopoDeliverable): MNode[] => {
    const files = d.fileIds.map((id) => byId.get(id)).filter(isDefined);
    const sc = `${d.id}:comp`;
    let arts = 0;
    const fileNodes = files.map((f) => {
      const as = (ix.out.get(f.id) ?? []).filter((e) => e.kind === 'contains').map((e) => byId.get(e.to)).filter(isDefined);
      arts += as.length;
      if (!as.length) return item(f, sc, 'build');
      const kids = pieces(`c:${d.id}:${f.id}`, as, 'build', sc);
      return group(tid(f.id, sc), basename(f.file ?? f.title), [`${as.length} 个构件`, f.touches > 1 ? `改过 ${f.touches} 次` : null].filter(Boolean).join(' · '), 'file', kids, {
        ref: f.id,
        tag: '文件',
        hay: f.file ?? f.title,
        tip: f.file ?? f.title,
        digest: joinNames(kids.slice(0, 6).map((k) => k.title)),
      });
    });
    // A single file with nothing inside it says no more than the result itself.
    if (!fileNodes.length || (files.length === 1 && !arts)) return [];
    const kids = fileNodes.length === 1 && fileNodes[0]!.kind === 'group' ? fileNodes[0]!.kids : fileNodes;
    const digest = fileNodes.length === 1 ? joinNames(kids.slice(0, 6).map((k) => k.title)) : joinNames(fileNodes.slice(0, 4).map((f) => (f.kids.length ? `${f.title}（${f.kids.slice(0, 2).map((k) => k.title).join('、')}）` : f.title)));
    return [group(`comp:${d.id}`, '组成', [files.length > 1 ? `${files.length} 个文件` : basename(files[0]!.file ?? files[0]!.title), arts ? `${arts} 个构件` : null].filter(Boolean).join(' · '), 'comp', kids, { digest })];
  };

  const dlMeta = (d: TopoDeliverable, nSteps: number): string =>
    [
      d.kind === 'site' ? '线上地址' : d.kind === 'answer' ? `${(d.excerpt ?? '').length} 字` : d.created ? '新建' : '修改',
      d.fileIds.length > 1 ? `${d.fileIds.length} 个文件` : null,
      nSteps > 1 ? `${nSteps} 步` : null,
      d.url && d.kind !== 'site' ? '已上线' : null,
      !d.exists ? '已不在原处' : null,
      d.lastTime ? fmtAgo(d.lastTime) : null,
    ]
      .filter(Boolean)
      .join(' · ');

  /** The first telling line of a result's text (a document's opening, an answer's first sentence). */
  const opening = (d: TopoDeliverable | null): string | null => {
    const ln = (d?.excerpt ?? '')
      .split('\n')
      .map((x) => x.replace(/^[#>*\-\s|]+/, '').replace(/\*\*|`/g, '').trim())
      .find((x) => x.length > 6 && !/^[-:|\s]+$/.test(x));
    return ln ?? null;
  };

  /** A sub-step from the outline: a leaf under its step's 做法. */
  const olSub = (k: TopoOutlineStep, scope: string, files: Set<string> | null, result: string): MNode => {
    const its = k.intentIds.filter((i) => keep.has(i));
    olIndex.set(k.id, { kind: 'step', title: k.title, detail: k.detail, intentIds: its, files: factsOf(its, files).paths, stepKind: k.kind, result, status: null });
    for (const i of its) (olByIntent.get(i) ?? olByIntent.set(i, []).get(i)!).push(k.id);
    return mnode({
      id: tid(k.id, scope),
      ref: k.id,
      kind: 'item',
      title: k.title,
      digest: k.detail || null,
      tag: OL_STEP[k.kind],
      cls: `tn tn-step ol-sub sk-${k.kind} by-llm`,
      tip: `${k.title}${k.detail ? `\n${k.detail}` : ''}`,
      hay: k.detail,
      time: Number.isFinite(timeOf(its)) ? timeOf(its) : 0,
    });
  };

  /** A key step from the outline: what it did on the card; its dimensions (做法 / 依据 / 改了什么 / 检查) under it. */
  const stepIntents = (s: TopoOutlineStep): string[] => [...new Set([...s.intentIds, ...s.kids.flatMap((k) => k.intentIds)])].filter((i) => keep.has(i));
  const olStep = (s: TopoOutlineStep, scope: string, files: Set<string> | null, result: string, shared: Set<string> = new Set()): MNode => {
    const its = s.intentIds.filter((i) => keep.has(i));
    const subs = s.kids.map((k) => olSub(k, scope, files, result));
    const all = stepIntents(s);
    // A request behind several steps can't be split between them: its record hangs off the result, once.
    const own = all.filter((i) => !shared.has(i));
    const f = factsOf(own, files);
    olIndex.set(s.id, { kind: 'step', title: s.title, detail: s.detail, intentIds: all, files: factsOf(all, files).paths, stepKind: s.kind, result, status: null });
    for (const i of its) (olByIntent.get(i) ?? olByIntent.set(i, []).get(i)!).push(s.id);
    return mnode({
      id: tid(s.id, scope),
      ref: s.id,
      kind: 'intent',
      title: s.title,
      digest: s.detail || null,
      sub: factLine(f, { subs: subs.length }),
      tag: OL_STEP[s.kind],
      cls: `tn tn-intent ol-step sk-${s.kind} by-llm`,
      tip: `${s.title}${s.detail ? `\n${s.detail}` : ''}`,
      hay: `${s.detail} ${all.map((i) => byId.get(i)?.quote ?? '').join(' ')}`,
      time: Number.isFinite(timeOf(all)) ? timeOf(all) : 0,
      pulse: all.some((i) => byId.get(i)?.status === 'working'),
      kids: details(own, `${scope}>${s.id}`, files, subs),
    });
  };

  const memberNode = (d: TopoDeliverable, scope: string): MNode =>
    mnode({
      id: tid(d.id, scope),
      ref: d.id,
      kind: 'item',
      title: d.title,
      digest: opening(d),
      sub: dlMeta(d, 0),
      tag: OUT_KIND[d.kind],
      cls: `mm-out mm-member ok-${d.kind}${d.exists ? '' : ' gone'}`,
      link: dlLinkText(t, d),
      tip: `${OUT_KIND[d.kind]}：${d.title}\n${d.path}`,
      hay: `${d.path} ${d.url ?? ''}`,
      time: ms(d.time),
      kids: comp(d),
    });

  /**
   * A result: what it is on the card (the observer's summary, its facts); its dimensions under it —
   * 关键步骤 (how it was made), 包含 (its parts), 组成 (its files). A dimension that is alone hangs straight off it.
   */
  const resultNode = (r: Res): MNode => {
    const main = r.dls.length === 1 ? r.dls[0]! : null;
    const files = r.dls.length ? new Set(r.dls.flatMap((d) => d.fileIds)) : null;
    const uses = new Map<string, number>();
    for (const s of r.steps) for (const i of stepIntents(s)) uses.set(i, (uses.get(i) ?? 0) + 1);
    const shared = new Set([...uses].filter(([, n]) => n > 1).map(([i]) => i));
    const steps = [...r.steps].sort((a, b) => timeOf(a.intentIds) - timeOf(b.intentIds)).map((s) => olStep(s, r.key, files, r.title, shared));
    const extra = r.extra.filter((n) => keep.has(n.id));
    steps.push(...ruleSteps(extra, r.key, files));
    const members = r.dls.length > 1 ? r.dls.map((d) => memberNode(d, r.key)) : [];
    const made = main ? comp(main) : [];
    // The shared requests' evidence and checks belong to the result as a whole (their files are its 组成 already).
    const common = shared.size ? details([...shared], `${r.key}>shared`, files, [], { how: false, changes: !made.length && !members.length, grouped: true }) : [];
    const others = [...common, ...(members.length ? [group(`mem:${r.key}`, '包含', tally(r.dls, (d) => OUT_KIND[d.kind], 3), 'out', members, { digest: joinNames(r.dls.map((d) => d.title)) })] : []), ...made];
    const chain = joinNames(
      steps.map((x) => x.title),
      ' → ',
    );
    const kids = steps.length && others.length ? [group(`st:${r.key}`, '关键步骤', `${steps.length} 步`, 'steps', steps, { digest: chain }), ...others] : [...steps, ...others];
    const lead = main ?? r.dls[0] ?? null;
    const ref = lead ? lead.id : r.key;
    for (const s of r.steps) for (const i of [...s.intentIds, ...s.kids.flatMap((k) => k.intentIds)]) addLed(i, ref);
    for (const n of extra) addLed(n.id, ref);
    titleOf.set(ref, r.title);
    // A decision or finding is named as one even when what records it is a reply in the chat.
    const tag = r.kind === 'decision' || r.kind === 'finding' || !lead ? RESULT_TAG[r.kind] : OUT_KIND[lead.kind];
    if (r.summary || !main) olIndex.set(ref, { kind: 'result', title: r.title, detail: r.summary ?? '', intentIds: [...led.entries()].filter(([, v]) => v.includes(ref)).map(([k]) => k), files: [], result: r.title, status: r.status, resultKind: r.kind, members: r.dls.map((d) => d.id) });
    const allIts = [...new Set([...r.steps.flatMap((s) => [...s.intentIds, ...s.kids.flatMap((k) => k.intentIds)]), ...extra.map((n) => n.id)])].filter((i) => keep.has(i));
    const f = factsOf(allIts, files);
    const status = r.status && r.status !== 'done' ? RESULT_STATUS[r.status] : null;
    return mnode({
      id: tid(ref, 'out'),
      ref,
      kind: 'out',
      title: r.title,
      // What it is; without the observer's summary, its opening text, else how it was made.
      digest: r.summary || opening(lead) || (steps.length > 1 ? chain : null),
      sub: [status, factLine(f, { steps: steps.length }) ?? (main ? dlMeta(main, steps.length) : null)].filter(Boolean).join(' · ') || null,
      tag,
      cls: `mm-out ok-${lead?.kind ?? r.kind}${lead && !lead.exists ? ' gone' : ''}${lead?.url ? ' has-url' : ''}${r.status && r.status !== 'done' ? ` rs-${r.status}` : ''}`,
      link: lead ? dlLinkText(t, lead) : null,
      tip: `${tag}：${r.title}${r.summary ? `\n${r.summary}` : ''}${main ? `\n${main.path}` : ''}`,
      hay: `${r.summary ?? ''} ${r.dls.map((d) => `${d.path} ${d.excerpt ?? ''}`).join(' ')}`,
      time: Math.min(...r.dls.map((d) => ms(d.time)).filter((x) => x > 0), Number.isFinite(timeOf(allIts)) ? timeOf(allIts) : Infinity) || 0,
      far: r.title,
      kids,
    });
  };

  // Conclusions the observer drew where there is no outline yet: each its own result.
  const conclNode = (c: TopoNode): MNode => {
    const iid = intentOfNode(c, ix)!;
    const it = byId.get(iid);
    const d = it?.domain ?? 'other';
    const sc = `c>${c.id}`;
    const ev = (ix.inn.get(c.id) ?? []).filter((e) => e.kind === 'supports').map((e) => byId.get(e.from)).filter(isDefined);
    const steps = (kidsOf.get(iid) ?? []).filter((k) => k.type === 'step' && k.by === 'llm').sort((a, b) => colRank(a) - colRank(b) || a.time.localeCompare(b.time));
    const dims: MNode[] = [];
    if (steps.length) dims.push(group(`g:${sc}:steps`, '怎么得出的', tally(steps, (x) => STEP_TAG[x.tags[0] ?? ''] ?? '步骤'), 'steps', steps.map((x) => item(x, sc, d)), { digest: joinNames(steps.map((x) => x.title), '；') }));
    if (ev.length) dims.push(group(`g:${sc}:ev`, '依据', tally(ev, (e) => evidenceSource(e.tool), 3), 'ev', ev.map((e) => item(e, sc, d)), { digest: joinNames(ev.slice(0, 3).map((e) => e.title), '；') }));
    addLed(iid, c.id);
    titleOf.set(c.id, c.title);
    const tag = d === 'debug' ? '根因' : d === 'review' ? '发现' : d === 'planning' ? '决定' : d === 'learning' ? '答案' : '结论';
    return mnode({
      id: tid(c.id, 'out'),
      ref: c.id,
      kind: 'out',
      title: c.title,
      digest: c.detail || null,
      sub: [steps.length ? `${steps.length} 步推理` : null, ev.length ? `依据 ${ev.length}` : null].filter(Boolean).join(' · ') || null,
      tag,
      cls: `mm-out ok-concl dm-${d}`,
      tip: `${tag}：${c.title}${c.detail ? `\n${truncate(c.detail, 160)}` : ''}`,
      hay: `${c.detail ?? ''} ${it?.quote ?? ''}`,
      time: ms(c.time),
      far: c.title,
      kids: dims.length === 1 ? dims[0]!.kids : dims,
    });
  };

  const all2 = [...res.values()].sort((a, b) => a.rank - b.rank);
  const mainRes = all2.filter((r) => !(r.dls.length === 1 && (!r.dls[0]!.exists || isAux(r.dls[0]!)) && !r.steps.length));
  const aux = all2.filter((r) => r.dls.length === 1 && isAux(r.dls[0]!) && r.dls[0]!.exists && !r.steps.length);
  const gone = all2.filter((r) => r.dls.length === 1 && !r.dls[0]!.exists && !r.steps.length);
  // The main line goes on the hub; side finds, tooling hiccups and asides are set aside.
  // The observer says which is which; older outlines and rule-made results go by kind and status:
  // what was made or decided is core, a finding or answer is core only where nothing was made.
  const madeKind = (r: Res): boolean => (r.kind === 'deliverable' || r.kind === 'decision') && r.status !== 'failed';
  const madeIn = new Set(mainRes.filter(madeKind).map((r) => r.sid));
  const anyMade = mainRes.some(madeKind);
  const ruled = (r: Res): boolean => (r.status === 'failed' ? false : madeKind(r) ? true : r.sid ? !madeIn.has(r.sid) : !anyMade);
  let coreOf = (r: Res): boolean => r.core ?? ruled(r);
  if (mainRes.length && !mainRes.some(coreOf)) coreOf = () => true;
  const looseKept = loose.filter((c) => !answered.has(intentOfNode(c, ix) ?? ''));
  const looseCore = !mainRes.some(coreOf);
  const entry = (r: Res) => ({ node: resultNode(r), key: r.dls.length ? OUT_GROUP[r.dls[0]!.kind] : '决定与发现' });
  const results = [...mainRes.filter(coreOf).map(entry), ...(looseCore ? looseKept.map((c) => ({ node: conclNode(c), key: '决定与发现' })) : [])];
  const sideResults = [...mainRes.filter((r) => !coreOf(r)).map(entry), ...(looseCore ? [] : looseKept.map((c) => ({ node: conclNode(c), key: '决定与发现' })))];
  // Many results: fold same-kind ones together.
  let right: MNode[];
  if (results.length > 8) {
    const m = new Map<string, MNode[]>();
    for (const r of results) (m.get(r.key) ?? m.set(r.key, []).get(r.key)!).push(r.node);
    right = [...m].map(([k, ns]) => (ns.length === 1 ? ns[0]! : group(`og:${k}`, k, `${ns.length} 项`, 'out', ns, { digest: joinNames(ns.map((n) => n.title)) })));
  } else right = results.map((r) => r.node);
  // Everything off the main line, set aside in one area: side results, open problems, other files.
  const side: MNode[] = sideResults.map((r) => r.node);
  // Files that aren't results (helpers made along the way, ones since removed): one folded bucket.
  const others = [...aux, ...gone].map(resultNode);
  if (others.length)
    side.push(
      group('og:aux', '其他文件', [aux.length ? `过程中的辅助文件 ${aux.length}` : null, gone.length ? `已删除或改名 ${gone.length}` : null].filter(Boolean).join(' · '), 'gone', others, {
        closed: true,
        digest: joinNames(others.map((n) => n.title)),
      }),
    );

  // Open problems: what the observer found left over, and what the code review flagged — each its own dimension.
  const openNodes: MNode[] = [];
  for (const o of outlines)
    o.open.forEach((x, i) => {
      const id = `olx:${o.sessionId}:${i}`;
      olIndex.set(id, { kind: 'open', title: x.title, detail: x.detail, intentIds: x.intentIds, files: [], result: null, status: null });
      openNodes.push(mnode({ id, ref: id, kind: 'item', title: x.title, digest: x.detail || null, tag: '!', cls: 'tn tn-issue st-open by-llm', tip: `${x.title}\n${x.detail}`, hay: x.detail }));
    });
  const issues = t.nodes.filter((n) => n.type === 'issue' && n.status !== 'ok' && keep.has(intentOfNode(n, ix) ?? '') && !outlined.has(intentOfNode(n, ix) ?? ''));
  const sortedRisks = [...risks].sort((x, y) => RISK_ORDER[x.level] - RISK_ORDER[y.level]);
  const riskNodes = sortedRisks.map((r) =>
    mnode({
      id: `rk:${r.id}`,
      ref: `rk:${r.id}`,
      kind: 'item',
      title: r.title,
      digest: r.detail,
      tag: `${RISK_LEVEL[r.level]}风险`,
      cls: `mm-risk rl-${r.level}`,
      tip: `${RISK_LEVEL[r.level]}风险：${r.title}\n${truncate(r.detail, 200)}`,
      hay: r.detail,
    }),
  );
  const leftover = [...openNodes, ...issues.map((x) => item(x, 'open', 'other'))];
  const highs = risks.filter((r) => r.level === 'high').length;
  const pending = [...leftover, ...riskNodes];
  const pendKids =
    leftover.length && riskNodes.length
      ? [
          group('og:issues:left', '遗留问题', `${leftover.length} 项`, 'issue', leftover, { digest: joinNames(leftover.slice(0, 3).map((n) => n.title), '；') }),
          group('og:issues:risk', '代码风险', (['high', 'medium', 'low'] as RiskLevel[]).map((l) => [l, risks.filter((r) => r.level === l).length] as const).filter(([, n]) => n).map(([l, n]) => `${RISK_LEVEL[l]}风险 ${n}`).join(' · '), 'issue', riskNodes, { digest: joinNames(riskNodes.slice(0, 3).map((n) => n.title), '；') }),
        ]
      : pending;
  if (pending.length) side.push(...fold('og:issues', '待处理', [`${pending.length} 项`, highs ? `高风险 ${highs}` : null].filter(Boolean).join(' · '), 'issue', pendKids, { digest: joinNames([...riskNodes.filter((_, i) => sortedRisks[i]!.level === 'high'), ...leftover, ...riskNodes].slice(0, 3).map((n) => n.title), '；') }));
  // Set aside below the main results, folded, with no line to the hub: one click shows it.
  if (side.length) {
    const nSide = sideResults.length;
    const sideSub = [nSide ? `次要成果 ${nSide}` : null, pending.length ? `待处理 ${pending.length}${highs ? `（高风险 ${highs}）` : ''}` : null, others.length ? `其他文件 ${others.length}` : null].filter(Boolean).join(' · ');
    const firstIssues = [...riskNodes.filter((_, k) => sortedRisks[k]!.level === 'high'), ...leftover, ...riskNodes];
    const sideDigest = joinNames([...sideResults.map((r) => r.node.title), ...firstIssues.map((n) => n.title)].slice(0, 3), '；');
    right.push(mnode({ id: 'og:side', kind: 'area', title: '旁支', sub: sideSub, zone: 'side', detached: true, closed: true, kids: [...side.filter((n) => n.id !== 'og:aux'), ...side.filter((n) => n.id === 'og:aux')], digest: sideDigest, tip: `不在主线上的内容：${sideSub}`, cls: 'ma ma-side' }));
  }

  // ---- left: inputs, as three areas — your prompts, local files, outside links
  /** Your message in a few words: the outline's title, else the observer's, else the first clause. */
  const inputTitle = (n: TopoNode): string => {
    const t0 = olInput.get(n.id)?.title ?? (n.by === 'llm' ? n.title : ruleShort(n.quote ?? n.title));
    return t0.length > 16 ? `${t0.slice(0, 15)}…` : t0;
  };
  const quiet = (n: TopoNode): boolean => (olInput.has(n.id) ? !olInput.get(n.id)!.keep : isFiller(n.quote ?? n.title));
  /** Messages with something in them; each "继续" after one is counted on it. */
  const shownAsks = (list: TopoNode[]): TopoNode[] => {
    const shown = list.filter((n) => !quiet(n));
    if (!shown.length) return list;
    for (const n of list) if (quiet(n)) {
      const host = [...shown].reverse().find((x) => x.time <= n.time) ?? shown[0]!; // the list is one session
      follow.set(host.id, (follow.get(host.id) ?? 0) + 1);
    }
    return shown;
  };
  const follow = new Map<string, number>();
  const askNode = (n: TopoNode): MNode => {
    const more = follow.get(n.id) ?? 0;
    inputTitles.set(n.id, inputTitle(n));
    const d = olInput.get(n.id)?.domain ?? n.domain ?? 'other';
    return mnode({
      id: `ask:${n.id}`,
      ref: `ask:${n.id}`,
      kind: 'intent',
      title: inputTitle(n),
      sub: [fmtTime(n.time), more ? `+继续 ${more} 次` : null, /\[(?:图片|Image #\d+)\]/.test(n.quote ?? '') ? '附图' : null].filter(Boolean).join(' · '),
      tag: DOMAIN_SHORT[d],
      cls: `mm-ask dm-${d} st-${n.status ?? 'ok'}`,
      tip: truncate(cleanPrompt(n.quote ?? n.title), 240),
      hay: `${n.quote ?? ''} ${n.title}`,
      time: ms(n.time),
      pulse: n.status === 'working',
    });
  };
  const srcs = (t.sources ?? []).filter((x) => x.intentIds.some((i) => keep.has(i)));
  const srcNode = (x: TopoSource): MNode =>
    mnode({
      id: x.id,
      ref: x.id,
      kind: 'item',
      title: x.title,
      sub: [x.fromPrompt ? '你给的' : x.kind === 'search' ? 'AI 搜索' : x.kind === 'url' ? 'AI 打开' : 'AI 读过', srcSub(x)].filter(Boolean).join(' · '),
      tag: srcTag(x),
      cls: `mm-src sk-${x.kind}${x.fromPrompt ? ' given' : ''}`,
      link: x.kind === 'image' ? null : x.kind === 'search' ? (x.links?.length ? '结果' : '搜索') : srcHref(t, x) || (x.kind === 'dir' && t.live) ? '打开' : null,
      thumb: x.kind === 'image' ? srcHref(t, x) : null,
      tip: x.detail,
      hay: x.detail,
      time: ms(x.time),
    });
  const left: MNode[] = [];
  /** An input area: a titled box whose items hang straight off the hub. Empty areas are left out. */
  const area = (key: string, title: string, sub: string | null, items: MNode[], open: boolean, digest: string | null = null): void => {
    if (!items.length) return;
    left.push(mnode({ id: `in:${key}`, kind: 'area', title, sub, zone: key, side: 'left', open, closed: !open, kids: items, digest, tip: `${title}${sub ? ` · ${sub}` : ''}${digest ? `\n${digest}` : ''}`, cls: `ma ma-${key}` }));
  };
  /**
   * Related inputs in one card: the observer's themes, else what they fed (the main-line result first),
   * else the kind of ask. A card shows what the group pushed and its points; the messages are one click away.
   */
  const coreRefs = new Set(results.map((r) => r.node.ref).filter(isDefined));
  const themeOf = (n: TopoNode): { key: string; title: string } => {
    const th = olTheme.get(n.id);
    if (th) return { key: `t:${th}`, title: th };
    const outs = led.get(n.id) ?? [];
    const to = outs.find((o) => coreRefs.has(o)) ?? outs[0];
    if (to) return { key: `r:${to}`, title: `围绕「${truncate(titleOf.get(to) ?? '', 12)}」` };
    const d = olInput.get(n.id)?.domain ?? n.domain ?? 'other';
    return d === 'learning' || d === 'other' ? { key: 'd:q', title: '提问与说明' } : d === 'ops' ? { key: 'd:ops', title: '提交与上线' } : { key: 'd:x', title: '其他要求' };
  };
  const themed = (list: TopoNode[], scope: string): MNode[] => {
    if (list.length <= 4) return list.map(askNode);
    const m = new Map<string, { title: string; ns: TopoNode[] }>();
    for (const n of list) {
      const th = themeOf(n);
      (m.get(th.key) ?? m.set(th.key, { title: th.title, ns: [] }).get(th.key)!).ns.push(n);
    }
    if (m.size === list.length) return list.map(askNode);
    return [...m]
      .sort((x, y) => x[1].ns[0]!.time.localeCompare(y[1].ns[0]!.time))
      .map(([k, g]) =>
        g.ns.length === 1
          ? askNode(g.ns[0]!)
          : group(`in:th:${scope}:${k}`, g.title, `${g.ns.length} 条 · ${fmtRange(g.ns[0]!.time, g.ns[g.ns.length - 1]!.lastTime ?? g.ns[g.ns.length - 1]!.time)}`, 'ask', g.ns.map(askNode), {
              closed: true,
              digest: joinNames(g.ns.map((n) => inputTitle(n)), '；'),
            }),
      );
  };
  const shownIds = new Set(pick.flatMap(([id]) => shownAsks(intentsBy.get(id) ?? []).map((n) => n.id)));
  const shown = asks.filter((n) => shownIds.has(n.id));
  const oneSession = pick.length === 1 ? themed(shown, pick[0]![0]) : [];
  const askList = oneSession.length > 10 ? [group('in:ask:old', '更早的输入', `${oneSession.length - 8} 组`, 'ask', oneSession.slice(0, -8), { closed: true, digest: joinNames(oneSession.slice(0, -8).map((n) => n.title), '；') }), ...oneSession.slice(-8)] : null;
  const askKids =
    pick.length > 1
      ? pick.map(([sid, ss], i) => {
          const list = intentsBy.get(sid) ?? [];
          const title = ss?.title || list[list.length - 1]?.title || '未命名会话';
          return group(`as:${sid}`, outlines.find((o) => o.sessionId === sid)?.title || title, `${fmtRange(ss?.startedAt ?? list[0]?.time ?? '', ss?.endedAt ?? list[list.length - 1]?.lastTime ?? '')} · ${list.length} 次`, 'sess', themed(list.filter((n) => shown.includes(n)), sid), {
            ref: `ss:${sid}`,
            open: i === 0,
            closed: i > 0,
            pulse: !!ss?.active,
            digest: joinNames(list.filter((n) => shown.includes(n)).map((n) => inputTitle(n)), '；'),
          });
        })
      : (askList ?? oneSession);
  area('ask', '输入', `${shown.length} 条${shown.length < asks.length ? `（共 ${asks.length} 次）` : ''}${pick.length > 1 ? ` · ${pick.length} 个会话` : ''}`, askKids, true);

  /** An area's material by where it came from: one kind hangs straight in the area, several get a titled group each. */
  const kinds = (key: string, cat: string, parts: { id: string; title: string; unit: string; xs: TopoSource[] }[]): { kids: MNode[]; digest: string } => {
    const used = parts.filter((p) => p.xs.length);
    const digest = joinNames(used.flatMap((p) => p.xs.slice(0, 3).map((x) => x.title)));
    if (used.length === 1) return { kids: used[0]!.xs.map(srcNode), digest };
    return {
      kids: used.map((p, i) => group(`in:${key}:${p.id}`, p.title, `${p.xs.length} ${p.unit}`, cat, p.xs.map(srcNode), { digest: joinNames(p.xs.slice(0, 6).map((x) => x.title)), open: i === 0 && p.id === 'given' })),
      digest,
    };
  };
  const local = srcs.filter((x) => x.kind === 'file' || x.kind === 'dir' || x.kind === 'image');
  if (local.length) {
    const given = local.filter((x) => x.fromPrompt);
    const out = local.filter((x) => !x.fromPrompt && !x.inProject);
    const inside = local.filter((x) => !x.fromPrompt && x.inProject);
    const k = kinds('local', 'local', [
      { id: 'given', title: '你给的', unit: '个', xs: given },
      { id: 'out', title: 'AI 读过的其他资料', unit: '个', xs: out },
      { id: 'proj', title: '项目里参考的文件', unit: '个', xs: inside },
    ]);
    const sub = [given.length ? `你给的 ${given.length}` : null, out.length + inside.length ? `AI 读过 ${out.length + inside.length}` : null].filter(Boolean).join(' · ');
    area('local', '本地文件', sub, k.kids, false, k.digest);
  }

  const web = srcs.filter((x) => x.kind === 'url' || x.kind === 'search');
  if (web.length) {
    const given = web.filter((x) => x.fromPrompt);
    const pages = web.filter((x) => !x.fromPrompt && x.kind === 'url');
    const searches = web.filter((x) => !x.fromPrompt && x.kind === 'search');
    const k = kinds('link', 'link', [
      { id: 'given', title: '你给的', unit: '个', xs: given },
      { id: 'url', title: 'AI 打开的网页', unit: '个', xs: pages },
      { id: 'q', title: 'AI 搜索', unit: '次', xs: searches },
    ]);
    const sub = [given.length ? `你给的 ${given.length}` : null, pages.length ? `AI 打开 ${pages.length}` : null, searches.length ? `搜索 ${searches.length}` : null].filter(Boolean).join(' · ');
    area('link', '外部信息', sub, k.kids, false, k.digest);
  }

  // ---- hub
  const nOut = results.length;
  const hubDigest = nOut ? `成果：${joinNames(results.map((r) => r.node.title))}` : null;
  let root: MNode;
  if (pick.length === 1) {
    const [sid, ss] = pick[0]!;
    const list = intentsBy.get(sid) ?? [];
    const lead = [...list].sort((a, b) => (b.metrics?.edits ?? 0) - (a.metrics?.edits ?? 0) || b.weight - a.weight)[0];
    const title = outlines.find((o) => o.sessionId === sid)?.title || ss?.title || lead?.title || '未命名会话';
    const sub = [t.project.name, fmtRange(ss?.startedAt ?? list[0]?.time ?? '', ss?.endedAt ?? list[list.length - 1]?.lastTime ?? ''), `${list.length} 次请求`, nOut ? `${nOut} 项成果` : null, ss?.active ? '进行中' : null].filter(Boolean).join(' · ');
    root = mnode({ id: `ss:${sid}`, ref: `ss:${sid}`, kind: 'root', title, sub, digest: hubDigest, tag: ss?.agentLabel ?? '会话', cls: 'mm-hub mm-sess', tip: `${title}\n${sub}`, hay: t.project.root, far: title, pulse: !!ss?.active, kids: [...right, ...left] });
  } else {
    root = mnode({
      id: 'root',
      ref: 'root',
      kind: 'root',
      title: t.project.name,
      sub: pick.length ? [`${pick.length} 个会话`, `${asks.length} 次请求`, nOut ? `${nOut} 项成果` : null, `更新于 ${fmtAgo(t.updatedAt)}`].filter(Boolean).join(' · ') : '还没有观察到会话',
      tag: '项目',
      digest: hubDigest,
      cls: 'mm-hub mm-proj',
      far: t.project.name,
      hay: t.project.root,
      kids: [...right, ...left],
    });
  }

  // ---- cross links (on hover)
  const links: MLink[] = [];
  for (const n of asks) for (const r of led.get(n.id) ?? []) links.push({ from: `ask:${n.id}`, to: r, cls: 'te-led', label: '带来', arrow: null });
  for (const x of srcs) {
    const outs = new Set<string>();
    for (const i of x.intentIds) for (const r of led.get(i) ?? []) outs.add(r);
    for (const r of outs) links.push({ from: x.id, to: r, cls: 'te-fed', label: '用于', arrow: null });
    if (!outs.size) for (const i of x.intentIds) if (keep.has(i)) links.push({ from: x.id, to: `ask:${i}`, cls: 'te-fed', label: '用于', arrow: null });
  }
  for (const e of t.edges) {
    switch (e.kind) {
      case 'supports': {
        const contra = isContra(e);
        links.push({ from: e.from, to: e.to, cls: `te-supports${contra ? ' te-contra' : ''}`, label: e.label ?? (contra ? '否定' : '支持'), arrow: contra ? 'contra' : 'supports' });
        break;
      }
      case 'raised':
        links.push({ from: e.from, to: e.to, cls: 'te-raised', label: e.label ?? '引出问题', arrow: 'raised' });
        break;
      case 'corrects':
      case 'refines':
      case 'reverts':
        links.push({ from: e.from, to: e.to, cls: `te-${e.kind}`, label: e.label ?? TOPO_EDGE[e.kind][0], arrow: e.kind, always: e.kind === 'corrects' });
        break;
      case 'depends':
        links.push({ from: e.from, to: e.to, cls: 'te-depends', label: e.label ?? '依赖', arrow: null });
        break;
      default:
        break;
    }
  }

  // Every card that holds something says what, so it reads without unfolding: the ones not summarised above
  // list what is inside (a dimension by its own summary: "改了什么：index.html（…）").
  const fill = (n: MNode): void => {
    if (n.kids.length && !n.digest && n.kind !== 'root' && n.kind !== 'area')
      n.digest = joinNames(
        n.kids.slice(0, 6).map((k) => (k.kind === 'group' && k.digest && /^mg mg-(steps|ev|chg|check)/.test(k.cls) ? `${k.title}：${k.digest}` : k.title)),
        n.kids.some((k) => k.kind === 'group' && /^mg mg-(steps|ev|chg|check)/.test(k.cls)) ? '；' : '、',
      );
    for (const k of n.kids) fill(k);
  };
  fill(root);
  return { root, links };
}

// ---- view

interface MapOpts {
  /** Sessions to root the map at (null: the whole project). */
  only: string[] | null;
  /** A session page: code changes live on the same page. */
  code: boolean;
}

/** Builds the work map's view and state; call startWorkMap once the host is in the page. */
function createWorkMap(t: Topology, o: MapOpts): HTMLElement {
  const graph = new Graph({
    arrows: TOPO_ARROWS,
    bands: [0.4, 0.9],
    farLabelScale: 1.25,
    minK: 0.05,
    maxK: 3,
    onSelect: (id) => onTopoSelect(id),
    onFold: (id, deep) => topoFold(id, deep),
    onLink: (id) => topoLink(id),
    onActivate: (id) => activateTopoNode(id),
    onGesture: () => record('cam'),
    onBeforeSelect: () => record('select'),
  });
  graph.el.classList.add('cm-domain', 'mind', 'workmap');
  const panel = graphPanel(() => {
    record('panel');
    graph.select(null);
    panel.close();
    if (ts) ts.panelKey = null;
  });
  const undoBtn = h('button', { class: 'gbtn gbtn-undo', disabled: true, title: '撤销上一步（⌘Z 或退格键）', 'aria-label': '撤销上一步', onClick: () => undoView() }, '↶');
  const redoBtn = h('button', { class: 'gbtn gbtn-undo', disabled: true, title: '重做（⇧⌘Z）', 'aria-label': '重做', onClick: () => redoView() }, '↷');
  const search = h('input', { class: 'gsearch', type: 'search', placeholder: '搜索要求、成果、资料、步骤…', 'aria-label': '搜索' });
  const info = h('span', { class: 'ginfo muted small' });
  const status = h('div', { class: 'obs' });
  const newChip = h('button', { class: 'new-chip', hidden: true });
  const legend = h('div', { class: 'glegend' });
  const crumb = o.code
    ? h('a', { class: 'gbtn gbtn-crumb', hidden: true, href: t.live?.url ?? '#', title: '打开这个项目的全部会话' }, '← 项目全部会话')
    : h('button', { class: 'gbtn gbtn-crumb', hidden: true, title: '回到这个项目的全部会话', onClick: () => setTopoOnly(null) }, '← 全部会话');
  const scrubInput = h('input', { type: 'range', min: 0, max: 0, value: 0, class: 'ts-range', 'aria-label': '时间回放' });
  const scrub = {
    input: scrubInput,
    label: h('span', { class: 'ts-label' }),
    ticks: h('div', { class: 'ts-ticks' }),
    play: h('button', { class: 'btn btn-sm ts-play', title: '回放脑图是怎么长出来的（空格）' }, '▶ 回放'),
    times: [] as number[],
    timer: 0,
  };
  const levels = h(
    'div',
    { class: 'glevels', role: 'group', 'aria-label': '展开层级' },
    [2, 3, 4].map((L) => h('button', { class: 'gbtn gbtn-lv', title: `展开到第 ${L} 层（按 ${L}）`, onClick: () => topoLevels(L) }, `${L} 层`)),
  );
  const tourBtn = h('button', { class: 'gbtn gbtn-tour', hidden: true, title: 'AI 导览：在脑图上按阅读顺序走一遍关键代码（t）', onClick: () => startMapTour(0) });
  const tools = h(
    'div',
    { class: 'gtools' },
    h('div', { class: 'gundo', role: 'group', 'aria-label': '撤销与重做' }, undoBtn, redoBtn),
    crumb,
    h('div', { class: 'gsearch-wrap' }, search, info),
    levels,
    h(
      'button',
      {
        class: 'gbtn',
        title: '回到根节点（h）',
        onClick: () => {
          record('cam-btn');
          ts?.mind.home();
        },
      },
      '根',
    ),
    h(
      'button',
      {
        class: 'gbtn',
        title: '适应屏幕（0）',
        onClick: () => {
          record('cam-btn');
          graph.fit({ right: panel.isOpen() ? PANEL_W : 0, bottom: 64 });
        },
      },
      '全部',
    ),
    h('button', { class: 'gbtn', title: '看最新的一轮（l）', onClick: () => focusLatest() }, '最新'),
    tourBtn,
  );
  const tourCard = h('div', { class: 'tour-nar map-tour', hidden: true });
  const scrubBar = h('div', { class: 'tscrub' }, scrub.play, h('div', { class: 'ts-track' }, scrub.ticks, scrubInput), scrub.label);
  const host = h('section', { class: 'gview gview-topo' }, graph.el, tools, newChip, legend, panel.el, tourCard, scrubBar);
  const ix = indexTopo(t);
  shareFiles = t.shared?.files ?? null;
  ts = { topo: t, graph, panel, ...ix, search, info, scrub, status, newChip, legend, host, freshTimer: 0, mind: new MindMap(graph, { levels: 3, maxVisible: 80 }), only: o.only, code: o.code, crumb, hitIdx: 0, tourCard, tourBtn, tourIdx: -1, panelKey: null, undo: [], redo: [], undoBtn, redoBtn, lastRec: { kind: '', at: 0 } };
  return host;
}

/** First render, events and live updates of the work map (its host must be showing). */
function startWorkMap(): void {
  if (!ts) return;
  const { search, scrub } = ts;
  buildTopoMind();
  ts.mind.render({ animate: 0 });
  refreshTopoChrome();
  refreshTourButton();
  topoFirstView();

  search.addEventListener('input', () => {
    record('search');
    if (ts) ts.hitIdx = 0;
    applyTopoSearch();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const r = ts?.mind.search(search.value);
      if (r?.hits.length && ts) {
        const id = r.hits[ts.hitIdx % r.hits.length]!;
        ts.hitIdx++;
        focusTopoNode(id);
        applyTopoSearch();
      }
    } else if (e.key === 'Escape') {
      search.value = '';
      applyTopoSearch();
      search.blur();
    }
  });
  scrub.input.addEventListener('input', () => {
    record('scrub');
    applyScrub();
  });
  scrub.play.addEventListener('click', () => {
    record('scrub');
    toggleReplay();
  });
  setupTopoKeys();
  setupUndoKeys();
  const fromHash = (): void => {
    const m = /node=([^&]+)/.exec(location.hash);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      if (ts?.byId.has(id)) focusTopoNode(id);
      else toast('脑图里没有找到这个节点', 'warn');
    }
  };
  window.addEventListener('hashchange', fromHash);
  fromHash();
  if (ts.topo.live && isHttp()) void topoLiveLoop();
}

function topoMain(t: Topology): void {
  const app = document.getElementById('app');
  if (!app) throw new Error('页面结构不完整（缺少 #app）。');
  document.body.classList.add('mode-topo');
  toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
  const host = createWorkMap(t, { only: sessionFromHash(t), code: false });
  app.replaceChildren(renderTopoTopbar(t), host, renderTopoHelp(), toastEl);
  document.title = `${t.product.nameZh} · ${t.project.name}`;
  startWorkMap();
}

/** Double-click / Enter on a map node: open a result or source, jump to a request, or show a node's code. */
function activateTopoNode(id: string): void {
  if (!ts) return;
  record('activate');
  const ref = ts.mind.refOf(id);
  if (ref.startsWith('dl:') || ref.startsWith('src:')) return topoLink(id);
  if (ref.startsWith('ask:')) {
    const fed = olByIntent.get(ref.slice(4))?.[0] ?? ref.slice(4);
    return focusTopoNode(fed);
  }
  const ol = olIndex.get(ref);
  if (ol) {
    const spot = ol.files.length ? codeSpot({ files: ol.files }) : null;
    if (spot && ts.code) showCodeAt(spot);
    else {
      ts.panelKey = ref;
      openOutlinePanel(ref);
    }
    return;
  }
  if (ref.startsWith('rk:')) {
    const r = story.risks.find((x) => `rk:${x.id}` === ref);
    const spot = r ? riskTarget(r, new Set()) : null;
    if (spot) showCodeAt(spot);
    return;
  }
  const n = ts.byId.get(ref);
  if (n) openCodeFor(n);
}

// ---- the code layer of a session page: the deepest level under the map

interface CodeTarget {
  unitIds?: string[];
  /** A map artifact: its file and unit name. */
  unit?: { file: string; name: string };
  files?: string[];
  /** `<sessionId>:<turnIndex>` */
  turnKey?: string | null;
}

/**
 * Map paths are relative to the project the session ran in, the code changes' to their git repo
 * (e.g. a session in ~/work touching ~/work/app): the repo's place inside the project, as a prefix.
 */
function repoPrefix(): string {
  const proj = (ts?.topo.project.root ?? '').replace(/\/+$/, '');
  const repo = story.repo.root.replace(/\/+$/, '');
  return proj && repo.startsWith(`${proj}/`) ? `${repo.slice(proj.length + 1)}/` : '';
}

/** A map path as a path in the code changes (null: outside the repo). */
function storyPath(mapPath: string): string | null {
  const pre = repoPrefix();
  return !pre ? mapPath : mapPath.startsWith(pre) ? mapPath.slice(pre.length) : null;
}

/** Opens the code changes at an element (a unit, hunk or group id). */
function showCodeAt(elId: string): void {
  endMapTour();
  if (elId.startsWith('unit-')) revealUnit(elId.slice(5), { code: true });
  else reveal(elId);
}

/** Where a target sits in this page's code changes, or null when they don't include it. */
function codeSpot(tg: CodeTarget): string | null {
  if (!ts?.code) return null;
  for (const id of tg.unitIds ?? []) if (unitById.has(id)) return `unit-${id}`;
  if (tg.unit) {
    const file = storyPath(tg.unit.file);
    const name = tg.unit.name;
    const u = file ? story.units.find((x) => x.file === file && x.name === name) : undefined;
    if (u) return `unit-${u.id}`;
  }
  for (const f of [...(tg.files ?? []), ...(tg.unit ? [tg.unit.file] : [])]) {
    const sp = storyPath(f);
    const hid = sp ? fileByPath.get(sp)?.hunkIds[0] : undefined;
    if (hid) return `hunk-${hid}`;
  }
  if (tg.turnKey) {
    const i = tg.turnKey.lastIndexOf(':');
    const sid = tg.turnKey.slice(0, i);
    const idx = Number(tg.turnKey.slice(i + 1));
    const turn = story.turns.find((x) => x.sessionId === sid && x.index === idx);
    const g = turn ? groupByTurn.get(turn.id) : undefined;
    if (g) return `grp-${g.id}`;
  }
  return null;
}

/** A button into this page's code changes; on a project page, a link to the session's own page instead. */
function codeButton(tg: CodeTarget, label: string, primary = false, href: string | null = null): HTMLElement | null {
  const cls = `btn ${primary ? 'btn-primary' : 'btn-ghost'}`;
  if (ts?.code) {
    const spot = codeSpot(tg);
    return spot ? h('button', { class: cls, onClick: () => showCodeAt(spot) }, label) : null;
  }
  return href ? h('button', { class: cls, onClick: () => pageModal(`${href}#code`, label.replace(/\s*→$/, '')) }, label) : null;
}

/** What a map node points at in the code changes. */
function nodeTarget(n: TopoNode): CodeTarget {
  if (n.type === 'artifact' && n.file && n.id.startsWith(`a:${n.file}#`)) return { unit: { file: n.file, name: n.id.slice(n.file.length + 3) } };
  if (n.type === 'file' && n.file) return { files: [n.file] };
  const iid = ts ? intentOfNode(n, ts) : null;
  const intent = iid ? ts?.byId.get(iid) : undefined;
  return { turnKey: turnKeyOf(intent ?? n) };
}

function openCodeFor(n: TopoNode): void {
  if (ts?.code) {
    const spot = codeSpot(nodeTarget(n));
    if (spot) showCodeAt(spot);
    else toast('这次的代码改动里没有它', 'warn');
    return;
  }
  if (n.type === 'intent') openReviewFor(n);
}

function unitNote(u: Unit): HTMLElement | null {
  const ex = u.explain;
  if (!ex) return null;
  return h(
    'div',
    { class: 'unit-note gp-note' },
    h('div', { class: 'un-what' }, ex.what),
    ex.why ? h('div', { class: 'un-why' }, h('span', { class: 'un-lead' }, '为什么'), ex.why) : null,
    ex.notice ? h('div', { class: 'un-notice' }, h('span', { class: 'un-lead' }, '留意'), ex.notice) : null,
    h('span', { class: 'un-by' }, 'AI 批注'),
  );
}

/** The code review's unit behind a map artifact (session pages). */
function storyUnitOf(n: TopoNode): Unit | undefined {
  const tg = n.type === 'artifact' ? nodeTarget(n).unit : undefined;
  const file = tg && ts?.code ? storyPath(tg.file) : null;
  return file ? story.units.find((u) => u.file === file && u.name === tg!.name) : undefined;
}

function openRiskPanel(r: Risk): void {
  if (!ts) return;
  const units = (r.refs.unitIds ?? []).map((id) => unitById.get(id)).filter(isDefined);
  const files = units.length ? [] : (r.refs.files ?? []);
  const spot = riskTarget(r, new Set());
  ts.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: `tk rk-tag rl-${r.level}` }, `${RISK_LEVEL[r.level]}风险`), r.by === 'llm' ? h('span', { class: 'tag-ai' }, 'AI 发现') : h('span', { class: 'tag-rule' }, '规则')),
    h('h3', { class: 'gp-title' }, r.title),
    h('p', { class: 'gp-p' }, r.detail),
    units.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `涉及的代码 ${units.length}`),
          h(
            'div',
            { class: 'gp-rels' },
            units.map((u) => h('button', { class: 'gp-rel', onClick: () => showCodeAt(`unit-${u.id}`) }, h('span', { class: 'tk tk-artifact' }, UNIT_KIND[u.kind]), h('span', null, unitTitle(u)), h('span', { class: 'muted small' }, ` · ${basename(u.file)}`))),
          ),
        )
      : null,
    files.length ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, '涉及的文件'), h('div', { class: 'gp-files mono small' }, files.map((f) => h('div', null, f)))) : null,
    spot ? h('div', { class: 'gp-actions' }, h('button', { class: 'btn btn-primary', onClick: () => showCodeAt(spot) }, '看相关代码 →')) : null,
  ]);
}

// ---- AI tour on the map (session pages): walks the review's reading order

function tourNodeOf(step: TourStep): string | null {
  if (!ts) return null;
  const u = step.unitId ? unitById.get(step.unitId) : undefined;
  const pre = repoPrefix();
  const file = (u?.file ?? step.file) ? pre + (u?.file ?? step.file) : null;
  const refs = [u ? `a:${file}#${u.name}` : null, file ? `f:${file}` : null].filter(isDefined);
  for (const r of refs) {
    const id = ts.mind.primary(r);
    if (id) return id;
  }
  const d = file ? (ts.topo.deliverables ?? []).find((x) => x.fileIds.includes(`f:${file}`)) : undefined;
  const did = d ? ts.mind.primary(d.id) : null;
  if (did) return did;
  // Code the map has no node for (e.g. copied in by a script): the request that produced it.
  const turn = u?.turnId ? turnById.get(u.turnId) : undefined;
  const iid = turn ? ts.turnIntent.get(`${turn.sessionId}:${turn.index}`) : undefined;
  if (!iid) return null;
  const fed = olByIntent.get(iid)?.[0];
  return (fed ? ts.mind.primary(fed) : null) ?? ts.mind.primary(iid) ?? ts.mind.primary(`ask:${iid}`);
}

function refreshTourButton(): void {
  if (!ts) return;
  const n = ts.code ? story.tour.length : 0;
  ts.tourBtn.hidden = n === 0;
  ts.tourBtn.textContent = `▶ AI 导览 ${n} 步`;
}

function startMapTour(i = 0): void {
  if (!ts?.code || !story.tour.length) return;
  setView('graph');
  ts.panel.close();
  document.body.classList.add('touring');
  goMapTour(i);
}

function goMapTour(i: number): void {
  if (!ts) return;
  const n = story.tour.length;
  if (i < 0 || i >= n) return;
  ts.tourIdx = i;
  const id = tourNodeOf(story.tour[i]!);
  if (id) {
    const anchor = ts.mind.visAnc(id);
    if (ts.mind.openTo(id)) ts.mind.render({ anchor });
    ts.graph.select(id);
    ts.graph.focus([id], { k: Math.max(ts.graph.cam.k, 1), bottom: 250, dur: 600 });
  }
  ts.graph.mark('tour-cur', id ? [id] : []);
  ts.graph.mark('tour-seen', story.tour.slice(0, i).map(tourNodeOf).filter(isDefined));
  renderMapTourCard(i);
}

function renderMapTourCard(i: number): void {
  if (!ts) return;
  const n = story.tour.length;
  const step = story.tour[i]!;
  const u = step.unitId ? unitById.get(step.unitId) : undefined;
  const spot = u ? `unit-${u.id}` : step.file ? codeSpot({ files: [repoPrefix() + step.file] }) : null;
  const codeBox = h('div', { class: 'tn-code', hidden: true });
  const peek = u
    ? h(
        'button',
        {
          class: 'btn',
          onClick: () => {
            if (!codeBox.childElementCount) codeBox.append(codeExcerpt(u, 14));
            codeBox.hidden = !codeBox.hidden;
            peek!.textContent = codeBox.hidden ? '看一眼代码' : '收起代码';
          },
        },
        '看一眼代码',
      )
    : null;
  ts.tourCard.hidden = false;
  ts.tourCard.replaceChildren(
    h(
      'div',
      { class: 'tn-top' },
      h('span', { class: 'tour-badge' }, 'AI 导览'),
      h('span', { class: 'tn-step' }, `第 ${i + 1} / ${n} 步`),
      h(
        'span',
        { class: 'tn-dots' },
        story.tour.map((s, j) => h('button', { class: `tn-dot${j === i ? ' on' : j < i ? ' seen' : ''}`, title: s.title, 'aria-label': `第 ${j + 1} 步`, onClick: () => goMapTour(j) })),
      ),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn btn-ghost btn-icon', title: '退出导览（Esc）', 'aria-label': '退出导览', onClick: endMapTour }, '✕'),
    ),
    h('h3', { class: 'tn-title' }, step.title, u ? h('code', { class: 'tn-where' }, `${unitRefName(u)} · ${basename(u.file)}`) : step.file ? h('code', { class: 'tn-where' }, step.file) : null),
    h('p', { class: 'tn-text' }, step.narration),
    codeBox,
    h(
      'div',
      { class: 'tn-actions' },
      h('button', { class: 'btn', disabled: i === 0, onClick: () => goMapTour(i - 1) }, '← 上一步'),
      peek,
      spot ? h('button', { class: 'btn btn-ghost', onClick: () => showCodeAt(spot) }, '在代码改动里看 →') : null,
      h('span', { class: 'grow' }),
      i < n - 1 ? h('button', { class: 'btn btn-primary', onClick: () => goMapTour(i + 1) }, '下一步 →') : h('button', { class: 'btn btn-primary', onClick: endMapTour }, '完成'),
    ),
  );
}

function endMapTour(): void {
  if (!ts || ts.tourIdx < 0) return;
  ts.tourIdx = -1;
  ts.tourCard.hidden = true;
  document.body.classList.remove('touring');
  ts.graph.mark('tour-cur', []);
  ts.graph.mark('tour-seen', []);
}

function sessionFromHash(t: Topology): string[] | null {
  const m = /session=([^&]+)/.exec(location.hash);
  const id = m ? decodeURIComponent(m[1]!) : null;
  return id && t.sessions.some((x) => x.id === id) ? [id] : null;
}

/** Rebuilds the tree from the topology; returns the ids of nodes that are new. */
function buildTopoMind(): string[] {
  if (!ts) return [];
  const { root, links } = workMapTree(ts.topo, ts, ts.only, ts.code ? story.risks : []);
  const fresh = ts.mind.setTree(root, links);
  ts.crumb.hidden = ts.code ? !(ts.topo.live && isHttp()) || ts.topo.sessions.length < 2 : !ts.only || ts.topo.sessions.length < 2;
  return fresh;
}

function topoFirstView(): void {
  if (!ts) return;
  ts.graph.fit({ dur: 0, maxK: 1, bottom: 64 });
  // A big map fitted to the screen is too small to read: start at the root instead (0 shows everything).
  if (ts.graph.cam.k < 0.62) ts.mind.home({ k: 0.85, dur: 0 });
}

function topoFold(id: string, deep: boolean): void {
  if (!ts) return;
  record('fold');
  ts.mind.toggle(id, deep);
  ts.mind.render({ anchor: id });
  applyTopoSearch();
  if (ts.mind.isOpen(id)) ts.mind.reveal(id, { right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64 });
}

function topoLevels(levels: number): void {
  if (!ts) return;
  record('levels');
  ts.mind.expandTo(levels);
  ts.mind.render({ anchor: ts.mind.root?.id ?? null });
  applyTopoSearch();
  // Fit everything when it stays readable; otherwise start from the root.
  const box = ts.graph.bbox();
  const cam = box ? ts.graph.camFor(box, { pad: 36, maxK: 1, right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64 }) : null;
  if (cam && cam.k >= 0.5) ts.graph.animateCam(cam, 450);
  else ts.mind.home({ k: 0.8 });
}

/** Re-roots the map at one session (null: the whole project). */
function setTopoOnly(sid: string | null): void {
  if (!ts) return;
  record('only');
  ts.only = sid ? [sid] : null;
  ts.mind = new MindMap(ts.graph, { levels: 3, maxVisible: 80 });
  ts.panel.close();
  ts.panelKey = null;
  ts.graph.select(null);
  buildTopoMind();
  ts.mind.render({ animate: 0 });
  topoFirstView();
  applyTopoSearch();
  history.replaceState(null, '', sid ? `#session=${encodeURIComponent(sid)}` : `${location.pathname}${location.search}`);
}

function topoStep(dir: 'left' | 'right' | 'up' | 'down'): void {
  if (!ts) return;
  record('step');
  const sel = ts.graph.selected ?? ts.mind.root?.id;
  if (!sel) return;
  const r = ts.mind.step(sel, dir);
  if (r.changed) ts.mind.render({ anchor: sel });
  ts.graph.select(r.id);
  if (ts.panel.isOpen()) openTopoPanel(r.id);
  if (!ts.graph.onScreen(r.id, 90)) ts.graph.focus([r.id], { k: ts.graph.cam.k, right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64, dur: 300 });
}

function renderTopoTopbar(t: Topology): HTMLElement {
  const active = t.sessions.filter((ss) => ss.active).length;
  return h(
    'header',
    { class: 'topbar' },
    brand(t.product, t.live && isHttp() ? new URL('../../', t.live.url).href : undefined),
    h('div', { class: 'tb-repo' }, h('strong', null, t.project.name), h('span', { class: 'tb-base mono', title: t.project.root }, t.project.root)),
    h('span', { class: 'tb-sessions' }, h('span', { class: 'agent' }, `${t.sessions.length} 个会话`), active ? h('span', { class: 'live-pill' }, h('i', { class: 'live-dot' }), `${active} 个进行中`) : null),
    h('span', { class: 'grow' }),
    ts?.status ?? null,
    h('button', { class: 'btn btn-ghost btn-icon', onClick: toggleHelp, title: '快捷键（?）', 'aria-label': '快捷键' }, '?'),
  );
}

function renderObserverStatus(o: ObserverInfo, el: HTMLElement): void {
  const watching = o.state === 'watching';
  fill(
    el,
    h('span', { class: `obs-state ${watching ? 'on' : 'off'}`, title: watching ? '观察员正在后台运行' : '静态快照，不会再更新' }, watching ? h('i', { class: 'live-dot' }) : null, watching ? '观察中' : '快照'),
    o.activity ? h('span', { class: 'obs-ticker', title: o.activity }, h('span', { class: 'obs-tick-in' }, o.activity)) : null,
    o.queue > 0 ? h('span', { class: 'obs-queue', title: '等待观察员模型解读的轮次' }, `待解读 ${o.queue}`) : null,
    o.llm === 'off' ? h('span', { class: 'obs-llm muted small', title: '观察员不会自动解读新对话，脑图先按规则生成；在首页选一个会话点「一键总结」时才调用模型。想让它自动解读：snowprint setup --auto-read' }, '自动解读关') : null,
    o.error ? h('span', { class: 'obs-err', title: o.error }, '观察员出错') : null,
  );
}

function refreshTopoChrome(): void {
  if (!ts) return;
  renderObserverStatus(ts.topo.observer, ts.status);
  // Scrubber over the distinct node times.
  const times = [...new Set(ts.topo.nodes.map((n) => Date.parse(n.time) || 0))].sort((a, b) => a - b);
  const atEnd = Number(ts.scrub.input.value) >= Number(ts.scrub.input.max);
  ts.scrub.times = times;
  ts.scrub.input.max = String(Math.max(0, times.length - 1));
  if (atEnd) ts.scrub.input.value = ts.scrub.input.max;
  const n = Math.max(1, times.length - 1);
  ts.scrub.ticks.replaceChildren(
    ...ts.topo.nodes
      .filter((x) => x.type === 'intent')
      .map((it) => {
        const i = times.indexOf(Date.parse(it.time) || 0);
        return h('button', {
          class: `ts-tick dm-${it.domain ?? 'other'} st-${it.status ?? 'ok'}`,
          style: `left:${(i / n) * 100}%`,
          title: `${fmtTime(it.time)} ${it.title}`,
          onClick: () => {
            ts!.scrub.input.value = String(i);
            applyScrub();
            focusTopoNode(it.id);
          },
        });
      }),
  );
  applyScrub();
  renderTopoLegend();
}

function applyScrub(): void {
  if (!ts) return;
  const i = Number(ts.scrub.input.value);
  const max = Number(ts.scrub.input.max);
  const t = ts.scrub.times[i];
  const all = i >= max || t === undefined;
  ts.graph.setTimeCut(all ? null : t);
  const shown = all ? ts.topo.nodes.length : ts.topo.nodes.filter((n) => (Date.parse(n.time) || 0) <= t).length;
  ts.scrub.label.textContent = all ? `全部 ${ts.topo.nodes.length} 个节点 · 更新于 ${fmtAgo(ts.topo.updatedAt)}` : `${fmtTime(new Date(t).toISOString())} · ${shown}/${ts.topo.nodes.length} 个节点`;
  ts.scrub.input.style.setProperty('--p', `${max ? (i / max) * 100 : 100}%`);
  ts.host.classList.toggle('replaying', !all);
}

function toggleReplay(): void {
  if (!ts) return;
  const sc = ts.scrub;
  if (sc.timer) {
    window.clearInterval(sc.timer);
    sc.timer = 0;
    sc.play.textContent = '▶ 回放';
    return;
  }
  const max = Number(sc.input.max);
  if (Number(sc.input.value) >= max) sc.input.value = '0';
  sc.play.textContent = '❚❚ 暂停';
  const step = Math.max(60, Math.min(400, 9000 / Math.max(1, max)));
  sc.timer = window.setInterval(() => {
    const v = Number(sc.input.value) + 1;
    sc.input.value = String(Math.min(max, v));
    applyScrub();
    if (v >= max) {
      window.clearInterval(sc.timer);
      sc.timer = 0;
      sc.play.textContent = '▶ 回放';
    }
  }, step);
  applyScrub();
}

function applyTopoSearch(): void {
  if (!ts) return;
  const st = ts;
  const r = st.mind.search(st.search.value);
  if (!r) {
    st.graph.setHits(null);
    st.graph.mark('hit-in', []);
    st.info.textContent = '';
    return;
  }
  const vis = new Set(r.hits.filter((id) => st.mind.visible.has(id)));
  const folded = [...r.shown].filter((id) => !vis.has(id));
  st.graph.setHits(new Set([...vis, ...folded]));
  st.graph.mark('hit-in', folded);
  st.info.textContent = r.hits.length ? `${r.hits.length} 个匹配${folded.length ? ' · 部分收在折叠里' : ''} · 回车逐个定位` : '没有匹配';
}

/** Opens the map down to a node (tree id or topology id), selects and frames it. */
function focusTopoNode(x: string): void {
  if (!ts) return;
  record('focus');
  let id = ts.mind.primary(x);
  if (!id && ts.only && !ts.code) {
    setTopoOnly(null);
    id = ts.mind.primary(x);
  }
  if (!id) {
    toast('脑图里没有找到这个节点', 'warn');
    return;
  }
  const anchor = ts.mind.visAnc(id);
  if (ts.mind.openTo(id)) ts.mind.render({ anchor });
  ts.graph.select(id);
  openTopoPanel(id);
  ts.graph.focus([id], { k: Math.max(ts.graph.cam.k, 0.95), right: PANEL_W, bottom: 64 });
}

function latestIntent(): TopoNode | undefined {
  if (!ts) return undefined;
  const only = ts.only;
  return ts.topo.nodes.filter((n) => n.type === 'intent' && (!only || only.includes(n.sessionId ?? ''))).sort((a, b) => b.lastTime.localeCompare(a.lastTime))[0];
}

/** Opens the latest turn and frames it with what it did. */
function focusLatest(dur?: number): void {
  if (!ts) return;
  record('focus');
  const last = latestIntent();
  const id = last ? ts.mind.primary(last.id) : null;
  if (!id) return;
  const anchor = ts.mind.visAnc(id);
  let changed = ts.mind.openTo(id);
  if (!ts.mind.isOpen(id) && ts.mind.byId.get(id)?.kids.length) {
    ts.mind.toggle(id);
    changed = true;
  }
  if (changed) ts.mind.render({ anchor });
  ts.graph.focus([id, ...ts.mind.visibleKids(id)], { maxK: 1.05, minK: 0.7, right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64, dur });
}

function onTopoSelect(id: string | null): void {
  if (!ts) return;
  if (!id) {
    ts.panel.close();
    ts.panelKey = null;
    return;
  }
  const m = ts.mind.byId.get(id);
  // Groups fold and unfold on click; sessions and turns open on click (the knob folds them).
  if (m?.kids.length && (m.kind === 'group' || m.kind === 'phase' || !ts.mind.isOpen(id))) {
    ts.mind.toggle(id);
    ts.mind.render({ anchor: id });
    ts.graph.select(id);
    applyTopoSearch();
  }
  openTopoPanel(id);
  ts.mind.reveal(id, { right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64 });
}

/** Panel for a fold-only node (a group or phase): what it holds. */
function mindListPanel(mind: MindMap, m: MNode, kicker: string, go: (id: string) => void, refold: () => void): Child[] {
  const open = mind.isOpen(m.id);
  return [
    h('div', { class: 'gp-kicker' }, kicker, h('span', { class: 'muted' }, `${mind.leaves(m.id)} 项`)),
    h('h3', { class: 'gp-title' }, m.title),
    m.sub ? h('p', { class: 'gp-p muted' }, m.sub) : null,
    h(
      'div',
      { class: 'gp-sec' },
      h('div', { class: 'gp-h' }, m.kids.length > 40 ? `包含（前 40 / ${m.kids.length}）` : '包含'),
      h(
        'div',
        { class: 'gp-rels' },
        m.kids.slice(0, 40).map((k) => h('button', { class: 'gp-rel', onClick: () => go(k.id) }, k.tag ? h('span', { class: 'tk' }, k.tag) : null, h('span', null, k.title), k.kids.length ? h('span', { class: 'muted small' }, ` · ${mind.leaves(k.id)} 项`) : null)),
      ),
    ),
    h(
      'div',
      { class: 'gp-actions' },
      h(
        'button',
        {
          class: 'btn',
          onClick: () => {
            record('fold');
            mind.toggle(m.id, true);
            refold();
          },
        },
        '展开整枝',
      ),
      open
        ? h(
            'button',
            {
              class: 'btn',
              onClick: () => {
                record('fold');
                mind.toggle(m.id);
                refold();
              },
            },
            '收起',
          )
        : null,
    ),
  ];
}

function openTopoGroupPanel(m: MNode): void {
  if (!ts) return;
  const st = ts;
  const kicker = m.kind === 'phase' ? '同类的连续几轮' : m.detached ? '旁支 · 不在主线上，没连到中间' : m.kind === 'area' ? '区域' : '同类收起的一组';
  st.panel.open(
    mindListPanel(st.mind, m, kicker, (id) => focusTopoNode(id), () => {
      st.mind.render({ anchor: m.id });
      applyTopoSearch();
      openTopoPanel(m.id);
    }),
  );
}

function openSessionPanel(sid: string): void {
  if (!ts) return;
  const st = ts;
  const t = st.topo;
  const ss = t.sessions.find((x) => x.id === sid);
  const list = t.nodes.filter((n) => n.type === 'intent' && n.sessionId === sid).sort((a, b) => a.time.localeCompare(b.time));
  const doms: Partial<Record<Domain, number>> = {};
  for (const n of list) doms[n.domain ?? 'other'] = (doms[n.domain ?? 'other'] ?? 0) + 1;
  const corrected = list.filter((n) => n.metrics?.corrected).length;
  const verified = list.filter((n) => n.metrics?.verified).length;
  const secs = list.reduce((s, n) => s + (n.metrics?.durationSec ?? 0), 0);
  const actions: HTMLElement[] = [];
  if (st.code) {
    if (story.sessions.some((x) => x.id === sid) && story.groups.length) actions.push(h('button', { class: 'btn btn-primary', onClick: () => setView('doc') }, '看这个会话的代码改动 →'));
  } else if (ss?.reviewUrl) actions.push(h('button', { class: 'btn btn-primary', onClick: () => pageModal(ss.reviewUrl!, ss.title || '这个会话') }, '细看这个会话'));
  if (ss?.resumeCommand) actions.push(copyButton(() => ss.resumeCommand ?? '', '复制继续命令', '继续命令已复制'));
  const just = st.only?.length === 1 && st.only[0] === sid;
  if (t.sessions.length > 1 && !st.code) actions.push(h('button', { class: 'btn', onClick: () => setTopoOnly(just ? null : sid) }, just ? '回到全部会话' : '只看这个会话'));
  st.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: 'tk tk-intent' }, ss?.agentLabel ?? '会话'), ss?.active ? h('span', { class: 'live-pill' }, h('i', { class: 'live-dot' }), '进行中') : null),
    h('h3', { class: 'gp-title' }, ss?.title || list[0]?.title || '未命名会话'),
    h('div', { class: 'gp-meta muted small' }, [ss ? fmtRange(ss.startedAt, ss.endedAt) : null, `${list.length} 轮`, secs ? `专注 ${fmtDur(secs)}` : null].filter(Boolean).join(' · ')),
    domainBar(doms),
    h('div', { class: 'chips' }, verified ? chip(`${verified} 轮验证过`) : null, corrected ? chip(`${corrected} 轮被你纠正`, 'chip-warn') : null),
    h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, '每一轮'), h('div', { class: 'gp-rels' }, list.map((n) => topoRel(n.id, topoNodeLine(n), `st-${n.status ?? 'ok'}`)))),
    actions.length ? h('div', { class: 'gp-actions' }, actions) : null,
  ]);
}

function openProjectPanel(): void {
  if (!ts) return;
  const t = ts.topo;
  const sess = [...t.sessions].sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  ts.panel.open([
    h('div', { class: 'gp-kicker' }, '项目'),
    h('h3', { class: 'gp-title' }, t.project.name),
    h('div', { class: 'gp-meta muted small mono' }, t.project.root),
    h(
      'div',
      { class: 'gp-sec' },
      h('div', { class: 'gp-h' }, `会话 ${sess.length}`),
      h(
        'div',
        { class: 'gp-rels' },
        sess.map((ss) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(`ss:${ss.id}`) }, h('span', { class: 'tk' }, `${ss.turns} 轮`), h('span', null, ss.title || '未命名会话'), h('span', { class: 'muted small' }, ` · ${fmtAgo(ss.endedAt)}`))),
      ),
    ),
  ]);
}

/** Ids of the latest turn: its intent plus that turn's steps, evidence, conclusions, checks and issues. */
function openReviewFor(n: TopoNode): void {
  const ss = ts?.topo.sessions.find((x) => x.id === n.sessionId);
  if (ss?.reviewUrl) pageModal(ss.reviewUrl, ss.title || '这个会话');
  else toast('这个会话的页面只在观察员运行时可以打开（snowprint observe）', 'warn');
}

function topoRel(id: string, text: Child, cls = ''): HTMLElement {
  return h('button', { class: `gp-rel ${cls}`, onClick: () => focusTopoNode(id) }, text);
}

function topoNodeLine(n: TopoNode): Child[] {
  const kind = n.type === 'intent' ? DOMAIN_SHORT[n.domain ?? 'other'] : n.type === 'step' ? (STEP_TAG[n.tags[0] ?? ''] ?? '步骤') : TOPO_TYPE[n.type];
  // A request reads as its condensed title, the way the left side shows it — never the raw message.
  const title = n.type === 'intent' ? (inputTitles.get(n.id) ?? n.title) : n.title;
  return [h('span', { class: `tk tk-${n.type}${n.type === 'intent' ? ` dm-${n.domain ?? 'other'}` : ''}` }, kind), h('span', null, title)];
}

/** Every intent that made or changed an artifact (directly or through one of its steps), oldest first. */
function touchingTurns(id: string): { intent: TopoNode; kind: TopoEdgeKind; time: string }[] {
  if (!ts) return [];
  const out = new Map<string, { intent: TopoNode; kind: TopoEdgeKind; time: string }>();
  for (const e of ts.inn.get(id) ?? []) {
    if (e.kind !== 'made' && e.kind !== 'changed') continue;
    const src = ts.byId.get(e.from);
    const iid = src ? intentOfNode(src, ts) : null;
    const intent = iid ? ts.byId.get(iid) : undefined;
    if (!intent) continue;
    const cur = out.get(intent.id);
    if (!cur || e.kind === 'made') out.set(intent.id, { intent, kind: cur?.kind === 'made' ? 'made' : e.kind, time: e.time });
  }
  return [...out.values()].sort((a, b) => a.intent.time.localeCompare(b.intent.time));
}

function metricsGrid(m: IntentMetrics): HTMLElement {
  const dur = m.durationSec >= 3600 ? `${(m.durationSec / 3600).toFixed(1)} 小时` : m.durationSec >= 60 ? `${Math.round(m.durationSec / 60)} 分钟` : `${m.durationSec} 秒`;
  const cell = (k: string, v: Child, cls = ''): HTMLElement => h('div', { class: `mg-c ${cls}` }, h('div', { class: 'mg-v' }, v), h('div', { class: 'mg-k' }, k));
  return h(
    'div',
    { class: 'mgrid' },
    cell('用时', dur),
    cell('工具调用', m.toolCalls),
    cell('查阅', m.lookups),
    cell('改动', m.edits),
    cell('检查', m.failedChecks ? [String(m.checks), h('span', { class: 'minus' }, ` ✗${m.failedChecks}`)] : m.checks),
    cell('弯路', m.deadEnds, m.deadEnds ? 'warn' : ''),
    cell('被纠正', m.corrected ? '是' : '否', m.corrected ? 'bad' : ''),
    cell('已验证', m.verified ? '是' : '否', m.verified ? 'ok' : ''),
  );
}

/** Panel for a map node (tree id) or a topology node (its id). */
// ---- results, requests and sources: panels, previews, opening

function findDeliverable(ref: string): TopoDeliverable | undefined {
  return ts?.topo.deliverables?.find((d) => d.id === ref);
}

function findSource(ref: string): TopoSource | undefined {
  return ts?.topo.sources?.find((x) => x.id === ref);
}

/** Opens a project file in its default app, or shows it in the file manager (live page only). */
async function openInApp(path: string, reveal = false): Promise<void> {
  const t = ts?.topo;
  if (!t?.live || !isHttp()) {
    toast('只有在观察员运行时才能直接打开（snowprint observe）', 'warn');
    return;
  }
  try {
    const r = await fetch(`${t.live.api}open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: t.project.key, path, reveal }) });
    toast(r.ok ? (reveal ? '已在访达中显示' : '已用默认应用打开') : '打不开这个文件', r.ok ? 'ok' : 'warn');
  } catch {
    toast('观察员没有响应', 'warn');
  }
}

/** Looks at a result without leaving the map: pages and images in a window, documents and answers as text, code over the map. */
function openResult(d: TopoDeliverable): void {
  if (!ts) return;
  const t = ts.topo;
  const pv = dlPreview(t, d);
  const title = olIndex.get(d.id)?.title ?? d.title;
  const ext = /\.[a-z0-9]+$/i.exec(d.entryRel ?? d.entry ?? '')?.[0]?.toLowerCase() ?? '';
  switch (pv.kind) {
    case 'frame':
    case 'image':
      if (pv.href) return previewModal(pv.href, /^https?:/.test(pv.href) && !pv.href.startsWith(t.live?.preview ?? '\u0000'), title);
      break;
    case 'text':
      // A shared copy opened from disk can't read its files: show the file itself in the window.
      if (shareFiles && pv.href && !isHttp() && !d.excerpt) return previewModal(pv.href, false, title);
      return textModal(title, d.excerpt ?? null, pv.href, d.kind === 'answer' || /^\.(md|mdx)$/.test(ext));
    case 'app':
      // Office files need their own app: that opens beside the browser, the map stays.
      if (d.entry && t.live && isHttp()) return void openInApp(d.entry);
      if (pv.href) return previewModal(pv.href, false, title);
      break;
    case 'editor': {
      const files = d.fileIds.map((id) => ts!.byId.get(id)?.file).filter(isDefined);
      const spot = ts.code ? codeSpot({ files }) : null;
      if (spot) return showCodeAt(spot);
      if (d.entry && t.live && isHttp() && TEXT_EXT.test(ext)) return textModal(title, null, `${t.live.preview}${d.entryRel ? encodeRel(d.entryRel) : `@${encodeRel(d.entry)}`}`, ext === '.md');
      if (pv.href) {
        location.href = pv.href; // the editor app
        return;
      }
      break;
    }
    default:
      break;
  }
  toast('这项成果没有可打开的文件', 'warn');
}

function openSource(x: TopoSource): void {
  if (!ts) return;
  const t = ts.topo;
  const href = srcHref(t, x);
  const ext = /\.[a-z0-9]+$/i.exec(x.detail)?.[0]?.toLowerCase() ?? '';
  if (x.kind === 'url' && href) return previewModal(href, true, x.title);
  if (x.kind === 'dir') {
    if (t.live && isHttp()) return void openInApp(x.detail);
    if (href) return previewModal(href, false, x.title);
  }
  if (x.kind === 'file' && href) {
    if (TEXT_EXT.test(ext) && /^https?:/.test(href)) return textModal(x.title, null, href, /^\.(md|mdx)$/.test(ext));
    if (/^\.(docx?|pptx?|key|xlsx?|numbers|pages|rtf)$/.test(ext) && t.live && isHttp()) return void openInApp(x.detail);
    return previewModal(href, false, x.title);
  }
  if (x.kind === 'image' && href) return previewModal(href, false, x.title);
  openTopoPanel(x.id);
}

/** Another page of this product (a session's own page) in a window over this one. */
function pageModal(href: string, title: string): void {
  modal(title, h('iframe', { class: 'pv-big pv-page', src: href, title }), { href });
}

/** A card's 预览 / 打开 pill. */
function topoLink(id: string): void {
  if (!ts) return;
  const ref = ts.mind.refOf(id);
  if (ref.startsWith('dl:')) {
    const d = findDeliverable(ref);
    if (d) openResult(d);
  } else if (ref.startsWith('src:')) {
    const x = findSource(ref);
    if (x) openSource(x);
  }
}

/** A page shown as a scaled-down desktop window; click to see it large. */
function framePreview(href: string, external: boolean, title: string): HTMLElement {
  const W = 1280;
  const H = 800;
  const frame = h('iframe', { class: 'pv-if', src: href, loading: 'lazy', title, referrerpolicy: 'no-referrer', ...(external ? { sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups' } : {}) });
  const box = h('div', { class: 'pv pv-frame' }, h('div', { class: 'pv-chrome' }, h('i'), h('i'), h('i'), h('span', { class: 'pv-url' }, href.replace(/^https?:\/\/(localhost|127\.0\.0\.1):\d+\/[^/]+\/f\/[^/]+\//, '').replace(/^file:\/\//, ''))), h('div', { class: 'pv-stage' }, frame), h('button', { class: 'pv-zoom', title: '放大预览', onClick: () => previewModal(href, external, title) }, '放大'));
  const fit = (): void => {
    const w = box.clientWidth;
    if (!w) return;
    const k = w / W;
    frame.style.width = `${W}px`;
    frame.style.height = `${H}px`;
    frame.style.transform = `scale(${k})`;
    (frame.parentElement as HTMLElement).style.height = `${Math.round(H * k)}px`;
  };
  requestAnimationFrame(fit);
  setTimeout(fit, 320);
  return box;
}

/** Closes the open window, if any. */
let modalClose: (() => void) | null = null;

/** A window over the page (the map stays behind it): Esc, ⌘Z or a click outside closes it. */
function modal(title: string, body: HTMLElement, o: { href?: string | null; note?: string | null } = {}): void {
  modalClose?.();
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    if (modalClose !== close) return;
    modalClose = null;
    m.classList.remove('show');
    setTimeout(() => m.remove(), 220);
    document.removeEventListener('keydown', onKey, true);
    refreshUndoButtons();
  };
  const m = h(
    'div',
    { class: 'pv-modal', role: 'dialog', 'aria-label': title, onClick: (e: MouseEvent) => e.target === m && close() },
    h(
      'div',
      { class: 'pv-win' },
      h(
        'div',
        { class: 'pv-bar' },
        h('button', { class: 'pv-dot pv-close', title: '关闭（Esc）', 'aria-label': '关闭', onClick: close }),
        h('i', { class: 'pv-dot' }),
        h('i', { class: 'pv-dot' }),
        h('span', { class: 'pv-title' }, title, o.note ? h('span', { class: 'pv-note' }, o.note) : null),
        o.href && !o.href.startsWith('vscode:') ? h('a', { class: 'pv-open', href: o.href, target: '_blank', rel: 'noopener' }, '在新窗口打开 ↗') : null,
      ),
      body,
    ),
  );
  document.body.append(m);
  document.addEventListener('keydown', onKey, true);
  modalClose = close;
  refreshUndoButtons();
  requestAnimationFrame(() => m.classList.add('show'));
}

/** A page, image or file in a window over the map. */
function previewModal(href: string, external: boolean, title: string): void {
  modal(title, h('iframe', { class: 'pv-big', src: href, title, referrerpolicy: 'no-referrer', ...(external ? { sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups' } : {}) }), { href, note: external ? '网站不让嵌入时是空白：点右上角在新窗口打开' : null });
}

/** A document or a code file as text in a window: Markdown rendered, the rest as it is. Reads the whole file when it can. */
function textModal(title: string, text: string | null, href: string | null, md: boolean): void {
  const show = (t: string): HTMLElement[] => (md ? mdRender(t) : [h('pre', { class: 'md-pre pv-code' }, t)]);
  const body = h('div', { class: 'pv-docwin' }, h('div', { class: 'pv-doc md' }, text ? show(text) : h('p', { class: 'muted' }, '正在读取…')));
  modal(title, body, { href });
  // A relative link (a shared copy) reads over http; opened from disk the browser won't let the page read it.
  if (!href || !(/^https?:/.test(href) || (!/^[a-z][\w+.-]*:/i.test(href) && isHttp()))) {
    if (!text) body.firstElementChild?.replaceChildren(h('p', { class: 'muted' }, '这里读不到文件内容：用观察员打开的页面（snowprint observe）可以直接看。'));
    return;
  }
  fetch(href)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((t) => body.firstElementChild?.replaceChildren(...show(t.length > 400_000 ? `${t.slice(0, 400_000)}\n…（太长，只显示前一部分）` : t)))
    .catch(() => {
      if (!text) body.firstElementChild?.replaceChildren(h('p', { class: 'muted' }, '读不到这个文件。'));
    });
}

const TEXT_EXT = /^\.(md|mdx|txt|rst|csv|tsv|tex|log|json|ya?ml|toml|xml|py|m?js|cjs|ts|tsx|jsx|css|scss|go|rs|java|kt|swift|sh|rb|php|c|h|cpp|sql)$/;

/** Inline Markdown: **bold**, `code`, [text](http…). Text only — never HTML. */
function mdInline(src: string): Child[] {
  const out: Child[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const m of src.matchAll(re)) {
    if (m.index > last) out.push(src.slice(last, m.index));
    if (m[1] !== undefined) out.push(h('strong', null, m[1]));
    else if (m[2] !== undefined) out.push(h('code', null, m[2]));
    else if (m[3] !== undefined) out.push(/^https?:\/\//.test(m[4] ?? '') ? h('a', { href: m[4], target: '_blank', rel: 'noopener' }, m[3]) : m[3]);
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

/** A small, safe Markdown view for previews: headings, lists, quotes, code, tables, paragraphs. */
function mdRender(text: string): HTMLElement[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: HTMLElement[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    if (!ln.trim()) {
      i++;
      continue;
    }
    const fence = /^```/.exec(ln);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) body.push(lines[i]!);
      i++;
      out.push(h('pre', { class: 'md-pre' }, body.join('\n')));
      continue;
    }
    const hd = /^(#{1,6})\s+(.*)$/.exec(ln);
    if (hd) {
      const tag = (['h3', 'h4', 'h5', 'h6'] as const)[Math.min(3, hd[1]!.length - 1)]!;
      out.push(h(tag, { class: 'md-h' }, mdInline(hd[2]!.replace(/#+\s*$/, ''))));
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(ln)) {
      out.push(h('hr', { class: 'md-hr' }));
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(ln)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!); i++) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(lines[i]!)) continue;
        rows.push(lines[i]!.trim().slice(1, -1).split('|').map((c) => c.trim()));
      }
      out.push(h('div', { class: 'md-tw' }, h('table', { class: 'md-t' }, rows.map((r, ri) => h('tr', null, r.map((c) => h(ri ? 'td' : 'th', null, mdInline(c))))))));
      continue;
    }
    if (/^\s*>/.test(ln)) {
      const q: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) q.push(lines[i]!.replace(/^\s*>\s?/, ''));
      out.push(h('blockquote', { class: 'md-q' }, mdInline(q.join(' '))));
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(ln)) {
      const ordered = /^\s*\d/.test(ln);
      const items: HTMLElement[] = [];
      for (; i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!); i++) items.push(h('li', null, mdInline(lines[i]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ''))));
      out.push(h(ordered ? 'ol' : 'ul', { class: 'md-l' }, items));
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|\s*>|\s*([-*+]|\d+[.)])\s+|\s*\|)/.test(lines[i]!); i++) para.push(lines[i]!.trim());
    if (!para.length) {
      para.push(ln.trim());
      i++;
    }
    out.push(h('p', { class: 'md-p' }, mdInline(para.join(' '))));
  }
  return out;
}

function previewFor(t: Topology, d: TopoDeliverable): HTMLElement | null {
  const pv = dlPreview(t, d);
  const name = d.entry ? basename(d.entry) : d.title;
  switch (pv.kind) {
    case 'frame':
      return pv.href ? framePreview(pv.href, /^https?:/.test(pv.href) && !pv.href.startsWith(t.live?.preview ?? '\u0000'), d.title) : null;
    case 'image':
      return pv.href ? h('div', { class: 'pv pv-img' }, h('img', { src: pv.href, alt: d.title, loading: 'lazy' })) : null;
    case 'text':
      return d.excerpt ? h('div', { class: 'pv pv-text' }, h('div', { class: 'pv-doc md' }, mdRender(d.excerpt))) : null;
    case 'app':
      return h('div', { class: 'pv pv-file' }, h('div', { class: `pv-icon ok-${d.kind}` }, OUT_KIND[d.kind]), h('div', null, h('div', { class: 'pv-name' }, name), h('div', { class: 'muted small' }, '用默认应用打开查看')));
    default:
      return null;
  }
}

function openDeliverablePanel(d: TopoDeliverable): void {
  if (!ts) return;
  const st = ts;
  const t = st.topo;
  const pv = dlPreview(t, d);
  const steps = d.intentIds
    .map((i) => st.byId.get(i))
    .filter(isDefined)
    .sort((a, b) => a.time.localeCompare(b.time));
  const files = d.fileIds.map((id) => st.byId.get(id)).filter(isDefined);
  const srcs = (t.sources ?? []).filter((x) => x.intentIds.some((i) => d.intentIds.includes(i)));
  const actions: HTMLElement[] = [];
  // The main action looks at it in a window over the map; a new window is there when you want one.
  const look = pv.kind === 'frame' || pv.kind === 'image' ? (d.kind === 'site' ? '预览网站' : '预览') : pv.kind === 'text' ? (d.kind === 'answer' ? '读完整回答' : '阅读全文') : pv.kind === 'app' ? (t.live && isHttp() && d.entry ? '用默认应用打开' : '预览') : pv.kind === 'editor' ? '看代码' : null;
  if (look && (pv.href || pv.kind === 'text' || pv.kind === 'editor')) actions.push(h('button', { class: 'btn btn-primary', onClick: () => openResult(d) }, look));
  if (pv.href && /^(https?|file):/.test(pv.href) && pv.kind !== 'app') actions.push(h('a', { class: 'btn btn-ghost', href: pv.href, target: '_blank', rel: 'noopener' }, '新窗口打开 ↗'));
  else if (pv.kind === 'editor' && pv.href) actions.push(h('a', { class: 'btn btn-ghost', href: pv.href }, '在编辑器中打开'));
  if (d.kind === 'answer' && d.excerpt) actions.push(copyButton(() => d.excerpt ?? '', '复制回答', '已复制'));
  if (d.url && d.kind !== 'site') actions.push(h('button', { class: 'btn', onClick: () => previewModal(d.url!, true, `${d.title}（线上）`) }, '看线上版本'));
  if (d.entry && t.live && isHttp()) actions.push(h('button', { class: 'btn', onClick: () => void openInApp(d.entry!, true) }, '在访达中显示'));
  if (d.entry) actions.push(copyButton(() => d.entry ?? '', '复制路径', '路径已复制'));
  const review = steps.map((n) => t.sessions.find((x) => x.id === n.sessionId)?.reviewUrl).find(isDefined) ?? null;
  if (d.kind === 'code' || d.kind === 'app' || d.kind === 'page') {
    const files = d.fileIds.map((id) => st.byId.get(id)?.file).filter(isDefined);
    const btn = codeButton({ files }, '逐行看代码改动', false, review);
    if (btn) actions.push(btn);
  }
  const root = t.project.root.replace(/\/+$/, '');
  st.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: `tk ok-${d.kind}` }, OUT_KIND[d.kind]), h('span', { class: 'muted' }, d.kind === 'site' ? '线上地址' : d.kind === 'answer' ? '写在对话里' : d.created ? '新建' : '修改'), d.url && d.kind !== 'site' ? h('span', { class: 'live-pill' }, h('i', { class: 'live-dot' }), '已上线') : null, !d.exists ? h('span', { class: 'chip chip-warn' }, '已不在原处') : null),
    h('h3', { class: 'gp-title' }, olIndex.get(d.id)?.title ?? (d.kind === 'answer' && steps[0]?.by === 'llm' ? steps[0].title : d.title)),
    d.path ? h('div', { class: 'gp-meta muted small mono gp-break' }, d.path) : null,
    olIndex.get(d.id)?.detail ? h('p', { class: 'gp-p' }, olIndex.get(d.id)!.detail) : null,
    (olIndex.get(d.id)?.members?.length ?? 0) > 1
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `这个成果包含 ${olIndex.get(d.id)!.members!.length} 项`),
          h('div', { class: 'gp-rels' }, olIndex.get(d.id)!.members!.map((id) => findDeliverable(id)).filter(isDefined).map((x) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(x.id) }, h('span', { class: `tk ok-${x.kind}` }, OUT_KIND[x.kind]), h('span', null, x.title)))),
        )
      : null,
    previewFor(t, d),
    actions.length ? h('div', { class: 'gp-actions' }, actions) : null,
    steps.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `关键步骤 ${steps.length}`),
          h(
            'ol',
            { class: 'sed-list' },
            steps.map((n) =>
              h(
                'li',
                { class: `sed-item dm-${n.domain ?? 'other'} st-${n.status ?? 'ok'}` },
                h('button', { class: 'sed-btn', onClick: () => focusTopoNode(st.mind.byRef.get(n.id)?.find((x) => st.mind.isAnc(d.id, x)) ?? n.id) }, h('span', { class: 'sed-when' }, `${fmtTime(n.time)} · ${DOMAIN_SHORT[n.domain ?? 'other']}`), h('span', { class: 'sed-title' }, askGist(n, 40))),
              ),
            ),
          ),
        )
      : null,
    steps.length ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, '来自你的要求'), h('div', { class: 'gp-rels' }, steps.map((n) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(`ask:${n.id}`) }, h('span', { class: 'tk tk-ask' }, '你'), h('span', null, truncate(askTitle(n.quote ?? n.title), 60)))))) : null,
    srcs.length ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, `用到的资料 ${srcs.length}`), h('div', { class: 'gp-rels' }, srcs.slice(0, 12).map((x) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(x.id) }, h('span', { class: 'tk' }, srcTag(x)), h('span', null, x.title))))) : null,
    files.length > 1 || (files.length === 1 && pv.kind !== 'editor')
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `文件 ${files.length}`),
          h(
            'div',
            { class: 'gp-files' },
            files.map((f) => {
              const rel = f.file ?? f.id.slice(2);
              return h(shareFiles ? 'span' : 'a', { class: 'gp-file', ...(shareFiles ? {} : { href: `vscode://file${encodeURI(`${root}/${rel}`)}` }), title: `${root}/${rel}` }, h('span', { class: 'mono' }, rel.split('/').slice(-2).join('/')), f.touches > 1 ? h('span', { class: 'muted small' }, `改过 ${f.touches} 次`) : null);
            }),
          ),
        )
      : null,
  ]);
}

/** A result, key step or open problem from the observer's outline of a session. */
function openOutlinePanel(ref: string): void {
  if (!ts) return;
  const st = ts;
  const e = olIndex.get(ref)!;
  const its = e.intentIds
    .map((i) => st.byId.get(i))
    .filter(isDefined)
    .sort((a, b) => a.time.localeCompare(b.time));
  const ss = st.topo.sessions.find((x) => x.id === its[0]?.sessionId);
  const kicker = e.kind === 'step' ? OL_STEP[e.stepKind ?? 'build'] : e.kind === 'open' ? '待处理' : RESULT_TAG[e.resultKind ?? 'finding'];
  const actions: HTMLElement[] = [];
  if (e.files.length) {
    const btn = codeButton({ files: e.files }, e.kind === 'step' ? '看这一步的代码改动 →' : '看相关代码 →', true, ss?.reviewUrl ?? null);
    if (btn) actions.push(btn);
  }
  const members = (e.members ?? []).map((id) => findDeliverable(id)).filter(isDefined);
  st.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: `tk ${e.kind === 'open' ? 'tk-issue' : 'tk-intent'}` }, kicker), e.status && e.status !== 'done' ? h('span', { class: `tstat st-${e.status === 'failed' ? 'fail' : 'partial'}` }, RESULT_STATUS[e.status]) : null, h('span', { class: 'muted small' }, '观察员整理')),
    h('h3', { class: 'gp-title' }, e.title),
    e.kind === 'step' && e.result ? h('div', { class: 'gp-meta muted small' }, `属于「${e.result}」`) : null,
    e.detail ? h('p', { class: 'gp-p' }, e.detail) : null,
    members.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `包含 ${members.length} 项`),
          h('div', { class: 'gp-rels' }, members.map((d) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(d.id) }, h('span', { class: `tk ok-${d.kind}` }, OUT_KIND[d.kind]), h('span', null, d.title)))),
        )
      : null,
    its.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `来自你的 ${its.length} 条输入`),
          h('div', { class: 'gp-rels' }, its.map((n) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(`ask:${n.id}`) }, h('span', { class: 'tk tk-ask' }, fmtTime(n.time)), h('span', null, inputTitles.get(n.id) ?? n.title)))),
        )
      : null,
    actions.length ? h('div', { class: 'gp-actions' }, actions) : null,
  ]);
}

function openAskPanel(n: TopoNode): void {
  if (!ts) return;
  const st = ts;
  const t = st.topo;
  const ss = t.sessions.find((x) => x.id === n.sessionId);
  const dls = (t.deliverables ?? []).filter((d) => d.intentIds.includes(n.id));
  const concl = t.nodes.filter((c) => c.type === 'conclusion' && intentOfNode(c, st) === n.id);
  const srcs = (t.sources ?? []).filter((x) => x.intentIds.includes(n.id));
  const fed = olByIntent.get(n.id)?.[0] ?? n.id;
  const actions: HTMLElement[] = st.mind.primary(fed) ? [h('button', { class: 'btn btn-primary', onClick: () => focusTopoNode(fed) }, '看它带来的步骤 →')] : [];
  actions.push(copyButton(() => n.quote ?? n.title, '复制原话', '已复制'));
  if (n.metrics?.edits) {
    const btn = codeButton({ turnKey: turnKeyOf(n) }, '逐行看代码改动', false, ss?.reviewUrl ?? null);
    if (btn) actions.push(btn);
  }
  const reqs = st.code
    ? story.requirements.filter((r) => {
        const tt = turnById.get(r.turnId);
        return !!tt && `${tt.sessionId}:${tt.index}` === turnKeyOf(n);
      })
    : [];
  st.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: 'tk tk-ask' }, '你的要求'), h('span', { class: `tk tk-intent dm-${n.domain ?? 'other'}` }, DOMAIN_NAME[n.domain ?? 'other']), n.status && n.status !== 'ok' ? h('span', { class: `tstat st-${n.status}` }, TOPO_STATUS[n.status]) : null),
    h('h3', { class: 'gp-title' }, inputTitles.get(n.id) ?? n.title),
    h('div', { class: 'gp-meta muted small' }, [ss ? sessionLabel(t, ss.id) : null, fmtTime(n.time)].filter(Boolean).join(' · ')),
    n.quote ? h('details', { class: 'gp-sec gp-orig' }, h('summary', { class: 'gp-h' }, '原话'), h('blockquote', { class: 'prompt gp-q' }, cleanPrompt(n.quote))) : null,
    reqs.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `需求覆盖 ${reqs.filter((r) => r.status === 'covered').length}/${reqs.length}`),
          h(
            'ul',
            { class: 'rq-mini' },
            reqs.map((r) => h('li', { class: `rq rq-${r.status}` }, h('span', { class: 'rq-ic', title: REQ_STATUS[r.status].label }, REQ_STATUS[r.status].icon), h('span', null, r.text, r.note ? h('span', { class: 'muted small' }, ` · ${r.note}`) : null))),
          ),
        )
      : null,
    dls.length || concl.length
      ? h(
          'div',
          { class: 'gp-sec' },
          h('div', { class: 'gp-h' }, `带来的成果 ${dls.length + concl.length}`),
          h('div', { class: 'gp-rels' }, [
            ...dls.map((d) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(d.id) }, h('span', { class: `tk ok-${d.kind}` }, OUT_KIND[d.kind]), h('span', null, d.title))),
            ...concl.map((c) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(c.id) }, h('span', { class: 'tk tk-conclusion' }, '结论'), h('span', null, c.title))),
          ]),
        )
      : h('p', { class: 'muted small' }, '这一次没有产出文件或结论（比如提问、提交、推送）。'),
    srcs.length ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, `用到的资料 ${srcs.length}`), h('div', { class: 'gp-rels' }, srcs.map((x) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(x.id) }, h('span', { class: 'tk' }, srcTag(x)), h('span', null, x.title))))) : null,
    h('div', { class: 'gp-actions' }, actions),
  ]);
}

function openSourcePanel(x: TopoSource): void {
  if (!ts) return;
  const st = ts;
  const t = st.topo;
  const asks = x.intentIds.map((i) => st.byId.get(i)).filter(isDefined);
  const href = srcHref(t, x);
  const ext = /\.[a-z0-9]+$/i.exec(x.detail)?.[0]?.toLowerCase() ?? '';
  let preview: HTMLElement | null = null;
  if ((x.kind === 'file' || x.kind === 'image') && href && /^\.(png|jpe?g|gif|webp|svg)$/.test(ext)) preview = h('div', { class: 'pv pv-img' }, h('img', { src: href, alt: x.title, loading: 'lazy' }));
  else if (x.kind === 'image') preview = h('p', { class: 'muted small' }, '这张图片当时没有存下来：只有新记录里粘贴的图片能显示。');
  if (x.kind === 'search') {
    const links = x.links ?? [];
    preview = h(
      'div',
      { class: 'gp-sec' },
      h('div', { class: 'gp-h' }, links.length ? `AI 看到的 ${links.length} 条结果` : '没有记下搜索结果'),
      links.length
        ? h(
            'div',
            { class: 'gp-links' },
            links.map((l) => {
              let host = '';
              try {
                host = new URL(l.url).hostname.replace(/^www\./, '');
              } catch {
                host = l.url;
              }
              return h('a', { class: 'gp-link', href: l.url, target: '_blank', rel: 'noopener' }, h('span', { class: 'gp-link-t' }, l.title), h('span', { class: 'gp-link-h muted small' }, host));
            }),
          )
        : h('p', { class: 'muted small' }, '这次搜索的结果没有出现在会话记录里（比如 Codex 的内置搜索）。可以在搜索引擎里重搜一次。'),
    );
  }
  else if (x.kind === 'file' && href && /^\.(html?|pdf)$/.test(ext)) preview = framePreview(href, false, x.title);
  const actions: HTMLElement[] = [];
  if (x.kind === 'search') actions.push(h('a', { class: 'btn btn-primary', href: `https://www.bing.com/search?q=${encodeURIComponent(x.detail)}`, target: '_blank', rel: 'noopener' }, '在搜索引擎里打开 ↗'));
  if (href) {
    actions.push(h('button', { class: 'btn btn-primary', onClick: () => openSource(x) }, x.kind === 'url' ? '预览网页' : x.kind === 'dir' ? '看文件夹' : x.kind === 'image' ? '看大图' : '预览'));
    actions.push(h('a', { class: 'btn btn-ghost', href, target: '_blank', rel: 'noopener' }, '新窗口打开 ↗'));
  } else if (x.kind === 'dir' && t.live && isHttp()) actions.push(h('button', { class: 'btn btn-primary', onClick: () => void openInApp(x.detail) }, '打开文件夹'));
  if ((x.kind === 'file' || x.kind === 'dir') && t.live && isHttp()) actions.push(h('button', { class: 'btn', onClick: () => void openInApp(x.detail, true) }, '在访达中显示'));
  if (x.kind !== 'image') actions.push(copyButton(() => x.detail, x.kind === 'url' ? '复制链接' : x.kind === 'search' ? '复制搜索词' : '复制路径', '已复制'));
  st.panel.open([
    h('div', { class: 'gp-kicker' }, h('span', { class: 'tk' }, srcTag(x)), h('span', { class: 'muted' }, x.fromPrompt ? '你给的' : x.inProject ? 'AI 读过的项目文件' : x.kind === 'search' ? 'AI 搜索过' : 'AI 查阅过'), x.count > 1 ? h('span', { class: 'muted' }, `${x.count} 次`) : null),
    h('h3', { class: 'gp-title' }, x.title),
    x.kind !== 'image' && x.kind !== 'search' && x.detail !== x.title ? h('div', { class: 'gp-meta muted small mono gp-break' }, x.detail) : null,
    preview,
    actions.length ? h('div', { class: 'gp-actions' }, actions) : null,
    asks.length ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, `用在 ${asks.length} 次要求里`), h('div', { class: 'gp-rels' }, asks.map((n) => h('button', { class: 'gp-rel', onClick: () => focusTopoNode(`ask:${n.id}`) }, h('span', { class: 'tk tk-ask' }, '你'), h('span', null, truncate(askTitle(n.quote ?? n.title), 60)))))) : null,
  ]);
}

function openTopoPanel(key: string): void {
  if (!ts) return;
  ts.panelKey = key;
  const tid = ts.mind.primary(key);
  const m = tid ? ts.mind.byId.get(tid) : undefined;
  const ref = m?.ref ?? key;
  if (ref === 'root') return openProjectPanel();
  if (ref.startsWith('ss:')) return openSessionPanel(ref.slice(3));
  if (ref.startsWith('dl:')) {
    const d = findDeliverable(ref);
    if (d) return openDeliverablePanel(d);
  }
  if (ref.startsWith('src:')) {
    const x = findSource(ref);
    if (x) return openSourcePanel(x);
  }
  if (ref.startsWith('ask:')) {
    const n = ts.byId.get(ref.slice(4));
    if (n) return openAskPanel(n);
  }
  if (ref.startsWith('rk:')) {
    const r = story.risks.find((x) => `rk:${x.id}` === ref);
    if (r) return openRiskPanel(r);
  }
  if ((ref.startsWith('ol:') || ref.startsWith('olx:')) && olIndex.has(ref)) return openOutlinePanel(ref);
  const n = ts.byId.get(ref);
  if (!n) {
    if (m) openTopoGroupPanel(m);
    return;
  }
  const id = n.id;
  const t = ts.topo;
  const ss = t.sessions.find((x) => x.id === n.sessionId);
  const st = n.status;
  const quote =
    n.quote === null
      ? null
      : n.type === 'intent'
        ? h('blockquote', { class: 'prompt gp-q' }, cleanPrompt(n.quote))
        : n.type === 'evidence'
          ? h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, n.tool ? `${n.tool} 的输出` : '原文'), h('pre', { class: 'output gp-out' }, n.quote))
          : n.type === 'check'
            ? h('code', { class: 'gp-cmd' }, n.quote)
            : h('pre', { class: 'output gp-code' }, n.quote);
  // Relations grouped by edge kind.
  const groups = new Map<string, HTMLElement[]>();
  const addRel = (label: string, el: HTMLElement): void => {
    (groups.get(label) ?? groups.set(label, []).get(label)!).push(el);
  };
  for (const e of ts.out.get(id) ?? []) {
    if (e.kind === 'contains') continue;
    const o = ts.byId.get(e.to);
    if (!o) continue;
    const word = isContra(e) ? '否定' : TOPO_EDGE[e.kind][0];
    addRel(word, topoRel(o.id, [...topoNodeLine(o), e.label && e.label !== word ? h('span', { class: 'muted small' }, ` · ${truncate(e.label, 22)}`) : null], `te-${e.kind}${isContra(e) ? ' te-contra' : ''}`));
  }
  for (const e of ts.inn.get(id) ?? []) {
    if (e.kind === 'contains' && n.type === 'artifact') continue;
    const o = ts.byId.get(e.from);
    if (!o) continue;
    const word = isContra(e) ? '被否定' : TOPO_EDGE[e.kind][1];
    addRel(word, topoRel(o.id, [...topoNodeLine(o), e.label && e.label !== TOPO_EDGE[e.kind][0] ? h('span', { class: 'muted small' }, ` · ${truncate(e.label, 22)}`) : null], `te-${e.kind}${isContra(e) ? ' te-contra' : ''}`));
  }
  const rels = [...groups].map(([label, els]) => h('div', { class: 'gp-sec' }, h('div', { class: 'gp-h' }, `${label} ${els.length}`), h('div', { class: 'gp-rels' }, els)));
  let special: Child = null;
  if (n.type === 'artifact' || n.type === 'file') {
    const turns =
      n.type === 'artifact'
        ? touchingTurns(n.id)
        : (() => {
            const ids = [n.id, ...(ts.out.get(n.id) ?? []).filter((e) => e.kind === 'contains').map((e) => e.to)];
            const m = new Map<string, { intent: TopoNode; kind: TopoEdgeKind; time: string }>();
            for (const aid of ids) for (const tt of touchingTurns(aid)) if (!m.has(tt.intent.id) || tt.kind === 'made') m.set(tt.intent.id, tt);
            return [...m.values()].sort((a, b) => a.intent.time.localeCompare(b.intent.time));
          })();
    const sessionsTouching = new Set(turns.map((x) => x.intent.sessionId));
    special = h(
      'div',
      { class: 'gp-sec gp-sediment' },
      h('div', { class: 'gp-h' }, `沉淀 · ${turns.length} 轮改过它${sessionsTouching.size > 1 ? `，跨 ${sessionsTouching.size} 个会话` : ''}`),
      turns.length
        ? h(
            'ol',
            { class: 'sed-list' },
            turns.map((x) =>
              h(
                'li',
                { class: `sed-item dm-${x.intent.domain ?? 'other'} st-${x.intent.status ?? 'ok'}` },
                h(
                  'button',
                  { class: 'sed-btn', onClick: () => focusTopoNode(x.intent.id) },
                  h('span', { class: 'sed-when' }, `${sessionLabel(t, x.intent.sessionId)} · ${fmtTime(x.intent.time)}`),
                  h('span', { class: 'sed-title' }, x.intent.title),
                  h('span', { class: `sed-kind sk-${x.kind}` }, x.kind === 'made' ? '新建' : '修改'),
                ),
              ),
            ),
          )
        : h('p', { class: 'muted small' }, '还没有记录到改动它的轮次。'),
    );
  }
  const actions: HTMLElement[] = [];
  if (n.type === 'intent' || n.type === 'artifact' || n.type === 'file') {
    const btn = codeButton(nodeTarget(n), n.type === 'intent' ? '看这一轮的代码改动 →' : '看它的代码改动 →', true, n.type === 'intent' ? (ss?.reviewUrl ?? null) : null);
    if (btn) actions.push(btn);
  }
  if (n.type === 'intent' && ss?.resumeCommand) actions.push(copyButton(() => ss.resumeCommand ?? '', '复制继续命令', '继续命令已复制'));
  const su = n.detail ? undefined : storyUnitOf(n);
  ts.panel.open([
    h(
      'div',
      { class: 'gp-kicker' },
      h('span', { class: `tk tk-${n.type}${n.type === 'intent' ? ` dm-${n.domain ?? 'other'}` : ''}` }, n.type === 'intent' ? DOMAIN_NAME[n.domain ?? 'other'] : n.type === 'step' ? (STEP_TAG[n.tags[0] ?? ''] ?? '步骤') : TOPO_TYPE[n.type]),
      st ? h('span', { class: `tstat st-${st}` }, TOPO_STATUS[st]) : null,
      n.by === 'llm' ? h('span', { class: 'tag-ai' }, 'AI 观察') : h('span', { class: 'tag-rule' }, '规则'),
    ),
    h('h3', { class: 'gp-title' }, n.title),
    h(
      'div',
      { class: 'gp-meta muted small' },
      [ss ? sessionLabel(t, ss.id) : null, n.file && n.type !== 'file' ? n.file : null, fmtTime(n.time), n.lastTime && n.lastTime !== n.time ? `最近 ${fmtAgo(n.lastTime)}` : null].filter(Boolean).join(' · '),
    ),
    n.detail ? h('p', { class: 'gp-p' }, n.detail) : null,
    su ? unitNote(su) : null,
    n.notice ? h('div', { class: 'un-notice gp-notice' }, h('span', { class: 'un-lead' }, '留意'), n.notice) : null,
    quote,
    n.metrics ? metricsGrid(n.metrics) : null,
    n.type === 'artifact' || n.type === 'file' ? h('div', { class: 'chips' }, chip(`${n.weight} 行`), chip(`改过 ${n.touches} 轮`), n.importance === 3 ? h('span', { class: 'core-badge' }, '核心') : null, n.tags.map((tg) => chip(tg, 'chip-muted'))) : null,
    special,
    rels,
    actions.length ? h('div', { class: 'gp-actions' }, actions) : null,
  ]);
}

function setupTopoKeys(): void {
  document.addEventListener('keydown', (e) => {
    if (!ts || (ts.code && view !== 'graph')) return;
    if (e.key === 'Escape') {
      if (helpEl?.classList.contains('show')) toggleHelp();
      else if (drawerEl?.classList.contains('open')) closeDrawer();
      else if (isTyping(e.target)) (e.target as HTMLElement).blur();
      else if (ts.tourIdx >= 0) {
        record('esc');
        endMapTour();
      } else if (ts.panel.isOpen()) {
        record('esc');
        ts.panel.close();
        ts.panelKey = null;
        ts.graph.select(null);
      } else if (ts.search.value) {
        record('esc');
        ts.search.value = '';
        applyTopoSearch();
      }
      return;
    }
    if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (ts.tourIdx >= 0 && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      goMapTour(ts.tourIdx + (e.key === 'ArrowRight' ? 1 : -1));
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'c':
        if (!ts.code) return;
        setView('doc');
        break;
      case 't':
        if (!ts.code || !story.tour.length) return;
        startMapTour(0);
        break;
      case 'f':
        if (!ts.code) return;
        openDrawer();
        break;
      case '/':
        ts.search.focus();
        break;
      case '0':
        ts.graph.fit({ right: ts.panel.isOpen() ? PANEL_W : 0, bottom: 64 });
        break;
      case 'h':
        ts.mind.home();
        break;
      case 'l':
        focusLatest();
        break;
      case '1':
      case '2':
      case '3':
      case '4':
        topoLevels(Number(e.key));
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown':
        topoStep(e.key.slice(5).toLowerCase() as 'left' | 'right' | 'up' | 'down');
        break;
      case ' ': {
        const sel = ts.graph.selected;
        if (sel && ts.mind.byId.get(sel)?.kids.length) topoFold(sel, e.shiftKey);
        else toggleReplay();
        break;
      }
      case '[':
      case ']': {
        const v = Number(ts.scrub.input.value) + (e.key === ']' ? 1 : -1);
        ts.scrub.input.value = String(Math.max(0, Math.min(Number(ts.scrub.input.max), v)));
        applyScrub();
        break;
      }
      case '+':
      case '=':
      case '-':
        ts.graph.zoomBy(e.key === '-' ? 0.8 : 1.25);
        break;
      case 'Enter': {
        const id = ts.graph.selected;
        const ref = id ? ts.mind.refOf(id) : '';
        if (id && (ref.startsWith('dl:') || ref.startsWith('src:'))) {
          topoLink(id);
          break;
        }
        if (id && ref.startsWith('rk:')) {
          activateTopoNode(id);
          break;
        }
        const sel = ts.byId.get(ref);
        if (!sel || (!ts.code && sel.type !== 'intent')) return;
        openCodeFor(sel);
        break;
      }
      case '?':
        toggleHelp();
        break;
      default:
        return;
    }
    e.preventDefault();
  });
}

function renderTopoHelp(): HTMLElement {
  return renderHelpPanel(
    '快捷键',
    [
      ['/', '搜索要求、成果、资料、步骤'],
      ['1–4', '展开到第几层'],
      ['← →', '往外展开 / 往回收起（左边的输入方向相反）'],
      ['↑ ↓', '同一列里上下移动'],
      ['空格', '展开 / 收起选中的节点（Shift：整枝）；没选中时回放'],
      ['h', '回到根节点'],
      ['0', '适应屏幕，看全部'],
      ['l', '看最新的一轮'],
      ['[ / ]', '时间轴后退 / 前进一格'],
      ['+ / -', '放大 / 缩小'],
      ['Enter', '在窗口里预览选中的成果或资料'],
      ['⌘Z / 退格', '撤销上一步（展开、收起、选中、跳转、移动画面、搜索都算一步；打开的窗口先关上）'],
      ['⇧⌘Z', '重做'],
      ['Esc', '关闭窗口、面板，清除搜索'],
      ['?', '显示 / 隐藏这个帮助'],
    ],
    '左边是三个区域：输入（你的提示词）、本地文件、外部信息（标「你给的」是你提供的，其余是 AI 自己查的），点标题旁的按钮展开或收起；中间是这个项目或会话；右边是主线成果，连着中间；不在主线上的（顺带的发现、工具故障、旁支问答、待处理、辅助文件）收在右下角的「旁支」里，不连线、默认收起，点它展开。每张卡片都写着它里面有什么：成果写它是什么、几步、改了哪些文件、检查过没有；往右展开是不同的方面——关键步骤、依据、检查、包含、组成；每一步再往右是它的做法、依据、改了什么、检查。卡片上的「预览 / 打开」在窗口里打开成果，不离开脑图；圆钮里的数字是下一层有几项；悬停看输入和成果怎么对应。',
  );
}

function renderTopoLegend(): void {
  if (!ts) return;
  const used = new Set(ts.topo.nodes.map((n) => n.domain).filter(isDefined));
  const sw = (cls: string, label: string): HTMLElement => h('span', { class: 'gl-item' }, h('i', { class: `gl-sw ${cls}` }), label);
  ts.legend.replaceChildren(
    h(
      'details',
      { open: false },
      h('summary', null, '图例'),
      h('div', { class: 'gl-row' }, h('span', { class: 'gl-k' }, '左边'), sw('gl-zone-ask', '输入'), sw('gl-zone-local', '本地文件'), sw('gl-zone-link', '外部信息')),
      h('div', { class: 'gl-row' }, h('span', { class: 'gl-k' }, '右边'), sw('gl-out', '成果（页面、文档、代码、结论…）'), sw('gl-intent', '关键步骤'), sw('gl-group', '同类收起的一组'), sw('gl-zone-side', '旁支：次要成果、待处理、其他文件')),
      h('div', { class: 'gl-row' }, h('span', { class: 'gl-k' }, '类型'), DOMAINS.filter((d) => used.has(d)).map((d) => sw(`dm-${d}`, DOMAIN_NAME[d]))),
      h(
        'div',
        { class: 'gl-row' },
        h('span', { class: 'gl-k' }, '细节'),
        sw('gl-step', '思路 / 假设'),
        sw('gl-evidence', '证据'),
        sw('gl-conclusion', '结论'),
        sw('gl-unit', '构件'),
        sw('gl-check', '检查'),
        sw('gl-issue', '问题'),
      ),
      h(
        'div',
        { class: 'gl-row' },
        h('span', { class: 'gl-k' }, '关联'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-led' }), '要求带来的成果'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-fed' }), '资料用于'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-corrects' }), '纠正（常显）'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-supports' }), '证据支持'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-contra' }), '证据否定'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-raised' }), '引出问题'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln te-continues' }), '接着做'),
        h('span', { class: 'gl-item' }, h('i', { class: 'gl-ln mx-same' }), '后来又改'),
      ),
      h('div', { class: 'gl-tip muted' }, '左边输入 → 中间项目 → 右边成果 → 关键步骤 → 细节 · 卡片上的「预览 / 打开」直接打开成果 · 圆钮里的数字是收起的条数，Shift+点击展开整枝 · 悬停看输入和成果怎么对应'),
    ),
  );
}

// ---- live

async function topoLiveLoop(): Promise<void> {
  let rev = 0;
  let delay = 1000;
  let fails = 0;
  for (;;) {
    const live = ts?.topo.live;
    if (!live) return;
    try {
      const res = await fetch(new URL(`state?rev=${rev}`, live.url).href, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const st = (await res.json()) as TopoLiveState;
      fails = 0;
      delay = 1000;
      ts?.status.classList.remove('lost');
      const moved = st.rev !== rev;
      rev = st.rev;
      if (st.topology) applyTopology(st.topology);
      else if (!moved) await sleep(300);
    } catch {
      fails++;
      if (fails >= 3) ts?.status.classList.add('lost');
      if (fails === 3) toast('和观察员的连接断开了，正在重试', 'warn');
      await sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }
}

function applyTopology(t: Topology): void {
  if (!ts) return;
  const st = ts;
  st.topo = t;
  Object.assign(st, indexTopo(t));
  if (st.only && !st.code && !t.sessions.some((x) => st.only!.includes(x.id))) st.only = null;
  const sel = st.graph.selected;
  const anchor = sel && st.mind.visible.has(sel) ? sel : st.mind.centreNode();
  const fresh = buildTopoMind();
  st.mind.render({ animate: 650, anchor });
  // New nodes that land inside a folded branch light up the branch.
  const shown = [...new Set(fresh.map((id) => st.mind.visAnc(id)).filter(isDefined))];
  const real = fresh.filter((id) => st.byId.has(st.mind.refOf(id))).length;
  st.graph.mark('fresh', shown);
  window.clearTimeout(st.freshTimer);
  st.freshTimer = window.setTimeout(() => st.graph.mark('fresh', []), 6000);
  refreshTopoChrome();
  applyTopoSearch();
  const top = document.querySelector('.mode-topo .topbar');
  if (top) top.replaceWith(renderTopoTopbar(t));
  if (st.graph.selected && st.panel.isOpen()) {
    const sc = st.panel.body.scrollTop;
    openTopoPanel(st.graph.selected);
    st.panel.body.scrollTop = sc;
  }
  if (real && shown.length) {
    const off = shown.filter((id) => !st.graph.onScreen(id, 20));
    st.newChip.hidden = false;
    st.newChip.textContent = off.length ? `新增 ${real} 个节点 · 去看看 →` : `新增 ${real} 个节点`;
    st.newChip.onclick = () => {
      st.graph.focus(shown, { maxK: 1.1, right: st.panel.isOpen() ? PANEL_W : 0, bottom: 64 });
      st.newChip.hidden = true;
    };
    window.setTimeout(() => {
      st.newChip.hidden = true;
    }, 8000);
  }
}

// ===========================================================================
// HOME MODE — 你的 AI 轨迹: projects the observer knows + your habit profile

function fmtDur(sec: number): string {
  if (sec >= 3600) return `${(sec / 3600).toFixed(1)} 小时`;
  if (sec >= 60) return `${Math.round(sec / 60)} 分钟`;
  return `${Math.round(sec)} 秒`;
}

function fmtRate(r: number | null): string {
  return r === null ? '—' : `${Math.round(r * 100)}%`;
}

type HomeProject = ObserverHome['projects'][number];

/**
 * Project page for a topology intent id. The contract gives no project for an
 * intent, so: an explicit `projectKey` on the insight if present, else the most
 * recently active project that has work in the insight's domain.
 */
function projectForInsight(home: ObserverHome, ins: HabitProfile['insights'][number]): HomeProject | null {
  const key = (ins as { projectKey?: string }).projectKey;
  if (key) return home.projects.find((p) => p.key === key) ?? null;
  if (home.projects.length === 1) return home.projects[0]!;
  const cands = home.projects.filter((p) => !ins.domain || (p.domains[ins.domain] ?? 0) > 0);
  return [...(cands.length ? cands : home.projects)].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity))[0] ?? null;
}

function intentIdLabel(home: ObserverHome, id: string): string {
  return truncate(home.profile.intentTitles?.[id] ?? '一轮协作', 22);
}

function domainBar(domains: Partial<Record<Domain, number>>): HTMLElement {
  const entries = DOMAINS.map((d) => [d, domains[d] ?? 0] as const).filter(([, n]) => n > 0);
  const total = entries.reduce((s, [, n]) => s + n, 0);
  return h(
    'div',
    { class: 'dbar', role: 'img', 'aria-label': entries.map(([d, n]) => `${DOMAIN_NAME[d]} ${n}`).join('，') },
    entries.map(([d, n]) => h('span', { class: `dseg dm-${d}`, style: `flex-grow:${n}`, title: `${DOMAIN_NAME[d]}：${n} 轮（${pct(n, total)}%）` })),
  );
}

function sparkline(daily: HabitProfile['daily']): HTMLElement {
  const W = 420;
  const H = 64;
  const n = daily.length;
  const max = Math.max(1, ...daily.map((d) => d.intents));
  const bw = n ? W / n : W;
  const svg = s('svg', { class: 'spark', viewBox: `0 0 ${W} ${H + 16}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': '每天的轮次' });
  daily.forEach((d, i) => {
    const hh = d.intents ? Math.max(2, (d.intents / max) * H) : 1;
    svg.append(s('rect', { class: d.intents ? 'sp-bar' : 'sp-bar sp-zero', x: (i * bw + 1.5).toFixed(1), y: (H - hh).toFixed(1), width: Math.max(1, bw - 3).toFixed(1), height: hh.toFixed(1), rx: 2 }, s('title', null, `${d.day}：${d.intents} 轮`)));
  });
  return h(
    'div',
    { class: 'spark-wrap' },
    svg,
    h('div', { class: 'spark-axis muted small' }, h('span', null, daily[0]?.day.slice(5) ?? ''), h('span', null, `最多 ${max} 轮/天`), h('span', null, daily[n - 1]?.day.slice(5) ?? '')),
  );
}

/** Insight cards the reader opened (by title), kept across live re-renders. */
const homeOpenInsights = new Set<string>();
/** One-click summary: the session picked, summaries started from this page, and the last message. */
let homePick: string | null = null;
const homeStarted = new Set<string>();
let homeMsg: string | null = null;
let homeLast: ObserverHome | null = null;

function rerenderHome(): void {
  if (!homeLast) return;
  const y = window.scrollY;
  renderHome(homeLast);
  window.scrollTo(0, y);
}

/** "一键总结": pick a recent session, have the observer model read and outline it, land on its map. */
function summaryCard(home: ObserverHome): HTMLElement | null {
  if (!isHttp() || home.observer.state !== 'watching' || !home.sessions) return null;
  const sessions = home.sessions;
  const cli = home.product.cli;
  if (!sessions.length) {
    return h(
      'section',
      { class: 'sum-card' },
      h('h2', null, '还没有找到会话'),
      h('p', { class: 'muted' }, '鸿迹会自动读取这些地方的会话记录：Claude Code（~/.claude/projects）、Codex（~/.codex/sessions）、DeepSeek Harness（~/.dsh/sessions）。用其中任何一个干点活，几秒后这里就会出现。'),
      h('p', { class: 'muted' }, 'ChatGPT、DeepSeek、Claude 的 App 对话：先在应用里导出，然后在终端运行 ', h('code', null, `${cli} import <导出的 zip>`), '。'),
    );
  }
  if (!homePick || !sessions.some((x) => x.id === homePick)) homePick = sessions[0]!.id;
  const pick = sessions.find((x) => x.id === homePick)!;
  const groups = new Map<string, HomeSession[]>();
  for (const x of sessions) (groups.get(x.projectName) ?? groups.set(x.projectName, []).get(x.projectName)!).push(x);
  const select = h(
    'select',
    {
      class: 'sum-select',
      'aria-label': '选一个会话',
      onChange: (e: Event) => {
        homePick = (e.target as HTMLSelectElement).value;
        homeMsg = null;
        rerenderHome();
      },
    },
    [...groups].map(([name, list]) =>
      h(
        'optgroup',
        { label: name },
        list.map((x) => h('option', { value: x.id, selected: x.id === homePick }, `${truncate(x.title, 40)} · ${x.agentLabel} · ${fmtAgo(x.lastTime)} · ${x.turns} 轮${x.summarized ? ' · 已总结' : ''}`)),
      ),
    ),
  );
  const st = home.summaries?.[pick.id] ?? null;
  const busy = st?.phase === 'reading' || st?.phase === 'outlining';
  if (st?.phase === 'done' && homeStarted.has(pick.id)) {
    homeStarted.delete(pick.id);
    location.href = st.url;
  }
  const current = pick.summarized && pick.calls === 0;
  const model = home.model;
  const go = h(
    'button',
    { class: 'btn btn-primary sum-go', disabled: busy, onClick: () => void startSummary(pick) },
    busy ? '正在总结…' : current ? '打开总结' : '一键总结',
  );
  const progress = busy
    ? h('div', { class: 'sum-progress' }, h('i', { class: 'live-dot' }), st!.phase === 'reading' ? `正在逐轮解读 ${st!.done}/${st!.total}…` : '正在整理成脑图…', h('span', { class: 'muted' }, '可以离开这个页面，做完会出现在脑图上'))
    : st?.phase === 'error'
      ? h('div', { class: 'sum-progress bad' }, `没总结成：${st.error ?? '未知错误'}`)
      : null;
  const note = homeMsg
    ? h('p', { class: 'sum-note bad' }, homeMsg)
    : current
      ? h('p', { class: 'sum-note muted' }, '这个会话已经总结过，而且之后没有新的轮次，打开就能看。')
      : model?.ready
        ? h('p', { class: 'sum-note muted' }, `用 ${model.label ?? '已配置的模型'}，约调用 ${pick.calls} 次（逐轮解读 ${Math.max(0, pick.calls - 1)} 次 + 整理 1 次）。`)
        : h('p', { class: 'sum-note' }, '还没连上模型：在终端运行 ', h('code', null, `${cli} setup`), '，选一个已登录的命令行（Claude Code、Codex 等，不用 key），或填一个 API key，然后回来再点。', model?.hint ? h('span', { class: 'muted' }, `（${truncate(model.hint, 120)}）`) : null);
  return h(
    'section',
    { class: 'sum-card' },
    h('div', { class: 'sum-head' }, h('h2', null, '一键总结一个会话'), h('span', { class: 'muted small' }, `最近 ${sessions.length} 个会话`)),
    h('div', { class: 'sum-row' }, select, go, h('a', { class: 'btn btn-ghost', href: pick.url, title: '不调用模型，先看按规则整理的脑图' }, '先看脑图 →')),
    progress,
    note,
  );
}

async function startSummary(x: HomeSession): Promise<void> {
  if (x.summarized && x.calls === 0) {
    location.href = x.url;
    return;
  }
  homeMsg = null;
  homeStarted.add(x.id);
  try {
    const res = await fetch(new URL('api/summarize', location.href).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: x.id }) });
    const r = (await res.json()) as { url?: string; state?: { phase: string }; error?: string };
    if (r.error) {
      homeStarted.delete(x.id);
      homeMsg = r.error;
    } else if (r.state?.phase === 'done' && r.url) {
      location.href = r.url;
      return;
    }
  } catch (e) {
    homeStarted.delete(x.id);
    homeMsg = `连不上观察员：${(e as Error).message}。终端里运行 snowprint observe 重新启动。`;
  }
  rerenderHome();
}

function homeMain(home: ObserverHome): void {
  if (!document.getElementById('app')) throw new Error('页面结构不完整（缺少 #app）。');
  document.body.classList.add('mode-home');
  toastEl = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
  renderHome(home);
  // The home page lives at the observer's root; its live state is `state?rev=n` next to it.
  if (isHttp() && home.observer.state === 'watching') void homeLiveLoop();
}

async function homeLiveLoop(): Promise<void> {
  let rev = 0;
  let delay = 1000;
  for (;;) {
    try {
      const res = await fetch(new URL(`state?rev=${rev}`, location.href).href, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const st = (await res.json()) as { rev: number; home: ObserverHome | null };
      delay = 1000;
      const moved = st.rev !== rev;
      rev = st.rev;
      if (st.home) {
        // Don't rebuild while the session list is open under the user's hand.
        if (document.activeElement instanceof HTMLSelectElement) homeLast = st.home;
        else {
          const y = window.scrollY;
          renderHome(st.home);
          window.scrollTo(0, y);
        }
      } else if (!moved) await sleep(300);
    } catch {
      await sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }
  }
}

function renderHome(home: ObserverHome): void {
  homeLast = home;
  const app = document.getElementById('app')!;
  const prof = home.profile;
  const status = h('div', { class: 'obs' });
  renderObserverStatus(home.observer, status);
  const maxDomain = Math.max(1, ...prof.byDomain.map((d) => d.intents));
  const byDomain = [...prof.byDomain].sort((a, b) => b.intents - a.intents);
  const totalTurns = home.projects.reduce((n, p) => n + p.turns, 0);
  const allDomains: Partial<Record<Domain, number>> = {};
  for (const d of prof.byDomain) allDomains[d.domain] = d.intents;

  const insights = h(
    'div',
    { class: 'hab-grid' },
    prof.insights.length
      ? prof.insights.map((ins) => {
          const proj = projectForInsight(home, ins);
          const list = h(
            'div',
            { class: 'hab-intents', hidden: !homeOpenInsights.has(ins.title) },
            ins.intentIds.map((id) =>
              proj
                ? h('a', { class: 'chip chip-turn', href: `${proj.url}#node=${encodeURIComponent(id)}`, title: `在 ${proj.name} 的脑图上打开` }, intentIdLabel(home, id))
                : chip(intentIdLabel(home, id), 'chip-muted'),
            ),
          );
          const card = h(
            'article',
            { class: `hab ${ins.domain ? `dm-${ins.domain}` : ''}` },
            h('div', { class: 'hab-top' }, ins.domain ? h('span', { class: `tk tk-intent dm-${ins.domain}` }, DOMAIN_NAME[ins.domain]) : h('span', { class: 'tk' }, '跨领域'), h('span', { class: 'tag-ai' }, 'AI 观察')),
            h('h3', null, ins.title),
            h('p', null, ins.detail),
            ins.intentIds.length
              ? h(
                  'button',
                  {
                    class: 'linklike small hab-more',
                    onClick: (e: Event) => {
                      list.hidden = !list.hidden;
                      if (list.hidden) homeOpenInsights.delete(ins.title);
                      else homeOpenInsights.add(ins.title);
                      (e.currentTarget as HTMLElement).textContent = list.hidden ? `看背后的 ${ins.intentIds.length} 个轮次 ▸` : '收起 ▾';
                    },
                  },
                  homeOpenInsights.has(ins.title) ? '收起 ▾' : `看背后的 ${ins.intentIds.length} 个轮次 ▸`,
                )
              : null,
            list,
          );
          return card;
        })
      : h('p', { class: 'muted' }, '观察员模型还没有总结出习惯。开启模型后，这里会出现「你在调试时……」这样的观察。'),
  );

  const table = h(
    'table',
    { class: 'dtable' },
    h('thead', null, h('tr', null, h('th', null, '类型'), h('th', { class: 'dt-bar-h' }, '轮次'), h('th', null, '中位用时'), h('th', { title: '需要你纠正的比例' }, '被纠正'), h('th', { title: '最后一次修改后有检查通过的比例（只算有改动的轮次）' }, '已验证'), h('th', null, '弯路'))),
    h(
      'tbody',
      null,
      byDomain.map((d) =>
        h(
          'tr',
          null,
          h('td', null, h('span', { class: `dm-dot dm-${d.domain}` }), DOMAIN_NAME[d.domain]),
          h('td', { class: 'dt-bar' }, h('span', { class: `dt-fill dm-${d.domain}`, style: `width:${(d.intents / maxDomain) * 100}%` }), h('span', { class: 'dt-n' }, d.intents)),
          h('td', { class: 'num' }, fmtDur(d.medianDurationSec)),
          h('td', { class: `num${d.correctedRate >= 0.3 ? ' bad' : ''}` }, fmtRate(d.correctedRate)),
          h('td', { class: `num${d.verifiedRate !== null && d.verifiedRate < 0.5 ? ' warn' : ''}` }, fmtRate(d.verifiedRate)),
          h('td', { class: 'num' }, d.deadEnds),
        ),
      ),
    ),
  );

  const projects = [...home.projects].sort((a, b) => Number(b.active) - Number(a.active) || b.lastActivity.localeCompare(a.lastActivity));
  const projList = h(
    'div',
    { class: 'projects' },
    projects.length
      ? projects.map((p) =>
          h(
            'a',
            { class: `proj${p.active ? ' active' : ''}`, href: p.url },
            h('div', { class: 'proj-top' }, p.active ? h('i', { class: 'live-dot', title: '正在进行' }) : h('i', { class: 'idle-dot' }), h('strong', null, p.name), h('span', { class: 'grow' }), h('span', { class: 'muted small' }, fmtAgo(p.lastActivity))),
            h('div', { class: 'proj-root mono muted' }, p.root),
            domainBar(p.domains),
            h('div', { class: 'proj-stats small' }, `${p.sessions} 个会话 · ${p.turns} 轮`, p.active ? h('span', { class: 'live-pill' }, '进行中') : null),
          ),
        )
      : h('p', { class: 'muted' }, '还没有观察到任何项目。启动观察员后，在项目里用 AI 干活，这里就会出现它的地图。'),
  );

  app.replaceChildren(
    h('header', { class: 'topbar' }, brand(home.product), h('div', { class: 'tb-repo' }, h('strong', null, '你的 AI 轨迹')), h('span', { class: 'grow' }), status),
    h(
      'main',
      { class: 'home' },
      h(
        'section',
        { class: 'home-hero' },
        h('h1', null, '你的 AI 轨迹'),
        h('p', { class: 'muted' }, prof.from && prof.to ? `${fmtTime(prof.from, 'day')} – ${fmtTime(prof.to, 'day')}` : '全部记录', ` · ${prof.intents} 轮请求 · ${home.projects.length} 个项目 · ${totalTurns} 轮记录在地图上`),
        domainBar(allDomains),
        h('div', { class: 'dlegend' }, byDomain.map((d) => h('span', { class: 'gl-item' }, h('i', { class: `gl-sw dm-${d.domain}` }), `${DOMAIN_NAME[d.domain]} ${d.intents}`))),
      ),
      summaryCard(home),
      h(
        'div',
        { class: 'home-grid' },
        h(
          'div',
          { class: 'home-main' },
          h('section', { class: 'home-sec' }, h('h2', null, '习惯观察', h('span', { class: 'count' }, prof.insights.length)), insights),
          h('section', { class: 'home-sec' }, h('h2', null, '按类型看'), table),
          h('section', { class: 'home-sec' }, h('h2', null, '每天'), sparkline(prof.daily)),
        ),
        h('aside', { class: 'home-side' }, h('section', { class: 'home-sec' }, h('h2', null, '项目', h('span', { class: 'count' }, home.projects.length)), projList)),
      ),
    ),
  );
  if (toastEl) app.appendChild(toastEl);
  document.title = `${home.product.nameZh} · 你的 AI 轨迹`;
}

// ===========================================================================
// Main: pick the mode from the data script the page carries.

function main(): void {
  const st = readData<Story>('sp-story');
  const topo = readData<Topology>('sp-topo');
  if (st) return reviewMain(st, topo);
  if (topo) return topoMain(topo);
  const home = readData<ObserverHome>('sp-home');
  if (home) return homeMain(home);
  throw new Error('页面里没有数据。');
}

try {
  main();
} catch (err) {
  console.error(err);
  const app = document.getElementById('app');
  if (app) {
    app.replaceChildren(
      h('div', { class: 'fatal' }, h('h1', null, '页面加载失败'), h('p', null, '数据可能不完整或版本不匹配。错误信息：'), h('pre', null, err instanceof Error ? (err.stack ?? err.message) : String(err))),
    );
  }
}
