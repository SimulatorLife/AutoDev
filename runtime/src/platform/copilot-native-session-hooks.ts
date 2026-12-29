/**
Reconcile Copilot CLI's user-level lifecycle hooks for native session
observations. The hook payload is reduced to the bounded native-session
contract by the existing Runtime hook entrypoint.
*/
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { commitJsonObjectSnapshotSync, type JsonConfigSnapshot, readJsonObjectSnapshotSync } from "@simulatorlife/autodev-data/files";

import { isRecord } from "../shared/core-contract.ts";

const COPILOT_NATIVE_EVENTS = [
    { name: "sessionStart", event: "start" },
    { name: "userPromptSubmitted", event: "prompt" },
    { name: "agentStop", event: "stop" },
    { name: "sessionEnd", event: "end" }
] as const;

const COPILOT_CLIENT_ARGUMENT = "--client=copilot_cli";

interface CopilotNativeSessionHooksPlan {
    readonly settings: Record<string, unknown>;
    readonly changed: boolean;
    readonly missingEvents: readonly string[];
}

/**
Resolve Copilot CLI's user-level hook file, honoring COPILOT_HOME.
*/
export function copilotNativeSessionHooksPath(home: string, environment: NodeJS.ProcessEnv = process.env): string {
    const copilotHome = environment.COPILOT_HOME?.trim();
    return path.join(copilotHome ? path.resolve(copilotHome) : path.join(home, ".copilot"), "hooks", "autodev-session.json");
}

function isAutoDevelopmentNativeSessionHook(value: unknown, scriptPath: string): boolean {
    if (!isRecord(value) || !Array.isArray(value.args)) return false;
    return value.args[0] === scriptPath && value.args[2] === COPILOT_CLIENT_ARGUMENT;
}

function createHook(nodeExecutable: string, scriptPath: string, event: string, codexHome: string): Record<string, unknown> {
    return {
        type: "command",
        exec: nodeExecutable,
        args: [scriptPath, event, COPILOT_CLIENT_ARGUMENT],
        env: { CODEX_HOME: codexHome },
        timeoutSec: 5
    };
}

/**
Plan the four lifecycle hooks while preserving every unrelated Copilot hook.
*/
function planCopilotNativeSessionHooks(
    existing: unknown,
    nodeExecutable: string,
    scriptPath: string,
    codexHome: string
): CopilotNativeSessionHooksPlan {
    if (existing !== undefined && !isRecord(existing)) throw new TypeError("Copilot CLI hooks must be a JSON object");
    const current = existing ?? {};
    if (current.version !== undefined && current.version !== 1) throw new TypeError("Copilot CLI hook version must be 1");
    if (current.hooks !== undefined && !isRecord(current.hooks)) throw new TypeError("Copilot CLI hooks must contain an event object");

    const currentHooks = (current.hooks ?? {}) as Record<string, unknown>;
    for (const [name, entries] of Object.entries(currentHooks)) {
        if (!Array.isArray(entries)) throw new TypeError(`Copilot CLI hook event ${name} must be an array`);
    }
    const hooks: Record<string, unknown[]> = { ...currentHooks } as Record<string, unknown[]>;
    const missingEvents: string[] = [];
    for (const { name, event } of COPILOT_NATIVE_EVENTS) {
        const existingEntries = currentHooks[name] as unknown[] | undefined;
        const autoDevelopmentEntries = (existingEntries ?? []).filter((entry: unknown) => isAutoDevelopmentNativeSessionHook(entry, scriptPath));
        const hook = createHook(nodeExecutable, scriptPath, event, codexHome);
        if (autoDevelopmentEntries.length !== 1 || !isDeepStrictEqual(autoDevelopmentEntries[0], hook)) missingEvents.push(name);
        hooks[name] = [...(existingEntries ?? []).filter((entry: unknown) => !isAutoDevelopmentNativeSessionHook(entry, scriptPath)), hook];
    }

    const settings: Record<string, unknown> = { ...current, version: 1, hooks };
    return {
        settings,
        changed: !isDeepStrictEqual(existing, settings),
        missingEvents
    };
}

function readHooksSnapshot(settingsPath: string): JsonConfigSnapshot {
    return readJsonObjectSnapshotSync(settingsPath, "Copilot CLI hooks");
}

/**
Apply the managed lifecycle hooks and preserve the operator's other hooks.

Skips no-op writes when the file already matches the projection and fails with
`JsonConfigConflictError` if an operator edits the file after planning.
*/
export function reconcileCopilotNativeSessionHooks(
    settingsPath: string,
    nodeExecutable: string,
    scriptPath: string,
    codexHome: string,
    options: { readonly beforeWrite?: () => void } = {}
): void {
    const snapshot = readHooksSnapshot(settingsPath);
    const plan = planCopilotNativeSessionHooks(snapshot.value, nodeExecutable, scriptPath, codexHome);
    commitJsonObjectSnapshotSync({
        filePath: settingsPath,
        snapshot,
        nextObject: plan.settings,
        changed: plan.changed,
        mode: 0o600,
        parentMode: 0o700,
        ...(options.beforeWrite !== undefined && { beforeWrite: options.beforeWrite })
    });
}

/**
Report lifecycle events that are absent or differ from AutoDev's projection.
*/
export function copilotNativeSessionHooksDrift(
    settingsPath: string,
    nodeExecutable: string,
    scriptPath: string,
    codexHome: string
): readonly string[] {
    return planCopilotNativeSessionHooks(readHooksSnapshot(settingsPath).value, nodeExecutable, scriptPath, codexHome).missingEvents;
}
