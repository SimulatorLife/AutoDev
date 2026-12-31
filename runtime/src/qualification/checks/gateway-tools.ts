/**
The gateway's live tool calls: one safe call to each local code tool, through
the surface and grant an agent uses.

A listed tool, a role grant and an installed executable each say a call should
work. Only a call says it does. Every call here reads local state: none reaches
an outside vendor, starts a provider turn, writes a file or refreshes an index.
The vendor documentation servers are left out for that reason, and XACPX and
goals have checks of their own.
*/
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { readWorkspaceCatalogFile, resolveWorkspaceCatalogFilePath, type WorkspaceCatalogEntry } from "@simulatorlife/autodev-data";

import { callGatewayTool, type GatewayToolCallOutcome, type GatewayToolCallRefusal, rolesGrantedTool } from "../../mcp/gateway-tool-call.ts";
import { MCP_SERVER_COCOINDEX, MCP_SERVER_CODE_GRAPH, MCP_SERVER_COMMANDS, MCP_SERVER_FILESYSTEM, MCP_SERVER_LSP } from "../../shared/tool-names.ts";
import {
    blocked,
    failed,
    passed,
    type QualificationCheck,
    type QualificationContext,
    type QualificationOutcome,
    unsupported,
    untested
} from "../types.ts";

/**
Shorter than the runner's own limit, so a slow tool is named here.
*/
const TOOL_CALL_TIMEOUT_MS = 25_000;
const MAX_NAMED_WORKSPACES = 3;

type ToolAnswer = Readonly<Record<string, unknown>>;

/**
What an answer proves. `ready` names the evidence, and `not_ready` says what a
tool that answered cannot do yet. An answer without the evidence is a failure,
however well the call itself went.
*/
type ToolReadiness = { readonly state: "ready" | "not_ready"; readonly evidence: string } | { readonly state: "failed" };

const TOOL_FAILED: ToolReadiness = { state: "failed" };

