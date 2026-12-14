/**
Canonical Incur operations for approved human-study management and aggregate reads.
*/
import {
    classifyPlaytestPreferenceSensitivity,
    compareStrings,
    type ControlApiPlaytestingHumanConsentResponse,
    controlApiPlaytestingHumanConsentResponseSchema,
    type ControlApiPlaytestingHumanImportResponse,
    controlApiPlaytestingHumanImportResponseSchema,
    type ControlApiPlaytestingHumanQuarantinesResponse,
    controlApiPlaytestingHumanQuarantinesResponseSchema,
    type ControlApiPlaytestingHumanStudyRegistrationResponse,
    controlApiPlaytestingHumanStudyRegistrationResponseSchema,
    type ControlApiPlaytestingHumanValidationResponse,
    controlApiPlaytestingHumanValidationResponseSchema,
    type ControlApiPlaytestingHumanWithdrawalResponse,
    controlApiPlaytestingHumanWithdrawalResponseSchema,
    type HumanPlaytestStudy,
    type HumanStudyExportManifest,
    type HumanStudyImportValidators,
    type HumanStudyPreferenceExportManifest,
    type HumanStudyPreferenceImportValidators,
    parseHumanStudyExportRows,
    type PlaytestEpisode,
    type PlaytestExperiment,
    PLAYTESTS_HUMAN_INSTRUMENTS,
    PLAYTESTS_HUMAN_STUDY_SCHEMA,
    SHA256_PATTERN
} from "@simulatorlife/autodev-core";
import { ConfigRepository } from "@simulatorlife/autodev-data";
import {
    getDefaultRestrictedHumanResponseRepository,
    hashHumanStudyPxiItemConstructMapping,
    PlaytestRepository,
    PlaytestSourceUnavailableError,
    type RestrictedHumanPreferenceSummary,
    type RestrictedHumanResponseRepository,
    RestrictedHumanStudyNotRegisteredError,
    RestrictedHumanStudyStorageError
} from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestApprovalRepository } from "@simulatorlife/autodev-data/workspaces";
import { EXPECTED_LOCK_TAG, RuntimePlaytestStatAnalysis } from "@simulatorlife/autodev-runtime/playtesting/statistics";
import { type Cli, z } from "incur";

import { registerAutoDevelopmentOperationPolicy } from "../operations/policy-metadata.ts";
import { mapConcurrentOrdered } from "../shared/map-concurrent-ordered.ts";
import { writeErrorLine } from "../shared/output.ts";
import {
    authorizeWorkspace,
    PlaytestMcpAuthorizationError,
    playtestMcpErrorDetails,
    type PlaytestMcpSession,
    PlaytestSessionContextError
} from "./run-control.ts";

const WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;
const ENTITY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SHA_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;
const DATE_PATTERN = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/u;
const MAX_HUMAN_IMPORT_BODY_BYTES = 12_000_000;

const versionedBuildSchema = z.strictObject({
    id: z.string().min(40).max(64).regex(SHA_PATTERN),
    version: z.union([z.string().min(1).max(128), z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)]),
    contentHash: z.string().regex(SHA256_PATTERN).optional()
});
const preferenceBuildSchema = z.strictObject({
    id: z.string().min(40).max(64).regex(SHA_PATTERN),
    version: z.union([z.string().min(1).max(128), z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)]),
    contentHash: z.string().regex(SHA256_PATTERN)
});
const humanPreferencePlanSchema = z.strictObject({
    analysisPlanRef: z.string().min(1).max(256),
    questionVersion: z.string().min(1).max(128),
    questionHash: z.string().regex(SHA256_PATTERN),
    buildA: preferenceBuildSchema,
    buildB: preferenceBuildSchema,
    maximumExclusionRate: z
        .number()
        .min(0)
        .refine((value) => value < 1),
    practicalMargin: z
        .number()
        .min(0)
        .refine((value) => value < 0.5),
    minimumIndependentParticipants: z.number().int().min(1).max(1_000_000),
    interval: z.strictObject({
        method: z.string().min(1).max(128),
        libraryVersion: z.string().min(1).max(128),
        confidenceLevel: z.number().refine((value) => value > 0 && value < 1),
        resamples: z.number().int().min(1).nullable(),
        seed: z.string().min(1).nullable()
    })
});

const studyRegistrationSchema = z
    .strictObject({
        schema: z.literal(PLAYTESTS_HUMAN_STUDY_SCHEMA),
        studyId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN),
        version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
        benchmarkId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN),
        allowedBuilds: z.array(versionedBuildSchema).min(1).max(16),
        preferencePlan: humanPreferencePlanSchema.optional(),
        pxiItemConstructMappingHash: z.string().regex(SHA256_PATTERN).nullable(),
        instrument: z.enum([...PLAYTESTS_HUMAN_INSTRUMENTS]),
        instrumentVersion: z.string().min(1).max(128),
        instrumentHash: z.string().regex(SHA256_PATTERN),
        consentVersion: z.string().min(1).max(128),
        consentScope: z.string().min(1).max(256),
        responseWindowMs: z.number().int().min(1).max(31_536_000_000),
        minimumExposureMs: z.number().int().min(0).max(31_536_000_000),
        orderDesign: z.enum(["A/B", "AB/BA", "single-build"]),
        independentUnit: z.enum(["participant", "participant-pair"]),
        missingItemPolicy: z.enum(["null-construct", "item-wise"]),
        invitedCount: z.number().int().min(0).max(1_000_000),
        eligibleCount: z.number().int().min(0).max(1_000_000),
        respondedCount: z.number().int().min(0).max(1_000_000),
        withdrawnCount: z.number().int().min(0).max(1_000_000),
        createdAt: z.string().regex(DATE_PATTERN)
    })
    .superRefine((study, context) => {
        if (study.eligibleCount > study.invitedCount || study.respondedCount > study.eligibleCount || study.withdrawnCount > study.invitedCount) {
            context.addIssue({ code: "custom", message: "Human-study counts are inconsistent." });
        }
        if ((study.instrument === "PXI") !== (study.pxiItemConstructMappingHash !== null)) {
            context.addIssue({ code: "custom", message: "Full-PXI studies require an approved mapping hash." });
        }
    });

