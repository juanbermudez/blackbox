import { featureTitle, issueLine, numberSessions, renderHuman, sessionDetail, verdictDisplay } from "./human.js";
import type { Timeline } from "./reader.js";

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function renderProofComment(view: Timeline, proofUrl?: string) {
  const link = proofUrl === undefined ? undefined : new URL(proofUrl);
  if (link && (link.protocol !== "https:" || link.username || link.password))
    throw new Error("The proof link must be an HTTPS URL without credentials");
  const [title, ...lines] = renderHuman(view).split("\n");
  const md = (value: string) => escape(value).replaceAll(/([\\`*_{}[\]()#+.!|~-])/gu, "\\$1").replaceAll("@", "&#64;");
  return [`### ${md(title)}`, "", ...lines.filter(Boolean).map((line) => `- ${md(line)}`),
    ...(link ? ["", `[Open proof](<${link.href}>)`] : [])].join("\n");
}

export function renderProofHtml(view: Timeline, screenshot?: { mimeType: string; data: Uint8Array }) {
  const label = featureTitle(view.proof.feature);
  const issues = view.issues ?? [];
  const data = screenshot && ["image/png", "image/jpeg", "image/webp"].includes(screenshot.mimeType)
    ? `data:${screenshot.mimeType};base64,${Buffer.from(screenshot.data).toString("base64")}` : undefined;
  const headline = verdictDisplay(view.proof).label;
  const summary = renderHuman({ ...view, issues: [] }).split("\n").slice(1);
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'">
<title>${escape(label)} · Blackbox</title>
<style>
  :root { color-scheme: light dark; --ink: light-dark(#242320,#faf9f5); --paper: light-dark(#fff,#252523); --signal: light-dark(#bb4000,#fb864d); }
  body { max-width: 48rem; margin: 2rem auto; padding: 0 1rem; color: var(--ink); background: var(--paper); font: 1rem/1.55 Geist, system-ui, sans-serif; overflow-wrap: anywhere; }
  h1 { line-height: 1.15; } h2 { font-size: 1.15rem; } strong { color: var(--signal); }
  img { display: block; max-width: 100%; max-height: 32rem; } li { margin-block: .4em; }
</style>
<main><h1>${escape(label)}</h1><p><strong>${escape(headline)}</strong></p>
${issues.length ? `<h2>Issues</h2><ul>${issues.map((issue) => `<li>${data && issue === issues.find(({ atMs }) => atMs !== null) ? `<a href="#proof-screenshot">${escape(issueLine(issue))}</a>` : escape(issueLine(issue))}</li>`).join("")}</ul>` : ""}
${data ? `<h2 id="proof-screenshot">Proof screenshot</h2><img alt="Screenshot from the proof" src="${data}">` : ""}
${summary.map((line) => `<p>${escape(line)}</p>`).join("")}
<details><summary>Steps</summary><ol>${view.steps.map((step) =>
    `<li>${escape(step.intent)}<br>Expected · ${escape(step.expected)}<br>Observed · ${escape(step.observed ?? "No result recorded")}</li>`).join("")}</ol></details>
${view.sessions?.length ? `<h2>Sessions</h2><ul>${numberSessions(view.sessions).map((session) => `<li>Session ${session.number} · ${escape(session.date.slice(0, 16).replace("T", " "))} UTC · ${escape(sessionDetail(session, view.proof.proof))}</li>`).join("")}</ul>` : ""}
</main></html>`;
}
