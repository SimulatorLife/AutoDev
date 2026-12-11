/**
The Runtime's local admission credential: the private files a local MCP
gateway admits with, and the key material they hold.

The key is the bearer credential every local surface must present; the secret
signs the session grants the gateway issues. Both live in the gateway's own
private directory, so only the user who owns the installation can read them,
and the ChatGPT tunnel never receives them.

The credential is shared vocabulary: the Router authenticates local requests
with it, the hooks post observations under it, and the gateway service checks
it, so every layer reads it from here rather than from the gateway's own
module.
*/
import path from "node:path";

import { assertPrivateDirectory, privateRead } from "./private-service-files.ts";

const MCP_GATEWAY_DIRECTORY = "mcp-gateway";

/**
The gateway's private directory inside one installation's home.
*/
export function mcpGatewayDirectory(codexHome: string): string {
    return path.join(codexHome, MCP_GATEWAY_DIRECTORY);
}

/**
The LaunchAgent stdout and stderr directory, separate from gateway credentials and state.
*/
export function mcpGatewayLogsDirectory(codexHome: string): string {
    return path.join(mcpGatewayDirectory(codexHome), "logs");
}

/**
The gateway's local admission files: the key every local surface requires
(never given to the ChatGPT tunnel) and the secret session grants are signed
with.
*/
export function localAdmissionPaths(codexHome: string): {
    keyFile: string;
    secretFile: string;
} {
    const directory = mcpGatewayDirectory(codexHome);
    return {
        keyFile: path.join(directory, "local.key"),
        secretFile: path.join(directory, "admission.key")
    };
}

/**
The roles the installed gateway publishes to remote clients, each on its own
surface and tunnel channel, or `null` when the gateway's state cannot be read.

A remote client -- ChatGPT, through the app the operator connected for one
role -- reaches only these roles' tools, so a transport that depends on that
ingress cannot serve any other role.
*/
export function readPublishedGatewayRoles(codexHome: string): ReadonlySet<string> | null {
    try {
        const directory = mcpGatewayDirectory(codexHome);
        assertPrivateDirectory(directory);
        const { roles } = JSON.parse(privateRead(path.join(directory, "gateway.json"))) as { roles?: unknown };
        if (!Array.isArray(roles)) return null;
        return new Set(roles.filter((role): role is string => typeof role === "string"));
    } catch {
        return null;
    }
}

const ADMISSION_KEY = /^[0-9a-f]{64}$/u;

/**
One admission key file's material, validated against the gateway's format.
*/
export function readLocalAdmissionKey(file: string): string {
    const value = privateRead(file);
    if (!ADMISSION_KEY.test(value)) {
        throw new Error("Missing or invalid private gateway admission key.");
    }
    return value;
}

/**
The keys are usable only in the gateway's owned private directory.
*/
export function readLocalAdmission(codexHome: string): { key: string; secret: string } | null {
    try {
        assertPrivateDirectory(mcpGatewayDirectory(codexHome));
        const files = localAdmissionPaths(codexHome);
        return {
            key: readLocalAdmissionKey(files.keyFile),
            secret: readLocalAdmissionKey(files.secretFile)
        };
    } catch {
        return null;
    }
}