const exportItemSchema = z.strictObject({
    itemId: z.string().min(1).max(128),
    valueColumn: z.string().min(1).max(256),
    missingReasonColumn: z.string().min(1).max(256).optional()
});
const constructMappingItemSchema = z.strictObject({
    itemId: z.string().min(1).max(128),
    constructId: z.string().min(1).max(32)
});
const pxiItemConstructMappingSchema = z
    .strictObject({
        instrumentHash: z.string().regex(SHA256_PATTERN),
        items: z.array(constructMappingItemSchema).max(256)
    })
    .optional();
const columnNameSchema = z.string().min(1).max(256);
const sharedManifestColumns = {
    studyIdColumn: columnNameSchema,
    responseIdColumn: columnNameSchema,
    revisionColumn: columnNameSchema,
    supersedesColumn: columnNameSchema,
    participantIdColumn: columnNameSchema,
    consentVersionColumn: columnNameSchema,
    consentScopeColumn: columnNameSchema,
    workspaceIdColumn: columnNameSchema,
    orderColumn: columnNameSchema,
    submittedAtColumn: columnNameSchema
};
const exportManifestSchema = z.strictObject({
    ...sharedManifestColumns,
    instrumentColumn: columnNameSchema,
    instrumentVersionColumn: columnNameSchema,
    instrumentHashColumn: columnNameSchema,
    buildIdColumn: columnNameSchema,
    buildVersionColumn: columnNameSchema,
    buildHashColumn: columnNameSchema,
    episodeIdColumn: columnNameSchema,
    exposureStartedAtColumn: columnNameSchema,
    exposureEndedAtColumn: columnNameSchema,
    completionStatusColumn: columnNameSchema,
    nativeScale: z
        .strictObject({
            minimum: z.number(),
            maximum: z.number(),
            unit: z.string().min(1).max(128)
        })
        .optional(),
    pxiItemConstructMapping: pxiItemConstructMappingSchema,
    items: z.array(exportItemSchema).min(1).max(256)
});
const importBodySchema = z.strictObject({
    format: z.enum(["csv", "json"]),
    manifest: exportManifestSchema,
    exportText: z.string().max(2_000_000)
});
const preferenceExportManifestSchema = z.strictObject({
    ...sharedManifestColumns,
    episodeAColumn: columnNameSchema,
    exposureAStartedAtColumn: columnNameSchema,
    exposureAEndedAtColumn: columnNameSchema,
    episodeBColumn: columnNameSchema,
    exposureBStartedAtColumn: columnNameSchema,
    exposureBEndedAtColumn: columnNameSchema,
    answerColumn: columnNameSchema
});
const preferenceImportBodySchema = z.strictObject({
    format: z.enum(["csv", "json"]),
    manifest: preferenceExportManifestSchema,
    exportText: z.string().max(2_000_000)
});
const consentInputSchema = z.strictObject({
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    studyId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN),
    participantId: z.string().min(1).max(256),
    consentVersion: z.string().min(1).max(128),
    consentScope: z.string().min(1).max(256)
});
const withdrawalInputSchema = z.strictObject({
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    studyId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN),
    participantId: z.string().min(1).max(256)
});
const workspaceStudySchema = z.strictObject({
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    studyId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN)
});
const quarantineResolutionInputSchema = z.strictObject({
    ...workspaceStudySchema.shape,
    responseIdToKeep: z.string().min(1).max(256)
});
const humanValidationInputSchema = z
    .strictObject({
        ...workspaceStudySchema.shape,
        buildSha: z.string().regex(SHA_PATTERN),
        aBuildSha: z.string().regex(SHA_PATTERN).optional(),
        bBuildSha: z.string().regex(SHA_PATTERN).optional()
    })
    .superRefine(({ aBuildSha, bBuildSha }, context) => {
        if ((aBuildSha === undefined) !== (bBuildSha === undefined)) {
            context.addIssue({ code: "custom", message: "Both paired build IDs must be provided together." });
        }
    });
const quarantineResolutionOutputSchema = z.strictObject({
    schema: z.literal("autodev-control-playtesting-human-quarantine-resolution-v1"),
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    studyId: z.string().min(1).max(128).regex(ENTITY_ID_PATTERN),
    resolved: z.literal(true)
});

export type PlaytestingHumanStudyRepository = Pick<
    PlaytestRepository,
    "getLatestHumanStudy" | "getLatestBenchmark" | "listExperiments" | "getEpisodesByIds" | "insertHumanStudy"
>;

