import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { z } from "zod";
import { briefIssues, issueLine } from "../human.js";
import type { ProofIssue } from "../human.js";
import type { TimelineViewModel, ToolCall } from "./app.js";
import { Button } from "./components/button.js";
import { ChoiceChip, ChoiceGroup } from "./components/choice.js";
import { EventDisclosure, FrameDialog, FrameTimeSlider } from "./components/controls.js";
import { afterShellPaint, ms, Notice, recorded, seconds } from "./components/presentation.js";

const loadChart = () => import("./components/charts.js");

type Step = TimelineViewModel["steps"][number];
type Sample = TimelineViewModel["samples"][number];

const eventsPage = z.object({
  kind: z.literal("events"),
  proof: z.string(),
  next: z.number().int().nonnegative().nullable(),
  rows: z.array(z.object({
    seq: z.number(),
    ms: z.number(),
    kind: z.string(),
    summary: z.string().nullish(),
    capture: z.object({
      source: z.string(),
      text: z.string(),
      truncated: z.boolean().optional(),
    }).nullish(),
  })),
});
const eventNames = new Map([
  ["console_error", "Console error"], ["assertion", "Check"], ["action", "Action"],
  ["state_delta", "State changed"], ["timing", "Timing"], ["anomaly", "Issue"],
  ["page_text", "Page text"], ["transcript", "Command output"],
]);

type EventRow = z.infer<typeof eventsPage>["rows"][number];

function EventCapture({ capture, sequence }: { capture: NonNullable<EventRow["capture"]>; sequence: number }) {
  const content = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || expanded) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded]);
  const id = `capture-${sequence}`;
  return (
    <div className="event-capture">
      <p className="capture" id={id} ref={content} data-clamped={!expanded || undefined}>
        {recorded(capture.text)}{capture.truncated ? " …" : ""}
      </p>
      {(overflows || expanded) && <Button aria-expanded={expanded} aria-controls={id}
        onClick={() => setExpanded((value) => !value)}>{expanded ? "Show less" : "Show all"}</Button>}
    </div>
  );
}

function Events({ call, proof }: { call: ToolCall; proof: string }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<{ rows: EventRow[]; next: number | null }>({ rows: [], next: 0 });
  const [status, setStatus] = useState("");
  const loading = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);

  async function load() {
    const { next, rows } = page;
    if (loading.current || next === null) return;
    loading.current = true;
    setStatus("Loading events…");
    try {
      const result = await call("evidence_events_page", { proof, after: next, limit: 20 });
      const parsed = eventsPage.safeParse(result.structuredContent);
      if (result.isError || !parsed.success || parsed.data.proof !== proof) throw new Error();

      const combined = [...rows, ...parsed.data.rows];
      const cursor = parsed.data.next;
      if (cursor === null && more.current && document.activeElement === more.current) trigger.current?.focus();
      setPage({ rows: combined, next: cursor });
      setStatus(combined.length === 0 ? "No events were recorded for this run." : cursor === null ? "End of recorded events." : "");
    } catch {
      setStatus("Could not load recorded events.");
    } finally {
      loading.current = false;
    }
  }

  const failing = status === "Could not load recorded events.";
  const pending = status === "Loading events…";
  return (
    <section className="events">
      <EventDisclosure open={open} triggerRef={trigger} eventCount={page.next === null ? page.rows.length : undefined} onOpenChange={(next) => {
        setOpen(next);
        if (next && page.next === 0) void load();
      }}>
        {page.rows.length > 0 && <>
          <ol className="event-rows" role="list">
            {page.rows.map((event) => (
              <li key={event.seq}>
                <div className="event-row">
                  <span className="event-time muted">{seconds(event.ms)}</span>
                  <span className="event-kind">{eventNames.get(event.kind) ?? "Activity"}</span>
                  {event.summary != null && <p>{recorded(event.summary)}</p>}
                </div>
                {event.capture && <EventCapture capture={event.capture} sequence={event.seq} />}
              </li>
            ))}
          </ol>
        </>}
        {pending && page.rows.length === 0 && <div className="event-skeleton" aria-hidden="true"><span /><span /><span /></div>}
        {page.next !== null && (page.next !== 0 || failing) && (
          <Button ref={more} className="event-more" onClick={load}
            aria-label={failing ? "Retry loading events" : "Load more events"}>{failing ? "Retry" : "Load 20 more"}</Button>
        )}
        {pending && page.rows.length === 0 ? <span className="sr-only" role="status">{status}</span> : <Notice>{status}</Notice>}
      </EventDisclosure>
    </section>
  );
}

const frameTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const frameMetadata = z.object({
  atMs: z.number(),
  step: z.number().nullable(),
});

type FrameState =
  | { kind: "message" | "error"; text: string }
  | {
      kind: "image"; src: string; metadata: z.infer<typeof frameMetadata>;
      requestedAt: number; selectedStep?: number; crossfade: boolean; pixelWidth: number;
    };

function FramePreview({ proof, hasFrames, call, atMs, step, selectedStep, phase }: {
  proof: string;
  hasFrames: boolean;
  call: ToolCall;
  atMs: number;
  step: number | undefined;
  selectedStep: number | undefined;
  phase?: "before" | "after";
}) {
  const [state, setState] = useState<FrameState>({
    kind: "message", text: "Loading frame…",
  });
  const [loading, showLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const requested = useRef(false);

  useEffect(() => {
    if (!hasFrames) return;
    let current = true;
    showLoading(false);
    const debounce = requested.current ? 80 : 0;
    requested.current = true;
    const progress = window.setTimeout(() => showLoading(true), 150);
    function finish(next: FrameState | ((previous: FrameState) => FrameState)) {
      if (!current) return;
      window.clearTimeout(progress);
      showLoading(false);
      setState(next);
    }
    const timer = window.setTimeout(async () => {
      try {
        const result = await call("evidence_frame", { proof, atMs, ...(step === undefined ? {} : { step }), ...(phase ? { phase } : {}) });
        if (!current) return;
        if (result.isError) throw new Error();
        const frame = frameMetadata.safeParse(result.structuredContent);
        const image = result.content.find((part) => part.type === "image" && frameTypes.has(part.mimeType));
        if (frame.success && image?.type === "image" && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
          const src = `data:${image.mimeType};base64,${image.data}`;
          const decoded = new Image();
          decoded.src = src;
          await decoded.decode();
          finish((previous) => ({
            kind: "image", src, metadata: frame.data, requestedAt: atMs, selectedStep,
            crossfade: previous.kind === "image" && previous.selectedStep !== selectedStep,
            pixelWidth: decoded.naturalWidth / window.devicePixelRatio,
          }));
        } else {
          const text = result.content.find((part) => part.type === "text");
          finish({ kind: "message", text: text?.type === "text" && text.text ? recorded(text.text) : "No displayable frame at this position." });
        }
      } catch {
        finish({ kind: "error", text: "This frame could not be loaded." });
      }
    }, debounce);
    return () => {
      current = false;
      window.clearTimeout(timer);
      window.clearTimeout(progress);
    };
  }, [atMs, attempt, call, hasFrames, proof, selectedStep, step, phase]);

  const shown = state.kind === "image" ? state : null;
  const alt = shown ? `Screenshot at ${seconds(shown.metadata.atMs)}` : "";
  const offset = shown ? shown.metadata.atMs - shown.requestedAt : 0;
  if (!hasFrames) return <Notice>No screenshots were saved for this session.</Notice>;
  return (
    <figure className="recorded-frame">
      <div className="frame" role="status" data-status={state.kind === "message" ? "loading" : undefined} aria-busy={loading || undefined}>
        {state.kind === "image"
          ? <img key={state.metadata.atMs} src={state.src} alt={alt} data-crossfade={state.crossfade ? "" : undefined}
              style={{ maxWidth: `min(100%, ${state.pixelWidth}px)` }}
              onError={() => setState({ kind: "error", text: "This frame could not be loaded." })} />
          : <div className="frame-message">
              {state.text}
              {state.kind === "error" && <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>}
            </div>}
        {loading && <span className="frame-progress" aria-hidden="true" />}
      </div>
      <figcaption>
        <div className="frame-timestamp">
          <span className="muted">Frame at</span>
          <strong>{seconds(shown?.metadata.atMs ?? atMs)}</strong>
          {!phase && offset !== 0 && <span className="frame-offset muted">
            Nearest kept frame, {seconds(Math.abs(offset))} {offset < 0 ? "earlier" : "later"}
          </span>}
        </div>
        {shown && <FrameDialog src={shown.src} alt={alt} pixelWidth={shown.pixelWidth} />}
      </figcaption>
    </figure>
  );
}

const clipSchema = z.object({ clip: z.object({
  type: z.enum(["video/webm", "video/mp4"]), data: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/u),
}).nullable() });

