const prefix = "mcp__plugin_agent-evidence_agent-evidence__";
const proofTool = prefix + "evidence_show_proof";
const freshnessTool = prefix + "evidence_show_freshness";
const paneId = "agent-evidence";
const freshnessStates = [
  ["fresh", "Fresh", "success"],
  ["stale", "Stale", "warning"],
  ["source", "Source only", "subtle"],
  ["blocked", "Blocked", "warning"],
  ["failed", "Failed", "error"],
];

function jsonView(text) {
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return;
  try { return JSON.parse(text); } catch { return; }
}

function viewFor(tool, output) {
  if ((tool !== proofTool && tool !== freshnessTool) || output?.isError) return;
  const blocks = Array.isArray(output) ? output : Array.isArray(output?.content) ? output.content : [];
  const view = output?.structuredContent ?? jsonView(output) ??
    blocks.filter((block) => block?.type === "text").map((block) => jsonView(block.text))
      .find((value) => value?.version === 1) ?? output;
  if (view?.version !== 1) return;
  if (tool === proofTool && view.kind === "Timeline" && view.proof?.version === 1 &&
      view.proof.kind === "ProofCard" && Array.isArray(view.steps) && Array.isArray(view.samples)) return view;
  if (tool === freshnessTool && view.kind === "FreshnessMap" && Array.isArray(view.features)) return view;
}

const clean = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
const round = (value) => Number(value.toFixed(2));
const ms = (value) => round(value) + " ms";
const text = (Text, value, style) => Text({ ...style, children: [clean(value)] });
const column = (Box, children) => Box({ flexDirection: "column", children });

function proofCard({ Box, Text, Button }, card, open, keySuffix) {
  const slowest = card.slowestFrameMs == null ? "No samples" : ms(card.slowestFrameMs);
  const verdictColor = { "verified-live": "success", failed: "error", blocked: "warning" }[card.verdict] ?? "subtle";
  return column(Box, [
    text(Text, card.feature, { bold: true }),
    text(Text, card.verdict, { color: verdictColor }),
    text(Text, "Build " + card.commit.slice(0, 7) + (card.dirty ? " (dirty)" : "")),
    text(Text, "Steps passed " + card.passed + " of " + card.steps),
    text(Text, "Slowest frame " + slowest, { color: card.slowestFrameMs > card.frameBudgetMs ? "warning" : "text" }),
    text(Text, "Errors " + card.errorCount),
    Button({ key: "open-timeline" + keySuffix, label: "Open timeline", onPress: () => open("timeline") }),
    Button({ key: "show-steps" + keySuffix, label: "Show steps", onPress: () => open("steps") }),
  ]);
}

function peakBuckets(samples, count) {
  const start = samples[0].atMs;
  const span = samples.at(-1).atMs - start || 1;
  const buckets = Array(count).fill(null);
  for (const sample of samples) {
    const index = Math.min(count - 1, Math.floor((sample.atMs - start) / span * count));
    if (!buckets[index] || sample.frameMs > buckets[index].frameMs) buckets[index] = sample;
  }
  return buckets;
}

function frameChart({ Svg, Text }, { surface, props }, samples, selected, budget) {
  const summary = "Frame time chart, " + samples.length + " samples from " +
    ms(samples[0].atMs) + " to " + ms(samples.at(-1).atMs) + ", " + ms(budget) + " budget";
  const canDrawSvg = (surface === "desktop" || surface === "vscode") && typeof Svg === "function";
  const width = canDrawSvg ? 96 : Math.max(1, Math.min(props.bodyColumns ?? 32, 48));
  const buckets = peakBuckets(samples, width);
  const peak = buckets.reduce((max, sample) => Math.max(max, sample?.frameMs ?? 0), Math.max(1, budget));
  if (!canDrawSvg) {
    const levels = "▁▂▃▄▅▆▇█";
    return text(Text, buckets.map((sample) => sample ? levels[Math.round(sample.frameMs / peak * 7)] : " ").join(""));
  }
  const start = samples[0].atMs;
  const span = samples.at(-1).atMs - start || 1;
  const x = (sample) => round(6 + (sample.atMs - start) / span * 388);
  const y = (value) => round(68 - value / peak * 62);
  const points = buckets.filter(Boolean).map((sample) => x(sample) + "," + y(sample.frameMs)).join(" ");
  const budgetY = y(budget);
  const marker = '<circle cx="' + x(selected) + '" cy="' + y(selected.frameMs) + '" r="3" fill="#4d83c3"/>';
  const source = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 74">' +
    '<line x1="6" x2="394" y1="' + budgetY + '" y2="' + budgetY + '" stroke="#b9741e" stroke-dasharray="4 3"/>' +
    '<polyline points="' + points + '" fill="none" stroke="#4d83c3" stroke-width="2"/>' + marker + "</svg>";
  return Svg({ key: "frame-chart", source, alt: summary, height: 74 });
}

function stepRows(Text, steps) {
  if (!steps.length) return [text(Text, "No recorded steps.", { dimColor: true })];
  return steps.flatMap((step) => [
    text(Text, step.step + ". " + step.intent + " · " + (step.result ?? "pending"), { bold: true }),
    text(Text, "Expected " + step.expected),
    text(Text, "Observed " + (step.observed ?? "No observation"), { dimColor: true }),
  ]);
}

