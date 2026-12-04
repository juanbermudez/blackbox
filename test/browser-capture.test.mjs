import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";
import { startBrowserCapture } from "../dist/browser-capture.js";

class FixturePage extends EventEmitter {
  time = 0;
  screenshots = [];
  pendingShifts = [];
  renderTime = 0;
  animationFrames = new Map();
  callbackId = 0;
  disconnects = 0;
  context;

  constructor() {
    super();
    this.navigate();
  }

  navigate() {
    this.animationFrames.clear();
    this.pendingShifts = [];
    this.renderTime = 0;
    const page = this;
    const window = {};
    this.context = createContext({
      window,
      performance: { now: () => this.renderTime },
      requestAnimationFrame: (callback) => {
        const id = ++this.callbackId;
        this.animationFrames.set(id, callback);
        return id;
      },
      cancelAnimationFrame: (id) => this.animationFrames.delete(id),
      PerformanceObserver: class {
        static supportedEntryTypes = ["layout-shift"];
        observe(options) { assert.deepEqual({ ...options }, { type: "layout-shift" }); }
        takeRecords() { return page.pendingShifts.splice(0); }
        disconnect() { page.disconnects++; }
      },
    });
  }

  async evaluate(fn, request) {
    this.context.request = request;
    return runInContext(`(${fn.toString()})(request)`, this.context);
  }

  render(timestamp) {
    this.renderTime = timestamp;
    const callbacks = [...this.animationFrames.values()];
    this.animationFrames.clear();
    for (const callback of callbacks) callback(timestamp);
  }

  locator(selector) { return { selector }; }

  async screenshot(options) {
    this.screenshots.push(options);
    return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  }
}

function sink() {
  const rows = [];
  return {
    rows,
    capture: {
      frame: (input) => rows.push({ kind: "frame", ...input }),
      sample: (input) => rows.push({ kind: "sample", ...input }),
      trigger: (input) => rows.push({ kind: "trigger", ...input }),
      screenshot: (input) => rows.push({ kind: "screenshot", ...input }),
      event: (input) => rows.push({ kind: "event", ...input }),
      drop: (count) => rows.push({ kind: "drop", count }),
    },
  };
}

test("records document timing, shift notices, and redacted console metadata across navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const page = new FixturePage();
  const { rows, capture } = sink();
  const browser = await startBrowserCapture({ page, capture, now: () => page.time });
  t.after(() => browser.stop());

  browser.setStep(2);
  page.render(10);
  page.render(27);
  page.render(87);
  page.render(90);
  page.time = 91;
  browser.setStep(3);
  page.pendingShifts.push({ startTime: 30, value: 0.25, hadRecentInput: true });
  page.pendingShifts.push({ startTime: 40, value: 0 });
  page.emit("console", {
    type: () => "error",
    text: () => assert.fail("console text could contain typed input"),
    args: () => assert.fail("console arguments could contain secrets"),
    location: () => assert.fail("console URL could contain tokens"),
  });
  page.emit("console", { type: () => "warning" });
  page.emit("pageerror", new Error("token=secret; input=private"));
  page.emit("request", { postData: "private", headers: { Cookie: "secret" } });
  browser.trigger("failed-check", 2);
  browser.trigger("missed-budget");

  page.time = 100;
  page.renderTime = 100;
  t.mock.timers.tick(250);
  await setImmediate();
  assert.deepEqual(rows.filter(({ kind }) => kind === "sample"), [
    { kind: "sample", atMs: 27, frameMs: 17, stepNo: 2 },
    { kind: "sample", atMs: 87, frameMs: 60, stepNo: 2 },
    { kind: "sample", atMs: 90, frameMs: 3, stepNo: 2 },
  ]);
  assert.deepEqual(rows.filter(({ kind }) => kind === "trigger"), [
    { kind: "trigger", atMs: 91, reason: "console-error", stepNo: 3 },
    { kind: "trigger", atMs: 91, reason: "console-error", stepNo: 3 },
    { kind: "trigger", atMs: 91, reason: "failed-check", stepNo: 2 },
    { kind: "trigger", atMs: 91, reason: "missed-budget", stepNo: 3 },
    { kind: "trigger", atMs: 30, reason: "layout-shift", stepNo: 2 },
  ]);
  assert.deepEqual(rows.filter(({ kind }) => kind === "event").map(({ summary }) => summary), [
    "Browser console error", "Uncaught browser exception",
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /secret|private/);
  assert.equal(page.listenerCount("request"), 0);

  page.navigate();
  page.time = 500;
  t.mock.timers.tick(250);
  await setImmediate();
  page.render(10);
  page.render(26);
  page.time = 526;
  await browser.stop();
  assert.deepEqual(rows.filter(({ kind }) => kind === "sample").at(-1),
    { kind: "sample", atMs: 526, frameMs: 16, stepNo: 3 });
  assert.equal(page.animationFrames.size, 0);
  assert.equal(page.disconnects, 1);
  assert.equal(page.listenerCount("console") + page.listenerCount("pageerror") + page.listenerCount("close"), 0);
});

