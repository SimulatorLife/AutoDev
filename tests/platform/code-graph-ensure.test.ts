import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  checkCodeGraphDatabase,
  codeGraphStateDir,
  ensureCodeGraph,
  gitRoot,
  runCodeGraphWorker
} from "@simulatorlife/autodev-runtime/platform/code-graph-ensure";
import { patchCodeGraphContextFalkorDb } from "@simulatorlife/autodev-runtime/platform/install-materializer";

interface Fixture {
  root: string;
  env: NodeJS.ProcessEnv;
  calls(): string[];
  setIndexed(paths: string[]): void;
  cleanup(): void;
}

// A git checkout plus a fake `codegraphcontext` that records each call and
// answers `query` with the repository paths the test says are indexed.
function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "autodev-code-graph-"));
  const repository = join(base, "repo");
  mkdirSync(repository);
  execFileSync("git", ["init", "-q"], { cwd: repository });
  writeFileSync(join(repository, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repository });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
    { cwd: repository }
  );
  const log = join(base, "calls.log");
  const indexed = join(base, "indexed.json");
  writeFileSync(log, "");
  writeFileSync(indexed, "[]");
  const binary = join(base, "codegraphcontext");
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  query)
    if [ -n "\${FAKE_CGC_QUERY_ERROR:-}" ]; then
      echo "Using database: falkordb-remote (source: /tmp/cgc.env, host: 127.0.0.1)" >&2
      echo "Database Connection Error: \${FAKE_CGC_QUERY_ERROR}" >&2
      exit 1
    fi
    echo "Services initialized."; cat "${indexed}" ;;
  index|update) exit "\${FAKE_CGC_EXIT:-0}" ;;
