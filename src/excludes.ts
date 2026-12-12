/**
 * Paths that must never be committed, whichever device is syncing.
 * Plugin data holds access tokens and workspace files differ per device.
 */
export const DEFAULT_EXCLUDES: string[] = [
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
  ".obsidian/plugins/*/data.json",
  ".trash/",
];

function compileSegment(pattern: string): string {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index] ?? "";
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 2;
        if (pattern[index] === "/") index += 1;
      } else {
        source += "[^/]*";
        index += 1;
      }
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
      index += 1;
    }
  }
  return source;
}

export function globToRegExp(pattern: string): RegExp {
  const trimmed = pattern.trim().replace(/^\/+/, "");
  if (trimmed.endsWith("/")) {
    return new RegExp(`^${compileSegment(trimmed.slice(0, -1))}(?:/.*)?$`);
  }
  return new RegExp(`^${compileSegment(trimmed)}$`);
}

export function parseExcludeRules(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

export function createExcludeMatcher(rules: string[]): (path: string) => boolean {
  const compiled = rules.map((rule) => ({ rule, regexp: globToRegExp(rule) }));
  return (path: string) => compiled.some((entry) => entry.regexp.test(path));
}

export function conflictCopyPath(path: string, label: string): string {
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  return `${folder}${base}（${label}）${extension}`;
}
