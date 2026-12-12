import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { networkInterfaces } from "node:os";
import { randomInt } from "node:crypto";
import { Writable } from "node:stream";
import qrcode from "qrcode-generator";

/**
 * Desktop-only: serves one bare git repository over the local network so the
 * other devices can use it as their remote. The git protocol itself is handled
 * by `git http-backend`, which every desktop with Obsidian already has.
 */
export interface ServerStatus {
  running: boolean;
  url: string;
  branch: string;
  code: string;
  repoPath: string;
  error: string;
}

export interface ServerOptions {
  repoRoot: string;
  code: string;
  port: number;
  branch: string;
}

const AUTH_REALM = 'Basic realm="kantan-sync"';

/** Where the shared bare repository lives, next to the vault folder. */
export function serverRepoRoot(vaultBasePath: string): string {
  return join(dirname(vaultBasePath), "kantan-sync-server");
}

/** A six-digit pairing code that is easy to read out loud. */
export function makePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** The addresses other devices on the same network can reach. */
export function lanAddresses(): string[] {
  const found: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      found.push(entry.address);
    }
  }
  return found;
}

function authHeader(code: string): string {
  return `Basic ${Buffer.from(`sync:${code}`).toString("base64")}`;
}

export class VaultSyncServer {
  private server: Server | null = null;
  private readonly repoRoot: string;
  private readonly branch: string;
  private readonly code: string;
  private port: number;
  private error = "";

  constructor(options: ServerOptions) {
    this.repoRoot = options.repoRoot;
    this.branch = options.branch;
    this.code = options.code;
    this.port = options.port;
  }

  get repoPath(): string {
    return join(this.repoRoot, "repo.git");
  }

