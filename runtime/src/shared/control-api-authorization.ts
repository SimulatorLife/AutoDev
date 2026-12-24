/**
The Runtime's canonical service credential and operator/verifier allowlist check.
*/
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import {
    type ControlApiAuthorization,
    type ControlApiAvailability,
    type ControlApiConfig,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";

const ACTOR_ID_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;

export function isControlApiActorId(actor: string): boolean {
    return ACTOR_ID_PATTERN.test(actor);
}

function actorSet(value: string | undefined): Set<string> {
    return new Set(
        (value ?? "")
            .split(",")
            .map((actor) => actor.trim())
            .filter((actor) => actor.length > 0 && isControlApiActorId(actor))
    );
}

export function getControlApiAvailability(environment: NodeJS.ProcessEnv = process.env): ControlApiAvailability {
    const serviceToken = environment.AUTODEV_CONTROL_API_TOKEN?.trim() ?? "";
    if (!serviceToken) {
        return {
            enabled: false,
            reason: "Configure AUTODEV_CONTROL_API_TOKEN."
        };
    }
    const viewers = actorSet(environment.AUTODEV_CONTROL_VIEWERS);
    const operators = actorSet(environment.AUTODEV_CONTROL_OPERATORS);
    const hostAdmins = actorSet(environment.AUTODEV_CONTROL_HOST_ADMINS);
    // A private, service-authenticated request from the Console is the local
    // single-user operator identity. Host-wide workflows require the separate,
    // explicit host-admin allowlist even in local mode.
    if (viewers.size === 0 && operators.size === 0 && hostAdmins.size === 0) {
        operators.add(LOCAL_CONTROL_API_ACTOR);
    }
    const config: ControlApiConfig = { serviceToken, viewers, operators, hostAdmins };
    return { enabled: true, config };
}

export function controlApiHeader(request: IncomingMessage, name: string): string | null {
    const raw = request.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function controlApiActorClaim(request: IncomingMessage): string | null {
    const actor = controlApiHeader(request, "x-autodev-actor");
    return actor && isControlApiActorId(actor) ? actor : null;
}

export function isControlApiSecretMatches(actual: string, expected: string): boolean {
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

export function authorizeControlApiRequest(
    request: IncomingMessage,
    availability: ControlApiAvailability = getControlApiAvailability()
): ControlApiAuthorization {
    if (!availability.enabled) {
        return {
            authorized: false,
            status: 503,
            code: "autodev_control_api_disabled",
            message: availability.reason
        };
    }
    const authorization = controlApiHeader(request, "authorization");
    if (!authorization || !isControlApiSecretMatches(authorization, "Bearer " + availability.config.serviceToken)) {
        return {
            authorized: false,
            status: 401,
            code: "autodev_control_api_unauthorized",
            message: "Control API requires the AutoDev server-side service credential."
        };
    }
    const actor = controlApiActorClaim(request);
    if (!actor) {
        return {
            authorized: false,
            status: 401,
            code: "autodev_control_api_actor_missing",
            message: "Control API requires a verified AutoDev user identity."
        };
    }
    const hostAdmin = availability.config.hostAdmins.has(actor);
    if (availability.config.operators.has(actor))
        return { authorized: true, actor, role: "operator", ...(hostAdmin && { hostAdmin: true as const }) };
    if (availability.config.viewers.has(actor)) return { authorized: true, actor, role: "viewer", ...(hostAdmin && { hostAdmin: true as const }) };
    if (hostAdmin) return { authorized: true, actor, role: "viewer", hostAdmin: true };
    return {
        authorized: false,
        status: 403,
        code: "autodev_control_api_actor_forbidden",
        message: "The AutoDev user is not authorized for AutoDev control."
    };
}