const playback = z.object({ times: z.array(z.number()).max(120) });

function ProofMedia({ model, call, at, step, scopedStep, onScrub }: {
  model: TimelineViewModel;
  call: ToolCall;
  at: number;
  step?: number;
  scopedStep?: number;
  onScrub: (next: number) => void;
}) {
  const proof = model.proof.proof;
  const [compare, setCompare] = useState(false);
  const [compareSession, setCompareSession] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playStatus, setPlayStatus] = useState("");
  const [position, setPosition] = useState(0);
  const [tracks, setTracks] = useState<{ before: number[]; after: number[] }>();
  const [starting, setStarting] = useState(false);
  const [clip, setClip] = useState("");
  const [loadingClip, setLoadingClip] = useState(false);
  const current = model.steps.find((item) => item.step === step);
  const other = model.comparisons?.find((item) => item.afterStep === step) ??
    (model.comparison?.afterStep === step ? model.comparison : undefined);
  const comparison = !compareSession && current?.hasBefore && step !== undefined ? {
    proof, step, afterStep: step, before: "Before the step", after: "After the step", phase: "before" as const,
  } : other;
  const paired = comparison && pairMoment(model.steps, comparison, at);
  const after = tracks?.after[position] ?? tracks?.after.at(-1) ?? paired?.after ?? at;
  const before = tracks?.before[position] ?? tracks?.before.at(-1) ?? paired?.before ?? 0;
  const total = Math.max(tracks?.before.length ?? 0, tracks?.after.length ?? 0);

  useEffect(() => {
    if (!playing) return;
    if (position >= total - 1) {
      setPlaying(false);
      return;
    }
    const primary = (tracks?.after.length ?? 0) >= (tracks?.before.length ?? 0) ? tracks?.after : tracks?.before;
    const elapsed = (primary?.[position + 1] ?? 0) - (primary?.[position] ?? 0);
    const timer = window.setTimeout(() => setPosition((value) => value + 1), Math.max(240, elapsed));
    return () => window.clearTimeout(timer);
  }, [playing, position, total, tracks]);

  useEffect(() => {
    if (!compare) setTracks(undefined);
    setPlaying(false);
  }, [at, scopedStep, compare, compareSession]);

  useEffect(() => {
    setCompare(false);
    setCompareSession(false);
    setTracks(undefined);
  }, [step]);

  async function getTrack(target: string, number?: number) {
    const result = await call("evidence_media", { proof: target, step: number });
    const parsed = playback.safeParse(result.structuredContent);
    if (result.isError || !parsed.success) throw new Error();
    return parsed.data.times;
  }

  async function play() {
    if (playing) { setPlaying(false); return; }
    setPlayStatus("");
    setStarting(true);
    try {
      const [earlier, later] = await Promise.all([
        compare && comparison ? getTrack(comparison.proof, comparison.step) : [],
        getTrack(proof, compare ? comparison?.afterStep : undefined),
      ]);
      if (Math.max(earlier.length, later.length) < 2) {
        setPlayStatus("This proof has no sequence to replay.");
        return;
      }
      setTracks({ before: earlier, after: later });
      setPosition(0);
      setPlaying(true);
    } catch {
      setPlayStatus("Couldn't load playback. Try again.");
    } finally { setStarting(false); }
  }

  async function loadRecording() {
    setLoadingClip(true);
    setPlayStatus("");
    try {
      const result = await call("evidence_media", { proof, video: true });
      const parsed = clipSchema.safeParse(result.structuredContent);
      if (result.isError || !parsed.success || !parsed.data.clip) throw new Error();
      setClip(`data:${parsed.data.clip.type};base64,${parsed.data.clip.data}`);
      setPlaying(false);
      setCompare(false);
    } catch { setPlayStatus("Couldn't load the recording. Try again."); }
    finally { setLoadingClip(false); }
  }

  function toggleCompare() {
    setCompare(!compare);
    setCompareSession(false);
    setClip("");
    setTracks(undefined);
    setPlaying(false);
    setPlayStatus("");
  }

  return <section className="proof-media" aria-label="Proof media">
    <div className="media-heading">
      <h2>Proof media</h2>
      <div className="actions">
        {model.video && <Button onClick={clip ? () => setClip("") : loadRecording} disabled={loadingClip}>{clip ? "Show screenshots" : "Watch recording"}</Button>}
        {!clip && (model.frameCount > 0 || compare) && !(compare && comparison?.phase) && <Button onClick={play} disabled={starting}>{playing ? "Pause replay" : "Play replay"}</Button>}
        {compare && current?.hasBefore && other && !other.phase &&
          <Button onClick={() => { setCompareSession(!compareSession); setTracks(undefined); }} disabled={starting}>
            {compareSession ? "Before and after" : other.proof === proof ? "Compare attempts" : "Compare sessions"}
          </Button>}
        {comparison && <Button onClick={toggleCompare} aria-pressed={compare} disabled={starting}>{compare ? "Close comparison" : "Compare"}</Button>}
        {tracks && <Button onClick={() => { setPlaying(false); setTracks(undefined); onScrub(after); }}>Back to timeline</Button>}
      </div>
    </div>
    {clip ? <video className="proof-video" src={clip} controls playsInline preload="metadata" aria-label="Recorded session" /> : compare && comparison
      ? <div className="compare-media">
          <section><h3>{comparison.before}</h3>
            {paired && !tracks && !comparison.phase && <p className="compare-moment muted">Step {comparison.step} · {seconds(paired.offset)} in</p>}
            <FramePreview proof={comparison.proof} hasFrames call={call}
              atMs={before} step={comparison.step} selectedStep={comparison.step} phase={comparison.phase} /></section>
          <section><h3>{comparison.after}</h3>
            {paired && !tracks && !comparison.phase && <p className="compare-moment muted">Step {comparison.afterStep} · {seconds(paired.offset)} in</p>}
            <FramePreview proof={proof} hasFrames call={call}
              atMs={after} step={comparison.afterStep} selectedStep={comparison.afterStep} phase={comparison.phase ? "after" : undefined} /></section>
        </div>
      : <FramePreview proof={proof} hasFrames={model.frameCount > 0} call={call}
          atMs={after} step={tracks ? undefined : scopedStep} selectedStep={step} />}
    <Notice>{playStatus}</Notice>
  </section>;
}

