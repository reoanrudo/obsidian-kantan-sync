import * as git from "isomorphic-git";
import { applyWrites, mergeTrees, pickMergeBase, readTreeFiles } from "./merge.ts";
import { bytesEqual, createGitFs } from "./git-fs.ts";
import type { RepoContext } from "./merge.ts";
import { conflictCopyPath } from "./excludes.ts";
import { SyncError } from "./types.ts";
import type {
  Author,
  CommitOutcome,
  MergeOutcome,
  RemoteSettings,
  VaultStorage,
} from "./types.ts";

/** isomorphic-git needs absolute paths; the vault is mounted at this virtual root. */
export const VAULT_ROOT = "/vault";

const REMOTE = "origin";
const MY_CHANGES = "この端末の変更";

export function createRepoContext(
  storage: VaultStorage,
  http: git.HttpClient,
  isExcluded: (path: string) => boolean,
): RepoContext {
  return {
    fs: createGitFs(storage, VAULT_ROOT),
    http,
    dir: VAULT_ROOT,
    gitdir: `${VAULT_ROOT}/.git`,
    cache: {},
    storage,
    isExcluded,
  };
}

interface GitErrorLike {
  code?: string;
  name?: string;
  message?: string;
  statusCode?: number;
  data?: {
    statusCode?: number;
    prettyDetails?: string;
  };
}

function statusCodeOf(error: unknown): number | undefined {
  const candidate = error as GitErrorLike | undefined;
  if (typeof candidate?.statusCode === "number") return candidate.statusCode;
  if (candidate?.data && typeof candidate.data.statusCode === "number") {
    return candidate.data.statusCode;
  }
  return undefined;
}

const NETWORK_PATTERN =
  /ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ERR_NETWORK|fetch failed|networkerror|failed to fetch|load failed|internet connection appears to be offline|ERR_INTERNET_DISCONNECTED/i;

/** Turns a git or network failure into a message that is safe to show as-is. */
export function describeGitError(error: unknown, action: string): SyncError {
  if (error instanceof SyncError) return error;
  const candidate = error as GitErrorLike | undefined;
  const status = statusCodeOf(error);
  const message = String(candidate?.message ?? error ?? "");
  if (status === 401) {
    return new SyncError("認証できませんでした。ユーザー名とトークンを確認してください。", "auth");
  }
  if (status === 403) {
    return new SyncError(
      "アクセスする権限がありません。トークンにリポジトリの読み書き権限があるか確認してください。",
      "forbidden",
    );
  }
  if (status === 404) {
    return new SyncError(
      "リポジトリが見つかりません。URL と、トークンがそのリポジトリを使えるか確認してください。",
      "not-found",
    );
  }
  if (NETWORK_PATTERN.test(message)) {
    return new SyncError("リポジトリに接続できませんでした。ネットワークの接続を確認してください。", "network");
  }
  // The raw message can contain the remote URL; never forward it unchanged.
  const detail = message.replace(/https?:\/\/\S+/g, "（URL）").slice(0, 160);
  return new SyncError(`${action}できませんでした。${detail}`, "git-error");
}

export function isPushRejected(error: unknown): boolean {
  const candidate = error as GitErrorLike | undefined;
  if (candidate?.code === "GitPushError" || candidate?.name === "GitPushError") return true;
  return /rejected|fetch first|non-fast-forward|failed to push/i.test(
    String(candidate?.data?.prettyDetails ?? candidate?.message ?? ""),
  );
}

export function makeAuthor(settings: RemoteSettings, name: string, email: string): Author {
  void settings;
  return { name: name.trim() || "Obsidian", email: email.trim() || "obsidian@localhost" };
}

export function authCallback(remote: RemoteSettings): git.AuthCallback {
  return () => ({ username: remote.username.trim() || "git", password: remote.token.trim() });
}

function branchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

export async function isRepoOpen(ctx: RepoContext): Promise<boolean> {
  return (await ctx.storage.stat(".git")) !== null;
}

export async function initRepo(ctx: RepoContext, branch: string): Promise<void> {
  await git.init({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, defaultBranch: branch, noHooks: true });
}

/** Makes sure the local repository exists and points at the configured remote. */
export async function ensureOrigin(ctx: RepoContext, url: string, branch: string): Promise<void> {
  void branch;
  await git.addRemote({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, remote: REMOTE, url, force: true });
}

export async function resolveCommit(ctx: RepoContext, ref: string): Promise<string | null> {
  try {
    return await git.resolveRef({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, ref });
  } catch {
    return null;
  }
}

