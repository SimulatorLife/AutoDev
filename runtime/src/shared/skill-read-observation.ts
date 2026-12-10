/**
A content-free observation that a session read a skill's `SKILL.md`.

Two producers observe reads, each at the boundary it owns. A native hook sees
a provider's own file and shell tools, and knows the session it runs in -- its
id, role, provider, model and workspace. The shared MCP gateway serves every
`filesystem` call on every provider, and attributes a read to the role,
workspace and session it verified at admission. Each carries its attribution
itself, and neither observes the other's calls. The post is authorized by the Runtime's local enrollment credential,
the same one native session observations use; like them, it authorizes no
request, tool, workspace or role.
*/
import { createHash, randomUUID } from "node:crypto";

import { safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { OBSERVED_LABEL, OBSERVED_WORKSPACE, observedLabel } from "./native-session-observation.ts";
import { postRuntimeObservation } from "./runtime-observation.ts";
import { identifyFilesystemSkillReads } from "./skill-reads.ts";

export const SKILL_READ_EVENTS_PATH = "/v1/agent-events/skill-read";

/**
The source the Runtime records a hook-observed read under, distinct from a
skill a role contract declares (`role_contract`).
*/
export const SKILL_READ_SOURCE = "skill_read";
export const SKILL_READ_EVENT_LIMIT = 4096;

export const skillReadObservationSchema = z
    .object({
        /**
    The AutoDev session the read belongs to. Null only for a gateway call
    from a local client that carries no AutoDev session.
    */
        sessionId: z
            .string()
            .refine((id) => safeAutoDevelopmentSessionId(id) === id)
            .nullable(),
        /**
    Stable per turn (or per call) and skill, so a hook retry is one read.
    */
        eventId: z.string().regex(/^read:[0-9a-f]{64}$/u),
        skill: z.string().regex(OBSERVED_LABEL),
        /**
    `read` is a delivered (gateway) or requested (hook) read; `error` is a
    read the serving tool failed, which only the gateway can see.
    */
        outcome: z.enum(["read", "error"]),
        role: z.string().regex(OBSERVED_LABEL).nullable(),
        provider: z.string().regex(OBSERVED_LABEL).nullable(),
        model: z.string().regex(OBSERVED_LABEL).nullable(),
        workspace: z.string().regex(OBSERVED_WORKSPACE).nullable()
    })
    .strict();

export type SkillReadObservation = z.infer<typeof skillReadObservationSchema>;

/**
The admission facts the gateway verified for one `filesystem` call.
*/
export interface GatewaySkillReadAttribution {
    readonly sessionId?: string | null;
    readonly role?: string | null;
    readonly workspace?: string | null;
}

/**
Report the skill reads one served `filesystem` call made.

The gateway calls this once per `filesystem` call it served, with whether the
call failed. A reported `read` is a delivered `SKILL.md`, not a request; an
`error` is a read the tool refused or could not complete. Each call is one
observation: the read identity is per call and skill, and the gateway never
replays a call. The post is best effort and never changes the tool result.
*/
export async function reportGatewaySkillReads(
    toolName: string,
    toolInput: unknown,
    attribution: GatewaySkillReadAttribution | undefined,
    hasFailed: boolean,
    environment: NodeJS.ProcessEnv = process.env
): Promise<void> {
    const reads = identifyFilesystemSkillReads(toolName, toolInput);
    if (reads.length === 0) return;
    const callIdentity = randomUUID();
    const workspace = attribution?.workspace ?? null;
    const observations = reads.flatMap((read) => {
        const observation = skillReadObservationSchema.safeParse({
            sessionId: safeAutoDevelopmentSessionId(attribution?.sessionId) ?? null,
            eventId:
                "read:" +
                createHash("sha256")
                    .update(JSON.stringify([callIdentity, read.skill, read.root]))
                    .digest("hex"),
            skill: read.skill,
            outcome: hasFailed ? "error" : "read",
            role: observedLabel(attribution?.role ?? null),
            provider: null,
            model: null,
            workspace: workspace !== null && OBSERVED_WORKSPACE.test(workspace) ? workspace : null
        });
        return observation.success ? [observation.data] : [];
    });
    // Observation never blocks or alters the served call.
    await Promise.allSettled(observations.map((observation) => postRuntimeObservation(SKILL_READ_EVENTS_PATH, observation, environment)));
}