type Pairable = { afterStep: number; beforeFromMs?: number; beforeToMs?: number | null };

/**
 * Pairs the selected moment with the same point in the earlier attempt: the same offset into the step,
 * clamped to each step's recorded span. Without the earlier step's span both sides use the selected time.
 */
export function pairMoment(steps: readonly Step[], comparison: Pairable, at: number) {
  const step = steps.find((item) => item.step === comparison.afterStep);
  const clamp = (value: number, from: number, to: number | null | undefined) => Math.max(from, to == null ? value : Math.min(to, value));
  const after = step ? clamp(at, step.fromMs, step.toMs) : at;
  const offset = step ? after - step.fromMs : 0;
  const before = comparison.beforeFromMs === undefined ? after
    : clamp(comparison.beforeFromMs + offset, comparison.beforeFromMs, comparison.beforeToMs);
  return { before, after, offset };
}

function lowerBound(samples: readonly Sample[], at: number) {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].atMs < at) low = mid + 1;
    else high = mid;
  }
  return low;
}

function nearest(samples: readonly Sample[], at: number) {
  const next = lowerBound(samples, at);
  if (next === 0) return next;
  if (next === samples.length || at - samples[next - 1].atMs <= samples[next].atMs - at) return next - 1;
  return next;
}

function sampleForStep(samples: readonly Sample[], step: Step, end: number) {
  let peak = -1;
  const stop = step.toMs ?? end;
  for (let index = lowerBound(samples, step.fromMs); index < samples.length; index++) {
    const sample = samples[index];
    if (sample.atMs > stop) break;
    if (peak === -1 || sample.frameMs > samples[peak].frameMs) peak = index;
  }
  return peak;
}