esac
`,
    { mode: 0o755 }
  );
  const root = gitRoot(repository);
  assert.ok(root);
  return {
    root,
    env: {
      ...process.env,
      CODEX_HOME: join(base, "codex"),
      AUTODEV_CODEGRAPHCONTEXT_BIN: binary
    },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    setIndexed: (paths) =>
      writeFileSync(indexed, JSON.stringify(paths.map((path) => ({ path })))),
    cleanup: () => rmSync(base, { recursive: true, force: true })
  };
}

test("a repository the graph does not list is indexed and stamped", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
  assert.deepEqual(f.calls().slice(1), [`index --no-progress ${f.root}`]);
  const stateDir = codeGraphStateDir(f.root, f.env);
  const state = JSON.parse(
    readFileSync(join(stateDir, "state.json"), "utf8")
  ) as { action: string; stamp: string };
  assert.equal(state.action, "index");
  assert.match(state.stamp, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(join(stateDir, "lock")), false);
});

test("a listed repository is refreshed, then skipped until the checkout changes", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.setIndexed([f.root]);
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
  assert.deepEqual(f.calls().slice(1), [`update --quiet ${f.root}`]);

  assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
  assert.equal(f.calls().length, 3, "a fresh graph only runs the query");

  writeFileSync(join(f.root, "b.ts"), "export const b = 2;\n");
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
  assert.equal(f.calls().at(-1), `update --quiet ${f.root}`);
});

test("a content edit to an already-dirty file invalidates the graph stamp", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.setIndexed([f.root]);
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");

  const tracked = join(f.root, "a.ts");
  writeFileSync(tracked, "export const a = 2;\n");
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
  writeFileSync(tracked, "export const a = 3;\n");
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");

  const untracked = join(f.root, "b.ts");
  writeFileSync(untracked, "export const b = 2;\n");
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
  writeFileSync(untracked, "export const b = 3;\n");
  assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
  assert.equal(f.calls().at(-1), `update --quiet ${f.root}`);
});

test("a stamp from an earlier run does not skip a repository the graph lost", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
  f.setIndexed([]);
  assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
});

test("a live lock holder makes the worker skip without calling CGC", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const stateDir = codeGraphStateDir(f.root, f.env);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "lock"), String(process.pid));
  assert.equal(runCodeGraphWorker(f.root, f.env), "locked");
  assert.deepEqual(f.calls(), []);
  assert.equal(
    readFileSync(join(stateDir, "lock"), "utf8"),
    String(process.pid)
  );
});

test("a lock left by an exited process is replaced", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const exited = spawnSync("true").pid;
  assert.ok(exited);
  const stateDir = codeGraphStateDir(f.root, f.env);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "lock"), String(exited));
  assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
  assert.equal(existsSync(join(stateDir, "lock")), false);
});

test("a failed index records no stamp, releases the lock, and retries next time", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const stateDir = codeGraphStateDir(f.root, f.env);
  assert.equal(
    runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_EXIT: "3" }),
    "failed"
  );
  assert.equal(existsSync(join(stateDir, "state.json")), false);
  assert.equal(existsSync(join(stateDir, "lock")), false);
  assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
});

test("ensureCodeGraph starts a worker for the checkout's top level only", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const started: { root: string; log: string }[] = [];
  const spawnWorker = (root: string, log: string): void => {
    started.push({ root, log });
  };
  const nested = join(f.root, "src");
  mkdirSync(nested);
  assert.equal(ensureCodeGraph(nested, f.env, spawnWorker), f.root);
  assert.deepEqual(started, [
    {
      root: f.root,
      log: join(codeGraphStateDir(f.root, f.env), "worker.log")
    }
  ]);

  const outside = mkdtempSync(join(tmpdir(), "autodev-code-graph-plain-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal(ensureCodeGraph(outside, f.env, spawnWorker), null);
  assert.equal(started.length, 1, "no worker outside a git checkout");
});

/**
The reason a check prints has to be the reason the child gave.

A command that exits non-zero leaves Node's own message as "Command failed:
<path> <args>", which names the command and nothing else. The operator who
has to act on it needs the database the command was using and the reason it
did not answer.
*/
function captureOutput(callback: () => void): {
  readonly stdout: string;
  readonly stderr: string;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalStdout = process.stdout.write;
  const originalStderr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    callback();
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
  }
  return { stdout: stdout.join(""), stderr: stderr.join("") };
}

test("the graph database is checked by asking it a question", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const output = captureOutput(() => {
    assert.equal(checkCodeGraphDatabase(f.env), 0);
  });
  assert.match(output.stdout, /ok CodeGraphContext graph database/u);
  assert.equal(output.stderr, "");
});

test("query passes a wide COLUMNS width so Rich-wrapped long paths stay valid JSON", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const longPath =
    "/private/tmp/claude-501/-Users-example--claude-spares-spare-ZpHXKa/ba1582a2-5665-495a-88ed-cfcb2ab2228d/scratchpad/cmd-accept";
  f.setIndexed([f.root, longPath]);
  const wrappingBinary = join(f.root, "..", "codegraphcontext-wrapping");
  writeFileSync(
    wrappingBinary,
    `#!/bin/sh
if [ "$1" = "query" ]; then
  # Mirror Rich Console.size: dumb-terminal mode (terminal + TERM=dumb) ignores COLUMNS and clamps to 80.
  is_terminal=0
  if [ "\${TTY_COMPATIBLE:-}" = "1" ]; then
    is_terminal=1
  elif [ "\${TTY_COMPATIBLE:-}" != "0" ] && [ -n "\${FORCE_COLOR:-}" ]; then
    is_terminal=1
  fi
  if [ "$is_terminal" = "1" ] && [ "\${TERM:-}" = "dumb" ]; then
    width=80
  else
    width="\${COLUMNS:-80}"
  fi
  echo "Services initialized."
  fold -w "$width" "${join(f.root, "..", "indexed.json")}"
  exit 0
