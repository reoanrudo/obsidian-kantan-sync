import { Modal } from "obsidian";
import type { App } from "obsidian";
import qrcode from "qrcode-generator";
import type KantanSyncPlugin from "../main.ts";

/** Modal that shows a QR code which hands the sync settings to another device. */
export class SetupQrModal extends Modal {
  private readonly plugin: KantanSyncPlugin;

  constructor(plugin: KantanSyncPlugin) {
    super(plugin.app as unknown as App);
    this.plugin = plugin;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("kantan-sync-pairing");
    contentEl.createEl("h2", { text: "スマホ・タブレットに設定を渡す" });
    contentEl.createEl("p", {
      text: "渡す先の端末で Obsidian を開き、このプラグインを有効にしてから読み取ってください。URL・ユーザー名・トークンが入力されます。ブランチは main になります。",
    });

    const uri = this.plugin.pairingUri();
    const qr = qrcode(0, "M");
    qr.addData(uri, "Byte");
    qr.make();
    const holder = contentEl.createEl("div", { cls: "kantan-sync-qr" });
    holder.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    const svg = holder.querySelector("svg");
    if (svg) {
      svg.setAttribute("width", "240");
      svg.setAttribute("height", "240");
    }

    contentEl.createEl("p", {
      text: "カメラで読み取れないときは、下のリンクをコピーして端末で開いてください。",
    });
    contentEl.createEl("div", { cls: "kantan-sync-uri", text: uri });

    contentEl.createEl("p", {
      text: "カメラで読み取れないときは、このリンクをコピーしてスマホに送り、スマホ側の「QRコードが効かないとき」に貼り付けてください。",
    });

    const actions = contentEl.createEl("div", { cls: "kantan-sync-actions" });
    const copy = actions.createEl("button", { text: "リンクをコピー" });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(uri);
        copy.setText("コピーしました");
      } catch {
        copy.setText("コピーできませんでした。上のリンクを選択してコピーしてください。");
      }
      window.setTimeout(() => copy.setText("リンクをコピー"), 2000);
    });
    const close = actions.createEl("button", { text: "閉じる" });
    close.addClass("mod-cta");
    close.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
