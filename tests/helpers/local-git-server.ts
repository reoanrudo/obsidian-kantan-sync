import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpClient } from "isomorphic-git";
import { createGitHttp } from "../../src/git-http.ts";

export interface LocalGitServerOptions {
  /** When set, the server demands this token (password) for every request. */
  username?: string;
  token?: string;
}

/**
 * A real git smart-HTTP server on localhost: `git http-backend` behind a tiny
 * Node proxy, over a bare repository. isomorphic-git exercises the same wire
 * protocol it uses against GitHub.
 */
/** Splits a CGI response (header block + body) into a Node HTTP response. */
class CgiResponseParser extends Writable {
  private readonly response: ServerResponse;
  private buffered: Buffer = Buffer.alloc(0);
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
    const status = /Status:\s*(\d{3})/i.exec(lines[0] ?? "");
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

export class LocalGitServer {
  url = "";
  readonly repoDir: string;
  private readonly server: Server;

  private constructor(server: Server, repoDir: string) {
    this.server = server;
    this.repoDir = repoDir;
  }

  static async start(options: LocalGitServerOptions = {}): Promise<LocalGitServer> {
    // git-http-backend resolves PATH_INFO against GIT_PROJECT_ROOT, so the bare
    // repository lives one level below the root it is served from.
    const parentDir = mkdtempSync(join(tmpdir(), "kantan-sync-remote-"));
    const repoDir = join(parentDir, "repo.git");
    git(parentDir, ["init", "--bare", "--initial-branch=main", repoDir]);
    git(repoDir, ["config", "http.receivepack", "true"]);
    const auth = options.token ? { username: options.username ?? "git", token: options.token } : null;
    const backend = join(git(repoDir, ["--exec-path"]).trim(), "git-http-backend");

    const server = createServer((request, response) => {
      if (auth) {
        const expected = `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`;
        if (request.headers.authorization !== expected) {
          response.writeHead(401, { "WWW-Authenticate": 'Basic realm="kantan-sync-test"' });
          response.end("authentication required");
          return;
        }
      }
      const rawUrl = request.url ?? "/";
      const queryAt = rawUrl.indexOf("?");
      const requestPath = queryAt >= 0 ? rawUrl.slice(0, queryAt) : rawUrl;
      const query = queryAt >= 0 ? rawUrl.slice(queryAt + 1) : "";
      // Serve the repository at /repo.git, which is where GIT_PROJECT_ROOT expects it.
      const pathInfo = `/repo.git${requestPath === "/" ? "/info/refs" : requestPath}`;
      const child: ChildProcess = spawn(backend, [], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: parentDir,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: pathInfo,
          REQUEST_METHOD: request.method,
          QUERY_STRING: query,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          CONTENT_LENGTH: request.headers["content-length"] ?? "",
          REMOTE_USER: "test",
          REMOTE_ADDR: "127.0.0.1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      request.pipe(child.stdin as NodeJS.WritableStream);
      // git-http-backend speaks CGI: headers, a blank line, then the body.
      const parser = new CgiResponseParser(response);
      (child.stdout ?? process.stdout).pipe(parser);
      (child.stderr ?? process.stderr).resume();
      child.on("error", (error) => {
        response.statusCode = 500;
        response.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The test server did not get a port");
    const instance = new LocalGitServer(server, repoDir);
    instance.url = `http://127.0.0.1:${address.port}`;
    return instance;
  }

  /** An isomorphic-git HTTP client that talks to this server with Node's fetch. */
  client(): HttpClient {
    return createGitHttp(async ({ url, method, headers, body }) => {
      const reply = await fetch(url, { method, headers, body });
      const buffer = await reply.arrayBuffer();
      const replyHeaders: Record<string, string> = {};
      reply.headers.forEach((value, key) => {
        replyHeaders[key] = value;
      });
      return { status: reply.status, headers: replyHeaders, body: buffer };
    });
  }

  /** SHA of a remote branch, or null when it does not exist. */
  branchSha(branch = "main"): string | null {
    const result = spawnSync("git", ["-C", this.repoDir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8" });
    const sha = (result.stdout ?? "").trim();
    return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /** Files of a remote branch, or null when the branch does not exist. */
  branchFiles(branch = "main"): string[] | null {
    if (!this.branchSha(branch)) return null;
    const listing = git(this.repoDir, ["ls-tree", "-r", "--name-only", `refs/heads/${branch}`]);
    return listing.split("\n").filter((line) => line !== "");
  }

  branchNames(): string[] {
    const listing = git(this.repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    return listing.split("\n").filter((line) => line !== "");
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(join(this.repoDir, ".."), { recursive: true, force: true });
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stderr}`);
  }
  return result.stdout ?? "";
}
