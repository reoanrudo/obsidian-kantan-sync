import diff3Merge from "diff3";
import * as git from "isomorphic-git";
import { conflictCopyPath } from "./excludes.ts";
import { toExactArrayBuffer } from "./git-fs.ts";
import { SyncError } from "./types.ts";
import type { MergeConflict, VaultStorage } from "./types.ts";

/** Everything the git layer needs to work on one vault. */
export interface RepoContext {
  fs: git.FsClient;
  http: git.HttpClient;
  /** Virtual absolute path the vault is mounted at. */
  dir: string;
  gitdir: string;
  cache: Record<string, unknown>;
  storage: VaultStorage;
  /** Returns true for paths that must never be synced. */
  isExcluded: (path: string) => boolean;
}

export interface TreeFile {
  mode: string;
  oid: string;
}

/** path → blob entry for every file in a tree. */
export type TreeFiles = Map<string, TreeFile>;

export interface PendingWrite {
  path: string;
  oid: string | null;
}

export interface MergeTreesResult {
  /** Flat list of blobs for the merged tree. */
  entries: git.TreeEntry[];
  /** Working directory changes the merge requires, relative to our version. */
  writes: PendingWrite[];
  conflicts: MergeConflict[];
  /** Files deleted on one side and changed on the other, which were kept. */
  kept: string[];
}

const THEIR_CHANGES = "他の端末の変更";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Recursively lists the blobs of a tree. `treeOid` may be null for "no tree". */
export async function readTreeFiles(ctx: RepoContext, treeOid: string | null): Promise<TreeFiles> {
  const files: TreeFiles = new Map();
  if (!treeOid) return files;

  const walk = async (oid: string, prefix: string): Promise<void> => {
    const { tree } = await git.readTree({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, oid, cache: ctx.cache });
    for (const entry of tree) {
      const path = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === "tree") {
        await walk(entry.oid, path);
      } else if (entry.type === "blob") {
        files.set(path, { mode: entry.mode, oid: entry.oid });
      }
    }
  };
  await walk(treeOid, "");
  return files;
}

function isBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8000);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

/** Files that cannot be decoded as UTF-8 text are merged like binary files. */
function isNotText(bytes: Uint8Array): boolean {
  if (isBinary(bytes)) return true;
  if (bytes.byteLength > 3 && bytes[0] === 0xff && bytes[1] === 0xfe) return true;
  const text = decoder.decode(bytes);
  return text.includes("\uFFFD");
}

export function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/(?<=\n)/);
}

export interface TextMerge {
  kind: "clean" | "conflict";
  text: string;
}

/** Three-way line merge. Conflicting hunks keep both versions with markers. */
export function mergeText(base: string, ours: string, theirs: string): TextMerge {
  const regions = diff3Merge(splitLines(ours), splitLines(base), splitLines(theirs));
  let text = "";
  let conflict = false;
  const ensureNewline = () => {
    if (text.length > 0 && !text.endsWith("\n")) text += "\n";
  };
  const appendBlock = (lines: string[]) => {
    const block = lines.join("");
    text += block.endsWith("\n") || block === "" ? block : `${block}\n`;
  };
  for (const region of regions) {
    if ("ok" in region) {
      text += region.ok.join("");
      continue;
    }
    conflict = true;
    ensureNewline();
    text += "<<<<<<< この端末の変更\n";
    appendBlock(region.conflict.a);
    text += "======= 他の端末の変更\n";
    appendBlock(region.conflict.b);
    text += ">>>>>>> 両方残しました。不要な側を消して整理してください\n";
  }
  return { kind: conflict ? "conflict" : "clean", text };
}

async function readBlobBytes(ctx: RepoContext, oid: string): Promise<Uint8Array> {
  const { blob } = await git.readBlob({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, oid, cache: ctx.cache });
  return blob;
}

interface FileMerge {
  entry: TreeFile;
  conflict: MergeConflict | null;
  /** Entry for the other device's version, saved next to the file. */
  copy: { path: string; entry: TreeFile } | null;
}

