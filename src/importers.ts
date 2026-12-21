/**
 * `snowprint import <export>`: reads a chat app's account export and writes
 * one neutral conversation file per chat (adapters/chat.ts).
 *
 * - ChatGPT: Settings → Data controls → Export data. Zip with conversations.json
 *   (or conversations-000.json …): conversations whose `mapping` is a tree of
 *   messages; the visible branch runs from `current_node` up to the root.
 * - DeepSeek: Settings → Data management → Export all chats (deepseek_data-*.zip,
 *   export_format_version 3): chat_session_index.json + chat_sessions/<id>.json,
 *   messages linked by parent_id, text in `fragments` (REQUEST, RESPONSE,
 *   THINK, TOOL_SEARCH, TOOL_OPEN …).
 * - Claude: Settings → Privacy → Export data. conversations.json with
 *   chat_messages (sender human/assistant, text and content blocks).
 * Accepts the zip, the unzipped folder, or the JSON file.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { CHAT_FORMAT, importsRoot, type ChatFile, type ChatMessage } from './adapters/chat.ts';
import { isObj, oneLine, str } from './adapters/common.ts';
import { readZip } from './zip.ts';

type Json = Record<string, unknown>;

export type ChatSource = 'chatgpt' | 'deepseek' | 'claude';

export const CHAT_SOURCES: Record<ChatSource, { agent: string; label: string; folder: string; how: string }> = {
  chatgpt: { agent: 'chatgpt', label: 'ChatGPT', folder: 'ChatGPT', how: 'ChatGPT → 设置 → 数据控制 → 导出数据（邮件里下载 zip）' },
  deepseek: { agent: 'deepseek-chat', label: 'DeepSeek', folder: 'DeepSeek', how: 'DeepSeek → 设置 → 数据管理 → 导出所有历史对话（deepseek_data-*.zip）' },
  claude: { agent: 'claude-ai', label: 'Claude', folder: 'Claude', how: 'Claude → 设置 → 隐私 → 导出数据（邮件里下载 zip）' },
};

/** Files of the export by their path inside it. */
function openExport(input: string): Map<string, () => Buffer> {
  const files = new Map<string, () => Buffer>();
  const st = statSync(input);
  if (st.isDirectory()) {
    const walk = (dir: string, depth: number) => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        const s = statSync(p);
        if (s.isDirectory() && depth < 3 && !n.startsWith('.')) walk(p, depth + 1);
        else if (s.isFile() && n.endsWith('.json')) files.set(relative(input, p).split('\\').join('/'), () => readFileSync(p));
      }
    };
    walk(input, 0);
  } else if (/\.zip$/i.test(input)) {
    for (const e of readZip(input)) if (e.name.endsWith('.json')) files.set(e.name.replace(/^\.?\//, ''), () => e.read());
  } else files.set(basename(input), () => readFileSync(input));
  return files;
}

const readJson = (f: () => Buffer): unknown => JSON.parse(f().toString('utf8'));
const iso = (v: unknown): string | null => {
  if (typeof v === 'number' && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
};
const tail = (name: string) => name.split('/').pop() ?? name;

function detect(files: Map<string, () => Buffer>): { source: ChatSource; convs: Json[] } | null {
  const names = [...files.keys()];
  // DeepSeek v3: one file per chat.
  if (names.some((n) => tail(n) === 'chat_session_index.json') || names.some((n) => /(^|\/)chat_sessions\/[^/]+\.json$/.test(n))) {
    const index = names.find((n) => tail(n) === 'chat_session_index.json');
    const updated = new Map<string, string>();
    if (index) for (const r of (readJson(files.get(index)!) as Json[]) ?? []) if (isObj(r) && str(r.id)) updated.set(str(r.id)!, str(r.updated_at) ?? '');
    const convs = names.filter((n) => /(^|\/)chat_sessions\/[^/]+\.json$/.test(n)).map((n) => {
      const c = readJson(files.get(n)!) as Json;
      return { ...c, updated_at: updated.get(str(c.id) ?? '') ?? c.updated_at };
    });
    return { source: 'deepseek', convs };
  }
  const convNames = names.filter((n) => /^conversations(-\d+)?\.json$/.test(tail(n))).sort();
  const convs: Json[] = [];
  for (const n of convNames) {
    const v = readJson(files.get(n)!);
    if (Array.isArray(v)) convs.push(...v.filter(isObj));
    else if (isObj(v) && Array.isArray(v.conversations)) convs.push(...v.conversations.filter(isObj));
  }
  if (!convs.length && names.length === 1) {
    const v = readJson(files.get(names[0]!)!);
    if (Array.isArray(v)) convs.push(...v.filter(isObj));
    else if (isObj(v)) convs.push(v);
  }
  const first = convs[0];
  if (!first) return null;
  if (Array.isArray(first.chat_messages)) return { source: 'claude', convs };
  if (isObj(first.mapping)) {
    // DeepSeek's earlier export used the same tree with `fragments` in each message.
    const anyFragments = convs.slice(0, 20).some((c) => Object.values(c.mapping as Json).some((n) => isObj(n) && isObj(n.message) && Array.isArray(n.message.fragments)));
    return { source: anyFragments ? 'deepseek' : 'chatgpt', convs };
  }
  if (Array.isArray(first.messages) && (first.messages as Json[]).some((m) => isObj(m) && Array.isArray(m.fragments))) return { source: 'deepseek', convs };
  return null;
}

/* ---------------------------------------------------------------- ChatGPT */

function partsText(content: unknown): string {
  if (!isObj(content)) return '';
  if (Array.isArray(content.parts))
    return content.parts
      .map((p) => (typeof p === 'string' ? p : isObj(p) ? (str(p.text) ?? (String(p.content_type ?? '').includes('image') ? '[图片]' : String(p.content_type ?? '').includes('audio') ? '' : '')) : ''))
      .filter(Boolean)
      .join('\n');
  return str(content.text) ?? str(content.result) ?? (isObj(content.result) ? JSON.stringify(content.result).slice(0, 2000) : '') ?? '';
}

function toolKind(name: string): string {
  if (/python|code_interpreter|jupyter/i.test(name)) return 'Python';
  if (/canmore|canvas/i.test(name)) return 'Write';
  if (/dalle|image_gen|t2i|image/i.test(name)) return 'ImageGen';
  if (/file_search|myfiles|retrieval/i.test(name)) return 'Read';
  if (/web|browser|search|bing/i.test(name)) return 'WebSearch';
  return name || 'tool';
}

function toolLabel(kind: string, text: string): string {
  if (kind === 'Write') {
    try {
      const j = JSON.parse(text) as { name?: string; title?: string };
      return j.name ?? j.title ?? '文档';
    } catch {
      return '文档';
    }
  }
  if (kind === 'WebSearch') {
    try {
      const j = JSON.parse(text) as { query?: string; search_query?: { q?: string }[]; open?: { ref_id?: string }[] };
      return j.query ?? j.search_query?.map((q) => q.q).join('；') ?? oneLine(text);
    } catch {
      return oneLine(text.replace(/^search\(["']?|["']?\)$/g, ''));
    }
  }
  return oneLine(text);
}

function fragmentText(frags: unknown[], want: RegExp): string {
  return frags.filter(isObj).filter((f) => want.test(String(f.type))).map((f) => str(f.content) ?? '').filter(Boolean).join('\n');
}

function fromChatGpt(c: Json): Omit<ChatFile, 'format' | 'agent' | 'agentLabel'> | null {
  const mapping = isObj(c.mapping) ? (c.mapping as Record<string, Json>) : {};
  let cur = str(c.current_node) ?? Object.keys(mapping).at(-1) ?? null;
  const path: Json[] = [];
  const seen = new Set<string>();
  while (cur && mapping[cur] && !seen.has(cur)) {
    seen.add(cur);
    path.push(mapping[cur]!);
    cur = str(mapping[cur]!.parent);
  }
  path.reverse();
  const out: ChatMessage[] = [];
  for (const node of path) {
    const m = isObj(node.message) ? node.message : null;
    if (!m) continue;
    const author = isObj(m.author) ? m.author : {};
    const role = str(author.role);
    const meta = isObj(m.metadata) ? m.metadata : {};
    if (role === 'system' || meta.is_visually_hidden_from_conversation === true) continue;
    const content = isObj(m.content) ? m.content : {};
    const ct = str(content.content_type) ?? '';
    const time = iso(m.create_time);
    // DeepSeek's earlier export: same tree, text in fragments.
    if (Array.isArray(m.fragments)) {
      const req = fragmentText(m.fragments, /REQUEST/);
      const res = fragmentText(m.fragments, /^RESPONSE|TEMPLATE_RESPONSE/);
      if (req) out.push({ role: 'user', time, text: req });
      for (const f of m.fragments.filter(isObj)) if (f.type === 'SEARCH' || f.type === 'TOOL_SEARCH') out.push({ role: 'tool', time, tool: 'WebSearch', label: oneLine(Array.isArray(f.queries) ? f.queries.join('；') : (str(f.content) ?? '搜索')), text: searchResults(f.results) });
      if (res) out.push({ role: 'assistant', time, text: res });
      continue;
    }
    if (role === 'user') {
      if (ct === 'user_editable_context') continue;
      const t = partsText(content);
      if (t) out.push({ role: 'user', time, text: t });
    } else if (role === 'assistant') {
      const recipient = str(m.recipient) ?? 'all';
      if (/thoughts|reasoning_recap/.test(ct)) continue;
      const t = partsText(content);
      if (recipient === 'all') {
        if (t) out.push({ role: 'assistant', time, text: t });
      } else {
        const kind = toolKind(recipient);
        // Canvas: the document's text is in the call itself.
        let body = '';
        if (kind === 'Write') {
          try {
            body = String((JSON.parse(t) as { content?: unknown }).content ?? '');
          } catch {
            body = '';
          }
        }
        out.push({ role: 'tool', time, tool: kind, label: toolLabel(kind, t), text: body });
      }
    } else if (role === 'tool') {
      const name = str(author.name) ?? '';
      const t = partsText(content);
      const last = out.at(-1);
      if (last?.role === 'tool' && (!last.text || (last.tool === 'Write' && toolKind(name) === 'Write'))) {
        if (!last.text) last.text = t;
        last.isError = /error|traceback/i.test(String(meta.aggregate_result && isObj(meta.aggregate_result) ? meta.aggregate_result.status : '')) || undefined;
      } else if (t) out.push({ role: 'tool', time, tool: toolKind(name), label: name, text: t });
    }
  }
  const id = str(c.conversation_id) ?? str(c.id);
  if (!id || !out.some((m) => m.role === 'user')) return null;
  return { id, title: str(c.title), createdAt: iso(c.create_time) ?? out[0]?.time ?? new Date(0).toISOString(), updatedAt: iso(c.update_time) ?? out.at(-1)?.time ?? new Date(0).toISOString(), messages: out };
}

function searchResults(results: unknown): string {
  if (!Array.isArray(results)) return '';
  return results
    .filter(isObj)
    .slice(0, 10)
    .map((r) => [str(r.title), str(r.url), str(r.snippet)].filter(Boolean).join('\n'))
    .join('\n\n');
}

/* ---------------------------------------------------------------- DeepSeek v3 */

function fromDeepSeek(c: Json): Omit<ChatFile, 'format' | 'agent' | 'agentLabel'> | null {
  const msgs = (Array.isArray(c.messages) ? c.messages : []).filter(isObj);
  const byId = new Map<number, Json>();
  for (const m of msgs) if (typeof m.id === 'number') byId.set(m.id, m);
  let leaf = typeof c.current_message_id === 'number' && byId.has(c.current_message_id) ? c.current_message_id : Math.max(...byId.keys());
  const path: Json[] = [];
  const seen = new Set<number>();
  while (Number.isFinite(leaf) && byId.has(leaf) && !seen.has(leaf)) {
    seen.add(leaf);
    const m = byId.get(leaf)!;
    path.push(m);
    leaf = typeof m.parent_id === 'number' ? m.parent_id : NaN;
  }
  path.reverse();
  const out: ChatMessage[] = [];
  for (const m of path) {
    const frags = (Array.isArray(m.fragments) ? m.fragments : []).filter(isObj);
    const time = iso(m.inserted_at);
    if (m.role === 'USER') {
      const files = frags.filter((f) => f.type === 'FILE').flatMap((f) => (Array.isArray(f.files) ? f.files.filter(isObj).map((x) => `[附件 ${str(x.file_name) ?? ''}]`) : []));
      const t = [fragmentText(frags, /^REQUEST$/), ...files].filter(Boolean).join('\n');
      if (t) out.push({ role: 'user', time, text: t });
      continue;
    }
    if (m.status === 'CONTENT_FILTER') {
      if (out.at(-1)?.role === 'user') out.pop();
      continue;
    }
    for (const f of frags) {
      if (f.type === 'TOOL_SEARCH') out.push({ role: 'tool', time, tool: 'WebSearch', label: oneLine(Array.isArray(f.queries) ? f.queries.map(String).join('；') : '搜索'), text: searchResults(f.results), isError: f.status === 'FAILED' || undefined });
      else if (f.type === 'TOOL_OPEN') out.push({ role: 'tool', time, tool: 'WebFetch', label: str(f.url) ?? '', text: str(f.title) ?? '', isError: f.status === 'FAILED' || undefined });
      else if (f.type === 'READ_LINK') out.push({ role: 'tool', time, tool: 'WebFetch', label: (Array.isArray(f.results) ? f.results.filter(isObj).map((r) => str(r.url)).filter(Boolean) : []).join(' '), text: '' });
      else if (f.type === 'RESPONSE' || f.type === 'TEMPLATE_RESPONSE') {
        const t = str(f.content) ?? '';
        if (t) out.push({ role: 'assistant', time, text: t });
      }
    }
  }
  const id = str(c.id);
  if (!id || !out.some((m) => m.role === 'user')) return null;
  return { id, title: str(c.title), createdAt: iso(c.inserted_at) ?? out[0]?.time ?? new Date(0).toISOString(), updatedAt: iso(c.updated_at) ?? out.at(-1)?.time ?? new Date(0).toISOString(), messages: out };
}

/* ---------------------------------------------------------------- Claude.ai */

function fromClaude(c: Json): Omit<ChatFile, 'format' | 'agent' | 'agentLabel'> | null {
  const out: ChatMessage[] = [];
  for (const m of (Array.isArray(c.chat_messages) ? c.chat_messages : []).filter(isObj)) {
    const time = iso(m.created_at);
    const blocks = (Array.isArray(m.content) ? m.content : []).filter(isObj);
    if (m.sender === 'human') {
      const att = [...(Array.isArray(m.attachments) ? m.attachments : []), ...(Array.isArray(m.files) ? m.files : [])].filter(isObj).map((a) => `[附件 ${str(a.file_name) ?? ''}]`);
      const t = [str(m.text) || blocks.filter((b) => b.type === 'text').map((b) => str(b.text) ?? '').join('\n'), ...att].filter(Boolean).join('\n');
      if (t) out.push({ role: 'user', time, text: t });
      continue;
    }
    if (!blocks.length) {
      if (str(m.text)) out.push({ role: 'assistant', time, text: str(m.text)! });
      continue;
    }
    for (const b of blocks) {
      if (b.type === 'text' && str(b.text)) out.push({ role: 'assistant', time, text: str(b.text)! });
      else if (b.type === 'tool_use') {
        const input = isObj(b.input) ? b.input : {};
        const name = str(b.name) ?? 'tool';
        const kind = /artifact|create_file|str_replace|write/i.test(name) ? 'Write' : toolKind(name);
        out.push({ role: 'tool', time, tool: kind, label: oneLine(input.title ?? input.query ?? input.url ?? input.path ?? input.command ?? name), text: '' });
      } else if (b.type === 'tool_result') {
        const last = out.at(-1);
        const t = Array.isArray(b.content) ? b.content.filter(isObj).map((x) => str(x.text) ?? str(x.title) ?? '').join('\n') : (str(b.content) ?? '');
        if (last?.role === 'tool' && !last.text) {
          last.text = t;
          last.isError = b.is_error === true || undefined;
        }
      }
    }
  }
  const id = str(c.uuid) ?? str(c.id);
  if (!id || !out.some((m) => m.role === 'user')) return null;
  return { id, title: str(c.name) || null, createdAt: iso(c.created_at) ?? out[0]?.time ?? new Date(0).toISOString(), updatedAt: iso(c.updated_at) ?? out.at(-1)?.time ?? new Date(0).toISOString(), messages: out };
}

/* ---------------------------------------------------------------- import */

export interface ImportResult {
  source: ChatSource;
  label: string;
  folder: string;
  written: number;
  skipped: number;
  recent: number;
  newest: string | null;
}

export function importExport(input: string, opts: { source?: ChatSource; recentDays: number }): ImportResult {
  if (!existsSync(input)) throw new Error(`找不到：${input}`);
  const files = openExport(input);
  const found = detect(files);
  if (!found) throw new Error(`认不出这个导出文件。支持：\n  ${Object.values(CHAT_SOURCES).map((s) => s.how).join('\n  ')}`);
  const source = opts.source ?? found.source;
  const meta = CHAT_SOURCES[source];
  const folder = join(importsRoot(), meta.folder);
  mkdirSync(folder, { recursive: true });
  const convert = source === 'claude' ? fromClaude : source === 'deepseek' && !found.convs.some((c) => isObj(c.mapping)) ? fromDeepSeek : fromChatGpt;
  const since = Date.now() - opts.recentDays * 86400_000;
  let written = 0;
  let skipped = 0;
  let recent = 0;
  let newest: string | null = null;
  for (const c of found.convs) {
    let conv: ReturnType<typeof convert> = null;
    try {
      conv = convert(c);
    } catch {
      conv = null;
    }
    if (!conv) {
      skipped++;
      continue;
    }
    const file: ChatFile = { format: CHAT_FORMAT, agent: meta.agent, agentLabel: meta.label, ...conv };
    const path = join(folder, `${conv.id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
    writeFileSync(path, JSON.stringify(file));
    const t = Date.parse(conv.updatedAt);
    if (Number.isFinite(t) && t > 0) utimesSync(path, new Date(t), new Date(t));
    written++;
    if (t >= since) recent++;
    if (!newest || conv.updatedAt > newest) newest = conv.updatedAt;
  }
  return { source, label: meta.label, folder, written, skipped, recent, newest };
}
