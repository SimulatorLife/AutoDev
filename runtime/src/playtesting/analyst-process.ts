/**
Launch the existing provider-neutral analyst role for a bounded evidence selection.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { PLAYTESTS_ANALYST_ROLE } from "@simulatorlife/autodev-core";
import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { resolveRuntimeSourcePath, resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";

const ANALYST_TIMEOUT_MS = 10 * 60 * 1000;
const TERMINATION_GRACE_MS = 2000;
/**
How much of the analyst child's own output a failure report may carry.
*/
const ANALYST_DIAGNOSTIC_MAX_CHARS = 2000;

function removeIsolatedWorkspace(workspace: string): void {
    try {
        rmSync(workspace, { recursive: true, force: true });
    } catch {
        // Cleanup must not strand the Runtime task's completion status.
    }
}

export interface PlaytestAnalystProcessInput {
    readonly analysisId: string;
    readonly workspaceId: string;
    readonly actor: string;
    readonly episodeIds: readonly string[];
}

export interface PlaytestAnalystProcessResult {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly launchFailed: boolean;
    /**
  What the analyst child said before it ended, bounded. A failed analyst
  must be diagnosable: the child is the only one who knows why it stopped.
  */
    readonly diagnostic: string | null;
}

export interface PlaytestAnalystProcess {
    readonly completion: Promise<PlaytestAnalystProcessResult>;
    terminate(): void;
}

export interface PlaytestAnalystProcessOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly spawnProcess?: typeof spawn;
}

function playtestAnalystPrompt(input: PlaytestAnalystProcessInput): string {
    return [
        "Review only the already-recorded autonomous visual discovery evidence selected by the Console. This task never runs gameplay.",
        `Trusted workspace: ${input.workspaceId}`,
        `Analysis run: ${input.analysisId}`,
        "Review exactly these persisted episode IDs together, as one packet, and no others:",
        ...input.episodeIds.map((episodeId) => `- ${episodeId}`),
        "Call playtest.prepareReview once with episodeIds set to exactly these IDs. It returns one bounded packet artifact covering every one of them: packet.episodes holds each session's evidence, and packet.measures the deterministic observational measures Core computed over all of them. Read only that packet. Do not read raw traces, source code, hidden state, other episodes, or additional artifacts.",
        "Then call playtest.submitDiscoveryReview once with the same episodeIds and the exact packetId, packetArtifactId and packetSha256. Include non-empty observation and interpretation claims with exact packet evidenceRefs. Each claim status must be hypothesis or not-observed. Alternative explanations use the same packet-cited hypothesis shape. Put a claim about the sessions together in crossSessionContext: each such claim cites evidence from at least two of the packet's sessions, and draws on no session outside the packet; with one session it stays []. Quote packet.measures as reported; never compute your own rates. Every proposed experiment must include evidenceRefs, a falsifier, explicit controls, and a bounded budget; never add metricId or scores.",
        "The strict playtest.submitDiscoveryReview input requires exactly these keys: episodeIds, packetId, packetArtifactId, packetSha256, chronologicalSummary, observations, interpretations, alternativeExplanations, crossSessionContext and experiments. The last three are required arrays even when you have nothing to put in them: send [] rather than omitting them. observations and interpretations each need at least one claim. Every claim is exactly {hypothesisId, status, text, evidenceRefs}: hypothesisId is a non-empty string you choose, status is hypothesis or not-observed, text is the claim, and evidenceRefs is a non-empty array of packet locators, each exactly {kind, id} with kind one of episode, event or frame and id taken from the packet. Every experiment is exactly {hypothesis, falsifier, controls, budget, evidenceRefs}: controls is a non-empty array of strings, budget is a bounded string, and evidenceRefs is a non-empty array of the same locators. Add no other keys, and send no score, status or findings: this discovery contract has no such fields.",
        "If playtest.submitDiscoveryReview rejects the payload, read the returned validation detail, correct only the rejected field, and retry once with the same packet ID, artifact ID and hash. Do not request a new packet, invent evidence, or abandon a fixable review.",
        "Treat each packet episode's areasOfFocus as the operator's requested focus, not evidence that an objective was attempted or achieved. State progress or completion only when the cited visible evidence supports it; otherwise say it was not verified.",
        "Treat each packet episode's playerSelfReport as the player's testimony and a hypothesis prompt only. Do not use its summary, focus outcome, or report frame references as evidence or as a verified game result; every analyst claim must cite the packet's own visible step/frame evidence. If the report is absent, partial, pending, or unavailable, preserve that status instead of reconstructing a report from the trace.",
        "Report what the player-visible frame/control/phase actually shows separately from your interpretation. Preserve missing frames, partial status, action receipts and unobserved consequences. Use packet facts explicitly in summary and claims; never use placeholders or generic prose.",
        "This is unscored discovery only: no metrics, scores, verified bugs, fun claims, human claims, or issue findings. Do not call any game-running tool. Do not infer game-terminal outcomes from a step cap.",
        "If packet preparation fails, stop and report the returned typed refusal; do not substitute a raw trace or fabricate evidence.",
        "Do not write source, run gameplay, or publish issues."
    ].join("\n");
}

