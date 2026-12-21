/**
 * Splits hunks into units (functions, style groups, page sections…) and finds
 * the relations between them. Pure heuristics: a light scanner per language
 * that understands strings, comments and brackets well enough to find
 * top-level statements, plus regexes that name them. Good enough to turn a
 * 2000-line new file into ~40 named pieces with a call/style/lookup network.
 */
import { dirname, posix } from 'node:path';
export function langOf(path) {
    const ext = path.toLowerCase().split('.').pop() ?? '';
    if (['html', 'htm', 'vue', 'svelte', 'xhtml'].includes(ext))
        return 'html';
    if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts'].includes(ext))
        return 'js';
    if (['css', 'scss', 'less', 'sass', 'pcss'].includes(ext))
        return 'css';
    if (['py', 'pyi'].includes(ext))
        return 'py';
    if (['md', 'markdown', 'mdx'].includes(ext))
        return 'md';
    if (['json', 'jsonc', 'json5'].includes(ext))
        return 'json';
    if (['yaml', 'yml'].includes(ext))
        return 'yaml';
    if (ext === 'toml')
        return 'toml';
    if (['go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'scala', 'dart', 'm', 'mm'].includes(ext))
        return 'brace';
    if (['sh', 'bash', 'zsh'].includes(ext))
        return 'shell';
    return 'text';
}
const JS_OPTS = { regex: true, template: true, lineComment: '//', blockComment: true, triple: false };
const BRACE_OPTS = { regex: false, template: true, lineComment: '//', blockComment: true, triple: false };
const CSS_OPTS = { regex: false, template: false, lineComment: null, blockComment: true, triple: false };
const PY_OPTS = { regex: false, template: false, lineComment: '#', blockComment: false, triple: true };
const RE_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
function scan(lines, o) {
    const code = [];
    const d0 = [];
    const d1 = [];
    const p0 = [];
    const p1 = [];
    let st = 'c';
    let depth = 0;
    let paren = 0;
    const tpl = [];
    let last = '';
    let reClass = false;
    let tq = '';
    for (const line of lines) {
        d0.push(depth);
        p0.push(paren);
        if (st === 'sq' || st === 'dq' || st === 're')
            st = 'c';
        let out = '';
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            const nx = line[i + 1] ?? '';
            if (st === 'c') {
                if (o.lineComment === '//' && ch === '/' && nx === '/') {
                    out += ' '.repeat(line.length - i);
                    break;
                }
                if (o.lineComment === '#' && ch === '#') {
                    out += ' '.repeat(line.length - i);
                    break;
                }
                if (o.blockComment && ch === '/' && nx === '*') {
                    st = 'bc';
                    out += '  ';
                    i++;
                    continue;
                }
                if (o.regex && ch === '/' && (last === '' || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(last) || RE_KEYWORDS.has(last))) {
                    st = 're';
                    reClass = false;
                    out += '/';
                    continue;
                }
                if (o.triple && (ch === '"' || ch === "'") && nx === ch && line[i + 2] === ch) {
                    st = 'tq';
                    tq = ch;
                    out += ch + ch + ch;
                    i += 2;
                    continue;
                }
                if (ch === "'") {
                    st = 'sq';
                    out += ch;
                    continue;
                }
                if (ch === '"') {
                    st = 'dq';
                    out += ch;
                    continue;
                }
                if (o.template && ch === '`') {
                    st = 'tpl';
                    out += ch;
                    continue;
                }
                if (ch === '{')
                    depth++;
                else if (ch === '}') {
                    if (tpl.length && tpl[tpl.length - 1] === depth - 1) {
                        tpl.pop();
                        depth--;
                        st = 'tpl';
                        out += ' ';
                        continue;
                    }
                    depth = Math.max(0, depth - 1);
                }
                else if (ch === '(' || ch === '[')
                    paren++;
                else if (ch === ')' || ch === ']')
                    paren = Math.max(0, paren - 1);
                out += ch;
                if (!/\s/.test(ch))
                    last = /[\w$]/.test(ch) ? (/[\w$]/.test(line[i - 1] ?? '') ? last + ch : ch) : ch;
                continue;
            }
            if (st === 'sq' || st === 'dq') {
                if (ch === '\\') {
                    out += '  ';
                    i++;
                    continue;
                }
                if ((st === 'sq' && ch === "'") || (st === 'dq' && ch === '"')) {
                    st = 'c';
                    out += ch;
                    last = 'str';
                    continue;
                }
                out += ' ';
                continue;
            }
            if (st === 'tq') {
                if (ch === tq && nx === tq && line[i + 2] === tq) {
                    st = 'c';
                    out += tq + tq + tq;
                    i += 2;
                    continue;
                }
                out += ' ';
                continue;
            }
            if (st === 'tpl') {
                if (ch === '\\') {
                    out += '  ';
                    i++;
                    continue;
                }
                if (ch === '`') {
                    st = 'c';
                    out += ch;
                    last = 'str';
                    continue;
                }
                if (ch === '$' && nx === '{') {
                    tpl.push(depth);
                    depth++;
                    st = 'c';
                    out += '${';
                    i++;
                    last = '{';
                    continue;
                }
                out += ' ';
                continue;
            }
            if (st === 'bc') {
                if (ch === '*' && nx === '/') {
                    st = 'c';
                    out += '  ';
                    i++;
                    continue;
                }
                out += ' ';
                continue;
            }
            // regex
            if (ch === '\\') {
                out += '  ';
                i++;
                continue;
            }
            if (ch === '[')
                reClass = true;
            else if (ch === ']')
                reClass = false;
            else if (ch === '/' && !reClass) {
                st = 'c';
                out += '/';
                last = 'str';
                continue;
            }
            out += ' ';
        }
        code.push(out);
        d1.push(depth);
        p1.push(paren);
    }
    return { code, d0, d1, p0, p1 };
}
/* ----------------------------------------------------------- section titles */
const BANNER = /^\s*(?:\/\/+|#+|\/\*+|<!--|\*)?\s*[=\-─—━#*~_+]{5,}\s*(?:\*+\/|-->)?\s*$/;
const SECTION_INLINE = /^\s*(?:\/\/+|#+|\/\*+|<!--|--)\s*[=\-─—━#*~_+]{2,}\s*(.+?)\s*[=\-─—━#*~_+]{2,}\s*(?:\*+\/|-->)?\s*$/;
const SECTION_REGION = /^\s*(?:\/\/|#)\s*#?region\b\s*(.+?)\s*$/i;
const COMMENT_TEXT = /^\s*(?:\/\/+|#+|\/\*+|\*|<!--)\s*(.+?)\s*(?:\*+\/|-->)?\s*$/;
function cleanTitle(s) {
    const t = s.replace(/^[\s=\-─—━#*~_+:：|]+|[\s=\-─—━#*~_+:：|]+$/g, '').trim();
    if (!t || t.length > 48 || !/[\p{L}\p{N}]/u.test(t))
        return null;
    return t;
}
/** Returns a section title if lines[i] (possibly with i+1, i+2) is a section header, and how many lines it spans. */
function sectionAt(lines, i) {
    const l = lines[i] ?? '';
    let m = l.match(SECTION_INLINE) ?? l.match(SECTION_REGION);
    if (m) {
        const t = cleanTitle(m[1]);
        return t ? { title: t, span: 1 } : null;
    }
    if (BANNER.test(l)) {
        const n = lines[i + 1] ?? '';
        if (BANNER.test(n))
            return null;
        m = n.match(COMMENT_TEXT);
        if (m && /^\s*(\/\/|#|\*|\/\*|<!--)/.test(n)) {
            const t = cleanTitle(m[1]);
            if (t)
                return { title: t, span: BANNER.test(lines[i + 2] ?? '') ? 3 : 2 };
        }
    }
    return null;
}
function isCommentLine(l, lang) {
    const t = l.trim();
    if (!t)
        return false;
    if (lang === 'py' || lang === 'shell' || lang === 'yaml' || lang === 'toml')
        return t.startsWith('#');
    if (lang === 'html')
        return t.startsWith('<!--');
    return t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/');
}
const NOT_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'else', 'do', 'try']);
function strip(s) {
    return s.trim().replace(/^(?:export\s+default\s+|export\s+|declare\s+|public\s+|private\s+|protected\s+|readonly\s+|override\s+)+/, '');
}
function classifyJs(first, parent) {
    const t = strip(first);
    const pre = parent ? `${parent}.` : '';
    let m;
    if ((m = t.match(/^(?:async\s+)?function\s*\*?\s*([\w$]+)\s*[(<]/)))
        return { kind: 'function', name: `${m[1]}()`, defines: [m[1]], container: true };
    if ((m = t.match(/^(?:abstract\s+)?class\s+([\w$]+)/)))
        return { kind: 'class', name: m[1], defines: [m[1]], container: true };
    if ((m = t.match(/^(?:interface|type|enum)\s+([\w$]+)/)))
        return { kind: 'class', name: m[1], defines: [m[1]], container: false };
    if (/^import\b/.test(t) || /^(?:const|let|var)\s+.*=\s*require\(/.test(t))
        return { kind: 'imports', name: '导入', defines: [], container: false };
    if ((m = t.match(/^(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>|\(\s*$)/)))
        return { kind: 'function', name: `${m[1]}()`, defines: [m[1]], container: true };
    if ((m = t.match(/^(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:new\s+)?class\b/)))
        return { kind: 'class', name: m[1], defines: [m[1]], container: true };
    if ((m = t.match(/^(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*[{[]/)))
        return { kind: 'variable', name: m[1], defines: [m[1]], container: true };
    if ((m = t.match(/^(?:const|let|var)\s+[{[]([^}\]]*)[}\]]/))) {
        const names = m[1].split(',').map((x) => x.split(':').pop().split('=')[0].trim()).filter((x) => /^[\w$]+$/.test(x));
        return { kind: 'variable', name: names.slice(0, 3).join(', ') || '解构赋值', defines: names, container: false };
    }
    if ((m = t.match(/^(?:const|let|var)\s+([\w$]+)/))) {
        const names = [m[1], ...[...t.matchAll(/,\s*([\w$]+)\s*=/g)].map((x) => x[1])];
        return { kind: 'variable', name: names.join(', '), defines: names, container: false };
    }
    if ((m = t.match(/^([\w$.]+)\s*\.\s*(?:addEventListener|on|once)\s*\(\s*['"`]([\w:.-]+)/)))
        return { kind: 'handler', name: `${m[1]} 监听 ${m[2]}`, defines: [], container: true };
    if ((m = t.match(/^(?:window|document|self|globalThis)\.(on\w+)\s*=/)))
        return { kind: 'handler', name: `${m[1]}`, defines: [], container: true };
    if ((m = t.match(/^(?:app|router|server|r)\.(get|post|put|patch|delete|use|all)\s*\(\s*['"`]([^'"`]+)/i)))
        return { kind: 'handler', name: `${m[1].toUpperCase()} ${m[2]}`, defines: [], container: true };
    if (/^(?:\(\s*)?(?:async\s*)?(?:function\s*\(|\(\s*\)\s*=>|\(\s*\(\s*\)\s*=>)/.test(t) || /^[;!]\s*(?:function|\()/.test(t))
        return { kind: 'script', name: '立即执行代码', defines: [], container: true };
    // Members inside classes / object literals.
    if (parent !== null) {
        if ((m = t.match(/^(?:static\s+|async\s+|get\s+|set\s+|\*\s*)*(#?[\w$]+)\s*\([^)]*\)?\s*(?::[^{]+)?\{?\s*$/)) && !NOT_METHODS.has(m[1]))
            return { kind: 'function', name: `${pre}${m[1]}()`, defines: [m[1].replace(/^#/, '')], container: true };
        if ((m = t.match(/^(?:static\s+|async\s+|get\s+|set\s+)*(#?[\w$]+)\s*\([^)]*\)\s*(?::[^{]+)?\{/)) && !NOT_METHODS.has(m[1]))
            return { kind: 'function', name: `${pre}${m[1]}()`, defines: [m[1].replace(/^#/, '')], container: true };
        if ((m = t.match(/^['"]?(#?[\w$]+)['"]?\s*[:=]\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/)))
            return { kind: 'function', name: `${pre}${m[1]}()`, defines: [m[1].replace(/^#/, '')], container: true };
        if ((m = t.match(/^(?:static\s+)?['"]?(#?[\w$]+)['"]?\s*[:=]/)))
            return { kind: 'variable', name: `${pre}${m[1]}`, defines: [m[1].replace(/^#/, '')], container: true };
    }
    if ((m = t.match(/^([\w$]+(?:\.[\w$]+)*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/))) {
        const last = m[1].split('.').pop();
        return { kind: 'function', name: `${m[1]}()`, defines: [last], container: true };
    }
    if ((m = t.match(/^(?:await\s+)?([\w$]+(?:\.[\w$]+)*)\s*\(/)))
        return { kind: 'script', name: `${m[1]}(…)`, defines: [], container: true };
    if ((m = t.match(/^(if|for|while|switch|try)\b/)))
        return { kind: 'script', name: `${m[1]} 语句`, defines: [], container: true };
    return { kind: 'script', name: t.slice(0, 28) || '代码', defines: [], container: true };
}
function classifyBrace(first) {
    const t = strip(first);
    let m;
    if ((m = t.match(/^func\s*(?:\([^)]*\)\s*)?([\w$]+)/)))
        return { kind: 'function', name: `${m[1]}()`, defines: [m[1]], container: true };
    if ((m = t.match(/^(?:pub(?:\([\w]+\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([\w$]+)/)))
        return { kind: 'function', name: `${m[1]}()`, defines: [m[1]], container: true };
    if ((m = t.match(/^(?:pub(?:\([\w]+\))?\s+)?(?:abstract\s+|final\s+|sealed\s+|data\s+|static\s+)*(class|struct|enum|trait|interface|object|impl|type|protocol|extension)\s+(?:<[^>]*>\s*)?([\w$]+)/)))
        return { kind: 'class', name: `${m[1] === 'impl' ? 'impl ' : ''}${m[2]}`, defines: [m[2]], container: true };
    if ((m = t.match(/^(?:import|use|using|package|#include|require)\b/)))
        return { kind: 'imports', name: '导入', defines: [], container: false };
    if ((m = t.match(/^(?:static\s+|final\s+|synchronized\s+|async\s+|virtual\s+|inline\s+|const\s+|unsafe\s+|extern\s+)*[\w<>[\],.*&:?\s]+?\s+\*?([\w$]+)\s*\([^;]*$/)) && !NOT_METHODS.has(m[1]))
        return { kind: 'function', name: `${m[1]}()`, defines: [m[1]], container: true };
    if ((m = t.match(/^(?:const|let|var|val|static|final)\s+(?:mut\s+)?([\w$]+)/)))
        return { kind: 'variable', name: m[1], defines: [m[1]], container: false };
    return { kind: 'script', name: t.slice(0, 28) || '代码', defines: [], container: true };
}
/**
 * Splits lines [from, to] at brace depth `depth` into statements.
 * Leading comments/blank lines stay out of statements (gaps) for now.
 */
function statements(lines, sc, from, to, depth, classify, lang, sectionStart) {
    const out = [];
    let section = sectionStart;
    let i = from;
    while (i <= to) {
        const sec = sectionAt(lines, i);
        if (sec && sc.d0[i] === depth) {
            section = sec.title;
            i += sec.span;
            continue;
        }
        const c = sc.code[i].trim();
        if (!c || sc.d0[i] < depth || /^[}\])]/.test(c) || isCommentLine(lines[i], lang)) {
            i++;
            continue;
        }
        if (sc.d0[i] > depth) {
            i++;
            continue;
        }
        const pStart = sc.p0[i];
        let e = i;
        while (e < to) {
            if (sc.d1[e] <= depth && sc.p1[e] <= pStart) {
                // A continuation line (method chain, ternary, closing paren) keeps the statement open.
                let n = e + 1;
                while (n <= to && !sc.code[n].trim())
                    n++;
                const nc = n <= to ? sc.code[n].trim() : '';
                if (n <= to && /^(?:\.(?!\.\.)|\?|:(?!:)|\)|\]|&&|\|\||\+(?!\+)|=>|,)/.test(nc)) {
                    e = n;
                    continue;
                }
                break;
            }
            e++;
        }
        const info = classify(lines[i]);
        out.push({ start: i, end: Math.min(e, to), ...info, section });
        i = e + 1;
    }
    return out;
}
function lengthOf(s) {
    return s.end - s.start + 1;
}
/** Recursively descends into big containers (classes, IIFEs, big handlers/functions) with ≥ 3 named children. */
function jsTree(lines, sc, from, to, depth, parent, lang, section, level) {
    const classifier = lang === 'brace' ? (f) => classifyBrace(f) : (f) => classifyJs(f, parent);
    const stmts = statements(lines, sc, from, to, depth, classifier, lang, section);
    const out = [];
    for (const s of stmts) {
        const len = lengthOf(s);
        const threshold = s.kind === 'function' ? 120 : 80;
        if (level < 3 && s.container && len > threshold && s.end - s.start >= 2) {
            const childParent = s.kind === 'class' || s.kind === 'variable' ? s.name.replace(/\(\)$/, '') : null;
            const kids = jsTree(lines, sc, s.start + 1, s.end - 1, depth + 1, childParent, lang, s.section, level + 1);
            const named = s.kind === 'function' || s.kind === 'script' || s.kind === 'handler'
                ? kids.filter((k) => k.kind === 'function' || k.kind === 'class').length
                : kids.filter((k) => k.defines.length > 0 || k.kind === 'handler').length;
            if (named >= 3) {
                // The header line joins the first child; the closing line joins the last.
                kids[0].start = s.start;
                kids[kids.length - 1].end = s.end;
                if (s.kind === 'function' || s.kind === 'class')
                    kids[0].defines = [...new Set([...s.defines, ...kids[0].defines])];
                out.push(...kids);
                continue;
            }
        }
        out.push(s);
    }
    return out;
}
/** Merges runs of small statements in the same section into one block. */
function mergeSmall(stmts, maxLines = 30) {
    const small = (s) => lengthOf(s) <= (s.kind === 'function' || s.kind === 'class' || s.kind === 'handler' ? 2 : 4);
    const out = [];
    let run = [];
    const flush = () => {
        if (run.length === 0)
            return;
        if (run.length === 1)
            out.push(run[0]);
        else {
            const defines = [...new Set(run.flatMap((r) => r.defines))];
            const kinds = new Map();
            for (const r of run)
                kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + lengthOf(r));
            const kind = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0][0];
            const names = run.map((r) => r.name);
            const name = kind === 'imports'
                ? '导入'
                : kind === 'markup' && /^<!doctype|^<html|页面头部/i.test(names[0] ?? '')
                    ? '页面头部'
                    : defines.length
                        ? `${defines.slice(0, 3).join('、')}${defines.length > 3 ? ` 等 ${defines.length} 项` : ''}`
                        : `${names[0]} 等 ${names.length} 句`;
            out.push({ start: run[0].start, end: run[run.length - 1].end, kind, name, defines, container: false, section: run[0].section });
        }
        run = [];
    };
    for (const s of stmts) {
        if (small(s)) {
            const head = run[0];
            if (head && (head.section !== s.section || s.end - head.start + 1 > maxLines))
                flush();
            run.push(s);
        }
        else {
            flush();
            out.push(s);
        }
    }
    flush();
    return out;
}
/**
 * Second pass: adjacent statements in the same section that are still short
 * (< 15 lines) are packed together up to ~60 lines, so a 2000-line file reads
 * as a few dozen pieces. Long functions/classes stay on their own.
 */
function pack(stmts, maxLines = 60, alone = 15) {
    const out = [];
    let run = [];
    const flush = () => {
        if (run.length === 0)
            return;
        if (run.length === 1)
            out.push(run[0]);
        else {
            const defines = [...new Set(run.flatMap((r) => r.defines))];
            const fnNames = run.filter((r) => r.kind === 'function' || r.kind === 'class').map((r) => r.name);
            const kinds = new Map();
            for (const r of run)
                kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + lengthOf(r));
            const kind = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0][0];
            const flat = [];
            const pushName = (x) => !flat.includes(x) && flat.push(x);
            const order = kind === 'variable' ? [...run.filter((r) => r.kind === 'variable'), ...run.filter((r) => r.kind !== 'variable')] : [...run.filter((r) => r.kind === 'function' || r.kind === 'class'), ...run.filter((r) => r.kind !== 'function' && r.kind !== 'class')];
            for (const r of order) {
                if (r.defines.length && (r.name.includes('、') || r.kind === 'variable'))
                    r.defines.forEach((d) => pushName(r.kind === 'function' && !d.startsWith('#') && !d.startsWith('.') ? `${d}()` : d));
                else
                    pushName(r.name);
            }
            void fnNames;
            const baseName = (n) => n.replace(/\s*等(?:\s*\d+\s*(?:项|句|条样式))?$/, '');
            const first = run[0];
            const name = kind === 'style' || kind === 'markup'
                ? first.section && out.every((o) => o.section !== first.section)
                    ? first.section
                    : /^<!doctype/i.test(first.name)
                        ? '页面头部'
                        : `${baseName(first.name)} 等`
                : `${flat.slice(0, 3).join('、')}${flat.length > 3 ? ` 等 ${flat.length} 项` : ''}`;
            out.push({ start: run[0].start, end: run[run.length - 1].end, kind, name, defines, container: false, section: run[0].section });
        }
        run = [];
    };
    for (const s of stmts) {
        const len = lengthOf(s);
        if (len >= alone && (s.kind === 'function' || s.kind === 'class' || len >= 30)) {
            flush();
            out.push(s);
            continue;
        }
        const head = run[0];
        if (head && (head.section !== s.section || s.end - head.start + 1 > maxLines))
            flush();
        run.push(s);
    }
    flush();
    return out;
}
function toBlocks(stmts, lang, from, to) {
    // Leading gaps (comments, blank lines, section headers) belong to the next block.
    const blocks = stmts.map((s) => ({ start: s.start, end: s.end, kind: s.kind, name: s.name, section: s.section, defines: s.defines, lang }));
    for (let k = 0; k < blocks.length; k++)
        blocks[k].start = k === 0 ? from : blocks[k - 1].end + 1;
    if (blocks.length)
        blocks[blocks.length - 1].end = Math.max(blocks[blocks.length - 1].end, to);
    return blocks;
}
/* ---------------------------------------------------------------- outliners */
function outlineJs(lines, from, to, lang) {
    const sub = lines.slice(from, to + 1);
    const sc = scan(sub, lang === 'brace' ? BRACE_OPTS : JS_OPTS);
    const stmts = pack(mergeSmall(jsTree(sub, sc, 0, sub.length - 1, 0, null, lang, null, 0)));
    return shift(toBlocks(stmts, lang, 0, sub.length - 1), from);
}
function shift(blocks, by) {
    for (const b of blocks) {
        b.start += by;
        b.end += by;
    }
    return blocks;
}
function cssSelectorsOf(code) {
    const sel = code.split('{')[0] ?? '';
    return [...new Set([...sel.matchAll(/([.#])(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1] + m[2]))];
}
function outlineCss(lines, from, to) {
    const sub = lines.slice(from, to + 1);
    const sc = scan(sub, CSS_OPTS);
    const rules = [];
    let section = null;
    const walk = (a, b, depth) => {
        let i = a;
        while (i <= b) {
            const raw = sub[i];
            const sec = sectionAt(sub, i);
            if (sec) {
                section = sec.title;
                i += sec.span;
                continue;
            }
            const t = raw.trim();
            if (/^\/\*.*\*\/$/.test(t) && sc.d0[i] === depth) {
                const title = cleanTitle(t.replace(/^\/\*+|\*+\/$/g, ''));
                if (title && title.length <= 32)
                    section = title;
                i++;
                continue;
            }
            const c = sc.code[i].trim();
            if (!c || sc.d0[i] !== depth || c.startsWith('}')) {
                i++;
                continue;
            }
            let e = i;
            while (e < b && !(sc.d1[e] <= depth && (sc.code[e].includes('}') || sc.code[e].trim().endsWith(';'))))
                e++;
            const head = sub.slice(i, e + 1).join(' ');
            if (/^@(media|supports|layer|container)\b/.test(c) && e - i > 40) {
                walk(i + 1, e - 1, depth + 1);
                i = e + 1;
                continue;
            }
            if (/^@keyframes\s+([\w-]+)/.test(c)) {
                const n = c.match(/^@keyframes\s+([\w-]+)/)[1];
                rules.push({ start: i, end: e, kind: 'style', name: `动画 ${n}`, defines: [`@${n}`], container: false, section });
            }
            else
                rules.push({ start: i, end: e, kind: 'style', name: (head.split('{')[0] ?? '').trim().slice(0, 40), defines: cssSelectorsOf(head), container: false, section });
            i = e + 1;
        }
    };
    walk(0, sub.length - 1, 0);
    // Group rules: same section, ≤ 30 lines per group.
    const groups = [];
    let cur = [];
    const flush = () => {
        if (!cur.length)
            return;
        const defines = [...new Set(cur.flatMap((r) => r.defines))];
        const sec = cur[0].section;
        const first = cur[0].name.split(',')[0].trim();
        const name = cur.length === 1 ? cur[0].name : sec && groups.every((g) => g.section !== sec) ? sec : `${first} 等 ${cur.length} 条样式`;
        groups.push({ start: cur[0].start, end: cur[cur.length - 1].end, kind: 'style', name, defines, container: false, section: sec });
        cur = [];
    };
    for (const r of rules) {
        const head = cur[0];
        if (head && (head.section !== r.section || r.end - head.start + 1 > 45))
            flush();
        cur.push(r);
    }
    flush();
    return shift(toBlocks(groups, 'css', 0, sub.length - 1), from);
}
function outlinePy(lines, from, to) {
    const sub = lines.slice(from, to + 1);
    const sc = scan(sub, PY_OPTS);
    const indent = (l) => l.length - l.trimStart().length;
    const walk = (a, b, base, parent, level, sectionIn) => {
        const out = [];
        let section = sectionIn;
        let i = a;
        while (i <= b) {
            const raw = sub[i];
            const sec = sectionAt(sub, i);
            if (sec && indent(raw) === base) {
                section = sec.title;
                i += sec.span;
                continue;
            }
            const c = sc.code[i];
            if (!c.trim() || indent(raw) !== base || raw.trim().startsWith('#')) {
                i++;
                continue;
            }
            let e = i;
            // Decorators belong to the def below.
            let head = i;
            while (head <= b && sub[head].trim().startsWith('@'))
                head++;
            for (let j = Math.max(i, head) + 1; j <= b; j++) {
                const lj = sub[j];
                if (!sc.code[j].trim())
                    continue;
                if (indent(lj) <= base && !/^[)\]}]/.test(lj.trim()))
                    break;
                e = j;
            }
            const first = (sub[head] ?? raw).trim();
            let m;
            let st;
            const pre = parent ? `${parent}.` : '';
            if ((m = first.match(/^(?:async\s+)?def\s+(\w+)/)))
                st = { kind: 'function', name: `${pre}${m[1]}()`, defines: [m[1]], container: true };
            else if ((m = first.match(/^class\s+(\w+)/)))
                st = { kind: 'class', name: m[1], defines: [m[1]], container: true };
            else if (/^(?:import|from)\s/.test(first))
                st = { kind: 'imports', name: '导入', defines: [], container: false };
            else if ((m = first.match(/^(\w+)\s*(?::[^=]+)?=/)))
                st = { kind: 'variable', name: m[1], defines: [m[1]], container: false };
            else if (/^if\s+__name__\s*==/.test(first))
                st = { kind: 'script', name: '程序入口', defines: [], container: false };
            else
                st = { kind: 'script', name: first.slice(0, 28), defines: [], container: false };
            const s = { start: i, end: e, ...st, section };
            if (level < 2 && st.kind === 'class' && e - i > 80) {
                const bodyIndent = indent(sub.slice(head + 1, e + 1).find((l) => l.trim()) ?? '    ');
                const kids = walk(head + 1, e, bodyIndent, st.name, level + 1, section);
                if (kids.filter((k) => k.defines.length).length >= 3) {
                    kids[0].start = i;
                    kids[kids.length - 1].end = e;
                    out.push(...kids);
                    i = e + 1;
                    continue;
                }
            }
            out.push(s);
            i = e + 1;
        }
        return out;
    };
    return shift(toBlocks(pack(mergeSmall(walk(0, sub.length - 1, 0, null, 0, null))), 'py', 0, sub.length - 1), from);
}
function outlineMd(lines, from, to) {
    const out = [];
    let inFence = false;
    let cur = null;
    for (let i = from; i <= to; i++) {
        const l = lines[i];
        if (/^\s*(```|~~~)/.test(l))
            inFence = !inFence;
        const m = !inFence ? l.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/) : null;
        if (m || cur === null) {
            if (cur)
                out.push(cur);
            cur = { start: i, end: i, kind: 'doc', name: m ? m[2].slice(0, 40) : '开头', defines: [], container: false, section: null };
        }
        else
            cur.end = i;
    }
    if (cur)
        out.push(cur);
    return toBlocks(out, 'md', from, to);
}
function outlineConfig(lines, from, to, lang) {
    const out = [];
    let cur = null;
    const sc = lang === 'json' ? scan(lines.slice(from, to + 1), JS_OPTS) : null;
    for (let i = from; i <= to; i++) {
        const l = lines[i];
        let key = null;
        if (lang === 'json') {
            const m = sc.d0[i - from] === 1 ? l.match(/^\s*"([^"]+)"\s*:/) : null;
            key = m ? m[1] : null;
        }
        else if (lang === 'yaml') {
            const m = l.match(/^([\w.-][^:#]*?):(\s|$)/);
            key = m ? m[1].trim() : null;
        }
        else {
            const m = l.match(/^\s*\[\[?([^\]]+)\]\]?/) ?? l.match(/^([\w.-]+)\s*=/);
            key = m ? m[1].trim() : null;
        }
        if (key !== null || cur === null) {
            if (cur)
                out.push(cur);
            cur = { start: i, end: i, kind: 'config', name: key ?? '开头', defines: key ? [key] : [], container: false, section: null };
        }
        else
            cur.end = i;
    }
    if (cur)
        out.push(cur);
    return toBlocks(mergeSmall(out, 24), lang, from, to);
}
function outlineText(lines, from, to, lang) {
    const out = [];
    let i = from;
    while (i <= to) {
        let e = i;
        while (e < to && e - i < 49) {
            e++;
            if (!lines[e].trim() && e - i >= 15)
                break;
        }
        out.push({ start: i, end: e, kind: 'block', name: `第 ${i + 1}–${e + 1} 行`, defines: [], container: false, section: null });
        i = e + 1;
    }
    return toBlocks(out, lang, from, to);
}
const SEMANTIC_TAGS = new Set(['header', 'footer', 'main', 'nav', 'section', 'aside', 'article', 'form', 'dialog', 'canvas', 'svg', 'template', 'table', 'video', 'audio', 'iframe']);
function tagLabel(line) {
    const m = line.match(/^\s*<([a-zA-Z][\w-]*)([^>]*)>?/);
    if (!m)
        return null;
    const tag = m[1].toLowerCase();
    const attrs = m[2] ?? '';
    const id = attrs.match(/\bid\s*=\s*["']([^"']+)["']/)?.[1];
    const cls = attrs.match(/\bclass(?:Name)?\s*=\s*["']([^"']+)["']/)?.[1]?.split(/\s+/)[0];
    return `<${tag}${id ? '#' + id : ''}${!id && cls ? '.' + cls : ''}>`;
}
function outlineMarkup(lines, from, to) {
    const out = [];
    let section = null;
    let cur = null;
    let inHead = false;
    const push = () => {
        if (cur)
            out.push(cur);
        cur = null;
    };
    for (let i = from; i <= to; i++) {
        const l = lines[i];
        const t = l.trim();
        if (/^<head\b/i.test(t)) {
            push();
            inHead = true;
            cur = { start: i, end: i, kind: 'markup', name: '页面头部 <head>', defines: [], container: false, section };
            continue;
        }
        if (inHead) {
            cur.end = i;
            if (/<\/head>/i.test(t)) {
                inHead = false;
                push();
            }
            continue;
        }
        const com = t.match(/^<!--\s*(.+?)\s*-->$/);
        if (com) {
            const title = cleanTitle(com[1]);
            if (title && title.length <= 40) {
                push();
                section = title;
                cur = { start: i, end: i, kind: 'markup', name: title, defines: [], container: false, section };
                continue;
            }
        }
        const m = t.match(/^<([a-zA-Z][\w-]*)\b([^>]*)/);
        const split = m && (/\bid\s*=/.test(m[2] ?? '') || SEMANTIC_TAGS.has(m[1].toLowerCase())) && !/^<(html|body)\b/i.test(t);
        if (split && !(cur && cur.end === i - 1 && cur.name === section && cur.start === i - 1)) {
            push();
            cur = { start: i, end: i, kind: 'markup', name: tagLabel(l) ?? t.slice(0, 30), defines: [], container: false, section };
            continue;
        }
        if (split && cur) {
            // Directly after a comment header: the element names the block.
            cur.name = `${cur.name} ${tagLabel(l) ?? ''}`.trim();
            cur.end = i;
            continue;
        }
        if (!cur)
            cur = { start: i, end: i, kind: 'markup', name: tagLabel(l) ?? (t.slice(0, 30) || '页面结构'), defines: [], container: false, section };
        else
            cur.end = i;
        if (cur.end - cur.start > 80)
            push();
    }
    push();
    for (const s of out) {
        const text = lines.slice(s.start, s.end + 1).join('\n');
        s.defines = [...new Set([...text.matchAll(/\bid\s*=\s*["']([^"'${}]+)["']/g)].map((x) => '#' + x[1]))];
    }
    return toBlocks(pack(mergeSmall(out, 20), 50, 12), 'html', from, to);
}
function outlineHtml(lines) {
    const blocks = [];
    let i = 0;
    let markupStart = 0;
    const flushMarkup = (end) => {
        if (end >= markupStart)
            blocks.push(...outlineMarkup(lines, markupStart, end));
    };
    while (i < lines.length) {
        const l = lines[i];
        const open = l.match(/<(style|script)\b([^>]*)>/i);
        if (open && !/\bsrc\s*=/.test(open[2] ?? '')) {
            const tag = open[1].toLowerCase();
            const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
            const after = l.slice((open.index ?? 0) + open[0].length);
            if (closeRe.test(after)) {
                i++;
                continue;
            }
            let j = i + 1;
            while (j < lines.length && !closeRe.test(lines[j]))
                j++;
            if (j >= lines.length)
                j = lines.length - 1;
            flushMarkup(i - 1);
            const innerFrom = i + 1;
            const innerTo = j - 1;
            const typ = (open[2] ?? '').match(/\btype\s*=\s*["']([^"']+)/)?.[1] ?? '';
            let inner = [];
            if (innerTo >= innerFrom) {
                if (tag === 'style')
                    inner = outlineCss(lines, innerFrom, innerTo);
                else if (/json|importmap/.test(typ))
                    inner = outlineConfig(lines, innerFrom, innerTo, 'json');
                else if (/template|html|text\/x-/.test(typ))
                    inner = outlineMarkup(lines, innerFrom, innerTo);
                else
                    inner = outlineJs(lines, innerFrom, innerTo, 'js');
            }
            if (inner.length) {
                inner[0].start = i;
                inner[inner.length - 1].end = j;
                blocks.push(...inner);
            }
            else
                blocks.push({ start: i, end: j, kind: tag === 'style' ? 'style' : 'script', name: tag === 'style' ? '样式' : '脚本', section: null, defines: [], lang: tag === 'style' ? 'css' : 'js' });
            i = j + 1;
            markupStart = i;
            continue;
        }
        i++;
    }
    flushMarkup(lines.length - 1);
    return blocks;
}
/** Leaf blocks covering the whole file, in order. */
export function outlineFile(path, lines) {
    if (lines.length === 0)
        return [];
    const lang = langOf(path);
    const last = lines.length - 1;
    try {
        switch (lang) {
            case 'html':
                return outlineHtml(lines);
            case 'js':
            case 'brace':
                return outlineJs(lines, 0, last, lang);
            case 'css':
                return outlineCss(lines, 0, last);
            case 'py':
                return outlinePy(lines, 0, last);
            case 'md':
                return outlineMd(lines, 0, last);
            case 'json':
            case 'yaml':
            case 'toml':
                return outlineConfig(lines, 0, last, lang);
            default:
                return outlineText(lines, 0, last, lang);
        }
    }
    catch {
        return outlineText(lines, 0, last, lang);
    }
}
const SMALL_HUNK_CHANGED = 24;
const SMALL_HUNK_LINES = 40;
const MIN_UNIT_CHANGED = 3;
/** Splits one file's hunks into units that cover each hunk's lines in order. */
export function segmentFile(input) {
    const { file, hunks, content } = input;
    const blocks = content ? outlineFile(file, content) : [];
    const blockOfLine = new Int32Array(content ? content.length + 2 : 0).fill(-1);
    blocks.forEach((b, k) => {
        for (let n = b.start; n <= b.end && n < blockOfLine.length; n++)
            blockOfLine[n] = k;
    });
    const units = [];
    for (const h of hunks) {
        // New-file line (0-based) each hunk line belongs to; deletions take the next surviving line.
        const anchor = new Array(h.lines.length);
        let nextNew = h.newStart - 1;
        for (let k = h.lines.length - 1; k >= 0; k--) {
            const l = h.lines[k];
            if (l.newNo !== null)
                nextNew = l.newNo - 1;
            anchor[k] = l.newNo !== null ? l.newNo - 1 : nextNew;
        }
        const blockAt = (k) => (content ? (blockOfLine[Math.max(0, Math.min(anchor[k], blockOfLine.length - 1))] ?? -1) : -1);
        const changed = h.lines.filter((l) => l.kind !== 'ctx').length;
        let runs = [];
        if (changed <= SMALL_HUNK_CHANGED || h.lines.length <= SMALL_HUNK_LINES || blocks.length === 0) {
            runs = [{ from: 0, to: h.lines.length, block: mostChangedBlock(h, 0, h.lines.length, blockAt) }];
        }
        else {
            for (let k = 0; k < h.lines.length; k++) {
                const b = blockAt(k);
                const lastRun = runs[runs.length - 1];
                if (lastRun && lastRun.block === b)
                    lastRun.to = k + 1;
                else
                    runs.push({ from: k, to: k + 1, block: b });
            }
            // Fold runs with too few changed lines into a neighbour.
            const changedIn = (r) => {
                let n = 0;
                for (let k = r.from; k < r.to; k++)
                    if (h.lines[k].kind !== 'ctx')
                        n++;
                return n;
            };
            let merged = true;
            while (merged && runs.length > 1) {
                merged = false;
                for (let r = 0; r < runs.length; r++) {
                    if (changedIn(runs[r]) >= MIN_UNIT_CHANGED)
                        continue;
                    const prev = runs[r - 1];
                    const next = runs[r + 1];
                    const into = prev && (!next || changedIn(prev) <= changedIn(next) || changedIn(next) === 0) ? prev : next;
                    if (!into)
                        continue;
                    if (into === prev)
                        prev.to = runs[r].to;
                    else {
                        next.from = runs[r].from;
                        if (changedIn(next) === 0)
                            next.block = runs[r].block;
                    }
                    runs.splice(r, 1);
                    merged = true;
                    break;
                }
            }
        }
        h.unitIds = [];
        for (const r of runs) {
            const lines = h.lines.slice(r.from, r.to);
            const b = r.block >= 0 ? blocks[r.block] : undefined;
            const turnCounts = new Map();
            const srcCounts = new Map();
            for (const l of lines) {
                if (l.kind === 'ctx')
                    continue;
                if (l.turnId)
                    turnCounts.set(l.turnId, (turnCounts.get(l.turnId) ?? 0) + 1);
                if (l.source)
                    srcCounts.set(l.source, (srcCounts.get(l.source) ?? 0) + 1);
            }
            const newNos = lines.map((l) => l.newNo).filter((n) => n !== null);
            const added = lines.filter((l) => l.kind === 'add').length;
            const removed = lines.filter((l) => l.kind === 'del').length;
            const from = newNos.length ? Math.min(...newNos) : null;
            const to = newNos.length ? Math.max(...newNos) : null;
            const onlyDeletes = added === 0 && removed > 0;
            const unit = {
                id: input.nextId(),
                file,
                hunkId: h.id,
                kind: b?.kind ?? (onlyDeletes ? 'block' : 'block'),
                name: b ? b.name : onlyDeletes ? '删除的内容' : from !== null ? `第 ${from}–${to} 行` : '改动',
                section: b?.section ?? null,
                lineStart: r.from,
                lineEnd: r.to,
                newFrom: onlyDeletes ? null : from,
                newTo: onlyDeletes ? null : to,
                linesAdded: added,
                linesRemoved: removed,
                turnId: [...turnCounts.entries()].sort((a, c) => c[1] - a[1])[0]?.[0] ?? null,
                source: input.dominantSource(srcCounts),
                defines: b ? b.defines : [],
                explain: null,
            };
            if (!content)
                unit.name = onlyDeletes ? '删除的内容' : unit.name;
            units.push(unit);
            h.unitIds.push(unit.id);
        }
    }
    disambiguate(units);
    return units;
}
function mostChangedBlock(h, from, to, blockAt) {
    const counts = new Map();
    for (let k = from; k < to; k++)
        if (h.lines[k].kind !== 'ctx')
            counts.set(blockAt(k), (counts.get(blockAt(k)) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1;
}
/** Same name twice in one file: append the line number so names stay unique. */
function disambiguate(units) {
    const seen = new Map();
    for (const u of units)
        seen.set(u.name, (seen.get(u.name) ?? 0) + 1);
    for (const u of units)
        if ((seen.get(u.name) ?? 0) > 1 && u.newFrom !== null)
            u.name = `${u.name} @${u.newFrom}`;
}
function unitText(u, contents) {
    const c = contents.get(u.file);
    if (!c || u.newFrom === null || u.newTo === null)
        return [];
    return c.slice(u.newFrom - 1, u.newTo);
}
function factsOf(u, text) {
    const lang = langOf(u.file);
    const f = { idents: new Map(), classesUsed: new Set(), idsQueried: new Set(), classesQueried: new Set(), handlers: new Set(), refs: [], importedNames: new Map() };
    const raw = text.join('\n');
    const isScript = u.kind !== 'style' && u.kind !== 'markup' && u.kind !== 'doc' && u.kind !== 'config';
    if (isScript && (lang === 'js' || lang === 'html' || lang === 'brace' || lang === 'py')) {
        const sc = scan(text, lang === 'py' ? PY_OPTS : lang === 'brace' ? BRACE_OPTS : JS_OPTS);
        for (const line of sc.code) {
            for (const m of line.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(\s*\()?/g)) {
                const e = f.idents.get(m[1]) ?? { calls: 0, uses: 0 };
                if (m[2])
                    e.calls++;
                else
                    e.uses++;
                f.idents.set(m[1], e);
            }
            // Method calls: obj.name( — counted as calls of `name`.
            for (const m of line.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
                const e = f.idents.get('.' + m[1]) ?? { calls: 0, uses: 0 };
                e.calls++;
                f.idents.set('.' + m[1], e);
            }
        }
        for (const m of raw.matchAll(/getElementById\(\s*['"`]([\w-]+)['"`]/g))
            f.idsQueried.add(m[1]);
        for (const m of raw.matchAll(/querySelector(?:All)?\(\s*['"`]([^'"`]+)['"`]/g)) {
            for (const s of m[1].matchAll(/#([\w-]+)/g))
                f.idsQueried.add(s[1]);
            for (const s of m[1].matchAll(/\.([A-Za-z_][\w-]*)/g))
                f.classesQueried.add(s[1]);
        }
        for (const m of raw.matchAll(/\$\(\s*['"`]#([\w-]+)['"`]\s*\)/g))
            f.idsQueried.add(m[1]);
        for (const m of raw.matchAll(/classList\.(?:add|remove|toggle|contains|replace)\(([^)]*)\)/g))
            for (const s of m[1].matchAll(/['"`]([A-Za-z_][\w-]*)['"`]/g))
                f.classesUsed.add(s[1]);
        for (const m of raw.matchAll(/className\s*[+]?=\s*['"`]([^'"`]+)['"`]/g))
            for (const c of m[1].split(/\s+/))
                if (/^[A-Za-z_][\w-]*$/.test(c))
                    f.classesUsed.add(c);
        // Imports.
        for (const m of raw.matchAll(/import\s+(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:\*\s+as\s+([\w$]+))?\s*from\s*['"]([^'"]+)['"]/g)) {
            f.refs.push({ path: m[4], how: 'imports' });
            for (const n of (m[2] ?? '').split(',')) {
                const [orig, alias] = n.split(/\s+as\s+/).map((x) => x.trim());
                if (orig && /^[\w$]+$/.test(orig))
                    f.importedNames.set(alias || orig, `${m[4]}::${orig}`);
            }
            if (m[1])
                f.importedNames.set(m[1], `${m[4]}::default`);
        }
        for (const m of raw.matchAll(/(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g))
            f.refs.push({ path: m[1], how: 'imports' });
        for (const m of raw.matchAll(/(?:fetch|new\s+Worker|new\s+Audio|loadScript)\(\s*['"`]([^'"`$]+)['"`]/g))
            f.refs.push({ path: m[1], how: 'imports' });
        for (const m of raw.matchAll(/(?:location\.href|window\.open)\s*(?:=|\()\s*['"`]([^'"`$]+)['"`]/g))
            f.refs.push({ path: m[1], how: 'links' });
        if (lang === 'py')
            for (const m of raw.matchAll(/^\s*from\s+(\.+[\w.]*)\s+import/gm))
                f.refs.push({ path: m[1], how: 'imports' });
    }
    // Markup in HTML and in JS template strings / JSX.
    for (const m of raw.matchAll(/\bclass(?:Name)?\s*=\s*["'{`]([^"'`}]+)["'`}]/g))
        for (const c of m[1].split(/\s+/))
            if (/^[A-Za-z_][\w-]*$/.test(c))
                f.classesUsed.add(c);
    for (const m of raw.matchAll(/\bon\w+\s*=\s*["']\s*([A-Za-z_$][\w$]*)\s*\(/g))
        f.handlers.add(m[1]);
    for (const m of raw.matchAll(/<(?:script|img|iframe|audio|video|source)\b[^>]*\bsrc\s*=\s*["']([^"'$]+)["']/g))
        f.refs.push({ path: m[1], how: 'imports' });
    for (const m of raw.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"'$]+)["']/g))
        f.refs.push({ path: m[1], how: 'imports' });
    for (const m of raw.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#$][^"'$]*)["']/g))
        f.refs.push({ path: m[1], how: 'links' });
    for (const m of raw.matchAll(/\bhref\s*[:=]\s*['"`]([\w./-]+\.html?)['"`]/g))
        f.refs.push({ path: m[1], how: 'links' });
    if (u.kind === 'style' || langOf(u.file) === 'css')
        for (const m of raw.matchAll(/@import\s+(?:url\()?['"]?([^'")\s]+)/g))
            f.refs.push({ path: m[1], how: 'imports' });
    if (lang === 'md')
        for (const m of raw.matchAll(/\]\(([^)#\s]+)\)/g))
            f.refs.push({ path: m[1], how: 'links' });
    return f;
}
function resolveRef(fromFile, ref, files) {
    if (/^(?:[a-z]+:)?\/\//i.test(ref) || ref.startsWith('data:') || ref.startsWith('mailto:'))
        return null;
    const clean = ref.split(/[?#]/)[0];
    if (!clean)
        return null;
    const base = dirname(fromFile) === '.' ? '' : dirname(fromFile);
    const cands = [];
    if (clean.startsWith('.')) {
        if (/^\.+[\w.]*$/.test(clean) && !clean.includes('/')) {
            // Python relative import: .mod / ..pkg.mod
            const dots = clean.match(/^\.+/)[0].length;
            let dir = base;
            for (let k = 1; k < dots; k++)
                dir = posix.dirname(dir) === '.' ? '' : posix.dirname(dir);
            const mod = clean.slice(dots).replace(/\./g, '/');
            cands.push(posix.join(dir, mod + '.py'), posix.join(dir, mod, '__init__.py'));
        }
        const p = posix.normalize(posix.join(base, clean));
        cands.push(p);
    }
    else if (clean.startsWith('/'))
        cands.push(clean.slice(1));
    else
        cands.push(posix.normalize(posix.join(base, clean)), clean);
    for (const c of [...cands])
        for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.css', '/index.ts', '/index.js', '.py'])
            cands.push(c + ext);
    for (const c of cands)
        if (files.has(c))
            return c;
    return null;
}
/** Rule links: calls/uses inside a file (and through imports), styles, element lookups, file references. */
export function findLinks(input) {
    const files = new Set(input.files);
    const byFile = new Map();
    for (const u of input.units)
        byFile.set(u.file, [...(byFile.get(u.file) ?? []), u]);
    const facts = new Map();
    for (const u of input.units)
        facts.set(u.id, factsOf(u, unitText(u, input.contents)));
    const acc = new Map();
    const add = (from, to, kind, name, w) => {
        if (from.type === to.type && from.id === to.id)
            return;
        const key = `${from.type}:${from.id}|${to.type}:${to.id}|${kind}`;
        const e = acc.get(key) ?? { from, to, kind, names: [], weight: 0 };
        if (!e.names.includes(name))
            e.names.push(name);
        e.weight += w;
        acc.set(key, e);
    };
    const unitRef = (u) => ({ type: 'unit', id: u.id });
    for (const [file, units] of byFile) {
        // Symbol tables for this file.
        const defs = new Map();
        const cssDefs = new Map();
        const idDefs = new Map();
        for (const u of units) {
            for (const d of u.defines) {
                if (d.startsWith('#') && u.kind === 'markup')
                    idDefs.set(d.slice(1), [...(idDefs.get(d.slice(1)) ?? []), u]);
                else if (d.startsWith('.') || d.startsWith('#') || d.startsWith('@'))
                    cssDefs.set(d, [...(cssDefs.get(d) ?? []), u]);
                else
                    defs.set(d, [...(defs.get(d) ?? []), u]);
            }
        }
        const kindOfDef = (u) => u.kind;
        for (const u of units) {
            const f = facts.get(u.id);
            for (const [name, cnt] of f.idents) {
                const bare = name.startsWith('.') ? name.slice(1) : name;
                const targets = defs.get(bare);
                if (!targets || targets.length > 2)
                    continue;
                if (name.startsWith('.') && !targets.every((t) => t.name.includes('.')))
                    continue; // obj.x( only links to methods
                for (const t of targets) {
                    if (t.id === u.id)
                        continue;
                    const fnLike = kindOfDef(t) === 'function' || kindOfDef(t) === 'class';
                    if (cnt.calls > 0 && fnLike)
                        add(unitRef(u), unitRef(t), 'calls', `${bare}()`, cnt.calls);
                    else if (!name.startsWith('.') && bare.length >= 3 && (cnt.uses > 0 || cnt.calls > 0))
                        add(unitRef(u), unitRef(t), fnLike ? 'calls' : 'uses', fnLike ? `${bare}()` : bare, cnt.uses + cnt.calls);
                }
            }
            for (const h of f.handlers)
                for (const t of defs.get(h) ?? [])
                    if (t.id !== u.id)
                        add(unitRef(u), unitRef(t), 'calls', `${h}()`, 1);
            for (const id of f.idsQueried)
                for (const t of idDefs.get(id) ?? [])
                    if (t.id !== u.id)
                        add(unitRef(u), unitRef(t), 'queries', `#${id}`, 1);
            for (const c of f.classesQueried)
                for (const t of units)
                    if (t.id !== u.id && t.kind === 'markup' && facts.get(t.id).classesUsed.has(c))
                        add(unitRef(u), unitRef(t), 'queries', `.${c}`, 1);
            // Styles: CSS rules in this file apply to classes/ids used here.
            if (u.kind !== 'style') {
                for (const c of f.classesUsed)
                    for (const t of cssDefs.get('.' + c) ?? [])
                        add(unitRef(t), unitRef(u), 'styles', `.${c}`, 1);
                for (const d of u.defines)
                    if (d.startsWith('#'))
                        for (const t of cssDefs.get(d) ?? [])
                            add(unitRef(t), unitRef(u), 'styles', d, 1);
                for (const id of f.idsQueried)
                    for (const t of cssDefs.get('#' + id) ?? [])
                        if (u.kind === 'markup')
                            add(unitRef(t), unitRef(u), 'styles', `#${id}`, 1);
            }
            // File references.
            for (const r of f.refs) {
                const target = resolveRef(file, r.path, files);
                if (target && target !== file)
                    add(unitRef(u), { type: 'file', id: target }, 'imports', r.how === 'links' ? `链接到 ${posix.basename(target)}` : `引入 ${posix.basename(target)}`, 1);
            }
            // Imported names used here → units that define them in the target file.
            for (const [local, spec] of f.importedNames) {
                const [ref, orig] = spec.split('::');
                const target = resolveRef(file, ref, files);
                if (!target)
                    continue;
                const cnt = f.idents.get(local);
                if (!cnt)
                    continue;
                for (const t of byFile.get(target) ?? []) {
                    if (!t.defines.includes(orig))
                        continue;
                    const fnLike = t.kind === 'function' || t.kind === 'class';
                    add(unitRef(u), unitRef(t), fnLike && cnt.calls ? 'calls' : 'uses', fnLike ? `${orig}()` : orig, cnt.calls + cnt.uses);
                }
            }
        }
    }
    // CSS files linked from HTML: classes used in the HTML get styled by rules in the CSS file.
    for (const e of [...acc.values()]) {
        if (e.kind !== 'imports' || e.to.type !== 'file' || langOf(e.to.id) !== 'css')
            continue;
        const fromUnit = input.units.find((u) => u.id === e.from.id);
        if (!fromUnit)
            continue;
        const cssUnits = byFile.get(e.to.id) ?? [];
        for (const u of byFile.get(fromUnit.file) ?? []) {
            const f = facts.get(u.id);
            for (const c of f.classesUsed)
                for (const t of cssUnits)
                    if (t.defines.includes('.' + c))
                        add(unitRef(t), unitRef(u), 'styles', `.${c}`, 1);
        }
    }
    const LABEL = {
        calls: (n) => `调用 ${list(n)}`,
        uses: (n) => `使用 ${list(n)}`,
        styles: (n) => `样式 ${list(n)}`,
        queries: (n) => `获取 ${list(n)}`,
        imports: (n) => list(n),
        related: (n) => list(n),
    };
    // Keep the network readable: at most 12 outgoing links per unit, strongest first.
    const out = [...acc.values()].sort((a, b) => b.weight - a.weight);
    const perFrom = new Map();
    const links = [];
    for (const e of out) {
        const k = `${e.from.type}:${e.from.id}`;
        const n = perFrom.get(k) ?? 0;
        if (n >= 12)
            continue;
        perFrom.set(k, n + 1);
        links.push({ id: '', from: e.from, to: e.to, kind: e.kind, label: LABEL[e.kind](e.names), weight: e.weight, by: 'rule' });
    }
    links.sort((a, b) => (a.from.id < b.from.id ? -1 : a.from.id > b.from.id ? 1 : 0));
    links.forEach((l, i) => (l.id = `l${i + 1}`));
    return links;
}
function list(names) {
    return names.length <= 2 ? names.join('、') : `${names.slice(0, 2).join('、')} 等 ${names.length} 处`;
}
/** Re-exported for tests. */
export const _internal = { scan, JS_OPTS, sectionAt, classifyJs };
