/**
Reconcile Antigravity's user-level lifecycle hooks for native session
observations. Its app, CLI and IDE all read this one file, and the hook tells
them apart by the payload.
*/
import { existsSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { commitJsonObjectSnapshotSync, readJsonObjectSnapshotSync } from "@simulatorlife/autodev-data/files";

import { shellQuote } from "../shared/shell-quote.ts";

/**
AutoDev's own named entry. Every other name in the file is the operator's.
*/
const HOOK_NAME = "autodev-native-session";
const HOOK_TIMEOUT_SECONDS = 5;

/**
What the Console needs to show a session and whether it is working. The hook
runs before each model call, so the events that would only add detail
(`PostInvocation` and one for every tool) are left out.
*/
const NATIVE_EVENTS = ["SessionStart", "PreInvocation", "Stop"] as const;

export interface AntigravityHookCommand {
    readonly nodeExecutable: string;
    readonly scriptPath: string;
    readonly codexHome: string;
}

export function antigravityNativeSessionHooksPath(home: string): string {
    return path.join(home, ".gemini", "config", "hooks.json");
}

/**
Whether any Antigravity host has been set up for this user. The app and the IDE
install no command to look for, only their data directory.
*/
export function hasAntigravityHost(home: string): boolean {
    return ["antigravity", "antigravity-cli", "antigravity-ide"].some((directory) => existsSync(path.join(home, ".gemini", directory)));
}

/**
A session the Runtime manages reports itself, so its hook answers at once
instead of starting Node before every model call.
*/
function hookCommand({ nodeExecutable, scriptPath, codexHome }: AntigravityHookCommand): string {
    const observe = `CODEX_HOME=${shellQuote(codexHome)} exec ${shellQuote(nodeExecutable)} ${shellQuote(scriptPath)}`;
    return `if [ -n "$AUTODEV_SESSION_ID" ]; then echo '{}'; else ${observe}; fi`;
}

function plannedHook(command: AntigravityHookCommand): Record<string, unknown> {
    const handler = { type: "command", command: hookCommand(command), timeout: HOOK_TIMEOUT_SECONDS };
    return Object.fromEntries(NATIVE_EVENTS.map((event) => [event, [handler]]));
}

function readHooks(settingsPath: string) {
    return readJsonObjectSnapshotSync(settingsPath, "Antigravity hooks");
}

/**
Write AutoDev's entry and keep the operator's. Fails with
`JsonConfigConflictError` if the file changes while it is being updated.
*/
export function reconcileAntigravityNativeSessionHooks(
    settingsPath: string,
    command: AntigravityHookCommand,
    options: { readonly beforeWrite?: () => void } = {}
): void {
    const snapshot = readHooks(settingsPath);
    const nextObject = { ...snapshot.value, [HOOK_NAME]: plannedHook(command) };
    commitJsonObjectSnapshotSync({
        filePath: settingsPath,
        snapshot,
        nextObject,
        changed: !isDeepStrictEqual(snapshot.value, nextObject),
        mode: 0o600,
        parentMode: 0o700,
        ...options
    });
}

/**
The lifecycle events whose hook is absent or differs from AutoDev's.
*/
export function antigravityNativeSessionHooksDrift(settingsPath: string, command: AntigravityHookCommand): readonly string[] {
    const installed = readHooks(settingsPath).value?.[HOOK_NAME];
    return isDeepStrictEqual(installed, plannedHook(command)) ? [] : NATIVE_EVENTS;
}
