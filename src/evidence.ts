/**
 * Evidence = commands the agent ran, classified (test / build / lint ...).
 * Claims = sentences in the agent's closing summary that assert something
 * checkable ("tests pass"), judged against that evidence.
 */
import type { Claim, ClaimKind, Evidence, EvidenceKind } from './types.ts';

const KIND_PATTERNS: [EvidenceKind, RegExp][] = [
  ['test', /\b(pytest|jest|vitest|mocha|ava|karma|rspec|phpunit|ctest|unittest|tox|nox|playwright test|cypress run|go test|cargo test|cargo nextest|swift test|dotnet test|mvn\b[^|;&]*\btest|gradlew?\b[^|;&]*\btest|(npm|pnpm|yarn|bun)( run)? test\w*|node --test|deno test|make (test|check)|bazel test|xcodebuild[^|;&]*\btest)\b/i],
  ['typecheck', /\b(tsc|tsgo|vue-tsc|mypy|pyright|basedpyright|flow check|go vet|(npm|pnpm|yarn|bun)( run)? (typecheck|type-check|tsc))\b/i],
  ['lint', /\b(eslint|biome (check|lint)|ruff( check)?|flake8|pylint|golangci-lint|staticcheck|clippy|stylelint|prettier --check|swiftlint|rubocop|(npm|pnpm|yarn|bun)( run)? lint\w*)\b/i],
  ['build', /\b((npm|pnpm|yarn|bun)( run)? build\w*|cargo (build|check)|go build|make\b(?! (test|check))|cmake --build|ninja|gradlew?\b[^|;&]*\b(build|assemble)|mvn\b[^|;&]*\b(package|install|compile)|vite build|webpack|next build|xcodebuild|swift build|dotnet build|bazel build)\b/i],
  ['git', /^\s*git\b/],
];

export function classifyCommand(command: string): EvidenceKind {
  for (const [kind, re] of KIND_PATTERNS) if (re.test(command)) return kind;
  return /^\s*(ls|cat|head|tail|grep|rg|find|pwd|echo|wc|sed -n|which|cd)\b/.test(command) ? 'other' : 'run';
}

export function outputTail(output: string, failed: boolean): string {
  const lines = output.replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '');
  const tail = lines.slice(failed ? -20 : -12).join('\n');
  return tail.length > 2000 ? '…' + tail.slice(-2000) : tail;
}

const CLAIM_PATTERNS: [ClaimKind, RegExp][] = [
  ['test', /((测试|单测|单元测试|用例|tests?|specs?)[^。！!\n]{0,24}(全部|都|均)?(通过|跑通|成功|pass(ed|es|ing)?|green|succeed\w*)|(all|全部|所有)\s*\d*\s*(tests?|测试|用例)[^。！!\n]{0,16}(pass\w*|通过)|\b\d+\s*(tests?\s*)?(passed|passing)\b)/i],
  ['typecheck', /((类型检查|类型校验|type ?check\w*|tsc|mypy|pyright)[^。！!\n]{0,20}(通过|无错|没有错误|clean|pass\w*|no errors?|succeed\w*)|(no|没有|无)\s*(type|类型)\s*(errors?|错误))/i],
  ['lint', /((lint\w*|eslint|ruff|代码检查|静态检查)[^。！!\n]{0,20}(通过|无|没有|clean|pass\w*|no (errors|warnings|issues)))/i],
  ['build', /((构建|编译|打包|build\w*|compil\w*)[^。！!\n]{0,20}(通过|成功|没有错误|无错误|succeed\w*|pass\w*|works|clean|ok\b))/i],
];

const NEGATION = /(没有?(运行|跑|执行)|未(运行|执行)|无法(运行|执行)|还没|尚未|待(运行|验证)|didn'?t run|did not run|not (been )?(run|ran|executed)|couldn'?t|could not|unable to|haven'?t|skipp?ed)/i;

/** Splits a reply into sentence-ish units. */
function sentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[。！？!?])\s*|(?<=\.)\s+(?=[A-Z])/)
    .map((s) => s.replace(/^[\s>*\-#\d.、)]+/, '').trim())
    .filter((s) => s.length >= 4 && s.length <= 400);
}

export function extractClaims(turnId: string, reply: string | null): { text: string; kind: ClaimKind }[] {
  if (!reply) return [];
  const seen = new Set<ClaimKind>();
  const out: { text: string; kind: ClaimKind }[] = [];
  for (const s of sentences(reply)) {
    if (NEGATION.test(s)) continue;
    for (const [kind, re] of CLAIM_PATTERNS) {
      if (!seen.has(kind) && re.test(s)) {
        seen.add(kind);
        out.push({ text: s, kind });
        break;
      }
    }
  }
  void turnId;
  return out;
}

const EVIDENCE_FOR: Record<ClaimKind, EvidenceKind[]> = {
  test: ['test'],
  typecheck: ['typecheck', 'build'],
  lint: ['lint'],
  build: ['build', 'typecheck'],
  behavior: [],
  other: [],
};

/** Judges a claim against the commands of its turn. */
export function judgeClaim(
  id: string,
  turnId: string,
  claim: { text: string; kind: ClaimKind },
  turnEvidence: Evidence[],
  by: 'rule' | 'llm',
): Claim {
  const kinds = EVIDENCE_FOR[claim.kind];
  const relevant = turnEvidence.filter((e) => kinds.includes(e.kind));
  const base = { id, turnId, text: claim.text, kind: claim.kind, by };
  if (kinds.length === 0) {
    return { ...base, verdict: 'na', reason: '这类说法无法用命令记录自动核验，需要人工判断', evidenceIds: [] };
  }
  if (relevant.length === 0) {
    return { ...base, verdict: 'unverified', reason: `本轮没有找到对应的${KIND_ZH[claim.kind]}命令记录`, evidenceIds: [] };
  }
  const last = relevant[relevant.length - 1]!;
  const ids = relevant.map((e) => e.id);
  if (last.ok === false) {
    return { ...base, verdict: 'contradicted', reason: `最近一次运行 \`${short(last.command)}\` 失败了`, evidenceIds: ids };
  }
  if (last.ok === null) {
    return { ...base, verdict: 'unverified', reason: `最近一次运行 \`${short(last.command)}\` 被中断或结果未知`, evidenceIds: ids };
  }
  if (!last.afterLastEdit) {
    return { ...base, verdict: 'unverified', reason: `\`${short(last.command)}\` 成功，但之后又有代码修改，没有再验证`, evidenceIds: ids };
  }
  return { ...base, verdict: 'verified', reason: `最后一次修改之后运行 \`${short(last.command)}\`，成功`, evidenceIds: ids };
}

const KIND_ZH: Record<ClaimKind, string> = {
  test: '测试',
  typecheck: '类型检查',
  lint: 'lint',
  build: '构建',
  behavior: '运行',
  other: '',
};

function short(cmd: string): string {
  const one = cmd.split('\n')[0] ?? '';
  return one.length > 80 ? one.slice(0, 79) + '…' : one;
}
