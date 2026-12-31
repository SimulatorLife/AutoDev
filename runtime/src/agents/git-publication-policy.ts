/**
What a shell may publish from a workspace that delivers through pull requests.

There, the base branch moves only when a reviewed pull request is merged, and
the push tool and the merge gate hold that rule. A shell that pushes or merges
by itself would go around both, so those commands are refused for every role
and the reason names the way to do it. Workspaces that commit to their base
branch are left alone.

This is a delivery rule, not a security boundary: a command whose text cannot
be read is not judged here.
*/

import type { WorkspaceDelivery } from "@simulatorlife/autodev-core";

import { normalizeToolName } from "../shared/tool-names.ts";
import { gitSubcommand, isShellToolName, shellCommandFromToolInput } from "./read-only-policy.ts";
import { findShellInvocation } from "./shell-invocations.ts";

type Publication = "push" | "merge";

const REFUSALS: Readonly<Record<Publication, string>> = {
    push:
        "This workspace delivers through pull requests, so a shell may not run `git push`. " +
        "The root pushes an `autodev/<name>` branch with the `git_push` command tool; other roles report their finished commit.",
    merge:
        "This workspace delivers through pull requests, so a shell may not merge one. " +
        "The root merges it with the `merge_pull_request` delivery tool, which checks its review and checks first."
};

function publicationOf(program: string, arguments_: readonly string[]): Publication | null {
    if (program === "git") return gitSubcommand(arguments_) === "push" ? "push" : null;
    if (program !== "gh") return null;
    const words = arguments_.filter((argument) => !argument.startsWith("-"));
    const verb = words.indexOf("merge");
    return verb > 0 && words[verb - 1] === "pr" ? "merge" : null;
}

/**
Why a tool call may not run, or null when it may. `readDelivery` is
asked only for a call that would publish, because answering it reads the
workspace catalogue.
*/
export function refusedPublication(
    { toolName, toolInput }: { readonly toolName: string; readonly toolInput: unknown },
    readDelivery: () => WorkspaceDelivery
): string | null {
    if (!isShellToolName(normalizeToolName(toolName))) return null;
    const command = shellCommandFromToolInput(toolInput);
    const publication = command === null ? null : findShellInvocation(command, publicationOf);
    return publication !== null && readDelivery() === "github-pr" ? REFUSALS[publication] : null;
}
