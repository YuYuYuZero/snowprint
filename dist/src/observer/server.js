/**
 * The observer's local web server. Binds 127.0.0.1 only; every route sits
 * under a random token, and the Host header must be the loopback address, so
 * other sites and other users' pages cannot read it.
 *
 *   GET  /<t>/                        home: projects + habit profile
 *   GET  /<t>/state?rev=n             home live state { rev, home }
 *   GET  /<t>/p/<key>/                a project's topology (live)
 *   GET  /<t>/p/<key>/state?rev=n     TopoLiveState
 *   GET  /<t>/p/<key>/review/<sid>    start a detailed review of a session → redirect
 *   GET  /<t>/r/<job>/                a review page that fills in live
 *   GET  /<t>/r/<job>/state?rev=n     LiveState
 *   POST /<t>/api/review              { story, staticPath } → { url, staticPath }
 *   POST /<t>/api/hook                agent hook payload
 *   GET  /<t>/api/status              ObserverInfo + counts
 *   POST /<t>/api/open                { key, path, reveal? } → opens a project file in its app
 *   POST /<t>/api/summarize           { session } → { url, state } — one-click summary of a session
 *
 * Preview origin (Host localhost:<port>, nothing else is served there):
 *   GET  /<t>/f/<key>/<path>          a file inside the project (pages, their scripts, images…)
 *   GET  /<t>/f/<key>/@<abs path>     a file the work read or made outside the project
 */
import { execFile } from 'node:child_process';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { renderHomeHtml, renderHtml, renderTopologyHtml } from '../html.js';
const HOLD_MS = 25_000;
const MAX_BODY = 96 * 1024 * 1024;
export function startServer(obs, port) {
    const server = createServer((req, res) => {
        handle(obs, req, res).catch((e) => {
            obs.log(`请求出错 ${req.url}：${e.stack}`);
            if (!res.headersSent)
                send(res, 500, 'text/plain; charset=utf-8', '内部错误');
        });
    });
    server.keepAliveTimeout = 30_000;
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port ?? 0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
    });
}
function send(res, code, type, body) {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    res.end(body);
}
const json = (res, v, code = 200) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(v));
const html = (res, body) => send(res, 200, 'text/html; charset=utf-8', body);
function readBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > MAX_BODY) {
                reject(new Error('请求体过大'));
                req.destroy();
            }
            else
                chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}
/** Answers now if rev moved, else waits for a change (or the hold time). */
function hold(res, current, since, waiters, reply) {
    if (current() > since)
        return reply(true);
    let done = false;
    const finish = (changed) => {
        if (done)
            return;
        done = true;
        waiters.delete(wake);
        clearTimeout(timer);
        reply(changed);
    };
    const wake = () => finish(true);
    waiters.add(wake);
    const timer = setTimeout(() => finish(false), HOLD_MS);
    res.on('close', () => finish(false));
}
async function handle(obs, req, res) {
    const host = (req.headers.host ?? '').toLowerCase();
    const previewHost = host === `localhost:${obs.port}`;
    if (host !== `127.0.0.1:${obs.port}` && !previewHost)
        return send(res, 403, 'text/plain', 'forbidden');
    const url = new URL(req.url ?? '/', `http://${host}`);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== obs.token)
        return send(res, 404, 'text/plain', 'not found');
    const rest = parts.slice(1);
    // The preview origin serves project files and nothing else; the app origin never serves them.
    if (previewHost) {
        if ((req.method === 'GET' || req.method === 'HEAD') && rest[0] === 'f' && rest[1])
            return serveFile(obs, rest[1], url.pathname, req, res);
        return send(res, 404, 'text/plain', 'not found');
    }
    const rev = Number(url.searchParams.get('rev') ?? '0') || 0;
    const method = req.method ?? 'GET';
    if (method === 'GET' && rest.length === 0) {
        if (!url.pathname.endsWith('/'))
            return redirect(res, url.pathname + '/');
        return html(res, renderHomeHtml(withLive(obs.home(), obs)));
    }
    if (method === 'GET' && rest[0] === 'state' && rest.length === 1) {
        return hold(res, () => obs.homeRev, rev, obs.homeWaiters, () => json(res, { rev: obs.homeRev, home: withLive(obs.home(), obs) }));
    }
    if (rest[0] === 'p' && rest[1]) {
        const p = obs.topology(rest[1]);
        if (!p || !p.topology)
            return send(res, 404, 'text/plain; charset=utf-8', '没有这个项目');
        if (method === 'GET' && rest.length === 2) {
            if (!url.pathname.endsWith('/'))
                return redirect(res, url.pathname + '/');
            return html(res, renderTopologyHtml(p.topology));
        }
        if (method === 'GET' && rest[2] === 'state') {
            return hold(res, () => p.rev, rev, p.waiters, (changed) => json(res, { rev: p.rev, topology: changed ? p.topology : null }));
        }
        if (method === 'GET' && rest[2] === 'review' && rest[3]) {
            const job = obs.reviewSession(p.key, rest[3]);
            if (!job)
                return send(res, 404, 'text/plain; charset=utf-8', '这个会话不在 git 仓库里，没有可审阅的代码改动');
            return redirect(res, `/${obs.token}/r/${job.id}/`);
        }
    }
    if (rest[0] === 'r' && rest[1]) {
        const job = obs.jobs.get(rest[1]);
        if (!job)
            return send(res, 404, 'text/plain; charset=utf-8', '这个审阅已过期，请打开保存的审阅页文件');
        if (method === 'GET' && rest.length === 2) {
            if (!url.pathname.endsWith('/'))
                return redirect(res, url.pathname + '/');
            return html(res, renderHtml(job.story, obs.mapFor(job)));
        }
        if (method === 'GET' && rest[2] === 'state')
            return hold(res, () => job.rev, rev, job.waiters, () => json(res, obs.liveState(job)));
    }
    if (rest[0] === 'api') {
        if (method === 'GET' && rest[1] === 'status') {
            return json(res, { ...obs.info, url: obs.baseUrl(), projects: obs.projects.size, sessions: obs.sessions.size, pid: process.pid });
        }
        if (method === 'POST' && (req.headers['content-type'] ?? '').startsWith('application/json')) {
            const body = JSON.parse(await readBody(req));
            if (rest[1] === 'review') {
                const story = body.story;
                if (!story || story.schemaVersion !== 2 || typeof body.staticPath !== 'string')
                    return json(res, { error: 'bad request' }, 400);
                const topo = body.topology;
                obs.startReview(story, body.staticPath, topo?.kind === 'topology' ? topo : null);
                return json(res, { url: story.live.url, staticPath: body.staticPath });
            }
            if (rest[1] === 'open') {
                const p = obs.topology(String(body.key ?? ''));
                const abs = p?.topology ? allowedPath(p.topology, String(body.path ?? '')) : null;
                if (!abs)
                    return json(res, { error: '不能打开这个文件' }, 403);
                openInApp(abs, body.reveal === true);
                return json(res, { ok: true });
            }
            if (rest[1] === 'summarize') {
                const r = await obs.summarize(String(body.session ?? ''));
                return json(res, r, 'error' in r ? 400 : 200);
            }
            if (rest[1] === 'hook') {
                obs.onHook(String(body.event ?? ''), (body.payload ?? {}));
                return json(res, { ok: true });
            }
        }
    }
    send(res, 404, 'text/plain', 'not found');
}
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.avif': 'image/avif',
    '.pdf': 'application/pdf',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
};
const TEXT_EXT = /\.(md|mdx|txt|rst|csv|tsv|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|yaml|yml|toml|xml|sql|tex|log|ini|conf)$/i;
const MAX_FILE = 300 * 1024 * 1024;
function real(p) {
    try {
        return realpathSync(p);
    }
    catch {
        return null;
    }
}
/**
 * The absolute path behind a request if the project may show it: inside the
 * project folder (no hidden files or folders on the way), or exactly a file
 * the topology lists as read or made.
 */
