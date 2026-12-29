// Produce a load-unpacked extension with exactly the same chat parser as the Listener.
import { mkdir, copyFile } from "node:fs/promises";
const outdir = process.argv[2] || ".local/folio-meet-extension";
await mkdir(outdir, { recursive: true });
const result = await Bun.build({
  entrypoints: [
    "extension/content.js",
    "extension/worker.js",
    "extension/pair.js",
  ],
  target: "browser",
  format: "iife",
  outdir,
});
if (!result.success) throw new AggregateError(result.logs);
await copyFile("extension/manifest.json", outdir + "/manifest.json");
