import esbuild from "esbuild";
import process from "node:process";

// `production` builds once for release; anything else starts a watch build.
const production = process.argv[2] === "production";

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  // Node built-ins exist only on the desktop app and are loaded lazily there,
  // so they stay external. "obsidian" is provided by the app at runtime.
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    "node:http",
    "node:https",
    "node:fs",
    "node:fs/promises",
    "node:path",
    "node:os",
    "node:util",
    "node:crypto",
    "node:child_process",
    "node:stream",
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  minify: production,
  outfile: "build/main.js",
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
