/**
The Claude Code account credential the Runtime uses for provider-owned
model discovery.

The Anthropic model listing authenticates with the account's own OAuth
token, so the Runtime learns the models the signed-in account can actually
run instead of a static catalog. The token is the one the Claude Code
bridge already authenticates its turns with, and it lives either in the
environment or in the owner-only keychain item the bridge writes.
*/
import { createHash } from "node:crypto";

import { isRecord, type ProviderCredential, type QuotaAxiProvider } from "@simulatorlife/autodev-core";
import { readKeychainSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

const KEYCHAIN_SERVICE = "com.codex.claude-bridge.oauth-token";

/**
The Claude Code account's OAuth token, or an empty string when absent.
*/
export function readClaudeOAuthToken(environment: NodeJS.ProcessEnv = process.env): string {
    const direct = environment.CLAUDE_CODE_OAUTH_TOKEN?.trim();
    if (direct) return direct;
    return readKeychainSecret(KEYCHAIN_SERVICE, environment, { exactAccount: true }) ?? "";
}

/**
Only the managed subscription token qualifies. Alternate authentication,
provider transports and endpoints are not proof of subscription usage.
*/
function claudeCredentialGeneration(token: string, environment: NodeJS.ProcessEnv): ProviderCredential | null {
    if (
        !token ||
        [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_CUSTOM_HEADERS",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY"
        ].some((name) => environment[name]?.trim())
    )
        return null;
    return {
        accountId: null,
        generation: createHash("sha256")
            .update(JSON.stringify(["autodev-claude-subscription-v1", token]))
            .digest("hex")
    };
}

export function readClaudeQuotaCredential(environment: NodeJS.ProcessEnv = process.env): ProviderCredential | null {
    return claudeCredentialGeneration(readClaudeOAuthToken(environment), environment);
}

/** Bind to the exact token delivered to the collector, never a second
Keychain read that might select a different token during collection. */
export function claudeCollectorCredential(environment: NodeJS.ProcessEnv): ProviderCredential | null {
    return claudeCredentialGeneration(environment.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? "", environment);
}

/**
The pinned quota-axi adapter reports successful credential sources in its
full audit tier. Native inference is only taken after the explicit env
token's usage request is refused, and inherits that token. A stored OAuth
account, swap/profile reading or ambiguous success is display-only.
*/
export function isClaudeSubscriptionQuotaRead(entry: QuotaAxiProvider): boolean {
    // Coalesced multi-lane output does not identify the credential that
    // produced its chosen windows. Require the single selected lane.
    if (
        (entry.accountKeys && (entry.accountKeys.length !== 1 || entry.accountKeys[0] !== "default")) ||
        (entry.accountKey && entry.accountKey !== "default") ||
        !Array.isArray(entry.attempts) ||
        !entry.attempts.every(isRecord)
    )
        return false;
    const attempts = entry.attempts;
    const successful = attempts.filter((attempt) => attempt.status === "success" && attempt.source !== "oauth-profile");
    if (successful.length !== 1) return false;
    if (entry.source === "oauth") return successful[0]?.source === "env";
    return (
        entry.source === "cli" &&
        successful[0]?.source === "claude-native-inference" &&
        attempts.some((attempt) => attempt.source === "env" && attempt.status === "failed")
    );
}

/**
Forward the existing Claude Code OAuth token only to the quota-axi child
environment so its read-only Claude quota request can authenticate. The
child report does not contain the token.
*/
export function claudeQuotaAxiEnvironment(baseEnvironment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const token = readClaudeOAuthToken(baseEnvironment);
    if (!token) return { ...baseEnvironment };
    return {
        ...baseEnvironment,
        CLAUDE_CODE_OAUTH_TOKEN: token
    };
}

/**
Return the Claude Code subscription OAuth token environment entry for the
official Claude Code ACP adapter, or an empty record when unavailable.
*/
export function claudeAcpAuthEnvironment(baseEnvironment: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const token = readClaudeOAuthToken(baseEnvironment);
    return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
}
