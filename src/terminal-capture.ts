import { spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { constants } from "node:os";
import { limits, sampleSeries } from "./model.js";
import type { Capture, Entry } from "./model.js";

export type CaptureSink = { enqueue(item: Entry): boolean };

export type TerminalCaptureOptions = Pick<SpawnOptions, "cwd" | "env" | "signal"> & {
  sink: CaptureSink;
  stepNo?: number;
  command: string;
  args?: readonly string[];
  stdin?: "inherit" | "ignore" | number;
  output?: "inherit" | "ignore";
  transcript?: "timing";
};

export type TerminalResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

function timingTranscript(start: number) {
  const term = { cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 };
  let text = JSON.stringify({ version: 3, term }) + "\n";
  let previousMs = 0;
  let truncated = false;

  function append(code: "o" | "x", data: string, reserve: number): void {
    const elapsedMs = Math.round(performance.now() - start);
    const line = JSON.stringify([(elapsedMs - previousMs) / 1000, code, data]) + "\n";
    if (text.length + line.length + reserve > limits.captureBytes) {
      truncated = true;
      return;
    }
    text += line;
    previousMs = elapsedMs;
  }

  return {
    output() {
      // An empty output event marks the timing without keeping output or echoed input.
      if (!truncated) append("o", "", 64);
    },
    finish({ code, signal }: TerminalResult): Capture {
      if (code !== null) append("x", String(code), 0);
      else if (signal !== null) append("x", String(128 + constants.signals[signal]), 0);
      return { source: "transcript", text, truncated };
    },
  };
}

/** Run a command directly. Timing transcript mode observes output through pipes. */
export async function captureTerminal(options: TerminalCaptureOptions): Promise<TerminalResult> {
  const { sink, stepNo, command, args = [], cwd, env, signal, stdin = "inherit", output = "inherit" } = options;
  const start = performance.now();
  const transcript = options.transcript === "timing" ? timingTranscript(start) : undefined;
  let result: TerminalResult;
  try {
    result = await new Promise<TerminalResult>((resolve, reject) => {
      const out = transcript ? "pipe" : output;
      const child = spawn(command, args, { cwd, env, signal, shell: false, stdio: [stdin, out, out] });
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
      if (transcript) {
        child.stdout?.on("data", transcript.output);
        child.stderr?.on("data", transcript.output);
        if (output === "inherit") {
          child.stdout?.pipe(process.stdout, { end: false });
          child.stderr?.pipe(process.stderr, { end: false });
        }
      }
    });
  } catch (error) {
    try {
      const durationMs = performance.now() - start;
      sink.enqueue({ kind: "event", stepNo, type: "anomaly",
        summary: JSON.stringify({ surface: "cli", outcome: "error", durationMs }) });
      sink.enqueue({ kind: "sample", stepNo, ...sampleSeries.terminal, value: durationMs });
    } catch {
      // Preserve the original spawn error if recording also fails.
    }
    throw error;
  }
  const durationMs = performance.now() - start;
  sink.enqueue({
    kind: "event", stepNo, type: transcript ? "transcript" : "timing",
    summary: JSON.stringify({ surface: "cli", ...result, durationMs }),
    capture: transcript?.finish(result),
  });
  sink.enqueue({ kind: "sample", stepNo, ...sampleSeries.terminal, value: durationMs });
  return result;
}
