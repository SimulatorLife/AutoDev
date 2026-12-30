/**
The shared MCP gateway's local admission: how a backend is provisioned for an
admitted workspace.

Local clients reach `/local/<role>/<server>/mcp` with the local key and attach
a session grant (`session-grant.ts`) to every call; the backend pool verifies
the grant with the admission secret and starts the role's server confined to
the grant's workspace through `provision`. The gateway service and its
install-time probe build the same admission from the same files, so the probe
exercises exactly what the service runs. The admission files themselves are
shared vocabulary (`shared/local-admission.ts`), and the external workspaces
this admission grants are read from the shared external-workspace state.
*/
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { chatgptGoalConversationDigest } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";

import { createChatgptConversationRoleStore } from "../shared/chatgpt-conversation-roles.ts";
import { taskGoalAttribution } from "../shared/execution-context.ts";
import { roleContract } from "../shared/execution-contract.ts";
import { localAdmissionPaths, mcpGatewayDirectory, readLocalAdmission, readLocalAdmissionKey } from "../shared/local-admission.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead } from "../shared/private-service-files.ts";
import { SCOPED_TASK_EVIDENCE_ENV, type ScopedCoordinatorTaskLookup } from "../shared/scoped-task-evidence.ts";
import { MCP_FILESYSTEM_READ_ONLY_ENV, MCP_SERVER_AUTODEV, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import { workspaceTelemetryKey } from "../telemetry/otel-resource-context.ts";
import { readXacpxCoordinatorCheckpoint, xacpxCoordinatorJournalDirectory } from "../xacpx/coordinator-journal.ts";
import type { GatewayAdmission } from "./chatgpt-backend-pool.ts";
import { createBrowserEnrollmentStore } from "./chatgpt-browser-enrollments.ts";
import { createBrowserTurnHistoryStore } from "./chatgpt-browser-turns.ts";
import { createChatgptConversationAliasStore, syncVerifiedEnrollmentsToAliases } from "./chatgpt-conversation-aliases.ts";
import { externalMcpBackend } from "./chatgpt-filesystem-sandbox.ts";
import { resolveCommandsScope } from "./commands-main.ts";
import { commandsScopeHostedAdmission, commandsScopeTimeoutMs } from "./commands-server.ts";
import { type CommandsServiceGrantInput, issueCommandsServiceGrantToken } from "./commands-service.ts";
import { createCommandsServiceOriginAuthority } from "./commands-service-origin.ts";
import { createExternalProjectPolicy } from "./external-project-policy.ts";
import {
    readExternalWorkspaceState,
    recordPendingExternalAdmission,
    resolveCurrentExternalWorkspace,
    resolveSelectedExternalWorkspace,
    selectExternalWorkspace
} from "./external-workspace-state.ts";
import { createGatewayGoalStore } from "./gateway-goal-store.ts";
import {
    admitWorkspace,
    issueSessionAttributionContext,
    issueSessionGrant,
    newGrantSession,
    type SessionGrantClaims,
    workspaceAdmissionBoundaries
} from "./session-grant.ts";

/**
The role and server name shapes a local surface URL is built from.
*/
const LOCAL_SURFACE_ROLE_PATTERN = /^[a-z0-9-]+$/u;
const LOCAL_SURFACE_SERVER_PATTERN = /^[a-zA-Z0-9_.-]+$/u;

export function gatewayXacpxCoordinatorSession(surface: "local" | "external", role: string, workspace: string, session: string | undefined): string {
    const namespace = surface === "external" ? "chatgpt" : "local";
    return `${namespace}:${role}:${path.basename(workspace) || "workspace"}:${session ?? "catalogue"}`;
}

export function readGatewayGoalCoordinatorCheckpoint(
    journalRoot: string,
    binding: { readonly role: string; readonly workspace: string; readonly session: string }
) {
    const { role, workspace, session } = binding;
    return readXacpxCoordinatorCheckpoint(journalRoot, gatewayXacpxCoordinatorSession("external", role, workspace, session), workspace);
}

/**
Generate missing keys exclusively; never rotate or repair an existing key silently.
*/
export function ensureLocalAdmission(codexHome: string): void {
    ensurePrivateDirectory(mcpGatewayDirectory(codexHome));
    const files = localAdmissionPaths(codexHome);
    for (const file of [files.keyFile, files.secretFile]) {
        try {
            lstatSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            try {
                writeFileSync(file, randomBytes(32).toString("hex") + "\n", {
                    mode: 0o600,
                    flag: "wx"
                });
            } catch (creationError) {
                if ((creationError as NodeJS.ErrnoException).code !== "EEXIST") {
                    throw creationError;
                }
            }
        }
        readLocalAdmissionKey(file);
    }
}

/**
The local gateway URL of one role's server, from the installed gateway's
state; null when no gateway is installed.
*/
export function localSurfaceUrl(codexHome: string, role: string, server: string): URL | null {
    try {
        if (server === "." || server === ".." || !LOCAL_SURFACE_ROLE_PATTERN.test(role) || !LOCAL_SURFACE_SERVER_PATTERN.test(server)) return null;
        const directory = mcpGatewayDirectory(codexHome);
        assertPrivateDirectory(directory);
        const { mcpPort } = JSON.parse(privateRead(path.join(directory, "gateway.json"))) as { mcpPort?: unknown };
        return typeof mcpPort === "number" && Number.isSafeInteger(mcpPort) && mcpPort > 0 && mcpPort <= 65_535
            ? new URL(`http://127.0.0.1:${String(mcpPort)}/local/${role}/${server}/mcp`)
            : null;
    } catch {
        return null;
    }
}

/**
Admit a launch directory for one role's session and sign its grant. The
directory is trusted launch context: the client's own working directory, or
the workspace the launching Runtime resolved for its session.
*/
export function issueLaunchGrant(options: {
    readonly env: NodeJS.ProcessEnv;
    readonly launchDirectory: string;
    readonly role: string;
    readonly session?: string;
    readonly runtimeSession?: boolean;
    readonly parentCoordinator?: string;
    readonly provider?: string | null;
    readonly model?: string | null;
}): { workspace: string; grant: string; attributionContext?: string; renew(): string } {
    const home = options.env.HOME?.trim() || homedir();
    const codexHome = options.env.CODEX_HOME?.trim() || path.join(home, ".codex");
    const admission = readLocalAdmission(codexHome);
    if (!admission) throw new Error("The AutoDev MCP gateway is not installed; run `pnpm run install:autodev`.");
    const admitted = admitWorkspace(options.launchDirectory, workspaceAdmissionBoundaries(home, codexHome, options.env));
    if ("refused" in admitted) throw new Error(`AutoDev MCP is unavailable here: ${admitted.refused}`);
    const claims = {
        workspace: admitted.workspace,
        role: options.role,
        ...(options.session
            ? {
                  session: options.session,
                  ...(options.parentCoordinator && { parentCoordinator: options.parentCoordinator }),
                  ...((options.runtimeSession ?? true) && {
                      runtimeSession: true as const
                  })
              }
            : { session: newGrantSession() })
    };
    const renew = () => issueSessionGrant(admission.secret, claims);
    const grant = renew();
    const attributionContext = issueSessionAttributionContext(admission.secret, grant, {
        ...(options.provider !== undefined && { provider: options.provider }),
        ...(options.model !== undefined && { model: options.model })
    });
    return { workspace: admitted.workspace, grant, ...(attributionContext && { attributionContext }), renew };
}

export interface GatewayAdmissionContext {
    readonly repositoryRoot: string;
    readonly node: string;
    readonly home: string;
    readonly codexHome: string;
    /**
  The same reviewed workspace used by install-time policy discovery.
  */
    readonly catalogueWorkspace: string;
    /**
  The installed Runtime source tree the backends run from.
  */
    readonly runtimeSource: string;
    /**
  Builds a server's confined launch; defaults to the macOS sandbox.
  */
    readonly backend?: typeof externalMcpBackend;
    readonly environment?: NodeJS.ProcessEnv;
    readonly commandsService?: {
        readonly socketPath: string;
        readonly secret: string;
        readonly generation: string;
    };
}

function createCommandsServiceConnectionIssuer(
    context: GatewayAdmissionContext,
    runtimeSource: string
): GatewayAdmission["commandsServiceConnection"] {
    const service = context.commandsService;
    const authority = service
        ? createCommandsServiceOriginAuthority({
              repositoryRoot: context.repositoryRoot,
              home: context.home,
              codexHome: context.codexHome,
              catalogueWorkspace: context.catalogueWorkspace
          })
        : undefined;
    return service && authority
        ? (connection) => {
              const environment = {
                  ...process.env,
                  ...context.environment,
                  HOME: context.home,
                  CODEX_HOME: context.codexHome,
                  AUTODEV_REPO_ROOT: context.repositoryRoot,
                  AUTODEV_AGENT_ROLE: connection.role,
                  AUTODEV_MCP_WORKSPACE: connection.workspace,
                  AUTODEV_XACPX_WORKSPACE: connection.workspace
              };
              const resolved = resolveCommandsScope({
                  moduleDirectory: path.join(runtimeSource, "mcp"),
                  env: environment,
                  args: ["--role", connection.role, "--workspace", connection.workspace],
                  home: context.home
              });
              if (resolved.role !== connection.role || resolved.workspace !== connection.workspace)
                  throw new TypeError("Commands service connection scope does not match gateway admission.");
              const grant: CommandsServiceGrantInput = {
                  role: resolved.role,
                  workspace: resolved.workspace,
                  workspaceId: resolved.workspaceId,
                  commandProfile: resolved.commandProfile,
                  catalogueRevision: resolved.digest,
                  origin: connection.origin,
                  generation: service.generation,
                  ...(connection.hostedRecovery && { hostedRecovery: true }),
                  expiresAt: connection.expiresAt
              };
              return {
                  socketPath: service.socketPath,
                  token: issueCommandsServiceGrantToken(service.secret, grant, authority),
                  commandTimeoutMs: commandsScopeTimeoutMs(resolved),
                  hostedCommandAdmission: commandsScopeHostedAdmission(resolved)
              };
          }
        : undefined;
}

/**
Namespace-specific scope policy, checked before backend allocation and again
at the confined launcher. An unverifiable physical path is also refused.
*/
function backendScopeRefusal(server: string, role: string, workspace: string, repositoryRoot: string): string | null {
    if (server !== MCP_SERVER_AUTODEV) return null;
    if (role !== "orchestrator") return "The AutoDev MCP is restricted to the orchestrator role.";
    try {
        return realpathSync(workspace) === realpathSync(repositoryRoot) ? null : "The AutoDev MCP is restricted to the AutoDev repository workspace.";
    } catch {
        return "The AutoDev MCP could not verify its repository scope.";
    }
}

/**
The admission the backend pool enforces. A role's server in an admitted
workspace runs confined to that workspace under the role's contract; a
delegation backend acts as its own coordinator for the one session it serves.
*/
export function createGatewayAdmission(context: GatewayAdmissionContext): GatewayAdmission {
    const admission = readLocalAdmission(context.codexHome);
    if (!admission) throw new Error("The MCP gateway's local admission files are missing");
    // Resolve once, not on each lazy provision. An installer can repoint
    // the installed src symlink while this gateway is still serving traffic.
    const runtimeSource = realpathSync(context.runtimeSource);
    const selection = {
        codexHome: context.codexHome,
        home: context.home,
        policy: createExternalProjectPolicy(context)
    };
    const resolveExternal = (conversationKey: string, role: string) =>
        resolveSelectedExternalWorkspace(selection, admission.secret, {
            conversationKey,
            role
        });
    // The backend is session-scoped and each forwarded invocation independently
    // uses the current authenticated admission. Never derive diagnostic authority
    // from a caller-supplied task ID, metadata, or coordinator-name prefix.
    const resolveScopedTaskEvidence = (role: string, workspace: string, session: string | undefined): ScopedCoordinatorTaskLookup | null => {
        if (!session) return null;
        try {
            const matches = readExternalWorkspaceState(context.codexHome).bindings.filter(
                (binding) => binding.role === role && binding.workspace === workspace && binding.session === session
            );
            if (matches.length !== 1) return null;
            const binding = matches[0]!;
            const current = resolveCurrentExternalWorkspace(selection, admission.secret, { conversationKey: binding.conversationKey, role });
            if (
                !current ||
                current.binding.bindingId !== binding.bindingId ||
                current.binding.admittedAt !== binding.admittedAt ||
                current.claims.session !== session ||
                current.claims.workspace !== workspace
            )
                return null;
            return {
                coordinatorSession: gatewayXacpxCoordinatorSession("external", role, workspace, session),
                workspace,
                conversationDigest: chatgptGoalConversationDigest(binding.conversationKey),
                admittedAt: binding.admittedAt
            };
        } catch {
            return null;
        }
    };
    const goals = createGatewayGoalStore(context.codexHome);
    const journalRoot = xacpxCoordinatorJournalDirectory(context.codexHome);
    const commandsServiceConnection = createCommandsServiceConnectionIssuer(context, runtimeSource);
    const resolveDelegatedGoal: NonNullable<GatewayAdmission["resolveDelegatedGoal"]> = (claims: SessionGrantClaims) => {
        const coordinator = claims.parentCoordinator;
        if (!coordinator?.startsWith("chatgpt:") || claims.runtimeSession !== true) return null;
        try {
            const binding = readExternalWorkspaceState(context.codexHome).bindings.find(
                (candidate) => gatewayXacpxCoordinatorSession("external", candidate.role, candidate.workspace, candidate.session) === coordinator
            );
            if (!binding || !isPathWithin(binding.workspace, claims.workspace)) return null;
            const current = resolveExternal(binding.conversationKey, binding.role);
            if (current?.session !== binding.session || current.workspace !== binding.workspace) return null;

            const { conversationKey, role, workspace, session } = binding;
            const scope = { conversationKey, role, workspace, session };
            const goal = goals.get(scope).goal;
            if (!goal || goal.status === "completed" || goal.status === "cancelled") return null;
            const checkpoint = readXacpxCoordinatorCheckpoint(journalRoot, coordinator, workspace);
            if (!checkpoint || checkpoint === "unavailable") return null;
            const ownsRunningTask = checkpoint.tasks.some(
                (task) =>
                    task.status === "running" &&
                    task.workerSession === claims.session &&
                    task.role === claims.role &&
                    task.cwd === claims.workspace &&
                    taskGoalAttribution(task, goal.id) === "associated"
            );
            // A peer request runs as a turn on its target worker session.
            const ownsRunningPeerRequest = checkpoint.peers.some(
                (peer) =>
                    peer.status === "running" && peer.targetTransportSession === claims.session && taskGoalAttribution(peer, goal.id) === "associated"
            );
            return ownsRunningTask || ownsRunningPeerRequest ? { scope, goalId: goal.id } : null;
        } catch {
            // Missing evidence must not change a worker's normal tool admission.
            return null;
        }
    };

    const gatewayDirectory = mcpGatewayDirectory(context.codexHome);
    const conversationAliases = createChatgptConversationAliasStore(gatewayDirectory);
    try {
        syncVerifiedEnrollmentsToAliases(context.codexHome);
    } catch {
        // Startup backfill is best effort and never alters corrupt enrollment stores.
    }

    // The separate catalogue controller cannot execute client tool calls.
    // Reuse the reviewed policy-discovery workspace: the gateway's own
    // private directory is explicitly inaccessible to confined backends.
    return {
        secret: admission.secret,
        catalogueWorkspace: context.catalogueWorkspace,
        workspaceKey: (workspace: string) => workspaceTelemetryKey(workspace),
        resolveExternal,
        resolveDelegatedGoal,
        delegatedCommandWorkspaces(scope) {
            const checkpoint = readGatewayGoalCoordinatorCheckpoint(journalRoot, scope);
            return checkpoint === "unavailable" ? null : (checkpoint?.tasks.map((task) => task.cwd) ?? []);
        },
        workspaceControl: {
            list: () => selection.policy.list(),
            resolve: (nomination) => selection.policy.resolve(nomination),
            get: resolveExternal,
            goals,
            conversationAliases,
            conversationRoles: createChatgptConversationRoleStore(context.codexHome),
            turnHistory: createBrowserTurnHistoryStore(path.join(gatewayDirectory, "goals")),
            browserTabs: createBrowserEnrollmentStore(path.join(gatewayDirectory, "goals"), {
                onVerified(entry) {
                    conversationAliases.recordVerified({
                        ...entry,
                        provenance: "browser_enrollment"
                    });
                }
            }),
            select(conversationKey, role, nomination, change, canChange) {
                return selectExternalWorkspace(selection, {
                    conversationKey,
                    role,
                    nomination,
                    change,
                    ...(canChange && { canChange })
                });
            }
        },
        selectExternalForPath(conversationKey, role, paths) {
            const workspaces = new Set(paths.map((candidate) => selection.policy.resolve(candidate, true)));
            if (workspaces.size !== 1) throw new Error("The supplied paths do not identify one eligible project.");
            const workspace = [...workspaces][0]!;
            selectExternalWorkspace(selection, {
                conversationKey,
                role,
                nomination: workspace
            });
            return resolveExternal(conversationKey, role);
        },
        recordPendingExternal(conversationKey, role) {
            recordPendingExternalAdmission(context.codexHome, {
                conversationKey,
                role
            });
        },
        refuseBackendScope(server, role, workspace) {
            return backendScopeRefusal(server, role, workspace, context.repositoryRoot);
        },
        ...(commandsServiceConnection && { commandsServiceConnection }),
        provision(server, role, workspace, session, surface = "local") {
            const refusal = backendScopeRefusal(server, role, workspace, context.repositoryRoot);
            if (refusal) throw new Error(refusal);
            const isReadOnly = roleContract(role).readOnly === true;
            const backend = (context.backend ?? externalMcpBackend)(
                server,
                context.repositoryRoot,
                workspace,
                context.node,
                context.home,
                context.codexHome,
                { role, readOnly: isReadOnly, runtimeSource, surface }
            );
            const scopedTaskEvidence =
                server === MCP_SERVER_AUTODEV && surface === "external" ? resolveScopedTaskEvidence(role, workspace, session) : null;
            return {
                server,
                command: backend.command,
                args: backend.args,
                cwd: workspace,
                env: {
                    AUTODEV_AGENT_ROLE: role,
                    AUTODEV_MCP_WORKSPACE: workspace,
                    AUTODEV_XACPX_WORKSPACE: workspace,
                    ...(isReadOnly && { [MCP_FILESYSTEM_READ_ONLY_ENV]: "1" }),
                    ...((server === MCP_SERVER_XACPX || server === MCP_SERVER_AUTODEV) && {
                        AUTODEV_XACPX_COORDINATOR_SESSION: gatewayXacpxCoordinatorSession(surface, role, workspace, session)
                    }),
                    ...(server === MCP_SERVER_AUTODEV && {
                        AUTODEV_INTERNAL_REPO_ROOT: context.repositoryRoot,
                        [SCOPED_TASK_EVIDENCE_ENV]: scopedTaskEvidence ? JSON.stringify(scopedTaskEvidence) : ""
                    })
                }
            };
        }
    };
}
