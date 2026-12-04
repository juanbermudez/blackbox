import { sampleSeries } from "./model.js";
import type { CaptureSink } from "./terminal-capture.js";

export type HttpCaptureOptions = {
  sink: CaptureSink;
  stepNo?: number;
  /** The static route from the router or API contract, e.g. /orders/{id}. */
  routeTemplate: string;
  input: Parameters<typeof fetch>[0];
  init?: RequestInit;
  /** Request size in bytes when already known by the caller. */
  requestBytes?: number;
};

function advertisedResponseBytes(response: Response, method: string): number | null {
  if (method === "HEAD" || [204, 205, 304].includes(response.status)) return 0;
  const length = response.headers.get("content-length");
  if (length === null || !/^\d+$/.test(length)) return null;
  const size = Number(length);
  return Number.isSafeInteger(size) ? size : null;
}

const standardMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "QUERY"]);

/** Time fetch through the response headers, leaving the response stream with the caller. */
export async function captureHttp(options: HttpCaptureOptions): Promise<Response> {
  const { sink, stepNo, routeTemplate, input, init, requestBytes = null } = options;
  if (routeTemplate.length > 256 || !/^\/(?!\/)[A-Za-z0-9/._\-:{}*+~]*$/.test(routeTemplate)) {
    throw new TypeError("Expected a static HTTP route template");
  }
  if (requestBytes !== null && (!Number.isSafeInteger(requestBytes) || requestBytes < 0)) {
    throw new TypeError("Expected a nonnegative HTTP request byte count");
  }

  const start = performance.now();
  let method: string | null = null;
  let response: Response;
  try {
    const request = new Request(input, init);
    const verb = request.method.toUpperCase();
    method = standardMethods.has(verb) ? verb : "OTHER";
    response = await fetch(request);
  } catch (error) {
    try {
      const durationMs = performance.now() - start;
      sink.enqueue({ kind: "event", stepNo, type: "anomaly", summary: JSON.stringify({
        surface: "http", routeTemplate, method, status: null, durationMs,
        requestBytes, responseBytes: null,
      }) });
      sink.enqueue({ kind: "sample", stepNo, ...sampleSeries.http, value: durationMs });
    } catch {
      // Preserve the original HTTP error if recording also fails.
    }
    throw error;
  }
  const durationMs = performance.now() - start;
  sink.enqueue({ kind: "event", stepNo, type: "timing", summary: JSON.stringify({
    surface: "http", routeTemplate, method, status: response.status, durationMs,
    requestBytes, responseBytes: advertisedResponseBytes(response, method ?? ""),
  }) });
  sink.enqueue({ kind: "sample", stepNo, ...sampleSeries.http, value: durationMs });
  return response;
}
