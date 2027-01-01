/**
Canonical file-change and commit attribution contracts.

Owns the durable, bounded, privacy-filtered event schema written at
authenticated execution boundaries and the scoped report shape shared by
`@simulatorlife/autodev-data`, `@simulatorlife/autodev-runtime`, and
`@simulatorlife/autodev-console`.

Never carries file contents, patches, secrets, or raw command payloads.
Repository-relative file identifiers and commit SHAs appear only in permitted
bounded event/detail reads, never as metric dimensions.
*/

import { z } from "zod";

import { hasControlCharacters } from "../shared/text-guards.ts";

export const CHANGE_ATTRIBUTION_EVENT_SCHEMA = "autodev-change-attribution-v1" as const;
export const CHANGE_ATTRIBUTION_REPORT_SCHEMA = "autodev-change-attribution-report-v1" as const;
export const CHANGE_ATTRIBUTION_PAGE_DEFAULT = 50;
export const CHANGE_ATTRIBUTION_PAGE_LIMIT = 200;
export const MAX_COMMIT_FILES_PER_RECORD = 100;
export const MAX_REPO_RELATIVE_PATH_LENGTH = 512;

export const FILE_MUTATION_OPERATIONS = ["created", "modified", "deleted", "renamed", "copied", "directory_created"] as const;
export type FileMutationOperation = (typeof FILE_MUTATION_OPERATIONS)[number];

export const COMMIT_FILE_STATUSES = ["added", "modified", "deleted", "renamed"] as const;
export type CommitFileStatus = (typeof COMMIT_FILE_STATUSES)[number];

export const LINE_MEASUREMENT_STATUSES = ["measured", "binary", "unavailable"] as const;
export type LineMeasurementStatus = (typeof LINE_MEASUREMENT_STATUSES)[number];

export const AGGREGATE_LINE_MEASUREMENT_STATUSES = ["complete", "partial", "unavailable", "none"] as const;
export type AggregateLineMeasurementStatus = (typeof AGGREGATE_LINE_MEASUREMENT_STATUSES)[number];

export const CHANGE_CAPTURE_SOURCES = ["mcp_filesystem", "mcp_commands"] as const;
export type ChangeCaptureSource = (typeof CHANGE_CAPTURE_SOURCES)[number];

/**
Coverage of the scoped attribution report. A readable ledger is still partial
when capture paths are known to be missing or its bounded read dropped records.
*/
export const CHANGE_ATTRIBUTION_COVERAGE_STATUSES = ["observed", "partial", "unavailable"] as const;
export type ChangeAttributionCoverageStatus = (typeof CHANGE_ATTRIBUTION_COVERAGE_STATUSES)[number];

export const CHANGE_ATTRIBUTION_SCOPE_RELATIONS = ["direct", "delegated"] as const;
export type ChangeAttributionScopeRelation = (typeof CHANGE_ATTRIBUTION_SCOPE_RELATIONS)[number];

/**
Canonical producer-verified capture surfaces shared by runtime capture and
data diagnostics readers. Only operations with per-operation proof belong here.
*/
export const CHANGE_ATTRIBUTION_CAPTURED_PATHS = [
    "mcp_filesystem (write_file, edit_file, append_file, create_directory, move_file, copy_file)",
    "mcp_commands (git_commit)"
] as const;

/**
Canonical capture gaps where the runtime refuses to fabricate or infer
authorship without per-operation object or file proof.
*/
export const CHANGE_ATTRIBUTION_KNOWN_GAPS = [
    "direct_shell_outside_mcp_gateway",
    "workspace_mutation_commands_without_file_proof",
    "cross_process_mutation_overlap_without_operation_proof",
    "git_commit_output_without_object_proof"
] as const;

export type ChangeAttributionKnownGap = (typeof CHANGE_ATTRIBUTION_KNOWN_GAPS)[number];

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const LEADING_DOT_SEGMENT_PATTERN = /^\.\//u;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:\//u;
const DIGEST_PATTERN = /^[0-9a-f]{16,64}$/u;
/**
Normalize and validate a repository-relative POSIX path for bounded private
evidence storage. Rejects absolute paths, parent traversal, control characters,
and oversized paths.
*/
export function safeRepositoryRelativePath(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_REPO_RELATIVE_PATH_LENGTH || hasControlCharacters(trimmed)) return null;
    const posix = trimmed.replaceAll("\\", "/").replace(LEADING_DOT_SEGMENT_PATTERN, "");
    if (posix.length === 0 || posix.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(posix)) return null;
    const segments = posix.split("/");
    const normalized: string[] = [];
    for (const segment of segments) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") return null;
        normalized.push(segment);
    }
    if (normalized.length === 0) return null;
    const result = normalized.join("/");
    return result.length <= MAX_REPO_RELATIVE_PATH_LENGTH ? result : null;
}

const safePathSchema = z
    .string()
    .refine((value) => safeRepositoryRelativePath(value) === value, "Must be a normalized repository-relative POSIX path");
