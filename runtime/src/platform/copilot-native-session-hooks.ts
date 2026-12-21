/**
Reconcile Copilot CLI's user-level lifecycle hooks for native session
observations. The hook payload is reduced to the bounded native-session
contract by the existing Runtime hook entrypoint.
*/
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

import { isRecord } from "../shared/core-contract.ts";

const COPILOT_NATIVE_EVENTS = [
    { name: "sessionStart", event: "start" },
    { name: "userPromptSubmitted", event: "prompt" },
    { name: "agentStop", event: "stop" },
    { name: "sessionEnd", event: "end" }
] as const;

const COPILOT_CLIENT_ARGUMENT = "--client=copilot_cli";

export interface CopilotNativeSessionHooksPlan {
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
export function planCopilotNativeSessionHooks(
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

function readHooks(settingsPath: string): unknown {
    return existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, "utf8")) as unknown) : undefined;
}

/**
Apply the managed lifecycle hooks and preserve the operator's other hooks.
*/
export function reconcileCopilotNativeSessionHooks(settingsPath: string, nodeExecutable: string, scriptPath: string, codexHome: string): void {
    const plan = planCopilotNativeSessionHooks(readHooks(settingsPath), nodeExecutable, scriptPath, codexHome);
    if (!plan.changed) return;
    mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    atomicWriteSync(settingsPath, `${JSON.stringify(plan.settings, null, 2)}\n`, {
        mode: 0o600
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
    return planCopilotNativeSessionHooks(readHooks(settingsPath), nodeExecutable, scriptPath, codexHome).missingEvents;
}
