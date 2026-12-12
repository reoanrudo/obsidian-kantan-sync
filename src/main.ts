import { Plugin, debounce } from "obsidian";
import type { PluginSettingTab } from "obsidian";
import { DEFAULT_EXCLUDES, createExcludeMatcher, parseExcludeRules } from "./excludes.ts";
import { createGitHttp } from "./git-http.ts";
import { requestUrlCaller } from "./platform/obsidian-http.ts";
import { ObsidianVaultStorage } from "./platform/obsidian-storage.ts";
import { createRepoContext, makeAuthor } from "./repo.ts";
import {
  describeError,
  describeOutcome,
  remoteFrom,
  stamp,
  syncNow,
  testConnection,
} from "./sync.ts";
import { DEFAULT_SETTINGS, PHASE_LABELS, isConfigured } from "./types.ts";
import type { KantanSyncSettings, RemoteSettings, SyncPhase, VaultStorage } from "./types.ts";
import { KantanSyncSettingTab } from "./ui/settings-tab.ts";

const SETUP_VERSION = "1";
type FirstTimeKind = "download" | "upload";

export default class KantanSyncPlugin extends Plugin {
  readonly config: KantanSyncSettings = { ...DEFAULT_SETTINGS };
  private tab: KantanSyncSettingTab | null = null;
  private timer: number | null = null;
  private running = false;
  private progressText = "";

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.tab = new KantanSyncSettingTab(this.app, this);
    this.addSettingTab(this.tab as unknown as PluginSettingTab);

    this.addRibbonIcon("refresh-cw", "かんたん同期: 今すぐ同期", () => void this.sync(true));
    this.addCommand({ id: "sync", name: "今すぐ同期", callback: () => void this.sync(true) });
    this.addCommand({ id: "download", name: "この端末にダウンロード", callback: () => void this.sync(true, "download") });
    this.addCommand({ id: "upload", name: "この vault をアップロード", callback: () => void this.sync(true, "upload") });

    this.registerObsidianProtocolHandler("kantan-sync", (params) => void this.onSetupLink(params));

    // A saved note counts as a change, so the next automatic sync waits a
    // quiet moment instead of catching the user mid-sentence.
    const settle = debounce(() => this.restartTimer(), 30_000, true);
    this.registerEvent(this.app.vault.on("modify", () => settle()));
    this.registerEvent(this.app.vault.on("delete", () => settle()));

