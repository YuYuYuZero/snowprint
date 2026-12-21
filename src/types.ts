/**
 * The Story document: everything the review page shows, produced by the CLI
 * and consumed (read-only) by web/src/app.ts. Keep it JSON-serialisable.
 *
 * Vocabulary
 * - Session: one agent conversation (e.g. a Claude Code transcript).
 * - Turn: one user request inside a session, plus everything the agent did
 *   until the next request.
 * - Op: one file-changing tool call (Edit / Write / MultiEdit / a Bash
 *   command that changed files).
 * - Final diff: base commit -> current working tree, computed by us.
 * - Hunk: a contiguous block of the final diff.
 * - Group: hunks that serve the same intent. In rule mode, one group per
 *   turn, plus one group for changes no session explains.
 * - Unit: a meaningful piece of a hunk (a function, a block of styles, a page
 *   section). Every hunk is split into units that cover all of its lines in
 *   order, so a 2000-line new file reads as ~40 named pieces, not one block.
 * - Link: a relation between two units/files (calls, styles, looks up, links
 *   to…), found by rules from the code or added by the model.
 */

/** Who produced a line. Mirrors Agent Trace contributor types. */
export type SourceKind = 'ai' | 'human' | 'mixed' | 'unknown';

export interface Story {
  schemaVersion: 2;
  /** A shared copy (`snowprint share`): no links into the author's editor or disk. */
  shared?: boolean;
  product: { nameZh: string; nameEn: string; cli: string; version: string };
  generatedAt: string;
  repo: RepoInfo;
  sessions: SessionInfo[];
  summary: StorySummary;
  headline: Headline;
  risks: Risk[];
  requirements: Requirement[];
  claims: Claim[];
  groups: IntentGroup[];
  files: FileChange[];
  /** All hunks of the final diff; files[].hunkIds and groups[].hunkIds point here. */
  hunks: Hunk[];
  turns: Turn[];
  ops: Op[];
  /** Ops whose lines did not survive into the final state (dead ends). */
  attempts: Attempt[];
  evidence: Evidence[];
  /** Pieces of hunks, in file/hunk order. hunks[].unitIds and files[].unitIds point here. */
  units: Unit[];
  /** Relations between units and files (the "network"). */
  links: Link[];
  /** Model-written reading path through the change; [] without the model. */
  tour: TourStep[];
  /** Model-written observations about the change as a whole; [] without the model. */
  insights: Insight[];
  llm: LlmInfo;
  /** Set while the model is still working on this story in the background. */
  live: LiveInfo | null;
  /** Non-fatal problems met while building the story (shown in a footer). */
  warnings: string[];
}

export interface RepoInfo {
  root: string;
  name: string;
  branch: string | null;
  head: string | null;
  base: { ref: string; sha: string | null; label: string };
}

export interface SessionInfo {
  id: string;
  /** Agent family, e.g. 'claude-code'. */
  agent: string;
  /** Display name, e.g. 'Claude Code'. */
  agentLabel: string;
  transcriptPath: string;
  cwd: string;
  title: string | null;
  startedAt: string;
  endedAt: string;
  turnCount: number;
  /** Shell command that continues this session in its agent CLI. */
  resumeCommand: string | null;
}

export interface StorySummary {
  sessions: number;
  turns: number;
  files: number;
  hunks: number;
  linesAdded: number;
  linesRemoved: number;
  /** Counts over changed lines (added + removed) in the final diff. */
  lineSources: Record<SourceKind, number>;
  ops: number;
  opsSuperseded: number;
  commands: number;
  commandsFailed: number;
  claims: { verified: number; unverified: number; contradicted: number; na: number };
}

export interface Headline {
  text: string;
  by: 'rule' | 'llm';
}

export type RiskLevel = 'high' | 'medium' | 'low';

export interface Risk {
  id: string;
  level: RiskLevel;
  /** Machine-readable kind, e.g. 'no-verification', 'failing-check'. */
  kind: string;
  title: string;
  detail: string;
  refs: RiskRefs;
  by: 'rule' | 'llm';
}

export interface RiskRefs {
  turnIds?: string[];
  groupIds?: string[];
  hunkIds?: string[];
  evidenceIds?: string[];
  claimIds?: string[];
  files?: string[];
  unitIds?: string[];
}

