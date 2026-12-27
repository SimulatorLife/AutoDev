/**
Observe enrolled native host sessions without granting execution authority.
*/
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";

import { nativeSessionClientFromMarker } from "@simulatorlife/autodev-core";

import { isEntryPoint } from "../shared/entry-point.ts";
import {
    NATIVE_SESSION_EVENTS_PATH,
    type NativeSessionObservation,
    nativeSessionObservationSchema,
    observedLabel,
    observedProjectId
} from "../shared/native-session-observation.ts";
import { postRuntimeObservation } from "../shared/runtime-observation.ts";
import { extractHookContext, parseHookPayload } from "./hook-payload.ts";

/**
How much of the end of a host transcript a hook reads for the session's
latest model and provider. The newest entries are at the end, so a bounded
tail answers without reading a long session's whole history.
*/
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

function transcriptTail(transcriptPath: unknown): string | null {
    if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath) || !transcriptPath.endsWith(".jsonl")) return null;
    let descriptor: number | null = null;
    try {
        // A native hook must never wait on a FIFO or read through a redirected leaf.
        descriptor = openSync(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(descriptor);
        if (!stat.isFile()) return null;
        const { size } = stat;
        const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        const bytesRead = readSync(descriptor, buffer, 0, length, size - length);
        return buffer.toString("utf8", 0, bytesRead);
    } catch {
        return null;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
}

/**
The model and provider the host's own transcript last recorded for the
session: Claude Code writes the served model on each assistant entry and the
provider on each `api-request-route` entry. Only the hook payload's
`transcript_path` is read; nothing is inferred from the client.
*/
export function transcriptServing(transcriptPath: unknown): { readonly model: string | null; readonly provider: string | null } {
    const tail = transcriptTail(transcriptPath);
    let model: string | null = null;
    let provider: string | null = null;
    if (tail === null) return { model, provider };
    const lines = tail.split("\n");
    for (let index = lines.length - 1; index >= 0 && (model === null || provider === null); index -= 1) {
        let entry: unknown;
        try {
            entry = JSON.parse(lines[index] ?? "");
        } catch {
            continue;
        }
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        if (model === null && record.type === "assistant" && record.message && typeof record.message === "object") {
            const served = (record.message as Record<string, unknown>).model;
            model = typeof served === "string" ? observedLabel(served) : null;
        }
        if (provider === null && record.type === "api-request-route" && typeof record.provider === "string") {
            provider = observedLabel(record.provider);
        }
    }
    return { model, provider };
}

/**
The client a host's own hook projection declares with `--client=<marker>`.
*/
function declaredClient(arguments_: readonly string[]): ReturnType<typeof nativeSessionClientFromMarker> {
    for (const argument of arguments_) {
        if (!argument.startsWith("--client=")) continue;
        return nativeSessionClientFromMarker(argument.slice("--client=".length));
    }
    return null;
}

/**
Antigravity IDE's hook contract pairs its conversationId with an artifact path
under its own app-data directory. Other clients use their declared marker or
Claude Code's launch environment.
*/
const ARTIFACT_PATH_SEGMENT_PATTERN = /[\\/]/u;

function isAntigravityIdeHook(payload: Readonly<Record<string, unknown>>, event: NativeSessionObservation["event"]): boolean {
    const hookEventName = event === "start" ? "SessionStart" : event === "stop" ? "Stop" : null;
    const artifactDirectoryPath = payload.artifactDirectoryPath;
    const conversationId = payload.conversationId;
    if (
        hookEventName === null ||
        typeof conversationId !== "string" ||
        typeof artifactDirectoryPath !== "string" ||
        payload.hookEventName !== hookEventName ||
        conversationId.trim().length === 0
    ) {
        return false;
    }
    const pathSegments = artifactDirectoryPath.split(ARTIFACT_PATH_SEGMENT_PATTERN);
    return pathSegments.some((segment, index) => segment === ".gemini" && pathSegments[index + 1] === "antigravity-ide");
}

/**
A host's own hook identifies its client through a declared marker, its
documented hook contract, or its launch environment. Never infer a client from
the model or from a UUID's shape.
*/
export function nativeHookObservation(
    input: string,
    event: NativeSessionObservation["event"],
    environment: NodeJS.ProcessEnv = process.env,
    arguments_: readonly string[] = process.argv.slice(2)
): NativeSessionObservation | null {
    const payload = parseHookPayload(input);
    if (!payload) return null;
    const context = extractHookContext(payload, environment);
    if (context.origin !== "unmanaged" || environment.AUTODEV_SESSION_ID?.trim() || environment.AUTODEV_AGENT_ROLE?.trim() || !context.sessionId) {
        return null;
    }
    const client =
        declaredClient(arguments_) ??
        (isAntigravityIdeHook(payload, event)
            ? "antigravity_ide"
            : environment.CLAUDECODE === "1" || environment.CLAUDE_CODE_ENTRYPOINT
              ? "claude_code"
              : null);
    if (!client) return null;
    // A payload names the model only on some events (Claude Code: session
    // start), so the host's transcript supplies it on the others.
    const served = transcriptServing(payload.transcript_path);
    const parsed = nativeSessionObservationSchema.safeParse({
        client,
        sessionId: context.sessionId,
        event,
        model: observedLabel(context.model) ?? served.model,
        provider: served.provider,
        workspace: observedProjectId(context.cwd)
    });
    return parsed.success ? parsed.data : null;
}

export async function reportNativeSession(input: string, event: NativeSessionObservation["event"]): Promise<void> {
    try {
        const observation = nativeHookObservation(input, event);
        if (observation) await postRuntimeObservation(NATIVE_SESSION_EVENTS_PATH, observation);
    } catch {
        // Observation is best effort and must not block native host work.
    }
}

if (isEntryPoint(import.meta.url)) {
    const event = process.argv[2];
    if (["start", "prompt", "stop", "end"].includes(event ?? "")) {
        await reportNativeSession(readFileSync(0, "utf8"), event as "start" | "prompt" | "stop" | "end");
    }
}
