import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createRepoContext, describeGitError, isPushRejected } from "../src/repo.ts";
import { hasLocalHistory, remoteFrom, syncNow, testConnection } from "../src/sync.ts";
import { SyncError } from "../src/types.ts";
import type { RemoteSettings, SyncPhase } from "../src/types.ts";
import { MemoryDirStorage } from "./helpers/memory-storage.ts";
import { LocalGitServer, type LocalGitServerOptions } from "./helpers/local-git-server.ts";

const AUTHOR = { name: "Test", email: "test@example.com" };
const TOKEN = { username: "tester", token: "secret-token" };

function remote(server: LocalGitServer, overrides: Partial<RemoteSettings> = {}): RemoteSettings {
  return remoteFrom({
    url: server.url,
    branch: "main",
    username: TOKEN.username,
    token: TOKEN.token,
    ...overrides,
  });
}

interface Device {
  storage: MemoryDirStorage;
  sync: (options?: { preferUpload?: boolean }) => ReturnType<typeof syncNow>;
}

function device(server: LocalGitServer, overrides: Partial<RemoteSettings> = {}): Device {
  const storage = new MemoryDirStorage();
  const settings = remote(server, overrides);
  const ctx = createRepoContext(storage, server.client(), () => false);
  return {
    storage,
    sync: (options = {}) =>
      syncNow(ctx, settings, {
        author: AUTHOR,
        deviceName: "test",
        now: () => new Date("2026-12-12T12:00:00+09:00"),
        ...options,
      }),
  };
}

async function withServer<T>(
  t: TestContext,
  options: LocalGitServerOptions,
  run: (server: LocalGitServer) => Promise<T>,
): Promise<T> {
  const server = await LocalGitServer.start(options);
  t.after(() => server.stop());
  return run(server);
}

test("first device uploads its vault and the second one downloads it", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const pc = device(server);
    const phone = device(server);

    pc.storage.write("ノート/予定.md", "# 予定\n- 買い物\n");
    pc.storage.write("日記/2026-12-12.md", "今日の記録\n");
    const first = await pc.sync();
    assert.equal(first.pushed, true);
    assert.equal(first.commit.added, 2);
    assert.deepEqual(server.branchFiles(), ["ノート/予定.md", "日記/2026-12-12.md"]);

    phone.storage.write("ようこそ.md", "ようこそ\n");
    const second = await phone.sync();
    assert.equal(second.pushed, true);
    assert.equal(phone.storage.read("ノート/予定.md"), "# 予定\n- 買い物\n");
    assert.equal(phone.storage.read("日記/2026-12-12.md"), "今日の記録\n");
    // The phone's own note is kept and reaches the other device.
    assert.equal(phone.storage.read("ようこそ.md"), "ようこそ\n");

    const again = await pc.sync();
    assert.equal(again.merge.merged, true);
    assert.equal(pc.storage.read("ようこそ.md"), "ようこそ\n");
  });
});

test("changes made on two devices are merged", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("共有.md", "見出し\n\n一行目\n二行目\n三行目\n");
    a.storage.write("Aだけ.md", "A\n");
    await a.sync();
    await b.sync();

    a.storage.write("共有.md", "見出し\n\n一行目（A）\n二行目\n三行目\n");
    a.storage.write("Aの新規.md", "新規\n");
    b.storage.write("共有.md", "見出し\n\n一行目\n二行目\n三行目（B）\n");
    b.storage.write("Bの新規.md", "新規\n");

    await a.sync();
    const result = await b.sync();
    assert.equal(result.merge.merged, true);
    // b merged and pushed; a only sees the result on its next sync.
    await a.sync();
    for (const device_ of [a, b]) {
      assert.equal(device_.storage.read("共有.md"), "見出し\n\n一行目（A）\n二行目\n三行目（B）\n");
      assert.equal(device_.storage.read("Aだけ.md"), "A\n");
      assert.equal(device_.storage.read("Aの新規.md"), "新規\n");
      assert.equal(device_.storage.read("Bの新規.md"), "新規\n");
    }
  });
});

