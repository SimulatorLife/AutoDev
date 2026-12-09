import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    didDeleteKeychainSecret,
    readKeychainSecret,
    readRuntimeSecret,
    resolveManagedSecret,
    resolveRuntimeSecret,
    secureDeleteFile,
    writeKeychainSecret
} from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

function fixture(): { root: string; codexHome: string } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-runtime-secret-"));
    const codexHome = path.join(root, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    return { root, codexHome };
}

test("readRuntimeSecret reads only the exact key from the protected Runtime file", () => {
    const f = fixture();
    try {
        writeFileSync(
            path.join(f.codexHome, "openlit-secrets.env"),
            [
                "AUTODEV_CONTROL_API_TOKEN=general-token",
                'export AUTODEV_PLAYTEST_CONTROL_API_TOKEN="runner-token"',
                "PREFIX_AUTODEV_PLAYTEST_CONTROL_API_TOKEN=not-the-key",
                "# AUTODEV_PLAYTEST_CONTROL_API_TOKEN=commented-out"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        assert.equal(
            readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", {
                HOME: f.root
            }),
            "runner-token"
        );
        assert.equal(readRuntimeSecret("AUTODEV_CONTROL_API_TOKEN", { HOME: f.root }), "general-token");
        assert.equal(
            readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", {
                HOME: f.root,
                AUTODEV_PLAYTEST_CONTROL_API_TOKEN: "process-runner-token"
            }),
            "process-runner-token"
        );
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("Keychain writes reject control characters without calling security", () => {
    const environment = { USER: "tester", AUTODEV_DISABLE_KEYCHAIN: "0" };
    const dependencies = {
        platform: "darwin" as const,
        runSecurity: () => {
            assert.fail("Invalid credentials must not reach security");
        }
    };
    for (const code of [0, 9, 10, 13, 31, 127]) {
        const control = String.fromCharCode(code);
        assert.throws(() => writeKeychainSecret(`service${control}`, "value", environment, dependencies), /Invalid Keychain service name/u);
        assert.throws(() => writeKeychainSecret("service", `value${control}`, environment, dependencies), /free of control characters/u);
    }
});

test("resolveManagedSecret prefers explicit environment overrides over Keychain", () => {
    const calls: string[][] = [];
    const dependencies = {
        platform: "darwin" as const,
        runSecurity: (arguments_: readonly string[]) => {
            calls.push([...arguments_]);
            return "from-keychain\n";
        }
    };
    const environment = { USER: "tester", AUTODEV_DISABLE_KEYCHAIN: "0" };
    assert.equal(resolveManagedSecret("MINIMAX_API_KEY", environment, dependencies), "from-keychain");
    assert.equal(calls.length, 1);

    assert.equal(
        resolveManagedSecret("MINIMAX_API_KEY", { ...environment, MINIMAX_API_KEY: "explicit-override" }, dependencies),
        "explicit-override"
    );
    assert.equal(calls.length, 1);

    assert.equal(resolveManagedSecret("UNMANAGED_SECRET", environment, dependencies), null);
    assert.equal(calls.length, 1);
});

test("resolveRuntimeSecret resolves the process environment, then the Keychain, then the secret file", () => {
    const f = fixture();
    try {
        writeFileSync(path.join(f.codexHome, "openlit-secrets.env"), "AUTODEV_GITHUB_TOKEN=file-token\n", { mode: 0o600 });
        const calls: string[][] = [];
        const dependencies = {
            platform: "darwin" as const,
            runSecurity: (arguments_: readonly string[]) => {
                calls.push([...arguments_]);
                return "keychain-token\n";
            }
        };
        const environment = { USER: "tester", HOME: f.root, AUTODEV_DISABLE_KEYCHAIN: "0" };

        // The process environment wins over every other home, and no Keychain read happens.
        assert.equal(
            resolveRuntimeSecret("AUTODEV_GITHUB_TOKEN", { ...environment, AUTODEV_GITHUB_TOKEN: "process-token" }, { deps: dependencies }),
            "process-token"
        );
        assert.equal(calls.length, 0);

        // A secret AutoDev manages in the Keychain resolves there before the secret file.
        assert.equal(resolveRuntimeSecret("AUTODEV_GITHUB_TOKEN", environment, { deps: dependencies }), "keychain-token");
        assert.equal(calls.length, 1);

        // A secret AutoDev does not manage is never looked up in the Keychain.
        assert.equal(resolveRuntimeSecret("AUTODEV_CONTROL_API_TOKEN", environment, { deps: dependencies }), null);
        assert.equal(calls.length, 1);

        // A managed secret the Keychain does not hold falls back to the secret file.
        const absent = {
            platform: "darwin" as const,
            runSecurity: () => {
                throw new Error("not found");
            }
        };
        assert.equal(resolveRuntimeSecret("AUTODEV_GITHUB_TOKEN", environment, { deps: absent }), "file-token");
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("writeKeychainSecret passes secret via stdin to security -i and trusts /usr/bin/security", () => {
    const invocations: Array<{ args: string[]; input?: string }> = [];
    const store = new Map<string, string>();
    const dependencies = {
        platform: "darwin" as const,
        runSecurity: (arguments_: readonly string[], input?: string) => {
            invocations.push({
                args: [...arguments_],
                ...(input !== undefined && { input })
            });
            if (input && arguments_[0] === "-i") {
                const match = /-s "([^"]+)" -T "\/usr\/bin\/security" -w "((?:[^"\\]|\\.)*)"/u.exec(input);
                if (match) {
                    store.set(match[1]!, match[2]!.replaceAll(String.raw`\"`, '"').replaceAll("\\\\", "\\"));
                }
                return "";
            }
            if (arguments_[0] === "find-generic-password") {
                const service = arguments_[arguments_.indexOf("-s") + 1]!;
                const found = store.get(service);
                if (!found) throw new Error("not found");
                return `${found}\n`;
            }
            if (arguments_[0] === "delete-generic-password") {
                const service = arguments_[arguments_.indexOf("-s") + 1]!;
                if (!store.delete(service)) throw new Error("not found");
                return "";
            }
            throw new Error("unexpected security invocation");
        }
    };
    const environment = { USER: "tester", AUTODEV_DISABLE_KEYCHAIN: "0" };
    const secretValue = 'sk-secret_"quoted" $val';
    writeKeychainSecret("AUTODEV_CHATGPT_TUNNEL_API_KEY", secretValue, environment, dependencies);
    assert.deepEqual(invocations[0]?.args, ["-i"]);
    assert.match(invocations[0]?.input ?? "", /-T "\/usr\/bin\/security"/u);
    assert.equal(
        readKeychainSecret("AUTODEV_CHATGPT_TUNNEL_API_KEY", environment, {
            deps: dependencies
        }),
        secretValue
    );
    assert.equal(didDeleteKeychainSecret("AUTODEV_CHATGPT_TUNNEL_API_KEY", environment, dependencies), true);
    assert.equal(
        readKeychainSecret("AUTODEV_CHATGPT_TUNNEL_API_KEY", environment, {
            deps: dependencies
        }),
        null
    );
});

test("[host] real macOS security CLI round-trips Keychain items unattended in an isolated keychain", { skip: process.platform !== "darwin" }, () => {
    const f = fixture();
    const keychain = path.join(f.root, "autodev-test.keychain-db");
    try {
        execFileSync("/usr/bin/security", ["create-keychain", "-p", "test-pass", keychain]);
        execFileSync("/usr/bin/security", ["unlock-keychain", "-p", "test-pass", keychain]);
        const environment = {
            USER: "autodev-tester",
            AUTODEV_DISABLE_KEYCHAIN: "0",
            AUTODEV_KEYCHAIN_FILE: keychain
        };
        for (const [name, value] of [
            ["MINIMAX_API_KEY", "sk-minimax-real-test"],
            ["CONTEXT7_API_KEY", "ctx7sk-real-test"],
            ["GOOGLE_DEVELOPER_KNOWLEDGE_API_KEY", "gdev-real-test"],
            ["AUTODEV_CHATGPT_TUNNEL_API_KEY", "sk-tunnel-real-test"]
        ] as const) {
            writeKeychainSecret(name, value, environment);
            assert.equal(readKeychainSecret(name, environment), value);
            assert.equal(
                resolveManagedSecret(name, {
                    ...environment,
                    [name]: "override-val"
                }),
                "override-val"
            );
            assert.equal(didDeleteKeychainSecret(name, environment), true);
            assert.equal(readKeychainSecret(name, environment), null);
        }
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("secureDeleteFile overwrites and removes regular files without erroring on missing files", () => {
    const f = fixture();
    try {
        const target = path.join(f.root, "runtime.key");
        writeFileSync(target, "plaintext-secret\n", { mode: 0o600 });
        secureDeleteFile(target);
        assert.equal(existsSync(target), false);
        secureDeleteFile(target);
        assert.equal(existsSync(target), false);
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});

test("readRuntimeSecret fails closed when the exact key or secret file is absent", () => {
    const f = fixture();
    try {
        writeFileSync(path.join(f.codexHome, "openlit-secrets.env"), "AUTODEV_CONTROL_API_TOKEN=general-token\n");
        assert.equal(
            readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", {
                HOME: f.root
            }),
            null
        );
        assert.equal(
            readRuntimeSecret("AUTODEV_PLAYTEST_CONTROL_API_TOKEN", {
                HOME: path.join(f.root, "missing")
            }),
            null
        );
    } finally {
        rmSync(f.root, { recursive: true, force: true });
    }
});