test("uses the same masking for 1 Hz viewport frames and checkpoints", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const page = new FixturePage();
  const { rows, capture } = sink();
  const browser = await startBrowserCapture({ page, capture, now: () => page.time });
  t.after(() => browser.stop());
  await setImmediate();

  page.time = 999;
  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(page.screenshots.length, 1);
  page.time = 1_000;
  t.mock.timers.tick(1);
  await setImmediate();
  page.time = 1_025;
  await browser.checkpoint(5);
  assert.equal(rows.at(-1).stepNo, 5);
  await browser.stop();

  assert.deepEqual(rows.map(({ kind, atMs, stepNo, mediaType }) => [kind, atMs, stepNo, mediaType]), [
    ["frame", 0, undefined, "image/jpeg"],
    ["frame", 1_000, undefined, "image/jpeg"],
    ["screenshot", 1_025, 5, "image/jpeg"],
  ]);
  assert.equal(page.screenshots.length, 3);
  for (const { mask, maskColor, style, scale, ...options } of page.screenshots) {
    const [{ selector }] = mask;
    for (const tag of ["input", "textarea", "select", "[contenteditable]", "iframe", "frame", "object", "embed"]) {
      assert.ok(selector.split(", ").includes(tag), `Missing mask for ${tag}`);
    }
    assert.ok(style.includes(selector));
    assert.match(style, /opacity:\s*0\s*!important/);
    assert.equal(maskColor, "#171717");
    assert.equal(scale, "css");
    assert.deepEqual(options, { type: "jpeg", quality: 55, timeout: 1_000 });
  }
});

test("bounds probe and checkpoint backlogs and reports dropped work", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const page = new FixturePage();
  const release = Promise.withResolvers();
  const screenshot = page.screenshot.bind(page);
  page.screenshot = async (options) => {
    await release.promise;
    return screenshot(options);
  };
  const { rows, capture } = sink();
  const browser = await startBrowserCapture({ page, capture, now: () => page.time });
  await setImmediate();

  for (let step = 1; step <= 33; step++) browser.checkpoint(step);
  for (let timestamp = 0; timestamp <= 260; timestamp++) page.render(timestamp);
  page.time = 260;
  t.mock.timers.tick(1_000);
  release.resolve();
  await browser.stop();

  assert.deepEqual(rows.filter(({ kind }) => kind === "drop").map(({ count }) => count), [1, 4]);
  assert.equal(rows.filter(({ kind }) => kind === "sample").length, 256);
  assert.equal(rows.filter(({ kind }) => kind === "frame").length, 1);
  assert.deepEqual(rows.filter(({ kind }) => kind === "screenshot").map(({ stepNo }) => stepNo),
    Array.from({ length: 32 }, (_, index) => index + 1));
});

