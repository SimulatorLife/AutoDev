import {
    CONTROL_API_HOOKS_SCHEMA_ID,
    controlApiHooksResponseSchema,
    type ControlApiHooksResponse
} from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";

/**
The target whose hook declaration the Runtime applies.
*/
export const HOOK_APPLIED_TARGET = "codexcli";

/**
Read the canonical hook declaration for a workspace.
*/
export function readHooksCatalog(repositoryRoot: string): ControlApiHooksResponse {
    const repository = new RuleSyncRepository(repositoryRoot);
    const state = repository.loadHooksState(HOOK_APPLIED_TARGET);
    return controlApiHooksResponseSchema.parse({
        schema: CONTROL_API_HOOKS_SCHEMA_ID,
        source: state.source,
        readOnly: true,
        valid: state.valid,
        issues: state.issues,
        revision: state.revision,
        sourceText: state.content,
        target: state.target,
        events: state.events
    });
}
