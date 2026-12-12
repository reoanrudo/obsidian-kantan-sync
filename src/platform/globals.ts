import { Buffer as NodeBuffer } from "buffer";

/**
 * Phones have neither Node's `Buffer` nor `process`, but the bundled git
 * implementation (and some libraries) expect them. Define the small surface
 * they actually use before anything else runs.
 */
const globalScope = globalThis as unknown as {
  Buffer?: unknown;
  process?: unknown;
};

if (typeof globalScope.Buffer === "undefined") {
  globalScope.Buffer = NodeBuffer;
}

if (typeof globalScope.process === "undefined") {
  globalScope.process = {
    env: {},
    platform: "browser",
    version: "",
    versions: {},
    cwd: () => "/",
    nextTick: (callback: () => void) => setTimeout(callback, 0),
  };
}
