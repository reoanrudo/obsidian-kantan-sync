import type { DataAdapter } from "obsidian";
import { enoent } from "../types.ts";
import type { VaultList, VaultStat, VaultStorage } from "../types.ts";

function parentOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

/** Vault access through Obsidian's adapter. Works on desktop and mobile. */
export class ObsidianVaultStorage implements VaultStorage {
  private readonly adapter: DataAdapter;
  private readonly knownFolders: Set<string> = new Set([""]);

  constructor(adapter: DataAdapter) {
    this.adapter = adapter;
  }

  private at(path: string): string {
    return path === "" ? "/" : path;
  }

  async list(path: string): Promise<VaultList> {
    return this.adapter.list(this.at(path));
  }

  async stat(path: string): Promise<VaultStat | null> {
    try {
      const info = await this.adapter.stat(this.at(path));
      if (!info) return null;
      return { type: info.type === "folder" ? "folder" : "file", size: info.size, mtime: info.mtime };
    } catch {
      return null;
    }
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const info = await this.stat(path);
    if (!info || info.type !== "file") throw enoent(path);
    return this.adapter.readBinary(this.at(path));
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.ensureFolder(parentOf(path));
    await this.adapter.writeBinary(this.at(path), data);
  }

  async mkdir(path: string): Promise<void> {
    await this.ensureFolder(path);
  }

  async rmdir(path: string): Promise<void> {
    if (!(await this.stat(path))) return;
    await this.adapter.rmdir(this.at(path), false);
  }

  async remove(path: string): Promise<void> {
    if (!(await this.stat(path))) return;
    await this.adapter.remove(this.at(path));
  }

  private async ensureFolder(folder: string): Promise<void> {
    if (folder === "" || this.knownFolders.has(folder)) return;
    await this.ensureFolder(parentOf(folder));
    try {
      await this.adapter.mkdir(this.at(folder));
    } catch {
      // The folder already exists.
    }
    this.knownFolders.add(folder);
  }
}
