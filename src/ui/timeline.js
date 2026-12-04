import { badge, button, bytes, ms, node, notice, proofHeader, recorded, seconds } from "./dom.js";

function svg(tag, attributes) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function machineLine(moment) {
  if (!moment) return null;
  if (typeof moment.machineLine === "string") return moment.machineLine;
  try {
    const { load, swap } = JSON.parse(moment.machine);
    const fields = [];
    if (Number.isFinite(load)) fields.push(`load ${load}`);
    if (Number.isFinite(swap)) fields.push(`swap ${swap} GB`);
    return fields.join(" · ");
  } catch {
    return null;
  }
}

function eventSection(call, proof) {
  let next = 0;
  const rows = node("ol", { class: "event-rows", role: "list" });
  const status = notice("");
  const label = "Untrusted recorded content";
  const heading = node("h2", {}, "Events");
  const marker = node("p", { class: "muted" }, label);
  const load = button("Show events", async () => {
    if (load.getAttribute("aria-disabled") === "true") return;
    load.setAttribute("aria-disabled", "true");
    status.textContent = "Loading events…";
    try {
      const page = await call("evidence_events_page", { proof, after: next, limit: 20 });
      if (page.isError || page.structuredContent?.kind !== "events" ||
        page.structuredContent.proof !== proof || !Array.isArray(page.structuredContent.rows)) throw new Error();
      const { rows: events, next: cursor } = page.structuredContent;
      for (const event of events) {
        const capture = event.capture;
        rows.append(node("li", {},
          node("strong", {}, `${seconds(event.ms)} · ${recorded(event.kind)}`),
          event.summary == null ? null : node("p", {}, recorded(event.summary)),
          capture ? node("p", { class: "capture" }, `${recorded(capture.source)} · ${recorded(capture.text)}${capture.truncated ? " … (truncated)" : ""}`) : null,
        ));
      }
      next = cursor;
      marker.hidden = rows.childElementCount === 0;
      status.textContent = rows.childElementCount === 0 ? "No recorded events."
        : next === null ? "End of recorded events." : "";
      if (next === null) {
        if (document.activeElement === load) heading.focus();
        load.hidden = true;
      } else {
        load.textContent = "Load more events";
      }
    } catch {
      status.textContent = "Could not load recorded events.";
    } finally {
      load.removeAttribute("aria-disabled");
    }
  });
  heading.tabIndex = -1;
  marker.hidden = true;
  return node("section", { class: "events" }, heading, marker, rows, load, status);
}

function stepList(steps) {
  const list = node("ol", { class: "step-list", role: "list" });
  for (const step of steps) {
    list.append(node("li", {},
      node("div", { class: "step-heading" },
        node("h3", {}, `${step.step}. ${recorded(step.intent)}`),
        badge({ pass: "Passed", fail: "Failed", skip: "Skipped" }[step.result] ?? "Incomplete",
          { pass: "fresh", fail: "failed" }[step.result] ?? "source"),
      ),
      node("div", { class: "muted" }, `${recorded(step.surface)} · ${seconds(step.fromMs)}`),
      node("dl", {}, ...[["Action", step.action], ["Expected", step.expected], ["Observed", step.observed]]
        .flatMap(([term, value]) => value == null ? [] : [node("dt", {}, term), node("dd", { class: "capture" }, recorded(value))])),
    ));
  }
  return node("section", { id: "steps" }, node("h2", {}, "Steps"), steps.length
    ? node("div", {}, node("p", { class: "muted" }, "Untrusted recorded content"), list)
    : notice("No recorded steps."));
}