const nullableSafePathSchema = safePathSchema.nullable();
const commitShaSchema = z.string().regex(COMMIT_SHA_PATTERN);
const digestSchema = z.string().regex(DIGEST_PATTERN);
const nonNegativeIntSchema = z.number().int().nonnegative();
const nullableNonNegativeIntSchema = nonNegativeIntSchema.nullable();
const nullableBoundedStringSchema = z.string().min(1).max(160).nullable();

export const commitFileChangeSchema = z
    .object({
        path: safePathSchema,
        previousPath: nullableSafePathSchema,
        status: z.enum(COMMIT_FILE_STATUSES),
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineStatus: z.enum(LINE_MEASUREMENT_STATUSES)
    })
    .strict();

export type CommitFileChange = z.infer<typeof commitFileChangeSchema>;

const attributionContextFields = {
    schema: z.literal(CHANGE_ATTRIBUTION_EVENT_SCHEMA),
    eventId: z.string().min(8).max(128),
    timestamp: z.string().datetime(),
    workspaceKey: nullableBoundedStringSchema,
    worktreeId: digestSchema,
    repositoryRootDigest: digestSchema,
    sessionId: nullableBoundedStringSchema,
    taskId: nullableBoundedStringSchema,
    parentSessionId: nullableBoundedStringSchema,
    goalId: nullableBoundedStringSchema,
    // Written only by the authenticated goal admission/settlement boundary.
    // Older diagnostic events cannot be reliably cross-deduplicated against
    // the historical goal store's unrelated progress fingerprints.
    goalProgressReceipt: z.literal(true).optional(),
    role: nullableBoundedStringSchema,
    provider: nullableBoundedStringSchema,
    model: nullableBoundedStringSchema,
    requestId: nullableBoundedStringSchema,
    clientSurface: nullableBoundedStringSchema
};

export const fileMutationAttributionRecordSchema = z
    .object({
        ...attributionContextFields,
        kind: z.literal("file_mutation"),
        source: z.enum(CHANGE_CAPTURE_SOURCES),
        tool: z.string().min(1).max(64),
        operation: z.enum(FILE_MUTATION_OPERATIONS),
        path: safePathSchema,
        previousPath: nullableSafePathSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineStatus: z.enum(LINE_MEASUREMENT_STATUSES)
    })
    .strict();

export type FileMutationAttributionRecord = z.infer<typeof fileMutationAttributionRecordSchema>;

export const commitAttributionRecordSchema = z
    .object({
        ...attributionContextFields,
        kind: z.literal("git_commit"),
        source: z.literal("mcp_commands"),
        tool: z.string().min(1).max(64),
        commitSha: commitShaSchema,
        parentSha: commitShaSchema.nullable(),
        isAmend: z.boolean(),
        filesChanged: nonNegativeIntSchema,
        filesAdded: nonNegativeIntSchema,
        filesModified: nonNegativeIntSchema,
        filesDeleted: nonNegativeIntSchema,
        filesRenamed: nonNegativeIntSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        partial: z.boolean(),
        files: z.array(commitFileChangeSchema).max(MAX_COMMIT_FILES_PER_RECORD),
        commitActorRole: nullableBoundedStringSchema,
        commitActorProvider: nullableBoundedStringSchema,
        attribution: z.enum(["commit_identity", "unattributed"])
    })
    .strict();

export type CommitAttributionRecord = z.infer<typeof commitAttributionRecordSchema>;

export const changeAttributionLedgerRecordSchema = z.discriminatedUnion("kind", [fileMutationAttributionRecordSchema, commitAttributionRecordSchema]);

export type ChangeAttributionLedgerRecord = z.infer<typeof changeAttributionLedgerRecordSchema>;

export const changeAttributionWorkspaceBreakdownSchema = z
    .object({
        workspaceKey: z.string(),
        commits: nonNegativeIntSchema,
        distinctFilesTouched: nonNegativeIntSchema,
        mutationEvents: nonNegativeIntSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineMeasurementStatus: z.enum(AGGREGATE_LINE_MEASUREMENT_STATUSES)
    })
    .strict();

export type ChangeAttributionWorkspaceBreakdown = z.infer<typeof changeAttributionWorkspaceBreakdownSchema>;

export const changeAttributionActorBreakdownSchema = z
    .object({
        role: z.string().nullable(),
        provider: z.string().nullable(),
        model: z.string().nullable(),
        commits: nonNegativeIntSchema,
        distinctFilesTouched: nonNegativeIntSchema,
        mutationEvents: nonNegativeIntSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineMeasurementStatus: z.enum(AGGREGATE_LINE_MEASUREMENT_STATUSES)
    })
    .strict();

export type ChangeAttributionActorBreakdown = z.infer<typeof changeAttributionActorBreakdownSchema>;