/** Throws when the vault is checked out on a different branch than the one being synced. */
export async function requireBranch(ctx: RepoContext, branch: string): Promise<void> {
  let current: string | undefined;
  try {
    current = (await git.currentBranch({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir })) ?? undefined;
  } catch {
    current = undefined;
  }
  if (current && current !== branch) {
    throw new SyncError(
      `この vault は「${current}」ブランチにいます。設定のブランチを「${current}」に変えるか、git に詳しい人に相談してください。`,
      "wrong-branch",
    );
  }
}

export async function listRemoteBranches(http: git.HttpClient, remote: RemoteSettings): Promise<string[]> {
  try {
    const info = await git.getRemoteInfo({ http, url: remote.url, onAuth: authCallback(remote) });
    return Object.keys(info.refs?.heads ?? {});
  } catch (error) {
    throw describeGitError(error, "接続");
  }
}

/** Downloads the branch if it exists on the remote. Returns its commit id or null. */
export async function fetchBranch(ctx: RepoContext, remote: RemoteSettings): Promise<string | null> {
  const remoteRef = `refs/remotes/${REMOTE}/${remote.branch}`;
  const branches = await listRemoteBranches(ctx.http, remote);
  if (!branches.includes(remote.branch)) {
    return null;
  }
  try {
    await git.fetch({
      fs: ctx.fs,
      http: ctx.http,
      dir: ctx.dir,
      gitdir: ctx.gitdir,
      remote: REMOTE,
      ref: remote.branch,
      singleBranch: true,
      tags: false,
      prune: true,
      onAuth: authCallback(remote),
      cache: ctx.cache,
    });
  } catch (error) {
    throw describeGitError(error, "取得");
  }
  return (await resolveCommit(ctx, remoteRef)) ?? null;
}

/** Commits every change except paths this device refuses to sync. */
export async function commitAll(
  ctx: RepoContext,
  message: string,
  author: Author,
  branch: string,
): Promise<CommitOutcome> {
  const outcome: CommitOutcome = { oid: null, added: 0, modified: 0, deleted: 0 };
  let matrix: git.StatusRow[];
  try {
    matrix = await git.statusMatrix({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, ref: "HEAD", cache: ctx.cache });
  } catch (error) {
    throw describeGitError(error, "変更の確認");
  }
  let changed = 0;
  for (const [file, head, workdir] of matrix) {
    if (ctx.isExcluded(file)) {
      // Stop tracking files that must not be synced (for example a stored token).
      if (head === 1) {
        await git
          .remove({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, filepath: file, cache: ctx.cache })
          .catch(() => undefined);
      }
      continue;
    }
    if (workdir === 2) {
      await git.add({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, filepath: file, cache: ctx.cache });
      if (head === 0) outcome.added += 1;
      else outcome.modified += 1;
      changed += 1;
    } else if (head === 1 && workdir === 0) {
      await git
        .remove({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, filepath: file, cache: ctx.cache })
        .catch(() => undefined);
      outcome.deleted += 1;
      changed += 1;
    }
  }
  if (changed === 0) return outcome;
  outcome.oid = await git.commit({
    fs: ctx.fs,
    dir: ctx.dir,
    gitdir: ctx.gitdir,
    ref: branchRef(branch),
    message,
    author,
    committer: author,
    cache: ctx.cache,
  });
  return outcome;
}


interface FlatEntry {
  mode: string;
  path: string;
  oid: string;
}

/**
 * Writes a tree object for a flat list of blobs. `writeTree` only accepts the
 * entries of one directory level, so nested folders are written bottom-up.
 */
