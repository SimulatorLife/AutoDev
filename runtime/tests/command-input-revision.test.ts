import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { COMMAND_INPUT_PROBE } from "../src/mcp/command-input-revision.ts";

function fixture(): { root: string; workspace: string; dispose(): void } {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "autodev-input-revision-"))
  );
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  return {
    root,
    workspace,
    dispose: () => rmSync(root, { recursive: true, force: true })
  };
}

function revision(
  roots: readonly string[],
  maxEntries = 1000,
  maxBytes = 100_000
): string {
  return execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      COMMAND_INPUT_PROBE,
      String(maxEntries),
      String(maxBytes),
      ...roots
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

test("input observation hashes content and includes dirty and untracked files", () => {
  const { workspace, dispose } = fixture();
  try {
    const file = path.join(workspace, "source.ts");
    writeFileSync(file, "const value = 1;");
    const before = revision([workspace]);
    assert.match(before, /^[a-f0-9]{64}$/u);
    assert.equal(revision([workspace]), before);
    writeFileSync(file, "const value = 2;");
    const edited = revision([workspace]);
    assert.notEqual(edited, before);
    writeFileSync(path.join(workspace, "untracked.ts"), "export {};");
    assert.notEqual(revision([workspace]), edited);
  } finally {
    dispose();
  }
});

test("uncovered symlink targets and exceeded observation bounds cannot yield a proof", () => {
  const { root, workspace, dispose } = fixture();
  try {
    writeFileSync(path.join(workspace, "source.ts"), "abc");
    const reports =
      (reason: string) =>
      (error: unknown): boolean => {
        const stderr = (error as { stderr?: string }).stderr;
        return stderr === reason;
      };
    assert.throws(() => revision([workspace], 1), reports("entry_limit"));
    assert.throws(() => revision([workspace], 1000, 2), reports("byte_limit"));
    const external = path.join(root, "outside.txt");
    writeFileSync(external, "not covered");
    symlinkSync(external, path.join(workspace, "link"));
    assert.throws(() => revision([workspace]), reports("uncovered_link"));
  } finally {
    dispose();
  }
});

test("private inputs and in-tree symbolic links participate in revision checks", () => {
  const { root, workspace, dispose } = fixture();
  try {
    const cache = path.join(root, "cache");
    mkdirSync(cache);
    const file = path.join(cache, "dependency");
    writeFileSync(file, "v1");
    symlinkSync(file, path.join(workspace, "linked-dependency"));
    const before = revision([workspace, cache]);
    assert.match(before, /^[a-f0-9]{64}$/u);
    writeFileSync(file, "v2");
    assert.notEqual(revision([workspace, cache]), before);
  } finally {
    dispose();
  }
});
