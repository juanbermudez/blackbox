import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import type { FreshnessMap, ProofCard, Timeline as TimelineModel } from "../reader.js";
import { Button } from "./components/button.js";
import type { ProofSection } from "./components/proof-tabs.js";
import { Notice, ProofHeader } from "./components/presentation.js";
import type { TimelineSelection } from "./timeline.js";
import { briefIssues, contextLine, coverageLine, issueCount, issueLine, numberSessions, proofIssue, proofSession, sessionDetail } from "../human.js";

const loadExpandedProof = () => Promise.all([import("./components/proof-tabs.js"), import("./timeline.js"), import("./components/steps.js")]);
const FreshnessContents = lazy(() =>
  import("./freshness.js").then(({ FreshnessContents }) => ({ default: FreshnessContents })));

import { coverageFeature } from "../coverage-shape.js";

const proofCard = z.object({
  kind: z.literal("ProofCard"),
  version: z.literal(1),
  feature: z.string(),
  proof: z.string(),
  verdict: z.string(),
  runState: z.enum(["recording", "sealed", "incomplete"]).optional(),
  commit: z.string().nullish(),
  prerequisite: z.string().nullish(),
  reason: z.string().optional(),
  issues: z.array(proofIssue).optional(),
  issueCount: z.number().optional(),
  coverage: coverageFeature.optional(),
  context: z.object({ environment: z.enum(["local", "staging", "prod"]), data: z.enum(["real", "seed", "fixture"]),
    mocked: z.array(z.string()) }).optional(),
  outcome: z.string().optional(),
  passed: z.number(),
  steps: z.number(),
  slowestFrameMs: z.number().nullable(),
  frameBudgetMs: z.number(),
  errorCount: z.number().optional(),
}) satisfies z.ZodType<Pick<ProofCard, "kind" | "version" | "feature" | "proof" | "passed" | "steps" | "slowestFrameMs" | "frameBudgetMs">>;

const comparison = z.object({ proof: z.string(), step: z.number(), afterStep: z.number(), before: z.string(), after: z.string(),
  phase: z.literal("before").optional(), beforeFromMs: z.number().optional(), beforeToMs: z.number().nullish() });

const timeline = z.object({
  kind: z.literal("Timeline"),
  version: z.literal(1),
  proof: proofCard,
  steps: z.array(z.object({
    step: z.number(),
    hasBefore: z.boolean().optional(),
    intent: z.string(),
    expected: z.string(),
    observed: z.string().nullable(),
    result: z.enum(["pass", "fail", "skip"]).nullable(),
    fromMs: z.number(),
    toMs: z.number().nullable(),
  })).transform((steps) => steps.sort((left, right) => left.fromMs - right.fromMs)),
  issues: z.array(proofIssue).optional(),
  sessions: z.array(proofSession).optional(),
  comparison: comparison.optional(),
  comparisons: z.array(comparison).optional(),
  frameCount: z.number(),
  video: z.boolean().optional(),
  samples: z.array(z.object({ atMs: z.number(), frameMs: z.number() }))
    .transform((samples) => samples.sort((left, right) => left.atMs - right.atMs)),
}) satisfies z.ZodType<Pick<TimelineModel, "kind" | "version" | "frameCount" | "samples">>;

const freshnessMap = z.object({
  kind: z.literal("FreshnessMap"),
  version: z.literal(1),
  features: z.array(z.object({
    feature: z.string(),
    commit: z.string().nullable(),
    recipeChanged: z.boolean(),
    changedFiles: z.array(z.string()),
    state: z.enum(["fresh", "stale", "source", "blocked", "failed"]),
    prerequisite: z.string().optional(),
  })),
}) satisfies z.ZodType<Pick<FreshnessMap, "kind" | "version">>;

const evidence = z.discriminatedUnion("kind", [proofCard, timeline, freshnessMap]);