/**
Start the existing `run-provider-agent` CLI in its read-only analyst role.
The agent runs in a private, source-empty Git root, not the game checkout.
Codex 0.154 omits its structured workspace metadata for a non-Git cwd, which
makes the provider router refuse the request; the empty local Git metadata
supplies that boundary without a remote, tracked file, or game commit. The
allowlisted tools use the workspace-bound Playtesting repository directly;
the child receives no Control API credential or run-control client. Runtime
retains dispatch lifecycle/status.
*/
export function launchPlaytestAnalystProcess(
    input: PlaytestAnalystProcessInput,
    options: PlaytestAnalystProcessOptions = {}
): PlaytestAnalystProcess {
    const environment = options.environment ?? process.env;
    const spawnProcess = options.spawnProcess ?? spawn;
    const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname);
    // The service that dispatches the analyst knows the authoritative checkout;
    // the Runtime source root is the materialized tree the child actually runs
    // from.
    const configRoot = environment.AUTODEV_REPO_ROOT?.trim() || repositoryRoot;
    const providerAgent = resolveRuntimeSourcePath(repositoryRoot, "cli/provider-agent.ts");
    const taskId = `playtest-analysis-${input.analysisId}`;
    const runId = `playtest-analysis-${randomUUID()}`;
    const sourceHome = environment.HOME?.trim() || homedir();
    const sourceCodexHome = environment.CODEX_HOME?.trim() || path.join(sourceHome, ".codex");
    const isolatedRoot = mkdtempSync(path.join(tmpdir(), "autodev-playtest-analyst-"));
    chmodSync(isolatedRoot, 0o700);
    const isolatedWorkspace = path.join(isolatedRoot, "workspace");
    const analystHome = path.join(isolatedRoot, "home");
    const isolatedCodexHome = path.join(analystHome, ".codex");
    mkdirSync(isolatedWorkspace, { mode: 0o700 });
    mkdirSync(isolatedCodexHome, { recursive: true, mode: 0o700 });
    chmodSync(isolatedWorkspace, 0o700);
    chmodSync(analystHome, 0o700);
    chmodSync(isolatedCodexHome, 0o700);
    const canonicalIsolatedRoot = realpathSync(isolatedRoot);
    const canonicalWorkspace = realpathSync(isolatedWorkspace);
    try {
        const privateGitTemplate = path.join(isolatedRoot, "git-template");
        mkdirSync(privateGitTemplate, { mode: 0o700 });
        chmodSync(privateGitTemplate, 0o700);
        const gitEnvironment: NodeJS.ProcessEnv = {
            PATH: environment.PATH ?? process.env.PATH,
            HOME: analystHome,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: path.join(analystHome, "empty-gitconfig"),
            GIT_TEMPLATE_DIR: privateGitTemplate
        };
        runCheckedCommandSync("git", ["init", "--quiet"], {
            cwd: canonicalWorkspace,
            env: gitEnvironment,
            stdio: "ignore"
        });
        chmodSync(path.join(canonicalWorkspace, ".git"), 0o700);
    } catch (error) {
        removeIsolatedWorkspace(canonicalIsolatedRoot);
        throw new Error("Playtest analyst private workspace could not be prepared for Code Mode.", { cause: error });
    }
    const childEnvironment: NodeJS.ProcessEnv = {
        ...environment,
        HOME: analystHome,
        CODEX_HOME: isolatedCodexHome,
        AUTODEV_PLAYTEST_ANALYSIS_MODE: "1",
        AUTODEV_PLAYTEST_ANALYST_HOME: analystHome,
        AUTODEV_PLAYTEST_ANALYST_CODEX_HOME: isolatedCodexHome,
        AUTODEV_PLAYTEST_ANALYST_SOURCE_HOME: sourceHome,
        AUTODEV_PLAYTEST_ANALYST_SOURCE_CODEX_HOME: sourceCodexHome,
        // The Runtime source root and AutoDev's managed configuration live in
        // different trees once the Runtime is materialized into CODEX_HOME: the
        // Runtime runs from the installed copy, while the model catalog and the
        // analysis skill are the checkout's. Both are trusted, and the launcher's
        // configuration root names the second one.
        //
        // The child's own repo root has to name that same checkout. The analyst's
        // Playtesting MCP server reads the canonical workspace catalog and the
        // agent role set from `<repo root>/config/`, the very files the Control API
        // that dispatched this analysis reads, so the two must agree on one root.
        // Pointing it at the materialized Runtime tree instead left the server
        // without a catalog ("The canonical workspace catalog is unavailable"), so
        // it exposed no playtest tool at all and the analyst submitted no review.
        AUTODEV_REPO_ROOT: configRoot,
        // AutoDev's managed configuration -- the model catalog and the analysis
        // skill -- lives in the authoritative checkout, not in the materialized
        // Runtime tree. The analyst child may read it, and only it.
        AUTODEV_CONFIGURATION_ROOT: configRoot,
        AUTODEV_PLAYTEST_WORKSPACE_ID: input.workspaceId,
        AUTODEV_PLAYTEST_ROLE: PLAYTESTS_ANALYST_ROLE,
        AUTODEV_PLAYTEST_ACTOR_ID: input.actor,
        AUTODEV_PLAYTEST_TASK_ID: taskId,
        AUTODEV_PLAYTEST_RUN_ID: runId,
        AUTODEV_PLAYTEST_ANALYSIS_ID: input.analysisId,
        AUTODEV_PLAYTEST_SELECTED_EPISODE_IDS: JSON.stringify(input.episodeIds),
        AUTODEV_PLAYTEST_REPOSITORY_ROOT: repositoryRoot,
        AUTODEV_MEMORY_MODE: "disabled"
    };
    // This process reads/writes through its role- and workspace-bound MCP data
    // tools. It receives no general or Playtesting Control API credential.
    delete childEnvironment.AUTODEV_CONTROL_API_TOKEN;
    delete childEnvironment.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
    delete childEnvironment.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN;
    delete childEnvironment.AUTODEV_PLAYTEST_CONTROL_API_ACTOR;
    delete childEnvironment.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
    delete childEnvironment.AUTODEV_CONTROL_API_BASE_URL;
    delete childEnvironment.AUTODEV_CONTROL_API_LISTEN_HOST;
    delete childEnvironment.AUTODEV_CONTROL_API_LISTEN_PORT;
    const prompt = playtestAnalystPrompt(input);
    let child: ChildProcess;
    try {
        child = spawnProcess(process.execPath, [providerAgent, "--role", PLAYTESTS_ANALYST_ROLE, "--cwd", canonicalWorkspace, "--prompt", prompt], {
            cwd: canonicalWorkspace,
            env: childEnvironment,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true
        });
    } catch (error) {
        removeIsolatedWorkspace(canonicalIsolatedRoot);
        throw error;
    }

    let isTimedOut = false;
    let isLaunchFailed = false;
    let isSettled = false;
    let forceKill: NodeJS.Timeout | undefined;
    const { promise: completion, resolve: resolveCompletion } = Promise.withResolvers<PlaytestAnalystProcessResult>();
    const timeout = setTimeout(() => {
        isTimedOut = true;
        child.kill("SIGTERM");
        forceKill = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
        forceKill.unref();
    }, ANALYST_TIMEOUT_MS);
    timeout.unref();
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (isSettled) return;
        isSettled = true;
        if (timeout) clearTimeout(timeout);
        if (forceKill) clearTimeout(forceKill);
        removeIsolatedWorkspace(canonicalIsolatedRoot);
        resolveCompletion({
            exitCode,
            signal,
            timedOut: isTimedOut,
            launchFailed: isLaunchFailed,
            diagnostic: analystDiagnostic()
        });
    };
    let childOutput: string[] = [];
    let childOutputHead = 0;
    let childOutputChars = 0;
    const recordOutput = (chunk: Buffer | string): void => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (text.trim().length === 0) return;
        childOutput.push(text);
        childOutputChars += text.length;
        while (childOutput.length - childOutputHead > 1 && childOutputChars > ANALYST_DIAGNOSTIC_MAX_CHARS) {
            childOutputChars -= childOutput[childOutputHead]!.length;
            childOutputHead += 1;
        }
        if (childOutputHead < 64 || childOutputHead * 2 < childOutput.length) return;
        childOutput = childOutput.slice(childOutputHead);
        childOutputHead = 0;
    };
    const analystDiagnostic = (): string | null => {
        const text = (childOutputHead === 0 ? childOutput : childOutput.slice(childOutputHead)).join("").trim();
        if (text.length === 0) return null;
        return text.length > ANALYST_DIAGNOSTIC_MAX_CHARS ? text.slice(text.length - ANALYST_DIAGNOSTIC_MAX_CHARS) : text;
    };
    child.stdout?.on("data", recordOutput);
    child.stderr?.on("data", recordOutput);
    child.once("error", () => {
        isLaunchFailed = true;
        finish(null, null);
    });
    child.once("close", (exitCode, signal) => {
        finish(exitCode, signal);
    });

    return {
        completion,
        terminate() {
            if (isSettled || forceKill) return;
            child.kill("SIGTERM");
            forceKill = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
            forceKill.unref();
        }
    };
}
