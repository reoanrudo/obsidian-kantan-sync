import { Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type { App, Plugin } from "obsidian";
import { DEFAULT_EXCLUDES } from "../excludes.ts";
import type KantanSyncPlugin from "../main.ts";
import { SetupQrModal } from "./setup-qr-modal.ts";

export class KantanSyncSettingTab extends PluginSettingTab {
  private readonly plugin: KantanSyncPlugin;
  private linkDraft: { getValue(): string; setValue(value: string): void } | null = null;

  constructor(app: App, plugin: KantanSyncPlugin) {
    super(app, plugin as unknown as Plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.statusSection(containerEl);
    this.repositorySection(containerEl);
    this.firstTimeSection(containerEl);
    this.autoSection(containerEl);
    this.authorSection(containerEl);
    this.excludeSection(containerEl);
    if (Platform.isDesktop) this.handoverSection(containerEl);
  }

  private section(containerEl: HTMLElement, text: string): void {
    containerEl.createEl("h3", { text });
  }

  private statusSection(containerEl: HTMLElement): void {
    const status = this.plugin.statusText();
    new Setting(containerEl)
      .setName("同期")
      .setDesc("この端末の変更を保存してリポジトリへ送り、他の端末の変更を取り込みます。")
      .addButton((button) =>
        button.setButtonText("今すぐ同期").setCta().onClick(() => void this.plugin.sync(true)),
      );
    new Setting(containerEl).setName("状態").setDesc(status);
  }

  private repositorySection(containerEl: HTMLElement): void {
    const settings = this.plugin.config;
    this.section(containerEl, "リポジトリ");
    new Setting(containerEl)
      .setName("リポジトリの URL")
      .setDesc("GitHub などの HTTPS の URL。例: https://github.com/ユーザー名/リポジトリ名")
      .addText((text) =>
        text
          .setPlaceholder("https://github.com/...")
          .setValue(settings.remoteUrl)
          .onChange(async (value) => {
            settings.remoteUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("ブランチ")
      .setDesc("通常は main のままで大丈夫です。")
      .addText((text) =>
        text
          .setPlaceholder("main")
          .setValue(settings.branch)
          .onChange(async (value) => {
            settings.branch = value.trim() || "main";
            await this.plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("ユーザー名")
      .setDesc("GitHub ならアカウント名。トークンとセットで使います。")
      .addText((text) =>
        text
          .setPlaceholder("github-user")
          .setValue(settings.username)
          .onChange(async (value) => {
            settings.username = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("トークン")
      .setDesc(
        "GitHub では Settings → Developer settings → Personal access tokens で「Contents: Read and write」権限のトークンを作ります。トークンはこの端末のプラグイン設定に保存され、同期には含まれません。",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("トークン")
          .setValue(settings.token)
          .onChange(async (value) => {
            settings.token = value.trim();
            await this.plugin.saveSettings();
          });
      });
    new Setting(containerEl).addButton((button) =>
      button.setButtonText("接続を確認").onClick(() => void this.plugin.testConnection()),
    );
  }

  private firstTimeSection(containerEl: HTMLElement): void {
    this.section(containerEl, "この端末の初めての設定");
    new Setting(containerEl)
      .setName("すでに同期しているリポジトリがある場合")
      .setDesc("新しいスマホやタブレットで押すと、リポジトリのノートがこの端末に入ります。")
      .addButton((button) =>
        button.setButtonText("この端末にダウンロード").onClick(() => void this.plugin.sync(true, "download")),
      );
    new Setting(containerEl)
      .setName("リポジトリがまだ空の場合")
      .setDesc("先に使っていたパソコンなどで押すと、この vault がリポジトリに入ります。")
      .addButton((button) =>
        button.setButtonText("この vault をアップロード").onClick(() => void this.plugin.sync(true, "upload")),
      );
  }

  private autoSection(containerEl: HTMLElement): void {
    const settings = this.plugin.config;
    this.section(containerEl, "自動同期");
    new Setting(containerEl)
      .setName("自動で同期する間隔（分）")
      .setDesc("0 にすると自動同期は off になります。")
      .addText((text) =>
        text
          .setPlaceholder("5")
          .setValue(String(settings.autoSyncMinutes))
          .onChange(async (value) => {
            const minutes = Number.parseInt(value, 10);
            settings.autoSyncMinutes =
              Number.isFinite(minutes) && minutes >= 0 ? Math.min(minutes, 24 * 60) : 0;
            await this.plugin.saveSettings();
            this.plugin.restartTimer();
          }),
      );
    new Setting(containerEl)
      .setName("Obsidian を開いたときに同期")
      .addToggle((toggle) =>
        toggle.setValue(settings.syncOnStartup).onChange(async (value) => {
          settings.syncOnStartup = value;
          await this.plugin.saveSettings();
        }),
      );
  }

  private authorSection(containerEl: HTMLElement): void {
    const settings = this.plugin.config;
    this.section(containerEl, "変更の記録に書く名前");
    new Setting(containerEl)
      .setName("端末の名前")
      .setDesc("どの端末で変更したかを残すための名前です。")
      .addText((text) =>
        text
          .setPlaceholder(this.plugin.defaultDeviceName())
          .setValue(settings.deviceName)
          .onChange(async (value) => {
            settings.deviceName = value.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(containerEl).setName("名前").addText((text) =>
      text
        .setPlaceholder("Taro Yamada")
        .setValue(settings.authorName)
        .onChange(async (value) => {
          settings.authorName = value;
          await this.plugin.saveSettings();
        }),
    );
    new Setting(containerEl).setName("メールアドレス").addText((text) =>
      text
        .setPlaceholder("you@example.com")
        .setValue(settings.authorEmail)
        .onChange(async (value) => {
          settings.authorEmail = value;
          await this.plugin.saveSettings();
        }),
    );
  }

  private excludeSection(containerEl: HTMLElement): void {
    const settings = this.plugin.config;
    this.section(containerEl, "同期しないファイル");
    new Setting(containerEl)
      .setName("追加で除外するパス")
      .setDesc(
        `常に除外されるもの: ${DEFAULT_EXCLUDES.join("、")}。1 行に 1 つ、vault のルートからのパスで書きます（例: private/ や **/*.png）。`,
      )
      .addTextArea((text) => {
        text
          .setPlaceholder("private/\n**/*.png")
          .setValue(settings.extraExcludes)
          .onChange(async (value) => {
            settings.extraExcludes = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 4;
      });
  }

  private handoverSection(containerEl: HTMLElement): void {
    this.section(containerEl, "スマホ・タブレットに設定を渡す");
    new Setting(containerEl)
      .setName("QRコードを表示")
      .setDesc(
        "スマホやタブレットのカメラで読み取ると、Obsidian が開いて URL・ユーザー名・トークンが入力され、そのまま最初の同期が始まります。読み取りが済んだらこの画面を閉じてください。",
      )
      .addButton((button) =>
        button.setButtonText("QRコードを表示").onClick(() => new SetupQrModal(this.plugin).open()),
      );
    new Setting(containerEl)
      .setName("QRコードが効かないとき")
      .setDesc(
        "パソコンの「QRコードを表示」にあるリンクをコピーして、ここに貼り付けてください。メモや AirDrop でスマホに送っても同じです。カメラを使わずに設定できます。",
      )
      .addTextArea((text) => {
        this.linkDraft = text;
        text.inputEl.rows = 3;
        text.inputEl.style.width = "100%";
        text.setPlaceholder("obsidian://kantan-sync?url=...&token=...");
      })
      .addButton((button) =>
        button.setButtonText("貼り付けた設定を使う").onClick(async () => {
          const raw = this.linkDraft?.getValue() ?? "";
          const ok = await this.plugin.applySetupLink(raw);
          if (ok && this.linkDraft) this.linkDraft.setValue("");
        }),
      );
  }

  /** Shown after an action finished; keeps the user on the settings screen. */
  refreshStatus(): void {
    this.display();
  }

  notify(message: string): void {
    new Notice(message, 8000);
  }
}
