import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright-core";
import { stressViews } from "./fixtures/desktop-stress.mjs";

const [html, fixtures] = await Promise.all([
  readFile(new URL("../dist/ui/evidence.html", import.meta.url), "utf8"),
  readFile(new URL("./fixtures/desktop-views.json", import.meta.url), "utf8").then(JSON.parse),
]);
const [card, timeline, freshness] = fixtures.map(({ model }) => model);
const clip = (await readFile(new URL("./fixtures/clip.webm", import.meta.url))).toString("base64");
const compareProof = "fixture-earlier-session";
Object.assign(timeline.proof, { outcome: "The follow-up stays in the thread after reload.",
  context: { environment: "local", data: "seed", mocked: ["payments"] },
  coverage: { feature: card.feature, checks: [], ways: [
    { id: "sidebar", label: "From the sidebar", state: "proven" },
    { id: "shortcut", label: "With the keyboard shortcut", state: "stale" },
  ] },
});
timeline.issues = [{ kind: "frame", step: 3, atMs: 2500, title: "Slow frame", detail: "134 ms over the 50 ms budget (184 ms)" }];
// Two sessions in the same minute: the rows must still read differently.
timeline.sessions = [
  { proof: card.proof, date: "2026-12-04T14:00:40.000Z", verdict: "verified-live", issueCount: 1, sameBuild: true },
  { proof: compareProof, date: "2026-12-04T14:00:05.000Z", verdict: "verified-live", issueCount: 0, sameBuild: false },
];
timeline.comparison = { proof: compareProof, step: 3, afterStep: 3, before: "Earlier session", after: "Selected session",
  beforeFromMs: 1800, beforeToMs: 2400 };
const browserPath = process.env.EVIDENCE_CHROMIUM_PATH;
const shotsDir = process.env.EVIDENCE_MCP_APP_SCREENSHOTS;
const timingsPath = process.env.EVIDENCE_MCP_APP_TIMINGS;

test("the built resource embeds its assets and blocks external connections", () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const digest = createHash("sha256").update(script).digest("base64");
  assert.ok(html.includes(`default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; img-src data:`));
  const icon = /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)">/;
  const encoded = html.match(icon)?.[1];
  assert.ok(encoded);
  assert.match(Buffer.from(encoded, "base64").toString("utf8"), /Blackbox — Flight Case/);
  assert.equal(/<(?:link|script|iframe|img)\s+[^>]*(?:src|href)\s*=/i.test(html.replace(icon, "")), false);
});