function allowedPath(t, want) {
    const root = real(t.project.root);
    if (!root || !want)
        return null;
    const abs = real(isAbsolute(want) ? want : resolve(root, want));
    if (!abs)
        return null;
    const rel = relative(root, abs);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel))
        return rel.split(/[\\/]/).some((seg) => seg.startsWith('.')) ? null : abs;
    const known = new Set();
    for (const s of t.sources)
        if (s.kind === 'file' || s.kind === 'image')
            known.add(s.detail);
    for (const d of t.deliverables)
        if (d.entry)
            known.add(d.entry);
    for (const k of known)
        if (real(k) === abs)
            return abs;
    return null;
}
function serveFile(obs, key, pathname, req, res) {
    const p = obs.topology(key);
    if (!p?.topology)
        return send(res, 404, 'text/plain; charset=utf-8', '没有这个项目');
    const prefix = `/${obs.token}/f/${key}/`;
    let want;
    try {
        want = decodeURIComponent(pathname.slice(prefix.length));
    }
    catch {
        return send(res, 400, 'text/plain', 'bad path');
    }
    if (want.startsWith('@'))
        want = want.slice(1);
    let abs = allowedPath(p.topology, want || 'index.html');
    if (abs && statSync(abs).isDirectory())
        abs = allowedPath(p.topology, resolve(abs, 'index.html'));
    if (!abs)
        return send(res, 404, 'text/plain; charset=utf-8', '这个文件不在可预览的范围里');
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_FILE)
        return send(res, 404, 'text/plain; charset=utf-8', '无法预览');
    const ext = extname(abs).toLowerCase();
    const type = MIME[ext] ?? (TEXT_EXT.test(abs) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    if (req.method === 'HEAD')
        return void res.end();
    createReadStream(abs).pipe(res);
}
/** Opens a file in its default app (or shows it in the file manager). */
function openInApp(abs, reveal) {
    const done = () => { };
    if (process.platform === 'darwin')
        execFile('open', reveal ? ['-R', abs] : [abs], done);
    else if (process.platform === 'win32')
        execFile('explorer.exe', reveal ? [`/select,${abs}`] : [abs], done);
    else
        execFile('xdg-open', [reveal ? resolve(abs, '..') : abs], done);
}
function redirect(res, to) {
    res.writeHead(302, { location: to, 'cache-control': 'no-store' });
    res.end();
}
function withLive(v, obs) {
    return { ...v, live: { url: obs.baseUrl() } };
}