/**
 * covered/partial/missing/unclear come from the LLM (semantic check).
 * changed/no-change come from rules (only says whether the turn left changes).
 */
export type RequirementStatus = 'covered' | 'partial' | 'missing' | 'unclear' | 'changed' | 'no-change';

export interface Requirement {
  id: string;
  turnId: string;
  text: string;
  status: RequirementStatus;
  groupIds: string[];
  /** Units that implement this requirement (model only; [] in rule mode). */
  unitIds: string[];
  note: string | null;
  by: 'rule' | 'llm';
}

export type ClaimKind = 'test' | 'build' | 'lint' | 'typecheck' | 'behavior' | 'other';
export type ClaimVerdict = 'verified' | 'unverified' | 'contradicted' | 'na';

export interface Claim {
  id: string;
  turnId: string;
  /** The sentence the agent wrote. */
  text: string;
  kind: ClaimKind;
  verdict: ClaimVerdict;
  /** Why the verdict, in plain words. */
  reason: string;
  evidenceIds: string[];
  by: 'rule' | 'llm';
}

export interface IntentGroup {
  id: string;
  /** null = changes no session explains. */
  turnId: string | null;
  title: string;
  /** Short explanation; null in rule mode. */
  explanation: string | null;
  hunkIds: string[];
  files: string[];
  linesAdded: number;
  linesRemoved: number;
  source: SourceKind;
  claimIds: string[];
  /** Attempts (dead ends) made while working on this turn. */
  attemptIds: string[];
  by: 'rule' | 'llm';
}

export type FileStatus = 'added' | 'modified' | 'deleted';

export interface FileChange {
  /** Repo-relative path with forward slashes. */
  path: string;
  status: FileStatus;
  binary: boolean;
  linesAdded: number;
  linesRemoved: number;
  hunkIds: string[];
  /** Turns that touched this file (any op, kept or not). */
  turnIds: string[];
  /** Language hint for highlighting, from the extension. */
  language: string | null;
  /** Units of this file's hunks, in order. */
  unitIds: string[];
  /** Model-written role of the file in the change; null without the model. */
  explain: FileExplain | null;
}

export interface FileExplain {
  /** One line: what this file is in the change, e.g. "风筝小游戏的完整单页实现". */
  role: string;
  /** How it is put together, a few sentences. */
  summary: string;
  by: 'llm';
}

export interface Hunk {
  id: string;
  file: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
  /** Turn with the most changed lines in this hunk. */
  primaryTurnId: string | null;
  turnIds: string[];
  source: SourceKind;
  groupId: string;
  /** Units covering lines[] in order, without gaps. */
  unitIds: string[];
}

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  text: string;
  oldNo: number | null;
  newNo: number | null;
  /** For add/del lines: the op that produced (add) or removed (del) it. */
  opId: string | null;
  turnId: string | null;
  source: SourceKind | null;
}

export interface Turn {
  id: string;
  sessionId: string;
  /** 1-based within its session. */
  index: number;
  prompt: string;
  timestamp: string;
  /** Last thing the agent said in this turn (its own summary). */
  reply: string | null;
  opIds: string[];
  evidenceIds: string[];
  /** Tool calls in order, for the process timeline. */
  steps: TurnStep[];
  stats: {
    ops: number;
    linesAdded: number;
    linesRemoved: number;
    /** Lines this turn added that are still in the final state. */
    linesSurviving: number;
    commands: number;
    commandsFailed: number;
  };
}

export interface TurnStep {
  timestamp: string;
  tool: string;
  /** One-line human description: a path, a command, a query. */
  label: string;
  /** Set when the step changed files. */
  opId: string | null;
  /** Set when the step is a command we classified. */
  evidenceId: string | null;
  isError: boolean;
  /** True when it ran inside a sub-agent. */
  sidechain: boolean;
}

export type OpStatus = 'kept' | 'partial' | 'superseded' | 'unapplied' | 'outside';