async function setup(context, resource = html) {
  const page = await context.newPage();
  await page.setContent(`<style>
    body { margin: 0 }
    main { width: 440px; height: 190px; padding: 0; color: #373630; font: 13px system-ui;
      background: #faf9f5; border: 1px solid #d9d8d0; border-radius: 10px; overflow: hidden; }
    header { padding: 6px 10px; border-bottom: 1px solid #d9d8d0; }
    section { display: grid; grid-template-columns: 92px 1fr; height: 100%; }
    aside { background: #efeee8; padding: 12px; }
    aside i, article i { display: block; width: 94%; background: #d9d8d0; height: 6px; border-radius: 4px; margin-bottom: 11px; }
    article { padding: 11px; } article i { width: 65%; } article p { text-align: right; padding: 9px; background: #d6e4f6; border-radius: 9px; }
  </style><main><header>Recorded browser frame · fixture</header><section><aside><i></i><i></i><i></i></aside>
  <article><i></i><i></i><p>Also add the retry test</p><i></i></article></section></main>`);
  const png = (await page.locator("main").screenshot()).toString("base64");
  await page.locator("header").evaluate((header) => { header.textContent = "Recorded browser frame · earlier fixture"; });
  await page.locator("article p").evaluate((bubble) => { bubble.textContent = "Sending…"; bubble.style.opacity = ".45"; });
  const earlierPng = (await page.locator("main").screenshot()).toString("base64");

  await page.setContent(`<!doctype html><style>
    body { margin: 0; background: #f5f4ed; color: #141413; font: 14px system-ui; }
    body.dark { background: #262624; color: #faf9f5; color-scheme: dark; }
    header { padding: 13px 24px; background: #eeede6; border-bottom: 1px solid #d9d8d0; font-weight: 650; }
    .dark header { background: #20201d; border-color: #42423d; }
    .context { margin: 38px auto 15px; max-width: 930px; padding-inline: 10px; }
    iframe { border: 0; display: block; width: min(930px, 100%); height: 650px; margin: 12px auto; }
    iframe.panel { width: min(448px, 100%); height: 840px; margin: 0 0 0 auto; }
    iframe.wide { width: 100%; height: 840px; }
  </style><header>Agent evidence</header><p class="context">Evidence for the selected build</p>`);
  await page.evaluate(({ html, png, earlierPng, proof, earlier, clip }) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.srcdoc = html;
    const state = window.fixture = { requests: [], refuse: false };
    let hostContext;
    let model;
    const send = (message) => iframe.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    const notify = (method, params) => send({ method, params });
    state.change = (changes) => {
      hostContext = { ...hostContext, ...changes };
      document.body.classList.toggle("dark", hostContext.theme === "dark");
      notify("ui/notifications/host-context-changed", changes);
    };
    state.open = (nextModel, theme, displayMode, modes, panel) => {
      model = nextModel;
      hostContext = { theme, displayMode, availableDisplayModes: modes, styles: { variables: {
        "--color-background-primary": theme === "dark" ? "#30302e" : "#fff",
      } } };
      state.panel = panel;
      iframe.className = displayMode === "inline" ? "" : panel ? "panel" : "wide";
      document.body.classList.toggle("dark", theme === "dark");
      document.body.append(iframe);
    };
    state.result = () => notify("ui/notifications/tool-result", { content: [], structuredContent: model });
    state.reload = () => { iframe.srcdoc = html + "\n"; };
    window.addEventListener("message", ({ source, data }) => {
      if (source !== iframe.contentWindow || data.jsonrpc !== "2.0") return;
      const { method, params, id } = data;
      state.requests.push({ method, params });
      switch (method) {
        case "ui/initialize":
          send({ id, result: { protocolVersion: params.protocolVersion, hostContext,
            hostInfo: { name: "Evidence test host", version: "1" }, hostCapabilities: { serverTools: {} } } });
          break;
        case "ui/notifications/initialized":
          state.result();
          break;
        case "ui/notifications/size-changed":
          if (hostContext.displayMode === "inline") iframe.style.height = `${params.height + 2}px`;
          break;
        case "ui/request-display-mode": {
          const displayMode = state.refuse ? hostContext.displayMode : params.mode;
          iframe.style.height = "";
          iframe.className = displayMode === "inline" ? "" : state.panel ? "panel" : "wide";
          send({ id, result: { mode: displayMode } });
          state.change({ displayMode });
          break;
        }
        case "tools/call": {
          const args = params.arguments;
          if (args.proof !== proof && args.proof !== earlier) throw new Error("Wrong fixture proof");
          if (params.name === "evidence_media") {
            send({ id, result: { content: [], structuredContent: args.video ? { clip: { type: "video/webm", data: clip } } : { times: [1500, 2500, 3000] } } });
          } else if (params.name === "evidence_session") {
            send({ id, result: { content: [], structuredContent: { ...model, proof: { ...model.proof,
              proof: earlier, slowestFrameMs: 40, issueCount: 0 }, issues: [], comparison: undefined } } });
          } else if (params.name === "evidence_frame") {
            send({ id, result: {
              content: [{ type: "text", text: "Screenshot" }, { type: "image", mimeType: "image/png",
                data: args.proof === earlier || args.phase === "before" ? earlierPng : png }],
              structuredContent: { atMs: args.atMs ?? 1000, step: args.step ?? null, digest: "c".repeat(64) },
            } });
          } else if (params.name === "evidence_events_page") {
            const next = args.after === 0 ? 1 : null;
            send({ id, result: { content: [], structuredContent: { proof, kind: "events", next, rows: [{
              seq: args.after + 1, ms: 2500, kind: "note", step: 3, summary: next ? "Fixture event" : "Fixture event two",
              capture: { source: "page", text: '<img src="https://invalid.example/recording" onerror="alert(1)">'
                + (next ? "" : " A long synthetic event. ".repeat(80)), trust: "untrusted" },
            }] } } });
          } else {
            throw new Error(`Unexpected app tool ${params.name}`);
          }
          break;
        }
      }
    });
  }, { html: resource, png, earlierPng, proof: timeline.proof.proof, earlier: compareProof, clip });
  return page;
}

