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
export const DOMAIN_LABEL = {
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
