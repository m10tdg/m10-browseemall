// Builds the in-page runtime (recorder + resolver) as a self-contained IIFE.
import { build } from "esbuild";
import { writeFileSync } from "node:fs";

const result = await build({
  entryPoints: ["src/page/index.ts"],
  bundle: true,
  format: "iife",
  target: ["chrome90", "firefox90", "safari15"],
  minify: true,
  write: false,
  legalComments: "none",
});
const code = result.outputFiles[0].text;
writeFileSync("dist/page-bundle.js", code);
// Also expose it as a JS string module so Node code can inject it without fs lookups.
writeFileSync("dist/page-bundle-source.js", `export const PAGE_BUNDLE = ${JSON.stringify(code)};\n`);
writeFileSync("dist/page-bundle-source.d.ts", `export declare const PAGE_BUNDLE: string;\n`);
console.log(`page bundle: ${(code.length / 1024).toFixed(1)} KiB`);
