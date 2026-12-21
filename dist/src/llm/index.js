import { judgeClaim } from '../evidence.js';
import { buildBatchPrompt, BATCH_SCHEMA, explainKey, loadExplain, planBatches, saveExplain, unitCode, validateBatch } from './explain.js';
import { buildPrompt, ENRICH_SCHEMA, validateOutput } from './prompt.js';
import { allProviders } from './providers.js';
import { createRunner } from './runner.js';
export async function detectProviders(config) {
    const out = [];
    for (const p of allProviders(config)) {
        const a = await p.available();
        out.push({ name: p.name, available: a.ok, detail: a.detail });
    }
    return out;
}
/**
 * Adds model-written explanations to a rule-built story, in place:
 * 1. every unit gets what / why / notice (batched, cached per unit),
 * 2. one synthesis pass: headline, group titles, requirement coverage,
 *    claims, risks, a reading tour and insights.
 * `onUpdate` fires after each batch so a live page can fill in as results
 * arrive. Failures never break the review: whatever came back is kept and
 * story.llm says what failed.
 */
export async function enrichStory(story, config, log, onUpdate = () => { }) {
    if (story.units.length === 0 && story.turns.length === 0) {
        story.llm = { status: 'off', provider: null, model: null, error: '没有可分析的内容', progress: null };
        return;
    }
    const runner = await createRunner(config, log);
    if ('error' in runner) {
        story.llm = { status: 'error', provider: config.llm.provider, model: null, error: runner.error, progress: null };
        return;
    }
    // 1. Units: fill from cache, batch the rest.
    const hunkById = new Map(story.hunks.map((h) => [h.id, h]));
    const pending = [];
    let fromCache = 0;
    for (const u of story.units) {
        const { text, modified } = unitCode(u, hunkById.get(u.hunkId));
        if (!text.trim())
            continue;
        const key = explainKey(u, text);
        const hit = loadExplain(key);
        if (hit) {
            u.explain = hit;
            fromCache++;
        }
        else
            pending.push({ unit: u, code: text, modified, key });
    }
    const batches = planBatches(pending);
    const total = batches.length + 1;
    let done = 0;
    const errors = [];
    let anyFresh = false;
    story.llm = { status: 'running', provider: runner.providers.join(' → '), model: config.llm.model, error: null, progress: { done, total } };
    if (fromCache)
        log(`${fromCache} 个构件的解读来自缓存`);
    if (batches.length)
        log(`解读 ${pending.length} 个构件，分 ${batches.length} 批（同时最多 ${config.llm.concurrency} 批）`);
    onUpdate();
    const fileFacts = new Map(story.files.map((f) => [f.path, { status: f.status, linesAdded: f.linesAdded, linesRemoved: f.linesRemoved, units: f.unitIds.length }]));
    const wantFiles = new Set(story.files.filter((f) => !f.explain).map((f) => f.path));
    const unitById = new Map(story.units.map((u) => [u.id, u]));
    const llmLinks = [];
    await Promise.all(batches.map(async (b, i) => {
        const ids = new Set(b.units.map((p) => p.unit.id));
        const turnIds = [...new Set(b.units.map((p) => p.unit.turnId).filter((t) => !!t))];
        const requests = story.turns.filter((t) => turnIds.includes(t.id)).slice(0, 4).map((t) => ({ turnId: t.id, text: t.prompt.slice(0, 700) }));
        const ruleLinks = story.links
            .filter((l) => l.from.type === 'unit' && l.to.type === 'unit' && ids.has(l.from.id) && ids.has(l.to.id))
            .map((l) => `${l.from.id} → ${l.to.id}：${l.label}`);
        const want = new Set(b.files.filter((f) => wantFiles.has(f)));
        for (const f of want)
            wantFiles.delete(f);
        const prompt = buildBatchPrompt(b, { repo: story.repo.name, lang: config.lang, requests, fileFacts, ruleLinks, wantFiles: want });
        try {
            const r = await runner.run(prompt, BATCH_SCHEMA, `构件解读 ${i + 1}/${batches.length}`);
            if (!r.cached)
                anyFresh = true;
            const out = validateBatch(r.data, b);
            for (const p of b.units) {
                const e = out.units.get(p.unit.id);
                if (!e)
                    continue;
                p.unit.explain = e;
                saveExplain(p.key, e);
            }
            for (const [path, fe] of out.files) {
                const f = story.files.find((x) => x.path === path);
                if (f)
                    f.explain = fe;
            }
            for (const l of out.links) {
                if (!unitById.has(l.from) || !unitById.has(l.to))
                    continue;
                llmLinks.push({ id: '', from: { type: 'unit', id: l.from }, to: { type: 'unit', id: l.to }, kind: 'related', label: l.relation, weight: 1, by: 'llm' });
            }
            mergeLinks(story, llmLinks.splice(0));
        }
        catch (e) {
            errors.push(`第 ${i + 1} 批：${e.message}`);
            for (const f of want)
                wantFiles.add(f);
        }
        finally {
            done++;
            story.llm.progress = { done, total };
            onUpdate();
        }
    }));
    // 2. Synthesis over the explained units.
    try {
        const r = await runner.run(buildPrompt(story, config.lang), ENRICH_SCHEMA, '整体解读');
        if (!r.cached)
            anyFresh = true;
        applyEnrichment(story, validateOutput(r.data, story));
    }
    catch (e) {
        errors.push(`整体解读：${e.message}`);
    }
    done++;
    const info = runner.last();
    const explained = story.units.filter((u) => u.explain).length;
    story.llm = {
        status: errors.length === 0 ? (anyFresh ? 'ok' : 'cached') : explained > 0 || story.headline.by === 'llm' ? 'partial' : 'error',
        provider: info.provider ?? runner.providers.join(' → '),
        model: info.model,
        error: errors.length ? errors.join('；') : null,
        progress: { done, total },
    };
    onUpdate();
}
function mergeLinks(story, add) {
    const seen = new Set(story.links.map((l) => `${l.from.id}|${l.to.id}`));
    for (const l of add) {
        const k = `${l.from.id}|${l.to.id}`;
        if (seen.has(k) || seen.has(`${l.to.id}|${l.from.id}`))
            continue;
        seen.add(k);
        story.links.push(l);
    }
    story.links.forEach((l, i) => (l.id = `l${i + 1}`));
}
export function applyEnrichment(story, out) {
    if (out.headline)
        story.headline = { text: out.headline, by: 'llm' };
    for (const g of out.groups) {
        const target = story.groups.find((x) => x.id === g.id);
        if (!target)
            continue;
        target.title = g.title;
        if (g.explanation)
            target.explanation = g.explanation;
        target.by = 'llm';
    }
    if (out.requirements.length) {
        // Semantic requirements replace the per-turn rule entries for the turns they cover.
        const covered = new Set(out.requirements.map((r) => r.turnId));
        const fresh = story.requirements.filter((r) => r.by === 'rule' && !covered.has(r.turnId));
        const llmReqs = out.requirements.map((r) => ({ id: '', turnId: r.turnId, text: r.text, status: r.status, groupIds: r.groupIds, unitIds: r.unitIds, note: r.note || null, by: 'llm' }));
        const order = new Map(story.turns.map((t, i) => [t.id, i]));
        story.requirements = [...fresh, ...llmReqs].sort((a, b) => (order.get(a.turnId) ?? 0) - (order.get(b.turnId) ?? 0));
        story.requirements.forEach((r, i) => (r.id = `r${i + 1}`));
    }
    for (const c of out.claims) {
        if (story.claims.some((x) => x.turnId === c.turnId && (x.kind === c.kind || x.text === c.text)))
            continue;
        const ev = story.evidence.filter((e) => e.turnId === c.turnId);
        const claim = judgeClaim(`c${story.claims.length + 1}`, c.turnId, c, ev, 'llm');
        story.claims.push(claim);
        const g = story.groups.find((x) => x.turnId === c.turnId);
        if (g)
            g.claimIds.push(claim.id);
    }
    story.summary.claims = {
        verified: story.claims.filter((c) => c.verdict === 'verified').length,
        unverified: story.claims.filter((c) => c.verdict === 'unverified').length,
        contradicted: story.claims.filter((c) => c.verdict === 'contradicted').length,
        na: story.claims.filter((c) => c.verdict === 'na').length,
    };
    story.risks = story.risks.filter((r) => r.by !== 'llm');
    for (const r of out.risks) {
        story.risks.push({ id: `k${story.risks.length + 1}`, level: r.level, kind: 'review', title: r.title, detail: r.detail, refs: { groupIds: r.groupIds, unitIds: r.unitIds }, by: 'llm' });
    }
    const order = { high: 0, medium: 1, low: 2 };
    story.risks.sort((a, b) => order[a.level] - order[b.level]);
    const unitFile = new Map(story.units.map((u) => [u.id, u.file]));
    story.tour = out.tour.map((t) => ({ unitId: t.unitId, file: unitFile.get(t.unitId) ?? null, title: t.title, narration: t.narration }));
    story.insights = out.insights.map((x, i) => ({
        id: `n${i + 1}`,
        title: x.title,
        detail: x.detail,
        unitIds: x.unitIds,
        files: [...new Set(x.unitIds.map((id) => unitFile.get(id)).filter((f) => !!f))],
        by: 'llm',
    }));
}
