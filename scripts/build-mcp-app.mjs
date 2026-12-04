import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const source = new URL("../src/ui/", import.meta.url);
const output = new URL("../dist/ui/", import.meta.url);
const [{ outputFiles }, styles, mark] = await Promise.all([
  build({
    entryPoints: [fileURLToPath(new URL("app.js", source))],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    minify: true,
    write: false,
    legalComments: "inline",
    define: { "process.env.NODE_ENV": '"production"' },
  }),
  readFile(new URL("evidence.css", source), "utf8"),
  readFile(new URL("../assets/flight-case.svg", import.meta.url), "utf8"),
]);
const script = outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script");
const digest = createHash("sha256").update(script).digest("base64");
const icon = Buffer.from(mark).toString("base64");
const badge = `<svg xmlns="http://www.w3.org/2000/svg" width="112" height="24" viewBox="0 0 112 24" role="img" aria-labelledby="label">
  <title id="label">Blackbox verified-live</title>
  <rect width="112" height="24" rx="4" fill="#242320"/>
  <g transform="translate(6 3) scale(.5625)">${mark.trim()}</g>
  <text x="30" y="16" fill="#fff" font-family="system-ui, sans-serif" font-size="12">verified-live</text>
</svg>\n`;
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${icon}">
  <title>Blackbox</title>
  <style>${styles}</style>
</head>
<body>
  <main id="evidence" aria-label="Blackbox"><p class="notice" role="status">Waiting for evidence…</p></main>
  <script>${script}</script>
</body>
</html>
`;

await mkdir(output, { recursive: true });
await writeFile(new URL("verified-live.svg", output), badge);
const staging = new URL(`evidence.${process.pid}.tmp`, output);
await writeFile(staging, html);
await rename(staging, new URL("evidence.html", output));
