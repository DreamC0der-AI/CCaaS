// Bundles the server (Node) and the web client (browser) into dist/.
import { build } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await mkdir("dist/web", { recursive: true });

await build({
  entryPoints: ["server/src/main.ts"],
  outfile: "dist/server.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
});

// The workspace worker: a process of its own, so it can run as Claude's user.
await build({
  entryPoints: ["server/src/worker.ts"],
  outfile: "dist/worker.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
});

// The pages: the console at /, and the applications that come with CCaaS under /apps/<name>/.
const page = (entry, outfile) => build({ entryPoints: [entry], outfile, bundle: true, platform: "browser", target: "es2022", format: "iife", minify: true, sourcemap: true });

await page("console/src/console.ts", "dist/web/console.js");
await cp("console/index.html", "dist/web/index.html");
await cp("console/style.css", "dist/web/style.css");

await mkdir("dist/web/apps/workbench", { recursive: true });
await page("applications/workbench/src/app.ts", "dist/web/apps/workbench/app.js");
await cp("applications/workbench/index.html", "dist/web/apps/workbench/index.html");
await cp("applications/workbench/style.css", "dist/web/apps/workbench/style.css");
console.log("built dist/");
