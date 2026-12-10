// Observe SKILL.md reads from native tool hooks and report them to the
// Runtime with the session's own attribution.
//
// A native read tool is observed before it runs (PreToolUse): a request, not
// proof that the read completed. A read through the `filesystem` MCP server
// is the shared gateway's observation whenever the gateway can attribute it --
// a Runtime-launched process hands its launcher the session's grant. An
// enrolled Codex root cannot: the desktop app starts one launcher for all its
// threads, so the gateway sees no session, and that launcher's grant tells the
// gateway the host reports those reads instead. This hook is that host
// report, made after the call (PostToolUse) so it carries the outcome the
// gateway would have.

import { createHash } from "node:crypto";
import process from "node:process";

import { isEntryPoint } from "../shared/entry-point.ts";
import { observedLabel, observedWorkspace } from "../shared/native-session-observation.ts";
import { postRuntimeObservation } from "../shared/runtime-observation.ts";
import { SKILL_READ_EVENTS_PATH, skillReadObservationSchema } from "../shared/skill-read-observation.ts";
import { filesystemMcpBareToolName, identifyFilesystemSkillReads, identifySkillRead } from "../shared/skill-reads.ts";
import { extractHookContext, extractHookToolCall, type NormalizedHookContext, parseHookPayload, pickHookString } from "./hook-payload.ts";

/**
Stable event identity, bounded independently of host-supplied identifiers.
A turn identifies repeated reads of one skill; without a turn, use an
observed call ID. Do not collapse a long-lived session into a synthetic
"no-turn" bucket or invent a unique ID for every hook retry.
*/
export function skillReadEventId(sessionId: string, turnId: string | null, callId: string | null, skill: string, root: string): string | null {
    if (!turnId && !callId) return null;
    const identity = JSON.stringify([sessionId, turnId ? "turn" : "call", turnId ?? callId, skill, root]);
    return "read:" + createHash("sha256").update(identity).digest("hex");
}

/**
Whether a PostToolUse payload reports a failed call. A host reports an MCP
tool's own refusal as `isError` on the result it relays.
*/
function hasHookToolCallFailed(payload: Record<string, unknown>): boolean {
    const response = payload.tool_response ?? payload.toolResponse;
    if (typeof response !== "object" || response === null || Array.isArray(response)) return false;
    const result = response as Record<string, unknown>;
    return result.isError === true || result.is_error === true || (result.error !== undefined && result.error !== null);
}

/**
The skill reads one hook event observes, with the outcome it can vouch for:
a native read tool before it runs, or -- for an enrolled root only -- a
`filesystem` MCP read after it ran.
*/
function observedReads(
    payload: Record<string, unknown>,
    tool: { toolName: string; toolInput: unknown },
    context: NormalizedHookContext
): { reads: { skill: string; root: string }[]; outcome: "read" | "error" } {
    const isPostToolUse = pickHookString(payload, ["hook_event_name", "hookEventName"]) === "PostToolUse";
    const filesystemTool = filesystemMcpBareToolName(tool.toolName);
    if (filesystemTool === null) {
        const match = isPostToolUse ? null : identifySkillRead(tool.toolName, tool.toolInput, { cwd: context.cwd });
        return { reads: match ? [match] : [], outcome: "read" };
    }
    // Only an enrolled root's gateway calls go unattributed; every other
    // session's `filesystem` reads are the gateway's to report.
    if (!isPostToolUse || context.origin !== "enrolled_root") return { reads: [], outcome: "read" };
    return {
        reads: identifyFilesystemSkillReads(filesystemTool, tool.toolInput, { cwd: context.cwd }),
        outcome: hasHookToolCallFailed(payload) ? "error" : "read"
    };
}

export async function reportSkillRead(
    raw: string,
    environment: NodeJS.ProcessEnv = process.env,
    arguments_: readonly string[] = process.argv.slice(2)
): Promise<void> {
    const payload = parseHookPayload(raw);
    if (!payload) return;
    const tool = extractHookToolCall(payload, environment);
    if (!tool) return;
    const context = extractHookContext(payload, environment, arguments_);
    // An unrelated native chat that only shares the projected hooks is not an
    // AutoDev session, so its reads are not AutoDev's evidence.
    if (!context.sessionId || context.origin === "unmanaged") return;
    const { reads, outcome } = observedReads(payload, tool, context);
    if (reads.length === 0) return;
    const callId = pickHookString(payload, ["tool_use_id", "toolUseId", "call_id", "callId"]);
    const observations = reads.flatMap((match) => {
        const eventId = skillReadEventId(context.sessionId!, context.turnId, callId, match.skill, match.root);
        if (!eventId) return [];
        const observation = skillReadObservationSchema.safeParse({
            sessionId: context.sessionId,
            eventId,
            skill: match.skill,
            outcome,
            role: observedLabel(context.role),
            provider: observedLabel(context.provider),
            model: observedLabel(context.model),
            workspace: observedWorkspace(context.cwd)
        });
        return observation.success ? [observation.data] : [];
    });
    // Repeated requests carry the same event ID, so the Runtime counts a
    // read once however often the host retries the hook.
    await Promise.allSettled(observations.map((observation) => postRuntimeObservation(SKILL_READ_EVENTS_PATH, observation, environment)));
}

async function runEntryPoint(): Promise<void> {
    try {
        const chunks: Buffer[] = await Array.fromAsync(process.stdin);
        await reportSkillRead(Buffer.concat(chunks).toString("utf8"));
    } catch {
        // Observability must not prevent the host from executing a turn.
    } finally {
        process.exitCode = 0;
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