export type TimelineViewModel = z.infer<typeof timeline>;
export type FreshnessViewModel = z.infer<typeof freshnessMap>;
export type ToolCall = (...request:
  | [name: "evidence_frame", args: { proof: string; atMs: number; step?: number; phase?: "before" | "after" }]
  | [name: "evidence_events_page", args: { proof: string; after: number; limit: number }]
  | [name: "evidence_media", args: { proof: string; step?: number; video?: boolean }]
  | [name: "evidence_session", args: { proof: string; session: string }]
) => ReturnType<App["callServerTool"]>;

const app = new App({ name: "Blackbox", version: "1.0.0" }, {
  availableDisplayModes: ["inline", "fullscreen"],
});
type DisplayMode = "inline" | "fullscreen";
type Destination = ProofSection | "map";
type EvidenceView = z.infer<typeof evidence>;

const call: ToolCall = (name, args) => app.callServerTool({ name, arguments: args });

function ProofSummary({ proof, issues, pending, onOpen }: {
  proof: z.infer<typeof proofCard>;
  issues?: z.infer<typeof proofIssue>[];
  pending?: Destination;
  onOpen?: (section: ProofSection) => Promise<void>;
}) {
  const shown = (issues ?? proof.issues ?? briefIssues(proof)).slice(0, 2);
  return (
    <section className="card proof-card">
      <ProofHeader proof={proof} />
      {shown.length > 0 && <ul className="summary-issues" aria-label="Issues">
        {shown.map((issue, index) => <li key={index}>{issueLine(issue)}</li>)}
      </ul>}
      <ProofContext proof={proof} />
      <div className="summary-bottom">
        <span className="muted">{proof.passed} of {proof.steps} steps passed
          {issueCount(proof) > shown.length && ` · ${issueCount(proof) - shown.length} more issues`}</span>
        {onOpen && <div className="actions">
          <Button primary aria-busy={pending === "timeline" || undefined}
            data-pending={pending === "timeline" || undefined} onClick={() => onOpen("timeline")}>{shown.length ? "See issue proof" : "Open proof"}</Button>
          <Button aria-label="Show steps" aria-busy={pending === "steps" || undefined}
            data-pending={pending === "steps" || undefined} onClick={() => onOpen("steps")}>Steps</Button>
        </div>}
      </div>
    </section>
  );
}

function ProofContext({ proof, expanded = false }: { proof: z.infer<typeof proofCard>; expanded?: boolean }) {
  const routes = proof.coverage;
  return <div className={expanded ? "proof-context expanded-context" : "proof-context"}>
    {proof.outcome && <p className="proof-outcome">{proof.outcome}</p>}
    {proof.context && <p className="muted">{contextLine(proof.context)}</p>}
    {!!routes?.ways.length && <section className="route-coverage" aria-label="Entry point coverage">
      <p>{coverageLine(routes)}</p>
      <meter value={routes.ways.filter(({ state }) => state === "proven").length} max={routes.ways.length} aria-label={coverageLine(routes)} />
      {routes.ways.some(({ state }) => state !== "proven") && <ul>{routes.ways.filter(({ state }) => state !== "proven")
        .map(({ id, label, state }) => <li key={id}>{label} · {state === "stale" ? "Needs recheck" : state === "unreachable" ? "Couldn't reach" : "Unproven"}</li>)}</ul>}
    </section>}
  </div>;
}

