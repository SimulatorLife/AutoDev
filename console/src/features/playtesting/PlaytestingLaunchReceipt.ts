/**
The launch receipt of one episode, as Runtime recorded it: the snapshot it
launched, every candidate the player considered with the files behind it,
each attempt's package manager, steps, logs and readiness, the conclusion,
and how the game's listeners were kept on loopback. Watch shows it while the
episode plays (each attempt is a revision of the running episode) and session
detail shows the final one. Nothing here is inferred: a field the receipt
does not carry is not shown.
*/
import type {
    PlaytestConsideredLaunchCandidate,
    PlaytestEpisode,
    PlaytestLaunchAttempt,
    PlaytestLaunchAttemptResult,
    PlaytestLaunchCandidate,
    PlaytestLaunchReceipt,
    PlaytestLaunchResult,
    PlaytestLaunchStep
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MONO_META_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS, SECTION_LABEL_CLASS } from "../../components/ui/text-classes.ts";
import { durationLabel } from "./playtesting-episode-presentation.ts";

const RESULT_LABELS: Readonly<Record<PlaytestLaunchResult, string>> = {
    ready: "Ready: the game answered on loopback",
    "launch-failed": "Launch failed",
    timeout: "Timed out before the game was ready",
    "launch-not-found": "Launch not found: nothing the repository declares could be started",
    "unsupported-platform": "Unsupported platform: not a browser game"
};

const ADDRESS_SOURCE_LABELS: Readonly<Record<Extract<PlaytestLaunchAttemptResult, { status: "ready" }>["addressSource"], string>> = {
    announced: "address the game announced",
    "listening-socket": "the game's own listening socket",
    "runtime-file-server": "Runtime's static file server"
};

function isLive(episode: PlaytestEpisode): boolean {
    return episode.status === "assigned" || episode.status === "started";
}

function fact(label: string, value: React.ReactNode): React.JSX.Element {
    return React.createElement(DetailValue, {
        label,
        valueClassName: "mt-1 break-words text-sm text-fg-secondary",
        dataAttributes: { "data-launch-fact": label },
        children: value
    });
}

function launchTiming(startedAt: string, label: string, durationMs: number): React.JSX.Element {
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(InstantDisplay, { value: startedAt, label }),
        ` · ${durationLabel(durationMs)}`
    );
}

function candidateLabel(candidate: PlaytestLaunchCandidate): string {
    if (candidate.kind === "script") {
        const before = [
            candidate.install ? "frozen-lockfile install" : null,
            candidate.buildScript === null ? null : `build script "${candidate.buildScript}"`
        ]
            .filter((part) => part !== null)
            .join(", then ");
        return `Script "${candidate.script}" in ${candidate.packagePath}${before.length > 0 ? ` after ${before}` : ""}`;
    }
    const build = candidate.build === null ? "" : ` after build script "${candidate.build.script}" in ${candidate.build.packagePath}`;
    return `Static entry ${candidate.entry} served from ${candidate.directory}${build}`;
}

function evidenceList(evidence: readonly string[]): React.JSX.Element {
    return React.createElement(
        "ul",
        { className: "mt-1 flex flex-wrap gap-1.5", "aria-label": "Supporting files" },
        ...evidence.map((path) =>
            React.createElement("li", { key: path, className: `${MONO_META_CLASS} rounded bg-surface-raised px-1.5 py-0.5` }, path)
        )
    );
}

function consideredCandidate(entry: PlaytestConsideredLaunchCandidate, index: number): React.JSX.Element {
    return React.createElement(
        "li",
        { key: `candidate:${String(index)}`, className: "space-y-1", "data-launch-candidate": entry.candidate.kind },
        React.createElement("p", { className: "text-sm text-fg" }, candidateLabel(entry.candidate)),
        React.createElement("p", { className: MUTED_META_CLASS }, entry.reason),
        evidenceList(entry.evidence)
    );
}

