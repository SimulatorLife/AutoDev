/**
The models a GitHub Copilot account may use, from the Copilot CLI itself.

The CLI's server mode answers `models.list` for the signed-in account without
opening a session or sending a prompt. Its stdio transport frames JSON-RPC
messages with a `Content-Length` header.
*/
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { findAcpExecutor } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { z } from "zod";

import { listingProbeEnvironment, terminateProbe } from "./listing-probe.ts";
import type { ProviderModelDiscoveryItem } from "./model-discovery.ts";

const COPILOT_LISTING_TIMEOUT_MS = 15_000;
const MAX_COPILOT_LISTING_BYTES = 2 * 1024 * 1024;
const HEADER_END = "\r\n\r\n";
const CONTENT_LENGTH_PATTERN = /^content-length: *(\d+)$/imu;

const authStatusSchema = z.object({ isAuthenticated: z.boolean() });
// An organization's policy can turn a listed model off.
const modelPolicySchema = z.object({ state: z.string() });
const modelSchema = z.object({ id: z.string(), name: z.string().optional(), policy: modelPolicySchema.optional() });
const modelListSchema = z.object({ models: z.array(modelSchema) });
const rpcErrorSchema = z.object({ code: z.number() });
const responseSchema = z
    .object({ jsonrpc: z.literal("2.0"), id: z.number().int(), result: z.unknown().optional(), error: rpcErrorSchema.optional() })
    .refine((response) => Object.hasOwn(response, "result") !== Object.hasOwn(response, "error"));

const AUTH_STATUS_REQUEST = { id: 1, method: "auth.getStatus" } as const;
const MODEL_LIST_REQUEST = { id: 2, method: "models.list" } as const;

function frame(request: { readonly id: number; readonly method: string }): string {
    const body = JSON.stringify({ jsonrpc: "2.0", ...request, params: {} });
    return `Content-Length: ${Buffer.byteLength(body)}${HEADER_END}${body}`;
}

/**
The first complete message in `pending` and what follows it, or null.
*/
function takeMessage(pending: Buffer): { readonly message: unknown; readonly rest: Buffer } | null {
    const headerEnd = pending.indexOf(HEADER_END);
    if (headerEnd === -1) return null;
    const length = CONTENT_LENGTH_PATTERN.exec(pending.toString("latin1", 0, headerEnd))?.[1];
    if (length === undefined) throw new Error("Copilot CLI sent a message without a length.");
    const bodyStart = headerEnd + HEADER_END.length;
    const bodyEnd = bodyStart + Number(length);
    if (pending.length < bodyEnd) return null;
    return { message: JSON.parse(pending.toString("utf8", bodyStart, bodyEnd)), rest: pending.subarray(bodyEnd) };
}

/**
The framed JSON-RPC messages in a stream, bounded in total size.
*/
async function* framedMessages(stream: AsyncIterable<Buffer>): AsyncGenerator<unknown> {
    let pending: Buffer = Buffer.alloc(0);
    let received = 0;
    for await (const chunk of stream) {
        received += chunk.length;
        if (received > MAX_COPILOT_LISTING_BYTES) throw new Error("Copilot CLI model list exceeded the size bound.");
        pending = Buffer.concat([pending, chunk]);
        for (let next = takeMessage(pending); next !== null; next = takeMessage(pending)) {
            pending = next.rest;
            yield next.message;
        }
    }
}

/**
List the signed-in account's models, or say that no account is signed in.
Failures name the step only: the CLI's own text can carry account details.
*/
export async function discoverCopilotModels(
    environment: NodeJS.ProcessEnv = process.env,
    parentSignal?: AbortSignal
): Promise<readonly ProviderModelDiscoveryItem[] | "signed_out"> {
    parentSignal?.throwIfAborted();
    const executor = findAcpExecutor("copilot", environment);
    if (!executor) throw new Error("GitHub Copilot CLI is not installed for model discovery.");
    const timeout = AbortSignal.timeout(COPILOT_LISTING_TIMEOUT_MS);
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-copilot-discovery-"));
    const probeEnvironment = listingProbeEnvironment(environment);
    if (environment.COPILOT_HOME) probeEnvironment.COPILOT_HOME = environment.COPILOT_HOME;
    const child = spawn(executor.program, [...executor.programArgs, "--headless", "--stdio", "--no-auto-update"], {
        cwd: directory,
        env: probeEnvironment,
        stdio: ["pipe", "pipe", "ignore"],
        detached: process.platform !== "win32"
    });
    let didSpawnFail = false;
    child.once("error", () => {
        didSpawnFail = true;
    });
    // A CLI that exits early closes its input; the missing answer reports it.
    child.stdin.on("error", () => {});
    const stop = (): void => {
        child.stdout.destroy();
    };
    signal.addEventListener("abort", stop, { once: true });

    let expected: typeof AUTH_STATUS_REQUEST | typeof MODEL_LIST_REQUEST = AUTH_STATUS_REQUEST;
    try {
        signal.throwIfAborted();
        child.stdin.write(frame(expected));
        for await (const message of framedMessages(child.stdout)) {
            signal.throwIfAborted();
            // Notifications do not answer the one outstanding request.
            if (typeof message !== "object" || message === null || !("id" in message)) continue;
            const response = responseSchema.safeParse(message);
            if (!response.success || response.data.id !== expected.id) throw new Error("The Copilot CLI sent an unexpected response.");
            const { result, error } = response.data;
            if (error) throw new Error(`The Copilot CLI answered error ${error.code}.`);
            if (expected.id === MODEL_LIST_REQUEST.id) {
                const { models } = modelListSchema.parse(result);
                return models
                    .filter((model) => model.policy?.state !== "disabled")
                    .map((model) => ({ id: model.id, displayName: model.name ?? null }));
            }
            if (!authStatusSchema.parse(result).isAuthenticated) return "signed_out";
            expected = MODEL_LIST_REQUEST;
            child.stdin.write(frame(expected));
        }
        throw new Error("The Copilot CLI closed its output.");
    } catch (error) {
        parentSignal?.throwIfAborted();
        if (didSpawnFail) throw new Error("GitHub Copilot CLI could not be started for model discovery.", { cause: error });
        if (timeout.aborted) throw new Error(`GitHub Copilot model discovery timed out at ${expected.method}.`, { cause: error });
        throw new Error(`GitHub Copilot model discovery failed at ${expected.method}.`, { cause: error });
    } finally {
        signal.removeEventListener("abort", stop);
        try {
            await terminateProbe(child, "GitHub Copilot");
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }
}
