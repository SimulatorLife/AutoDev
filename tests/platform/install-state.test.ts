import assert from "node:assert/strict";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
    checkRequiredKeychainSecrets,
    ensureBridgeRouterAuth,
    findPlaintextKeychainSecrets,
    migrateEnvironmentSecretsToKeychain
} from "@simulatorlife/autodev-runtime/platform/install-state";

import { withTemporaryDirectory } from "../support/test-helpers.ts";

test("bridge auth token is private and stable across installs", () =>
    withTemporaryDirectory((directory) => {
        const path = join(directory, ".env");
        writeFileSync(path, "OTHER=value\n");
        const tokens = ensureBridgeRouterAuth(path);
        assert.match(tokens.opencli, /^[0-9a-f]{64}$/u);
        assert.equal("Copilot" in tokens, false);
        const contents = `OTHER=value\nCODEX_ROUTER_OPENCLI_API_KEY=${tokens.opencli}\n`;
        assert.equal(readFileSync(path, "utf8"), contents);
        assert.equal(lstatSync(path).mode & 0o777, 0o600);
        assert.deepEqual(ensureBridgeRouterAuth(path), tokens);
        assert.equal(readFileSync(path, "utf8"), contents);
    }));

test("migrateEnvironmentSecretsToKeychain moves Keychain-managed secrets out of .env while preserving other entries", () =>
    withTemporaryDirectory((directory) => {
        const environmentPath = join(directory, ".env");
        writeFileSync(
            environmentPath,
            [
                "# Keep comments",
                "OPENCLI_GEMINI_PROFILE=default",
                "MINIMAX_API_KEY=minimax-plaintext",
                'export CONTEXT7_API_KEY="context7-plaintext"',
                "AUTODEV_CHATGPT_TUNNEL_API_KEY=tunnel-plaintext",
                "OPENCLI_GEMINI_ACCOUNT=me@example.com"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        const store = new Map<string, string>();
        const dependencies = {
            platform: "darwin" as const,
            runSecurity: (arguments_: readonly string[], input?: string) => {
                if (input && arguments_[0] === "-i") {
                    const match = /-s "([^"]+)" -T "\/usr\/bin\/security" -w "((?:[^"\\]|\\.)*)"/u.exec(input);
                    if (match) store.set(match[1]!, match[2]!);
                    return "";
                }
                if (arguments_[0] === "find-generic-password") {
                    const service = arguments_[arguments_.indexOf("-s") + 1]!;
                    const value = store.get(service);
                    if (!value) throw new Error("missing");
                    return `${value}\n`;
                }
                throw new Error("unexpected command");
            }
        };
        const environment = { USER: "tester", AUTODEV_DISABLE_KEYCHAIN: "0" };
        assert.deepEqual(findPlaintextKeychainSecrets(environmentPath), ["MINIMAX_API_KEY", "CONTEXT7_API_KEY", "AUTODEV_CHATGPT_TUNNEL_API_KEY"]);
        const migrated = migrateEnvironmentSecretsToKeychain(environmentPath, environment, {
            deps: dependencies
        });
        assert.deepEqual(migrated, ["MINIMAX_API_KEY", "CONTEXT7_API_KEY", "AUTODEV_CHATGPT_TUNNEL_API_KEY"]);
        assert.equal(store.get("MINIMAX_API_KEY"), "minimax-plaintext");
        assert.equal(store.get("CONTEXT7_API_KEY"), "context7-plaintext");
        assert.equal(store.get("AUTODEV_CHATGPT_TUNNEL_API_KEY"), "tunnel-plaintext");
        assert.deepEqual(findPlaintextKeychainSecrets(environmentPath), []);
        assert.equal(
            readFileSync(environmentPath, "utf8"),
            ["# Keep comments", "OPENCLI_GEMINI_PROFILE=default", "OPENCLI_GEMINI_ACCOUNT=me@example.com"].join("\n") + "\n"
        );
        assert.equal(lstatSync(environmentPath).mode & 0o777, 0o600);
        assert.deepEqual(checkRequiredKeychainSecrets(undefined, environment, dependencies), []);
        store.delete("CONTEXT7_API_KEY");
        assert.deepEqual(checkRequiredKeychainSecrets(undefined, environment, dependencies), ["CONTEXT7_API_KEY"]);
    }));