export interface PlaytestingHumanStudyOperationOptions {
    readonly sessionProvider: {
        current(request?: Request, workspaceId?: string): Promise<PlaytestMcpSession> | PlaytestMcpSession;
    };
    readonly repository?: PlaytestingHumanStudyRepository;
    readonly responses?: RestrictedHumanResponseRepository;
    readonly preferenceStatistics?: Pick<RuntimePlaytestStatAnalysis, "exactBinomialProportionInterval">;
    readonly workspaceApprovals?: WorkspacePlaytestApprovalRepository;
    readonly readWorkspaceCatalog?: () => ReturnType<ConfigRepository["readWorkspaceCatalog"]>;
    readonly repositoryRoot?: string;
}

type OperationError = (input: { readonly code: string; readonly message: string; readonly retryable?: boolean }) => never;
type HumanStudyAuditInput = {
    readonly workspaceId?: string;
    readonly study?: {
        readonly workspaceId?: string;
        readonly studyId?: string;
        readonly benchmarkId?: string;
        readonly instrument?: string;
        readonly version?: number;
    };
    readonly studyId?: string;
    readonly participantId?: string;
};
type HumanStudyAuditOutput = Readonly<Record<string, unknown>> | undefined;

const PLAYTEST_READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false } as const;
const PLAYTEST_MUTATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false } as const;

const HUMAN_STUDY_HTTP_ERROR_STATUSES: Readonly<Record<string, number>> = {
    autodev_control_playtesting_operator_required: 403,
    autodev_control_playtesting_workspace_catalog_unavailable: 503,
    autodev_control_playtesting_workspace_not_found: 404,
    autodev_control_playtesting_workspace_disabled: 403,
    autodev_control_playtesting_human_study_not_approved: 403,
    autodev_control_playtesting_human_study_approval_unavailable: 503,
    autodev_control_playtesting_human_study_not_found: 404,
    autodev_control_playtesting_human_benchmark_missing: 400,
    autodev_control_playtesting_invalid_study_builds: 400,
    autodev_control_playtesting_human_study_immutable: 409,
    autodev_control_playtesting_preference_plan_missing: 409,
    autodev_control_playtesting_invalid_human_build: 400,
    autodev_control_playtesting_invalid_human_pair: 400,
    autodev_control_playtesting_human_source_unavailable: 503,
    autodev_control_playtesting_human_invalid_request: 400,
    autodev_control_playtesting_human_internal_error: 500,
    playtest_forbidden: 403,
    playtest_data_source_unavailable: 503,
    playtest_invalid_request: 400
};

const WRITE_ACTIONS = {
    register: "register_human_study",
    consent: "record_human_consent",
    import: "import_human_responses",
    preferenceImport: "import_human_preference_responses",
    withdrawal: "withdraw_human_participant",
    quarantine: "resolve_human_quarantine",
    preferenceQuarantine: "resolve_human_preference_quarantine"
} as const;

function repositoryFor(options: PlaytestingHumanStudyOperationOptions): PlaytestingHumanStudyRepository {
    return options.repository ?? new PlaytestRepository();
}

function responsesFor(options: PlaytestingHumanStudyOperationOptions): RestrictedHumanResponseRepository {
    return options.responses ?? getDefaultRestrictedHumanResponseRepository();
}

function approvalsFor(options: PlaytestingHumanStudyOperationOptions): WorkspacePlaytestApprovalRepository {
    return options.workspaceApprovals ?? new WorkspacePlaytestApprovalRepository();
}

function catalogFor(options: PlaytestingHumanStudyOperationOptions) {
    return (options.readWorkspaceCatalog ?? (() => new ConfigRepository(options.repositoryRoot).readWorkspaceCatalog()))();
}

async function episodesByIds(
    repository: PlaytestingHumanStudyRepository,
    workspaceId: string,
    episodeIds: readonly string[]
): Promise<ReadonlyMap<string, PlaytestEpisode>> {
    const batches = Array.from({ length: Math.ceil(episodeIds.length / 200) }, (_, index) => episodeIds.slice(index * 200, (index + 1) * 200));
    const pages = await mapConcurrentOrdered(batches, 4, (ids) => repository.getEpisodesByIds(workspaceId, ids));
    return new Map(pages.flat().map((episode) => [episode.episodeId, episode]));
}

function fail(status: number, code: string, message: string): never {
    throw new PlaytestSessionContextError(status, code, message);
}

function assertOperator(session: PlaytestMcpSession): void {
    if (session.role !== "operator") {
        fail(403, "autodev_control_playtesting_operator_required", "Human-study management requires an authorized operator.");
    }
}

