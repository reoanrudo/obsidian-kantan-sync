import {
  commitAll,
  downloadIntoVault,
  ensureOrigin,
  fetchBranch,
  initRepo,
  isRepoOpen,
  listRemoteBranches,
  mergeRemoteBranch,
  pushBranch,
  requireBranch,
  resolveCommit,
} from "./repo.ts";
import type { RepoContext } from "./merge.ts";
import { SyncError } from "./types.ts";
import type {
  Author,
  MergeOutcome,
  RemoteSettings,
  SyncOutcome,
  SyncPhase,
} from "./types.ts";

export interface SyncOptions {
  author: Author;
  deviceName: string;
  onPhase?: (phase: SyncPhase) => void;
  now?: () => Date;
  /**
   * First sync on a device whose notes must become the repository's content:
   * local files are saved before the remote branch is looked at.
   */
  preferUpload?: boolean;
}

const MAX_ATTEMPTS = 3;

export function remoteFrom(settings: RemoteSettings): RemoteSettings {
  return {
    url: settings.url.trim(),
    branch: settings.branch.trim() || "main",
    username: settings.username.trim(),
    token: settings.token.trim(),
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function stamp(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Makes sure the vault is a git repository that points at the configured remote. */
export async function ensureConnected(ctx: RepoContext, remote: RemoteSettings): Promise<void> {
  if (!(await isRepoOpen(ctx))) {
    await initRepo(ctx, remote.branch);
  }
  await ensureOrigin(ctx, remote.url, remote.branch);
}

/** Contacts the remote and lists its branches. Throws a user-readable error. */
export async function testConnection(ctx: RepoContext, remote: RemoteSettings): Promise<string[]> {
  if (remote.url === "") throw new SyncError("リポジトリの URL を入力してください。", "no-url");
  if (remote.token === "") throw new SyncError("トークンを入力してください。", "no-token");
  return listRemoteBranches(ctx.http, remote);
}

/** True when this device already has its own history for the configured branch. */
export async function hasLocalHistory(ctx: RepoContext, remote: RemoteSettings): Promise<boolean> {
  if (!(await isRepoOpen(ctx))) return false;
  return (await resolveCommit(ctx, `refs/heads/${remote.branch}`)) !== null;
}

function emptyMerge(): MergeOutcome {
  return { merged: false, mergeCommit: null, changedFiles: 0, conflicts: [], kept: [] };
}

/**
 * One sync: save this device's changes, fetch the branch, merge the other
 * devices' changes, and push. On a device without history the branch is
 * downloaded first, so its own files are added on top of the remote content.
 * With `preferUpload` the local files are committed first instead, which keeps
 * both versions as conflict copies when they overlap.
 */
export async function syncNow(ctx: RepoContext, remote: RemoteSettings, options: SyncOptions): Promise<SyncOutcome> {
  const phase = (next: SyncPhase) => options.onPhase?.(next);
  const now = options.now ?? (() => new Date());
  const ref = `refs/heads/${remote.branch}`;

  phase("prepare");
  await ensureConnected(ctx, remote);
  await requireBranch(ctx, remote.branch);

  let downloaded = false;
  if (!options.preferUpload && (await resolveCommit(ctx, ref)) === null) {
    phase("fetch");
    const theirs = await fetchBranch(ctx, remote);
    if (theirs) {
      phase("download");
      await downloadIntoVault(ctx, remote, theirs);
      downloaded = true;
    }
  }

  phase("commit");
  const commit = await commitAll(ctx, `同期: ${stamp(now())}（${options.deviceName}）`, options.author, remote.branch);
  let ours = await resolveCommit(ctx, ref);
  let merge = emptyMerge();
  let pushed = false;
  let remoteHadChanges = downloaded;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    phase("fetch");
    const theirs = await fetchBranch(ctx, remote);
    if (theirs && theirs !== ours && ours) {
      phase("merge");
      merge = await mergeRemoteBranch(ctx, remote, options.author, ours, theirs);
      ours = merge.mergeCommit;
      remoteHadChanges = true;
    }
    if (!ours || ours === theirs) break;
    phase("push");
    if (await pushBranch(ctx, remote)) {
      pushed = true;
      break;
    }
    if (attempt === MAX_ATTEMPTS) {
      throw new SyncError(
        "他の端末が同時に同期していて送信できませんでした。少し待ってからもう一度実行してください。",
        "push-rejected",
      );
    }
  }
  return { commit, remoteHadChanges, merge, pushed };
}

export function describeOutcome(outcome: SyncOutcome): string {
  const parts: string[] = [];
  const saved = outcome.commit.added + outcome.commit.modified + outcome.commit.deleted;
  if (outcome.commit.oid && saved > 0) parts.push(`保存 ${saved} 件`);
  if (outcome.merge.merged) parts.push(`取り込み ${outcome.merge.changedFiles} 件`);
  if (outcome.merge.conflicts.length > 0) parts.push(`両方残し ${outcome.merge.conflicts.length} 件`);
  if (outcome.merge.kept.length > 0) parts.push(`削除から復帰 ${outcome.merge.kept.length} 件`);
  if (outcome.pushed) parts.push("送信済み");
  return parts.length > 0 ? parts.join("・") : "変更なし";
}

export function describeError(error: unknown): string {
  if (error instanceof SyncError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return `同期できませんでした。${message.slice(0, 200)}`;
}
