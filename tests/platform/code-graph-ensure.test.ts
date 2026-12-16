import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    acquireCodeGraphReadLease,
    checkCodeGraphDatabase,
    type CodeGraphRepositorySummary,
    codeGraphStateDirectory,
    createAdmittedCodeGraphEnsurer,
    ensureCodeGraph,
    gitRoot,
    inspectCodeGraphRepository,
    isCodeGraphRepositoryHealthy,
    runCodeGraphWorker
} from "@simulatorlife/autodev-runtime/platform/code-graph-ensure";
import { type CodeGraphContextInstallation, resolveCodeGraphContextInstallation } from "@simulatorlife/autodev-runtime/platform/code-graph-package";
import { patchCodeGraphContextFalkorDatabase, patchManagedCodeGraphDiscovery } from "@simulatorlife/autodev-runtime/platform/install-materializer";
import { resolveCodeGraphContextBinary } from "@simulatorlife/autodev-runtime/shared/executables";

interface Fixture {
    root: string;
    env: NodeJS.ProcessEnv;
    calls(): string[];
    setIndexed(paths: string[]): void;
    setRepositories(repositories: readonly CodeGraphRepositorySummary[]): void;
    cleanup(): void;
}

// A git checkout plus a fake `codegraphcontext` that records each call and
// answers `query` with the repository summaries the test configures.
function fixture(): Fixture {
    const base = mkdtempSync(join(tmpdir(), "autodev-code-graph-"));
    const repository = join(base, "repo");
    mkdirSync(repository);
    execFileSync("git", ["init", "-q"], { cwd: repository });
    writeFileSync(join(repository, "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repository });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repository });
    const log = join(base, "calls.log");
    const indexed = join(base, "indexed.json");
    writeFileSync(log, "");
    writeFileSync(indexed, "[]");
    const graphPaths = join(base, "graph-paths.json");
    writeFileSync(graphPaths, "[]");
    const inventory = join(base, "inventory.mjs");
    writeFileSync(
        inventory,
        String.raw`
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const [mode, root, summaryFile, pathsFile] = process.argv.slice(2);
function discover(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const absolute = path.join(directory, entry.name);
        if (entry.name === ".git" || entry.name === "not-discovered.ts") return [];
        if (entry.isDirectory()) return discover(absolute);
        return entry.isFile() && entry.name.endsWith(".ts") ? [absolute] : [];
    });
}
const paths = discover(root).sort();
if (mode === "inventory") {
    if (process.env.FAKE_CGC_INVENTORY_FAIL === "1") process.exit(1);
    const hash = createHash("sha256");
    for (const file of paths) hash.update(file).update("\0").update(readFileSync(file));
    console.log("AUTODEV_CGC_INVENTORY=" + JSON.stringify({ stamp: hash.digest("hex"), paths: paths.map((file) => path.relative(root, file)), codeFiles: paths.length }));
} else {
    const indexedPaths = paths.map((file) => ({ path: file }));
    if (process.env.FAKE_CGC_WRONG_PATH === "1" && indexedPaths.length) indexedPaths[0].path = path.join(root, "wrong.ts");
    writeFileSync(pathsFile, JSON.stringify(indexedPaths));
    const codeFiles = process.env.FAKE_CGC_MINIMAL_CODE === "1" ? 0 : paths.length;
    writeFileSync(summaryFile, JSON.stringify([{ path: root, files: paths.length, codeFiles, symbols: codeFiles }]));
}
`
    );
    const binary = join(base, "codegraphcontext");
    writeFileSync(
        binary,
        `#!/bin/sh
# Inventory and exact coverage have their own fixture data. Retain the
# operation log for aggregate probes and graph mutations.
if [ "$1" = "autodev-inventory" ]; then
  exec "${process.execPath}" "${inventory}" inventory "$2"
fi
if [ "$1" = "query" ] && [ "$2" = "MATCH (r:Repository)-[:CONTAINS*]->(f:File) RETURN DISTINCT f.path AS path" ]; then
  cat "${graphPaths}"
  exit 0
fi
echo "$*" >> "${log}"
case "$1" in
  query)
    if [ -n "\${FAKE_CGC_QUERY_ERROR:-}" ]; then
      echo "Using database: falkordb-remote (source: /tmp/cgc.env, host: 127.0.0.1)" >&2
      echo "Database Connection Error: \${FAKE_CGC_QUERY_ERROR}" >&2
      exit 1
    fi
    echo "Services initialized."; cat "${indexed}" ;;
  index|update)
    if [ "\${FAKE_CGC_DELAY:-0}" = "1" ]; then
      echo "mutation-started"
      sleep 2
    fi
    if [ "\${FAKE_CGC_SIGNAL:-0}" = "1" ]; then
      kill -TERM $$
    fi
    if [ "\${FAKE_CGC_EXIT:-0}" != "0" ]; then
      exit "\${FAKE_CGC_EXIT}"
    fi
    if [ "\${FAKE_CGC_CHANGE_CHECKOUT:-0}" = "1" ]; then
      printf "// concurrent edit\\n" >> "$3/changed.ts"
    elif [ "\${FAKE_CGC_CHANGE_CHECKOUT:-0}" = "once" ] && [ ! -f "$3/changed.ts" ]; then
      printf "export const changed = 1;\\n" > "$3/changed.ts"
    fi
    if [ "\${FAKE_CGC_KEEP_INDEXED:-0}" != "1" ]; then
      "${process.execPath}" "${inventory}" index "$3" "${indexed}" "${graphPaths}"
    fi
    exit 0 ;;
esac
`,
        { mode: 0o755 }
    );
    const root = gitRoot(repository);
    assert.ok(root);
    const setRepositories = (repositories: readonly CodeGraphRepositorySummary[]): void => {
        writeFileSync(indexed, JSON.stringify(repositories));
    };
    return {
        root,
        env: {
            ...process.env,
            CODEX_HOME: join(base, "codex"),
            AUTODEV_CODEGRAPHCONTEXT_BIN: binary
        },
        calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
        setIndexed: (paths) => setRepositories(paths.map((path) => ({ path, files: 1, codeFiles: 1, symbols: 1 }))),
        setRepositories,
        cleanup: () => rmSync(base, { recursive: true, force: true })
    };
}

test("graph reads require a completed healthy index and exclude concurrent refresh", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /pending/u);
    f.setRepositories([{ path: f.root, files: 0, codeFiles: 0, symbols: 0 }]);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_KEEP_INDEXED: "1" }), "failed");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /last indexing attempt failed/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    try {
        assert.equal(reader.summary.files, 1);
        assert.equal(reader.summary.symbols, 1);
        const calls = f.calls().length;
        assert.equal(runCodeGraphWorker(f.root, f.env), "locked");
        assert.equal(f.calls().length, calls);
    } finally {
        reader.release();
    }
    reader.release();
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    writeFileSync(join(stateDirectory, "lock"), String(process.pid));
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /in progress or was interrupted/u);
});

