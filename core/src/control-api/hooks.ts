import { z } from "zod";

import { reconciliationViewSchema, ruleSyncValidationIssueListSchema } from "./shared.ts";

export const CONTROL_API_HOOKS_SCHEMA_ID = "autodev-control-hooks-v2" as const;
export const CONTROL_API_HOOKS_OPERATION_NAME = "get-hooks" as const;
export const CONTROL_API_HOOKS_APPLIED_OPERATION_NAME = "get-hooks-applied" as const;
export const CONTROL_API_HOOKS_APPLIED_SCHEMA_ID = "autodev-control-hooks-applied-v1" as const;

export const hookEventSchema = z.enum([
    "sessionStart",
    "sessionEnd",
    "preToolUse",
    "postToolUse",
    "beforeSubmitPrompt",
    "stop",
    "stopCancelled",
    "permissionRequest",
    "subagentStart",
    "subagentStop",
    "preCompact",
    "postCompact"
]);
export const hookDeclarationOriginSchema = z.enum(["shared", "target"]);

export const hookActionSchema = z
    .object({
        type: z.literal("command"),
        command: z.string(),
        matcher: z.string().exactOptional(),
        statusMessage: z.string().exactOptional()
    })
    .readonly();

export const controlApiHookEventSchema = z
    .object({
        event: hookEventSchema,
        actions: z.array(hookActionSchema).readonly()
    })
    .readonly();

export const controlApiHookDeclarationSchema = z
    .object({
        event: hookEventSchema,
        origin: hookDeclarationOriginSchema,
        actions: z.array(hookActionSchema).readonly()
    })
    .readonly();

export const controlApiHooksResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_HOOKS_SCHEMA_ID),
        source: z.string(),
        readOnly: z.literal(true),
        valid: z.boolean().nullable(),
        issues: ruleSyncValidationIssueListSchema,
        revision: z.string().nullable(),
        sourceText: z.string().nullable(),
        target: z.string(),
        events: z.array(controlApiHookDeclarationSchema).readonly()
    })
    .readonly();

export const controlApiHooksAppliedResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_HOOKS_APPLIED_SCHEMA_ID),
        source: z.string(),
        declarationSource: z.literal(".rulesync/hooks.jsonc"),
        target: z.string(),
        available: z.boolean(),
        // The declaration as the target is meant to run it, so each event
        // compares directly with the applied one.
        declaredEvents: z.array(controlApiHookDeclarationSchema).readonly(),
        events: z.array(controlApiHookEventSchema).readonly(),
        reconciliation: reconciliationViewSchema
    })
    .readonly();

/**
The collator the canonical hook generation is ordered by.

The order is the one the published generations already use, so a generation
computed from the same hooks is the same bytes as the one published before.
It is a locale-aware order rather than a code-unit one, which the shared
sorting owner deliberately avoids for hashes; here the published bytes come
first, and changing the order would change every generation a consumer has
already recorded.
*/
const HOOK_GENERATION_COLLATOR = new Intl.Collator();

/**
The canonical text one side of the hook comparison hashes.

The comparison asks whether the configuration the Runtime applied is the
configuration the declaration describes. The two sides are not shaped the
same: the declaration carries a per-event origin the applied projection
cannot have, and the projection groups its actions by matcher, so the order
across matchers follows the grouping rather than the declaration. Comparing
the two lists as they are would report drift where there is none, so the
generation is taken over the parts both sides share -- the event and the
action's type, command, matcher and status message -- with the events and
the actions ordered rather than kept in the order they were written.

This is the canonical form, not the digest: Core carries no hashing, because
`node:crypto` cannot be bundled into the browser-reachable Console package.
The caller hashes this text (see `playtestPolicyValidityHashInput` for the
same split), so every consumer compares the same bytes.

The origin is left out on purpose. The applied projection carries no
declaration origin, so a generation that counted it would report drift
between a declaration and the very projection it produced.
*/
export function hookGenerationHashInput(events: readonly ControlApiHookEvent[]): string {
    return JSON.stringify(
        events
            .map((event) => ({
                event: event.event,
                actions: event.actions.map((action) => ({
                    type: action.type,
                    command: action.command,
                    matcher: action.matcher ?? null,
                    statusMessage: action.statusMessage ?? null
                }))
            }))
            .sort((left, right) => HOOK_GENERATION_COLLATOR.compare(left.event, right.event))
            .map((event) => ({
                event: event.event,
                actions: event.actions.sort((left, right) =>
                    HOOK_GENERATION_COLLATOR.compare(
                        `${left.matcher ?? ""}\0${left.command}\0${left.statusMessage ?? ""}`,
                        `${right.matcher ?? ""}\0${right.command}\0${right.statusMessage ?? ""}`
                    )
                )
            }))
    );
}

export type ControlApiHookEvent = z.infer<typeof controlApiHookEventSchema>;
export type ControlApiHookDeclaration = z.infer<typeof controlApiHookDeclarationSchema>;
export type ControlApiHooksResponse = z.infer<typeof controlApiHooksResponseSchema>;
export type ControlApiHooksAppliedResponse = z.infer<typeof controlApiHooksAppliedResponseSchema>;
