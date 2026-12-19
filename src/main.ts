// Must be first: defines Buffer/process on phones before anything uses them.
import "./platform/globals.ts";
import { Platform, Plugin, debounce, requestUrl } from "obsidian";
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
import type { VaultSyncServer } from "./platform/vault-server.ts";
import { KantanSyncSettingTab } from "./ui/settings-tab.ts";

const SETUP_VERSION = "1";
type FirstTimeKind = "download" | "upload";

export default class KantanSyncPlugin extends Plugin {
  readonly config: KantanSyncSettings = { ...DEFAULT_SETTINGS };
  private tab: KantanSyncSettingTab | null = null;
  private timer: number | null = null;
  private running = false;
  private progressText = "";
  private server: VaultSyncServer | null = null;
  private serverPort = 0;
  private lanList: string[] = [];
  private nativeBinary: string | null = null;
  private nativeChecked = false;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.tab = new KantanSyncSettingTab(this.app, this);
    this.addSettingTab(this.tab as unknown as PluginSettingTab);

    this.addRibbonIcon("refresh-cw", "かんたん同期: 今すぐ同期", () => void this.sync(true));
    this.addCommand({ id: "sync", name: "今すぐ同期", callback: () => void this.sync(true) });
    this.addCommand({ id: "download", name: "この端末にダウンロード", callback: () => void this.sync(true, "download") });
    this.addCommand({ id: "upload", name: "この vault をアップロード", callback: () => void this.sync(true, "upload") });
    if (Platform.isDesktop) {
      this.addCommand({
        id: "be-host",
        name: "このパソコンを親機にする（同じ Wi-Fi の端末と同期）",
        callback: () => void this.beHost(),
      });
      this.addCommand({ id: "server-stop", name: "同期サーバーを停止", callback: () => void this.stopServer() });
    }

    this.registerObsidianProtocolHandler("kantan-sync", (params) => {
      const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
      void this.applySetupLink(`obsidian://kantan-sync?${query.toString()}`);
    });

    // A saved note counts as a change, so the next automatic sync waits a
    // quiet moment instead of catching the user mid-sentence.
    const settle = debounce(() => this.restartTimer(), 30_000, true);
    this.registerEvent(this.app.vault.on("modify", () => settle()));
    this.registerEvent(this.app.vault.on("delete", () => settle()));