test("the indexing worker refuses foreign graph membership before modifying a graph", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    f.setIndexed([f.root, join(f.root, "..", "foreign")]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "failed");
    assert.equal(f.calls().length, 1);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /last indexing attempt failed/u);
});

test("a repository the graph does not list is indexed and stamped", (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    assert.equal(f.calls()[1], `index --no-progress ${f.root}`);
    assert.equal(f.calls().length, 3, "index runs pre-check query, index, and post-index readiness query");
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    const state = JSON.parse(readFileSync(join(stateDirectory, "state.json"), "utf8")) as { action: string; stamp: string };
    assert.equal(state.action, "index");
    assert.match(state.stamp, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(join(stateDirectory, "lock")), false);
});

test("a listed repository is refreshed, then skipped until the checkout changes", (t) => {
    const f = fixture();
    t.after(f.cleanup);
    f.setIndexed([f.root]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    assert.equal(f.calls()[1], `update --quiet ${f.root}`);

    const callsAfterUpdate = f.calls().length;
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    assert.equal(f.calls().length, callsAfterUpdate + 1, "a fresh graph only runs the query");

    writeFileSync(join(f.root, "b.ts"), "export const b = 2;\n");
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    assert.equal(f.calls().at(-2), `update --quiet ${f.root}`);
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
    assert.equal(f.calls().at(-2), `update --quiet ${f.root}`);
});

test("renames and deletions invalidate the graph, but committing indexed bytes does not", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    writeFileSync(join(f.root, "unaffected.ts"), "export const unaffected = 1;\n");
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    execFileSync("git", ["mv", "a.ts", "renamed name.ts"], { cwd: f.root });
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "rename"], { cwd: f.root });
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    rmSync(join(f.root, "renamed name.ts"));
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
});

test("staging, unstaging and empty commits preserve an already-indexed working tree", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    writeFileSync(join(f.root, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(f.root, "b.ts"), "export const b = 3;\n");
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    execFileSync("git", ["add", "."], { cwd: f.root });
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    execFileSync("git", ["reset", "-q", "HEAD", "--", "a.ts", "b.ts"], { cwd: f.root });
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    execFileSync("git", ["add", "."], { cwd: f.root });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "content"], { cwd: f.root });
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "empty"], { cwd: f.root });
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    writeFileSync(join(f.root, "a.ts"), "export const a = 4;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
});

test("file-to-directory and directory-to-file transitions invalidate the working tree", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    const original = join(f.root, "a.ts");
    rmSync(original);
    mkdirSync(original);
    writeFileSync(join(original, "nested.ts"), "export const nested = 1;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    execFileSync("git", ["add", "."], { cwd: f.root });
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    rmSync(original, { recursive: true });
    writeFileSync(original, "export const a = 2;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
});

test("assume-unchanged and skip-worktree flags do not hide source edits from graph freshness", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    execFileSync("git", ["update-index", "--assume-unchanged", "a.ts"], { cwd: f.root });
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    writeFileSync(join(f.root, "a.ts"), "export const a = 5;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    execFileSync("git", ["update-index", "--no-assume-unchanged", "--skip-worktree", "a.ts"], { cwd: f.root });
    writeFileSync(join(f.root, "a.ts"), "export const a = 6;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
});

test("only the upstream-discovered inventory determines freshness", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    writeFileSync(join(f.root, "not-discovered.ts"), "export const ignored = 1;\n");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    writeFileSync(join(f.root, ".gitignore"), "revived.ts\n");
    writeFileSync(join(f.root, "revived.ts"), "export const revived = 1;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    writeFileSync(join(f.root, "revived.ts"), "export const revived = 2;\n");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, { ...f.env, FAKE_CGC_INVENTORY_FAIL: "1" }), /freshness could not be verified/u);
});

test("matching aggregate counts cannot certify an incorrect graph file inventory", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_WRONG_PATH: "1" }), "failed");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /coverage could not be verified/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
});