function authorizeHumanWorkspace(
    workspaceId: string,
    session: PlaytestMcpSession,
    options: PlaytestingHumanStudyOperationOptions,
    requiresEnabled: boolean
): string {
    const authorizedWorkspaceId = authorizeWorkspace(workspaceId, session);
    let catalog: ReturnType<ConfigRepository["readWorkspaceCatalog"]>;
    try {
        catalog = catalogFor(options);
    } catch {
        fail(503, "autodev_control_playtesting_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    if (catalog.status !== "valid") {
        fail(503, "autodev_control_playtesting_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === authorizedWorkspaceId);
    if (!workspace) {
        fail(404, "autodev_control_playtesting_workspace_not_found", "The requested workspace is not registered.");
    }
    if (requiresEnabled && !workspace.enabled) {
        fail(403, "autodev_control_playtesting_workspace_disabled", "The workspace is disabled for Playtesting operations.");
    }
    return authorizedWorkspaceId;
}

function assertHumanStudyApproval(workspaceId: string, options: PlaytestingHumanStudyOperationOptions): void {
    try {
        const approval = approvalsFor(options).read(workspaceId);
        if (!approval || approval.revokedAt !== null || !approval.humanStudyAllowed) {
            fail(403, "autodev_control_playtesting_human_study_not_approved", "The workspace has no active human-study approval.");
        }
    } catch (error) {
        if (error instanceof PlaytestSessionContextError) throw error;
        fail(503, "autodev_control_playtesting_human_study_approval_unavailable", "Human-study approval state is unavailable.");
    }
}

async function studyFor(workspaceId: string, studyId: string, options: PlaytestingHumanStudyOperationOptions): Promise<HumanPlaytestStudy> {
    const study = await repositoryFor(options).getLatestHumanStudy(workspaceId, studyId);
    if (!study || study.workspaceId !== workspaceId || !study.approved) {
        fail(404, "autodev_control_playtesting_human_study_not_found", "The approved human study was not found in this workspace.");
    }
    return study;
}

function acceptedExperimentBuildIds(rows: readonly PlaytestExperiment[]): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const experiment of rows) {
        if (!["approved", "completed", "analyzed", "owner-decided"].includes(experiment.state)) continue;
        ids.add(experiment.baseline.id);
        ids.add(experiment.treatment.id);
    }
    return ids;
}

function isSameStudy(left: HumanPlaytestStudy, right: HumanPlaytestStudy): boolean {
    const stable = (study: HumanPlaytestStudy) =>
        JSON.stringify(
            Object.keys(study)
                .sort(compareStrings)
                .map((key) => [key, study[key as keyof HumanPlaytestStudy]])
        );
    return stable(left) === stable(right);
}

function validatorsForImport(
    study: HumanPlaytestStudy,
    options: PlaytestingHumanStudyOperationOptions,
    episodes: ReadonlyMap<string, PlaytestEpisode>
): HumanStudyImportValidators {
    const allowedBuilds = new Set(study.allowedBuilds.map((build) => JSON.stringify([build.id, String(build.version), build.contentHash ?? null])));
    return {
        isApprovedStudy: (candidate) => candidate.approved && isSameStudy(candidate, study),
        isWorkspaceAllowed: (_candidate, workspaceId) => workspaceId === study.workspaceId,
        isBuildAllowed: (_candidate, build) => allowedBuilds.has(JSON.stringify([build.id, String(build.version), build.contentHash ?? null])),
        isTrustedInstrumentVersion: (_candidate, instrument, version, hash) =>
            instrument === study.instrument && version === study.instrumentVersion && hash === study.instrumentHash,
        isTrustedPxiItemConstructMapping: (_candidate, mapping) =>
            study.pxiItemConstructMappingHash === hashHumanStudyPxiItemConstructMapping(mapping),
        isValidEpisodeLink: (_candidate, episodeId, build) => {
            const episode = episodes.get(episodeId);
            return !!episode && episode.identity.workspaceId === study.workspaceId && episode.identity.buildSha === build.id;
        },
        isConsentValid: (_candidate, participantId, version, scope) => {
            const consent = responsesFor(options).getConsent(study.studyId, participantId);
            return consent?.consentVersion === version && consent.consentScope === scope;
        },
        isParticipantWithdrawn: (_candidate, participantId) => responsesFor(options).isParticipantWithdrawn(study.studyId, participantId),
        isExposureSufficient: (_candidate, startedAt, endedAt) => {
            const start = Date.parse(startedAt);
            const end = Date.parse(endedAt);
            return Number.isFinite(start) && Number.isFinite(end) && end - start >= study.minimumExposureMs;
        },
        isWithinResponseWindow: (_candidate, endedAt, submittedAt) => {
            const end = Date.parse(endedAt);
            const submitted = Date.parse(submittedAt);
            return Number.isFinite(end) && Number.isFinite(submitted) && submitted >= end && submitted - end <= study.responseWindowMs;
        }
    };
}

function validatorsForPreferenceImport(
    study: HumanPlaytestStudy,
    options: PlaytestingHumanStudyOperationOptions,
    episodes: ReadonlyMap<string, PlaytestEpisode>
): HumanStudyPreferenceImportValidators {
    const base = validatorsForImport(study, options, episodes);
    return {
        ...base,
        isTrustedPreferenceQuestion: (candidate, plan) =>
            candidate.preferencePlan !== undefined &&
            JSON.stringify(candidate.preferencePlan) === JSON.stringify(plan) &&
            plan.questionHash === candidate.preferencePlan.questionHash &&
            plan.questionVersion === candidate.preferencePlan.questionVersion,
        isPreferencePairComplete: (candidate, _participantId, plan, exposures) => {
            const episodeA = episodes.get(exposures.episodeA);
            const episodeB = episodes.get(exposures.episodeB);
            return (
                candidate.preferencePlan !== undefined &&
                JSON.stringify(candidate.preferencePlan) === JSON.stringify(plan) &&
                episodeA?.status === "completed" &&
                episodeA.identity.workspaceId === candidate.workspaceId &&
                episodeA.identity.buildSha === plan.buildA.id &&
                episodeB?.status === "completed" &&
                episodeB.identity.workspaceId === candidate.workspaceId &&
                episodeB.identity.buildSha === plan.buildB.id
            );
        }
    };
}

async function preferenceSensitivityForApi(
    study: HumanPlaytestStudy,
    summary: RestrictedHumanPreferenceSummary | null,
    options: PlaytestingHumanStudyOperationOptions
): Promise<ControlApiPlaytestingHumanValidationResponse["preference"]> {
    if (summary === null) return null;
    const plan = study.preferencePlan;
    if (!plan) throw new TypeError("Preference summary has no approved study plan.");
    const reasons: string[] = [];
    let interval = null;
    if (summary.counts === null) {
        reasons.push("small-cell-suppressed");
    } else {
        const decisive = summary.counts.preferA + summary.counts.preferB;
        const isSupportedPlan =
            plan.interval.method === "scipy-binomial-exact" &&
            plan.interval.libraryVersion === EXPECTED_LOCK_TAG &&
            plan.interval.resamples === null &&
            plan.interval.seed === null;
        if (!isSupportedPlan) {
            reasons.push("unsupported-preference-interval-plan");
        } else if (decisive > 0) {
            try {
                const statistics = options.preferenceStatistics ?? new RuntimePlaytestStatAnalysis();
                interval = await statistics.exactBinomialProportionInterval({
                    successes: summary.counts.preferB,
                    trials: decisive,
                    confidenceLevel: plan.interval.confidenceLevel
                });
            } catch {
                reasons.push("external-preference-interval-unavailable");
            }
        }
    }
    const classification =
        summary.counts === null
            ? null
            : classifyPlaytestPreferenceSensitivity({
                  counts: summary.counts,
                  study,
                  interval
              });
    if (classification?.reasons.length) reasons.push(...classification.reasons);
    return {
        analysisPlanRef: plan.analysisPlanRef,
        suppressionState: summary.suppressionState,
        incompleteExposurePairs: summary.incompleteExposurePairs,
        counts: summary.counts,
        interval,
        decision: classification?.decision ?? "inconclusive",
        reasons: [...new Set(reasons)]
    };
}

function auditWorkspace(input: HumanStudyAuditInput | undefined): string | undefined {
    return input?.workspaceId ?? input?.study?.workspaceId;
}

function humanStudyAuditInput(value: unknown): HumanStudyAuditInput | undefined {
    return typeof value === "object" && value !== null ? (value as HumanStudyAuditInput) : undefined;
}

function humanStudyResource(input: HumanStudyAuditInput | undefined): string {
    const workspaceId = auditWorkspace(input);
    return workspaceId ? `/control/playtesting/human-studies/${workspaceId}` : "/control/playtesting/human-studies";
}

function humanStudyAuditPolicy(
    action: string,
    changes: (input: HumanStudyAuditInput | undefined, output?: HumanStudyAuditOutput) => Record<string, unknown> | null
) {
    return {
        action,
        resource: (input: unknown) => humanStudyResource(humanStudyAuditInput(input)),
        workspaceId: (input: unknown) => auditWorkspace(humanStudyAuditInput(input)),
        changes: (input: unknown, output?: unknown) => changes(humanStudyAuditInput(input), output as HumanStudyAuditOutput),
        recordsOutcome: (status: number, errorCode: string | undefined) =>
            status < 300 ||
            errorCode === "autodev_control_playtesting_human_source_unavailable" ||
            errorCode === "autodev_control_playtesting_human_invalid_request" ||
            errorCode === "autodev_control_playtesting_human_internal_error",
        failureReason: (_status: number, errorCode: string | undefined) => {
            if (errorCode === "autodev_control_playtesting_human_source_unavailable") return "source_unavailable";
            if (errorCode === "autodev_control_playtesting_human_invalid_request") return "invalid_request";
            if (errorCode === "autodev_control_playtesting_human_internal_error") return "internal_error";
            return null;
        }
    } as const;
}

function humanOperationErrorDetails(error: unknown) {
    if (error instanceof RestrictedHumanStudyNotRegisteredError) {
        return {
            code: "autodev_control_playtesting_human_study_not_found",
            category: "not_found",
            retryable: false,
            message: "The approved human study was not found."
        };
    }
    if (error instanceof RestrictedHumanStudyStorageError || error instanceof PlaytestSourceUnavailableError) {
        return {
            code: "autodev_control_playtesting_human_source_unavailable",
            category: "unavailable",
            retryable: true,
            message: "Restricted human-study storage or Playtest Data is unavailable."
        };
    }
    if (error instanceof TypeError || error instanceof RangeError) {
        return {
            code: "autodev_control_playtesting_human_invalid_request",
            category: "validation",
            retryable: false,
            message: "The human-study operation was rejected by its consent, instrument, build, or episode-link contract."
        };
    }
    if (error instanceof PlaytestMcpAuthorizationError) return playtestMcpErrorDetails(error);
    if (error instanceof PlaytestSessionContextError) return playtestMcpErrorDetails(error);
    return {
        code: "autodev_control_playtesting_human_internal_error",
        category: "internal",
        retryable: false,
        message: "The human-study operation failed."
    };
}

async function safelyHumanStudy<T>(errorHandler: OperationError, operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        const safeError = humanOperationErrorDetails(error);
        if (safeError.code === "autodev_control_playtesting_human_internal_error") {
            writeErrorLine("playtest-human-studies: internal operation failure.");
        }
        return errorHandler({
            code: safeError.code,
            message: JSON.stringify({ error: safeError }),
            retryable: safeError.retryable
        });
    }
}