function timeline(api, e, current, redraw) {
  const { Box, Text, Button } = api;
  const { model: view, mode } = current;
  const { proof, samples, steps } = view;
  const children = [
    text(Text, proof.feature, { bold: true }),
    text(Text, proof.verdict + " · " + proof.commit.slice(0, 7)),
  ];
  if (proof.prerequisite) children.push(text(Text, "Prerequisite · " + proof.prerequisite));
  if (mode === "timeline") {
    children.push(text(Text, view.frameCount + " frames kept · " + view.frameBytes + " bytes"));
    const machine = view.moments?.find((moment) => typeof moment.machineLine === "string")?.machineLine;
    if (machine) children.push(text(Text, machine, { dimColor: true }));
    if (samples.length) {
      const sample = samples[current.sampleIndex];
      const budget = proof.frameBudgetMs;
      children.push(
        text(Text, "Frame times · " + ms(budget) + " budget", { bold: true }),
        frameChart(api, e, samples, sample, budget),
        text(Text, "Sample " + (current.sampleIndex + 1) + " of " + samples.length + " · " +
          ms(sample.frameMs) + " at " + ms(sample.atMs) + (sample.frameMs > budget ? " · over budget" : ""),
        { color: sample.frameMs > budget ? "warning" : "text" }),
      );
      const move = (index) => () => { current.sampleIndex = index; redraw(); };
      if (current.sampleIndex > 0) {
        children.push(Button({ key: "previous-sample", label: "Previous sample", onPress: move(current.sampleIndex - 1) }));
      }
      if (current.sampleIndex + 1 < samples.length) {
        children.push(Button({ key: "next-sample", label: "Next sample", onPress: move(current.sampleIndex + 1) }));
      }
    } else children.push(text(Text, "No frame-time samples.", { dimColor: true }));
  }
  children.push(...stepRows(Text, steps));
  return column(Box, children);
}

function freshnessSummary(Text, features) {
  const counts = new Map();
  for (const { state } of features) counts.set(state, (counts.get(state) ?? 0) + 1);
  const legend = freshnessStates
    .filter(([state]) => counts.has(state))
    .map(([state, label]) => counts.get(state) + " " + label.toLowerCase());
  return text(Text, [features.length + " features", ...legend].join(" · "));
}

function freshness({ Box, Text, Button }, map, open, keySuffix) {
  return column(Box, [
    text(Text, "Freshness map", { bold: true }),
    freshnessSummary(Text, map.features),
    Button({ key: "open-freshness" + keySuffix, label: "Open freshness map", onPress: () => open("freshness") }),
  ]);
}

function freshnessPane({ Box, Text }, map) {
  return column(Box, [
    freshnessSummary(Text, map.features),
    ...map.features.flatMap((feature) => {
      const [, label, color] = freshnessStates.find(([state]) => state === feature.state) ?? ["", "Unknown", "subtle"];
      const row = [text(Text, feature.feature + " · " + label, { bold: true, color })];
      if (feature.commit) row.push(text(Text, "Build " + feature.commit.slice(0, 7), { dimColor: true }));
      if (feature.recipeChanged) row.push(text(Text, "Recipe changed"));
      for (const file of feature.changedFiles) row.push(text(Text, file));
      if (feature.prerequisite) row.push(text(Text, "Prerequisite · " + feature.prerequisite));
      return row;
    }),
  ]);
}

function resultCard($, e, model, select, keySuffix = "") {
  const open = async (mode) => {
    const samples = model.samples ?? [];
    const sampleIndex = samples.reduce((peak, sample, index) =>
      sample.frameMs > samples[peak].frameMs ? index : peak, 0);
    select({ mode, model, sampleIndex });
    await $.ui.open({ id: paneId, title: { timeline: "Timeline", steps: "Recorded steps", freshness: "Freshness map" }[mode] });
    $.ui.invalidate("ui.render");
  };
  const api = $.ui.resolve(e);
  return model.kind === "Timeline"
    ? proofCard(api, model.proof, open, keySuffix)
    : freshness(api, model, open, keySuffix);
}

export function register(on) {
  let current;
  const completed = new Map();
  const select = (value) => { current = value; };
  const resultModel = (tool, id, output) => {
    const stored = completed.get(id);
    return viewFor(tool, output) ?? (stored && stored.tool === tool ? stored.model : undefined);
  };
  for (const tool of [proofTool, freshnessTool]) {
    on("tool.call", { tool }, async ($, e, next) => {
      const result = await next(e);
      const model = !result.isError && !result.deny &&
        (viewFor(tool, result.result) ?? viewFor(tool, result.content) ?? viewFor(tool, result.text));
      if (e.tool_use_id && model) {
        completed.set(e.tool_use_id, { tool, model });
        if (completed.size > 32) completed.delete(completed.keys().next().value);
        $.ui.invalidate("ui.render");
      }
      return result;
    });
  }
  on("ui.render", { component: "ToolResult" }, ($, e, next) => {
    const { tool, output, isErrored, isExpanded, tool_use_id: id } = e.props;
    if (isErrored || isExpanded) return next(e);
    const model = resultModel(tool, id, output);
    if (!model) return next(e);
    return resultCard($, e, model, select);
  });
  on("ui.render", { component: "ToolGroup" }, async ($, e, next) => {
    const { calls, isCallsOnly, isExpanded } = e.props;
    // A collapsed terminal MCP group has no standalone ToolResult render site.
    if (e.surface !== "terminal" || !isCallsOnly || isExpanded) return next(e);
    const cards = [];
    for (const [index, call] of calls.entries()) {
      if (call.isRunning || call.isErrored || call.isInterrupted) continue;
      const model = resultModel(call.tool, call.tool_use_id, call.output);
      if (model) cards.push(resultCard($, e, model, select, "-" + index));
    }
    if (!cards.length) return next(e);
    const { Box } = $.ui.resolve(e);
    return column(Box, [await next(e), ...cards]);
  });
  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== paneId || !current) return next(e);
    const api = $.ui.resolve(e);
    return current.mode === "freshness"
      ? freshnessPane(api, current.model)
      : timeline(api, e, current, () => $.ui.invalidate("ui.render"));
  });
}
