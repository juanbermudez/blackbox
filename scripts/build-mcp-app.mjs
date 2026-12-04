import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, optimize } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { build } from "esbuild";

const source = new URL("../src/ui/", import.meta.url);
const output = new URL("../dist/ui/", import.meta.url);
const sourcePath = fileURLToPath(source);
const [{ metafile, outputFiles }, rawStyles, mark, bklitLicense, geist, geistLicense] = await Promise.all([
  build({
    absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
    entryPoints: [fileURLToPath(new URL("app.tsx", source))],
    tsconfig: fileURLToPath(new URL("../tsconfig.ui.json", import.meta.url)),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    target: "es2022",
    minify: true,
    metafile: true,
    write: false,
    legalComments: "inline",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "blackbox-english-validation",
      setup(builder) {
        // Blackbox uses English validation messages. Keep the stock Zod English
        // locale and avoid parsing its unused locale catalog in every MCP iframe.
        builder.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) => {
          if (args.importer.includes("/node_modules/zod/v4/")) {
            return { path: dirname(args.importer), namespace: "blackbox-zod-english" };
          }
        });
        builder.onLoad({ filter: /.*/, namespace: "blackbox-zod-english" }, ({ path }) => ({
          contents: 'export { default as en } from "../locales/en.js";',
          resolveDir: path,
        }));
      },
    }],
  }),
  readFile(new URL("evidence.css", source), "utf8"),
  readFile(new URL("../assets/flight-case.svg", import.meta.url), "utf8"),
  readFile(new URL("vendor/bklit/LICENSE", source), "utf8"),
  readFile(new URL("../assets/fonts/geist.woff2", import.meta.url)),
  readFile(new URL("../assets/fonts/Geist-OFL.txt", import.meta.url), "utf8"),
]);
const stylesheet = await compile([
  '@import "tailwindcss/theme.css" layer(theme);',
  '@import "tailwindcss/utilities.css" layer(utilities);',
  rawStyles,
].join("\n"), { base: sourcePath, onDependency() {} });
const scanner = new Scanner({
  sources: Object.keys(metafile.inputs)
    .filter((path) => path.startsWith("src/ui/"))
    .map((path) => ({ base: sourcePath, pattern: path.slice("src/ui/".length), negated: false })),
});
const styles = `@font-face{font-family:Geist;src:url(data:font/woff2;base64,${geist.toString("base64")}) format("woff2");font-weight:100 900;font-display:swap}` +
  optimize(stylesheet.build(scanner.scan()), { minify: true }).code;
const script = outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script");
const digest = createHash("sha256").update(script).digest("base64");
const icon = Buffer.from(mark).toString("base64");
const badge = `<svg xmlns="http://www.w3.org/2000/svg" width="112" height="24" viewBox="0 0 112 24" role="img" aria-labelledby="label">
  <title id="label">Blackbox verification proof</title>
  <rect width="112" height="24" rx="4" fill="#242320"/>
  <g transform="translate(6 3) scale(.5625)">${mark.trim()}</g>
  <text x="30" y="16" fill="#fff" font-family="system-ui, sans-serif" font-size="12">Proof</text>
</svg>\n`;
const html = `<!doctype html>
<!-- Bklit UI
${bklitLicense.trim()}
Geist
${geistLicense.trim()}
-->
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'">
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
