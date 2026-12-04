import { z } from "zod";
import type { EvidenceView, ProofCard } from "./reader.js";

export const proofIssue = z.object({
  kind: z.enum(["failed-step", "frame", "timing", "error", "changed-check"]),
  step: z.number().nullable(),
  atMs: z.number().nullable(),
  frameMs: z.number().optional(),
  title: z.string(),
  detail: z.string(),
});

export type ProofIssue = z.infer<typeof proofIssue>;

export const proofSession = z.object({
  proof: z.string(),
  date: z.string(),
  verdict: z.string(),
  issueCount: z.number().optional(),
  sameBuild: z.boolean().optional(),
});

export type ProofSessionSummary = z.infer<typeof proofSession>;

/** Numbers sessions oldest first so each row has a stable name even when two start in the same minute. */
export function numberSessions<T extends ProofSessionSummary>(sessions: readonly T[]): (T & { number: number })[] {
  const order = sessions.map((session, index) => ({ session, index }))
    .sort((left, right) => Date.parse(left.session.date) - Date.parse(right.session.date) || right.index - left.index);
  const numbers = new Map(order.map(({ index }, position) => [index, position + 1]));
  return sessions.map((session, index) => ({ ...session, number: numbers.get(index) ?? index + 1 }));
}

/** One line per session: outcome, issue count and build, without ids or hashes. */
export function sessionDetail(session: ProofSessionSummary, opened: string) {
  const issues = session.issueCount ?? 0;
  const outcome = session.verdict === "verified-live"
    ? issues ? `Verified with ${issues === 1 ? "1 issue" : `${issues} issues`}` : "Verified"
    : session.verdict === "failed" ? "Failed" : "Couldn't verify";
  const build = session.proof === opened ? "This build"
    : session.sameBuild === undefined ? null : session.sameBuild ? "Same build" : "Different build";
  return [outcome, build].filter(Boolean).join(" · ");
}

export function featureTitle(key: string) {
  const name = (key.split("#").at(-1) || key).replaceAll(/[-_]+/gu, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function amount(value: number) {
  return Number(value.toFixed(2));
}

export function frameIssue(value: number, budget: number, step: number | null, atMs: number | null): ProofIssue {
  return {
    kind: "frame", step, atMs, frameMs: value, title: "Slow frame",
    detail: `${amount(value - budget)} ms over the ${amount(budget)} ms budget (${amount(value)} ms)`,
  };
}

type VerdictSummary = { verdict: string } & Partial<Pick<ProofCard, "runState" | "reason" | "prerequisite" | "errorCount" | "slowestFrameMs" | "frameBudgetMs" | "issueCount">>;

export function issueCount(card: VerdictSummary): number {
  return card.issueCount ?? Number((card.slowestFrameMs ?? 0) > (card.frameBudgetMs ?? 50)) + Number(Boolean(card.errorCount));
}

export function verdictDisplay(card: VerdictSummary): { label: string; tone: "fresh" | "stale" | "failed" | "blocked" } {
  if (card.verdict === "verified-live" && (card.runState === undefined || card.runState === "sealed")) {
    return issueCount(card) > 0
      ? { label: "Verified with issues", tone: "stale" }
      : { label: "Verified on this build", tone: "fresh" };
  }
  if (card.verdict === "failed") return { label: "Verification failed", tone: "failed" };
  const reason = card.prerequisite || card.reason || (card.runState === "incomplete" ? "recording was incomplete"
    : card.verdict === "source-only" ? "only the source was checked"
    : card.verdict === "verified-unreachable" ? "the feature was unreachable"
    : card.verdict === "blocked" ? "a prerequisite was missing" : "the check was skipped");
  return { label: `Couldn't verify: ${reason}`, tone: "blocked" };
}

export function briefIssues(card: VerdictSummary): ProofIssue[] {
  const issues: ProofIssue[] = [];
  const budget = card.frameBudgetMs ?? 50;
  if (card.slowestFrameMs != null && card.slowestFrameMs > budget)
    issues.push(frameIssue(card.slowestFrameMs, budget, null, null));
  if (card.errorCount) issues.push({ kind: "error", step: null, atMs: null,
    title: card.errorCount === 1 ? "Console error" : `${card.errorCount} console errors`, detail: "" });
  return issues;
}

export function issueLine(issue: ProofIssue) {
  return [issue.step === null ? null : `Step ${issue.step}`, issue.title, issue.detail].filter(Boolean).join(" · ");
}

export function contextLine(context: NonNullable<ProofCard["context"]>) {
  const where = { local: "locally", staging: "on staging", prod: "in production" }[context.environment];
  const data = { real: "real data", seed: "seed data", fixture: "fixtures" }[context.data];
  return `Tested ${where} with ${data}${context.mocked.length ? ` · Mocked ${context.mocked.join(", ")}` : ""}`;
}

export function coverageLine({ ways }: NonNullable<ProofCard["coverage"]>) {
  if (!ways.length) return "Entry points have not been listed";
  const count = ways.filter(({ state }) => state === "proven").length;
  return `${count} of ${ways.length} ways in proven`;
}

export function renderHuman(view: EvidenceView, details = false): string {
  if (view.kind === "FreshnessMap") return view.features.length
    ? view.features.map((feature) => `${featureTitle(feature.feature)} — ${freshnessLabels[feature.state]}${feature.prerequisite ? ` · ${feature.prerequisite}` : ""}`).join("\n")
    : "No stale features with a live proof.";
  const card = view.kind === "Timeline" ? view.proof : view;
  const issues = (view.kind === "Timeline" ? view.issues : card.issues) ?? briefIssues(card);
  const lines = [`${featureTitle(card.feature)} — ${verdictDisplay(card).label}`,
    ...issues.slice(0, 5).map(issueLine),
    ...(issues.length > 5 ? [`${issues.length - 5} more issues in the proof`] : []),
    ...(card.outcome ? [card.outcome] : []),
    ...(card.context ? [contextLine(card.context)] : []),
    ...(card.coverage?.ways.length ? [coverageLine(card.coverage),
      ...card.coverage.ways.filter(({ state }) => state !== "proven").map(({ label, state }) => `${label} · ${state}`)] : []),
    `${card.passed} of ${card.steps} steps passed`];
  if (card.verdict === "failed" && card.reason) lines.splice(1, 0, card.reason);
  if (view.kind === "Timeline" && details) {
    for (const step of view.steps) {
      lines.push(`Step ${step.step} · ${step.intent}`, `Expected · ${step.expected}`,
        `Observed · ${step.observed ?? "No result recorded"}`);
    }
  }
  return lines.join("\n");
}

export const freshnessLabels = {
  fresh: "Verified", stale: "Needs recheck", source: "Source checked", blocked: "Couldn't verify", failed: "Failed",
};

export function compactProof(card: ProofCard) {
  const { proof, verdict, runState, passed, steps, prerequisite, reason } = card;
  return { proof, verdict, ...(runState !== "sealed" ? { runState } : {}), passed, steps,
    ...(issueCount(card) ? { issues: issueCount(card) } : {}),
    ...(prerequisite ? { prerequisite } : {}), ...(reason ? { reason } : {}),
    ...(card.outcomeChecks?.length ? { checks: card.outcomeChecks.map(({ id }) => id) } : {}) };
}