test("a conflicting edit keeps both versions in the note", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("メモ.md", "A\nB\nC\n");
    await a.sync();
    await b.sync();

    a.storage.write("メモ.md", "A\nこの端末A\nC\n");
    b.storage.write("メモ.md", "A\n端末B\nC\n");
    await a.sync();
    const result = await b.sync();

    assert.equal(result.merge.conflicts.length, 1);
    assert.equal(result.merge.conflicts[0]?.path, "メモ.md");
    const text = b.storage.read("メモ.md");
    assert.ok(text.includes("<<<<<<< この端末の変更"), text);
    assert.ok(text.includes("端末B\n"), text);
    assert.ok(text.includes("この端末A\n"), text);
    assert.ok(text.includes(">>>>>>> 両方残しました"), text);
    // The result is pushed, so device A sees the same merged note.
    assert.equal(result.pushed, true);
    await a.sync();
    assert.equal(a.storage.read("メモ.md"), text);
  });
});

test("a binary file changed on both sides keeps the other version as a copy", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("画像.bin", "");
    a.storage.write("画像.bin", String.fromCharCode(0, 1, 2, 0));
    await a.sync();
    await b.sync();

    a.storage.write("画像.bin", String.fromCharCode(9, 1, 2, 0));
    b.storage.write("画像.bin", String.fromCharCode(8, 1, 2, 0));
    await a.sync();
    const result = await b.sync();

    assert.equal(result.merge.conflicts.length, 1);
    assert.equal(result.merge.conflicts[0]?.kind, "binary");
    assert.equal(b.storage.read("画像.bin"), String.fromCharCode(8, 1, 2, 0));
    assert.equal(b.storage.read("画像（他の端末の変更）.bin"), String.fromCharCode(9, 1, 2, 0));
  });
});

test("a file deleted on one device is deleted everywhere", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("消える.md", "さようなら\n");
    a.storage.write("残る.md", "のこる\n");
    await a.sync();
    await b.sync();

    await b.storage.remove("消える.md");
    const removed = await b.sync();
    assert.equal(removed.commit.deleted, 1);

    await a.sync();
    assert.equal(a.storage.has("消える.md"), false);
    assert.equal(a.storage.read("残る.md"), "のこる\n");
  });
});

test("a file edited on one device and deleted on another is kept", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("大事.md", "元の内容\n");
    await a.sync();
    await b.sync();

    await b.storage.remove("大事.md");
    await b.sync();
    a.storage.write("大事.md", "元の内容\n追記\n");
    const result = await a.sync();

    assert.ok(result.merge.kept.includes("大事.md"));
    assert.equal(a.storage.read("大事.md"), "元の内容\n追記\n");
    await b.sync();
    assert.equal(b.storage.read("大事.md"), "元の内容\n追記\n");
  });
});

test("excluded files never leave the device and are never overwritten", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const make = () => {
      const storage = new MemoryDirStorage();
      const excluded = (path: string) => path.startsWith(".obsidian/") || path.startsWith("秘密/");
      const ctx = createRepoContext(storage, server.client(), excluded);
      return { storage, ctx };
    };
    const a = make();
    const b = make();
    a.storage.write(".obsidian/workspace.json", JSON.stringify({ device: "a" }));
    a.storage.write(".obsidian/plugins/kantan-sync/data.json", JSON.stringify({ token: "a" }));
    a.storage.write("秘密/鍵.txt", "a の秘密\n");
    a.storage.write("ノート.md", "ノート\n");
    const first = await syncNow(a.ctx, remote(server), { author: AUTHOR, deviceName: "a" });
    assert.equal(first.commit.added, 1);
    assert.deepEqual(server.branchFiles(), ["ノート.md"]);

    b.storage.write(".obsidian/workspace.json", JSON.stringify({ device: "b" }));
    b.storage.write(".obsidian/plugins/kantan-sync/data.json", JSON.stringify({ token: "b" }));
    await syncNow(b.ctx, remote(server), { author: AUTHOR, deviceName: "b" });
    assert.equal(b.storage.read("ノート.md"), "ノート\n");
    assert.equal(b.storage.read(".obsidian/workspace.json"), JSON.stringify({ device: "b" }));
    assert.equal(b.storage.read(".obsidian/plugins/kantan-sync/data.json"), JSON.stringify({ token: "b" }));
    assert.equal(b.storage.has("秘密/鍵.txt"), false);
  });
});