export interface Op {
  id: string;
  sessionId: string;
  turnId: string;
  tool: string;
  /** Repo-relative path. */
  file: string;
  timestamp: string;
  linesAdded: number;
  linesRemoved: number;
  linesSurviving: number;
  status: OpStatus;
  /** The user edited the agent's proposal before accepting it. */
  userModified: boolean;
  sidechain: boolean;
  /** For Bash ops: the command. */
  command: string | null;
  /** Ops that later overwrote this op's lines. */
  supersededBy: string[];
  /**
   * How the attribution was established:
   * - recorded: the agent's own change record was replayed exactly;
   * - anchored: the record could not be replayed, but its new lines were found verbatim in the final file;
   * - inferred: no line-level record; a command the agent ran wrote this file (e.g. `cat > f`, `cp`), so its unexplained lines are credited to it.
   */
  basis: 'recorded' | 'anchored' | 'inferred';
}

export interface Attempt {
  id: string;
  opId: string;
  turnId: string;
  file: string;
  tool: string;
  linesAdded: number;
  linesRemoved: number;
  /** First few lines the op added, for a preview. */
  preview: string[];
  /** Turns whose ops overwrote it. */
  supersededByTurnIds: string[];
  note: string;
}

export type EvidenceKind = 'test' | 'build' | 'lint' | 'typecheck' | 'run' | 'git' | 'other';

export interface Evidence {
  id: string;
  sessionId: string;
  turnId: string;
  kind: EvidenceKind;
  command: string;
  description: string | null;
  /** true = exit 0, false = failed, null = unknown/interrupted. */
  ok: boolean | null;
  /** Ran after the last file change of its turn. */
  afterLastEdit: boolean;
  timestamp: string;
  /** Last lines of output (stderr preferred on failure). */
  outputTail: string;
  /** Changed files the command names (e.g. `node --test a.test.js`, `open demos/kite.html`). */
  files: string[];
}

export interface LlmInfo {
  /**
   * off: not used; running: in progress (live page); ok / cached: done;
   * partial: done, but some batches failed (error says which); error: nothing came back.
   */
  status: 'off' | 'running' | 'ok' | 'cached' | 'partial' | 'error';
  provider: string | null;
  model: string | null;
  error: string | null;
  /** Batches of work done / total (unit explanations + one synthesis pass). */
  progress: { done: number; total: number } | null;
}

export type UnitKind =
  | 'function' // a function, arrow function, or method
  | 'class' // a class / struct / type definition
  | 'variable' // constants, state, config objects
  | 'imports' // a run of import / require / include lines
  | 'handler' // an event listener / route / callback registration
  | 'style' // CSS rules
  | 'markup' // HTML/JSX elements
  | 'script' // other top-level code
  | 'doc' // prose: a markdown section, a long comment
  | 'config' // a top-level key of JSON / YAML / TOML
  | 'block'; // anything else (a range of lines)

export interface Unit {
  id: string;
  file: string;
  hunkId: string;
  kind: UnitKind;
  /** Name derived from the code, e.g. "updateKite()", ".hud 等 3 条样式", "<canvas#stage>", "第 120–188 行". */
  name: string;
  /** Section the unit sits under, from a comment header such as "// ===== 物理 =====". */
  section: string | null;
  /** Slice of the hunk: hunk.lines.slice(lineStart, lineEnd). */
  lineStart: number;
  lineEnd: number;
  /** New-file line numbers, inclusive; null when the unit only deletes lines. */
  newFrom: number | null;
  newTo: number | null;
  linesAdded: number;
  linesRemoved: number;
  /** Turn with the most changed lines in this unit. */
  turnId: string | null;
  source: SourceKind;
  /** Symbols the unit defines: "updateKite", ".hud", "#stage". */
  defines: string[];
  explain: UnitExplain | null;
}

export interface UnitExplain {
  /** Plain-words name, ≤ 14 chars, e.g. "风筝受力与摆动". */
  title: string;
  /** What the code does. */
  what: string;
  /** Why it exists / what role it plays in the change. */
  why: string;
  /** Something a reviewer should check, or null. */
  notice: string | null;
  /** 3 = core logic, read it; 2 = worth a look; 1 = boilerplate, styling, routine. */
  importance: 1 | 2 | 3;
  by: 'llm';
}

export type LinkKind =
  | 'calls' // from-unit calls a function/class defined in to-unit
  | 'uses' // from-unit reads/writes a variable/constant defined in to-unit
  | 'styles' // CSS in from-unit applies to elements/classes in to-unit
  | 'queries' // script in from-unit looks up elements defined in to-unit (id/class)
  | 'imports' // from imports / includes / links to `to` (often a file)
  | 'related'; // a relation the model pointed out; see label