fi
exit 0
`,
    { mode: 0o755 }
  );
  const wrappedEnvironment = {
    ...f.env,
    COLUMNS: "80",
    FORCE_COLOR: "1",
    TERM: "dumb",
    TTY_COMPATIBLE: "1",
    AUTODEV_CODEGRAPHCONTEXT_BIN: wrappingBinary
  };
  const output = captureOutput(() => {
    assert.equal(checkCodeGraphDatabase(wrappedEnvironment), 0);
  });
  assert.match(output.stdout, /ok CodeGraphContext graph database/u);
  assert.equal(output.stderr, "");
  assert.equal(runCodeGraphWorker(f.root, wrappedEnvironment), "updated");
});

test("a graph database that does not answer is named, with the reason it gave", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const output = captureOutput(() => {
    assert.equal(
      checkCodeGraphDatabase({
        ...f.env,
        FAKE_CGC_QUERY_ERROR: "Connection refused."
      }),
      1
    );
  });
  assert.match(
    output.stderr,
    /CodeGraphContext graph database is not answering/u
  );
  // The database it was using and the reason it did not answer: both are the
  // child's own words, because the check cannot infer them.
  assert.match(output.stderr, /falkordb-remote/u);
  assert.match(output.stderr, /Connection refused\./u);
});

test("a graph database that cannot be reached leaves the reason in the worker's own log", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const output = captureOutput(() => {
    assert.equal(
      runCodeGraphWorker(f.root, {
        ...f.env,
        FAKE_CGC_QUERY_ERROR: "Connection refused."
      }),
      "failed"
    );
  });
  // "failed" with no reason is the symptom this fixes: the worker said the
  // graph was not there and named nothing.
  assert.match(output.stderr, /code-graph-ensure:/u);
  assert.match(output.stderr, /Connection refused\./u);
});

test("patchCodeGraphContextFalkorDb updates upstream and prior patches so shutdown tries unauthenticated Redis after password failure", (t) => {
  const base = mkdtempSync(join(tmpdir(), "autodev-cgc-patch-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const coreDir = join(base, "core");
  mkdirSync(coreDir, { recursive: true });
  const workerPath = join(coreDir, "falkor_worker.py");
  const upstreamSample = [
    "        except Exception as e:",
    "            logger.error(",
    '                f"Port {port} is already occupied by another service and cannot be reused by FalkorDB. "',
    '                f"Please stop the conflicting service or configure a different port. "',
    '                f"Underlying error: {e}"',
    "            )",
    "            sys.exit(1)"
  ].join("\n");
  writeFileSync(workerPath, upstreamSample, "utf8");
  patchCodeGraphContextFalkorDb(base);
  const patchedFromUpstream = readFileSync(workerPath, "utf8");
  assert.match(
    patchedFromUpstream,
    /for pw in dict\.fromkeys\(\(os\.getenv\("FALKORDB_PASSWORD"\) or None, None\)\):/u
  );
  assert.match(
    patchedFromUpstream,
    / {16}f"Underlying error: \{e\}"\n {16}\)\n {16}sys\.exit\(1\)/u
  );

  // Also upgrades an already-patched single-password worker in place.
  const priorPatchSample = [
    "        except Exception as e:",
    "            try:",
    "                from redis import Redis",
    '                Redis(host="127.0.0.1", port=port, password=os.getenv("FALKORDB_PASSWORD") or None).shutdown(save=True)',
    "                time.sleep(0.3)",
    "            except Exception:",
    "                pass",
    '            if is_port_in_use("127.0.0.1", port):',
    "                logger.error(",
    '                    f"Port {port} is already occupied by another service and cannot be reused by FalkorDB. "',
    '                    f"Underlying error: {e}"',
    "                )",
    "                sys.exit(1)"
  ].join("\n");
  writeFileSync(workerPath, priorPatchSample, "utf8");
  patchCodeGraphContextFalkorDb(base);
  const upgraded = readFileSync(workerPath, "utf8");
  assert.match(
    upgraded,
    /for pw in dict\.fromkeys\(\(os\.getenv\("FALKORDB_PASSWORD"\) or None, None\)\):/u
  );
  assert.doesNotMatch(
    upgraded,
    /Redis\(host="127\.0\.0\.1", port=port, password=os\.getenv/u
  );
});