function logHref(episodeId: string, workspaceId: string, artifactId: string): string {
    return `/api/playtesting/episodes/${encodeURIComponent(episodeId)}/media/${encodeURIComponent(artifactId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
}

function stepLog(step: PlaytestLaunchStep, episode: PlaytestEpisode, workspaceId: string): React.ReactNode {
    const size = `${step.log.bytes.toLocaleString("en-US")} bytes${step.log.truncated ? ", truncated" : ""}`;
    const stored = episode.launchLogs.find((log) => log.logId === step.log.logId);
    if (stored === undefined) {
        return React.createElement("span", { className: MUTED_META_CLASS }, `Log not stored (${size}; SHA-256 ${step.log.sha256.slice(0, 12)})`);
    }
    return React.createElement(
        "a",
        {
            href: logHref(episode.episodeId, workspaceId, stored.artifact.artifactId),
            className: ACTION_LINK_CLASS,
            target: "_blank",
            rel: "noreferrer",
            "data-launch-log": step.log.logId
        },
        `Log (${size})`
    );
}

function stepRow(step: PlaytestLaunchStep, index: number, episode: PlaytestEpisode, workspaceId: string): React.JSX.Element {
    const cells = [
        step.kind,
        step.packagePath,
        step.script ?? "No script",
        step.outcome,
        step.exitStatus === null ? NOT_OBSERVED_LABEL : String(step.exitStatus),
        durationLabel(step.durationMs)
    ].map((value, cell) => React.createElement("td", { key: `cell:${String(cell)}`, className: "px-2 py-1 align-top" }, value));
    return React.createElement(
        "tr",
        { key: `step:${String(index)}`, "data-launch-step": step.kind },
        ...cells,
        React.createElement("td", { key: "log", className: "px-2 py-1 align-top" }, stepLog(step, episode, workspaceId))
    );
}

function stepsTable(attempt: PlaytestLaunchAttempt, episode: PlaytestEpisode, workspaceId: string): React.JSX.Element {
    if (attempt.steps.length === 0) {
        return React.createElement("p", { className: MUTED_META_CLASS }, "Runtime ran no process for this attempt.");
    }
    const header = ["Step", "Package", "Script", "Outcome", "Exit", "Duration", "Log"].map((label) =>
        React.createElement("th", { key: label, scope: "col", className: "px-2 py-1 text-left font-medium" }, label)
    );
    return React.createElement(
        "table",
        { className: "mt-2 w-full text-xs text-fg-secondary" },
        React.createElement("caption", { className: "sr-only" }, `Steps of launch attempt ${String(attempt.ordinal)}`),
        React.createElement("thead", null, React.createElement("tr", null, ...header)),
        React.createElement("tbody", null, ...attempt.steps.map((step, index) => stepRow(step, index, episode, workspaceId)))
    );
}

function attemptResultText(result: PlaytestLaunchAttemptResult): string {
    if (result.status === "ready") {
        return `Ready at ${result.origin}${result.entryPath} (HTTP ${String(result.httpStatus)}, from the ${ADDRESS_SOURCE_LABELS[result.addressSource]})`;
    }
    if (result.status === "timeout") return `Timed out during ${result.phase}: ${result.message}`;
    return `Failed (${result.reason}${result.exitStatus === null ? "" : `, exit ${String(result.exitStatus)}`}): ${result.message}`;
}

function attemptItem(attempt: PlaytestLaunchAttempt, episode: PlaytestEpisode, workspaceId: string): React.JSX.Element {
    const manager =
        attempt.packageManager === null
            ? "No package manager"
            : `${attempt.packageManager.name} at ${attempt.packageManager.root}${attempt.packageManager.lockfile === null ? "" : ` (${attempt.packageManager.lockfile})`}`;
    return React.createElement(
        "li",
        {
            key: `attempt:${String(attempt.ordinal)}`,
            className: "space-y-1 rounded border border-border p-3",
            "data-launch-attempt": attempt.result.status
        },
        React.createElement(
            "p",
            { className: "text-sm text-fg" },
            `Attempt ${String(attempt.ordinal)}: ${candidateLabel(attempt.considered.candidate)}`
        ),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            `${manager} · started `,
            launchTiming(attempt.startedAt, "Attempt started", attempt.durationMs)
        ),
        stepsTable(attempt, episode, workspaceId),
        React.createElement(
            "p",
            { className: "text-sm text-fg-secondary", "data-launch-attempt-result": attempt.result.status },
            attemptResultText(attempt.result)
        )
    );
}

function snapshotText(receipt: PlaytestLaunchReceipt): string {
    const { snapshot } = receipt;
    const files = `${snapshot.fileCount.toLocaleString("en-US")} files, ${snapshot.bytes.toLocaleString("en-US")} bytes, ${String(snapshot.omittedCount)} left out`;
    if (snapshot.source === "commit") return `Commit ${snapshot.commit ?? "unknown"} · ${files}`;
    const base = snapshot.commit === null ? "no commit yet" : `HEAD ${snapshot.commit}`;
    return `Working tree on ${base}${snapshot.dirty ? " · dirty" : " · clean"} · digest ${snapshot.contentDigest} · ${files}`;
}

function listenConstraintText(receipt: PlaytestLaunchReceipt): string {
    const constraint = receipt.listenConstraint;
    const { node, python } = constraint.preloads;
    return `Preloads for Node (SHA-256 ${node.slice(0, 12)}) and Python (SHA-256 ${python.slice(0, 12)}) rewrite listens on ${constraint.rewrittenHosts.join(", ")} to ${constraint.ipv4Loopback} or ${constraint.ipv6Loopback}; any other listener beyond loopback ends the attempt (${constraint.backstop}).`;
}

function section(label: string, content: React.ReactNode): React.JSX.Element {
    return React.createElement("div", { className: "mt-4 space-y-2" }, React.createElement("h3", { className: SECTION_LABEL_CLASS }, label), content);
}

function receiptBody(receipt: PlaytestLaunchReceipt, episode: PlaytestEpisode, workspaceId: string): readonly React.ReactNode[] {
    const facts = React.createElement(
        "dl",
        { className: "mt-3 grid gap-3 sm:grid-cols-2" },
        fact("Result", React.createElement("span", { "data-launch-result": receipt.result }, RESULT_LABELS[receipt.result])),
        fact("Snapshot", snapshotText(receipt)),
        fact("Attempts", `${String(receipt.attempts.length)} of ${String(receipt.attemptLimit)} allowed`),
        fact("Launch time", launchTiming(receipt.startedAt, "Launch started", receipt.durationMs)),
        fact("Listen constraint", listenConstraintText(receipt))
    );
    const candidates =
        receipt.candidates.length === 0
            ? React.createElement("p", { className: MUTED_META_CLASS }, "The player recorded no candidate.")
            : React.createElement("ol", { className: "space-y-3" }, ...receipt.candidates.map(consideredCandidate));
    const attempts =
        receipt.attempts.length === 0
            ? React.createElement("p", { className: MUTED_META_CLASS }, "No launch was attempted.")
            : React.createElement("ol", { className: "space-y-3" }, ...receipt.attempts.map((attempt) => attemptItem(attempt, episode, workspaceId)));
    const conclusion =
        receipt.conclusion === null
            ? null
            : section(
                  "Player's conclusion",
                  React.createElement(
                      "div",
                      { className: "space-y-1", "data-launch-conclusion": receipt.conclusion.result },
                      React.createElement("p", { className: "text-sm text-fg" }, receipt.conclusion.explanation),
                      evidenceList(receipt.conclusion.evidence)
                  )
              );
    return [facts, section("Candidates considered", candidates), section("Launch attempts", attempts), conclusion];
}

function absentReceipt(episode: PlaytestEpisode): string {
    if (episode.launchSource.kind === "url") {
        return `Running URL ${episode.launchSource.origin}: Runtime launched nothing, so there is no launch receipt. The build is unknown unless a deployment attestation maps it to a commit.`;
    }
    return isLive(episode)
        ? "No launch attempt has finished yet. The receipt appears here as soon as one does."
        : "No launch was recorded: the episode ended before any launch attempt finished.";
}

/**
The episode's launch receipt, or why it has none.
*/
export function PlaytestingLaunchReceipt({
    episode,
    workspaceId
}: {
    readonly episode: PlaytestEpisode;
    readonly workspaceId: string;
}): React.JSX.Element {
    const receipt = episode.launchReceipt;
    const title = React.createElement("h2", { id: "launch-receipt-heading", className: SECTION_HEADING_CLASS }, "Launch receipt");
    const description = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "Recorded by Runtime as the game was started from the repository's own declarations. Logs are untrusted game output."
    );
    const body =
        receipt === null
            ? [
                  React.createElement(
                      "p",
                      { key: "absent", className: "mt-3 text-sm text-fg-secondary", "data-launch-receipt-absent": "true" },
                      absentReceipt(episode)
                  )
              ]
            : receiptBody(receipt, episode, workspaceId);
    return React.createElement(
        "section",
        {
            className: LIST_PANEL_CLASS,
            "aria-labelledby": "launch-receipt-heading",
            "data-testid": "launch-receipt",
            "data-launch-receipt-live": isLive(episode) ? "true" : "false"
        },
        title,
        description,
        ...body
    );
}
