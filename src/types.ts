/**
 * Storage abstraction shared by the git adapter, the sync engine, and tests.
 * All paths are relative to the vault root and use "/" separators ("" is the root).
 */
export interface VaultStat {
  type: "file" | "folder";
  size: number;
  mtime: number;
}

export interface VaultList {
  files: string[];
  folders: string[];
}

export interface VaultStorage {
  list(path: string): Promise<VaultList>;
  stat(path: string): Promise<VaultStat | null>;
  /** Throws an error with code "ENOENT" when the file is missing. */
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Creates parent folders when needed. */
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  /** No error when the folder already exists. */
  mkdir(path: string): Promise<void>;
  /** Removes an empty folder. */
  rmdir(path: string): Promise<void>;
  /** No error when the file is already gone. */
  remove(path: string): Promise<void>;
}

export interface RemoteSettings {
  url: string;
  branch: string;
  username: string;
  token: string;
}

export interface Author {
  name: string;
  email: string;
}

export interface KantanSyncSettings {
  remoteUrl: string;
  branch: string;
  username: string;
  token: string;
  authorName: string;
  authorEmail: string;
  deviceName: string;
  /** Minutes between automatic syncs. 0 turns the timer off. */
  autoSyncMinutes: number;
  syncOnStartup: boolean;
  /** Extra paths to keep out of sync, one per line. */
  extraExcludes: string;
  /** Desktop only: run the built-in server other devices sync through. */
  serverEnabled: boolean;
  serverPort: number;
  serverCode: string;
  lastSyncAt: number;
  lastSyncSummary: string;
  lastErrorAt: number;
  lastError: string;
}

export const DEFAULT_SETTINGS: KantanSyncSettings = {
  remoteUrl: "",
  branch: "main",
  username: "",
  token: "",
  authorName: "",
  authorEmail: "",
  deviceName: "",
  autoSyncMinutes: 5,
  syncOnStartup: true,
  extraExcludes: "",
  serverEnabled: false,
  serverPort: 8765,
  serverCode: "",
  lastSyncAt: 0,
  lastSyncSummary: "",
  lastErrorAt: 0,
  lastError: "",
};

/** An error that is meant to be shown to the user as-is. */
export class SyncError extends Error {
  code: string;

  constructor(message: string, code = "sync-error") {
    super(message);
    this.name = "SyncError";
    this.code = code;
  }
}

export function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
}

export interface CommitOutcome {
  oid: string | null;
  added: number;
  modified: number;
  deleted: number;
}

export interface MergeConflict {
  path: string;
  kind: "text" | "binary";
  copyPath?: string;
}

export interface MergeOutcome {
  /** True when a merge commit was created. */
  merged: boolean;
  mergeCommit: string | null;
  /** Files in the working directory that changed because of the merge. */
  changedFiles: number;
  conflicts: MergeConflict[];
  /** Files that were deleted on one side and changed on the other, and were kept. */
  kept: string[];
}

export interface SyncOutcome {
  commit: CommitOutcome;
  /** True when the remote branch had commits this device did not have. */
  remoteHadChanges: boolean;
  merge: MergeOutcome;
  pushed: boolean;
}

export type SyncPhase =
  | "prepare"
  | "commit"
  | "fetch"
  | "merge"
  | "push"
  | "download";

export const PHASE_LABELS: Record<SyncPhase, string> = {
  prepare: "準備中…",
  commit: "この端末の変更を保存中…",
  fetch: "リポジトリを確認中…",
  merge: "他の端末の変更を取り込み中…",
  push: "リポジトリへ送信中…",
  download: "ノートをダウンロード中…",
};

export function isConfigured(settings: KantanSyncSettings): boolean {
  return settings.remoteUrl.trim() !== "" && settings.token.trim() !== "";
}