type StepGroup = { first: Step; last: Step; left: number; right: number };

function layoutStepGroups(steps: readonly Step[], width: number, end: number, minimum: number) {
  const groups: StepGroup[] = [];
  if (width < minimum) return groups;
  for (const step of steps) {
    const left = Math.max(0, Math.min(width - minimum, Math.round(step.fromMs / end * width)));
    const right = Math.min(width, Math.round((step.toMs ?? end) / end * width));
    const previous = groups.at(-1);
    if (previous && left < previous.left + minimum + 1) {
      previous.last = step;
      previous.right = Math.max(previous.right, right);
    } else {
      groups.push({ first: step, last: step, left, right });
    }
  }
  return groups;
}

function StepRail({ steps, samples, end, budget, selected, onSelect }: {
  steps: readonly Step[];
  samples: readonly Sample[];
  end: number;
  budget: number;
  selected?: Step;
  onSelect: (step: Step) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const pointer = useRef<{ id: number; x: number; dragging: boolean } | null>(null);
  const largestStep = steps.reduce((max, { step }) => Math.max(max, step), 0);
  const digitCount = String(largestStep).length;
  const minimum = Math.max(24, (2 * digitCount + 1) * 6 + 4);
  const groups = useMemo(() => layoutStepGroups(steps, width, end, minimum), [steps, width, end, minimum]);
  const selectedGroup = selected && groups.find(({ first, last }) =>
    selected.fromMs >= first.fromMs && selected.fromMs <= last.fromMs);
  const peaks = useMemo(() => new Map(groups.map(({ first, last }) => [
    first.step, samples[sampleForStep(samples, { ...first, toMs: last.toMs }, end)],
  ])), [end, groups, samples]);

  useLayoutEffect(() => {
    const view = rail.current;
    if (!view) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  function scrub(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width) return;
    const at = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * end;
    const item = steps.findLast(({ fromMs }) => fromMs <= at) ?? steps[0];
    if (item) onSelect(item);
  }

  return (
    <ChoiceGroup ref={rail} className="step-markers" aria-label="Step markers"
      value={selectedGroup ? [String(selectedGroup.first.step)] : []} deselectable={false} loop={false}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        pointer.current = { id: event.pointerId, x: event.clientX, dragging: false };
        if (event.pointerType !== "touch" && event.currentTarget === event.target) scrub(event);
      }}
      onPointerMove={(event) => {
        const active = pointer.current;
        if (!active || active.id !== event.pointerId || !event.buttons) return;
        active.dragging ||= Math.abs(event.clientX - active.x) > 4;
        if (active.dragging) scrub(event);
      }}
      onPointerUp={(event) => {
        if (event.pointerType === "touch" && event.currentTarget === event.target && pointer.current) scrub(event);
        pointer.current = null;
      }}
      onPointerLeave={() => { pointer.current = null; }}
      onPointerCancel={() => { pointer.current = null; }}>
      {groups.map((group, index) => {
        const { first, last, left, right } = group;
        const nextLeft = groups[index + 1]?.left ?? width + 1;
        const size = Math.max(minimum, Math.min(nextLeft, right) - left - 1);
        const peak = peaks.get(first.step);
        const over = peak && peak.frameMs > budget;
        const range = first !== last;
        const label = range ? `${first.step}–${last.step}` : first.step;
        function pick() {
          if (selectedGroup !== group) onSelect(first);
        }
        return (
          <ChoiceChip key={first.step} value={String(first.step)} data-step-range={range || undefined}
            aria-label={range ? `Steps ${first.step} to ${last.step}` : `Step ${first.step} · ${recorded(first.intent)}`}
            aria-description={range ? "Use Previous step and Next step to move through this group."
              : peak ? `${ms(peak.frameMs)}${over ? ", over budget" : ""}` : "No frame times in this step"}
            data-over={over ? "" : undefined} data-failed={!range && first.result === "fail" ? "" : undefined}
            style={{ insetInlineStart: left, inlineSize: size }}
            onFocus={pick} onClick={pick}>
            {label}
          </ChoiceChip>
        );
      })}
    </ChoiceGroup>
  );
}