export function registerPlaytestingHumanStudyOperations(cli: ReturnType<typeof Cli.create>, options: PlaytestingHumanStudyOperationOptions): void {
    cli.command("registerHumanStudy", {
        description: "Register an immutable human-study manifest for a workspace with active human-study approval.",
        options: registerAutoDevelopmentOperationPolicy(z.strictObject({ study: studyRegistrationSchema }), {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
            audit: humanStudyAuditPolicy(WRITE_ACTIONS.register, (input) =>
                input?.study
                    ? {
                          studyId: input.study.studyId ?? null,
                          benchmarkId: input.study.benchmarkId ?? null,
                          instrument: input.study.instrument ?? null,
                          version: input.study.version ?? null
                      }
                    : null
            )
        }),
        mcp: { name: "playtest.registerHumanStudy", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingHumanStudyRegistrationResponseSchema,
        run: ({ options: { study: input }, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, true);
                assertHumanStudyApproval(workspaceId, options);
                const repository = repositoryFor(options);
                const benchmark = await repository.getLatestBenchmark(workspaceId, input.benchmarkId);
                if (!benchmark) {
                    fail(400, "autodev_control_playtesting_human_benchmark_missing", "The approved benchmark for this human study does not exist.");
                }
                const experimentPage = await repository.listExperiments({ workspaceId, benchmarkId: input.benchmarkId }, { limit: 500 });
                const permittedBuilds = new Set([benchmark.referenceBuildSha, ...acceptedExperimentBuildIds(experimentPage.rows)]);
                if (
                    input.allowedBuilds.every((build) => build.id !== benchmark.referenceBuildSha) ||
                    input.allowedBuilds.some((build) => !permittedBuilds.has(build.id)) ||
                    (input.orderDesign === "single-build" && input.allowedBuilds.length !== 1) ||
                    (input.orderDesign !== "single-build" && input.allowedBuilds.length !== 2)
                ) {
                    fail(
                        400,
                        "autodev_control_playtesting_invalid_study_builds",
                        "Study builds must be the benchmark reference and, for paired designs, one approved experiment treatment."
                    );
                }
                const { preferencePlan, ...studyInput } = input;
                const study: HumanPlaytestStudy = {
                    ...studyInput,
                    allowedBuilds: input.allowedBuilds.map(({ id, version, contentHash }) => ({
                        id,
                        version,
                        ...(contentHash !== undefined && { contentHash })
                    })),
                    ...(preferencePlan !== undefined && {
                        preferencePlan: {
                            ...preferencePlan,
                            buildA: {
                                id: preferencePlan.buildA.id,
                                version: preferencePlan.buildA.version,
                                ...(preferencePlan.buildA.contentHash !== undefined && { contentHash: preferencePlan.buildA.contentHash })
                            },
                            buildB: {
                                id: preferencePlan.buildB.id,
                                version: preferencePlan.buildB.version,
                                ...(preferencePlan.buildB.contentHash !== undefined && { contentHash: preferencePlan.buildB.contentHash })
                            }
                        }
                    }),
                    approved: true,
                    approvedBy: session.actor
                };
                const prior = await repository.getLatestHumanStudy(study.workspaceId, study.studyId);
                if (prior && !isSameStudy(prior, study)) {
                    fail(
                        409,
                        "autodev_control_playtesting_human_study_immutable",
                        "Study metadata is immutable; register a new studyId for changed consent, instrument, or build scope."
                    );
                }
                responsesFor(options).registerStudy(study);
                if (!prior) await repository.insertHumanStudy(study);
                const body: ControlApiPlaytestingHumanStudyRegistrationResponse = {
                    schema: "autodev-control-playtesting-human-study-registration-v1",
                    workspaceId: study.workspaceId,
                    studyId: study.studyId,
                    benchmarkId: study.benchmarkId,
                    approved: true,
                    idempotent: prior !== null
                };
                return controlApiPlaytestingHumanStudyRegistrationResponseSchema.parse(body);
            })
    });

    cli.command("recordHumanConsent", {
        description: "Record a participant's consent for an approved human study.",
        options: registerAutoDevelopmentOperationPolicy(consentInputSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
            audit: humanStudyAuditPolicy(WRITE_ACTIONS.consent, (input) => (input ? { studyId: input.studyId ?? null } : null))
        }),
        mcp: { name: "playtest.recordHumanConsent", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingHumanConsentResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, true);
                assertHumanStudyApproval(workspaceId, options);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                responseStore.recordConsent(input.studyId, input.participantId, input.consentVersion, input.consentScope);
                const body: ControlApiPlaytestingHumanConsentResponse = {
                    schema: "autodev-control-playtesting-human-consent-v1",
                    workspaceId,
                    studyId: input.studyId,
                    recorded: true
                };
                return controlApiPlaytestingHumanConsentResponseSchema.parse(body);
            })
    });

    cli.command("importHumanResponses", {
        description: "Validate and import a consented human-study export into restricted response storage.",
        options: registerAutoDevelopmentOperationPolicy(
            z.strictObject({
                ...workspaceStudySchema.shape,
                ...importBodySchema.shape
            }),
            {
                requiredRole: "operator",
                maxRequestBodyBytes: MAX_HUMAN_IMPORT_BODY_BYTES,
                httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
                audit: humanStudyAuditPolicy(WRITE_ACTIONS.import, (input, output) =>
                    input && output
                        ? {
                              studyId: input.studyId ?? null,
                              acceptedCount: output.acceptedCount ?? null,
                              unchangedCount: output.unchangedCount ?? null,
                              rejectedCount: output.rejectedCount ?? null,
                              quarantinedCount: output.quarantinedCount ?? null
                          }
                        : null
                )
            }
        ),
        mcp: { name: "playtest.importHumanResponses", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingHumanImportResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, true);
                assertHumanStudyApproval(workspaceId, options);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                const rows = parseHumanStudyExportRows(input.exportText, input.format);
                const episodeIds = [...new Set(rows.map((row) => row[input.manifest.episodeIdColumn] ?? "").filter((id) => id.length > 0))];
                const episodes = await episodesByIds(repositoryFor(options), workspaceId, episodeIds);
                const report = responseStore.importRows(
                    input.studyId,
                    rows,
                    input.manifest as HumanStudyExportManifest,
                    validatorsForImport(study, options, episodes)
                );
                const rejectedByReason: Record<string, number> = {};
                for (const rejection of report.rejected) {
                    rejectedByReason[rejection.reason] = (rejectedByReason[rejection.reason] ?? 0) + 1;
                }
                const body: ControlApiPlaytestingHumanImportResponse = {
                    schema: "autodev-control-playtesting-human-import-v1",
                    workspaceId,
                    studyId: input.studyId,
                    revision: report.revision,
                    acceptedCount: report.acceptedCount,
                    unchangedCount: report.unchangedCount,
                    rejectedCount: report.rejected.length,
                    rejectedByReason,
                    quarantinedCount: report.quarantined.length,
                    retainedParticipants: report.retainedParticipants
                };
                return controlApiPlaytestingHumanImportResponseSchema.parse(body);
            })
    });

    cli.command("importHumanPreferenceResponses", {
        description: "Validate and import a paired-preference export for a study with a frozen preference plan.",
        options: registerAutoDevelopmentOperationPolicy(
            z.strictObject({
                ...workspaceStudySchema.shape,
                ...preferenceImportBodySchema.shape
            }),
            {
                requiredRole: "operator",
                maxRequestBodyBytes: MAX_HUMAN_IMPORT_BODY_BYTES,
                httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
                audit: humanStudyAuditPolicy(WRITE_ACTIONS.preferenceImport, (input, output) =>
                    input && output
                        ? {
                              studyId: input.studyId ?? null,
                              acceptedCount: output.acceptedCount ?? null,
                              unchangedCount: output.unchangedCount ?? null,
                              rejectedCount: output.rejectedCount ?? null,
                              quarantinedCount: output.quarantinedCount ?? null
                          }
                        : null
                )
            }
        ),
        mcp: { name: "playtest.importHumanPreferenceResponses", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingHumanImportResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, true);
                assertHumanStudyApproval(workspaceId, options);
                const study = await studyFor(workspaceId, input.studyId, options);
                if (!study.preferencePlan) {
                    fail(409, "autodev_control_playtesting_preference_plan_missing", "This approved study has no frozen paired-preference plan.");
                }
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                const rows = parseHumanStudyExportRows(input.exportText, input.format);
                const manifest = input.manifest as HumanStudyPreferenceExportManifest;
                const episodeIds = [
                    ...new Set(
                        rows.flatMap((row) => [row[manifest.episodeAColumn] ?? "", row[manifest.episodeBColumn] ?? ""]).filter((id) => id.length > 0)
                    )
                ];
                const episodes = await episodesByIds(repositoryFor(options), workspaceId, episodeIds);
                const report = responseStore.importPreferenceRows(
                    input.studyId,
                    rows,
                    manifest,
                    validatorsForPreferenceImport(study, options, episodes)
                );
                const rejectedByReason: Record<string, number> = {};
                for (const rejection of report.rejected) {
                    rejectedByReason[rejection.reason] = (rejectedByReason[rejection.reason] ?? 0) + 1;
                }
                const body: ControlApiPlaytestingHumanImportResponse = {
                    schema: "autodev-control-playtesting-human-import-v1",
                    workspaceId,
                    studyId: input.studyId,
                    revision: report.revision,
                    acceptedCount: report.acceptedCount,
                    unchangedCount: report.unchangedCount,
                    rejectedCount: report.rejected.length,
                    rejectedByReason,
                    quarantinedCount: report.quarantined.length,
                    retainedParticipants: report.retainedParticipants
                };
                return controlApiPlaytestingHumanImportResponseSchema.parse(body);
            })
    });

    cli.command("withdrawHumanParticipant", {
        description: "Withdraw a participant and apply the study's response-suppression rules.",
        options: registerAutoDevelopmentOperationPolicy(withdrawalInputSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
            audit: humanStudyAuditPolicy(WRITE_ACTIONS.withdrawal, (_input, output) =>
                output ? { studyId: output.studyId ?? null, revision: output.revision ?? null } : null
            )
        }),
        mcp: { name: "playtest.withdrawHumanParticipant", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingHumanWithdrawalResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                const report = responseStore.withdrawParticipant(input.studyId, input.participantId);
                const body: ControlApiPlaytestingHumanWithdrawalResponse = {
                    schema: "autodev-control-playtesting-human-withdrawal-v1",
                    workspaceId,
                    studyId: input.studyId,
                    revision: report.revision,
                    retainedParticipants: report.retainedParticipants
                };
                return controlApiPlaytestingHumanWithdrawalResponseSchema.parse(body);
            })
    });

    cli.command("humanValidationSummary", {
        description: "Read suppression-aware human validation aggregates for an approved study and build.",
        options: registerAutoDevelopmentOperationPolicy(humanValidationInputSchema, {
            readOnly: true,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.humanValidationSummary", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingHumanValidationResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                if (study.allowedBuilds.every((build) => build.id !== input.buildSha)) {
                    fail(400, "autodev_control_playtesting_invalid_human_build", "The requested build is not part of the approved human study.");
                }
                if (
                    input.aBuildSha !== undefined &&
                    input.bBuildSha !== undefined &&
                    (study.allowedBuilds.every((build) => build.id !== input.aBuildSha) ||
                        study.allowedBuilds.every((build) => build.id !== input.bBuildSha))
                ) {
                    fail(400, "autodev_control_playtesting_invalid_human_pair", "The paired-build request is invalid.");
                }
                const pairedArmBuildIds =
                    input.aBuildSha === undefined || input.bBuildSha === undefined ? undefined : { a: input.aBuildSha, b: input.bBuildSha };
                const responseStore = responsesFor(options);
                const summary = responseStore.getHumanValidationSummary(input.studyId, input.buildSha, {
                    ...(pairedArmBuildIds && { pairedArmBuildIds })
                });
                const preference = await preferenceSensitivityForApi(study, responseStore.getHumanPreferenceSummary(input.studyId), options);
                const pairedDifferences = pairedArmBuildIds ? responseStore.getPairedDifferenceSummaries(input.studyId, pairedArmBuildIds) : [];
                const body: ControlApiPlaytestingHumanValidationResponse = {
                    schema: "autodev-control-playtesting-human-validation-v1",
                    workspaceId,
                    studyId: input.studyId,
                    buildSha: input.buildSha,
                    preference,
                    summary: summary
                        ? {
                              revision: summary.revision,
                              benchmarkId: summary.benchmarkId,
                              instrument: summary.instrument,
                              measurementVersion: summary.measurementVersion,
                              suppressionState: summary.suppressionState,
                              retainedParticipants: summary.retainedParticipants,
                              items: summary.items,
                              constructs: summary.constructs,
                              pairedDifferences
                          }
                        : null
                };
                return controlApiPlaytestingHumanValidationResponseSchema.parse(body);
            })
    });

    cli.command("listHumanQuarantines", {
        description: "List unresolved instrument-response quarantine groups for an approved study.",
        options: registerAutoDevelopmentOperationPolicy(workspaceStudySchema, {
            requiredRole: "operator",
            readOnly: true,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.listHumanQuarantines", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingHumanQuarantinesResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                const body: ControlApiPlaytestingHumanQuarantinesResponse = {
                    schema: "autodev-control-playtesting-human-quarantines-v1",
                    workspaceId,
                    studyId: input.studyId,
                    quarantines: responseStore.listQuarantine(input.studyId).map((entry) => ({
                        responseIds: entry.responseIds,
                        instrument: entry.instrument,
                        reason: entry.reason
                    })),
                    preferenceQuarantines: []
                };
                return controlApiPlaytestingHumanQuarantinesResponseSchema.parse(body);
            })
    });

    cli.command("listHumanPreferenceQuarantines", {
        description: "List unresolved paired-preference quarantine groups for an approved study.",
        options: registerAutoDevelopmentOperationPolicy(workspaceStudySchema, {
            requiredRole: "operator",
            readOnly: true,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.listHumanPreferenceQuarantines", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingHumanQuarantinesResponseSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                const body: ControlApiPlaytestingHumanQuarantinesResponse = {
                    schema: "autodev-control-playtesting-human-quarantines-v1",
                    workspaceId,
                    studyId: input.studyId,
                    quarantines: [],
                    preferenceQuarantines: responseStore.listPreferenceQuarantines(input.studyId).map((entry) => ({
                        responseIds: entry.responseIds,
                        buildAId: entry.buildAId,
                        buildBId: entry.buildBId,
                        reason: entry.reason
                    }))
                };
                return controlApiPlaytestingHumanQuarantinesResponseSchema.parse(body);
            })
    });

    cli.command("resolveHumanQuarantine", {
        description: "Resolve one duplicate instrument-response quarantine group.",
        options: registerAutoDevelopmentOperationPolicy(quarantineResolutionInputSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
            audit: humanStudyAuditPolicy(WRITE_ACTIONS.quarantine, (input) => (input ? { studyId: input.studyId ?? null } : null))
        }),
        mcp: { name: "playtest.resolveHumanQuarantine", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: quarantineResolutionOutputSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                responseStore.resolveQuarantine(input.studyId, input.responseIdToKeep);
                return quarantineResolutionOutputSchema.parse({
                    schema: "autodev-control-playtesting-human-quarantine-resolution-v1",
                    workspaceId,
                    studyId: input.studyId,
                    resolved: true
                });
            })
    });

    cli.command("resolveHumanPreferenceQuarantine", {
        description: "Resolve one duplicate paired-preference quarantine group.",
        options: registerAutoDevelopmentOperationPolicy(quarantineResolutionInputSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: HUMAN_STUDY_HTTP_ERROR_STATUSES,
            audit: humanStudyAuditPolicy(WRITE_ACTIONS.preferenceQuarantine, (input) => (input ? { studyId: input.studyId ?? null } : null))
        }),
        mcp: { name: "playtest.resolveHumanPreferenceQuarantine", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: quarantineResolutionOutputSchema,
        run: ({ options: input, error, request }) =>
            safelyHumanStudy(error, async () => {
                const session = await options.sessionProvider.current(request, input.workspaceId);
                assertOperator(session);
                const workspaceId = authorizeHumanWorkspace(input.workspaceId, session, options, false);
                const study = await studyFor(workspaceId, input.studyId, options);
                const responseStore = responsesFor(options);
                responseStore.registerStudy(study);
                responseStore.resolvePreferenceQuarantine(input.studyId, input.responseIdToKeep);
                return quarantineResolutionOutputSchema.parse({
                    schema: "autodev-control-playtesting-human-quarantine-resolution-v1",
                    workspaceId,
                    studyId: input.studyId,
                    resolved: true
                });
            })
    });
}
