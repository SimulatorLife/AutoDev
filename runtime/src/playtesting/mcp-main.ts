import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PLAYTESTS_ANALYST_ROLE, PLAYTESTS_MAX_ANALYSIS_SESSIONS } from "@simulatorlife/autodev-core";
import { ConfigRepository, type WorkspaceCatalogRead } from "@simulatorlife/autodev-data";
import { PlaytestRepository } from "@simulatorlife/autodev-data/playtesting";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";

import { errorMessage } from "../shared/error-message.ts";
import { writeErrorLine } from "../shared/output.ts";
import { resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";
import { PlaytestArtifactStore } from "./artifact-store.ts";
import { playtestControlApiRunClientFromEnvironment } from "./control-api-run-control-client.ts";
import { episodeToolEndpointFromEnvironment, startEpisodeMcpServer } from "./episode-tools/episode-mcp-server.ts";
import { createPlaytestingOperationsCli, type PlaytestMcpOptions, type PlaytestMcpSessionProvider } from "./mcp.ts";
import { type PlaytestMcpSession } from "./run-control.ts";

export interface PlaytestStdioConfig {
    readonly workspaceId: string;
    readonly role: string;
    readonly actor: string;
    readonly taskId: string;
    readonly runId: string;
    readonly repositoryRoot: string | null;
    readonly analysisId?: string;
    readonly selectedEpisodeIds?: readonly string[];
}

export function playtestWorkspaceCatalogRoot(environment: NodeJS.ProcessEnv = process.env, moduleDirectory: string = import.meta.dirname): string {
    return resolveRuntimeSourceRoot(moduleDirectory, environment.AUTODEV_REPO_ROOT);
}

export function assertPlaytestStdioSessionBinding(
    config: PlaytestStdioConfig,
    catalog: WorkspaceCatalogRead,
    configuredRoles: ReadonlySet<string>
): void {
    if (
        config.role === PLAYTESTS_ANALYST_ROLE &&
        (!config.analysisId || !SESSION_VALUE_PATTERN.test(config.analysisId) || !isValidSelectedEpisodeIds(config.selectedEpisodeIds))
    ) {
        throw new Error(ANALYST_SELECTION_ERROR);
    }
    if (catalog.status !== "valid") {
        throw new Error("The canonical workspace catalog is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === config.workspaceId);
    if (!workspace) {
        throw new Error("The configured workspace is not in the canonical catalog.");
    }
    const isPrivilegedControlRole = PRIVILEGED_CONTROL_ROLES.has(config.role);
    if (
        !isPrivilegedControlRole &&
        (!configuredRoles.has(config.role) || (workspace.agentRoles !== null && !workspace.agentRoles.includes(config.role)))
    ) {
        throw new Error("The configured playtesting role is invalid for this workspace.");
    }
}

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const SESSION_VALUE_PATTERN = /^[A-Za-z0-9@._:-]{1,256}$/u;
const EPISODE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;
const ANALYST_SELECTION_ERROR = "The trusted analyst session selection is missing or invalid.";
const PRIVILEGED_CONTROL_ROLES = new Set(["root", "operator"]);

function requiredSessionValue(environment: NodeJS.ProcessEnv, key: string): string {
    const value = environment[key]?.trim();
    const isValid =
        key === "AUTODEV_PLAYTEST_WORKSPACE_ID"
            ? value !== undefined && WORKSPACE_ID_PATTERN.test(value)
            : value !== undefined && SESSION_VALUE_PATTERN.test(value);
    if (!value || !isValid) {
        throw new Error("Required trusted playtesting session context is missing or invalid.");
    }
    return value;
}

function isValidSelectedEpisodeIds(value: unknown): value is readonly string[] {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= PLAYTESTS_MAX_ANALYSIS_SESSIONS &&
        value.every((episodeId) => typeof episodeId === "string" && EPISODE_ID_PATTERN.test(episodeId)) &&
        new Set(value).size === value.length
    );
}

function selectedEpisodeIdsFromEnvironment(environment: NodeJS.ProcessEnv): readonly string[] {
    const raw = environment.AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS?.trim();
    const maximumEncodedLength = 2 + PLAYTESTS_MAX_ANALYSIS_SESSIONS * 258 + (PLAYTESTS_MAX_ANALYSIS_SESSIONS - 1);
    if (!raw || raw.length > maximumEncodedLength) {
        throw new Error(ANALYST_SELECTION_ERROR);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(ANALYST_SELECTION_ERROR);
    }
    if (!isValidSelectedEpisodeIds(parsed)) {
        throw new Error(ANALYST_SELECTION_ERROR);
    }
    return parsed;
}

export function playtestStdioConfig(environment: NodeJS.ProcessEnv = process.env): PlaytestStdioConfig {
    const workspaceId = requiredSessionValue(environment, "AUTODEV_PLAYTEST_WORKSPACE_ID");
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new Error("The trusted playtesting workspace identity is invalid.");
    }
    const role = requiredSessionValue(environment, "AUTODEV_PLAYTEST_ROLE");
    const actor = requiredSessionValue(environment, "AUTODEV_PLAYTEST_ACTOR_ID");
    const taskId = requiredSessionValue(environment, "AUTODEV_PLAYTEST_TASK_ID");
    const runId = requiredSessionValue(environment, "AUTODEV_PLAYTEST_RUN_ID");
    const repositoryRoot = environment.AUTODEV_PLAYTEST_REPOSITORY_ROOT?.trim() || null;
    const analysisId = role === PLAYTESTS_ANALYST_ROLE ? requiredSessionValue(environment, "AUTODEV_PLAYTEST_ANALYSIS_ID") : undefined;
    const selectedEpisodeIds = role === PLAYTESTS_ANALYST_ROLE ? selectedEpisodeIdsFromEnvironment(environment) : undefined;

    return {
        workspaceId,
        role,
        actor,
        taskId,
        runId,
        repositoryRoot,
        ...(analysisId !== undefined && { analysisId }),
        ...(selectedEpisodeIds !== undefined && { selectedEpisodeIds })
    };
}

export function playtestMcpSessionProvider(config: PlaytestStdioConfig): PlaytestMcpSessionProvider {
    const session: PlaytestMcpSession = {
        workspaceId: config.workspaceId,
        role: config.role,
        actor: config.actor,
        taskId: config.taskId,
        runId: config.runId,
        repositoryRoot: config.repositoryRoot,
        ...(config.analysisId !== undefined && { analysisId: config.analysisId }),
        ...(config.selectedEpisodeIds !== undefined && {
            selectedEpisodeIds: config.selectedEpisodeIds
        })
    };
    return {
        current: () => session
    };
}

type PlaytestingOperationOverrides = Partial<
    Pick<
        PlaytestMcpOptions,
        | "sessionProvider"
        | "playtestRunControl"
        | "playtestRepository"
        | "grantRepository"
        | "playtestingHumanStudyRepository"
        | "restrictedHumanResponseRepository"
        | "humanStudyPreferenceStatistics"
        | "playtestComparisonRepository"
        | "playtestComparisonStatistics"
        | "playtestComparisonClock"
        | "readWorkspaceCatalog"
        | "playtestingDataReadiness"
    >
>;

type PlaytestingOperationOptionsInput = {
    readonly environment?: NodeJS.ProcessEnv;
    readonly overrides?: PlaytestingOperationOverrides;
};

export function createPlaytestingOperationOptions({
    environment = process.env,
    overrides = {}
}: PlaytestingOperationOptionsInput = {}): PlaytestMcpOptions {
    const configRepository = new ConfigRepository(playtestWorkspaceCatalogRoot(environment));
    const artifactStores = new Map<string, PlaytestArtifactStore>();
    const artifactStoreForWorkspace = (workspaceId: string): PlaytestArtifactStore => {
        let store = artifactStores.get(workspaceId);
        if (!store) {
            store = new PlaytestArtifactStore({ workspaceId });
            artifactStores.set(workspaceId, store);
        }
        return store;
    };
    const defaultSessionProvider: PlaytestMcpSessionProvider = {
        current: () => playtestMcpSessionProvider(playtestStdioConfig(environment)).current()
    };
    const playtestRunControl =
        overrides.playtestRunControl === undefined ? playtestControlApiRunClientFromEnvironment(environment) : overrides.playtestRunControl;

    return {
        sessionProvider: overrides.sessionProvider ?? defaultSessionProvider,
        artifactStoreForWorkspace,
        playtestRunControl,
        playtestRepository: overrides.playtestRepository ?? new PlaytestRepository(),
        ...(overrides.grantRepository !== undefined && { grantRepository: overrides.grantRepository }),
        ...(overrides.playtestingHumanStudyRepository !== undefined && {
            playtestingHumanStudyRepository: overrides.playtestingHumanStudyRepository
        }),
        ...(overrides.restrictedHumanResponseRepository !== undefined && {
            restrictedHumanResponseRepository: overrides.restrictedHumanResponseRepository
        }),
        ...(overrides.humanStudyPreferenceStatistics !== undefined && {
            humanStudyPreferenceStatistics: overrides.humanStudyPreferenceStatistics
        }),
        ...(overrides.playtestComparisonRepository !== undefined && { playtestComparisonRepository: overrides.playtestComparisonRepository }),
        ...(overrides.playtestComparisonStatistics !== undefined && { playtestComparisonStatistics: overrides.playtestComparisonStatistics }),
        ...(overrides.playtestComparisonClock !== undefined && { playtestComparisonClock: overrides.playtestComparisonClock }),
        readWorkspaceCatalog: overrides.readWorkspaceCatalog ?? (() => configRepository.readWorkspaceCatalog()),
        ...(overrides.playtestingDataReadiness !== undefined && { playtestingDataReadiness: overrides.playtestingDataReadiness })
    };
}

export function createAutoDevelopmentPlaytestingOperations({
    environment = process.env,
    overrides
}: PlaytestingOperationOptionsInput): ReturnType<typeof createPlaytestingOperationsCli> {
    const hasConfiguredControlApi = Boolean(environment.AUTODEV_CONTROL_API_BASE_URL?.trim() || environment.AUTODEV_CONTROL_API_LISTEN_HOST?.trim());
    const playtestRunControl =
        overrides?.playtestRunControl === undefined ? (hasConfiguredControlApi ? undefined : null) : overrides.playtestRunControl;
    return createPlaytestingOperationsCli(
        createPlaytestingOperationOptions({
            environment,
            overrides: {
                ...overrides,
                ...(playtestRunControl !== undefined && { playtestRunControl })
            }
        })
    );
}

/**
The role that plays an episode. Its server offers that episode's tools and
nothing else.
*/
const PLAYER_ROLE = "playtester";

export async function main(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (environment.AUTODEV_PLAYTEST_ROLE?.trim() === PLAYER_ROLE) {
        await startEpisodeMcpServer(episodeToolEndpointFromEnvironment(environment), new StdioServerTransport());
        return;
    }
    const config = playtestStdioConfig(environment);
    const sessionProvider = playtestMcpSessionProvider(config);
    // `repositoryRoot` is the game checkout, not AutoDev's canonical workspace
    // catalog. The trusted Runtime source root owns workspace/role identity.
    const configRepository = new ConfigRepository(playtestWorkspaceCatalogRoot(environment));
    const catalog = configRepository.readWorkspaceCatalog();
    assertPlaytestStdioSessionBinding(config, catalog, new Set(configRepository.loadAgentRoles()));

    const playtestRepository = new PlaytestRepository();
    const operationOptions = createPlaytestingOperationOptions({
        environment,
        overrides: {
            sessionProvider,
            playtestRepository,
            readWorkspaceCatalog: () => configRepository.readWorkspaceCatalog()
        }
    });
    const cli = createPlaytestingOperationsCli(operationOptions);

    await cli.serve(["--mcp"]);
}

async function runEntryPoint(): Promise<void> {
    try {
        await main();
    } catch (error) {
        writeErrorLine("playtest-mcp: " + errorMessage(error));
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    await runEntryPoint();
}