function axisTicks(end: number) {
  const ideal = end / 5;
  const power = 10 ** Math.floor(Math.log10(ideal));
  const step = ([1, 2, 5, 10].find((unit) => unit * power >= ideal) ?? 10) * power;
  const ticks = [0];
  for (let tick = step; tick <= end - step * 0.55; tick += step) ticks.push(tick);
  return [...ticks, end];
}

function TimeAxis({ end }: { end: number }) {
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = axis.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="time-axis" aria-hidden="true" ref={axis}>
      {axisTicks(end).filter((tick) => tick === 0 || tick === end || (1 - tick / end) * width >= 48).map((tick) =>
        <span key={tick} style={{ insetInlineStart: `${tick / end * 100}%` }}>
          {Number((tick / 1000).toPrecision(3))} s
        </span>)}
    </div>
  );
}

export type TimelineSelection = { index: number; explicitStep?: Step; atMs?: number };

export function initialSelection(model: TimelineViewModel): TimelineSelection {
  const { samples, steps } = model;
  const issue = model.issues?.[0];
  if (issue) return issueSelection(model, issue);
  return {
    index: samples.reduce((peak, sample, index) => peak === -1 || sample.frameMs > samples[peak].frameMs ? index : peak, -1),
    explicitStep: samples.length ? undefined : steps[0],
  };
}

function issueSelection(model: TimelineViewModel, issue: ProofIssue): TimelineSelection {
  const step = model.steps.find((item) => item.step === issue.step);
  return {
    index: issue.atMs === null || model.samples.length === 0 ? -1 : nearest(model.samples, issue.atMs),
    explicitStep: step, atMs: issue.atMs ?? step?.fromMs,
  };
}

function stepAt(steps: readonly Step[], at: number) {
  return steps.findLast((item) => item.fromMs <= at && (item.toMs === null || at <= item.toMs));
}

export function selectedStep(model: TimelineViewModel, selection: TimelineSelection) {
  return selection.explicitStep ?? stepAt(model.steps, selection.atMs ?? model.samples[selection.index]?.atMs ?? 0);
}

