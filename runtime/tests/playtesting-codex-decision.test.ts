import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexDecisionError, type CodexDecisionRequest, parseCodexDecisionEvents, runCodexDecision } from "../src/playtesting/codex-decision.ts";
import { ACP_EXECUTOR_SETTLED } from "../src/xacpx/executor-supervisor.ts";
import { installControlApiCredential } from "./support/control-api-harness.ts";

const NAME_ORDER = new Intl.Collator("en");

type FakeMode = "answer" | "turn-failed" | "exit-1" | "flood" | "hang";

/**
A stand-in `codex` that records what one decision turn handed it. The turn
passes the binary almost no environment, so the record path is written into
the script itself.
*/
function fakeCodex(root: string, mode: FakeMode): string {
    const record = path.join(root, "record.json");
    const script = path.join(root, `codex-${mode}`);
    writeFileSync(
        script,
        String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const arguments_ = process.argv.slice(2);
const image = arguments_[arguments_.indexOf("--image") + 1];
const schema = arguments_[arguments_.indexOf("--output-schema") + 1];
const catalogArg = arguments_.find((arg) => arg.startsWith("model_catalog_json="));
const catalog = JSON.parse(catalogArg.slice("model_catalog_json=".length));
const authPath = path.join(process.env.CODEX_HOME, "auth.json");
let stdin = "";
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    arguments_,
    cwd: process.cwd(),
    env: process.env,
    stdin,
    image: fs.readFileSync(image).toString("base64"),
    schema: JSON.parse(fs.readFileSync(schema, "utf8")),
    catalog: JSON.parse(fs.readFileSync(catalog, "utf8")),
    authLink: fs.lstatSync(authPath).isSymbolicLink() ? fs.readlinkSync(authPath) : null,
    scratch: path.dirname(image)
  }));
  const mode = ${JSON.stringify(mode)};
  if (mode === "hang") { setInterval(() => {}, 1000); return; }
  if (mode === "exit-1") process.exit(1);
  if (mode === "flood") { process.stdout.write("x".repeat(4096)); return; }
  const events = [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }];
  if (mode === "turn-failed") events.push({ type: "turn.failed", error: { message: "no" } });
  else events.push(
    { type: "item.completed", item: { id: "i0", type: "agent_message", text: "{\"ok\":true}" } },
    { type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 80 } }
  );
  process.stdout.write(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
});
`,
        { mode: 0o755 }
    );
    return script;
}

interface Fixture {
    readonly root: string;
    readonly codexHome: string;
    readonly workspace: string;
    readonly record: () => Record<string, unknown>;
    readonly restore: () => void;
}

function fixture(options: { readonly login?: boolean } = {}): Fixture {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-codex-decision-"));
    const codexHome = path.join(root, ".codex");
    const workspace = path.join(root, "workspace");
    mkdirSync(codexHome);
    mkdirSync(workspace);
    if (options.login !== false) {
        writeFileSync(path.join(codexHome, "auth.json"), "{}\n", { mode: 0o600 });
    }
    const ambient = {
        CODEX_HOME: process.env.CODEX_HOME,
        CODEX_BIN: process.env.CODEX_BIN
    };
    process.env.CODEX_HOME = codexHome;
    // Runtime credentials present in the Runtime's own environment.
    const restoreCredential = installControlApiCredential({ token: "control-secret" });
    return {
        root,
        codexHome,
        workspace,
        record: () => JSON.parse(readFileSync(path.join(root, "record.json"), "utf8")) as Record<string, unknown>,
        restore: () => {
            restoreCredential();
            for (const [name, value] of Object.entries(ambient)) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
            rmSync(root, { recursive: true, force: true });
        }
    };
}

function request(f: Fixture, overrides: Partial<CodexDecisionRequest> = {}): CodexDecisionRequest {
    return {
        model: "gpt-fixture",
        reasoningEffort: "medium",
        instructions: "Choose one action.",
        prompt: '{"controls":[]}',
        image: new Uint8Array([137, 80, 78, 71]),
        outputSchema: { type: "object", properties: {}, required: [] },
        workspacePath: f.workspace,
        maxOutputBytes: 64 * 1024,
        signal: AbortSignal.timeout(30_000),
        ...overrides
    };
}

test("a decision turn runs tool-less on the operator's linked Codex login with no Runtime credential", async () => {
    const f = fixture();
    try {
        process.env.CODEX_BIN = fakeCodex(f.root, "answer");
        const result = await runCodexDecision(request(f));
        assert.deepEqual(result, {
            text: '{"ok":true}',
            usage: { inputTokens: 1200, outputTokens: 80 }
        });

        const record = f.record();
        const arguments_ = record.arguments_ as string[];
        for (const flag of ["exec", "--ephemeral", "--json", "--ignore-user-config", "--ignore-rules"]) {
            assert.ok(arguments_.includes(flag), flag);
        }
        assert.equal(arguments_[arguments_.indexOf("--sandbox") + 1], "read-only");
        assert.equal(arguments_[arguments_.indexOf("--model") + 1], "gpt-fixture");
        assert.ok(arguments_.includes("features.shell_tool=false"));
        assert.ok(arguments_.includes("agents.enabled=false"));
        assert.ok(arguments_.includes("features.multi_agent=false"));
        assert.equal(arguments_.at(-1), "-", "the prompt is read from stdin");
        assert.equal(record.stdin, '{"controls":[]}');
        assert.equal(record.cwd, realpathSync(f.workspace));
        assert.equal(record.image, Buffer.from([137, 80, 78, 71]).toString("base64"));

        // The turn's system prompt is the caller's, and it offers no shell.
        const catalog = record.catalog as {
            readonly models: readonly Record<string, unknown>[];
        };
        assert.equal(catalog.models.length, 1);
        assert.equal(catalog.models[0]?.slug, "gpt-fixture");
        assert.equal(catalog.models[0]?.base_instructions, "Choose one action.");
        assert.equal(catalog.models[0]?.shell_type, "disabled");

        // A private home that links the operator's login and holds nothing else
        // of theirs; no Runtime credential reaches the process.
        const environment = record.env as Record<string, string>;
        assert.notEqual(environment.CODEX_HOME, f.codexHome);
        assert.equal(record.authLink, path.join(f.codexHome, "auth.json"));
        assert.equal(environment.AUTODEV_CONTROL_API_TOKEN, undefined);
        assert.deepEqual(
            Object.keys(environment)
                .filter((name) => !["PATH", "LANG", "LC_ALL", "TMPDIR"].includes(name))
                .filter((name) => !name.startsWith("__CF") && name !== "PWD" && name !== "SHLVL" && name !== "_")
                .sort(NAME_ORDER.compare),
            ["CODEX_HOME", "HOME"]
        );

        // The scratch home, frame and schema are gone once the turn ends.
        assert.equal(existsSync(String(record.scratch)), false);
    } finally {
        f.restore();
    }
});

test("an unspecified reasoning effort leaves the model's own default alone", async () => {
    const f = fixture();
    try {
        process.env.CODEX_BIN = fakeCodex(f.root, "answer");
        await runCodexDecision(request(f, { reasoningEffort: null }));
        const arguments_ = f.record().arguments_ as string[];
        // The Router declined to name an effort, so the executor names none:
        // an effort chosen here would be a decision made outside the policy.
        assert.equal(
            arguments_.some((argument) => argument.startsWith("model_reasoning_effort")),
            false
        );
        // A named effort is still passed through.
        await runCodexDecision(request(f, { reasoningEffort: "high" }));
        const named = f.record().arguments_ as string[];
        assert.ok(named.includes('model_reasoning_effort="high"'), named.join(" "));
    } finally {
        f.restore();
    }
});

test("a decision turn reports each way it can fail", async () => {
    const cases: ReadonlyArray<readonly [FakeMode, CodexDecisionError["failure"], Partial<CodexDecisionRequest>]> = [
        ["turn-failed", "failed", {}],
        ["exit-1", "failed", {}],
        ["flood", "too-large", { maxOutputBytes: 1024 }],
        ["hang", "aborted", { signal: AbortSignal.timeout(300) }]
    ];
    for (const [mode, failure, overrides] of cases) {
        const f = fixture();
        try {
            process.env.CODEX_BIN = fakeCodex(f.root, mode);
            await assert.rejects(
                runCodexDecision(request(f, overrides)),
                (error: unknown) => error instanceof CodexDecisionError && error.failure === failure,
                mode
            );
        } finally {
            f.restore();
        }
    }
});

test("a decision turn does not start without the operator's Codex login", async () => {
    const f = fixture({ login: false });
    try {
        process.env.CODEX_BIN = fakeCodex(f.root, "answer");
        await assert.rejects(
            runCodexDecision(request(f)),
            (error: unknown) => error instanceof CodexDecisionError && error.failure === "unavailable"
        );
        assert.equal(existsSync(path.join(f.root, "record.json")), false);
    } finally {
        f.restore();
    }
});

test("the event stream yields the final answer and usage, ignoring noise", () => {
    const stream = [
        "Reading additional input from stdin...",
        JSON.stringify({
            type: "item.completed",
            item: { type: "error", message: "warning" }
        }),
        JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "first" }
        }),
        JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "final" }
        }),
        JSON.stringify({
            type: "turn.completed",
            usage: { input_tokens: 5, output_tokens: 2 }
        })
    ].join("\n");
    assert.deepEqual(parseCodexDecisionEvents(stream), {
        text: "final",
        usage: { inputTokens: 5, outputTokens: 2 }
    });
    assert.deepEqual(
        parseCodexDecisionEvents(
            JSON.stringify({
                type: "turn.completed",
                usage: { input_tokens: -1, output_tokens: 2 }
            })
        ),
        { text: null, usage: null }
    );
});

test("managed decision supervisor never launches before durable registration succeeds", async () => {
    const f = fixture();
    try {
        process.env.CODEX_BIN = fakeCodex(f.root, "answer");
        const id = randomUUID();
        const receiptPath = path.join(f.root, id + ".receipt");
        writeFileSync(receiptPath, "", { mode: 0o600 });
        let registrations = 0;
        await assert.rejects(
            runCodexDecision(
                request(f, {
                    binding: {
                        id,
                        receiptPath,
                        async registerSupervisor() {
                            registrations += 1;
                            throw new Error("registration refused");
                        }
                    }
                })
            ),
            (error: unknown) => error instanceof CodexDecisionError && error.failure === "unavailable" && error.settled
        );
        assert.equal(registrations, 1);
        assert.equal(existsSync(path.join(f.root, "record.json")), false);
        assert.equal(readFileSync(receiptPath, "utf8"), ACP_EXECUTOR_SETTLED);
    } finally {
        f.restore();
    }
});

test(
    "[host] supervised decision preserves bounded output, exit status, cancellation and private settlement receipts",
    { timeout: 120_000 },
    async () => {
        for (const mode of ["answer", "turn-failed", "exit-1", "flood", "hang"] as const) {
            const f = fixture();
            try {
                process.env.CODEX_BIN = fakeCodex(f.root, mode);
                const id = randomUUID();
                const receiptPath = path.join(f.root, id + ".receipt");
                writeFileSync(receiptPath, "", { mode: 0o600 });
                let supervisorPid: number | undefined;
                const input = request(f, {
                    maxOutputBytes: mode === "flood" ? 1024 : 65_536,
                    signal: AbortSignal.timeout(mode === "hang" ? 3000 : 30_000),
                    binding: {
                        id,
                        receiptPath,
                        async registerSupervisor(pid) {
                            supervisorPid = pid;
                        }
                    }
                });
                if (mode === "answer") {
                    assert.deepEqual(await runCodexDecision(input), { text: '{"ok":true}', usage: { inputTokens: 1200, outputTokens: 80 } });
                } else {
                    const failure = mode === "hang" ? "aborted" : mode === "flood" ? "too-large" : "failed";
                    await assert.rejects(
                        runCodexDecision(input),
                        (error: unknown) => error instanceof CodexDecisionError && error.failure === failure && error.settled
                    );
                }
                assert.ok(supervisorPid);
                assert.equal(readFileSync(receiptPath, "utf8"), ACP_EXECUTOR_SETTLED);
            } finally {
                f.restore();
            }
        }
    }
);