export interface NodeRef {
  type: 'unit' | 'file';
  /** Unit id, or repo-relative file path. */
  id: string;
}

export interface Link {
  id: string;
  from: NodeRef;
  to: NodeRef;
  kind: LinkKind;
  /** Short words for the relation, e.g. "调用 drawKite()", "样式作用于 .hud", "链接到", or the model's phrase. */
  label: string;
  /** Number of references behind a rule link (1 for model links). */
  weight: number;
  by: 'rule' | 'llm';
}

export interface TourStep {
  /** Unit to show; null when the step is about a whole file. */
  unitId: string | null;
  file: string | null;
  title: string;
  /** 1–3 sentences: what to look at here and how it connects to the previous step. */
  narration: string;
}

export interface Insight {
  id: string;
  title: string;
  detail: string;
  unitIds: string[];
  files: string[];
  by: 'llm';
}

export interface LiveInfo {
  /** URL of the live page (served on 127.0.0.1 while the model works). */
  url: string;
  /** Where the finished static page will be written. */
  staticPath: string;
  startedAt: string;
}

/**
 * Live protocol (only on the live page):
 * GET <live.url>state?rev=<n> → LiveState, answered at once when the server's
 * rev is newer than n, otherwise held up to ~25 s and answered with patch null.
 * The patch replaces the named top-level Story fields wholesale; hunks, turns,
 * ops, attempts, evidence and sessions never change and are never sent.
 */
export interface LiveState {
  rev: number;
  done: boolean;
  patch: Partial<Pick<Story, 'headline' | 'risks' | 'requirements' | 'claims' | 'groups' | 'summary' | 'files' | 'units' | 'links' | 'tour' | 'insights' | 'llm' | 'live'>> | null;
}

/* ------------------------------------------------------------------------ *
 * Topology: the observer's accumulated map of one project.
 *
 * The observer watches agent sessions as they happen. Every user turn becomes
 * an `intent` node; what the agent did, found, concluded, made, checked and
 * ran into hangs off it. Domain-neutral on purpose: the same shapes describe
 * building a feature, hunting a bug (hypotheses → evidence → conclusion → fix),
 * reviewing code (findings anchored to code), researching or writing (sources
 * → key points → document). Artifacts (code units) keep a stable identity across sessions
 * (file + unit name), so later work on the same function attaches to the same
 * node and the map grows instead of restarting. Rules create the skeleton at
 * once; the observer model adds titles, explanations, decisions and relations
 * after each turn ends.
 * ------------------------------------------------------------------------ */

export interface Topology {
  schemaVersion: 1;
  kind: 'topology';
  product: { nameZh: string; nameEn: string; cli: string; version: string };
  project: TopoProject;
  updatedAt: string;
  sessions: TopoSession[];
  nodes: TopoNode[];
  edges: TopoEdge[];
  /** What the work drew on: files it read, pages it fetched, searches, links and images you gave. */
  sources: TopoSource[];
  /** What the work produced: pages, apps, documents, decks, code… each with where to open it. */
  deliverables: TopoDeliverable[];
  /** The observer's outline of each session it has read in full (absent when none). */
  outlines?: TopoOutline[];
  observer: ObserverInfo;
  /** Set on the live page (served by the observer); null in a static snapshot. */
  live: TopoLive | null;
  /** Set on a shared copy (`snowprint share`): local paths → the copied files, relative to the page. Anything not listed has no link. */
  shared?: { files: Record<string, string> };
}

/**
 * The observer's outline of one session, made in one pass once the session
 * goes quiet: a short title for each of your messages, and the results of the
 * work, each with the key steps that made it. Steps are aggregated across
 * messages, so they don't map one to one onto the inputs.
 */
export interface TopoOutline {
  sessionId: string;
  /** Hash of the session's turns (and which ones were distilled) it was made from. */
  hash: string;
  /** The session has changed since: still shown, and remade when it goes quiet. */
  stale: boolean;
  model: string | null;
  madeAt: string;
  title: string | null;
  /** By intent id: a short title for the message, the kind of work it asks for, and whether it says anything new. */
  inputs: Record<string, { title: string; domain: Domain | null; keep: boolean }>;
  /** Related inputs gathered under what they push forward ("脑图布局迭代"). Absent in older outlines. */
  themes?: { title: string; intentIds: string[] }[];
  results: TopoOutlineResult[];
  /** Deliverable or conclusion ids that are not results (scratch files, tools, superseded versions). */
  drop: string[];
  open: { title: string; detail: string; intentIds: string[] }[];
}