export const changeAttributionScopeCountsSchema = z
    .object({
        commits: nonNegativeIntSchema,
        partialCommits: nonNegativeIntSchema,
        distinctFilesTouched: nonNegativeIntSchema,
        mutationEvents: nonNegativeIntSchema,
        /**
        The earliest file change in the scope; null when none is recorded.
        */
        firstMutationAt: z.string().datetime().nullable(),
        filesAdded: nonNegativeIntSchema,
        filesModified: nonNegativeIntSchema,
        filesDeleted: nonNegativeIntSchema,
        filesRenamed: nonNegativeIntSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineMeasurementStatus: z.enum(AGGREGATE_LINE_MEASUREMENT_STATUSES),
        committedFilesChanged: nonNegativeIntSchema,
        uncommittedFilesTouched: nonNegativeIntSchema,
        byWorkspace: z.array(changeAttributionWorkspaceBreakdownSchema),
        byActor: z.array(changeAttributionActorBreakdownSchema)
    })
    .strict();

export type ChangeAttributionScopeCounts = z.infer<typeof changeAttributionScopeCountsSchema>;

export const changeAttributionCoverageSchema = z
    .object({
        status: z.enum(CHANGE_ATTRIBUTION_COVERAGE_STATUSES),
        capturedPaths: z.array(z.string()),
        gaps: z.array(z.string()),
        observedAt: z.string().datetime(),
        /**
        The oldest change still kept. Earlier ones may have been rotated out.
        */
        retainedSince: z.string().datetime().nullable(),
        truncated: z.boolean()
    })
    .strict();

export type ChangeAttributionCoverage = z.infer<typeof changeAttributionCoverageSchema>;

export const changeAttributionEvidenceItemSchema = z
    .object({
        eventId: z.string(),
        kind: z.enum(["file_mutation", "git_commit"]),
        timestamp: z.string().datetime(),
        scopeRelation: z.enum(CHANGE_ATTRIBUTION_SCOPE_RELATIONS),
        workspaceKey: z.string().nullable(),
        worktreeId: z.string(),
        source: z.enum(CHANGE_CAPTURE_SOURCES),
        tool: z.string(),
        operation: z.string(),
        path: z.string().nullable(),
        previousPath: z.string().nullable(),
        commitSha: z.string().nullable(),
        isAmend: z.boolean().nullable(),
        filesChanged: nullableNonNegativeIntSchema,
        linesAdded: nullableNonNegativeIntSchema,
        linesRemoved: nullableNonNegativeIntSchema,
        lineStatus: z.enum(LINE_MEASUREMENT_STATUSES),
        partial: z.boolean(),
        role: z.string().nullable(),
        provider: z.string().nullable(),
        model: z.string().nullable(),
        commitActorRole: z.string().nullable(),
        commitActorProvider: z.string().nullable(),
        attribution: z.enum(["commit_identity", "unattributed"]).nullable(),
        sessionId: z.string().nullable(),
        taskId: z.string().nullable(),
        parentSessionId: z.string().nullable(),
        goalId: z.string().nullable()
    })
    .strict();

export type ChangeAttributionEvidenceItem = z.infer<typeof changeAttributionEvidenceItemSchema>;

export const changeAttributionEventsPageSchema = z
    .object({
        items: z.array(changeAttributionEvidenceItemSchema),
        total: nonNegativeIntSchema,
        offset: nonNegativeIntSchema,
        limit: nonNegativeIntSchema,
        hasMore: z.boolean()
    })
    .strict();

export type ChangeAttributionEventsPage = z.infer<typeof changeAttributionEventsPageSchema>;

export const sessionChangeAttributionReportSchema = z
    .object({
        schema: z.literal(CHANGE_ATTRIBUTION_REPORT_SCHEMA),
        coverage: changeAttributionCoverageSchema,
        direct: changeAttributionScopeCountsSchema,
        inclusive: changeAttributionScopeCountsSchema,
        delegated: changeAttributionScopeCountsSchema,
        eventsPage: changeAttributionEventsPageSchema
    })
    .strict();

export type SessionChangeAttributionReport = z.infer<typeof sessionChangeAttributionReportSchema>;

export function isSessionChangeAttributionReport(value: unknown): value is SessionChangeAttributionReport {
    return sessionChangeAttributionReportSchema.safeParse(value).success;
}

export function emptyChangeAttributionScopeCounts(): ChangeAttributionScopeCounts {
    return {
        commits: 0,
        partialCommits: 0,
        distinctFilesTouched: 0,
        mutationEvents: 0,
        firstMutationAt: null,
        filesAdded: 0,
        filesModified: 0,
        filesDeleted: 0,
        filesRenamed: 0,
        linesAdded: null,
        linesRemoved: null,
        lineMeasurementStatus: "none",
        committedFilesChanged: 0,
        uncommittedFilesTouched: 0,
        byWorkspace: [],
        byActor: []
    };
}

/**
The provider a commit's identity names when the agent's provider was not known.
*/
export const UNKNOWN_COMMIT_PROVIDER = "other";

/**
Who made a commit: what its own identity names first, then what the recorded
call proved. An identity stamped without a known provider names none, so it
never hides the provider of the call.
*/
export function commitActor(commit: Readonly<Record<"commitActorRole" | "commitActorProvider" | "role" | "provider", string | null>>): {
    readonly role: string | null;
    readonly provider: string | null;
} {
    const named = commit.commitActorProvider === UNKNOWN_COMMIT_PROVIDER ? null : commit.commitActorProvider;
    return { role: commit.commitActorRole ?? commit.role, provider: named ?? commit.provider };
}