    this.app.workspace.onLayoutReady(() => {
      void this.onReady();
    });
  }

  private async onReady(): Promise<void> {
    await this.detectNative();
    if (Platform.isDesktop && this.config.serverEnabled) {
      void this.ensureServer().catch((error: unknown) => {
        this.notify(`同期サーバーを再開できませんでした。${describeError(error)}`);
      });
    }
    this.restartTimer();
    if (this.config.syncOnStartup && this.readyForSync()) {
      void this.sync(false);
    }
  }

  override onunload(): void {
    this.stopTimer();
    // Closing the app must not be remembered as "the user turned the server off",
    // otherwise the next start cannot bring it back automatically.
    void this.shutdownServer();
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
    if (!this.readyForSync()) return "未設定です。下の「リポジトリ」を入力してください。";
    return "まだ同期していません。";
  }

  restartTimer(): void {
    this.stopTimer();
    const minutes = this.config.autoSyncMinutes;
    if (minutes <= 0 || !this.readyForSync()) return;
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

  /**
   * Applies a settings link (`obsidian://kantan-sync?...`) or the text pasted in
   * the settings screen. Failures always say what arrived, because a link that
   * silently does nothing is impossible to debug on a phone.
   */
  async applySetupLink(raw: string): Promise<boolean> {
    const text = raw.trim();
    if (text === "") {
      this.notify("設定リンクが空です。");
      return false;
    }
    console.info("[かんたん同期] 設定リンクを受け取りました:", this.maskLink(text));
    let pairs: Record<string, string> = {};
    const question = text.indexOf("?");
    if (question >= 0) {
      const query = text.slice(question + 1);
      try {
        pairs = Object.fromEntries(new URLSearchParams(query).entries());
      } catch {
        this.notify("リンクを読み取れませんでした。もう一度コピーしてください。");
        return false;
      }
    } else {
      // Allow pasting four lines such as "url=..." from a note.
      for (const line of text.split(/\r?\n/)) {
        const at = line.indexOf("=");
        if (at <= 0) continue;
        pairs[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
    }
    const received = Object.keys(pairs).join(", ") || "（なし）";
    const url = (pairs.url ?? "").trim();
    const token = (pairs.token ?? "").trim();
    if (url === "" || token === "") {
      this.notify(`リンクに URL かトークンがありません（受け取った項目: ${received}）。`);
      return false;
    }
    if (pairs.v && pairs.v !== SETUP_VERSION) {
      this.notify(`リンクの版が違います（${pairs.v}）。読み取った項目: ${received}`);
      return false;
    }
    this.config.remoteUrl = url;
    this.config.branch = (pairs.branch ?? "").trim() || "main";
    this.config.username = (pairs.user ?? "").trim();
    this.config.token = token;
    if (!this.config.deviceName) this.config.deviceName = this.defaultDeviceName();
    await this.saveSettings();
    this.tab?.refreshStatus();
    this.restartTimer();
    this.notify("設定を読み取りました。同期を始めます…");
    await this.sync(true);
    return true;
  }

  /** Hides the token when a link is written to the developer console. */
  private maskLink(link: string): string {
    return link.replace(/([?&]token=)[^&]*/i, "$1<hidden>").slice(0, 300);
  }

  /** True when this device can host the shared repository. */
  canHost(): boolean {
    return Platform.isDesktop;
  }

  serverStatus(): { running: boolean; url: string; code: string; lan: string[]; error: string } {
    if (!this.server) return { running: false, url: "", code: this.config.serverCode, lan: [], error: "" };
    const status = this.server.status();
    return { running: status.running, url: status.url, code: status.code, lan: this.lanList, error: status.error };
  }

  /**
   * Starts the built-in server, points this device at it, and syncs once. Other
   * devices on the same network pair with the code and the printed address.
   */
  async beHost(): Promise<void> {
    if (!this.canHost()) {
      this.notify("親機にできるのはパソコン版の Obsidian です。");
      return;
    }
    try {
      const code = await this.ensureServer();
      this.config.remoteUrl = `http://127.0.0.1:${this.serverPort}/repo.git`;
      this.config.username = "sync";
      this.config.token = code;
      this.config.serverEnabled = true;
      if (!this.config.deviceName) this.config.deviceName = this.defaultDeviceName();
      await this.saveSettings();
      this.tab?.refreshStatus();
      this.notify(`このパソコンを親機にしました。他の端末はコード ${code} で接続できます。`);
      await this.sync(true);
    } catch (error) {
      this.notify(`親機を開始できませんでした。${describeError(error)}`);
    }
  }

  /** Closes the socket without touching the saved setting. */
  private async shutdownServer(): Promise<void> {
    if (!this.server) return;
    await this.server.stop();
    this.server = null;
  }

  /** The user's explicit stop: remembered, so it stays off after a restart. */
  async stopServer(): Promise<void> {
    const wasRunning = this.server !== null;
    await this.shutdownServer();
    this.config.serverEnabled = false;
    await this.saveSettings();
    this.tab?.refreshStatus();
    if (wasRunning) this.notify("同期サーバーを停止しました。");
  }

  /** The http address other devices open to pair (its button opens Obsidian). */
  pairPageUrl(): string {
    const status = this.serverStatus();
    if (!status.running || status.lan.length === 0) return "";
    const address = status.lan[0] ?? "";
    return `http://${address}:${this.serverPort}/pair?code=${encodeURIComponent(status.code)}&address=${encodeURIComponent(address)}`;
  }

  /** Starts the server if it is not running and returns the pairing code. */
  async ensureServer(): Promise<string> {
    if (!Platform.isDesktop) throw new Error("この端末ではサーバーを動かせません。");
    if (!this.config.serverCode) {
      const { makePairingCode } = await import("./platform/vault-server.ts");
      this.config.serverCode = makePairingCode();
      await this.saveSettings();
    }
    if (this.server) return this.config.serverCode;
    const { VaultSyncServer, lanAddresses, serverRepoRoot } = await import("./platform/vault-server.ts");
    const basePath = (this.app.vault.adapter as unknown as { getBasePath?: () => string }).getBasePath?.();
    if (!basePath) throw new Error("vault の場所が分かりませんでした。");
    this.server = new VaultSyncServer({
      repoRoot: serverRepoRoot(basePath),
      code: this.config.serverCode,
      port: this.config.serverPort,
      branch: this.config.branch || "main",
    });
    this.serverPort = await this.server.start();
    this.lanList = lanAddresses();
    this.tab?.refreshStatus();
    return this.config.serverCode;
  }

  async regenerateCode(): Promise<string> {
    const { makePairingCode } = await import("./platform/vault-server.ts");
    this.config.serverCode = makePairingCode();
    await this.saveSettings();
    if (this.server) {
      await this.server.stop();
      this.server = null;
      await this.ensureServer();
      // This device's own remote uses the same code.
      this.config.token = this.config.serverCode;
      await this.saveSettings();
    }
    this.tab?.refreshStatus();
    return this.config.serverCode;
  }

  private notify(message: string): void {
    this.tab?.notify(message);
  }

  private begin(native = false): boolean {
    if (this.running) {
      this.notify("同期はすでに動いています。終わるまでお待ちください。");
      return false;
    }
    if (!native && !this.isConfigured()) {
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
  async sync(manual: boolean, firstTime?: FirstTimeKind): Promise<void> {
    // Desktop: prefer the native Rust engine when the binary is installed.
    // Phones (and desktops without the binary) keep using the JS implementation.
    if (Platform.isDesktop) {
      const binary = await this.detectNative();
      if (binary) {
        if (!this.begin(true)) return;
        await this.syncNative(binary, manual);
        return;
      }
    }
    if (!this.begin()) return;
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

  /** True when this device can sync: JS settings configured, or the Rust engine binary is present (desktop). */
  private readyForSync(): boolean {
    return this.isConfigured() || this.nativeBinary !== null;
  }

  /** Looks for the native Rust engine (`kantan-sync`). Desktop only; cached. */
  private async detectNative(): Promise<string | null> {
    if (!Platform.isDesktop) return null;
    if (this.nativeChecked) return this.nativeBinary;
    this.nativeChecked = true;
    try {
      const mod = await import("./native.ts");
      this.nativeBinary = mod.findNativeBinary();
    } catch {
      this.nativeBinary = null;
    }
    return this.nativeBinary;
  }

  /**
   * Runs the native Rust engine (kantan-sync CLI) on this desktop vault. It does
   * commit / fetch / merge / push with the system git, so it needs no remote URL
   * or token in the plugin settings — the vault's git config is used.
   */
  private async syncNative(binary: string, manual: boolean): Promise<void> {
    const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
    const basePath = adapter.getBasePath?.();
    const deviceName = this.config.deviceName || this.defaultDeviceName();
    try {
      if (!basePath) throw new Error("vault の場所が分かりませんでした。");
      this.progressText = "同期しています…（Rust エンジン）";
      this.tab?.refreshStatus();
      const { runNativeSync } = await import("./native.ts");
      const result = await runNativeSync(binary, basePath, deviceName);
      if (!result.ok) throw new Error(result.error || "同期できませんでした。");
      const summary = result.summary || "変更なし";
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
  }

  /**
   * Checks the configured remote step by step and reports what actually came
   * back. Phones can block plain http, which looks like a plain "cannot
   * connect" without this.
   */
  async diagnose(): Promise<string> {
    const remote = this.remote();
    if (remote.url === "") return "リポジトリの URL が空です。";
    const origin = (() => {
      try {
        return new URL(remote.url).origin;
      } catch {
        return "";
      }
    })();
    if (origin === "") return `URL の形が正しくありません: ${remote.url}`;
    const lines: string[] = [`URL: ${remote.url}`];
    const probe = async (label: string, url: string, headers: Record<string, string> = {}) => {
      try {
        const res = await requestUrl({ url, method: "GET", headers, throw: false });
        lines.push(`${label}: HTTP ${res.status}（${res.arrayBuffer.byteLength} バイト）`);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        lines.push(`${label}: ${text.slice(0, 160)}`);
      }
    };
    await probe("ルート", `${origin}/`);
    const basic = "Basic " + btoa(`${remote.username || "sync"}:${remote.token}`);
    await probe("git", `${remote.url.replace(/\/$/, "")}/info/refs?service=git-upload-pack`, {
      Authorization: basic,
    });
    if (/CLEARTEXT|cleartext|App Transport Security|not permitted/i.test(lines.join(" "))) {
      lines.push("→ この端末は http（暗号化なし）の通信を遮断しています。");
    }
    return lines.join("\n");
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