export type OutlineResultKind = 'deliverable' | 'decision' | 'finding' | 'answer';
export type OutlineStepKind = 'research' | 'design' | 'build' | 'fix' | 'investigate' | 'verify' | 'release' | 'decide' | 'write';

export interface TopoOutlineResult {
  /** `ol:<sessionId>:<n>`. */
  id: string;
  /** Deliverable (`dl:`) and conclusion (`k:`) ids it stands for; empty for a decision or answer with no node. */
  refs: string[];
  kind: OutlineResultKind;
  title: string;
  summary: string;
  status: 'done' | 'partial' | 'failed' | 'unclear';
  /** On the main line of the work (the observer's call). Absent in older outlines: the map decides by kind and status. */
  core?: boolean;
  steps: TopoOutlineStep[];
}

export interface TopoOutlineStep {
  /** `ol:<sessionId>:<n>.<m>` (`.<k>` for a sub-step). */
  id: string;
  title: string;
  detail: string;
  kind: OutlineStepKind;
  intentIds: string[];
  kids: TopoOutlineStep[];
}

/** Live page addresses: the page itself, the preview origin for project files, the API. */
export interface TopoLive {
  url: string;
  /** Base for previewing project files: `<preview><project-relative path>`, or `<preview>@<absolute path>` for known sources. */
  preview: string;
  api: string;
}

export type SourceKind2 = 'file' | 'dir' | 'url' | 'search' | 'image';

/** An input to the work other than your words: material it read or looked up. */
export interface TopoSource {
  /** `src:<kind>:<key>`. */
  id: string;
  kind: SourceKind2;
  /** File name, page host and path, or the search words. */
  title: string;
  /** Absolute path, full URL, or the query. */
  detail: string;
  /** Requests (intent ids) that used it, in time order. */
  intentIds: string[];
  /** You named it in a message (vs. the agent looked it up on its own). */
  fromPrompt: boolean;
  /** Inside the project folder (a file the work read but did not change). */
  inProject: boolean;
  count: number;
  time: string;
  /** Searches: the result pages the agent was shown. */
  links?: { title: string; url: string }[];
}

/** answer: a written reply in the chat that is itself the result (research, analysis, an explanation). */
export type DeliverableKind = 'page' | 'app' | 'doc' | 'deck' | 'sheet' | 'image' | 'code' | 'data' | 'site' | 'answer';

/** A result of the work, grouped the way a person would name it: "the drum game", "the README". */
export interface TopoDeliverable {
  /** `dl:<key>`. */
  id: string;
  kind: DeliverableKind;
  /** <title> of a page, first heading of a document, package or folder name. */
  title: string;
  /** Project-relative folder or file it covers. */
  path: string;
  /** Absolute path of the file to preview or open (a page's index.html, the document), or null. */
  entry: string | null;
  /** Project-relative path of `entry` (for the live preview route). */
  entryRel: string | null;
  /** A live address found in the record (GitHub Pages, Vercel…). */
  url: string | null;
  /** Topology file node ids (`f:<path>`) that make it up. */
  fileIds: string[];
  /** Requests that built or changed it, in time order. */
  intentIds: string[];
  created: boolean;
  /** Whether `entry` (or the folder) still exists on disk. */
  exists: boolean;
  /** First lines of a text document, for a quick look. */
  excerpt: string | null;
  time: string;
  lastTime: string;
}

export interface TopoProject {
  /** Stable key used in URLs and on disk. */
  key: string;
  root: string;
  name: string;
  isGit: boolean;
}

export interface TopoSession {
  id: string;
  agent: string;
  agentLabel: string;
  title: string | null;
  startedAt: string;
  endedAt: string;
  turns: number;
  /** Written to in the last few minutes: the agent is (probably) still working. */
  active: boolean;
  resumeCommand: string | null;
  /** Live page only: path that renders the detailed review page of this session. */
  reviewUrl: string | null;
}