async function open(page, model, { theme = "light", mode = "inline", modes = ["inline", "fullscreen"], panel = false } = {}) {
  await page.evaluate(({ model, theme, mode, modes, panel }) =>
    window.fixture.open(model, theme, mode, modes, panel), { model, theme, mode, modes, panel });
  const frame = page.frameLocator("iframe");
  await frame.locator(`main[data-mode="${mode}"]`).waitFor();
  return frame;
}

async function snapshot(page, name) {
  if (shotsDir) await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

test("measure the first rendered proof view in a fresh sandbox", { skip: !timingsPath || !browserPath }, async (t) => {
  const baselinePath = process.env.EVIDENCE_MCP_APP_BASELINE;
  const builds = baselinePath
    ? [["baseline", await readFile(baselinePath, "utf8")], ["current", html]]
    : [["current", html]];
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  t.after(() => browser.close());
  const samples = [];

  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, offline: true, reducedMotion: "reduce" });
    await context.addInitScript(() => {
      if (window === window.top) return;
      const observer = new MutationObserver(() => {
        if (!document.querySelector("#evidence h1, #evidence h2")) return;
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.documentElement.dataset.firstEvidenceRenderMs = String(performance.now());
        }));
      });
      observer.observe(document, { childList: true, subtree: true });
    });

    // Alternate order to reduce the effect of browser warm-up on the comparison.
    for (let trial = 0; trial < 5; trial++) {
      const ordered = trial % 2 === 0 ? builds : builds.toReversed();
      for (const [view, model, mode] of [["card", card, "inline"], ["timeline", timeline, "fullscreen"], ["freshness", freshness, "fullscreen"]]) {
        for (const [build, resource] of ordered) {
          const page = await setup(context, resource);
          const frame = await open(page, model, { theme: trial % 2 === 0 ? "light" : "dark", mode });
          const root = frame.locator("html[data-first-evidence-render-ms]");
          const ms = Number(await root.getAttribute("data-first-evidence-render-ms"));
          assert.ok(ms > 0);
          const frameReadyMs = view === "timeline"
            ? await frame.getByRole("img", { name: /Screenshot/ }).evaluate(async (image) => {
              await image.decode();
              return new Promise((painted) => {
                requestAnimationFrame(() => requestAnimationFrame(() => painted(performance.now())));
              });
            })
            : null;
          samples.push({ build, view, width, trial, ms, frameReadyMs });
          await page.close();
        }
      }
    }
    await context.close();
  }

  await writeFile(timingsPath, JSON.stringify({
    measurement: "iframe navigation to the second animation frame after the first proof heading mounts",
    browser: browser.version(),
    sizes: builds.map(([build, resource]) => ({
      build,
      bytes: Buffer.byteLength(resource),
      gzipBytes: gzipSync(resource).length,
    })),
    samples,
  }, null, 2) + "\n");
});