async function mergeOneFile(
  ctx: RepoContext,
  path: string,
  baseOid: string | undefined,
  ourOid: string,
  theirOid: string,
): Promise<FileMerge> {
  const [baseBytes, ourBytes, theirBytes] = await Promise.all([
    baseOid ? readBlobBytes(ctx, baseOid) : Promise.resolve(new Uint8Array()),
    readBlobBytes(ctx, ourOid),
    readBlobBytes(ctx, theirOid),
  ]);
  if (isNotText(ourBytes) || isNotText(theirBytes) || isNotText(baseBytes)) {
    return {
      entry: { mode: "100644", oid: ourOid },
      conflict: { path, kind: "binary", copyPath: conflictCopyPath(path, THEIR_CHANGES) },
      copy: { path: conflictCopyPath(path, THEIR_CHANGES), entry: { mode: "100644", oid: theirOid } },
    };
  }
  const merged = mergeText(decoder.decode(baseBytes), decoder.decode(ourBytes), decoder.decode(theirBytes));
  const oid = await git.writeBlob({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, blob: encoder.encode(merged.text) });
  return {
    entry: { mode: "100644", oid },
    conflict: merged.kind === "conflict" ? { path, kind: "text" } : null,
    copy: null,
  };
}

/**
 * Three-way merge at file level. Everything that exists on one side only is
 * kept. When both sides changed the same file, text is merged line by line and
 * conflicting hunks keep both versions. Binary files keep the local version and
 * the other device's version is saved next to it.
 */
export async function mergeTrees(
  ctx: RepoContext,
  base: TreeFiles,
  ours: TreeFiles,
  theirs: TreeFiles,
): Promise<MergeTreesResult> {
  const result: MergeTreesResult = { entries: [], writes: [], conflicts: [], kept: [] };
  const take = (path: string, entry: TreeFile) => {
    result.entries.push({ mode: entry.mode, path, oid: entry.oid, type: "blob" });
  };
  const write = (path: string, oid: string | null) => {
    result.writes.push({ path, oid });
  };

  const paths = [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort();
  for (const path of paths) {
    const b = base.get(path);
    const o = ours.get(path);
    const t = theirs.get(path);
    if (ctx.isExcluded(path)) {
      // Never let the other device touch files this device refuses to sync.
      if (o) take(path, o);
      continue;
    }
    const oursChanged = o?.oid !== b?.oid;
    const theirsChanged = t?.oid !== b?.oid;
    if (!oursChanged && !theirsChanged) {
      if (o) take(path, o);
    } else if (!oursChanged) {
      // Only the other device changed this path: take its version or deletion.
      if (t) take(path, t);
      write(path, t?.oid ?? null);
    } else if (!theirsChanged) {
      // Only this device changed the path: nothing to write.
      if (o) take(path, o);
    } else if (!o && t) {
      // Deleted here and changed there: keep the changed file.
      take(path, t);
      write(path, t.oid);
      result.kept.push(path);
    } else if (o && !t) {
      // Deleted there and changed here: keep the changed file.
      take(path, o);
      result.kept.push(path);
    } else if (o && t) {
      if (o.oid === t.oid) {
        take(path, o);
        continue;
      }
      const merged = await mergeOneFile(ctx, path, b?.oid, o.oid, t.oid);
      take(path, merged.entry);
      write(path, merged.entry.oid);
      if (merged.conflict) result.conflicts.push(merged.conflict);
      if (merged.copy) {
        take(merged.copy.path, merged.copy.entry);
        write(merged.copy.path, merged.copy.entry.oid);
      }
    }
  }
  return result;
}

/** Brings the working directory and index in line with the merged tree. */
export async function applyWrites(ctx: RepoContext, writes: PendingWrite[]): Promise<void> {
  for (const { path, oid } of writes) {
    if (oid === null) {
      await ctx.storage.remove(path);
      await git
        .remove({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, filepath: path, cache: ctx.cache })
        .catch(() => undefined);
      continue;
    }
    const bytes = await readBlobBytes(ctx, oid);
    await ctx.storage.writeBinary(path, toExactArrayBuffer(bytes));
    await git.add({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, filepath: path, cache: ctx.cache });
  }
}

/** Returns the single common ancestor, or null for histories that do not share one. */
export function pickMergeBase(bases: string[]): string | null {
  if (bases.length === 0) return null;
  if (bases.length > 1) {
    throw new SyncError(
      "履歴が分岐していて自動で統合できませんでした。git に詳しい人に相談してください。",
      "merge-base-ambiguous",
    );
  }
  return bases[0] ?? null;
}