test("minimal File nodes cannot certify discovered code-file coverage", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_MINIMAL_CODE: "1" }), "failed");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /coverage could not be verified/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
});

test("a completed index rejects stale reads and edits during a graph query", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    try {
        writeFileSync(join(f.root, "a.ts"), "export const a = 2;\n");
        await assert.rejects(() => reader.verifyCurrent(), /index is stale/u);
    } finally {
        reader.release();
    }
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /index is stale/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const refreshed = await acquireCodeGraphReadLease(f.root, f.env);
    refreshed.release();
});

test("checkout freshness observation yields to the event loop and releases a cancelled lease", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    const controller = new AbortController();
    const reading = acquireCodeGraphReadLease(f.root, f.env, controller.signal);
    // The shared lease is held even while the asynchronous stamp is running.
    assert.equal(runCodeGraphWorker(f.root, f.env), "locked");
    const rejection = assert.rejects(reading, { name: "AbortError" });
    controller.abort();
    await rejection;
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
});

test("a checkout changed during indexing cannot publish a completed index", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_CHANGE_CHECKOUT: "1" }), "failed");
    assert.equal(f.calls().filter((call) => call.startsWith("index ")).length, 1);
    assert.equal(f.calls().filter((call) => call.startsWith("update ")).length, 0);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /checkout changed while indexing/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
});

test("a checkout change backs off from failure settlement across gateway generations", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_CHANGE_CHECKOUT: "once" }), "failed");
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    const reservation = Number(readFileSync(join(stateDirectory, "launch.json"), "utf8"));
    assert.ok(Number.isFinite(reservation));
    const launched: string[] = [];
    const spawnWorker = (root: string): void => {
        launched.push(root);
    };
    const ensure = createAdmittedCodeGraphEnsurer(f.env, spawnWorker, () => reservation + 29_999);
    await ensure(f.root);
    assert.deepEqual(launched, []);
    await createAdmittedCodeGraphEnsurer(f.env, spawnWorker, () => reservation + 30_000)(f.root);
    assert.deepEqual(launched, [f.root]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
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
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(join(stateDirectory, "lock"), String(process.pid));
    assert.equal(runCodeGraphWorker(f.root, f.env), "locked");
    assert.deepEqual(f.calls(), []);
    assert.equal(readFileSync(join(stateDirectory, "lock"), "utf8"), String(process.pid));
});

test("a lock left by an exited process is replaced", (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const exited = spawnSync("true").pid;
    assert.ok(exited);
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    mkdirSync(stateDirectory, { recursive: true });
    writeFileSync(join(stateDirectory, "lock"), String(exited));
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
    assert.equal(existsSync(join(stateDirectory, "lock")), false);
});

test("an interrupted graph mutation cannot be overwritten or automatically replayed", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    const marker = join(stateDirectory, "failure.json");
    const interrupted = JSON.stringify({ status: "indexing", stage: "index", at: new Date().toISOString() });
    writeFileSync(marker, interrupted, { mode: 0o600 });
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /process settlement is unverified/u);
    await createAdmittedCodeGraphEnsurer(f.env, () => assert.fail("uncertain graph mutation must not be replayed"))(f.root);
    assert.equal(runCodeGraphWorker(f.root, f.env), "failed");
    assert.equal(readFileSync(marker, "utf8"), interrupted);
    assert.deepEqual(f.calls(), []);
    // Corrupt recovery evidence is equally insufficient to authorize a writer.
    writeFileSync(marker, "invalid record");
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /process settlement is unverified/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "failed");
    assert.deepEqual(f.calls(), []);
});

test("a surviving mutation guard settles after coordinator death and permits a verified retry", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const worker = fileURLToPath(import.meta.resolve("@simulatorlife/autodev-runtime/platform/code-graph-ensure"));
    const child = spawn(process.execPath, [worker, "--worker", f.root], {
        cwd: f.root,
        env: { ...f.env, FAKE_CGC_DELAY: "1" },
        stdio: ["ignore", "pipe", "pipe"]
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    child.stderr.resume();
    const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
    const [started] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
    assert.match(String(started), /mutation-started/u);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill("SIGKILL");
    await exited;
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /process settlement is unverified/u);
    const calls = f.calls();
    assert.equal(runCodeGraphWorker(f.root, f.env), "failed");
    assert.deepEqual(f.calls(), calls, "a second graph mutation cannot run before settlement");
    child.stdout.resume();
    await closed;
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    const receipt = JSON.parse(readFileSync(join(stateDirectory, "mutation-settlement.json"), "utf8")) as { id: string; exitCode: number };
    const attempt = JSON.parse(readFileSync(join(stateDirectory, "failure.json"), "utf8")) as { id: string };
    assert.equal(receipt.id, attempt.id);
    assert.equal(receipt.exitCode, 0);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /interrupted/u);
    const startedWorkers: string[] = [];
    await createAdmittedCodeGraphEnsurer(f.env, (root) => {
        startedWorkers.push(root);
    })(f.root);
    assert.deepEqual(startedWorkers, [f.root]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const reader = await acquireCodeGraphReadLease(f.root, f.env);
    reader.release();
});

