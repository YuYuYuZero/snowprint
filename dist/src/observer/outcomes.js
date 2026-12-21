/**
 * Inputs and results of the work, from the session records alone.
 *
 * Sources: what the work drew on besides your words — files it read, pages it
 * fetched, searches, links and paths you gave, images you attached.
 *
 * Deliverables: the files it made or changed, grouped the way a person would
 * name them — a page with its scripts, a document, a deck, a code package —
 * each with where to preview or open it (local entry file, live address).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
/* ----------------------------------------------------------------- sources */
const URL_RE = /https?:\/\/[^\s<>"'`，。；、）)\]}|]+/g;
// macOS / Linux user-like roots, `~/`, and Windows drive paths (C:\Users\…, D:/work/…, ~\…).
const PATH_RE = /(?:^|[\s'"`(（「])((?:\/(?:Users|home|Volumes|opt|srv|mnt|data|tmp)\/|~[\\/]|[A-Za-z]:[\\/])[^\s'"`，。；）)」]+)/g;
const AT_RE = /(?:^|\s)@([\w./-]+\.\w{1,8})\b/g;
const READ_CMD = /^\s*(cat|head|tail|less|bat|wc|sed\s+-n|open|pdftotext|textutil|unzip\s+-l|python3?\s+-I?\s*-c)\b/;
const NOISE_PATH = [/\/\.claude\//, /\/\.snowprint\//, /\/\.rec\//, /^\/(private\/)?tmp\//, /^\/var\/folders\//, /\/node_modules\//, /\/\.git\//, /\/dist\//];
/** Trailing punctuation and markdown off; null for clipped or templated addresses. */
function cleanUrl(u) {
    const c = u.replace(/\\[nrt].*$/, '').replace(/[.,:;!?）)'"*_\\~-]+$/, '');
    if (/[…${}]/.test(c) || c.length < 12)
        return null;
    return c;
}
/** A deployed page's address without query or fragment. */
function siteUrl(u) {
    return u.replace(/[?#].*$/, '');
}
function isLocalUrl(u) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(u);
}
export function urlTitle(u) {
    try {
        const x = new URL(u);
        const host = x.hostname.replace(/^www\./, '');
        const segs = x.pathname.split('/').filter(Boolean);
        if (host === 'github.com' && segs.length >= 2)
            return `GitHub · ${segs[0]}/${segs[1]}${segs.length > 2 ? '/…' : ''}`;
        const path = segs.length ? `/${segs.slice(0, 2).join('/')}${segs.length > 2 ? '/…' : ''}` : '';
        return `${host}${path}`;
    }
    catch {
        return u.slice(0, 60);
    }
}
function expandHome(p) {
    return p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(2)) : p;
}
function isFile(abs) {
    try {
        const st = statSync(abs);
        return st.isFile() ? true : st.isDirectory() ? false : null;
    }
    catch {
        return null;
    }
}
function inside(abs, root) {
    const r = relative(root, abs);
    return !!r && !r.startsWith('..') && !isAbsolute(r);
}
/** Paths a shell command reads, for the plain read-only commands only. */
function commandPaths(cmd, cwd) {
    if (!READ_CMD.test(cmd))
        return [];
    const out = [];
    for (const tok of cmd.split(/\s+|[|;&<>]+/).slice(1)) {
        const t = tok.replace(/^['"]|['"]$/g, '');
        if (!t || t.startsWith('-') || !/[/.]/.test(t) || /[*?$`{}]/.test(t) || /^\d/.test(t))
            continue;
        const abs = isAbsolute(t) ? t : t.startsWith('~/') ? expandHome(t) : resolve(cwd, t);
        if (isFile(abs))
            out.push(abs);
    }
    return out;
}
export function collectSources(digests, root, produced, intentOf) {
    const by = new Map();
    const add = (kind, key, title, detail, intent, time, fromPrompt, inProject = false) => {
        const id = `src:${kind}:${key}`;
        const ex = by.get(id);
        if (ex) {
            ex.count++;
            if (!ex.intentIds.includes(intent))
                ex.intentIds.push(intent);
            ex.fromPrompt ||= fromPrompt;
            if (time && time < ex.time)
                ex.time = time;
            return ex;
        }
        const x = { id, kind, title, detail, intentIds: [intent], fromPrompt, inProject, count: 1, time };
        by.set(id, x);
        return x;
    };
    const addPath = (abs, intent, time, fromPrompt) => {
        const p = resolve(expandHome(abs));
        if (produced.has(p) || (!fromPrompt && NOISE_PATH.some((re) => re.test(p))))
            return;
        const f = isFile(p);
        if (f === null)
            return;
        add(f ? 'file' : 'dir', p, basename(p) || p, p, intent, time, fromPrompt, inside(p, root));
    };
    const addUrl = (raw, intent, time, fromPrompt) => {
        const u = cleanUrl(raw);
        if (!u || isLocalUrl(u))
            return;
        // The agent opening a deployed page is checking its own result, not reading material.
        if (!fromPrompt && new RegExp(DEPLOY_RE.source).test(u))
            return;
        add('url', u, urlTitle(u), u, intent, time, fromPrompt);
    };
    for (const d of digests) {
        for (const t of d.turns) {
            const intent = intentOf(d, t);
            const p = t.prompt;
            for (const m of p.matchAll(URL_RE))
                addUrl(m[0], intent, t.timestamp, true);
            for (const m of p.matchAll(PATH_RE))
                addPath(m[1], intent, t.timestamp, true);
            for (const m of p.matchAll(AT_RE))
                addPath(resolve(d.cwd, m[1]), intent, t.timestamp, true);
            // Pasted images are saved as files; older records only know there was one.
            if (t.images?.length)
                t.images.forEach((img, k) => add('image', img, t.images.length > 1 ? `你附的图片 ${k + 1}` : '你附的图片', img, intent, t.timestamp, true));
            else if (p.includes('[图片]'))
                add('image', `${d.id}:${t.index}`, '你附的图片', '这条消息里带了图片（会话记录里没有存下图片本身）', intent, t.timestamp, true);
            for (const s of t.steps) {
                if (s.sidechain && s.tool === '__text')
                    continue;
                switch (s.tool) {
                    case 'Read':
                    case 'NotebookRead':
                        if (s.label)
                            addPath(isAbsolute(s.label) ? s.label : resolve(d.cwd, s.label), intent, s.timestamp, false);
                        break;
                    case 'WebFetch':
                        if (/^https?:/.test(s.label))
                            addUrl(s.label, intent, s.timestamp, false);
                        break;
                    case 'WebSearch':
                        if (s.label.trim()) {
                            const x = add('search', s.label.trim().toLowerCase(), s.label.trim(), s.label.trim(), intent, s.timestamp, false);
                            for (const l of s.links ?? [])
                                if (!(x.links ??= []).some((y) => y.url === l.url) && x.links.length < 12)
                                    x.links.push(l);
                        }
                        break;
                    case 'Bash':
                        for (const m of s.label.matchAll(URL_RE))
                            if (/\b(curl|wget|gh|http|open)\b/.test(s.label))
                                addUrl(m[0], intent, s.timestamp, false);
                        for (const abs of commandPaths(s.label, d.cwd))
                            addPath(abs, intent, s.timestamp, false);
                        break;
                    default:
                        if (s.tool.startsWith('mcp__') && /^https?:/.test(s.label))
                            addUrl(s.label, intent, s.timestamp, false);
                }
            }
        }
    }
    // Things you gave first, then outside material, then the project's own files; most used first.
    const rank = (x) => (x.fromPrompt ? 0 : x.inProject ? 2 : 1);
    return [...by.values()].sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.time.localeCompare(b.time)).slice(0, 160);
}
/* ------------------------------------------------------------ deliverables */
const EXT_KIND = {
    '.html': 'page',
    '.htm': 'page',
    '.md': 'doc',
    '.mdx': 'doc',
    '.txt': 'doc',
    '.rst': 'doc',
    '.tex': 'doc',
    '.docx': 'doc',
    '.doc': 'doc',
    '.pdf': 'doc',
    '.rtf': 'doc',
    '.pages': 'doc',
    '.pptx': 'deck',
    '.ppt': 'deck',
    '.key': 'deck',
    '.xlsx': 'sheet',
    '.xls': 'sheet',
    '.csv': 'sheet',
    '.tsv': 'sheet',
    '.numbers': 'sheet',
    '.png': 'image',
    '.jpg': 'image',
    '.jpeg': 'image',
    '.gif': 'image',
    '.webp': 'image',
    '.svg': 'image',
};
const PKG_FILES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'Package.swift', 'setup.py'];
const DEPLOY_RE = /https?:\/\/[\w.-]+\.(?:github\.io|vercel\.app|netlify\.app|pages\.dev|web\.app|firebaseapp\.com|surge\.sh|onrender\.com|fly\.dev|herokuapp\.com|gitee\.io|workers\.dev)(?:\/[^\s<>"'`，。）)\]]*)?/g;
const GENERIC_TITLE = /^(document|untitled|index|home|vite app|react app|new tab|title)$/i;
const textCache = new Map();
/** First 64 KB of a text file, cached by mtime. */
function head(abs) {
    try {
        const st = statSync(abs);
        if (!st.isFile())
            return null;
        const c = textCache.get(abs);
        if (c && c.mtime === st.mtimeMs)
            return c.head;
        const buf = readFileSync(abs);
        const h = buf.subarray(0, 65536).toString('utf8');
        textCache.set(abs, { mtime: st.mtimeMs, head: h });
        return h;
    }
    catch {
        return null;
    }
}
/** Last 4 KB of a file. */
function tail(abs) {
    try {
        const buf = readFileSync(abs);
        return buf.subarray(Math.max(0, buf.length - 4096)).toString('utf8');
    }
    catch {
        return null;
    }
}
/** A whole page, not a fragment that a build step stitches together (head.html, body.html). */
function isWholePage(abs) {
    const h = head(abs);
    if (h === null)
        return true; // gone from disk: trust the name
    return /<!doctype html|<html[\s>]/i.test(h) && /<\/(html|body)>/i.test(tail(abs) ?? '');
}
const GENERIC_DIR = /^(web|src|app|public|client|frontend|site|www|dist|static|ui|page|pages|demo|example)$/i;
function htmlTitle(abs) {
    const h = head(abs);
    const m = h ? /<title[^>]*>([^<]{1,120})<\/title>/i.exec(h) : null;
    const t = m?.[1]?.replace(/\s+/g, ' ').trim();
    return t && !GENERIC_TITLE.test(t) ? t : null;
}
function docTitle(abs) {
    if (!/\.(md|mdx|txt|rst)$/i.test(abs))
        return null;
    const h = head(abs);
    const m = h ? /^#{1,2}\s+(.{1,100})$/m.exec(h) : null;
    return m?.[1]?.replace(/[*_`]/g, '').trim() || null;
}
function excerpt(abs) {
    if (!/\.(md|mdx|txt|rst|csv|tsv|tex)$/i.test(abs))
        return null;
    const h = head(abs);
    if (!h)
        return null;
    const t = h.replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '').trim();
    return t.length > 900 ? `${t.slice(0, 900)}…` : t || null;
}
function packageName(dirAbs) {
    try {
        const j = JSON.parse(readFileSync(join(dirAbs, 'package.json'), 'utf8'));
        return typeof j.name === 'string' && j.name ? j.name : null;
    }
    catch {
        return null;
    }
}
/** Nearest folder at or above `relDir` (inside root) that holds a package manifest. */
function packageRoot(relDir, root) {
    for (let d = relDir;; d = dirname(d)) {
        const abs = d === '.' || d === '' ? root : join(root, d);
        if (PKG_FILES.some((f) => existsSync(join(abs, f))))
            return d === '' ? '.' : d;
        if (d === '.' || d === '' || d === dirname(d))
            return null;
    }
}
function dirTitle(rel, rootName) {
    if (rel === '.' || rel === '')
        return rootName;
    const segs = rel.split('/');
    return segs.slice(-2).join('/');
}
/** Folder names that say nothing about the work (code/, src/, docs/…). */
const PLAIN_DIR = /^(code|src|source|docs?|lib|scripts?|web|app|public|static|assets|dist|build|out|output|results?|data|notes?|tmp|temp|draft|drafts|work|files?|v\d+)$/i;
/** File names that need their folder to mean anything. */
const PLAIN_FILE = /^(readme|index|notes?|main|dev|test|demo|draft[\w-]*|untitled|temp|tmp|new|copy|output|result|report|summary|todo|changelog|v\d+)$/i;
/** A short name for a changed file when it has no heading or <title>: its stem, with the folder that gives it meaning. */
function fileTitle(rel, rootName) {
    const segs = rel.split('/');
    const name = segs[segs.length - 1] ?? rel;
    const stem = name.replace(/\.[^.]+$/, '');
    let owner = '';
    for (let i = segs.length - 2; i >= 0; i--) {
        if (!PLAIN_DIR.test(segs[i])) {
            owner = segs[i];
            break;
        }
    }
    if (!owner && segs.length === 1)
        owner = '';
    if (/^readme$/i.test(stem))
        return owner ? `${owner} · 说明` : `${rootName} · 说明`;
    if (/^index$/i.test(stem))
        return owner || rootName;
    if (owner && owner === stem)
        return stem;
    if (PLAIN_FILE.test(stem))
        return owner ? `${owner} · ${stem}` : stem;
    return stem;
}
/** A heading, else the first meaningful line, of an answer written in the chat. */
function answerTitle(reply) {
    const head = /^#{1,3}\s+(.{2,80})$/m.exec(reply)?.[1];
    const line = head ??
        reply
            .split('\n')
            .map((x) => x.replace(/^[\s>*#\-|`]+/, '').replace(/[*_`]/g, '').trim())
            .find((x) => x.length >= 6) ??
        '回答';
    const t = line.replace(/[*_`]/g, '').trim();
    const cut = /^(.{6,30}?)[。！？；：:]/.exec(t)?.[1] ?? t;
    return cut.length > 32 ? `${cut.slice(0, 31)}…` : cut;
}
/** Absolute paths of every file the work changed. */
export function producedPaths(digests, root) {
    const out = new Set();
    for (const d of digests)
        for (const t of d.turns)
            for (const f of [...t.files, ...(t.elsewhere ?? [])])
                out.add(resolve(d.projectRoot || root, f.path));
    return out;
}
export function collectDeliverables(digests, root, rootName, intentOf) {
    const files = new Map();
    const deployUrls = [];
    for (const d of digests) {
        const base = d.projectRoot || root;
        for (const t of d.turns) {
            const intent = intentOf(d, t);
            for (const f of [...t.files, ...(t.elsewhere ?? [])]) {
                const abs = resolve(base, f.path);
                const rel = relative(root, abs).split(sep).join('/');
                // Files written outside the project (a report saved next door) keep their absolute path.
                const path = rel.startsWith('..') ? abs : rel;
                const ex = files.get(path);
                if (ex) {
                    ex.created ||= f.created;
                    if (!ex.intents.includes(intent))
                        ex.intents.push(intent);
                    if (t.endTimestamp > ex.lastTime)
                        ex.lastTime = t.endTimestamp;
                }
                else
                    files.set(path, { fid: `f:${f.path}`, path, abs, created: f.created, intents: [intent], time: t.timestamp, lastTime: t.endTimestamp });
            }
            for (const txt of [t.prompt, t.reply ?? '', ...t.steps.filter((s) => s.tool === 'Bash' || s.tool === '__text').map((s) => s.result)]) {
                for (const m of txt.matchAll(DEPLOY_RE)) {
                    const c = cleanUrl(m[0]);
                    const u = c ? siteUrl(c) : null;
                    if (u && !deployUrls.includes(u))
                        deployUrls.push(u);
                }
            }
        }
    }
    const claimed = new Set();
    const out = [];
    const make = (key, kind, title, path, entryRel, members) => {
        if (!members.length)
            return;
        for (const m of members)
            claimed.add(m.path);
        const intents = [];
        for (const m of [...members].sort((a, b) => a.time.localeCompare(b.time)))
            for (const i of m.intents)
                if (!intents.includes(i))
                    intents.push(i);
        const entry = entryRel ? (isAbsolute(entryRel) ? entryRel : join(root, entryRel)) : null;
        out.push({
            id: `dl:${key}`,
            kind,
            title,
            path,
            entry,
            entryRel: entryRel && !isAbsolute(entryRel) ? entryRel : null,
            url: null,
            fileIds: members.map((m) => m.fid),
            intentIds: intents,
            created: members.every((m) => m.created),
            exists: entry ? existsSync(entry) : members.some((m) => existsSync(m.abs)),
            excerpt: entry ? excerpt(entry) : null,
            time: members.reduce((m, x) => (x.time < m ? x.time : m), members[0].time),
            lastTime: members.reduce((m, x) => (x.lastTime > m ? x.lastTime : m), members[0].lastTime),
        });
    };
    // Outside the project: documents, decks, sheets, pages and images only, one deliverable each.
    const outside = [...files.values()].filter((f) => isAbsolute(f.path));
    const all = [...files.values()].filter((f) => !isAbsolute(f.path));
    const dirOf = (p) => {
        const d = dirname(p);
        return d === '.' ? '' : d;
    };
    // 1. Pages. A folder with an index.html (changed, or there on disk above a changed script or asset)
    //    is one app; deepest folders first, so a site's sub-apps stay apart from its home page.
    const isPage = (f) => EXT_KIND[extname(f.path).toLowerCase()] === 'page' && isWholePage(f.abs);
    const WEB = /\.(m?js|jsx|tsx?|css|scss|less|vue|svelte|json|png|jpe?g|gif|webp|svg|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|glb|gltf|wasm)$/i;
    const appDirs = new Set(all.filter(isPage).map((f) => dirOf(f.path)));
    for (const f of all) {
        if (!WEB.test(f.path))
            continue;
        let d = dirOf(f.path);
        for (let up = 0; up < 4 && d !== '.'; up++, d = dirOf(d)) {
            if (existsSync(join(root, d, 'index.html'))) {
                appDirs.add(d);
                break;
            }
            if (!d)
                break;
        }
    }
    const pageTitle = (f) => htmlTitle(f.abs) ?? fileTitle(f.path, rootName);
    for (const dir of [...appDirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
        const pages = all.filter((f) => !claimed.has(f.path) && dirOf(f.path) === dir && isPage(f));
        const index = pages.find((f) => /^index\.html?$/i.test(basename(f.path)));
        const indexRel = index?.path ?? (existsSync(join(root, dir, 'index.html')) ? (dir ? `${dir}/index.html` : 'index.html') : null);
        const under = all.filter((f) => !claimed.has(f.path) && !isPage(f) && (dir === '' ? !f.path.includes('/') : f.path.startsWith(`${dir}/`)) && !['doc', 'deck', 'sheet'].includes(EXT_KIND[extname(f.path).toLowerCase()] ?? '') && !(EXT_KIND[extname(f.path).toLowerCase()] === 'page'));
        if (indexRel && (index ? pages.length === 1 || under.length > 0 : under.length > 0)) {
            const others = pages.filter((p) => p !== index);
            const title = htmlTitle(join(root, indexRel)) ?? (!dir ? rootName : GENERIC_DIR.test(basename(dir)) ? dirTitle(dir, rootName) : basename(dir));
            make(dir || '.', under.length ? 'app' : 'page', title, dir || '.', indexRel, index ? [index, ...under] : under);
            for (const p of others)
                make(p.path, 'page', pageTitle(p), p.path, p.path, [p]);
            continue;
        }
        // Several single-file pages side by side (demos/*.html): one deliverable each.
        for (const p of pages)
            make(p.path, 'page', pageTitle(p), p.path, p.path, [p]);
    }
    // 2. Documents, decks, sheets: one each. Images: one per folder.
    const imgs = new Map();
    for (const f of all) {
        if (claimed.has(f.path))
            continue;
        const k = EXT_KIND[extname(f.path).toLowerCase()];
        if (k === 'doc' || k === 'deck' || k === 'sheet')
            make(f.path, k, docTitle(f.abs) ?? fileTitle(f.path, rootName), f.path, f.path, [f]);
        else if (k === 'image')
            (imgs.get(dirOf(f.path)) ?? imgs.set(dirOf(f.path), []).get(dirOf(f.path))).push(f);
    }
    for (const [dir, list] of imgs) {
        if (list.length === 1)
            make(list[0].path, 'image', basename(list[0].path), list[0].path, list[0].path, list);
        else
            make(`img:${dir || '.'}`, 'image', `${dirTitle(dir, rootName)} 里的 ${list.length} 张图片`, dir || '.', list[0].path, list);
    }
    for (const f of outside) {
        const k = EXT_KIND[extname(f.path).toLowerCase()];
        if (k === 'doc' || k === 'deck' || k === 'sheet' || k === 'image')
            make(f.path, k, docTitle(f.abs) ?? fileTitle(f.path.split('/').slice(-3).join('/'), rootName), f.path, f.path, [f]);
        else if (k === 'page' && isWholePage(f.abs))
            make(f.path, 'page', htmlTitle(f.abs) ?? fileTitle(f.path.split('/').slice(-3).join('/'), rootName), f.path, f.path, [f]);
    }
    // 3. Code and data: by package (nearest manifest), else by top folder.
    const code = new Map();
    for (const f of all) {
        if (claimed.has(f.path))
            continue;
        const pkg = packageRoot(dirOf(f.path) || '.', root);
        const key = pkg ?? (f.path.includes('/') ? f.path.split('/')[0] : '.');
        (code.get(key) ?? code.set(key, []).get(key)).push(f);
    }
    for (const [key, list] of code) {
        const abs = key === '.' ? root : join(root, key);
        const name = packageName(abs) ?? dirTitle(key, rootName);
        const data = list.every((f) => /\.(json|ya?ml|toml|xml|sql|parquet)$/i.test(f.path));
        make(`code:${key}`, data ? 'data' : 'code', name, key, list.length === 1 ? list[0].path : null, list);
    }
    // 4. Live addresses: to the deliverable whose folder or file name appears in the URL, else their own entry.
    for (const u of deployUrls) {
        let best = null;
        let bestLen = 0;
        let path = '';
        try {
            path = decodeURIComponent(new URL(u).pathname);
        }
        catch {
            path = u;
        }
        for (const d of out) {
            if (d.kind !== 'page' && d.kind !== 'app')
                continue;
            const n = d.path === '.' ? '' : basename(d.path).replace(/\.html?$/i, '');
            if (n && new RegExp(`/${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.html?)?(/|$)`).test(path) && n.length > bestLen)
                [best, bestLen] = [d, n.length];
        }
        if (best && !best.url)
            best.url = u;
        else if (!best && !out.some((d) => d.url === u)) {
            // Only addresses that name this project's folders (not other repos mentioned in passing).
            const segs = new Set(all.flatMap((f) => f.path.split('/').slice(0, -1)).concat(rootName));
            if (!path.split('/').some((x) => x && segs.has(x)))
                continue;
            out.push({ id: `dl:site:${u}`, kind: 'site', title: urlTitle(u), path: u, entry: null, entryRel: null, url: u, fileIds: [], intentIds: [], created: false, exists: true, excerpt: null, time: '', lastTime: '' });
        }
    }
    // 5. Documents written inside a chat app (ChatGPT canvas, Claude artifacts): no file on disk, the text is the result.
    const CHAT_AGENTS = new Set(['chatgpt', 'deepseek-chat', 'claude-ai']);
    for (const d of digests) {
        if (!CHAT_AGENTS.has(d.agent))
            continue;
        for (const t of d.turns) {
            const intent = intentOf(d, t);
            for (const s of t.steps) {
                if (s.tool !== 'Write' || !s.label)
                    continue;
                const title = s.label.replace(/\.(md|txt|docx?)$/i, '');
                if (out.some((x) => x.kind === 'doc' && x.title === title && x.intentIds.includes(intent)))
                    continue;
                out.push({ id: `dl:chatdoc:${intent}:${out.length}`, kind: 'doc', title, path: '', entry: null, entryRel: null, url: null, fileIds: [], intentIds: [intent], created: true, exists: true, excerpt: s.result || null, time: t.timestamp, lastTime: t.endTimestamp });
            }
        }
    }
    // 6. Answers: a request that made no file but got a substantial written reply — the reply is the result
    //    (research, analysis, explanations done in the chat).
    const withFiles = new Set(out.flatMap((d) => d.intentIds));
    for (const d of digests) {
        for (const t of d.turns) {
            const intent = intentOf(d, t);
            const reply = (t.reply ?? '').trim();
            if (withFiles.has(intent) || reply.length < 320 || /^(API Error|Error:|Request failed|Overloaded|\{"type":"error")/i.test(reply))
                continue;
            out.push({
                id: `dl:ans:${intent}`,
                kind: 'answer',
                title: answerTitle(reply),
                path: '',
                entry: null,
                entryRel: null,
                url: null,
                fileIds: [],
                intentIds: [intent],
                created: true,
                exists: true,
                excerpt: reply.length > 2400 ? `${reply.slice(0, 2400)}…` : reply,
                time: t.timestamp,
                lastTime: t.endTimestamp,
            });
        }
    }
    // Same title twice (two READMEs both called 代码说明): add the folder that tells them apart.
    const seen = new Map();
    for (const d of out)
        (seen.get(d.title) ?? seen.set(d.title, []).get(d.title)).push(d);
    for (const [, list] of seen) {
        if (list.length < 2)
            continue;
        for (const d of list) {
            const owner = d.path.split('/').slice(0, -1).reverse().find((x) => x && !PLAIN_DIR.test(x));
            if (owner)
                d.title = `${d.title} · ${owner}`;
        }
    }
    const RANK = { app: 0, page: 0, site: 1, doc: 2, deck: 2, answer: 3, sheet: 3, image: 4, code: 5, data: 6 };
    return out.sort((a, b) => RANK[a.kind] - RANK[b.kind] || (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}