    this.app.workspace.onLayoutReady(() => {
      this.restartTimer();
      if (this.config.syncOnStartup && this.isConfigured()) {
        void this.sync(false);
      }
    });
  }

  override onunload(): void {
    this.stopTimer();
    this.tab = null;
  }

  private async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<KantanSyncSettings> | null;
    Object.assign(this.config, saved ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.config);
  }

  isConfigured(): boolean {
    return isConfigured(this.config);
  }

  defaultDeviceName(): string {
    const userAgent = navigator.userAgent;
    if (/iPhone|iPod/.test(userAgent)) return "iPhone";
    if (/iPad/.test(userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "iPad";
    if (/Android/.test(userAgent)) return "Android";
    if (/Mac/.test(userAgent)) return "Mac";
    return "パソコン";
  }

  statusText(): string {
    if (this.running) return this.progressText || "同期しています…";
    if (this.config.lastError) {
      const when = this.config.lastErrorAt ? `${stamp(new Date(this.config.lastErrorAt))}　` : "";
      return `${when}前回の同期でエラー: ${this.config.lastError}`;
    }
    if (this.config.lastSyncAt) {
      return `${stamp(new Date(this.config.lastSyncAt))}　${this.config.lastSyncSummary || "同期済み"}`;
    }
    if (!this.isConfigured()) return "未設定です。下の「リポジトリ」を入力してください。";
    return "まだ同期していません。";
  }

  restartTimer(): void {
    this.stopTimer();
    const minutes = this.config.autoSyncMinutes;
    if (minutes <= 0 || !this.isConfigured()) return;
    this.timer = window.setInterval(() => void this.sync(false), Math.max(minutes, 1) * 60_000);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** The `obsidian://` link that hands the settings to another device. */
  pairingUri(): string {
    const s = this.config;
    const query = new URLSearchParams({
      v: SETUP_VERSION,
      url: s.remoteUrl.trim(),
      branch: s.branch.trim() || "main",
      user: s.username.trim(),
      token: s.token.trim(),
    });
    return `obsidian://kantan-sync?${query.toString()}`;
  }

  private remote(): RemoteSettings {
    return remoteFrom({
      url: this.config.remoteUrl,
      branch: this.config.branch,
      username: this.config.username,
      token: this.config.token,
    });
  }

  private context(storage: VaultStorage) {
    const excludes = createExcludeMatcher([
      ...DEFAULT_EXCLUDES,
      ...parseExcludeRules(this.config.extraExcludes),
    ]);
    return createRepoContext(storage, createGitHttp(requestUrlCaller), excludes);
  }

  private async onSetupLink(params: Record<string, string>): Promise<void> {
    if (params.v !== SETUP_VERSION) {
      this.notify("設定リンクの形式が古いか新しすぎて、このプラグインでは読めません。");
      return;
    }
    const url = (params.url ?? "").trim();
    const token = (params.token ?? "").trim();
    if (url === "" || token === "") {
      this.notify("設定リンクにリポジトリの URL かトークンが入っていません。");
      return;
    }
    this.config.remoteUrl = url;
    this.config.branch = (params.branch ?? "").trim() || "main";
    this.config.username = (params.user ?? "").trim();
    this.config.token = token;
    if (!this.config.deviceName) this.config.deviceName = this.defaultDeviceName();
    await this.saveSettings();
    this.restartTimer();
    void this.sync(true);
  }

  private notify(message: string): void {
    this.tab?.notify(message);
  }

  private begin(): boolean {
    if (this.running) {
      this.notify("同期はすでに動いています。終わるまでお待ちください。");
      return false;
    }
    if (!this.isConfigured()) {
      this.notify("先に設定画面でリポジトリの URL とトークンを入力してください。");
      this.openSettings();
      return false;
    }
    this.running = true;
    this.progressText = "準備しています…";
    this.tab?.refreshStatus();
    return true;
  }

  private openSettings(): void {
    // `setting` is not in the public typings but exists on the app object.
    const setting = (this.app as unknown as { setting: { open: () => void; openTabById: (id: string) => void } }).setting;
    setting.open();
    setting.openTabById("kantan-sync");
  }

  /**
   * Runs one sync. `firstTime` chooses the direction on a device that has no
   * history yet: "download" brings the repository's notes down before saving
   * local files, "upload" saves local files first.
   */
  sync(manual: boolean, firstTime?: FirstTimeKind): Promise<void> {
    if (!this.begin()) return Promise.resolve();
    const remote = this.remote();
    const ctx = this.context(new ObsidianVaultStorage(this.app.vault.adapter));
    const author = makeAuthor(remote, this.config.authorName, this.config.authorEmail);
    const deviceName = this.config.deviceName || this.defaultDeviceName();
    const onPhase = (phase: SyncPhase) => {
      this.progressText = PHASE_LABELS[phase];
      this.tab?.refreshStatus();
    };
    return (async () => {
      try {
        const preferUpload = firstTime === "upload";
        const outcome = await syncNow(ctx, remote, { author, deviceName, onPhase, preferUpload });
        const summary = describeOutcome(outcome);
        this.config.lastSyncAt = Date.now();
        this.config.lastSyncSummary = summary;
        this.config.lastError = "";
        this.config.lastErrorAt = 0;
        await this.saveSettings();
        if (manual) this.notify(`同期しました：${summary}`);
      } catch (error) {
        const message = describeError(error);
        this.config.lastError = message;
        this.config.lastErrorAt = Date.now();
        await this.saveSettings();
        this.notify(message);
      } finally {
        this.running = false;
        this.progressText = "";
        this.restartTimer();
        this.tab?.refreshStatus();
      }
    })();
  }

  testConnection(): Promise<void> {
    const remote = this.remote();
    if (remote.url === "") {
      this.notify("リポジトリの URL を入力してください。");
      return Promise.resolve();
    }
    if (remote.token === "") {
      this.notify("トークンを入力してください。");
      return Promise.resolve();
    }
    const ctx = this.context(new ObsidianVaultStorage(this.app.vault.adapter));
    return (async () => {
      try {
        const branches = await testConnection(ctx, remote);
        this.notify(
          branches.length > 0
            ? `接続できました。リポジトリのブランチ: ${branches.join(", ")}`
            : "接続できました。リポジトリは空です。",
        );
      } catch (error) {
        this.notify(describeError(error));
      }
    })();
  }
}

export type { KantanSyncPlugin as KantanSyncPluginType };
