import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { button, ms, node, notice, proofHeader } from "./dom.js";
import { freshnessView } from "./freshness.js";
import { timelineView } from "./timeline.js";

const root = document.querySelector("#evidence");
const app = new App({ name: "Blackbox", version: "1.0.0" }, {
  availableDisplayModes: ["inline", "fullscreen"],
});
let model;
let mode = "inline";
let canExpand = false;
let section = "timeline";
let expanding = false;
let focusOnOpen = false;
let dispose;
let version = 0;

function proofCard(proof, expandable) {
  const over = proof.slowestFrameMs != null && proof.slowestFrameMs > proof.frameBudgetMs;
  const stats = [
    ["Build", `${proof.commit?.slice(0, 7) ?? "—"}${proof.dirty ? " · dirty" : ""}`, proof.commit],
    ["Steps passed", `${proof.passed} of ${proof.steps}`],
    ["Slowest frame", proof.slowestFrameMs == null ? "—" : ms(proof.slowestFrameMs),
      Number.isFinite(proof.frameBudgetMs) ? `${ms(proof.frameBudgetMs)} budget` : null, over],
    ["Errors", proof.errorCount == null ? "—" : String(proof.errorCount)],
  ];
  const card = node("section", { class: "card proof-card" }, proofHeader(proof),
    node("dl", { class: "stats" }, ...stats.map(([label, value, title, warning]) =>
      node("div", { class: "stat", "data-over": warning ? "" : null }, node("dt", {}, label), node("dd", { title }, value)),
    )),
  );
  if (expandable) {
    card.append(node("div", { class: "actions" },
      button("Open timeline", () => open("timeline"), { class: "primary" }),
      button("Show steps", () => open("steps")),
    ));
  }
  return card;
}

function render(moveFocus = false) {
  dispose?.();
  dispose = undefined;
  if (!model) return;
  const expanded = mode === "fullscreen";
  let focus;
  let view;
  if (model.kind === "FreshnessMap") {
    view = freshnessView(model, expanded, canExpand ? () => open("map") : null);
  } else if (model.kind === "Timeline" && expanded) {
    const timeline = timelineView(model, section, (next) => {
      if (section !== next) {
        section = next;
        render(true);
      }
    }, (name, args) => app.callServerTool({ name, arguments: args }));
    ({ box: view, focus, dispose } = timeline);
  } else {
    view = proofCard(model.kind === "Timeline" ? model.proof : model, canExpand && model.kind === "Timeline");
  }
  root.dataset.mode = mode;
  root.replaceChildren(view, node("p", { id: "mode-status", class: "notice", role: "status" }));
  if (moveFocus) {
    focus ??= view.querySelector('.freshness-grid [tabindex="0"]') ?? view.querySelector("h1");
    if (focus.tagName !== "BUTTON") focus.tabIndex = -1;
    focus.focus();
  }
}

function setMode(next) {
  if (next !== "inline" && next !== "fullscreen") return false;
  if (mode === next) return false;
  mode = next;
  const focus = mode === "fullscreen" && focusOnOpen;
  focusOnOpen = false;
  render(focus);
  return true;
}

async function open(next) {
  if (expanding || !canExpand || mode !== "inline") return;
  const requestVersion = version;
  expanding = true;
  focusOnOpen = true;
  if (next !== "map") section = next;
  let expanded = false;
  try {
    const { mode: accepted } = await app.requestDisplayMode({ mode: "fullscreen" });
    if (requestVersion !== version) return;
    expanded = accepted === "fullscreen" || mode === "fullscreen";
    if (expanded) setMode("fullscreen");
  } catch {
    if (requestVersion !== version) return;
    expanded = mode === "fullscreen";
  } finally {
    if (requestVersion === version) expanding = false;
  }
  if (!expanded) {
    focusOnOpen = false;
    const status = document.querySelector("#mode-status");
    if (status) status.textContent = "The host kept this view inline.";
  }
}

function applyContext() {
  const context = app.getHostContext();
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  for (const side of ["top", "right", "bottom", "left"]) {
    const pixels = context.safeAreaInsets?.[side];
    root.style.setProperty(`--safe-${side}`, Number.isFinite(pixels) ? `${Math.max(0, pixels)}px` : "0px");
  }
  const available = context.availableDisplayModes?.includes("fullscreen") ?? false;
  const changed = canExpand !== available;
  canExpand = available;
  if (!setMode(context.displayMode) && changed) render();
}

app.addEventListener("hostcontextchanged", applyContext);
app.ontoolresult = (result) => {
  ++version;
  expanding = false;
  focusOnOpen = false;
  section = "timeline";
  model = result.structuredContent;
  try {
    if (result.isError || model?.version !== 1 || !["ProofCard", "Timeline", "FreshnessMap"].includes(model.kind)) {
      throw new Error();
    }
    render();
  } catch {
    dispose?.();
    dispose = undefined;
    model = undefined;
    root.replaceChildren(notice("No supported evidence view was returned."));
  }
};
app.ontoolcancelled = () => {
  ++version;
  expanding = false;
  focusOnOpen = false;
  model = undefined;
  dispose?.();
  dispose = undefined;
  root.replaceChildren(notice("The evidence request was cancelled."));
};
app.onteardown = async () => {
  ++version;
  dispose?.();
  return {};
};
if (window.parent !== window) {
  app.connect().then(applyContext).catch(() => {
    root.replaceChildren(notice("Could not connect to the MCP Apps host."));
  });
}
