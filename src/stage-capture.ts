import { elapsedMs, frameBudgetMs, limits, sampleSeries } from "./model.js";
import type { Entry } from "./model.js";

type Frame = Omit<Extract<Entry, { kind: "ring-frame" }>, "kind" | "reason">;
type Screenshot = Omit<Extract<Entry, { kind: "screenshot" }>, "kind" | "atMs"> & { atMs: number };
type CaptureEvent = Omit<Extract<Entry, { kind: "event" }>, "kind" | "atMs"> & { atMs: number };
type Trigger = Pick<Extract<Entry, { kind: "ring-frame" }>, "atMs" | "reason" | "stepNo">;
type Window = Trigger & { start: number; end: number };
type RingFrame = Frame & { kept: boolean };

const ringMs = 30_000;
const beforeMs = 10_000;
const afterMs = 5_000;
const sampleMs = 1_000;

export class StageCapture {
  private readonly ring: RingFrame[] = [];
  private windows: Window[] = [];
  private latestFrameSlot = -1;
  private latestFrameMs = -1;

  constructor(private readonly options: {
    writer: { enqueue(entry: Entry): boolean; noteDropped?(count: number): void };
    captureLevel: "verdict" | "events" | "frames";
  }) {}

  get pendingUntilMs(): number {
    return this.windows.reduce((until, window) => Math.max(until, window.end), 0);
  }

  frame(frame: Frame): void {
    if (this.options.captureLevel !== "frames") return;
    const time = elapsedMs.parse(frame.atMs);
    const slot = Math.floor(time / sampleMs);
    if (slot <= this.latestFrameSlot) return;
    this.latestFrameSlot = slot;
    this.latestFrameMs = time;
    while (this.ring[0]?.atMs <= time - ringMs) this.ring.shift();
    this.windows = this.windows.filter((window) => window.end >= time);
    const pending = this.windows.find((window) => window.start <= time);
    const bytes = frame.data.byteLength <= limits.frameBytes ? new Uint8Array(frame.data) : new Uint8Array();
    const retained = { ...frame, data: bytes, kept: false };
    this.ring.push(retained);
    if (pending) this.keep(retained, pending);
  }

  sample({ atMs, frameMs, stepNo }: { atMs: number; frameMs: number; stepNo?: number }): void {
    if (this.options.captureLevel === "verdict") return;
    this.options.writer.enqueue({ kind: "sample", ...sampleSeries.frame, value: frameMs, atMs, stepNo });
    if (frameMs > frameBudgetMs) this.trigger({ atMs, stepNo, reason: "long-frame" });
  }

  trigger(trigger: Trigger): void {
    if (this.options.captureLevel === "verdict") return;
    const time = elapsedMs.parse(trigger.atMs);
    this.event({ atMs: time, stepNo: trigger.stepNo, type: "anomaly", summary: trigger.reason });
    if (this.options.captureLevel !== "frames") return;
    const window = { ...trigger, start: time - beforeMs, end: time + afterMs };
    for (const frame of this.ring) {
      if (frame.atMs >= window.start && frame.atMs <= window.end) this.keep(frame, trigger);
    }
    if (window.end < this.latestFrameMs) return;
    const previous = this.windows.at(-1);
    if (previous && previous.reason === window.reason && previous.stepNo === window.stepNo &&
        previous.start <= window.end && window.start <= previous.end) {
      previous.start = Math.min(previous.start, window.start);
      previous.end = Math.max(previous.end, window.end);
    } else {
      this.windows.push(window);
    }
  }

  screenshot(screenshot: Screenshot): void {
    if (this.options.captureLevel === "frames") this.options.writer.enqueue({ kind: "screenshot", ...screenshot });
  }

  event(event: CaptureEvent): void {
    if (this.options.captureLevel !== "verdict") this.options.writer.enqueue({ kind: "event", ...event });
  }

  drop(count: number): void {
    if (this.options.captureLevel !== "verdict") this.options.writer.noteDropped?.(count);
  }

  private keep(frame: RingFrame, trigger: Trigger): void {
    if (frame.kept) return;
    frame.kept = true;
    const { atMs, data, mediaType } = frame;
    this.options.writer.enqueue({ kind: "ring-frame", atMs, data, mediaType,
      stepNo: frame.stepNo ?? trigger.stepNo, reason: trigger.reason });
  }
}
