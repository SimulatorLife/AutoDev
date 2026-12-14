import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
    buildReconciliationView,
    CONTROL_API_HOOKS_APPLIED_SCHEMA_ID,
    CONTROL_API_HOOKS_SCHEMA_ID,
    type ControlApiHookDeclaration,
    type ControlApiHookEvent,
    type ControlApiHooksAppliedResponse,
    controlApiHooksAppliedResponseSchema,
    type ControlApiHooksResponse,
    controlApiHooksResponseSchema,
    type HookAction,
    type HookEvent,
    isRecord,
    type ReconciliationEvidence,
    type ReconciliationView
} from "@simulatorlife/autodev-core";
import { RuleSyncRepository } from "@simulatorlife/autodev-data";
import { codexProjectedHookCommand } from "@simulatorlife/autodev-runtime/shared/codex-host-argument";

import { UNKNOWN_READ_ERROR } from "./mcp-applied.ts";

/**
The target whose hook declaration the Runtime applies.
*/
const HOOK_APPLIED_TARGET = "codexcli";

const CONTROL_API_COLLATOR = new Intl.Collator();

/**
The canonical hook events, under the names Codex gives them.

RuleSync projects the canonical event names into the target's own names, so
the applied projection is read in Codex's names. This is the map between
them, and it is what lets the applied read answer in the canonical
vocabulary the declaration and the Console both use.
*/
const CODEX_HOOK_EVENT_NAMES: Readonly<Record<HookEvent, string>> = {
    sessionStart: "SessionStart",
    sessionEnd: "SessionEnd",
    preToolUse: "PreToolUse",
    postToolUse: "PostToolUse",
    beforeSubmitPrompt: "UserPromptSubmit",
    stop: "Stop",
    stopCancelled: "Interrupt",
    permissionRequest: "PermissionRequest",
    subagentStart: "SubagentStart",
    subagentStop: "SubagentStop",
    preCompact: "PreCompact",
    postCompact: "PostCompact"
};

const CODEX_HOOK_EVENT_BY_NAME: ReadonlyMap<string, HookEvent> = new Map(
    Object.entries(CODEX_HOOK_EVENT_NAMES).map(([event, name]) => [name, event as HookEvent])
);

/**
The action one projected hook runs.

The projection groups the actions by matcher, so an action's matcher is the
group's matcher rather than its own. A group without a matcher gives its
actions none.
*/
function appliedHookAction(value: unknown, matcher: unknown): HookAction | null {
    if (!isRecord(value) || value.type !== "command" || typeof value.command !== "string" || value.command.trim().length === 0) return null;
    const actionMatcher = typeof matcher === "string" ? matcher : typeof value.matcher === "string" ? value.matcher : undefined;
    const statusMessage = typeof value.statusMessage === "string" ? value.statusMessage : undefined;
    return {
        type: "command",
        command: value.command,
        ...(actionMatcher !== undefined && { matcher: actionMatcher }),
        ...(statusMessage !== undefined && { statusMessage })
    };
}

/**
The events one applied hook projection holds.

`null` means the projection could not be read as a hook configuration, which
is a different fact from a projection that holds no events.
*/
function appliedHookEvents(parsed: unknown): readonly ControlApiHookEvent[] | null {
    if (!isRecord(parsed)) return null;
    const hooks = parsed.hooks;
    if (!isRecord(hooks)) return null;
    const events: ControlApiHookEvent[] = [];
    for (const [name, value] of Object.entries(hooks)) {
        const event = CODEX_HOOK_EVENT_BY_NAME.get(name);
        // An event Codex runs that this contract does not name is not projected
        // into the canonical vocabulary, and an event the contract does name but
        // Codex does not run cannot appear in the projection at all.
        if (event === undefined) continue;
        if (!Array.isArray(value)) return null;
        const actions = appliedHookActions(value);
        if (actions === null) return null;
        events.push({ event, actions });
    }
    return events;
}

/**
The actions one projected hook event runs.

The projection groups the actions by matcher, so an event's actions are the
groups' actions flattened. `null` means the groups could not be read as
groups, which is a different fact from a group that holds no actions.
*/
function appliedHookActions(groups: readonly unknown[]): HookAction[] | null {
    const actions: HookAction[] = [];
    for (const group of groups) {
        if (!isRecord(group)) return null;
        const groupHooks = group.hooks;
        if (!Array.isArray(groupHooks)) return null;
        for (const entry of groupHooks) {
            const action = appliedHookAction(entry, group.matcher);
            if (action === null) return null;
            actions.push(action);
        }
    }
    return actions;
}

