/**
The identity area: the credentials the installation needs before it can be
asked to do anything, and the conversation identities it has proven.

Identity here means "which secret, and whose". A secret that is present is
not an identity, and neither is a lane name that nobody verified.
*/
import { createChatgptConversationAliasStore } from "../../mcp/chatgpt-conversation-aliases.ts";
import { checkRequiredKeychainSecrets, readIngressControlSecret } from "@simulatorlife/autodev-runtime/platform/install-state";
import { mcpGatewayDirectory } from "../../shared/local-admission.ts";
import { isKeychainAvailable } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

import { blocked, failed, passed, unsupported, untested, type QualificationCheck } from "../types.ts";

export const identityChecks: readonly QualificationCheck[] = [
    {
        id: "identity.ingress-secret",
        area: "identity",
        title: "The ingress control secret is installed",
        run: async (context) => {
            if (!readIngressControlSecret(context.codexHome)) {
                return failed("The ingress control secret is not installed, so no management request can be authenticated.");
            }
            return passed("The ingress control secret is installed.");
        }
    },
    {
        id: "identity.keychain-secrets",
        area: "identity",
        title: "The managed secrets are present",
        run: async (context) => {
            if (context.platform !== "darwin") {
                return unsupported("The managed secrets are held in the macOS Keychain; this host has no supported equivalent.");
            }
            if (!isKeychainAvailable(context.environment)) {
                return blocked("The Keychain is not available on this host, so the managed secrets cannot be read.");
            }
            const missing = checkRequiredKeychainSecrets(undefined, context.environment);
            if (missing.length > 0) {
                return failed(
                    `The managed secrets are missing: ${missing.join(", ")}.`,
                    "Store the managed secrets, then qualify again."
                );
            }
            return passed("Every managed secret is present.");
        }
    },
    {
        id: "identity.conversations",
        area: "identity",
        title: "The verified conversation identities are readable",
        run: async (context) => {
            const store = createChatgptConversationAliasStore(mcpGatewayDirectory(context.codexHome));
            const aliases = store.list();
            if (aliases.length === 0) {
                return untested("No conversation identity has been verified on this host.");
            }
            return passed(`${String(aliases.length)} conversation identities are verified.`);
        }
    }
];