interface ToolProbe {
    readonly server: string;
    readonly tool: string;
    readonly title: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly judge: (answer: ToolAnswer, workspace: string) => ToolReadiness;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function counted(count: number, noun: string): string {
    return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

function judgeFilesystem({ content }: ToolAnswer, workspace: string): ToolReadiness {
    const isListed = typeof content === "string" && content.split("\n").includes(workspace);
    return isListed ? { state: "ready", evidence: "it may use the workspace" } : TOOL_FAILED;
}

function judgeCommand({ status, stdout }: ToolAnswer): ToolReadiness {
    if (status === "running") return { state: "not_ready", evidence: "the command was still running" };
    const isCommit = status === "succeeded" && typeof stdout === "string" && COMMIT_ID.test(stdout.trim());
    return isCommit ? { state: "ready", evidence: "it read the current commit" } : TOOL_FAILED;
}

function judgeLanguageServers({ servers }: ToolAnswer): ToolReadiness {
    if (!Array.isArray(servers)) return TOOL_FAILED;
    if (servers.length === 0) return { state: "not_ready", evidence: "no language server is available" };
    return { state: "ready", evidence: `${counted(servers.length, "language server")} can be started; no symbol was looked up` };
}

function judgeCodeGraph({ state, files }: ToolAnswer): ToolReadiness {
    if (state === "indexing" || state === "not_built") return { state: "not_ready", evidence: "the graph is not built yet" };
    if (typeof files !== "number" || (state !== "ready" && state !== "refreshing")) return TOOL_FAILED;
    return files > 0
        ? { state: "ready", evidence: `the graph holds ${counted(files, "file")}` }
        : { state: "not_ready", evidence: "the graph holds no file" };
}

function judgeSearch({ success, results }: ToolAnswer): ToolReadiness {
    if (success !== true || !Array.isArray(results)) return TOOL_FAILED;
    return results.length > 0 ? { state: "ready", evidence: "the query found code" } : { state: "not_ready", evidence: "the query found nothing" };
}

const TOOL_PROBES: readonly ToolProbe[] = [
    { server: MCP_SERVER_FILESYSTEM, tool: "list_allowed_directories", title: "The filesystem tools can use a workspace", judge: judgeFilesystem },
    { server: MCP_SERVER_COMMANDS, tool: "git_head", title: "The Commands tools run a command", judge: judgeCommand },
    { server: MCP_SERVER_LSP, tool: "lsp_server_status", title: "The language server tools have a server to start", judge: judgeLanguageServers },
    { server: MCP_SERVER_CODE_GRAPH, tool: "graph_status", title: "The code graph is built", judge: judgeCodeGraph },
    {
        server: MCP_SERVER_COCOINDEX,
        tool: "search",
        title: "Semantic code search finds code",
        arguments: { query: "entry point", limit: 1, refresh_index: false },
        judge: judgeSearch
    }
];

const REFUSALS: Readonly<Record<Exclude<GatewayToolCallRefusal, "workspace_not_admitted">, (call: string) => QualificationOutcome>> = {
    gateway_not_installed: () => blocked("The MCP gateway is not installed on this host.", "Install the MCP gateway, then qualify again."),
    surface_unavailable: (call) => failed(`The gateway does not publish the surface for ${call}.`, "Reinstall the MCP gateway, then qualify again."),
    gateway_refused: (call) =>
        failed(`The gateway refused the Runtime's own credentials for ${call}.`, "Reinstall the MCP gateway, then qualify again."),
    gateway_unreachable: (call) =>
        blocked(
            `No answer to ${call} within ${String(TOOL_CALL_TIMEOUT_MS / 1000)} seconds, or the connection failed.`,
            "Inspect the MCP gateway service, then qualify again."
        )
};

/**
The object a tool answered with: its structured content, or its one JSON text.
*/
function answerObject(result: CallToolResult): Readonly<Record<string, unknown>> {
    if (isRecord(result.structuredContent)) return result.structuredContent;
    const text = result.content.find((part) => part.type === "text")?.text;
    try {
        const parsed: unknown = JSON.parse(text ?? "");
        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

interface ProbeScope {
    readonly workspace: string;
    readonly checkout: string;
    readonly role: string;
}

/**
The enabled workspaces a delegated role may call the tool in, and why each
other one is left out.
*/
function probeScopes({ server, tool }: ToolProbe, workspaces: readonly WorkspaceCatalogEntry[]) {
    const scopes: ProbeScope[] = [];
    const skipped: string[] = [];
    for (const { id, enabled, localPath, agentRoles } of workspaces) {
        if (!enabled) continue;
        const checkout = localPath?.trim();
        const [role] = rolesGrantedTool(server, tool, agentRoles);
        if (!checkout) skipped.push(`${id} has no local checkout`);
        else if (role) scopes.push({ workspace: id, checkout, role: role.name });
        else skipped.push(`${id} grants no delegated role the tool`);
    }
    return { scopes, skipped };
}

/**
One call speaks for one workspace, so the verdict says what it did not cover.
*/
function uncovered(skipped: readonly string[], untried: number): string {
    const others = untried > 0 ? [`${counted(untried, "other enabled workspace")} not tried`] : [];
    const named = skipped.length > MAX_NAMED_WORKSPACES ? [...skipped.slice(0, MAX_NAMED_WORKSPACES), "and more"] : skipped;
    const notes = [...named, ...others];
    return notes.length > 0 ? ` Not covered: ${notes.join("; ")}.` : "";
}

interface ProbeAttempt {
    readonly scope: ProbeScope;
    readonly outcome: GatewayToolCallOutcome;
}

async function callInScope(probe: ToolProbe, scope: ProbeScope, context: QualificationContext): Promise<ProbeAttempt> {
    const outcome = await callGatewayTool({
        clientName: "autodev-qualification",
        codexHome: context.codexHome,
        environment: { ...context.environment, HOME: context.home },
        role: scope.role,
        server: probe.server,
        tool: probe.tool,
        ...(probe.arguments && { arguments: probe.arguments }),
        checkout: scope.checkout,
        timeoutMs: TOOL_CALL_TIMEOUT_MS
    });
    return { scope, outcome };
}

/**
One attempt at a time: the next workspace is only called when it is asked for.
*/
async function* attempts(probe: ToolProbe, scopes: readonly ProbeScope[], context: QualificationContext): AsyncGenerator<ProbeAttempt> {
    for (const scope of scopes) yield callInScope(probe, scope, context);
}

function judgeOutcome(
    probe: ToolProbe,
    call: string,
    outcome: Exclude<GatewayToolCallOutcome, { status: "workspace_not_admitted" }>
): QualificationOutcome {
    if (outcome.status !== "answered") return REFUSALS[outcome.status](call);
    // The answer itself stays out of the report: it can hold paths or source.
    const answered = `${call} answered after ${outcome.durationMs.toLocaleString("en-US")} ms`;
    const readiness = outcome.result.isError ? TOOL_FAILED : probe.judge(answerObject(outcome.result), outcome.workspace);
    if (readiness.state === "ready") return passed(`${answered}: ${readiness.evidence}.`);
    if (readiness.state === "not_ready") return blocked(`${answered}, but ${readiness.evidence}.`, "Qualify again once the tool is ready.");
    return failed(`${answered} with a failure or without the expected evidence.`, "Call the tool from an agent session to read its answer.");
}

/**
Call the tool in the first workspace the gateway admits. A refused checkout is
refused before any call, so the next one is tried after it.
*/
async function observeToolCall(probe: ToolProbe, context: QualificationContext): Promise<QualificationOutcome> {
    if (context.platform !== "darwin") {
        return unsupported("The AutoDev MCP gateway service is a macOS LaunchAgent; this host has no supported equivalent.");
    }
    const catalog = readWorkspaceCatalogFile(resolveWorkspaceCatalogFilePath(context.repositoryRoot, context.environment, context.home));
    if (catalog.status !== "valid") return blocked(`The workspace catalogue is ${catalog.status}.`, "Repair the workspace catalogue first.");
    const name = `${probe.server} ${probe.tool}`;
    const { scopes, skipped } = probeScopes(probe, catalog.workspaces);
    let untried = scopes.length;
    for await (const { scope, outcome } of attempts(probe, scopes, context)) {
        untried -= 1;
        if (outcome.status === "workspace_not_admitted") {
            skipped.push(`the gateway did not admit the checkout of ${scope.workspace}`);
            continue;
        }
        const verdict = judgeOutcome(probe, `${name} as ${scope.role} in ${scope.workspace}`, outcome);
        return { ...verdict, detail: `${verdict.detail ?? ""}${uncovered(skipped, untried)}` };
    }
    return scopes.length > 0
        ? blocked(`No workspace could be used to call ${name}.${uncovered(skipped, 0)}`, "Check the checkout paths of the workspaces.")
        : untested(`No enabled workspace could be used to call ${name}.${uncovered(skipped, 0)}`);
}

export const gatewayToolChecks: readonly QualificationCheck[] = TOOL_PROBES.map((probe) => ({
    id: `gateway.tool-call.${probe.server}`,
    area: "gateway",
    title: probe.title,
    run: (context) => observeToolCall(probe, context)
}));
