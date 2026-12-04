import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";

const [html, fixtures] = await Promise.all([
  readFile(new URL("../dist/ui/evidence.html", import.meta.url), "utf8"),
  readFile(new URL("./fixtures/desktop-views.json", import.meta.url), "utf8").then(JSON.parse),
]);
const [card, timeline, freshness] = fixtures.map(({ model }) => model);
const browserPath = process.env.EVIDENCE_CHROMIUM_PATH;
const shotsDir = process.env.EVIDENCE_MCP_APP_SCREENSHOTS;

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

async function setup(context) {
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
  await page.evaluate(({ html, png, proof }) => {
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
          if (args.proof !== proof) throw new Error("Wrong fixture proof");
          if (params.name === "evidence_frame") {
            send({ id, result: {
              content: [{ type: "text", text: "Untrusted recorded frame" }, { type: "image", mimeType: "image/png", data: png }],
              structuredContent: { atMs: args.atMs ?? 1000, step: args.step ?? null, digest: "c".repeat(64) },
            } });
          } else if (params.name === "evidence_events_page") {
            const next = args.after === 0 ? 1 : null;
            send({ id, result: { content: [], structuredContent: { proof, kind: "events", next, rows: [{
              seq: args.after + 1, ms: 2500, kind: "note", step: 3, summary: next ? "Fixture event" : "Fixture event two",
              capture: { source: "page", text: '<img src="https://invalid.example/recording" onerror="alert(1)">', trust: "untrusted" },
            }] } } });
          } else {
            throw new Error(`Unexpected app tool ${params.name}`);
          }
          break;
        }
      }
    });
  }, { html, png, proof: timeline.proof.proof });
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
    assert.equal(await frame.locator(".stat").count(), 4);
    assert.equal(await frame.locator(".badge").getAttribute("data-verdict"), card.verdict);
    assert.equal(await frame.getByRole("heading", { name: card.feature }).count(), 1);
    assert.match(await frame.locator(".stat").allTextContents().then((values) => values.join(" ")), /a1c9e4f.*5 of 5.*184 ms.*Errors0/);
    assert.equal(await frame.locator("button").count(), 2);
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    assert.equal(await frame.locator("html").evaluate((html) => getComputedStyle(html).getPropertyValue("--color-background-primary").trim()),
      theme === "dark" ? "#30302e" : "#fff");
    await snapshot(page, `inline-${theme}`);

    await page.keyboard.press("Tab");
    assert.equal(await frame.locator(":focus").textContent(), "Open timeline");
    await page.keyboard.press("Enter");
    await frame.getByRole("img", { name: /Untrusted recorded frame/ }).waitFor();
    await frame.locator("img").evaluate((image) => image.decode());
    assert.equal(await frame.locator(".measurement").textContent(), "184 ms");
    assert.equal(await frame.locator(".timeline").evaluate((view) => view.getAnimations({ subtree: true }).length), 0);
    assert.match(await frame.locator(".timeline-footer").textContent(), /load 3.1 · swap 0 GB/);
    assert.equal(await page.locator("iframe").evaluate((element) => element.clientWidth), 448);
    await snapshot(page, `timeline-${theme}`);
    const slider = frame.getByRole("slider", { name: "Frame time" });
    await slider.press("ArrowRight");
    assert.equal(await frame.locator(".measurement").textContent(), "17 ms");
    await frame.getByRole("img", { name: "Untrusted recorded frame at 3.0 s" }).waitFor();
    const marker = frame.getByRole("button", { name: "Step 2 · Type a follow-up" });
    await marker.press("Enter");
    assert.equal(await marker.getAttribute("aria-pressed"), "true");
    await frame.getByRole("img", { name: "Untrusted recorded frame at 1.0 s" }).waitFor();
    const calls = await page.evaluate(() => window.fixture.requests);
    assert.deepEqual(calls.find(({ method }) => method === "ui/request-display-mode").params, { mode: "fullscreen" });
    assert.deepEqual(calls.filter(({ params }) => params?.name === "evidence_frame").map(({ params }) => params.arguments), [
      { proof: card.proof, atMs: 2500 }, { proof: card.proof, atMs: 3000 }, { proof: card.proof, step: 2 },
    ]);
    const plot = await frame.locator(".plot").boundingBox();
    await page.mouse.move(plot.x + plot.width * 0.98, plot.y + plot.height / 2);
    await frame.getByRole("img", { name: "Untrusted recorded frame at 4.5 s" }).waitFor();
    await frame.getByRole("button", { name: "Show events" }).press("Enter");
    await frame.getByRole("button", { name: "Load more events" }).press("Enter");
    await frame.getByText("End of recorded events.").waitFor();
    assert.equal(await frame.locator(".event-rows li").count(), 2);
    assert.match(await frame.locator(".event-rows").textContent(), /<img src="https:\/\/invalid\.example\/recording"/);
    assert.equal(await frame.locator(".event-rows img").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.fixture.requests.filter(({ params }) =>
      params?.name === "evidence_events_page").map(({ params }) => params.arguments.after)), [0, 1]);
    await page.close();

    const mapPage = await setup(context);
    const map = await open(mapPage, freshness, { theme });
    assert.equal(await map.locator(".legend li").count(), 5);
    await map.getByRole("button", { name: "Open map" }).press("Enter");
    assert.equal(await map.locator(".freshness-grid button").count(), freshness.features.length);
    await map.getByText("Changed files · apps/search.ts").waitFor();
    await snapshot(mapPage, `freshness-${theme}`);
    await map.getByRole("button", { name: "search#results · Stale" }).press("ArrowRight");
    assert.equal(await map.locator(":focus").getAttribute("aria-label"), "composer#edit · Source only");
    await map.locator(":focus").press("ArrowRight");
    assert.match(await map.locator("#selected-feature").textContent(), /Signed-in device fixture/);
    await mapPage.evaluate(() => window.fixture.reload());
    await map.getByRole("button", { name: "search#results · Stale" }).and(map.locator('[aria-pressed="true"]')).waitFor();
    assert.equal(await mapPage.locator("iframe").evaluate((element) => element.clientWidth), 1280);
    await mapPage.close();
  }

  const fallbackPage = await setup(context);
  const fallback = await open(fallbackPage, timeline);
  await fallbackPage.evaluate(() => { window.fixture.refuse = true; });
  await fallback.getByRole("button", { name: "Show steps" }).press("Enter");
  await fallback.getByText("The host kept this view inline.").waitFor();
  assert.equal(await fallback.locator(".stat").count(), 4);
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
  assert.equal(await inline.locator(".stat").count(), 4);
  assert.equal(await inline.locator("button").count(), 0);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
});