function plotView(samples, start, span, budget, activate) {
  const plot = node("div", { class: "plot" });
  const position = (atMs) => (atMs - start) / span;
  const top = Math.max(1, budget, samples.reduce((max, sample) => Math.max(max, sample.frameMs), 0) * 1.08);
  const yAt = (frameMs) => 98 - frameMs / top * 94;
  const line = svg("svg", { "aria-hidden": "true", viewBox: "0 0 1000 100", preserveAspectRatio: "none" });
  const yBudget = yAt(budget);
  const curve = samples.map(({ atMs, frameMs }, index) => {
    const x = position(atMs) * 1000;
    const y = yAt(frameMs);
    if (index === 0) return `M ${x} ${y}`;
    const previous = samples[index - 1];
    const middle = (x + position(previous.atMs) * 1000) / 2;
    return `C ${middle} ${yAt(previous.frameMs)} ${middle} ${y} ${x} ${y}`;
  }).join(" ");
  line.append(svg("line", { x1: 0, y1: yBudget, x2: 1000, y2: yBudget, class: "budget-line" }),
    svg("path", { class: "sample-line", d: curve }));
  const label = node("span", { class: "budget-label" }, `${ms(budget)} budget`);
  label.style.top = `${yBudget}%`;
  const cursor = node("span", { class: "plot-cursor", "aria-hidden": "true" });
  const dot = node("span", { class: "plot-dot", "aria-hidden": "true" });
  const range = node("input", {
    class: "plot-range", type: "range", min: 0, max: samples.length - 1,
    "aria-label": "Frame time", "aria-description": "Use arrow keys to move between recorded samples.",
  });
  range.addEventListener("input", () => activate(Number(range.value)));
  const pointer = (event) => {
    const bounds = plot.getBoundingClientRect();
    const time = start + span * ((event.clientX - bounds.left) / bounds.width);
    activate(nearest(samples, time));
  };
  plot.addEventListener("pointerdown", pointer);
  plot.addEventListener("pointermove", (event) => {
    if (event.pointerType === "mouse" || event.buttons) pointer(event);
  });
  plot.append(line, label, cursor, dot, range);
  return {
    plot,
    highlight(index) {
      const sample = samples[index];
      const left = `${position(sample.atMs) * 100}%`;
      cursor.style.left = left;
      dot.style.left = left;
      dot.style.top = `${yAt(sample.frameMs)}%`;
      dot.toggleAttribute("data-over", sample.frameMs > budget);
      range.value = index;
      range.setAttribute("aria-valuetext", `${seconds(sample.atMs)}, ${ms(sample.frameMs)}`);
    },
  };
}

function nearest(samples, at) {
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid].atMs < at) low = mid + 1;
    else high = mid;
  }
  return low && at - samples[low - 1].atMs <= samples[low].atMs - at ? low - 1 : low;
}

const frameTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

function frameView(model, call) {
  const preview = node("div", { class: "frame", role: "status" });
  const timestamp = node("strong", {});
  const figure = node("figure", {},
    preview,
    node("figcaption", {}, timestamp, node("span", { class: "muted" },
      `${model.frameCount} ${model.frameCount === 1 ? "frame" : "frames"} kept · ${bytes(model.frameBytes)}`)),
  );
  let timer;
  let selection = 0;

  function update(args, atMs) {
    const current = ++selection;
    clearTimeout(timer);
    timestamp.textContent = seconds(atMs);
    if (!model.frameCount) {
      preview.replaceChildren("No kept frames.");
      return;
    }
    preview.replaceChildren("Loading frame…");
    timer = setTimeout(async () => {
      try {
        const result = await call("evidence_frame", { proof: model.proof.proof, ...args });
        if (current !== selection) return;
        if (result.isError) throw new Error();
        const { atMs: keptAt, step, digest } = result.structuredContent ?? {};
        const image = result.content?.find((part) => part.type === "image" && frameTypes.has(part.mimeType));
        if (image && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data) && Number.isFinite(keptAt) &&
          (step === null || Number.isFinite(step)) && /^[a-f0-9]{64}$/.test(digest)) {
          const img = node("img", { alt: `Untrusted recorded frame at ${seconds(keptAt)}` });
          img.addEventListener("error", () => {
            if (selection === current) preview.replaceChildren("Recorded frame could not be displayed.");
          });
          img.src = `data:${image.mimeType};base64,${image.data}`;
          preview.replaceChildren(img);
          timestamp.textContent = seconds(keptAt);
        } else {
          const text = result.content?.find((part) => part.type === "text")?.text;
          preview.replaceChildren(text ? recorded(text) : "No displayable frame at this position.");
        }
      } catch {
        if (current === selection) preview.replaceChildren("Could not load recorded frame.");
      }
    }, 80);
  }

  return { figure, update, dispose() { ++selection; clearTimeout(timer); } };
}

