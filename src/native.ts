// Desktop-only bridge to the native Rust engine (`kantan-sync` CLI).
// This module touches Node built-ins (node:child_process etc.), so it is only
// ever loaded through `await import("./native.ts")` behind Platform.isDesktop —
// phones never evaluate it.
import { Platform } from "obsidian";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface NativeSyncResult {
  ok: boolean;
  summary?: string;
  saved?: number;
  merged?: boolean;
  merged_files?: number;
  conflicts?: number;
  kept?: number;
  pushed?: boolean;
  elapsed_ms?: number;
  error?: string;
}

/** Candidate locations for the Rust engine CLI (`kantan-sync`). Desktop only. */
export function nativeBinaryCandidates(configured?: string): string[] {
  const out: string[] = [];
  if (configured && configured.trim()) out.push(configured.trim());
  const home = homedir();
  out.push(
    join(home, ".local", "bin", "kantan-sync"),
    "/opt/homebrew/bin/kantan-sync",
    "/usr/local/bin/kantan-sync",
    join(home, "bin", "kantan-sync"),
  );
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(delimiter)) {
    if (dir) out.push(join(dir, "kantan-sync"));
  }
  return out;
}

export function findNativeBinary(configured?: string): string | null {
  if (!Platform.isDesktop) return null;
  for (const p of nativeBinaryCandidates(configured)) {
    try {
      if (existsSync(p)) return p;
    } catch {
      // ignore unreadable candidates
    }
  }
  return null;
}

/** Runs `kantan-sync sync --dir <vault> --device <name> --json` and parses its JSON line. */
export function runNativeSync(
  binary: string,
  vaultPath: string,
  deviceName: string,
  timeoutMs = 180_000,
): Promise<NativeSyncResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        ["sync", "--dir", vaultPath, "--device", deviceName, "--json"],
        { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          const text = String(stdout ?? "").trim();
          const parsed = parseResult(text);
          if (parsed) {
            resolve(parsed);
            return;
          }
          const detail =
            String(stderr ?? "").trim() ||
            text ||
            (error ? String(error.message) : "同期できませんでした。");
          resolve({ ok: false, error: detail });
        },
      );
    } catch (e) {
      resolve({ ok: false, error: String(e) });
    }
  });
}

function parseResult(text: string): NativeSyncResult | null {
  if (!text.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && "ok" in value) {
      return value as NativeSyncResult;
    }
  } catch {
    // not JSON — treated as an error by the caller
  }
  return null;
}
