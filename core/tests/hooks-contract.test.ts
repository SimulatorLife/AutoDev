import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    CONTROL_API_HOOKS_APPLIED_SCHEMA_ID,
    CONTROL_API_HOOKS_SCHEMA_ID,
    controlApiHooksAppliedResponseSchema,
    controlApiHooksResponseSchema,
    type hookActionSchema,
    type hookDeclarationOriginSchema,
    hookEventSchema,
    hookGenerationHashInput
} from "../src/control-api/hooks.ts";
import { HOOK_EVENTS, type HookAction, type HookDeclarationOrigin, type HookEvent } from "../src/hooks/types.ts";

const VALID_DECLARED_EVENT = {
    event: "preToolUse",
    origin: "shared",
    actions: [{ type: "command", command: "node check.mjs", matcher: "Bash" }]
};

const VALID_APPLIED_EVENT = {
    event: "preToolUse",
    actions: [{ type: "command", command: "node check.mjs" }]
};

const VALID_RECONCILIATION = {
    status: {
        convergence: "converged",
        desiredGeneration: "gen-1",
        observedGeneration: "gen-1",
        lastApplyAt: null,
        lastObservationAt: "2026-11-27T08:00:00Z",
        lastError: null,
        explanation: "Converged."
    },
    history: []
};

test("hooks contract validates readOnly, events, origins, and validation issues", () => {
    const valid = {
        schema: CONTROL_API_HOOKS_SCHEMA_ID,
        source: ".rulesync/hooks.jsonc",
        readOnly: true,
        valid: true,
        issues: [],
        revision: "a".repeat(64),
        sourceText: "{}",
        target: "codexcli",
        events: [VALID_DECLARED_EVENT]
    };
    assert.equal(controlApiHooksResponseSchema.safeParse(valid).success, true);
    assert.equal(controlApiHooksResponseSchema.safeParse({ ...valid, readOnly: false }).success, false);
    assert.equal(
        controlApiHooksResponseSchema.safeParse({
            ...valid,
            events: [{ ...VALID_DECLARED_EVENT, origin: "local" }]
        }).success,
        false
    );
});

test("hooks-applied contract separates applied events from origin-bearing declarations", () => {
    const valid = {
        schema: CONTROL_API_HOOKS_APPLIED_SCHEMA_ID,
        source: "/home/.codex/hooks.json",
        declarationSource: ".rulesync/hooks.jsonc",
        target: "codexcli",
        available: true,
        declaredEvents: [VALID_DECLARED_EVENT],
        events: [VALID_APPLIED_EVENT],
        reconciliation: VALID_RECONCILIATION
    };
    assert.equal(controlApiHooksAppliedResponseSchema.safeParse(valid).success, true);
    assert.equal(
        controlApiHooksAppliedResponseSchema.safeParse({
            ...valid,
            declarationSource: ".rulesync/other.jsonc"
        }).success,
        false
    );
});

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const HOOK_TYPE_PARITY: [
    AreMutuallyAssignable<HookEvent, z.infer<typeof hookEventSchema>>,
    AreMutuallyAssignable<HookAction, z.infer<typeof hookActionSchema>>,
    AreMutuallyAssignable<HookDeclarationOrigin, z.infer<typeof hookDeclarationOriginSchema>>
] = [true, true, true];

test("hook domain types match their canonical Control API schemas", () => {
    assert.deepEqual(HOOK_TYPE_PARITY, [true, true, true]);
    assert.deepEqual(HOOK_EVENTS, hookEventSchema.options);
    assert.equal(hookEventSchema.safeParse("unknownEvent").success, false);
});

test("the hook generation input is order-independent and moves with the hook data", () => {
    const baseline = hookGenerationHashInput([
        {
            event: "preToolUse",
            actions: [
                { type: "command", command: "node check.mjs", matcher: "Bash" },
                { type: "command", command: "node audit.mjs" }
            ]
        },
        { event: "sessionStart", actions: [{ type: "command", command: "node start.mjs" }] }
    ]);

    assert.equal(
        baseline,
        '[{"event":"preToolUse","actions":[{"type":"command","command":"node check.mjs","matcher":"Bash","statusMessage":null},{"type":"command","command":"node audit.mjs","matcher":null,"statusMessage":null}]},{"event":"sessionStart","actions":[{"type":"command","command":"node start.mjs","matcher":null,"statusMessage":null}]}]'
    );

    // The applied projection groups its actions by matcher, so the order the
    // two sides of the comparison arrive in is not the order they were
    // declared in. A generation that moved with that order would report drift
    // where there is none.
    assert.equal(
        hookGenerationHashInput([
            {
                event: "sessionStart",
                actions: [{ type: "command", command: "node start.mjs" }]
            },
            {
                event: "preToolUse",
                actions: [
                    { type: "command", command: "node audit.mjs" },
                    { type: "command", command: "node check.mjs", matcher: "Bash" }
                ]
            }
        ]),
        baseline
    );

    // A changed command is a changed configuration, so it must change the
    // generation rather than keep answering for the previous one.
    assert.notEqual(
        hookGenerationHashInput([
            {
                event: "preToolUse",
                actions: [
                    { type: "command", command: "node changed.mjs", matcher: "Bash" },
                    { type: "command", command: "node audit.mjs" }
                ]
            },
            { event: "sessionStart", actions: [{ type: "command", command: "node start.mjs" }] }
        ]),
        baseline
    );

    // The matcher and the status message are part of what the projection
    // runs, so a change to either is a change to the configuration.
    assert.notEqual(
        hookGenerationHashInput([
            {
                event: "preToolUse",
                actions: [
                    { type: "command", command: "node check.mjs", matcher: "Write" },
                    { type: "command", command: "node audit.mjs" }
                ]
            },
            { event: "sessionStart", actions: [{ type: "command", command: "node start.mjs" }] }
        ]),
        baseline
    );
    assert.notEqual(
        hookGenerationHashInput([
            {
                event: "preToolUse",
                actions: [
                    { type: "command", command: "node check.mjs", matcher: "Bash", statusMessage: "guarded" },
                    { type: "command", command: "node audit.mjs" }
                ]
            },
            { event: "sessionStart", actions: [{ type: "command", command: "node start.mjs" }] }
        ]),
        baseline
    );
});