async function writeTreeFromEntries(ctx: RepoContext, entries: FlatEntry[]): Promise<string> {
  const leaves: git.TreeEntry[] = [];
  const folders = new Map<string, FlatEntry[]>();
  for (const entry of entries) {
    const slash = entry.path.indexOf("/");
    if (slash < 0) {
      leaves.push({ mode: entry.mode, path: entry.path, oid: entry.oid, type: "blob" });
      continue;
    }
    const folder = entry.path.slice(0, slash);
    const rest = entry.path.slice(slash + 1);
    const bucket = folders.get(folder) ?? [];
    bucket.push({ mode: entry.mode, path: rest, oid: entry.oid });
    folders.set(folder, bucket);
  }
  const tree: git.TreeEntry[] = [...leaves];
  for (const [folder, children] of folders) {
    const oid = await writeTreeFromEntries(ctx, children);
    tree.push({ mode: "040000", path: folder, oid, type: "tree" });
  }
  // Git orders entries by name with folders compared as "name/".
  tree.sort((left, right) => {
    const a = left.type === "tree" ? `${left.path}/` : left.path;
    const b = right.type === "tree" ? `${right.path}/` : right.path;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return git.writeTree({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, tree });
}

/** Merges the fetched branch into the local branch with a merge commit. */
export async function mergeRemoteBranch(
  ctx: RepoContext,
  remote: RemoteSettings,
  author: Author,
  oursOid: string,
  theirsOid: string,
): Promise<MergeOutcome> {
  const bases = await git.findMergeBase({
    fs: ctx.fs,
    dir: ctx.dir,
    gitdir: ctx.gitdir,
    oids: [oursOid, theirsOid],
    cache: ctx.cache,
  });
  const baseOid = pickMergeBase(bases);
  const [oursCommit, theirsCommit, baseCommit] = await Promise.all([
    git.readCommit({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, oid: oursOid, cache: ctx.cache }),
    git.readCommit({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, oid: theirsOid, cache: ctx.cache }),
    baseOid
      ? git.readCommit({ fs: ctx.fs, dir: ctx.dir, gitdir: ctx.gitdir, oid: baseOid, cache: ctx.cache })
      : Promise.resolve(null),
  ]);
  const [base, ours, theirs] = await Promise.all([
    readTreeFiles(ctx, baseCommit?.commit.tree ?? null),
    readTreeFiles(ctx, oursCommit.commit.tree),
    readTreeFiles(ctx, theirsCommit.commit.tree),
  ]);
  const merged = await mergeTrees(ctx, base, ours, theirs);
  // Update the working directory first. If this is interrupted, the next commit
  // simply picks up the files that were already written.
  await applyWrites(ctx, merged.writes);
  const treeOid = await writeTreeFromEntries(
    ctx,
    merged.entries.map((entry) => ({ mode: entry.mode, path: entry.path, oid: entry.oid })),
  );
  const message =
    merged.conflicts.length > 0
      ? `同期: 他の端末の変更を取り込み（両方残したファイル ${merged.conflicts.length} 件）`
      : "同期: 他の端末の変更を取り込み";
  const mergeCommit = await git.commit({
    fs: ctx.fs,
    dir: ctx.dir,
    gitdir: ctx.gitdir,
    ref: branchRef(remote.branch),
    message,
    author,
    committer: author,
    parent: [oursOid, theirsOid],
    tree: treeOid,
    cache: ctx.cache,
  });
  return {
    merged: true,
    mergeCommit,
    changedFiles: merged.writes.length,
    conflicts: merged.conflicts,
    kept: merged.kept,
  };
}

/** Returns false when the remote moved on and the push was declined. */
export async function pushBranch(ctx: RepoContext, remote: RemoteSettings): Promise<boolean> {
  try {
    const result = await git.push({
      fs: ctx.fs,
      http: ctx.http,
      dir: ctx.dir,
      gitdir: ctx.gitdir,
      remote: REMOTE,
      ref: remote.branch,
      onAuth: authCallback(remote),
      cache: ctx.cache,
    });
    return result.ok;
  } catch (error) {
    if (isPushRejected(error)) return false;
    throw describeGitError(error, "送信");
  }
}

export interface DownloadOutcome {
  /** Local files that differed and were kept under a new name. */
  copies: string[];
  files: number;
}

/**
 * First sync on a device without history: moves the branch to the remote commit
 * and writes its files. Local files that would be overwritten are kept as
 * "この端末の変更" copies. Excluded paths are never written.
 */
export async function downloadIntoVault(
  ctx: RepoContext,
  remote: RemoteSettings,
  theirsOid: string,
): Promise<DownloadOutcome> {
  const commit = await git.readCommit({
    fs: ctx.fs,
    dir: ctx.dir,
    gitdir: ctx.gitdir,
    oid: theirsOid,
    cache: ctx.cache,
  });
  const files = await readTreeFiles(ctx, commit.commit.tree);
  const copies: string[] = [];
  const writes: Array<{ path: string; oid: string }> = [];
  for (const [path, entry] of files) {
    if (ctx.isExcluded(path)) continue;
    const local = await ctx.storage.stat(path);
    if (local && local.type === "file") {
      const { blob } = await git.readBlob({
        fs: ctx.fs,
        dir: ctx.dir,
        gitdir: ctx.gitdir,
        oid: entry.oid,
        cache: ctx.cache,
      });
      const localBytes = await ctx.storage.readBinary(path);
      if (!bytesEqual(localBytes, blob)) {
        const copyPath = conflictCopyPath(path, MY_CHANGES);
        await ctx.storage.writeBinary(copyPath, localBytes);
        copies.push(copyPath);
      }
    }
    writes.push({ path, oid: entry.oid });
  }
  // Stage the downloaded files so the index matches the working directory, then
  // move the branch onto the remote commit. Local files that are not in the
  // remote tree stay untracked; the commit that follows picks them up, which is
  // what keeps this device's own notes.
  await applyWrites(ctx, writes);
  await git.writeRef({
    fs: ctx.fs,
    dir: ctx.dir,
    gitdir: ctx.gitdir,
    ref: branchRef(remote.branch),
    value: theirsOid,
    force: true,
  });
  return { copies, files: writes.length };
}