test("a signalled index process records uncertain settlement and refuses automatic retry", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_SIGNAL: "1" }), "failed");
    const calls = f.calls();
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /process settlement is unverified/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "failed");
    assert.deepEqual(f.calls(), calls);
});

test("a failed index records no stamp, releases the lock, and retries next time", (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    const output = captureOutput(() => {
        assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_EXIT: "3" }), "failed");
    });
    // The index writes to the terminal, so the child's status is the account
    // the worker's log keeps.
    assert.match(output.stderr, /exited with status 3/u);
    assert.equal(existsSync(join(stateDirectory, "state.json")), false);
    assert.equal(existsSync(join(stateDirectory, "lock")), false);
    assert.equal(runCodeGraphWorker(f.root, f.env), "indexed");
});

test("admitted graph scheduling coalesces launches, retries and never widens a workspace", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const nested = join(f.root, "nested");
    mkdirSync(nested);
    let time = 0;
    const started: string[] = [];
    const ensure = createAdmittedCodeGraphEnsurer(
        f.env,
        (root, log, environment) => {
            assert.equal(environment, f.env);
            assert.equal(log, join(codeGraphStateDirectory(root, f.env), "worker.log"));
            started.push(root);
        },
        () => time
    );
    await assert.rejects(() => ensure(nested), /admitted repository root/);
    assert.equal(started.length, 0);
    await ensure(f.root);
    await ensure(f.root);
    const replacement = createAdmittedCodeGraphEnsurer(
        f.env,
        (root) => {
            started.push(root);
        },
        () => time
    );
    await replacement(f.root);
    time += 29_999;
    await replacement(f.root);
    assert.deepEqual(started, [f.root]);
    time += 1;
    await replacement(f.root);
    await ensure(f.root);
    assert.deepEqual(started, [f.root, f.root]);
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
            log: join(codeGraphStateDirectory(f.root, f.env), "worker.log")
        }
    ]);

    const outside = mkdtempSync(join(tmpdir(), "autodev-code-graph-plain-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    assert.equal(ensureCodeGraph(outside, f.env, spawnWorker), null);
    assert.equal(started.length, 1, "no worker outside a git checkout");
});