test("a failed masked screenshot never retries without masking or records the error payload", async () => {
  const page = new FixturePage();
  let calls = 0;
  page.screenshot = async () => {
    calls++;
    throw new Error("https://example.invalid/?token=private");
  };
  const { rows, capture } = sink();
  const browser = await startBrowserCapture({ page, capture, now: () => 0 });
  browser.checkpoint(1);
  await browser.stop();
  assert.equal(calls, 2);
  assert.deepEqual(rows, [{
    kind: "event", atMs: 0, type: "anomaly", summary: "Masked browser checkpoint unavailable", stepNo: 1,
  }]);
});

test("a stalled renderer cannot hold startup or teardown", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const page = new FixturePage();
  const stalled = Promise.withResolvers();
  page.evaluate = () => stalled.promise;
  const { rows, capture } = sink();
  const opening = startBrowserCapture({ page, capture, now: () => page.time });
  t.mock.timers.tick(1_000);
  const browser = await opening;
  const closing = browser.stop();
  t.mock.timers.tick(1_000);
  await closing;
  stalled.resolve({ at: 10, frames: [[10, 10]], shifts: [], dropped: 0 });
  await setImmediate();
  assert.equal(rows.some(({ kind }) => kind === "sample"), false);
  assert.equal(page.listenerCount("console"), 0);
});

const playwrightModule = process.env.EVIDENCE_PLAYWRIGHT_MODULE;
test("synthetic Chromium pixels mask controls, open shadow roots, and opaque-origin frames", {
  skip: !playwrightModule,
}, async (t) => {
  const { chromium } = await import(playwrightModule);
  const browser = await chromium.launch({
    executablePath: process.env.EVIDENCE_CHROMIUM_EXECUTABLE,
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 200 } });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(`
    <style>
      .fixture { position: absolute; top: 20px; width: 60px; height: 40px;
                 background: #f00; box-sizing: border-box; border: 0; margin: 0; }
    </style>
    <input aria-label="Synthetic editor" value="synthetic input" class="fixture" style="left: 10px">
    <div contenteditable class="fixture" style="left: 80px">Synthetic editor</div>
    <div id="shadow" style="position: absolute; left: 150px; top: 20px"></div>
    <iframe sandbox class="fixture" style="left: 220px; background: white"
      srcdoc='<body style="margin:0;background:red"><input value="synthetic frame input"></body>'></iframe>
    <div class="fixture" style="top: 90px; left: 10px; background: #0f0"></div>
  `);
  await page.locator("#shadow").evaluate((host) => {
    host.attachShadow({ mode: "open" }).innerHTML =
      '<textarea style="width:60px;height:40px;box-sizing:border-box;border:0;background:red">Synthetic shadow input</textarea>';
  });
  await page.frameLocator("iframe").locator("input").waitFor();
  assert.equal(await page.evaluate(() => document.querySelector("iframe").contentDocument), null);

  function pixels(jpeg) {
    return page.evaluate(async (source) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return [[40, 50], [110, 50], [180, 50], [250, 50], [40, 105]]
        .map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
    }, `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`);
  }

  const isRed = ([red, green, blue]) => red > 180 && green < 100 && blue < 100;
  const isGreen = ([red, green, blue]) => green > 180 && red < 100 && blue < 100;
  const before = await pixels(await page.screenshot({ type: "jpeg" }));
  assert.ok(before.slice(0, 4).every(isRed), "all four synthetic controls are visible before masking");

  const editor = page.getByRole("textbox", { name: "Synthetic editor" });
  await editor.focus();
  const { rows, capture } = sink();
  const adapter = await startBrowserCapture({ page, capture, now: () => performance.now() });
  try {
    await adapter.checkpoint(1);
    assert.ok(await editor.evaluate((element) => element === document.activeElement),
      "capturing a masked image must not blur the focused editor");
  } finally {
    await adapter.stop();
  }
  for (const kind of ["frame", "screenshot"]) {
    const image = rows.find((row) => row.kind === kind);
    assert.ok(image, `No ${kind} was captured`);
    const after = await pixels(image.data);
    assert.ok(after.slice(0, 4).every((pixel) => !isRed(pixel)), `A control leaked into ${kind}`);
    assert.ok(isGreen(after[4]), `Ordinary page content was omitted from ${kind}`);
  }
});
