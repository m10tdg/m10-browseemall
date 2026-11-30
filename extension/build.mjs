// Assembles the unpacked extension in extension/dist (load it via chrome://extensions → "Load unpacked").
import { cpSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "dist");
mkdirSync(out, { recursive: true });
for (const f of readdirSync(path.join(here, "src"))) cpSync(path.join(here, "src", f), path.join(out, f));
cpSync(path.join(here, "..", "packages", "core", "dist", "page-bundle.js"), path.join(out, "page-bundle.js"));
console.log(`extension built in ${out}`);