export function timelineView(model, section, changeSection, call) {
  const steps = [...model.steps].sort((left, right) => left.fromMs - right.fromMs);
  const samples = [...model.samples].sort((left, right) => left.atMs - right.atMs);
  const start = Math.min(steps[0]?.fromMs ?? Infinity, samples[0]?.atMs ?? Infinity);
  const end = steps.reduce((last, step) => Math.max(last, step.toMs ?? step.fromMs), samples.at(-1)?.atMs ?? 0);
  const span = Math.max(1, end - start);
  const box = node("section", { class: "timeline" }, proofHeader(model.proof));
  const toolbar = node("nav", { class: "section-buttons", "aria-label": "Proof views" },
    ...[["timeline", "Timeline"], ["steps", "Steps"]].map(([id, label]) => button(label, () => changeSection(id), {
      "aria-pressed": String(id === section),
    })),
  );
  box.append(toolbar);
  const body = node("div", { class: "timeline-body" });
  box.append(body);
  if (section === "steps") {
    body.append(stepList(steps));
    return { box, focus: body.querySelector("h2") };
  }

  const frame = frameView(model, call);
  const measurement = node("strong", { class: "measurement" });
  const context = node("p", { class: "muted" });
  const machine = node("span", {});
  const markers = node("div", { class: "step-markers", role: "group", "aria-label": "Step markers" });
  const spread = steps.every((step, index) => index === 0 || (step.fromMs - steps[index - 1].fromMs) >= span * 0.18);
  markers.classList.toggle("positioned", spread);
  let selectedIndex;
  let selectedStep;
  const chart = samples.length ? plotView(samples, start, span, model.proof.frameBudgetMs, selectSample) : null;
  const marks = steps.map((step) => {
    const marker = button(String(step.step), () => {
      if (samples.length) {
        const inside = samples.filter((sample) => sample.atMs >= step.fromMs && sample.atMs <= (step.toMs ?? end));
        const peak = inside.reduce((best, sample) => sample.frameMs > best.frameMs ? sample : best, inside[0] ?? samples[nearest(samples, step.fromMs)]);
        selectSample(samples.indexOf(peak), step);
      } else {
        selectSample(-1, step);
      }
    }, { "aria-label": `Step ${step.step} · ${recorded(step.intent)}`, "aria-pressed": "false" });
    if (spread) marker.style.setProperty("--position", `${(step.fromMs - start) / span * 100}%`);
    return marker;
  });
  markers.append(...marks);

  function selectSample(index, explicitStep) {
    const sample = samples[index];
    const at = explicitStep?.fromMs ?? sample?.atMs ?? (Number.isFinite(start) ? start : 0);
    const step = explicitStep ?? steps.findLast((item) => item.fromMs <= at && (item.toMs === null || at <= item.toMs));
    if (selectedIndex === index && selectedStep === explicitStep) return;
    selectedIndex = index;
    selectedStep = explicitStep;
    context.textContent = step ? `Untrusted recorded step · ${recorded(step.intent)}` : "Frame time";
    measurement.textContent = sample ? ms(sample.frameMs) : "—";
    measurement.toggleAttribute("data-over", !!sample && sample.frameMs > model.proof.frameBudgetMs);
    if (sample) chart.highlight(index);
    marks.forEach((mark, position) => {
      mark.setAttribute("aria-pressed", String(steps[position] === step));
      mark.toggleAttribute("data-over", steps[position] === step && measurement.hasAttribute("data-over"));
    });
    machine.textContent = machineLine(model.moments.find((moment) => moment.step === step?.step)
      ?? model.moments.find((moment) => moment.step === null));
    frame.update(explicitStep ? { step: explicitStep.step } : { atMs: at }, at);
  }

  body.append(node("h2", { class: "sr-only" }, "Timeline"),
    node("p", { class: "recording-label muted" }, "Untrusted recorded content"), frame.figure,
    node("div", { class: "readout" }, context, measurement),
    chart?.plot ?? notice("No frame-time samples."), markers,
    node("div", { class: "timeline-footer muted" },
      node("span", {}, `${steps.length} ${steps.length === 1 ? "step" : "steps"} · ${seconds(Number.isFinite(start) ? end - start : 0)}`),
      machine, node("span", {}, `${model.proof.errorCount} ${model.proof.errorCount === 1 ? "error" : "errors"}`)),
    eventSection(call, model.proof.proof),
  );
  const peak = samples.reduce((best, sample, index) => sample.frameMs > samples[best].frameMs ? index : best, 0);
  selectSample(samples.length ? peak : -1, samples.length ? undefined : steps[0]);
  return { box, focus: body.querySelector("h2"), dispose: frame.dispose };
}
