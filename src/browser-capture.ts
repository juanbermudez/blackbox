import { randomUUID } from "node:crypto";
import { z } from "zod";
import { limits } from "./model.js";

export type BrowserCaptureReason =
  | "failed-check"
  | "long-frame"
  | "layout-shift"
  | "console-error"
  | "missed-budget";

type Timed = { atMs: number };
type StepTimed = Timed & { stepNo?: number };
type Image = Timed & { data: Uint8Array<ArrayBuffer>; mediaType: "image/jpeg" };

export interface BrowserCaptureSink {
  frame(input: Image): unknown;
  sample(input: StepTimed & { frameMs: number }): unknown;
  trigger(input: StepTimed & { reason: BrowserCaptureReason }): unknown;
  screenshot(input: Image & { stepNo: number; phase?: "before" | "after" }): unknown;
  event(input: StepTimed & { type: "console_error" | "anomaly"; summary: string }): unknown;
  drop?(count: number): unknown;
}

export interface BrowserCapture {
  setStep(stepNo?: number): void;
  /** Queue a masked screenshot, optionally waiting before changing the page. */
  checkpoint(stepNo: number, phase?: "before" | "after"): Promise<void>;
  trigger(reason: BrowserCaptureReason, stepNo?: number): void;
  stop(): Promise<void>;
}

type ProbeRequest = { key: string; stop: boolean };
type Reading = [timestamp: number, value: number];
type ProbeBatch = { at: number; frames: Reading[]; shifts: Reading[]; dropped: number };
type Probe = { drain(stop: boolean): ProbeBatch };
type ProbeWindow = Window & { [key: string]: Probe | undefined };
type ConsoleMessage = { type(): string };

type ScreenshotOptions<Locator> = {
  type: "jpeg";
  quality: number;
  scale: "css";
  timeout: number;
  style: string;
  mask: Locator[];
  maskColor: string;
};

export interface BrowserCapturePage<Locator> {
  evaluate(fn: (request: ProbeRequest) => ProbeBatch, request: ProbeRequest): Promise<unknown>;
  locator(selector: string): Locator;
  screenshot(options: ScreenshotOptions<Locator>): Promise<Uint8Array>;
  on(event: "console", listener: (message: ConsoleMessage) => void): unknown;
  on(event: "pageerror" | "close", listener: () => void): unknown;
  off(event: "console", listener: (message: ConsoleMessage) => void): unknown;
  off(event: "pageerror" | "close", listener: () => void): unknown;
}

const reading = z.tuple([z.number().nonnegative(), z.number().positive()]);
const probeBatch = z.object({
  at: z.number().nonnegative(),
  frames: z.array(reading).max(256),
  shifts: z.array(reading).max(256),
  dropped: z.number().int().nonnegative(),
});

function waitForProbe(work: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, 1_000);
    void work.then(
      () => { clearTimeout(timeout); resolve(); },
      (error: unknown) => { clearTimeout(timeout); reject(error); },
    );
  });
}

const privateElements = [
  "input", "textarea", "select", "[contenteditable]", "[role~='textbox' i]",
  "[role~='searchbox' i]", "[role~='combobox' i]", "[role~='spinbutton' i]",
  // Mask the entire embedded surface, even if its document cannot be inspected.
  "iframe", "frame", "fencedframe", "portal", "object", "embed",
].join(", ");
const screenshotStyle = `
${privateElements} {
  opacity: 0 !important;
  transition: none !important;
}
`;

// Playwright serializes this function into the main document.
function readProbe({ key, stop }: ProbeRequest): ProbeBatch {
  const target: Window = window;
  function hasProbe(value: Window): value is ProbeWindow {
    return key in value;
  }
  const existing = hasProbe(target) ? target[key] : undefined;
  if (existing) return existing.drain(stop);
  if (stop) return { at: performance.now(), frames: [], shifts: [], dropped: 0 };

  const frames: Reading[] = [];
  const shifts: Reading[] = [];
  let dropped = 0;
  let lastPoll = performance.now();
  let previous: number | undefined;
  let animation: number;
  let observer: PerformanceObserver | undefined;

  function record(queue: Reading[], timestamp: number, value: number) {
    if (queue.length < 256) queue.push([timestamp, value]);
    else dropped++;
  }

  function disconnect() {
    cancelAnimationFrame(animation);
    observer?.disconnect();
    Reflect.deleteProperty(target, key);
  }

  function frame(timestamp: number) {
    if (timestamp - lastPoll > 5_000) {
      disconnect();
      return;
    }
    if (previous !== undefined && timestamp > previous) record(frames, timestamp, timestamp - previous);
    previous = timestamp;
    animation = requestAnimationFrame(frame);
  }

  function recordShifts(entries: PerformanceEntry[]) {
    for (const entry of entries) {
      if ("value" in entry && typeof entry.value === "number" && entry.value > 0) {
        record(shifts, entry.startTime, entry.value);
      }
    }
  }

  if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
    observer = new PerformanceObserver((list) => recordShifts(list.getEntries()));
    observer.observe({ type: "layout-shift" });
  }
  animation = requestAnimationFrame(frame);
  Object.defineProperty(target, key, {
    configurable: true,
    value: {
      drain: (done: boolean): ProbeBatch => {
        if (observer) recordShifts(observer.takeRecords());
        lastPoll = performance.now();
        const batch = { at: lastPoll, frames: frames.splice(0), shifts: shifts.splice(0), dropped };
        dropped = 0;
        if (done) disconnect();
        return batch;
      },
    } satisfies Probe,
  });
  return { at: lastPoll, frames: [], shifts: [], dropped: 0 };
}

