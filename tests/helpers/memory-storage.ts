import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { enoent } from "../../src/types.ts";
import type { VaultList, VaultStat, VaultStorage } from "../../src/types.ts";

/** Vault storage backed by a plain directory. Each instance is one "device". */
export class MemoryDirStorage implements VaultStorage {
  readonly root: string;

  constructor(root?: string) {
    this.root = root ?? mkdtempSync(join(tmpdir(), "kantan-sync-test-"));
  }

  private abs(path: string): string {
    return join(this.root, path);
  }

  async list(path: string): Promise<VaultList> {
    const target = this.abs(path);
    const files: string[] = [];
    const folders: string[] = [];
    if (existsSync(target)) {
      for (const name of readdirSync(target)) {
        if (statSync(join(target, name)).isDirectory()) folders.push(name);
        else files.push(name);
      }
    }
    return { files, folders };
  }

  async stat(path: string): Promise<VaultStat | null> {
    if (path === "") return { type: "folder", size: 0, mtime: 0 };
    try {
      const info = statSync(this.abs(path));
      return { type: info.isDirectory() ? "folder" : "file", size: info.size, mtime: info.mtimeMs };
    } catch {
      return null;
    }
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const info = await this.stat(path);
    if (!info || info.type !== "file") throw enoent(path);
    const bytes = readFileSync(this.abs(path));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    mkdirSync(dirname(this.abs(path)), { recursive: true });
    writeFileSync(this.abs(path), Buffer.from(data));
  }

  async mkdir(path: string): Promise<void> {
    mkdirSync(this.abs(path), { recursive: true });
  }

  async rmdir(path: string): Promise<void> {
    const info = await this.stat(path);
    if (info && info.type === "folder") rmSync(this.abs(path), { recursive: true, force: true });
  }

  async remove(path: string): Promise<void> {
    const info = await this.stat(path);
    if (info) rmSync(this.abs(path), { force: true });
  }

  /** Test helper: write text as a device would save a note. */
  write(path: string, text: string): void {
    mkdirSync(dirname(this.abs(path)), { recursive: true });
    writeFileSync(this.abs(path), text);
  }

  read(path: string): string {
    return readFileSync(this.abs(path), "utf8");
  }

  has(path: string): boolean {
    return existsSync(this.abs(path));
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  /** All non-git files, relative paths, sorted. */
  files(): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const name of readdirSync(this.abs(rel))) {
        if (rel === "" && name === ".git") continue;
        const child = rel === "" ? name : `${rel}/${name}`;
        if (statSync(this.abs(child)).isDirectory()) walk(child);
        else out.push(child);
      }
    };
    if (existsSync(this.root)) walk("");
    return out.sort();
  }
}