/**
The hook projection the Runtime published.

The projection is a file in the Codex home, so it is read the way any file
on disk is read: it may be absent, unreadable, or not a hook configuration,
and those are three different facts from a projection that holds no hooks.
*/
function readAppliedHookProjection(codexHome: string): {
    readonly available: boolean;
    readonly events: readonly ControlApiHookEvent[];
    readonly observedAt: string | null;
    readonly error: string | null;
} {
    const projectionPath = path.join(codexHome, "hooks.json");
    if (!existsSync(projectionPath))
        return {
            available: false,
            events: [],
            observedAt: null,
            error: null
        };
    let content: string;
    try {
        content = readFileSync(projectionPath, "utf8");
    } catch (error) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: `The applied hook projection could not be read: ${error instanceof Error ? error.message : UNKNOWN_READ_ERROR}`
        };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: `The applied hook projection is not valid JSON: ${error instanceof Error ? error.message : UNKNOWN_READ_ERROR}`
        };
    }
    const events = appliedHookEvents(parsed);
    if (events === null) {
        return {
            available: false,
            events: [],
            observedAt: null,
            error: "The applied hook projection is not a usable hook configuration."
        };
    }
    let observedAt: string | null;
    try {
        observedAt = statSync(projectionPath).mtime.toISOString();
    } catch {
        observedAt = null;
    }
    return { available: true, events, observedAt, error: null };
}

/**
The generation one side of the hook comparison holds.

The actions are compared as a set rather than as a list: the projection
groups the actions by matcher, so two actions that share a matcher are
emitted together and the order across matchers follows the grouping rather
than the declaration. Comparing the lists in order would report drift
where there is none.
*/
function hookGeneration(events: readonly ControlApiHookEvent[]): string {
    const serialized = JSON.stringify(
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
            .sort((left, right) => CONTROL_API_COLLATOR.compare(left.event, right.event))
            .map((event) => ({
                event: event.event,
                actions: event.actions.sort((left, right) =>
                    CONTROL_API_COLLATOR.compare(
                        `${left.matcher ?? ""}\0${left.command}\0${left.statusMessage ?? ""}`,
                        `${right.matcher ?? ""}\0${right.command}\0${right.statusMessage ?? ""}`
                    )
                )
            }))
    );
    return createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
The hook configuration the Runtime applied, against the canonical
declaration.

The two sides are compared through the shared reconciliation contract: the
desired generation is the declaration's effective events and the observed
generation is the projection's. A Codex home with no applied projection has
not observed anything, and says so rather than reporting a converged empty
configuration.
*/
function hooksAppliedState(
    repositoryRoot: string,
    codexHome: string
): {
    readonly available: boolean;
    readonly declaredEvents: readonly ControlApiHookDeclaration[];
    readonly events: readonly ControlApiHookEvent[];
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly reconciliation: ReconciliationView;
} {
    const declaration = new RuleSyncRepository(repositoryRoot).loadHooksState(HOOK_APPLIED_TARGET);
    const applied = readAppliedHookProjection(codexHome);
    const declaredEvents: ControlApiHookDeclaration[] = declaration.events.map((event) => ({
        event: event.event,
        origin: event.origin,
        actions: event.actions
    }));
    // The applied projection runs each declared command with the Codex host
    // argument appended, so the desired generation is taken over the commands
    // as projected; comparing the bare declaration would report drift forever.
    const desiredGeneration =
        declaration.valid === true && declaredEvents.length > 0
            ? hookGeneration(
                  declaredEvents.map((event) => ({
                      ...event,
                      actions: event.actions.map((action) => ({ ...action, command: codexProjectedHookCommand(action.command) }))
                  }))
              )
            : null;
    const observedGeneration = applied.available && applied.events.length > 0 ? hookGeneration(applied.events) : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        // The installer applies the hook configuration by writing the
        // projection, and rewrites it only when its content changes, so the
        // projection's modification time is the last apply. The observation is
        // this read of it.
        lastApplyAt: applied.observedAt,
        lastObservationAt: applied.available ? new Date().toISOString() : null,
        lastError: applied.error
    };
    return {
        available: applied.available,
        declaredEvents,
        events: applied.events,
        desiredGeneration,
        observedGeneration,
        reconciliation: buildReconciliationView({
            evidence,
            history: [],
            hasObservation: applied.available
        })
    };
}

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

export function hooksAppliedView(repositoryRoot: string, codexHome: string): ControlApiHooksAppliedResponse {
    const state = hooksAppliedState(repositoryRoot, codexHome);
    return controlApiHooksAppliedResponseSchema.parse({
        schema: CONTROL_API_HOOKS_APPLIED_SCHEMA_ID,
        source: path.join(codexHome, "hooks.json"),
        declarationSource: ".rulesync/hooks.jsonc",
        target: HOOK_APPLIED_TARGET,
        available: state.available,
        declaredEvents: state.declaredEvents,
        events: state.events,
        reconciliation: state.reconciliation
    });
}