export type TopoNodeType =
  | 'intent' // one user turn: what the user wanted (and how it ended)
  | 'step' // a key move the agent made: plan, choice, hypothesis, fix, workaround, dead end
  | 'evidence' // something the agent looked at and learned from (a log line, a file, a search result, a command's output); quote is the real text
  | 'conclusion' // what the turn established: a root cause, a review finding, an answer, a decision
  | 'artifact' // a named piece of output, stable across sessions: file + unit name (code unit, doc section…)
  | 'file' // a file; holds its artifacts and any unnamed changes
  | 'check' // a command that verified something: test, build, run, lint, typecheck
  | 'issue'; // something that went wrong or needs a look: failed check, user correction, risk

export type TopoStatus = 'ok' | 'fail' | 'partial' | 'open' | 'corrected' | 'superseded' | 'ruled-out' | 'working';

export interface TopoNode {
  /**
   * Stable ids:
   *   intent  `i:<sessionId>:<turnIndex>`      step  `s:<sessionId>:<turnIndex>:<n>`
   *   evidence `v:<sessionId>:<turnIndex>:<n>` conclusion `k:<sessionId>:<turnIndex>:<n>`
   *   file    `f:<path>`                       artifact `a:<path>#<unit name>`
   *   check   `c:<sessionId>:<n>`              issue `x:<sessionId>:<turnIndex>:<n>`
   */
  id: string;
  type: TopoNodeType;
  title: string;
  /** The observer's explanation (what / why), or a rule-made description. */
  detail: string | null;
  /** Something to check, from the observer. */
  notice: string | null;
  /** Intent: the user's words (clipped). Artifact: a code excerpt. Check: the command. */
  quote: string | null;
  sessionId: string | null;
  /** Intent/step/issue/check: the turn it belongs to, `<sessionId>:<turnIndex>`. */
  turnKey: string | null;
  file: string | null;
  /** When it first appeared / was last touched. */
  time: string;
  lastTime: string;
  status: TopoStatus | null;
  /** Lines (artifacts/files: lines attributed now; intents: lines kept). Drives node size. */
  weight: number;
  /** Artifacts/files: number of turns that changed it. */
  touches: number;
  /**
   * Free tags. step: plan | choice | fix | workaround | dead-end | assumption.
   * artifact: the unit kind (function, style, markup…). intent: relation to earlier intents.
   */
  tags: string[];
  /** 1–3 like UnitExplain.importance; null when unknown. */
  importance: 1 | 2 | 3 | null;
  /** Intent only: what kind of work this was (see DOMAINS). */
  domain: Domain | null;
  /** Intent only: how the turn went, for habit statistics. */
  metrics: IntentMetrics | null;
  /** Evidence/step: the tool behind it, e.g. "Read", "Bash", "WebFetch", "Grep"; null otherwise. */
  tool: string | null;
  by: 'rule' | 'llm';
}

/** Fixed list so habits can be compared across projects and over time. */
export type Domain =
  | 'build' // 实现功能
  | 'debug' // 调试排查
  | 'review' // 代码审查
  | 'refactor' // 重构整理
  | 'test' // 测试验证
  | 'ops' // 部署运维、环境配置
  | 'analysis' // 分析调研（代码、数据、方案）
  | 'writing' // 写作文档
  | 'design' // 设计（界面、架构）
  | 'learning' // 学习问答
  | 'planning' // 规划决策
  | 'other';