/**
The reason a check prints has to be the reason the child gave.

The bare fact that a command exited non-zero names nothing. The operator who
has to act on it needs the database the command was using and the reason it
did not answer, read from the child's own output.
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
    const longPath = "/private/tmp/claude-501/-Users-example--claude-spares-spare-ZpHXKa/ba1582a2-5665-495a-88ed-cfcb2ab2228d/scratchpad/cmd-accept";
    f.setIndexed([f.root, longPath]);
    const wrappingBinary = join(f.root, "..", "codegraphcontext-wrapping");
    writeFileSync(
        wrappingBinary,
        `#!/bin/sh
if [ "$1" != "query" ] || [ "$2" = "MATCH (r:Repository)-[:CONTAINS*]->(f:File) RETURN DISTINCT f.path AS path" ]; then
  exec "${f.env.AUTODEV_CODEGRAPHCONTEXT_BIN}" "$@"
fi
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
    f.setIndexed([f.root]);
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
    assert.match(output.stderr, /CodeGraphContext graph database is not answering/u);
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

test("patchCodeGraphContextFalkorDatabase updates upstream and prior patches so shutdown tries unauthenticated Redis after password failure", (t) => {
    const base = mkdtempSync(join(tmpdir(), "autodev-cgc-patch-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const coreDirectory = join(base, "core");
    mkdirSync(coreDirectory, { recursive: true });
    const workerPath = join(coreDirectory, "falkor_worker.py");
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
    patchCodeGraphContextFalkorDatabase(base);
    const patchedFromUpstream = readFileSync(workerPath, "utf8");
    assert.match(patchedFromUpstream, /for pw in dict\.fromkeys\(\(os\.getenv\("FALKORDB_PASSWORD"\) or None, None\)\):/u);
    assert.match(patchedFromUpstream, / {16}f"Underlying error: \{e\}"\n {16}\)\n {16}sys\.exit\(1\)/u);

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
    patchCodeGraphContextFalkorDatabase(base);
    const upgraded = readFileSync(workerPath, "utf8");
    assert.match(upgraded, /for pw in dict\.fromkeys\(\(os\.getenv\("FALKORDB_PASSWORD"\) or None, None\)\):/u);
    assert.doesNotMatch(upgraded, /Redis\(host="127\.0\.0\.1", port=port, password=os\.getenv/u);

    // Re-applying after upgrade and patching database_falkordb.py stay idempotent.
    patchCodeGraphContextFalkorDatabase(base);
    assert.equal(readFileSync(workerPath, "utf8"), upgraded);

    const databasePath = join(coreDirectory, "database_falkordb.py");
    writeFileSync(databasePath, "atexit.register(self.shutdown)\n", "utf8");
    patchCodeGraphContextFalkorDatabase(base);
    assert.equal(readFileSync(databasePath, "utf8"), "atexit.register(self.close_driver)\n");
});

test("zero linked symbols on indexed code files fails readiness and forces refresh", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    f.setIndexed([f.root]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    assert.equal(runCodeGraphWorker(f.root, f.env), "fresh");

    // Simulate the FalkorDB occurrence_index bug: files and codeFiles are present,
    // but 0 symbols are linked via `(File)-[:CONTAINS]->(symbol)`.
    f.setRepositories([{ path: f.root, files: 103, codeFiles: 90, symbols: 0 }]);
    const summary = inspectCodeGraphRepository(f.root, f.env);
    assert.deepEqual(summary, {
        path: f.root,
        files: 103,
        codeFiles: 90,
        symbols: 0
    });
    assert.equal(isCodeGraphRepositoryHealthy(summary), false);

    const unhealthyCheck = captureOutput(() => {
        assert.equal(checkCodeGraphDatabase(f.env, f.root), 1);
    });
    assert.match(unhealthyCheck.stderr, /CodeGraphContext graph database is unhealthy.*90 indexed code files.*0 linked symbols/u);

    // If the refresh itself still yields 0 linked symbols, the worker fails
    // instead of stamping the broken graph fresh. Preserve last-success evidence
    // but refuse all graph reads until recovery succeeds.
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    const failedRefresh = captureOutput(() => {
        assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_KEEP_INDEXED: "1" }), "failed");
    });
    assert.match(failedRefresh.stderr, /0 linked symbols/u);
    assert.equal(existsSync(join(stateDirectory, "state.json")), true);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /coverage could not be verified.*last successful index/u);
    assert.equal(existsSync(join(stateDirectory, "lock")), false);

    // Once the underlying index produces linked symbols, refresh succeeds and
    // database readiness returns healthy.
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    assert.equal(existsSync(join(stateDirectory, "state.json")), true);
    const healthyCheck = captureOutput(() => {
        assert.equal(checkCodeGraphDatabase(f.env, f.root), 0);
    });
    assert.match(healthyCheck.stdout, /ok CodeGraphContext graph database/u);
    assert.equal(healthyCheck.stderr, "");
});

test("failed update invalidates prior freshness while preserving the last success", async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    f.setIndexed([f.root]);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    const stateDirectory = codeGraphStateDirectory(f.root, f.env);
    assert.equal(existsSync(join(stateDirectory, "state.json")), true);

    writeFileSync(join(f.root, "b.ts"), "export const b = 2;\n");
    assert.equal(runCodeGraphWorker(f.root, { ...f.env, FAKE_CGC_EXIT: "1" }), "failed");
    assert.equal(existsSync(join(stateDirectory, "state.json")), true);
    await assert.rejects(() => acquireCodeGraphReadLease(f.root, f.env), /last indexing attempt failed.*attempt age.*last successful index/u);
    assert.equal(runCodeGraphWorker(f.root, f.env), "updated");
    assert.equal(existsSync(join(stateDirectory, "failure.json")), false);
});

test("non-code repositories with zero symbols remain healthy while empty repositories fail", (t) => {
    const f = fixture();
    t.after(f.cleanup);
    f.setRepositories([{ path: f.root, files: 6, codeFiles: 0, symbols: 0 }]);
    assert.equal(
        isCodeGraphRepositoryHealthy({
            path: f.root,
            files: 6,
            codeFiles: 0,
            symbols: 0
        }),
        true
    );
    const okOutput = captureOutput(() => {
        assert.equal(checkCodeGraphDatabase(f.env, f.root), 0);
    });
    assert.match(okOutput.stdout, /ok CodeGraphContext graph database/u);

    f.setRepositories([{ path: f.root, files: 0, codeFiles: 0, symbols: 0 }]);
    const emptyOutput = captureOutput(() => {
        assert.equal(checkCodeGraphDatabase(f.env, f.root), 1);
    });
    assert.match(emptyOutput.stderr, /0 indexed files/u);
});

test("patchCodeGraphContextFalkorDatabase drops FalkorDB occurrence_index range indexes idempotently", (t) => {
    const base = mkdtempSync(join(tmpdir(), "autodev-cgc-schema-patch-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const indexingDirectory = join(base, "tools", "indexing");
    mkdirSync(indexingDirectory, { recursive: true });
    const schemaPath = join(indexingDirectory, "schema.py");
    const upstreamSchema = [
        "                # occurrence_index is part of the MERGE key for these labels",
        "                # (#1393), so it belongs in the supporting index.",
        "                for _label, _var in POSITIONAL_IDENTITY_LABELS.items():",
        "                    ddl.run(",
        '                        f"CREATE INDEX IF NOT EXISTS FOR ({_var}:{_label}) "',
        '                        f"ON ({_var}.name, {_var}.path, {_var}.line_number, {_var}.occurrence_index)"',
        "                    )"
    ].join("\n");
    writeFileSync(schemaPath, `${upstreamSchema}\n`, "utf8");

    patchCodeGraphContextFalkorDatabase(base);
    const patched = readFileSync(schemaPath, "utf8");
    assert.match(patched, /DROP INDEX FOR \(\{_var\}:\{_label\}\) "\n\s+f"ON \(\{_var\}\.occurrence_index\)"/u);
    assert.match(patched, /ON \(\{_var\}\.name, \{_var\}\.path, \{_var\}\.line_number\)"/u);
    assert.doesNotMatch(patched, /ON \(\{_var\}\.name, \{_var\}\.path, \{_var\}\.line_number, \{_var\}\.occurrence_index\)"/u);

    // Applying the patch a second time is a no-op.
    patchCodeGraphContextFalkorDatabase(base);
    assert.equal(readFileSync(schemaPath, "utf8"), patched);
});

function findInstalledCgcVenv(): CodeGraphContextInstallation | null {
    const binary = resolveCodeGraphContextBinary();
    return binary ? resolveCodeGraphContextInstallation(binary) : null;
}

test("CodeGraphContext package resolution follows the active executable across pipx homes", (t) => {
    // The resolution follows the executable it actually runs, so the fixture
    // has to describe physical paths.
    const temporary = mkdtempSync(join(tmpdir(), "autodev-cgc-package-resolution-"));
    const base = realpathSync(temporary);
    t.after(() => rmSync(base, { recursive: true, force: true }));

    const scriptsDirectory = process.platform === "win32" ? "Scripts" : "bin";
    const pythonName = process.platform === "win32" ? "python.exe" : "python";
    const activeVenv = join(base, "current", "venvs", "codegraphcontext");
    const inactiveVenv = join(base, "legacy", "venvs", "codegraphcontext");
    const activePackage =
        process.platform === "win32"
            ? join(activeVenv, "Lib", "site-packages", "codegraphcontext")
            : join(activeVenv, "lib", "python3.13", "site-packages", "codegraphcontext");
    const inactivePackage =
        process.platform === "win32"
            ? join(inactiveVenv, "Lib", "site-packages", "codegraphcontext")
            : join(inactiveVenv, "lib", "python3.11", "site-packages", "codegraphcontext");
    const activeScripts = join(activeVenv, scriptsDirectory);
    const inactiveScripts = join(inactiveVenv, scriptsDirectory);
    mkdirSync(activePackage, { recursive: true });
    mkdirSync(inactivePackage, { recursive: true });
    mkdirSync(activeScripts, { recursive: true });
    mkdirSync(inactiveScripts, { recursive: true });
    const activeBinary = join(activeScripts, "codegraphcontext");
    const inactiveBinary = join(inactiveScripts, "codegraphcontext");
    writeFileSync(activeBinary, "", { mode: 0o755 });
    writeFileSync(join(activeScripts, pythonName), "");
    writeFileSync(inactiveBinary, "", { mode: 0o755 });
    writeFileSync(join(inactiveScripts, pythonName), "");

    const launcherDirectory = join(base, "bin");
    mkdirSync(launcherDirectory);
    const launcher = join(launcherDirectory, "codegraphcontext");
    symlinkSync(activeBinary, launcher);

    assert.deepEqual(resolveCodeGraphContextInstallation(launcher), {
        binaryPath: realpathSync(activeBinary),
        python: join(activeScripts, pythonName),
        packageDirectory: activePackage,
        venvDirectory: activeVenv
    });
});

test("[host] managed inventory uses the pinned upstream discovery and is read-only", (t) => {
    const installed = findInstalledCgcVenv();
    if (!installed) assert.fail("local codegraphcontext pipx venv is required");
    const { python, packageDirectory: installedPackageDirectory } = installed;
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "autodev-cgc-inventory-"));
    const base = realpathSync(temporaryDirectory);
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const overlay = join(base, "overlay");
    const packageDirectory = join(overlay, "codegraphcontext");
    mkdirSync(overlay);
    cpSync(installedPackageDirectory, packageDirectory, { recursive: true });
    const packageEntries = readdirSync(packageDirectory, { withFileTypes: true });
    for (const entry of packageEntries) {
        if (entry.name === "__pycache__") rmSync(join(packageDirectory, entry.name), { recursive: true, force: true });
    }
    patchManagedCodeGraphDiscovery(packageDirectory);

    // The managed integration has to survive an installer that runs again over
    // a package it already touched, so a second application changes nothing.
    const patchedSources = new Map<string, string>();
    for (const relative of [
        "tools/graph_builder.py",
        "cli/main.py",
        "cli/config_manager.py",
        "core/cgcignore.py",
        "tools/indexing/discovery.py",
        "cli/cli_helpers.py",
        "core/__init__.py"
    ]) {
        patchedSources.set(relative, readFileSync(join(packageDirectory, relative), "utf8"));
    }
    patchManagedCodeGraphDiscovery(packageDirectory);
    for (const [relative, content] of patchedSources) {
        assert.equal(readFileSync(join(packageDirectory, relative), "utf8"), content, `${relative} is stable`);
    }

    // The patched sources are Python the pinned interpreter has to accept.
    const compiled = spawnSync(python, ["-m", "compileall", "-q", "-f", packageDirectory], { encoding: "utf8" });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);

    const root = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(root);
    mkdirSync(home);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "main.ts"), "export function main() { return 1; }\n");
    writeFileSync(join(root, "ignored.ts"), "export const ignored = 1;\n");
    writeFileSync(join(root, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(root, "unsupported.xyz"), "not a source file");
    writeFileSync(join(base, "foreign.ts"), "export const foreign = 1;\n");
    symlinkSync(join(base, "foreign.ts"), join(root, "linked.ts"));
    const environment = {
        ...process.env,
        HOME: home,
        PYTHONPATH: overlay,
        AUTODEV_CGC_MANAGED: "1",
        CGC_IGNORE_PROJECT_ENV: "1",
        CGC_RUNTIME_DB_TYPE: "falkordb",
        DEFAULT_DATABASE: "falkordb",
        SCIP_INDEXER: "false",
        ENABLE_AUTO_WATCH: "false"
    };
    function observe(): { stamp: string; paths: string[]; codeFiles: number } {
        const output = execFileSync(python, ["-m", "codegraphcontext.cli.main", "autodev-inventory", root], {
            cwd: root,
            env: environment,
            encoding: "utf8",
            timeout: 60_000
        });
        const record = output.split("\n").find((line) => line.startsWith("AUTODEV_CGC_INVENTORY="));
        assert.ok(record, output);
        return JSON.parse(record.slice("AUTODEV_CGC_INVENTORY=".length));
    }
    const initial = observe();
    assert.ok(initial.paths.includes("main.ts"));
    assert.equal(initial.codeFiles, 1);
    for (const excluded of ["ignored.ts", "linked.ts", "unsupported.xyz"]) assert.ok(!initial.paths.includes(excluded));
    assert.ok(!existsSync(join(root, ".cgcignore")));
    assert.ok(!existsSync(join(root, ".codegraphcontext")));
    writeFileSync(join(root, "unsupported.xyz"), "changed unsupported content");
    assert.deepEqual(observe(), initial);
    writeFileSync(join(root, ".cgcignore"), "!ignored.ts\n");
    const included = observe();
    assert.ok(included.paths.includes("ignored.ts"));
    assert.equal(included.codeFiles, 2);
    assert.notEqual(included.stamp, initial.stamp);
    writeFileSync(join(root, "ignored.ts"), "export const ignored = 2;\r\n");
    assert.notEqual(observe().stamp, included.stamp);
});

test("[host] patched FalkorDB schema preserves TypeScript symbols and parameters across RDB reloads", (t) => {
    const installed = findInstalledCgcVenv();
    if (!installed) {
        assert.fail("local codegraphcontext pipx venv is required for the RDB reload integration test");
    }
    const base = mkdtempSync(join(tmpdir(), "autodev-cgc-falkor-rdb-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));

    const patchedOverlay = join(base, "overlay");
    mkdirSync(join(patchedOverlay, "tools", "indexing"), { recursive: true });
    copyFileSync(join(installed.packageDirectory, "tools", "indexing", "schema.py"), join(patchedOverlay, "tools", "indexing", "schema.py"));
    patchCodeGraphContextFalkorDatabase(patchedOverlay);
    const patchedSchemaPath = join(patchedOverlay, "tools", "indexing", "schema.py");

    const probeScript = String.raw`
import asyncio, importlib.util, json, sys
from pathlib import Path
from codegraphcontext.core.database_falkordb import FalkorDBManager
from codegraphcontext.core.jobs import JobManager
from codegraphcontext.tools.code_finder import CodeFinder
from codegraphcontext.tools.graph_builder import GraphBuilder
from codegraphcontext.tools.handlers.management_handlers import get_repository_stats
import codegraphcontext.tools.graph_builder as gb_mod
import codegraphcontext.tools.indexing.schema as schema_mod

base = Path(sys.argv[1]).resolve()
patched_schema_path = Path(sys.argv[2]).resolve()
repo = base / "ts-repo"
repo.mkdir()
(repo / "sample.ts").write_text(
    "export function alpha(x: number): number { return beta(x); }\n"
    "export function beta(y: number): number { return y + 1; }\n"
    "export class Service { run(z: string) { return alpha(z.length); } }\n"
    "export interface Config { name: string; }\n",
    encoding="utf-8",
)
db_path = str(base / "test.db")
sock_path_1 = str(base / "1.sock")
sock_path_2 = str(base / "2.sock")
sock_path_3 = str(base / "3.sock")

def reset_singleton():
    FalkorDBManager._instance = None
    FalkorDBManager._failed_configurations.clear()

# Under parallel test-suite load, starting FalkorDB Lite can exceed upstream's 5s default.
FalkorDBManager._STARTUP_TIMEOUT_SEC = max(FalkorDBManager._STARTUP_TIMEOUT_SEC, 30)

# 1. Start with a persisted RDB that has the upstream occurrence_index range index.
mgr = FalkorDBManager(db_path=db_path, socket_path=sock_path_1)
try:
    with mgr.get_driver().session() as s:
        for label, var in schema_mod.POSITIONAL_IDENTITY_LABELS.items():
            s.run(f"CREATE INDEX FOR ({var}:{label}) ON ({var}.name, {var}.path, {var}.line_number, {var}.occurrence_index)")
    gb = GraphBuilder(mgr, JobManager(), asyncio.new_event_loop())
    asyncio.run(gb.build_graph_from_path_async(repo))
finally:
    mgr.shutdown()
    reset_singleton()

# 2. Load the patched schema module and verify it repairs the reloaded RDB and
#    preserves linked TS symbols + parameters across another RDB save/reload.
spec = importlib.util.spec_from_file_location("patched_cgc_schema", patched_schema_path)
patched = importlib.util.module_from_spec(spec)
patched.__package__ = "codegraphcontext.tools.indexing"
spec.loader.exec_module(patched)
gb_mod.create_graph_schema = patched.create_graph_schema

mgr2 = FalkorDBManager(db_path=db_path, socket_path=sock_path_2)
try:
    gb2 = GraphBuilder(mgr2, JobManager(), asyncio.new_event_loop())
    gb2.delete_repository_from_graph(str(repo))
    asyncio.run(gb2.build_graph_from_path_async(repo))
    repaired_stats = get_repository_stats(CodeFinder(mgr2), repo_path=str(repo))["stats"]
finally:
    mgr2.shutdown()
    reset_singleton()

mgr3 = FalkorDBManager(db_path=db_path, socket_path=sock_path_3)
try:
    gb3 = GraphBuilder(mgr3, JobManager(), asyncio.new_event_loop())
    gb3.delete_repository_from_graph(str(repo))
    asyncio.run(gb3.build_graph_from_path_async(repo))
    cf3 = CodeFinder(mgr3)
    persisted_stats = get_repository_stats(cf3, repo_path=str(repo))["stats"]
    with mgr3.get_driver().session() as s:
        params = s.run("MATCH (fn:Function)-[:HAS_PARAMETER]->(p:Parameter) RETURN count(p) AS c").single()["c"]
        occ_indexes = sorted(
            r["label"]
            for r in s.run("CALL db.indexes()").data()
            if "occurrence_index" in (r.get("properties") or [])
        )
    callers = cf3.who_calls_function("beta", repo_path=str(repo))
    by_arg = cf3.find_functions_by_argument("x", repo_path=str(repo))
finally:
    mgr3.shutdown()
    reset_singleton()

print(json.dumps({
    "repairedStats": repaired_stats,
    "persistedStats": persisted_stats,
    "params": params,
    "occIndexes": occ_indexes,
    "callers": [c["caller_function"] for c in callers],
    "byArg": [f["function_name"] for f in by_arg],
}))
`;

    // redislite writes its server log in a separate temporary directory, not
    // in the worker stderr captured by FalkorDBManager. Keep those files in
    // the private fixture so a startup failure includes the native cause.
    const redisTemporaryRoot = join(base, "redis-tmp");
    mkdirSync(redisTemporaryRoot, { mode: 0o700 });
    const result = spawnSync(installed.python, ["-c", probeScript, base, patchedSchemaPath], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: redisTemporaryRoot }
    });
    if (result.status !== 0) {
        const redisLogs = readdirSync(redisTemporaryRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => join(redisTemporaryRoot, entry.name, "redis.log"))
            .filter((log) => existsSync(log))
            .map((log) => readFileSync(log, "utf8").slice(-8192));
        const versions = spawnSync(installed.python, ["-m", "pip", "show", "codegraphcontext", "falkordblite", "redis"], {
            encoding: "utf8"
        });
        assert.fail(
            `isolated FalkorDB probe failed: ${result.stderr || result.stdout}\n` +
                `Native Redis logs:\n${redisLogs.join("\n") || "No retained Redis log."}\n` +
                `Installed package versions:\n${versions.stdout || versions.stderr}`
        );
    }
    const parsed = JSON.parse(result.stdout.trim()) as {
        repairedStats: { files: number; functions: number; classes: number };
        persistedStats: { files: number; functions: number; classes: number };
        params: number;
        occIndexes: string[];
        callers: string[];
        byArg: string[];
    };
    assert.deepEqual(parsed.repairedStats, {
        files: 1,
        functions: 3,
        classes: 1,
        modules: 0
    });
    assert.deepEqual(parsed.persistedStats, {
        files: 1,
        functions: 3,
        classes: 1,
        modules: 0
    });
    assert.equal(parsed.params, 3);
    assert.deepEqual(parsed.occIndexes, []);
    assert.deepEqual(parsed.callers, ["alpha"]);
    assert.deepEqual(parsed.byArg, ["alpha"]);
});
