import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

/**
 * The bundle runs on phones too, so loading it must not touch Node built-ins.
 * This loads the built file with a `require` that refuses anything except
 * Obsidian, which proves the desktop-only server code stays lazy.
 */
const source = readFileSync(new URL("../build/main.js", import.meta.url), "utf8");

const obsidianStub = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === "Plugin") return class {};
      if (name === "PluginSettingTab") return class {};
      if (name === "Modal") return class {};
      if (name === "Notice") return class {};
      if (name === "debounce") return (fn) => fn;
      if (name === "requestUrl") return async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0), headers: {} });
      if (name === "Platform") return { isDesktop: false, isMobile: true };
      return () => undefined;
    },
  },
);

const loaded = [];
const sandbox = {
  module: { exports: {} },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  TextDecoder,
  TextEncoder,
  URL,
  URLSearchParams,
  Uint8Array,
  ArrayBuffer,
  Date,
  Math,
  Promise,
  Map,
  Set,
  Error,
  Object,
  Array,
  String,
  Number,
  JSON,
  RegExp,
  Symbol,
  require: (id) => {
    loaded.push(id);
    if (id === "obsidian") return obsidianStub;
    throw new Error(`unexpected require at load time: ${id}`);
  },
};
sandbox.exports = sandbox.module.exports;
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "main.js" });

assert.deepEqual([...new Set(loaded)], ["obsidian"], "only obsidian is required when the plugin loads");
// Phones have neither Buffer nor process; the bundle must define them itself.
assert.ok(sandbox.Buffer, "Buffer is defined for mobile");
assert.ok(typeof sandbox.Buffer?.from === "function", "Buffer.from is available");
assert.equal(typeof sandbox.process, "object", "process is defined for mobile");
assert.equal(typeof sandbox.process?.env, "object", "process.env is available");
assert.equal(sandbox.Buffer.from("abc", "utf8").toString("base64"), "YWJj", "Buffer round-trips text");
assert.ok(sandbox.module.exports.default, "the bundle exports the plugin class");
console.log(`ok   loader: requires ${loaded.join(", ")} only; default export present`);
