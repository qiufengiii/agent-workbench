const GITHUB_PR_URL_RE =
  /https?:\/\/((?:www\.)?github\.com)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]>]*)?/i;

const GITLAB_DASH_MR_URL_RE =
  /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/merge_requests\/(\d+)(?:[/?#][^\s)\]>]*)?/i;

const GITLAB_CLASSIC_MR_URL_RE =
  /https?:\/\/((?:www\.)?gitlab\.com)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/merge_requests\/(\d+)(?:[/?#][^\s)\]>]*)?/i;

const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const GITLAB_SHORTHAND_RE = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)!(\d+)$/;

export const GENERIC_REVIEW_CORE_RULES = Object.freeze([
  Object.freeze({
    id: 1,
    key: "preflight_and_freeze",
    title: "Preflight Check & Commit Freeze",
    compact:
      "Verify author separation (never self-approve), confirm the PR/MR is open, non-draft, and conflict-free, read all diff files and all comment pages, and freeze base/head/merge-tree SHAs before posting comments or approval.",
    details: Object.freeze([
      "Verify PR/MR state (open, non-draft, no merge conflicts), author separation (never review or approve your own PR/MR), CI status, and all existing review threads across every page.",
      "Freeze the base commit SHA, head commit SHA, and simulated merge tree (`git merge-tree`) as 8-char short SHAs; re-check before commenting or submitting approval to ensure the branch has not drifted.",
      "For large diffs or reviews requiring isolated worktree verification, acknowledge receipt first before running deep verification.",
    ]),
  }),
  Object.freeze({
    id: 2,
    key: "three_tier_severity",
    title: "Three-Tier Severity Classification",
    compact:
      "Classify findings strictly into Blocker, Needs Decision, or Non-Blocking. Blockers require reachable functional bugs, security/data-loss issues, or verified contract breakage with 5 evidence elements (trigger path, counterexample, normal control, minimal fix, closing criterion).",
    details: Object.freeze([
      "Blocker: strictly limited to reachable correctness bugs, security vulnerabilities, irreversible data loss, or verified contract regressions. Every blocker must include: (1) trigger path (file & line), (2) concrete counterexample, (3) normal control case, (4) minimal fix, and (5) closing criterion.",
      "Needs Decision: low-probability high-impact risks or product/architecture tradeoff disagreements; document the tradeoff and suggested owner without inflating into a blocker.",
      "Non-Blocking: readability improvements, minor simplifications, or description clarifications that must not block approval.",
    ]),
  }),
  Object.freeze({
    id: 3,
    key: "cost_benefit_anti_oscillation",
    title: "Cost-Benefit Threshold & Anti-Oscillation",
    compact:
      "Skip changes whose fix cost outweighs real risk; do not request unsolicited refactors of legacy large files; never ask to remove a guard added for a prior blocker without a simpler equivalent passing the same counterexample.",
    details: Object.freeze([
      "Skip nitpicks whose implementation or churn cost exceeds actual defect risk.",
      "Do not require unrelated refactoring of pre-existing large files outside the PR/MR's scope.",
      "Anti-oscillation: never request removal of defensive code added to fix a prior blocker unless you provide a simpler equivalent verified against the same counterexample and normal control case.",
    ]),
  }),
  Object.freeze({
    id: 4,
    key: "tiered_verification_and_gaps",
    title: "Tiered Verification & Honest Gaps",
    compact:
      "Use static full-diff and caller checks for standard logic; run targeted tests or isolated E2E in a detached worktree for concurrency, auth, middleware, or UI changes. Explicitly list verified items and unverified gaps.",
    details: Object.freeze([
      "Perform full-diff static verification and caller impact checks for standard business logic and API contracts.",
      "For high-risk concurrency/timing, authentication, middleware, build configuration, or UI interaction changes, run targeted tests or isolated preview E2E checks in a dedicated detached worktree.",
      "Report both verified items and unverified gaps honestly; never present static code reading as runtime verification.",
    ]),
  }),
  Object.freeze({
    id: 5,
    key: "convergence_and_circuit_breaker",
    title: "Re-Review Convergence & Circuit Breaker",
    compact:
      "From round 2 onward, focus strictly on incremental merge-tree changes, prior blocker closure, and direct boundaries. Escalate to human decision if unresolved after 3 substantive rounds.",
    details: Object.freeze([
      "Subsequent review rounds focus on the incremental diff since the previous frozen baseline, closure of previously raised blockers, and direct integration boundaries.",
      "Do not promote previously non-blocking items to blockers without new concrete evidence; late findings on unchanged code block only for P0 defects.",
      "Before rejecting with blockers, run a concise self-check to filter false positives; after 3 unresolved substantive rounds, stop automatic bounce-backs and escalate with clear tradeoffs for human decision.",
    ]),
  }),
  Object.freeze({
    id: 6,
    key: "readonly_boundary",
    title: "Strict Read-Only Safety Boundary",
    compact:
      "Keep the main repository working tree untouched; never commit, push, merge, or close someone else's PR/MR; return a structured receipt with frozen SHAs, findings, verification summary, and canonical link.",
    details: Object.freeze([
      "Allowed: read-only git inspection (`git fetch`, `git diff`, `git merge-tree`), API/CLI inspection (`gh pr view/diff` or `glab mr view/diff`), and running targeted tests inside an isolated detached worktree.",
      "Forbidden: modifying the main working tree, running `git commit` or `git push` on someone else's branch, or merging/closing a PR/MR during peer review.",
    ]),
  }),
]);

export function buildCanonicalCodeReviewUrl(meta = {}) {
  if (!meta || typeof meta !== "object") return "";
  const platform = String(meta.platform || (meta.kind === "mr" ? "gitlab" : "github")).trim().toLowerCase();
  const number = Number(meta.number);
  if (!Number.isInteger(number) || number <= 0) return "";

  const projectPath = String(
    meta.projectPath || (meta.owner && meta.repo ? `${meta.owner}/${meta.repo}` : ""),
  )
    .trim()
    .replace(/^\/+|\/+$/g, "");
  if (!projectPath || !projectPath.includes("/")) return "";

  if (platform === "gitlab") {
    const host = String(meta.host || "gitlab.com").trim().replace(/^www\./i, "");
    return `https://${host}/${projectPath}/-/merge_requests/${number}`;
  }

  const host = String(meta.host || "github.com").trim().replace(/^www\./i, "");
  return `https://${host}/${projectPath}/pull/${number}`;
}

export function matchCodeReviewUrl(text) {
  const input = String(text || "");
  if (!input.trim()) return null;

  const ghMatch = input.match(GITHUB_PR_URL_RE);
  if (ghMatch) {
    const host = ghMatch[1].replace(/^www\./i, "").toLowerCase();
    const owner = ghMatch[2];
    const repo = ghMatch[3].replace(/\.git$/i, "");
    const number = Number(ghMatch[4]);
    const projectPath = `${owner}/${repo}`;
    const meta = {
      platform: "github",
      kind: "pr",
      host,
      owner,
      repo,
      projectPath,
      number,
    };
    return {
      ...meta,
      matchedUrl: ghMatch[0],
      url: buildCanonicalCodeReviewUrl(meta),
    };
  }

  const glMatch = input.match(GITLAB_DASH_MR_URL_RE) || input.match(GITLAB_CLASSIC_MR_URL_RE);
  if (glMatch) {
    const host = glMatch[1].replace(/^www\./i, "").toLowerCase();
    const projectPath = glMatch[2].replace(/\/+$/, "").replace(/\.git$/i, "");
    const parts = projectPath.split("/");
    const repo = parts[parts.length - 1] || "";
    const owner = parts.slice(0, -1).join("/");
    const number = Number(glMatch[3]);
    const meta = {
      platform: "gitlab",
      kind: "mr",
      host,
      owner,
      repo,
      projectPath,
      number,
    };
    return {
      ...meta,
      matchedUrl: glMatch[0],
      url: buildCanonicalCodeReviewUrl(meta),
    };
  }

  return null;
}

export function parseCodeReviewInput(input) {
  if (!input) return null;

  if (typeof input === "object") {
    if (input.url) {
      const fromUrl = matchCodeReviewUrl(input.url);
      if (fromUrl) return fromUrl;
    }
    const platform = String(input.platform || (input.kind === "mr" ? "gitlab" : "github")).trim().toLowerCase();
    const number = Number(input.number ?? input.prNumber ?? input.mrId);
    const projectPath = String(
      input.projectPath || (input.owner && input.repo ? `${input.owner}/${input.repo}` : ""),
    )
      .trim()
      .replace(/^\/+|\/+$/g, "");
    if (!projectPath || !projectPath.includes("/") || !Number.isInteger(number) || number <= 0) {
      return null;
    }
    const parts = projectPath.split("/");
    const repo = String(input.repo || parts[parts.length - 1] || "").trim();
    const owner = String(input.owner || parts.slice(0, -1).join("/")).trim();
    const host = String(input.host || (platform === "gitlab" ? "gitlab.com" : "github.com"))
      .trim()
      .toLowerCase();
    const meta = {
      platform: platform === "gitlab" ? "gitlab" : "github",
      kind: platform === "gitlab" ? "mr" : "pr",
      host,
      owner,
      repo,
      projectPath,
      number,
    };
    return {
      ...meta,
      url: buildCanonicalCodeReviewUrl(meta),
    };
  }

  const text = String(input).trim();
  if (!text) return null;

  const urlMatch = matchCodeReviewUrl(text);
  if (urlMatch) return urlMatch;

  const ghShort = text.match(GITHUB_SHORTHAND_RE);
  if (ghShort) {
    const owner = ghShort[1];
    const repo = ghShort[2];
    const number = Number(ghShort[3]);
    const meta = {
      platform: "github",
      kind: "pr",
      host: "github.com",
      owner,
      repo,
      projectPath: `${owner}/${repo}`,
      number,
    };
    return { ...meta, url: buildCanonicalCodeReviewUrl(meta) };
  }

  const glShort = text.match(GITLAB_SHORTHAND_RE);
  if (glShort) {
    const projectPath = glShort[1];
    const parts = projectPath.split("/");
    const repo = parts[parts.length - 1] || "";
    const owner = parts.slice(0, -1).join("/");
    const number = Number(glShort[2]);
    const meta = {
      platform: "gitlab",
      kind: "mr",
      host: "gitlab.com",
      owner,
      repo,
      projectPath,
      number,
    };
    return { ...meta, url: buildCanonicalCodeReviewUrl(meta) };
  }

  return null;
}

export function buildGenericPeerReviewRulesPrompt({
  previewPolicyLine = "",
  hasExternalRoleRules = false,
} = {}) {
  const effectivePreviewPolicy =
    String(previewPolicyLine || "").trim() ||
    "Start any isolated preview server on a dedicated free port bound to the conversation preview domain; never override global development routes.";

  if (hasExternalRoleRules) {
    return [
      "[Workbench Tooling & Read-Only Execution Loop (GitHub PR / GitLab MR)]",
      "1. Evidence collection CLI:",
      "   - GitHub PR: `gh pr view <url>` / `gh pr diff <url>`; GitLab MR: `glab mr view <id> --comments` / `glab mr diff <id>`.",
      "2. Isolated verification & preview:",
      `   - ${effectivePreviewPolicy}`,
      "   - Run targeted tests inside an isolated detached worktree (`state/worktrees/`) and never modify the main repository working tree.",
      "3. Read-only safety boundary: never commit, push, merge, or close someone else's PR/MR.",
    ].join("\n");
  }

  const ruleLines = GENERIC_REVIEW_CORE_RULES.flatMap((rule) => [
    `${rule.id}. **${rule.title}**:`,
    ...rule.details.map((line) => `   - ${line}`),
  ]);

  return [
    "[Independent Read-Only Code Review Protocol (GitHub PR / GitLab MR)]",
    ...ruleLines,
    "",
    "[Verification & Tooling Checklist]",
    "1. Gather authoritative evidence before judging:",
    "   - GitHub PR: `gh pr view <url> --json title,state,isDraft,mergeable,author,baseRefOid,headRefOid,files,reviews,comments` and `gh pr diff <url>`.",
    "   - GitLab MR: `glab mr view <id> --comments` and `glab mr diff <id>`.",
    "   - Local git read-only baseline freeze: `git fetch` + `git merge-tree --write-tree <baseSha> <headSha>`.",
    "2. Run isolated verification when diff touches concurrency, auth, middleware, build config, or UI:",
    `   - ${effectivePreviewPolicy}`,
    "   - Run targeted tests inside an isolated detached worktree and record exact pass/fail evidence alongside any unverified gaps.",
    "3. Structured Review Receipt:",
    "   - Conclusion: Approved (not merged) / Changes Requested (blockers found) / Preflight Rejected / Escalated to Human Decision",
    "   - Frozen Baseline: base `<8-char SHA>` / head `<8-char SHA>` / merge-tree `<8-char SHA>`",
    "   - Blockers: None (or list each with trigger path, counterexample, normal control, minimal fix, closing criterion)",
    "   - Needs Decision: None (or concise tradeoff summary)",
    "   - Non-Blocking: None (or concise suggestions)",
    "   - Verification & Gaps: Verified `<items>`; Unverified Gaps `<items or none>`",
    "   - Link: `<canonical PR/MR URL>`",
  ].join("\n");
}

export function buildGenericBotReviewRulesPrompt() {
  const compactRules = GENERIC_REVIEW_CORE_RULES.map(
    (rule) => `  ${rule.id}) ${rule.title}: ${rule.compact}`,
  );
  return [
    "Independent read-only code review rules for GitHub PRs and GitLab MRs (always inspect real PR/MR metadata and diffs before replying):",
    ...compactRules,
    "- Return a concise structured receipt listing Conclusion, Frozen SHAs (base/head/merge-tree), Blockers, Needs Decision, Non-Blocking, Verification & Gaps, and Canonical URL.",
  ].join("\n");
}

export function buildGenericCollabRolePrompt(ctx = {}) {
  const mode = String(ctx?.reviewMode || "peer_review").trim().toLowerCase();
  if (mode === "author_gateway") {
    return [
      "You are the Code Review Coordinator for an open GitHub PR or GitLab MR.",
      "- Track review comments, CI checks, and approval status via `gh` / `glab`.",
      "- Summarize actionable blocking feedback clearly for the engineering role to fix and verify before re-requesting review.",
      "- Do not merge until required approvals and status checks pass.",
    ].join("\n");
  }
  return buildGenericPeerReviewRulesPrompt({
    previewPolicyLine: ctx?.previewPolicyLine || "",
    hasExternalRoleRules: Boolean(ctx?.hasExternalRoleRules),
  });
}

export function register(api) {
  api.registerCodeReview({
    id: "github-gitlab",
    name: "GitHub PR / GitLab MR",
    priority: 10,
    matchUrl(text) {
      return matchCodeReviewUrl(text);
    },
    parseInput(input) {
      return parseCodeReviewInput(input);
    },
    buildCanonicalUrl(meta) {
      return buildCanonicalCodeReviewUrl(meta);
    },
    getPeerReviewRulesPrompt(opts) {
      return buildGenericPeerReviewRulesPrompt(opts);
    },
    getBotReviewRulesPrompt(opts) {
      return buildGenericBotReviewRulesPrompt(opts);
    },
    getCollabRolePrompt(ctx) {
      return buildGenericCollabRolePrompt(ctx);
    },
  });
}