function StepChevron({ next }: { next?: boolean }) {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <path d={next ? "m4.5 2.5 3.5 3.5-3.5 3.5" : "m7.5 2.5-3.5 3.5 3.5 3.5"} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export function Timeline({ model, call, selection, onSelect }: {
  model: TimelineViewModel;
  call: ToolCall;
  selection: TimelineSelection;
  onSelect: (selection: TimelineSelection) => void;
}) {
  const { samples, steps } = model;
  const [charts, setCharts] = useState<Awaited<ReturnType<typeof loadChart>>>();
  useEffect(() => {
    if (!samples.length) return;
    let mounted = true;
    void afterShellPaint(loadChart).then((value) => {
      if (mounted) setCharts(value);
    });
    return () => { mounted = false; };
  }, [samples.length]);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const end = steps.reduce((last, step) => Math.max(last, step.toMs ?? step.fromMs), Math.max(1, samples.at(-1)?.atMs ?? 0));
  const { index, explicitStep } = selection;
  const sample = samples[index];
  const at = selection.atMs ?? sample?.atMs ?? explicitStep?.fromMs ?? 0;
  const step = selectedStep(model, selection);
  const preview = previewIndex === null ? null : samples[previewIndex];
  const shownSample = preview ?? sample;
  const shownStep = preview ? stepAt(steps, preview.atMs) : step;
  const overBy = shownSample ? shownSample.frameMs - model.proof.frameBudgetMs : 0;
  const over = overBy > 0;
  const issues = model.issues ?? briefIssues(model.proof);
  const [allIssues, setAllIssues] = useState(false);
  const zoom = useRef<HTMLDivElement>(null);

  function showIssue(issue: ProofIssue) {
    setPreviewIndex(null);
    onSelect(issueSelection(model, issue));
    zoom.current?.scrollIntoView({ block: "nearest" });
  }

  function selectSample(next: number) {
    if ((next === index && !explicitStep) || !samples[next]) return;
    onSelect({ index: next });
  }
  function selectStep(item: Step) {
    setPreviewIndex(null);
    if (item !== explicitStep) onSelect({ index: sampleForStep(samples, item, end), explicitStep: item });
  }
  const currentStep = step ? steps.indexOf(step) : -1;

  return (
    <>
      <h2 className="sr-only">Timeline</h2>
      <div className="timeline-layout">
      <div className="timeline-main">
      {!!issues.length && <section className="issue-panel" aria-label="Issues">
        <h2>{issues.length === 1 ? "1 issue" : `${issues.length} issues`}</h2>
        <ul>{issues.slice(0, allIssues ? undefined : 3).map((issue, index) => <li key={index}>
          {issue.atMs !== null || issue.step !== null
            ? <Button aria-current={issue.atMs === at || undefined} onClick={() => showIssue(issue)}>{issueLine(issue)}<span aria-hidden="true">↗</span></Button>
            : <span>{issueLine(issue)}</span>}
        </li>)}</ul>
        {issues.length > 3 && <Button onClick={() => setAllIssues(!allIssues)}>{allIssues ? "Show fewer issues" : "Show all issues"}</Button>}
      </section>}
      {(samples.length > 0 || steps.length > 0) && <div className="readout" data-preview={preview ? "" : undefined}>
        <div className="step-readout">
          {steps.length > 0 && <div className="step-nav">
            <Button aria-label="Previous step" disabled={currentStep < 1} onClick={() => selectStep(steps[currentStep - 1])}><StepChevron /></Button>
            <Button aria-label="Next step" disabled={currentStep >= steps.length - 1} onClick={() => selectStep(steps[currentStep + 1])}><StepChevron next /></Button>
          </div>}
          <div className="step-text">
            <strong title={shownStep ? recorded(shownStep.intent) : undefined}>
              {shownStep ? `${shownStep.step} · ${recorded(shownStep.intent)}` : "Frame time"}
            </strong>
            <span className="muted">{preview && "Hover preview · "}{seconds(shownSample?.atMs ?? at)} elapsed</span>
          </div>
        </div>
        {samples.length > 0 && <div className="frame-measurement">
          <strong className="measurement" data-over={over ? "" : undefined}>{shownSample ? ms(shownSample.frameMs) : "—"}</strong>
          <span className="budget-state">{shownSample ? over ? `${ms(overBy)} over budget` : "Within budget" : "No frame times in this step"}</span>
        </div>}
      </div>}
      <div className="instrument" ref={zoom}>
        {samples.length > 0 ? (
          <div className="plot">
            {charts
              ? <charts.FrameChart samples={samples} budgetMs={model.proof.frameBudgetMs} selectedIndex={index}
                  domainStartMs={0} domainEndMs={end} onPreviewIndex={setPreviewIndex} onSelectIndex={selectSample} />
              : <div className="plot-placeholder" />}
            <FrameTimeSlider index={index === -1 ? nearest(samples, at) : index} count={samples.length} format={(position) => {
              const item = samples[position];
              return item ? `${seconds(item.atMs)}, ${ms(item.frameMs)}` : "";
            }} onSelect={selectSample} />
          </div>
        ) : <Notice>No frame times were recorded.</Notice>}
        {steps.length > 0 && <StepRail steps={steps} samples={samples} end={end}
          budget={model.proof.frameBudgetMs} selected={step} onSelect={selectStep} />}
        {(samples.length > 0 || steps.length > 0) && <TimeAxis end={end} />}
      </div>
      </div>
      <ProofMedia model={model} call={call} at={at} step={step?.step}
        scopedStep={explicitStep?.step} onScrub={(next) => onSelect({ index: samples.length ? nearest(samples, next) : -1, atMs: next })} />
      </div>
      <Events call={call} proof={model.proof.proof} />
    </>
  );
}