test("offline MCP Apps fixture through the browser and SDK handshake", { skip: !browserPath }, async (t) => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, offline: true, reducedMotion: "reduce" });
  const unexpected = [];
  const errors = [];
  context.on("request", (request) => {
    if (/^https?:/.test(request.url())) unexpected.push(request.url());
  });
  context.on("page", (page) => page.on("pageerror", (error) => errors.push(String(error))));

  for (const theme of ["light", "dark"]) {
    const page = await setup(context);
    const frame = await open(page, timeline, { theme, panel: true });
    assert.deepEqual(await page.evaluate(() => window.fixture.requests.find(({ method }) => method === "ui/initialize")
      .params.appCapabilities.availableDisplayModes), ["inline", "fullscreen"]);
    assert.equal(await frame.locator(".summary-issues li").count(), 1);
    assert.equal(await frame.locator(".badge").getAttribute("data-verdict"), card.verdict);
    assert.equal(await frame.getByRole("heading", { name: "Send follow up" }).count(), 1);
    await frame.getByText("Verified with issues", { exact: true }).waitFor();
    await frame.getByText(/134 ms over the 50 ms budget/).waitFor();
    assert.doesNotMatch(await frame.locator(".proof-card").innerText(), /a1c9e4f|sealed|machine|untrusted/i);
    assert.equal(await frame.locator("button").count(), 2);
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    assert.equal(await frame.locator("html").evaluate((html) => getComputedStyle(html).getPropertyValue("--color-background-primary").trim()),
      theme === "dark" ? "#30302e" : "#fff");
    await snapshot(page, `inline-${theme}`);

    await page.keyboard.press("Tab");
    assert.equal(await frame.locator(":focus").textContent(), "See issue proof");
    await page.keyboard.press("Enter");
    await frame.getByRole("img", { name: /Screenshot/ }).waitFor();
    await frame.locator("img").evaluate((image) => image.decode());
    await frame.locator(".evidence-frame-hit-target").waitFor();
    assert.equal(await frame.locator(".measurement").textContent(), "184.0 ms");
    assert.equal(await frame.locator(".timeline").evaluate((view) => view.getAnimations({ subtree: true }).length), 0);
    assert.doesNotMatch(await frame.locator("main").innerText(), /swap|SHA-256|bytes|untrusted/i);
    assert.equal(await page.locator("iframe").evaluate((element) => element.clientWidth), 448);
    await snapshot(page, `timeline-${theme}`);
    const slider = frame.getByRole("slider", { name: "Frame time" });
    await slider.press("ArrowRight");
    assert.equal(await frame.locator(".measurement").textContent(), "17.0 ms");
    await frame.getByRole("img", { name: "Screenshot at 3.0 s" }).waitFor();
    const marker = frame.getByRole("button", { name: "Step 2 · Type a follow-up" });
    await marker.press("Enter");
    assert.equal(await marker.getAttribute("aria-pressed"), "true");
    await frame.getByText("1.5 s elapsed").waitFor();
    await frame.getByRole("img", { name: "Screenshot at 1.5 s" }).waitFor();
    const calls = await page.evaluate(() => window.fixture.requests);
    assert.deepEqual(calls.find(({ method }) => method === "ui/request-display-mode").params, { mode: "fullscreen" });
    assert.deepEqual(calls.filter(({ params }) => params?.name === "evidence_frame").map(({ params }) => params.arguments), [
      { proof: card.proof, atMs: 2500, step: 3 }, { proof: card.proof, atMs: 3000 }, { proof: card.proof, atMs: 1500, step: 2 },
    ]);
    const plot = await frame.locator(".evidence-frame-hit-target").boundingBox();
    const pointer = { x: plot.x + plot.width * 0.98, y: plot.y + plot.height / 2 };
    await page.mouse.move(pointer.x, pointer.y);
    await frame.getByText("Hover preview · 4.5 s elapsed", { exact: true }).waitFor();
    await frame.getByRole("img", { name: "Screenshot at 1.5 s" }).waitFor();
    await page.mouse.click(pointer.x, pointer.y);
    await frame.getByRole("img", { name: "Screenshot at 4.5 s" }).waitFor();
    await frame.getByRole("button", { name: "Show events" }).press("Enter");
    await frame.getByRole("button", { name: "Load more events" }).press("Enter");
    await frame.getByText("End of recorded events.").waitFor();
    assert.equal(await frame.locator(".event-rows li").count(), 2);
    assert.match(await frame.locator(".event-rows").textContent(), /<img src="https:\/\/invalid\.example\/recording"/);
    assert.equal(await frame.locator(".event-rows img").count(), 0);
    await frame.getByRole("button", { name: "Show all" }).press("Enter");
    assert.equal(await frame.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded"), "true");
    assert.deepEqual(await page.evaluate(() => window.fixture.requests.filter(({ params }) =>
      params?.name === "evidence_events_page").map(({ params }) => params.arguments.after)), [0, 1]);
    await page.close();

    const mapPage = await setup(context);
    const map = await open(mapPage, freshness, { theme });
    await map.locator(".legend li").first().waitFor();
    assert.equal(await map.locator(".legend li").count(), 5);
    await map.getByRole("button", { name: "Open map" }).press("Enter");
    await map.locator(".freshness-grid button").first().waitFor();
    assert.equal(await map.locator(".freshness-grid button").count(), freshness.features.length);
    await map.getByText("1 file changed").first().waitFor();
    for (const column of [".badge", ".row-detail"]) {
      const leftEdges = await map.locator(`.freshness-rows ${column}`).evaluateAll((cells) =>
        cells.map((cell) => cell.getBoundingClientRect().left));
      assert.ok(leftEdges.length > 1);
      assert.equal(new Set(leftEdges).size, 1);
    }
    await snapshot(mapPage, `freshness-${theme}`);
    await map.getByRole("button", { name: "Results · Needs recheck" }).press("ArrowRight");
    assert.equal(await map.locator(":focus").getAttribute("aria-label"), "Edit · Source checked");
    await map.locator(":focus").press("ArrowRight");
    assert.match(await map.locator("#selected-feature").textContent(), /Signed-in device fixture/);
    await mapPage.evaluate(() => window.fixture.reload());
    await map.getByRole("button", { name: "Results · Needs recheck" }).and(map.locator('[aria-pressed="true"]')).waitFor();
    assert.equal(await mapPage.locator("iframe").evaluate((element) => element.clientWidth), 1280);
    await mapPage.close();

    const widePage = await setup(context);
    const wide = await open(widePage, { ...timeline, video: true }, { theme, mode: "fullscreen" });
    await wide.locator(".evidence-frame-hit-target").waitFor();
    await wide.getByRole("img", { name: "Screenshot at 2.5 s" }).waitFor();
    const bounds = await wide.locator(".evidence-frame-hit-target").boundingBox();
    assert.ok(bounds.width > 600);
    await snapshot(widePage, `1280-timeline-${theme}`);
    const layout = await wide.locator(".timeline-layout").boundingBox();
    assert.ok(layout.width > 1180, `Wide layout uses ${layout.width} px of 1280`);
    const media = await wide.locator(".proof-media").boundingBox();
    assert.ok(media.x > bounds.x + bounds.width, "The frame sits beside the chart at 1280 px");
    await wide.getByRole("button", { name: "Compare", exact: true }).click();
    await wide.locator(".compare-media img").nth(1).waitFor();
    const pairedCalls = await widePage.evaluate(() => window.fixture.requests
      .filter(({ params }) => params?.name === "evidence_frame").map(({ params }) => params.arguments).slice(-2));
    assert.deepEqual(pairedCalls.toSorted((a, b) => a.atMs - b.atMs), [
      { proof: compareProof, atMs: 2300, step: 3 }, { proof: card.proof, atMs: 2500, step: 3 },
    ]);
    assert.deepEqual(await wide.locator(".compare-media .frame-timestamp strong").allTextContents(), ["2.3 s", "2.5 s"]);
    assert.deepEqual(await wide.locator(".compare-moment").allTextContents(), ["Step 3 · 0.5 s in", "Step 3 · 0.5 s in"]);
    const sides = await wide.locator(".compare-media img").evaluateAll((images) => images.map((image) => image.src));
    assert.notEqual(sides[0], sides[1]);
    assert.ok((await wide.locator(".compare-media").boundingBox()).width > 1180);
    await snapshot(widePage, `1280-compare-${theme}`);
    await wide.getByRole("button", { name: "Play replay" }).click();
    await wide.getByRole("button", { name: "Pause replay" }).waitFor();
    await wide.getByRole("button", { name: "Pause replay" }).click();
    await wide.getByRole("button", { name: "Close comparison" }).click();
    await wide.getByRole("button", { name: "Watch recording" }).click();
    const video = wide.locator("video");
    await video.waitFor();
    assert.equal(await video.evaluate(async (element) => {
      await element.play();
      return Math.round(element.duration);
    }), 1);
    await wide.getByRole("button", { name: "Show screenshots" }).click();
    const rows = wide.locator(".sessions li");
    assert.deepEqual(await rows.locator("button").allTextContents(), ["Session 2", "Session 1"]);
    assert.deepEqual(await rows.locator(".session-detail").allTextContents(),
      ["Verified with 1 issue · This build", "Verified · Different build"]);
    const rowText = await rows.allInnerTexts();
    assert.equal(new Set(rowText).size, rowText.length);
    assert.equal(await wide.locator(".session-viewing").count(), 1);
    assert.equal(await rows.first().getAttribute("aria-current"), "true");
    assert.doesNotMatch(await wide.locator(".sessions").innerText(), /fixture-|[0-9a-f]{12}/);
    await wide.locator(".sessions").scrollIntoViewIfNeeded();
    await snapshot(widePage, `1280-sessions-${theme}`);
    await rows.nth(1).getByRole("button").click();
    await rows.nth(1).and(wide.locator("[aria-current]")).waitFor();
    assert.equal(await wide.locator(".session-viewing").count(), 1);
    await rows.first().getByRole("button").click();
    await wide.getByText("Verified with issues").first().waitFor();
    await wide.locator(".evidence-frame-hit-target").hover({ position: { x: bounds.width * 0.98, y: bounds.height / 2 } });
    await wide.getByText("Hover preview · 4.5 s elapsed", { exact: true }).waitFor();
    await wide.getByRole("img", { name: "Screenshot at 2.5 s" }).waitFor();
    await snapshot(widePage, `timeline-hover-wide-${theme}`);
    await wide.getByRole("tab", { name: "Timeline" }).hover();
    await wide.locator(".readout[data-preview]").waitFor({ state: "detached" });
    await wide.getByRole("tab", { name: "Steps" }).click();
    await wide.locator(".steps-accordion").waitFor();
    await snapshot(widePage, `1280-steps-${theme}`);
    await widePage.close();
  }

  const fallbackPage = await setup(context);
  const fallback = await open(fallbackPage, timeline);
  await fallbackPage.evaluate(() => { window.fixture.refuse = true; });
  await fallback.getByRole("button", { name: "Show steps" }).press("Enter");
  await fallback.getByText("The host kept this view inline.").waitFor();
  assert.equal(await fallback.locator(".summary-issues li").count(), 1);
  await fallbackPage.evaluate(() => { window.fixture.refuse = false; });
  await fallback.getByRole("button", { name: "Show steps" }).press("Enter");
  await fallback.getByRole("heading", { name: "5. Reload and read back" }).waitFor();
  await fallbackPage.setViewportSize({ width: 320, height: 760 });
  assert.equal(await fallback.locator("main").evaluate((element) => element.scrollWidth), 320);
  await fallbackPage.evaluate(() => window.fixture.change({ theme: "dark" }));
  await fallback.locator("html[data-theme=dark]").waitFor({ state: "attached" });
  await fallbackPage.close();

  const inlinePage = await setup(context);
  const inline = await open(inlinePage, card, { modes: ["inline"] });
  assert.equal(await inline.locator(".summary-issues li").count(), 1);
  assert.equal(await inline.locator("button").count(), 0);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
});