function ExpandedProof({ model, section, onSectionChange, focusOnOpen }: {
  model: TimelineViewModel;
  section: ProofSection;
  onSectionChange: (section: ProofSection) => void;
  focusOnOpen: boolean;
}) {
  const [contents, setContents] = useState<Awaited<ReturnType<typeof loadExpandedProof>>>();
  const [selection, setSelection] = useState<TimelineSelection>();
  const [session, setSession] = useState<TimelineViewModel>();
  const [sessionStatus, setSessionStatus] = useState("");
  const currentModel = session ?? model;
  useEffect(() => {
    let mounted = true;
    void loadExpandedProof().then((value) => {
      if (mounted) setContents(value);
    });
    return () => { mounted = false; };
  }, []);

  async function selectSession(proof: string) {
    setSessionStatus("Opening session…");
    try {
      if (proof === model.proof.proof) setSession(undefined);
      else {
        const result = await call("evidence_session", { proof: model.proof.proof, session: proof });
        const next = timeline.safeParse(result.structuredContent);
        if (result.isError || !next.success) throw new Error();
        setSession(next.data);
      }
      setSelection(undefined);
      onSectionChange("timeline");
      setSessionStatus("");
    } catch {
      setSessionStatus("Couldn't open this session. Try again.");
    }
  }

  const tabs = contents?.[0];
  const views = contents?.[1];
  const steps = contents?.[2];
  const current = selection ?? views?.initialSelection(currentModel);
  return (
    <section className="timeline">
      <ProofHeader proof={currentModel.proof} />
      <ProofContext proof={currentModel.proof} expanded />
      {tabs && views && steps && current
        ? <tabs.ProofTabs section={section} onSectionChange={onSectionChange} focusOnOpen={focusOnOpen} stepCount={currentModel.steps.length}
            timeline={<views.Timeline key={currentModel.proof.proof} model={currentModel} call={call} selection={current} onSelect={setSelection} />}
            steps={<steps.Steps steps={currentModel.steps} samples={currentModel.samples}
              selectedStep={views.selectedStep(currentModel, current)?.step}
              budget={currentModel.proof.frameBudgetMs} onSeeStep={(step) => {
                setSelection({ index: -1, explicitStep: step });
                onSectionChange("timeline");
              }} />} />
        : <div className="section-buttons tab-placeholder" />}
      {!!model.sessions?.length && <section className="sessions" aria-label="Sessions">
        <h2>Sessions</h2>
        <ul>{numberSessions(model.sessions).map((item) => {
          const viewing = item.proof === currentModel.proof.proof;
          return <li key={item.proof} aria-current={viewing || undefined}>
            <Button disabled={viewing || sessionStatus === "Opening session…"} onClick={() => selectSession(item.proof)}>
              Session {item.number}
            </Button>
            <span className="session-date">{new Date(item.date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}</span>
            <span className="session-detail">{sessionDetail(item, model.proof.proof)}</span>
            {viewing && <span className="session-viewing">Viewing</span>}
          </li>;
        })}</ul>
        <Notice>{sessionStatus}</Notice>
      </section>}
    </section>
  );
}

function EvidenceSurface({ container, model, mode, section, canExpand, focusOnExpand, modeStatus, pending, onOpen, onSectionChange }: {
  container: HTMLElement;
  model: EvidenceView;
  mode: DisplayMode;
  section: ProofSection;
  canExpand: boolean;
  focusOnExpand: boolean;
  modeStatus: string;
  pending?: Destination;
  onOpen: (destination: Destination) => Promise<void>;
  onSectionChange: (section: ProofSection) => void;
}) {
  useLayoutEffect(() => {
    container.dataset.mode = mode;
  }, [container, mode]);

  const expanded = mode === "fullscreen";
  let view;
  switch (model.kind) {
    case "FreshnessMap":
      view = (
        <section className="card freshness">
          <h1>Freshness map{expanded && model.features.length > 0 &&
            <span className="sr-only"> · {model.features.length} features</span>}</h1>
          {model.features.length === 0 ? <Notice>No features in this view.</Notice> : <>
            <Suspense fallback={<div className="freshness-placeholder" />}>
              <FreshnessContents model={model} expanded={expanded} focusOnOpen={focusOnExpand} />
            </Suspense>
            {!expanded && canExpand &&
              <div className="actions"><Button primary aria-busy={pending === "map" || undefined}
                data-pending={pending === "map" || undefined} onClick={() => onOpen("map")}>Open map</Button></div>}
          </>}
        </section>
      );
      break;
    case "Timeline":
      view = expanded
        ? <ExpandedProof model={model} section={section} onSectionChange={onSectionChange} focusOnOpen={focusOnExpand} />
        : <ProofSummary proof={model.proof} issues={model.issues}
            pending={pending} onOpen={canExpand ? onOpen : undefined} />;
      break;
    case "ProofCard":
      view = <ProofSummary proof={model} />;
      break;
  }
  return <>{view}<Notice id="mode-status">{modeStatus}</Notice></>;
}

function connect(container: HTMLElement) {
  const root = createRoot(container);
  let model: EvidenceView | undefined;
  let mode: DisplayMode = "inline";
  let canExpand = false;
  let section: ProofSection = "timeline";
  let pending: Destination | undefined;
  let focusOnOpen = false;
  let focusOnExpand = false;
  let modeStatus = "";
  let version = 0;
  let tornDown = false;

  function render() {
    if (!model || tornDown) return;
    root.render(<EvidenceSurface
      key={version} container={container} model={model} mode={mode} section={section}
      canExpand={canExpand} focusOnExpand={focusOnExpand} modeStatus={modeStatus} pending={pending} onOpen={open}
      onSectionChange={(next) => { section = next; render(); }}
    />);
  }

  function setMode(next: unknown) {
    if ((next !== "inline" && next !== "fullscreen") || next === mode) return false;
    mode = next;
    focusOnExpand = mode === "fullscreen" && focusOnOpen;
    focusOnOpen = false;
    modeStatus = "";
    render();
    return true;
  }

  async function open(next: Destination) {
    if (pending || !canExpand || mode !== "inline") return;
    const requestVersion = version;
    pending = next;
    focusOnOpen = true;
    if (next !== "map") section = next;
    render();
    let accepted: DisplayMode | "pip" | undefined;
    try {
      ({ mode: accepted } = await app.requestDisplayMode({ mode: "fullscreen" }));
    } catch {
      // A host can announce fullscreen separately before rejecting the request.
    } finally {
      if (requestVersion === version) pending = undefined;
    }
    if (requestVersion !== version) return;
    if (accepted === "fullscreen") setMode(accepted);
    if (mode === "inline") {
      focusOnOpen = false;
      modeStatus = "The host kept this view inline.";
      render();
    }
  }

  function applyContext() {
    if (tornDown) return;
    const context = app.getHostContext();
    if (!context) return;
    if (context.theme) applyDocumentTheme(context.theme);
    if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const pixels = context.safeAreaInsets?.[side];
      container.style.setProperty(`--safe-${side}`, typeof pixels === "number" && Number.isFinite(pixels) ? `${Math.max(0, pixels)}px` : "0px");
    }
    const available = context.availableDisplayModes?.includes("fullscreen") ?? false;
    const changed = canExpand !== available;
    canExpand = available;
    if (!setMode(context.displayMode) && changed) render();
  }

  function reset() {
    ++version;
    model = undefined;
    pending = undefined;
    focusOnOpen = false;
    focusOnExpand = false;
    modeStatus = "";
    section = "timeline";
  }

  app.addEventListener("hostcontextchanged", applyContext);
  app.ontoolresult = (result) => {
    if (tornDown) return;
    reset();
    const parsed = evidence.safeParse(result.structuredContent);
    if (result.isError || !parsed.success) {
      root.render(<Notice>No supported evidence view was returned.</Notice>);
      return;
    }
    model = parsed.data;
    flushSync(render);
  };
  app.ontoolcancelled = () => {
    if (tornDown) return;
    reset();
    root.render(<Notice>The evidence request was cancelled.</Notice>);
  };
  app.onteardown = async () => {
    tornDown = true;
    reset();
    app.removeEventListener("hostcontextchanged", applyContext);
    root.unmount();
    return {};
  };
  app.connect().then(applyContext, () => {
    if (!tornDown) root.render(<Notice>Could not connect to the MCP Apps host.</Notice>);
  });
}

const container = document.getElementById("evidence");
if (container && window.parent !== window) connect(container);
