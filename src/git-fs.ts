import type { FsClient } from "isomorphic-git";
import { enoent } from "./types.ts";
import type { VaultStorage } from "./types.ts";

const FILE_MODE = 0o100644;
const DIR_MODE = 0o040000;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

function basename(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Uint8Array.from(data as number[]);
  if (typeof data === "string") return encoder.encode(data);
  throw new Error("Unsupported file data for writing");
}

export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function bytesEqual(a: ArrayBuffer, b: Uint8Array): boolean {
  const left = new Uint8Array(a);
  if (left.byteLength !== b.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== b[index]) return false;
  }
  return true;
}

interface PromiseFs {
  readFile(path: string, options?: { encoding?: string } | string): Promise<Uint8Array | string>;
  writeFile(path: string, data: unknown): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string, options?: unknown): Promise<void>;
  rmdir(path: string): Promise<void>;
  stat(path: string): Promise<Record<string, unknown>>;
  lstat(path: string): Promise<Record<string, unknown>>;
  readlink(path: string): Promise<string>;
  symlink(target: string, path: string): Promise<void>;
}

/**
 * A promise-style isomorphic-git file system client backed by a VaultStorage.
 *
 * isomorphic-git binds `fs.promises` directly when it finds that property, so
 * the methods live there and mirror Node's `fs.promises`. isomorphic-git works
 * with absolute paths, so the vault is mounted at `root` and every path below
 * it is translated to a path relative to the vault root.
 */
export class GitFs {
  readonly promises: PromiseFs;

  private readonly storage: VaultStorage;
  private readonly root: string;

  constructor(storage: VaultStorage, root: string) {
    this.storage = storage;
    this.root = root.replace(/\/+$/, "");
    this.promises = {
      readFile: async (path, options) => this.readFile(path, options),
      writeFile: async (path, data) => this.writeFile(path, data),
      unlink: async (path) => this.storage.remove(this.rel(path)),
      readdir: async (path) => {
        const listed = await this.storage.list(this.rel(path));
        return [...listed.folders, ...listed.files].map(basename);
      },
      mkdir: async (path) => this.storage.mkdir(this.rel(path)),
      rmdir: async (path) => this.storage.rmdir(this.rel(path)),
      stat: async (path) => this.stat(path),
      lstat: async (path) => this.stat(path),
      readlink: async () => {
        throw Object.assign(new Error("symbolic links are not supported"), { code: "ENOSYS" });
      },
      symlink: async () => {
        throw Object.assign(new Error("symbolic links are not supported"), { code: "ENOSYS" });
      },
    };
  }

  private rel(path: unknown): string {
    const normalized = String(path ?? "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (normalized === this.root || normalized === "") return "";
    if (!normalized.startsWith(`${this.root}/`)) throw enoent(String(path));
    return normalized.slice(this.root.length + 1);
  }

  private async readFile(
    path: unknown,
    options?: { encoding?: string } | string,
  ): Promise<Uint8Array | string> {
    const rel = this.rel(path);
    const info = await this.storage.stat(rel);
    if (!info || info.type !== "file") throw enoent(rel);
    const bytes = new Uint8Array(await this.storage.readBinary(rel));
    const encoding = typeof options === "string" ? options : options?.encoding;
    return encoding === "utf8" || encoding === "utf-8" ? decoder.decode(bytes) : bytes;
  }

  private async writeFile(path: unknown, data: unknown): Promise<void> {
    await this.storage.writeBinary(this.rel(path), toExactArrayBuffer(toBytes(data)));
  }

  /**
   * isomorphic-git normalises stats into index entries and reads the numeric
   * timestamps as well as the Date fields, so this mirrors Node's fs.Stats.
   */
  private async stat(path: unknown): Promise<Record<string, unknown>> {
    const rel = this.rel(path);
    const info = await this.storage.stat(rel);
    if (!info) throw enoent(rel);
    const isDirectory = info.type === "folder";
    const size = isDirectory ? 0 : info.size;
    const mtimeMs = Number.isFinite(info.mtime) ? info.mtime : 0;
    const mtime = new Date(mtimeMs);
    return {
      type: info.type,
      dev: 0,
      ino: 0,
      mode: isDirectory ? DIR_MODE : FILE_MODE,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size,
      blksize: 4096,
      blocks: Math.ceil(size / 4096),
      atimeMs: mtimeMs,
      mtimeMs,
      ctimeMs: mtimeMs,
      birthtimeMs: mtimeMs,
      atime: mtime,
      mtime,
      ctime: mtime,
      birthtime: mtime,
      isFile: () => !isDirectory,
      isDirectory: () => isDirectory,
      isSymbolicLink: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  }
}

export function createGitFs(storage: VaultStorage, root: string): FsClient {
  return new GitFs(storage, root) as unknown as FsClient;
}
