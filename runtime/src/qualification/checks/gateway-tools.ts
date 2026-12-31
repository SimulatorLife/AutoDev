/**
The gateway's live tool calls: one safe call to each local code tool, through
the surface and grant an agent uses.

A listed tool, a role grant and an installed executable each say a call should
work. Only a call says it does. Every call here reads local state: none reaches
an outside vendor, starts a provider turn, writes a file or refreshes an index.
The vendor documentation servers are left out for that reason, and XACPX and
goals have checks of their own.
*/
import { createHash } from "node:crypto";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { readWorkspaceCatalogFile, resolveWorkspaceCatalogFilePath, type WorkspaceCatalogEntry } from "@simulatorlife/autodev-data";

import {
    callGatewayTool,
    type GatewayToolCallOutcome,
    type GatewayToolCallRefusal,
    type GatewayToolDeclaration,
    rolesGrantedTool
} from "../../mcp/gateway-tool-call.ts";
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
const VERSION_PATTERN = /^[\w.+-]{1,64}$/u;
const SCHEMA_ID_LENGTH = 12;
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

/**
Where the workspace catalogue is found.
*/
type ToolScopeSource = Pick<QualificationContext, "repositoryRoot" | "environment" | "home">;

/**
The workspaces and roles to call each tool in; every one when not named.
*/
export interface ToolScopeSelection {
    readonly workspaces?: readonly string[] | undefined;
    readonly roles?: readonly string[] | undefined;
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

async function callInScope(
    probe: ToolProbe,
    scope: ProbeScope,
    context: QualificationContext,
    { timeoutMs, shouldReadDeclaration }: { readonly timeoutMs: number; readonly shouldReadDeclaration: boolean }
): Promise<ProbeAttempt> {
    const outcome = await callGatewayTool({
        clientName: "autodev-qualification",
        codexHome: context.codexHome,
        environment: { ...context.environment, HOME: context.home },
        role: scope.role,
        server: probe.server,
        tool: probe.tool,
        ...(probe.arguments && { arguments: probe.arguments }),
        checkout: scope.checkout,
        timeoutMs,
        shouldReadDeclaration
    });
    return { scope, outcome };
}

/**
One attempt at a time: the next workspace is only called when it is asked for.
*/
async function* attempts(probe: ToolProbe, scopes: readonly ProbeScope[], context: QualificationContext): AsyncGenerator<ProbeAttempt> {
    for (const scope of scopes) yield callInScope(probe, scope, context, { timeoutMs: TOOL_CALL_TIMEOUT_MS, shouldReadDeclaration: true });
}

/**
Which tool answered. The schema's fingerprint tells two installations apart
when their servers report the same version.
*/
function declaredVersion(declaration: GatewayToolDeclaration | undefined): string {
    if (!declaration) return "";
    const { serverVersion, schemaDigest } = declaration;
    const version = serverVersion && VERSION_PATTERN.test(serverVersion) ? `version ${serverVersion}` : "no usable version";
    const schema = schemaDigest ? `tool schema ${schemaDigest.slice(0, SCHEMA_ID_LENGTH)}` : "its tool schema could not be read";
    return ` The server declares ${version}; ${schema}.`;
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
    const declared = declaredVersion(outcome.declaration);
    if (readiness.state === "ready") return passed(`${answered}: ${readiness.evidence}.${declared}`);
    if (readiness.state === "not_ready")
        return blocked(`${answered}, but ${readiness.evidence}.${declared}`, "Qualify again once the tool is ready.");
    return failed(
        `${answered} with a failure or without the expected evidence.${declared}`,
        "Call the tool from an agent session to read its answer."
    );
}

const UNSUPPORTED_HOST = "The AutoDev MCP gateway service is a macOS LaunchAgent; this host has no supported equivalent.";

function readCatalog({ repositoryRoot, environment, home }: ToolScopeSource) {
    return readWorkspaceCatalogFile(resolveWorkspaceCatalogFilePath(repositoryRoot, environment, home));
}

/**
Call the tool in the first workspace the gateway admits. A refused checkout is
refused before any call, so the next one is tried after it.
*/
async function observeToolCall(probe: ToolProbe, context: QualificationContext): Promise<QualificationOutcome> {
    if (context.platform !== "darwin") return unsupported(UNSUPPORTED_HOST);
    const catalog = readCatalog(context);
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

/**
The rounds one scope is called in. The first call may have to start its
server, the second shows what the tool costs once it runs, and the last whether
calls made together wait for each other.
*/
const SCOPE_ROUNDS = [
    { calls: 1, failure: "", report: null },
    { calls: 1, failure: "Asked a second time: ", report: (ms: string) => ` Asked again, it took ${ms} ms.` },
    { calls: 4, failure: "Asked four times at once: ", report: (ms: string) => ` Asked four times at once, the slowest took ${ms} ms.` }
] as const;

async function observeScope(probe: ToolProbe, scope: ProbeScope, context: QualificationContext): Promise<QualificationOutcome> {
    if (context.platform !== "darwin") return unsupported(UNSUPPORTED_HOST);
    const call = `${probe.server} ${probe.tool} as ${scope.role} in ${scope.workspace}`;
    const deadline = performance.now() + TOOL_CALL_TIMEOUT_MS;
    let detail = "";
    for (const { calls, failure, report } of SCOPE_ROUNDS) {
        const remainingMs = Math.max(1, Math.round(deadline - performance.now()));
        const round = Array.from({ length: calls }, () =>
            callInScope(probe, scope, context, { timeoutMs: remainingMs, shouldReadDeclaration: !report })
        );
        // eslint-disable-next-line no-await-in-loop -- each round is timed on its own, after the one before it.
        const answers = await Promise.all(round);
        let slowestMs = 0;
        for (const { outcome } of answers) {
            if (outcome.status === "workspace_not_admitted") {
                return blocked(`The gateway did not admit the checkout of ${scope.workspace}.`, "Check the checkout path of the workspace.");
            }
            const verdict = judgeOutcome(probe, call, outcome);
            if (verdict.status !== "passed" || outcome.status !== "answered") return { ...verdict, detail: failure + (verdict.detail ?? "") };
            slowestMs = Math.max(slowestMs, outcome.durationMs);
            if (!report) detail = verdict.detail ?? "";
        }
        if (report) detail += report(slowestMs.toLocaleString("en-US"));
    }
    return passed(detail);
}

/**
A check's identity in the journal is bounded, and a workspace's name is not.
*/
function scopeCheck(workspace: string, scope: string, title: string, run: QualificationCheck["run"]): QualificationCheck {
    const key = createHash("sha256").update(workspace).digest("hex").slice(0, 12);
    return { id: `gateway.tool-scope.${key}.${scope}`, area: "gateway", title: `${title} in ${workspace}`.slice(0, 200), run };
}

function workspaceScopeChecks(workspace: WorkspaceCatalogEntry, roles: readonly string[] | undefined): QualificationCheck[] {
    const checks = TOOL_PROBES.flatMap((probe) =>
        rolesGrantedTool(probe.server, probe.tool, workspace.agentRoles)
            .filter(({ name }) => roles?.includes(name) ?? true)
            .flatMap(({ name }) => {
                const checkout = workspace.localPath?.trim();
                if (!checkout) return [];
                const scope = { workspace: workspace.id, checkout, role: name };
                return scopeCheck(workspace.id, `${name}.${probe.server}`, `${probe.server} for ${name}`, (context) =>
                    observeScope(probe, scope, context)
                );
            })
    );
    if (checks.length > 0) return checks;
    const reason = workspace.localPath?.trim() ? "no selected role may use a local code tool there" : "it has no local checkout";
    return [scopeCheck(workspace.id, "none", "The local code tools", () => untested(`Nothing was called: ${reason}.`))];
}

function assertKnown(kind: string, named: readonly string[] | undefined, known: ReadonlySet<string>): void {
    const unknown = named?.filter((name) => !known.has(name)) ?? [];
    if (unknown.length > 0) throw new Error(`No such ${kind}: ${unknown.join(", ")}. Choose from: ${[...known].join(", ")}.`);
}

/**
One check for each local code tool, role and enabled workspace selected.

The gateway starts a server process for each of these, so they are run only
when an operator asks for them. A workspace where nothing can be called has a
check that says so.
*/
export function gatewayScopeChecks(selection: ToolScopeSelection, source: ToolScopeSource): readonly QualificationCheck[] {
    const catalog = readCatalog(source);
    if (catalog.status !== "valid") throw new Error(`The workspace catalogue is ${catalog.status}.`);
    const enabled = catalog.workspaces.filter((workspace) => workspace.enabled);
    const roles = TOOL_PROBES.flatMap(({ server, tool }) => rolesGrantedTool(server, tool, null).map(({ name }) => name));
    assertKnown("enabled workspace", selection.workspaces, new Set(enabled.map(({ id }) => id)));
    assertKnown("role with a local code tool", selection.roles, new Set(roles));
    return enabled
        .filter(({ id }) => selection.workspaces?.includes(id) ?? true)
        .flatMap((workspace) => workspaceScopeChecks(workspace, selection.roles));
}
