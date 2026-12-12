import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictCopyPath, createExcludeMatcher, globToRegExp } from "../src/excludes.ts";
import { mergeText } from "../src/merge.ts";

test("glob rules match vault paths", () => {
  const match = createExcludeMatcher([
    ".obsidian/workspace.json",
    ".obsidian/plugins/*/data.json",
    ".trash/",
    "private/",
    "**/*.png",
  ]);
  assert.equal(match(".obsidian/workspace.json"), true);
  assert.equal(match(".obsidian/workspace-mobile.json"), false);
  assert.equal(match(".obsidian/plugins/kantan-sync/data.json"), true);
  assert.equal(match(".obsidian/plugins/kantan-sync/main.js"), false);
  assert.equal(match(".trash/old.md"), true);
  assert.equal(match("private/secret.md"), true);
  assert.equal(match("private/nested/secret.md"), true);
  assert.equal(match("notes/private/secret.md"), false);
  assert.equal(match("images/a.png"), true);
  assert.equal(match("a.png"), true);
  assert.equal(match("images/a.jpg"), false);
  assert.equal(match("notes/a.png.bak"), false);
});

test("globToRegExp anchors the whole path", () => {
  assert.equal(globToRegExp("/a/b.md").test("a/b.md"), true);
  assert.equal(globToRegExp("a/b.md").test("x/a/b.md"), false);
  assert.equal(globToRegExp("*.md").test("b.md"), true);
  assert.equal(globToRegExp("*.md").test("d/b.md"), false);
  assert.equal(globToRegExp("**/*.md").test("d/e/b.md"), true);
});

test("conflict copies are named after the file and its folder", () => {
  assert.equal(conflictCopyPath("notes/日記.md", "他の端末の変更"), "notes/日記（他の端末の変更）.md");
  assert.equal(conflictCopyPath("a/b.bin", "x"), "a/b（x）.bin");
  assert.equal(conflictCopyPath("noext", "x"), "noext（x）");
});

test("mergeText combines changes made to different places", () => {
  const base = "見出し\n\n一行目\n二行目\n三行目\n";
  const ours = base.replace("一行目", "一行目（この端末）");
  const theirs = base.replace("三行目", "三行目（他の端末）");
  const result = mergeText(base, ours, theirs);
  assert.equal(result.kind, "clean");
  assert.equal(result.text, "見出し\n\n一行目（この端末）\n二行目\n三行目（他の端末）\n");
});

test("mergeText keeps both versions of a conflicting hunk", () => {
  const base = "A\nB\nC\n";
  const result = mergeText(base, "A\nこの端末\nC\n", "A\n他の端末\nC\n");
  assert.equal(result.kind, "conflict");
  assert.ok(result.text.includes("<<<<<<< この端末の変更"));
  assert.ok(result.text.includes("この端末\n"));
  assert.ok(result.text.includes("======= 他の端末の変更"));
  assert.ok(result.text.includes("他の端末\n"));
  assert.ok(result.text.includes(">>>>>>> 両方残しました"));
  assert.ok(result.text.startsWith("A\n"));
  assert.ok(result.text.endsWith("C\n"));
});

test("mergeText keeps an addition made at the end by one side", () => {
  const result = mergeText("A\n", "A\nB\n", "A\nC\n");
  assert.equal(result.kind, "conflict");
  assert.ok(result.text.includes("B\n"));
  assert.ok(result.text.includes("C\n"));
});

test("mergeText is clean when one side did not change the file", () => {
  assert.deepEqual(mergeText("A\n", "A\n", "A\nB\n"), { kind: "clean", text: "A\nB\n" });
  assert.deepEqual(mergeText("A\n", "A\nB\n", "A\n"), { kind: "clean", text: "A\nB\n" });
});
