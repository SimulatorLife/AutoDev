import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    buildReconciliationView,
    type ControlApiPromptDetailResponse,
    type ControlApiPromptVersionResponse,
    type ControlApiPromptVersionsResponse,
    type ControlApiPromptsResponse,
    type ReconciliationEvidence,
    type ReconciliationStatus
} from "@simulatorlife/autodev-core";
import {
    boundReconciliationError,
    reconcileDiffSummary,
    reconcileDiffWithIdentifier,
    type RuleSyncCommandHistoryPage,
    RuleSyncRepository
} from "@simulatorlife/autodev-data";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { parseRuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { RUNTIME_SOURCE_LINK } from "@simulatorlife/autodev-runtime/platform";

import { findLatestAuditFor, historyForResource } from "./operation-audit.ts";
import { resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";

const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
const PROMPT_RESOURCE_PATH = "/control/prompts";
const MD_EXTENSION_PATTERN = /\.md$/u;

export type PromptReadResult<T> =
    | { readonly status: "found"; readonly detail: T }
    | { readonly status: "unknown" }
    | { readonly status: "unreadable"; readonly code: string; readonly message: string };

/**
Read the canonical role prompts, or report that they were not observed.

The directory's absence is an observation: no role prompt is configured
there, and that is a measured zero. A read that failed for any other reason
is not an observation, and the list of role prompts is then not known.
*/
function readRolePrompts(rolePromptsDirectory: string): Array<{ role: string; path: string }> | null {
    try {
        return readdirSync(rolePromptsDirectory)
            .filter((file) => file.endsWith(".md"))
            .sort(new Intl.Collator().compare)
            .map((file) => ({
                role: file.replace(MD_EXTENSION_PATTERN, ""),
                path: `${SUBAGENTS_SOURCE}/${file}`
            }));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
    }
}

/** Read the repository-owned prompt collection. */
export function readPromptsCatalog(repositoryRoot: string = DEFAULT_REPO_ROOT): ControlApiPromptsResponse {
    const commandState = new RuleSyncRepository(repositoryRoot).loadCommands();
    const commands =
        commandState.valid === true
            ? commandState.commands.map((command) => ({
                  name: command.name,
                  path: command.path,
                  ...(command.description !== undefined && { description: command.description })
              }))
            : [];
    const rolePrompts = readRolePrompts(path.join(repositoryRoot, SUBAGENTS_SOURCE));
    return {
        schema: "autodev-control-prompts-v2",
        source: commandState.source,
        readOnly: true,
        valid: commandState.valid,
        issues: commandState.issues,
        totalCommands: commandState.valid === true ? commands.length : null,
        commands,
        rolePrompts
    };
}

/**
What the runtime was given for a prompt: the body of the projected file and
when that file was written. RuleSync rewrites projection frontmatter, so the
body is the part that has to agree with the canonical source.
*/
function observeProjectedBody(projectedPath: string): { readonly body: string | null; readonly writtenAt: string } | null {
    try {
        const content = readFileSync(projectedPath, "utf8");
        const writtenAt = statSync(projectedPath).mtime.toISOString();
        const frontmatter = parseRuleSyncFrontmatter(content);
        return { body: frontmatter.kind === "valid" ? frontmatter.body.trim() : null, writtenAt };
    } catch {
        return null;
    }
}

/** Return the active projection path for a RuleSync command. */
function commandPromptProjection(name: string, codexHome: string): string {
    return path.join(codexHome, "prompts", `${name}.md`);
}

/** Return the installed projection path for a role prompt. */
export function rolePromptProjection(role: string, codexHome: string): string {
    return path.join(codexHome, RUNTIME_SOURCE_LINK, SUBAGENTS_SOURCE, `${role}.md`);
}

function hashString(value: string | null | undefined): string | null {
    if (typeof value !== "string" || value.length === 0) return null;
    return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Use a revision itself as the comparable desired generation. */
export function reconciliationGeneration(revision: string | null | undefined): string | null {
    return typeof revision === "string" && revision.length > 0 ? revision : null;
}

/**
The prompt's Runtime reconciliation state is observed from the live projection.
A stale projection stays pending instead of being reported as converged.
*/
export function promptReconciliationView(arguments_: {
    readonly name: string;
    readonly projectedPath: string;
    readonly expectedRevision: string | null;
    readonly canonicalBody: string | null;
}): {
    readonly status: ReconciliationStatus;
    readonly history: ReturnType<typeof historyForResource>;
} {
    const resource = `${PROMPT_RESOURCE_PATH}/${arguments_.name}`;
    const desiredGeneration = reconciliationGeneration(arguments_.expectedRevision);
    const latest = findLatestAuditFor(resource);
    const projection = observeProjectedBody(arguments_.projectedPath);
    const observedGeneration =
        projection !== null && projection.body !== null && arguments_.canonicalBody !== null && projection.body === arguments_.canonicalBody.trim()
            ? desiredGeneration
            : null;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        lastApplyAt: projection?.writtenAt ?? latest?.timestamp ?? null,
        lastObservationAt: projection === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: projection !== null,
        restartRequired: false
    });
}

function defaultHomeForReconciliation(environment: NodeJS.ProcessEnv): string {
    return environment.HOME?.trim() || homedir();
}

/** Resolve the Codex home from the operation's admitted Runtime environment. */
export function defaultCodexHomeForReconciliation(environment: NodeJS.ProcessEnv = process.env): string {
    const home = defaultHomeForReconciliation(environment);
    return environment.CODEX_HOME?.trim() || path.join(home, ".codex");
}

/**
Read a prompt from the canonical command catalog or installed role source.
The result distinguishes an unknown prompt from a source that could not be
read, preserving the HTTP 404/503 domain behavior at the operation boundary.
*/
export function readPromptDetail(
    name: string,
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    environment: NodeJS.ProcessEnv = process.env
): PromptReadResult<ControlApiPromptDetailResponse> {
    const repository = new RuleSyncRepository(repositoryRoot);
    const command = repository.loadCommand(name);
    if (command.status === "unreadable") {
        return {
            status: "unreadable",
            code: "autodev_control_api_prompt_command_source_not_read",
            message: `The canonical command "${name}" could not be read: ${command.reason}`
        };
    }
    if (command.status === "found") {
        const reconciliation = promptReconciliationView({
            name,
            projectedPath: commandPromptProjection(name, defaultCodexHomeForReconciliation(environment)),
            expectedRevision: command.command.revision,
            canonicalBody: command.command.prompt
        });
        return {
            status: "found",
            detail: {
                schema: "autodev-control-prompt-detail-v4",
                name,
                type: "command",
                source: command.command.path,
                content: command.command.content,
                preview: command.command.prompt,
                revision: command.command.revision,
                diff: reconcileDiffWithIdentifier({
                    summary: "Canonical RuleSync command; Rulesync projection observed via Codex home.",
                    identifier: hashString(command.command.revision) ?? ""
                }),
                reconciliation
            } satisfies ControlApiPromptDetailResponse
        };
    }
    const rolePath = path.join(repositoryRoot, SUBAGENTS_SOURCE, `${name}.md`);
    if (existsSync(rolePath)) {
        try {
            const content = readFileSync(rolePath, "utf8");
            const { prompt } = parseRuleSyncSubagent(name, content);
            const revision = createHash("sha256").update(content, "utf8").digest("hex");
            return {
                status: "found",
                detail: {
                    schema: "autodev-control-prompt-detail-v4",
                    name,
                    type: "role",
                    source: `${SUBAGENTS_SOURCE}/${name}.md`,
                    content,
                    preview: prompt,
                    revision,
                    diff: reconcileDiffSummary({
                        summary: `Role prompt is read-only; its canonical source is the role subagent under ${SUBAGENTS_SOURCE}/.`
                    }),
                    reconciliation: promptReconciliationView({
                        name,
                        projectedPath: rolePromptProjection(name, defaultCodexHomeForReconciliation(environment)),
                        expectedRevision: revision,
                        canonicalBody: prompt
                    })
                } satisfies ControlApiPromptDetailResponse
            };
        } catch (error) {
            return {
                status: "unreadable",
                code: "autodev_control_api_prompt_role_source_not_read",
                message: `The role prompt "${name}" could not be read: ${error instanceof Error ? error.message : "unknown error"}`
            };
        }
    }
    return { status: "unknown" };
}

/** Read a bounded page of committed prompt versions. */
export function readPromptVersions(
    name: string,
    page: RuleSyncCommandHistoryPage,
    repositoryRoot: string = DEFAULT_REPO_ROOT
): PromptReadResult<ControlApiPromptVersionsResponse> {
    const history = new RuleSyncRepository(repositoryRoot).loadCommandHistory(name, page);
    if (!history) return { status: "unknown" };
    return {
        status: "found",
        detail: {
            schema: "autodev-control-prompt-versions-v2",
            name,
            status: history.status,
            versions: history.versions,
            hasMore: history.hasMore,
            offset: page.offset,
            limit: page.limit
        } satisfies ControlApiPromptVersionsResponse
    };
}

/** Read one immutable committed prompt version. */
export function readPromptVersion(
    name: string,
    versionHash: string,
    repositoryRoot: string = DEFAULT_REPO_ROOT
): PromptReadResult<ControlApiPromptVersionResponse> {
    const version = new RuleSyncRepository(repositoryRoot).loadCommandVersion(name, versionHash);
    if (version.status === "unreadable") {
        return {
            status: "unreadable",
            code: "autodev_control_api_prompt_version_source_not_read",
            message: version.reason
        };
    }
    if (version.status === "not-found") return { status: "unknown" };
    return {
        status: "found",
        detail: {
            schema: "autodev-control-prompt-version-v1",
            name: version.version.name,
            versionHash: version.version.versionHash,
            updatedAt: version.version.updatedAt,
            content: version.version.content,
            diff: version.version.diff
        } satisfies ControlApiPromptVersionResponse
    };
}