test("the card, timeline and freshness map fit a 390 px host in light and dark", { skip: !browserPath }, async (t) => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 900 }, deviceScaleFactor: 2, offline: true, reducedMotion: "reduce" });

  for (const theme of ["light", "dark"]) {
    const proofPage = await setup(context);
    const proof = await open(proofPage, timeline, { theme });
    await proof.getByRole("heading", { name: "Send follow up" }).waitFor();
    assert.equal(await proof.locator("main").evaluate((view) => view.scrollWidth), 390);
    await snapshot(proofPage, `390-card-${theme}`);

    await proof.getByRole("button", { name: "See issue proof" }).click();
    await proof.getByRole("img", { name: /Screenshot/ }).waitFor();
    await proof.locator(".evidence-frame-hit-target").waitFor();
    assert.equal(await proof.locator("main").evaluate((view) => view.scrollWidth), 390);
    await snapshot(proofPage, `390-timeline-${theme}`);
    await proof.getByRole("button", { name: "Compare", exact: true }).click();
    await proof.locator(".compare-media img").nth(1).waitFor();
    assert.equal(await proof.locator("main").evaluate((view) => view.scrollWidth), 390);
    assert.deepEqual(await proof.locator(".compare-media .frame-timestamp strong").allTextContents(), ["2.3 s", "2.5 s"]);
    await snapshot(proofPage, `390-compare-${theme}`);
    await proof.locator(".sessions").scrollIntoViewIfNeeded();
    assert.equal(await proof.locator("main").evaluate((view) => view.scrollWidth), 390);
    await snapshot(proofPage, `390-sessions-${theme}`);
    await proofPage.close();

    const mapPage = await setup(context);
    const map = await open(mapPage, freshness, { theme, mode: "fullscreen" });
    await map.getByRole("button", { name: "Results · Needs recheck" }).waitFor();
    assert.equal(await map.locator("main").evaluate((view) => view.scrollWidth), 390);
    await snapshot(mapPage, `390-freshness-${theme}`);
    if (theme === "dark" && shotsDir) {
      await map.locator(".freshness-grid").evaluate((grid) => { grid.style.filter = "grayscale(1)"; });
      await snapshot(mapPage, "390-freshness-grayscale");
    }
    await mapPage.close();
  }
});