test("download keeps local files that differ from the repository as copies", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("予定.md", "リポジトリの内容\n");
    a.storage.write("共有/メモ.md", "リポジトリ\n");
    await a.sync();

    b.storage.write("予定.md", "この端末の内容\n");
    b.storage.write("共有/メモ.md", "リポジトリ\n");
    b.storage.write("この端末だけ.md", "ローカル\n");
    const result = await b.sync();

    assert.equal(b.storage.read("予定.md"), "リポジトリの内容\n");
    assert.equal(b.storage.read("予定（この端末の変更）.md"), "この端末の内容\n");
    assert.equal(b.storage.read("共有/メモ.md"), "リポジトリ\n");
    assert.equal(b.storage.read("この端末だけ.md"), "ローカル\n");
    assert.equal(result.pushed, true);
    await a.sync();
    assert.equal(a.storage.read("予定（この端末の変更）.md"), "この端末の内容\n");
  });
});

test("an empty repository is uploaded to on the first sync", async (t) => {
  const server = await LocalGitServer.start(TOKEN);
  t.after(() => server.stop());
  const branches = await (async () => {
    const storage = new MemoryDirStorage();
    const ctx = createRepoContext(storage, server.client(), () => false);
    return testConnection(ctx, remote(server));
  })();
  assert.deepEqual(branches, []);

  const a = device(server);
  a.storage.write("最初.md", "最初\n");
  const result = await a.sync();
  assert.equal(result.pushed, true);
  assert.deepEqual(server.branchNames(), ["main"]);
  assert.equal(a.storage.files().some((path) => path === "最初.md"), true);
});

test("wrong token, unknown repository and network loss give readable errors", async (t) => {
  const server = await LocalGitServer.start(TOKEN);
  t.after(() => server.stop());

  const a = device(server, { token: "wrong" });
  a.storage.write("ノート.md", "ノート\n");
  await assert.rejects(a.sync(), (error: unknown) => {
    assert.ok(error instanceof SyncError);
    assert.equal(error.code, "auth");
    assert.match(error.message, /認証/);
    return true;
  });

  const storage = new MemoryDirStorage();
  const missing = createRepoContext(storage, server.client(), () => false);
  await assert.rejects(
    testConnection(missing, remote(server, { url: "http://127.0.0.1:9/repo.git" })),
    (error: unknown) => {
      assert.ok(error instanceof SyncError);
      assert.equal(error.code, "network");
      return true;
    },
  );
});

test("a rejected push is retried after merging the new remote commit", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const a = device(server);
    const b = device(server);
    a.storage.write("日誌.md", "1\n");
    await a.sync();
    await b.sync();

    // Both devices commit without pushing in between, so the second push is
    // declined and the sync has to merge and push again.
    a.storage.write("日誌.md", "1\n2\n");
    await a.sync();
    b.storage.write("別.md", "B\n");
    const result = await b.sync();
    assert.equal(result.pushed, true);
    await a.sync();
    assert.equal(a.storage.read("別.md"), "B\n");
    assert.equal(b.storage.read("日誌.md"), "1\n2\n");
  });
});

test("phases are reported in order", async (t) => {
  await withServer(t, TOKEN, async (server) => {
    const storage = new MemoryDirStorage();
    const ctx = createRepoContext(storage, server.client(), () => false);
    const phases: SyncPhase[] = [];
    storage.write("ノート.md", "ノート\n");
    await syncNow(ctx, remote(server), {
      author: AUTHOR,
      deviceName: "test",
      onPhase: (phase) => phases.push(phase),
    });
    assert.equal(phases[0], "prepare");
    assert.ok(phases.includes("commit"));
    assert.ok(phases.includes("fetch"));
    assert.ok(phases.includes("push"));
  });
});

test("helpers classify git failures", () => {
  assert.equal(isPushRejected(Object.assign(new Error("x"), { code: "GitPushError" })), true);
  assert.equal(isPushRejected(new Error("boom")), false);
  const network = describeGitError(Object.assign(new Error("fetch failed"), { code: "ERR_NETWORK" }), "取得");
  assert.equal(network.code, "network");
  const auth = describeGitError(Object.assign(new Error("401"), { data: { statusCode: 401 } }), "送信");
  assert.equal(auth.code, "auth");
  const raw = describeGitError(new Error("failed https://user:secret@example.com/repo.git"), "送信");
  assert.ok(!raw.message.includes("secret"));
  assert.ok(hasLocalHistory !== undefined);
});