export async function startBrowserCapture<Locator>(
  { page, capture, now }: {
    page: BrowserCapturePage<Locator>;
    capture: BrowserCaptureSink;
    now: () => number;
  },
): Promise<BrowserCapture> {
  const key = `__agentEvidence_${randomUUID()}`;
  const startedAt = now();
  const steps: StepTimed[] = [{ atMs: startedAt }];
  const mask = [page.locator(privateElements)];
  const checkpoints: { step: number; phase?: "before" | "after" }[] = [];
  let stepNo: number | undefined;
  let stopping = false;
  let timingClosed = false;
  let poll: Promise<void> | undefined;
  let images: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  let failure: { error: unknown } | undefined;

  const report = (summary: string, atMs = now(), step = stepNo) =>
    capture.event({ atMs, type: "anomaly", summary, stepNo: step });
  const rememberFailure = (error: unknown) => { failure ??= { error }; };

  function stepAt(atMs: number) {
    return steps.findLast((step) => step.atMs <= atMs)?.stepNo;
  }

  async function collect(stop: boolean) {
    let result: ReturnType<typeof probeBatch.safeParse>;
    try {
      result = probeBatch.safeParse(await page.evaluate(readProbe, { key, stop }));
    } catch {
      return; // Navigation or a closed page can invalidate the execution context.
    }
    if (!result.success || timingClosed) return;
    const batch = result.data;
    const receivedAt = now();
    const timeOf = (timestamp: number) => Math.max(startedAt, receivedAt - Math.max(0, batch.at - timestamp));
    for (const [timestamp, frameMs] of batch.frames) {
      const atMs = timeOf(timestamp);
      capture.sample({ atMs, frameMs, stepNo: stepAt(atMs) });
    }
    for (const [timestamp] of batch.shifts) {
      const atMs = timeOf(timestamp);
      capture.trigger({ atMs, reason: "layout-shift", stepNo: stepAt(atMs) });
    }
    if (batch.dropped) {
      capture.drop?.(batch.dropped);
      report(`Browser timing buffer dropped ${batch.dropped} readings`, receivedAt);
    }
  }

  function pollTimings() {
    poll ??= collect(false).catch(rememberFailure).finally(() => { poll = undefined; });
    return poll;
  }

  async function takeImage(checkpoint?: (typeof checkpoints)[number]) {
    const step = checkpoint?.step;
    const atMs = now();
    let data: Uint8Array;
    try {
      data = await page.screenshot({
        type: "jpeg", quality: 55, scale: "css", timeout: 1_000,
        mask, maskColor: "#171717", style: screenshotStyle,
      });
    } catch {
      if (step !== undefined) report("Masked browser checkpoint unavailable", atMs, step);
      return;
    }
    if (data.byteLength === 0 || data.byteLength > limits.frameBytes) {
      if (step !== undefined) report("Masked browser checkpoint outside image size limit", atMs, step);
      return;
    }
    const bytes = data.buffer instanceof ArrayBuffer
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const image: Image = { atMs, data: bytes, mediaType: "image/jpeg" };
    if (step === undefined) capture.frame(image);
    else capture.screenshot({ ...image, stepNo: step, phase: checkpoint?.phase });
}
  function scheduleImage(periodic: boolean) {
    if (images) return images;
    if (!periodic && !checkpoints.length) return Promise.resolve();
    images = Promise.resolve().then(async () => {
      try {
        await takeImage(checkpoints.shift());
        while (checkpoints.length) await takeImage(checkpoints.shift());
      } catch (error) {
        rememberFailure(error);
      } finally {
        images = undefined;
      }
    });
    return images;
  }

  function consoleError(summary: string) {
    if (stopping) return;
    const atMs = now();
    try {
      capture.event({ atMs, type: "console_error", summary, stepNo });
      capture.trigger({ atMs, reason: "console-error", stepNo });
    } catch (error) {
      rememberFailure(error);
    }
  }

  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error") consoleError("Browser console error");
  };
  const onPageError = () => consoleError("Uncaught browser exception");
  const onClose = () => { void stop().catch(rememberFailure); };

  function stop() {
    if (stopped) return stopped;
    stopping = true;
    clearInterval(timingTimer);
    clearInterval(imageTimer);
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
    page.off("close", onClose);
    const cleanupTimings = (async () => { await poll; await collect(true); })().catch(rememberFailure);
    stopped = Promise.all([
      waitForProbe(cleanupTimings).then(() => { timingClosed = true; }),
      images,
    ]).then(() => {
      if (failure) throw failure.error;
    });
    return stopped;
  }

  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("close", onClose);
  const timingTimer = setInterval(pollTimings, 250).unref();
  const imageTimer = setInterval(() => scheduleImage(true), 1_000).unref();
  await waitForProbe(pollTimings());
  if (!stopping) scheduleImage(true);

  return {
    setStep(step) {
      if (stopping || step === stepNo) return;
      stepNo = step;
      steps.push({ atMs: now(), stepNo });
      if (steps.length > 256) steps.shift();
    },
    checkpoint(step, phase) {
      if (stopping) return Promise.resolve();
      if (checkpoints.length >= 32) {
        capture.drop?.(1);
        report("Browser checkpoint queue full", now(), step);
        return Promise.resolve();
      }
      checkpoints.push({ step, phase });
      return scheduleImage(false);
    },
    trigger(reason, step = stepNo) {
      if (!stopping) capture.trigger({ atMs: now(), reason, stepNo: step });
    },
    stop,
  };
}