test("the 390 px timeline handles empty, single-sample and dense runs", { skip: !browserPath }, async (t) => {
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 900 }, deviceScaleFactor: 2, offline: true, reducedMotion: "reduce" });

  for (const scenario of ["empty", "one", "many", "worst"]) {
    const page = await setup(context);
    await page.evaluate((fixture) => { location.hash = fixture; }, scenario);
    const { timeline: stress, freshness: mapModel } = stressViews(timeline, freshness, scenario);
    delete stress.issues;
    delete stress.sessions;
    delete stress.comparison;
    delete stress.proof.coverage;
    const surface = await open(page, stress, { theme: "dark", mode: "fullscreen" });
    if (scenario === "empty") {
      await surface.getByText("No frame times were recorded.").waitFor();
      await surface.getByText(/No screenshots were saved/).waitFor();
    } else {
      const rail = surface.getByRole("group", { name: "Step markers" });
      const cells = rail.getByRole("button");
      await cells.first().waitFor();
      assert.ok(await cells.count() <= stress.steps.length);
      assert.ok(await cells.evaluateAll((buttons) =>
        buttons.every((button) => button.getBoundingClientRect().width >= 24)));
      await surface.getByRole("img", { name: /Screenshot/ }).waitFor();
      if (scenario === "worst") {
        await surface.getByText("Verification failed", { exact: true }).waitFor();
        assert.equal(await surface.locator(".measurement").textContent(), "2.3 s");
        await surface.locator("svg[data-dense=true] .evidence-frame-envelope").first().waitFor();
        assert.equal(await surface.locator(".evidence-frame-clipped-arrow").count(), 1);
        assert.equal(await surface.locator(".evidence-frame-budget-label").textContent(), "16.7 ms budget");
        await snapshot(page, "390-worst-timeline");
        for (const width of [390, 320]) {
          await page.setViewportSize({ width, height: 900 });
          const stepName = surface.locator(".step-text strong");
          assert.ok((await stepName.getAttribute("title")).length > 200);
          assert.ok(await stepName.evaluate((element) => element.scrollWidth > element.clientWidth));
          const next = await surface.getByRole("button", { name: "Next step" }).boundingBox();
          const name = await stepName.boundingBox();
          assert.ok(name.x - (next.x + next.width) >= 9.5, `Step name overlaps navigation at ${width} px`);
          await snapshot(page, `${width}-long-step`);
        }
        await page.setViewportSize({ width: 390, height: 900 });
        const firstGroup = rail.getByRole("button", { name: /^Steps 1 to \d+$/ });
        await firstGroup.click();
        await surface.getByRole("button", { name: "Next step" }).click();
        assert.match(await surface.locator(".step-text strong").textContent(), /^2 ·/);
        assert.equal(await firstGroup.getAttribute("aria-pressed"), "true");
        await snapshot(page, "390-grouped-rail");
        await surface.getByRole("tab", { name: "Steps" }).click();
        const accordion = surface.locator(".steps-accordion");
        await accordion.waitFor();
        assert.equal(await accordion.locator(".steps-trigger").count(), 137);
        assert.ok(await accordion.evaluate((list) => list.scrollHeight < 6000));
        await accordion.locator(".steps-trigger").first().press("Enter");
        assert.equal(await accordion.locator(".steps-trigger").first().getAttribute("aria-expanded"), "true");
        await snapshot(page, "390-worst-steps");
      }
    }
    assert.equal(await surface.locator("main").evaluate((view) => view.scrollWidth), 390);
    await page.close();

    if (scenario === "empty" || scenario === "worst") {
      const mapPage = await setup(context);
      const map = await open(mapPage, mapModel, { theme: "light", mode: "fullscreen" });
      if (scenario === "empty") {
        await map.getByText("No features in this view.").waitFor();
      } else {
        const cells = map.getByRole("group", { name: "Features" }).getByRole("button");
        await cells.first().waitFor();
        assert.equal(await cells.count(), 600);
        await snapshot(mapPage, "390-worst-freshness");
      }
      assert.equal(await map.locator("main").evaluate((view) => view.scrollWidth), 390);
      await mapPage.close();
    }
  }
});