export const DOMAIN_LABEL: Record<Domain, string> = {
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

export interface IntentMetrics {
  /** From the user's message to the agent's last action, in seconds. */
  durationSec: number;
  toolCalls: number;
  /** Files read / searched / fetched: how much the agent had to look at. */
  lookups: number;
  edits: number;
  checks: number;
  failedChecks: number;
  /** Edits that were later overwritten. */
  deadEnds: number;
  /** The user's next message corrected or rejected this turn's result (model). */
  corrected: boolean;
  /** A check passed after the last edit. */
  verified: boolean;
}

export type TopoEdgeKind =
  | 'next' // intent → the next intent of the same session
  | 'continues' // intent → an earlier intent it carries on (model)
  | 'refines' // intent → an earlier intent it adjusts (model)
  | 'corrects' // intent → an earlier intent whose result the user rejected or fixed (model)
  | 'reverts' // intent → an earlier intent it undoes (model)
  | 'did' // intent → step
  | 'made' // intent/step → artifact/file it created
  | 'changed' // intent/step → artifact/file it modified
  | 'checked' // intent → check; check → file/artifact it exercised
  | 'raised' // intent/check/step → issue
  | 'found' // intent/step → evidence it turned up
  | 'supports' // evidence → conclusion/step it backs up (or contradicts, see label)
  | 'concluded' // intent → conclusion
  | 'about' // conclusion/issue/evidence → artifact/file it refers to
  | 'contains' // file → artifact
  | 'depends'; // artifact/file → artifact/file (calls, uses, styles, queries, imports)

export interface TopoEdge {
  id: string;
  from: string;
  to: string;
  kind: TopoEdgeKind;
  /** e.g. "调用 drawKite()", the observer's phrase, or null. */
  label: string | null;
  time: string;
  by: 'rule' | 'llm';
}

export interface ObserverInfo {
  /** watching: the observer daemon is running; snapshot: rendered once, no daemon. */
  state: 'watching' | 'snapshot';
  llm: 'on' | 'off';
  provider: string | null;
  /** Turns waiting for the observer model. */
  queue: number;
  /** What the observer is doing right now, e.g. "正在观察 第 4 轮：给风筝加阵风". */
  activity: string | null;
  lastEventAt: string | null;
  /** Last error from the observer model, if any. */
  error: string | null;
}

/** Observer home page: projects the observer knows about. */
export interface ObserverHome {
  schemaVersion: 1;
  kind: 'home';
  product: { nameZh: string; nameEn: string; cli: string; version: string };
  observer: ObserverInfo;
  projects: {
    key: string;
    name: string;
    root: string;
    sessions: number;
    turns: number;
    lastActivity: string;
    active: boolean;
    url: string;
    /** Intents per domain in this project. */
    domains: Partial<Record<Domain, number>>;
  }[];
  profile: HabitProfile;
  /** Recent sessions for the "summarize one" picker, newest first (live observer only). */
  sessions?: HomeSession[];
  /** One-click summaries asked for from the home page, by session id. */
  summaries?: Record<string, SummaryState>;
  /** The model the observer uses, or why there is none. */
  model?: { ready: boolean; label: string | null; hint: string | null };
}

/** A session in the home page's picker. */
export interface HomeSession {
  id: string;
  projectKey: string;
  projectName: string;
  title: string;
  agentLabel: string;
  turns: number;
  lastTime: string;
  /** The observer model has outlined it (a summary exists, maybe older than the latest turns). */
  summarized: boolean;
  /** Model calls a summary takes now: turns still to read + 1 outline; 0 when the summary is current. */
  calls: number;
  /** Its work map. */
  url: string;
}

/** Progress of a one-click summary. */
export interface SummaryState {
  phase: 'reading' | 'outlining' | 'done' | 'error';
  /** Turns read so far, of total. */
  done: number;
  total: number;
  error: string | null;
  url: string;
}

/** How the user works with AI, across all observed projects. */
export interface HabitProfile {
  /** Window the numbers cover. */
  from: string | null;
  to: string | null;
  intents: number;
  byDomain: {
    domain: Domain;
    intents: number;
    /** Median seconds per intent. */
    medianDurationSec: number;
    /** Share (0–1) of intents the user had to correct. */
    correctedRate: number;
    /** Share (0–1) of intents with a passing check after the last edit (only where edits happened). */
    verifiedRate: number | null;
    deadEnds: number;
  }[];
  /** Intents per day, oldest first, for a sparkline. */
  daily: { day: string; intents: number }[];
  /** Observer-written observations about the user's habits ("你在调试时…"); [] without the model. */
  /** projectKey: the project most of the cited intents belong to (null when spread out). */
  insights: { title: string; detail: string; domain: Domain | null; intentIds: string[]; projectKey: string | null }[];
  /** Titles of the intents the insights cite, so the page can name them instead of numbering them. */
  intentTitles: Record<string, string>;
}

/**
 * Live protocol for the topology page: GET <live.url>state?rev=<n> →
 * { rev, topology } — the whole topology when rev moved, else held ~25 s and
 * answered with topology null.
 */
export interface TopoLiveState {
  rev: number;
  topology: Topology | null;
}
