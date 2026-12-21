import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT, envVar } from './product.js';
export const DEFAULT_CONFIG = {
    agents: {
        'claude-code': { command: 'claude', configDirs: ['~/.claude'] },
        agy: { command: 'agy' },
        codex: { command: 'codex' },
        gemini: { command: 'gemini' },
        qwen: { command: 'qwen' },
    },
    llm: { enabled: true, provider: 'auto', model: null, baseUrl: null, timeoutSeconds: 300, concurrency: 4 },
    observer: { llm: false, days: 14, backfillTurns: 6, backfillOutlines: 3, port: null },
    lang: 'zh',
};
export function homeDataDir() {
    return envVar('HOME') ?? join(homedir(), PRODUCT.homeDir);
}
export function configPath() {
    return envVar('CONFIG') ?? join(homeDataDir(), 'config.json');
}
export function expandHome(p) {
    if (p === '~')
        return homedir();
    if (p.startsWith('~/') || p.startsWith('~\\'))
        return join(homedir(), p.slice(2));
    return resolve(p);
}
/** Loads ~/.<product>/config.json merged over defaults, then env overrides. */
export function loadConfig() {
    const path = configPath();
    let user = {};
    const exists = existsSync(path);
    if (exists) {
        try {
            user = JSON.parse(readFileSync(path, 'utf8'));
        }
        catch (e) {
            throw new Error(`配置文件不是合法 JSON：${path}\n${e.message}`);
        }
    }
    const cc = { ...DEFAULT_CONFIG.agents['claude-code'], ...(user.agents?.['claude-code'] ?? {}) };
    const config = {
        agents: {
            'claude-code': cc,
            agy: { ...DEFAULT_CONFIG.agents.agy, ...(user.agents?.agy ?? {}) },
            codex: { ...DEFAULT_CONFIG.agents.codex, ...(user.agents?.codex ?? {}) },
            gemini: { ...DEFAULT_CONFIG.agents.gemini, ...(user.agents?.gemini ?? {}) },
            qwen: { ...DEFAULT_CONFIG.agents.qwen, ...(user.agents?.qwen ?? {}) },
        },
        llm: { ...DEFAULT_CONFIG.llm, ...(user.llm ?? {}) },
        observer: { ...DEFAULT_CONFIG.observer, ...(user.observer ?? {}) },
        lang: user.lang === 'en' ? 'en' : 'zh',
    };
    const envProvider = envVar('LLM');
    if (envProvider)
        config.llm.provider = envProvider;
    const envModel = envVar('LLM_MODEL');
    if (envModel)
        config.llm.model = envModel;
    return { config, path, exists };
}
/** Merges a patch into the user's config file (creating it from defaults) and returns the new file content. */
export function updateConfigFile(patch, path = configPath()) {
    let user = {};
    if (existsSync(path))
        user = JSON.parse(readFileSync(path, 'utf8'));
    else
        user = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    patch(user);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(user, null, 2) + '\n');
    return user;
}
export function writeDefaultConfig(path = configPath()) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
}
/**
 * Claude Code transcript roots: CLAUDE_CONFIG_DIR (if set) plus configured dirs.
 * Returns existing `<dir>/projects` folders, de-duplicated.
 */
export function claudeProjectRoots(config, extraDirs = []) {
    const dirs = [...extraDirs, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []), ...config.agents['claude-code'].configDirs];
    const out = [];
    for (const d of dirs) {
        const abs = expandHome(d);
        const projects = /[\\/]projects$/.test(abs) ? abs : join(abs, 'projects');
        if (existsSync(projects) && !out.includes(projects))
            out.push(projects);
    }
    return out;
}