  async start(): Promise<number> {
    await this.ensureRepo();
    this.server = createServer((request, response) => this.handle(request, response));
    this.server.on("error", (error: Error) => {
      this.error = error.message;
    });
    const port = await new Promise<number>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, "0.0.0.0", () => {
        const address = this.server!.address();
        resolve(typeof address === "object" && address ? address.port : this.port);
      });
    });
    this.port = port;
    return port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  status(): ServerStatus {
    return {
      running: this.server !== null,
      url: this.port ? `http://127.0.0.1:${this.port}/repo.git` : "",
      branch: this.branch,
      code: this.code,
      repoPath: this.repoPath,
      error: this.error,
    };
  }

  /** URL another device on the same network should use. */
  lanUrl(address: string): string {
    return `http://${address}:${this.port}/repo.git`;
  }

  async ensureRepo(): Promise<void> {
    await fs.mkdir(this.repoRoot, { recursive: true });
    if (await exists(this.repoPath)) return;
    await runGit(dirname(this.repoPath), ["init", "--bare", "--initial-branch", this.branch, this.repoPath]);
    await runGit(this.repoPath, ["config", "http.receivepack", "true"]);
    await runGit(this.repoPath, ["config", "core.logAllRefUpdates", "true"]);
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const url = request.url ?? "/";
    const queryAt = url.indexOf("?");
    const path = queryAt >= 0 ? url.slice(0, queryAt) : url;
    const query = queryAt >= 0 ? url.slice(queryAt + 1) : "";

    // The pairing page is opened in a browser, which cannot answer a Basic
    // prompt inline, so it takes the code in the link instead.
    if (path === "/pair") {
      if (new URLSearchParams(query).get("code") !== this.code) {
        response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("コードが違います。パソコン側のQRコードを読み取り直してください。");
        return;
      }
      this.servePairPage(response, query);
      return;
    }

    if (path === "/qr") {
      if (new URLSearchParams(query).get("code") !== this.code) {
        response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("コードが違います。");
        return;
      }
      this.serveQrPage(response, query);
      return;
    }

    if (!this.authorized(request)) {
      response.writeHead(401, { "WWW-Authenticate": AUTH_REALM });
      response.end("Authentication required");
      return;
    }

    // Clients already use /repo.git/... in their URL, which is what the CGI wants.
    const pathInfo = path.startsWith("/repo.git") ? path : `/repo.git${path === "/" ? "/info/refs" : path}`;
    const child: ChildProcess = spawn(join(gitExecPath(), "git-http-backend"), [], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: this.repoRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathInfo,
        REQUEST_METHOD: request.method ?? "GET",
        QUERY_STRING: query,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: request.headers["content-length"] ?? "",
        REMOTE_USER: "sync",
        REMOTE_ADDR: request.socket.remoteAddress ?? "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    request.pipe(child.stdin as unknown as NodeJS.WritableStream);
    (child.stdout ?? process.stdout).pipe(new CgiParser(response));
    (child.stderr ?? process.stderr).resume();
    child.on("error", (error) => {
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain" });
      response.end(`git http-backend failed: ${error.message}`);
    });
  }

  private authorized(request: IncomingMessage): boolean {
    return request.headers.authorization === authHeader(this.code);
  }

  private pairUrlFor(address: string): string {
    return `http://${address}:${this.port}/pair?code=${encodeURIComponent(this.code)}&address=${encodeURIComponent(address)}`;
  }

  /** A page showing the QR to scan with the other device's camera. */
  private serveQrPage(response: ServerResponse, query: string): void {
    const params = new URLSearchParams(query);
    const address = params.get("address") ?? lanAddresses()[0] ?? "127.0.0.1";
    const target = this.pairUrlFor(address);
    const qr = qrcode(0, "M");
    qr.addData(target, "Byte");
    qr.make();
    const svg = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>かんたん同期 ペアリング</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:24px;text-align:center;background:#fff;color:#1c1c1c}
h1{font-size:20px;margin:8px 0 4px}p{color:#555;margin:6px 0}.qr{display:inline-block;padding:12px;background:#fff;border-radius:12px}
.code{font-size:30px;font-weight:700;letter-spacing:.2em;margin:10px 0}svg{width:300px;height:300px}</style>
</head><body>
<h1>スマホ・タブレットで読み取る</h1>
<p>カメラでこのQRを読み取ると、ブラウザが開きます。そのページの「Obsidian で設定する」を押してください。</p>
<div class="qr">${svg}</div>
<div class="code">${this.code}</div>
<p>同じ Wi-Fi に接続している必要があります。</p>
<p style="font-size:13px;color:#888">${target.replace(/code=[^&]*/, "code=******")}</p>
</body></html>`;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(html);
  }

  private servePairPage(response: ServerResponse, query: string): void {
    const params = new URLSearchParams(query);
    const address = params.get("address") ?? lanAddresses()[0] ?? "127.0.0.1";
    const link = `obsidian://kantan-sync?url=${encodeURIComponent(this.lanUrl(address))}` +
      `&branch=${encodeURIComponent(this.branch)}` +
      `&user=sync&token=${encodeURIComponent(this.code)}`;
    const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>かんたん同期に接続</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:28px;line-height:1.6;color:#1c1c1c;background:#fff}
a.open{display:block;text-align:center;background:#2f6fed;color:#fff;padding:18px;border-radius:12px;font-size:18px;font-weight:600;text-decoration:none;margin:22px 0}
code{background:#f2f2f2;padding:2px 6px;border-radius:6px}ol{padding-left:1.3em}li{margin:10px 0}.note{color:#666;font-size:14px}</style>
</head><body>
<h1>かんたん同期に接続</h1>
<p>このパソコンが配っているリポジトリに、この端末を繋ぎます。</p>
<ol>
<li>下のボタンを押すと Obsidian が開きます。</li>
<li>「設定を読み取りました」と出れば準備完了です。</li>
</ol>
<a class="open" href="${link}">Obsidian で設定する</a>
<p class="note">ボタンで開かないときは、Obsidian の「かんたん同期」設定にある「QRコードが効かないとき」に、次を貼り付けてください。<br>
<code>url=${this.lanUrl(address)}</code><br>
<code>user=sync</code><br>
<code>token=${this.code}</code></p>
<p class="note">このページは同じ Wi-Fi の中だけから見えます。使い終わったらパソコン側でサーバーを停止してください。</p>
</body></html>`;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(html);
  }
}

function gitExecPath(): string {
  // `/opt/homebrew/bin/git` on Apple silicon; `git` otherwise resolves from PATH.
  return process.env.GIT_EXEC_PATH?.trim() || "/opt/homebrew/opt/git/libexec/git-core";
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

function runGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
    });
  });
}

/** Splits a CGI response (headers, blank line, body) into a Node response. */
class CgiParser extends Writable {
  private readonly response: ServerResponse;
  private buffered = Buffer.alloc(0);
  private headersDone = false;

  constructor(response: ServerResponse) {
    super();
    this.response = response;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.headersDone) {
      this.response.write(chunk);
      callback();
      return;
    }
    this.buffered = Buffer.concat([this.buffered, chunk]);
    const separator = this.buffered.indexOf("\r\n\r\n");
    if (separator < 0) {
      callback();
      return;
    }
    const lines = this.buffered.subarray(0, separator).toString("latin1").split("\r\n");
    const status = /^Status:\s*(\d{3})/i.exec(lines[0] ?? "");
    if (status) {
      this.response.statusCode = Number(status[1]);
      lines.shift();
    }
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) this.response.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    this.headersDone = true;
    const rest = this.buffered.subarray(separator + 4);
    if (rest.length > 0) this.response.write(rest);
    this.buffered = Buffer.alloc(0);
    callback();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.headersDone && this.buffered.length > 0) this.response.write(this.buffered);
    this.response.end();
    callback();
  }
}

void isAbsolute;
void normalize;
