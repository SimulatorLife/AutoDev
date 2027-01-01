import path from "node:path";

import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { type ChatgptGoalStore, createChatgptGoalStore } from "./chatgpt-goals.ts";
import { readExternalWorkspaceState } from "./external-workspace-state.ts";

/**
The gateway, independent Commands owner and operator share one durable goal
store and fresh authorized workspace bindings for physical mutation accounting.
The trusted Runtime's Codex home determines the directory; no tool argument
or service session can select another goal store.
*/
export function createGatewayGoalStore(
    codexHome: string,
    verifyOperatorWorkSettlement?: NonNullable<Parameters<typeof createChatgptGoalStore>[1]>["verifyOperatorWorkSettlement"]
): ChatgptGoalStore {
    if (!path.isAbsolute(codexHome)) throw new Error("Gateway goal accounting requires an absolute trusted Codex home.");
    return createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"), {
        listBindings: () => readExternalWorkspaceState(codexHome).bindings,
        requireMutationHistoryActivation: true,
        ...(verifyOperatorWorkSettlement && { verifyOperatorWorkSettlement })
    });
}
