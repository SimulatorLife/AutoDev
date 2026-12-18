import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

export const requiredWorkflows = ["Gates"];
const VERSION_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const RELEASE_SUBJECT = "chore(release): ";
const RELEASE_BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

export const MAX_GITHUB_RELEASE_BODY_LENGTH = 100_000;

export function formatReleaseBody(notes, context, maxLength) {
    const { firstRelease, repositoryUrl, tag, version } = context;
    const repositoryWebUrl = repositoryUrl
        .replace(/^git@([^:]+):/u, "https://$1/")
        .replace(/^ssh:\/\/git@/u, "https://")
        .replace(/\.git$/u, "");
    const historyUrl = repositoryWebUrl + "/commits/" + encodeURIComponent(tag);
    const body = firstRelease ? `Initial AutoDev release ${version}. See the [full commit history](${historyUrl}).` : notes;
    const notice = [
        "",
        "",
        "> Generated release notes exceeded GitHub's 125,000-character release description limit and were shortened.",
        `> See the [full commit history](${historyUrl}).`
    ].join("\n");

    if (body.length <= maxLength) return body;
    if (maxLength <= notice.length) return notice.slice(0, maxLength);

    const excerpt = body.slice(0, maxLength - notice.length);
    const lineBoundary = excerpt.lastIndexOf("\n");
    const completeLines = lineBoundary > 0 ? excerpt.slice(0, lineBoundary) : excerpt;
    return completeLines + notice;
}

function manifestAt(git, sha) {
    return JSON.parse(git(["show", sha + ":package.json"]));
}

/**
A release commit changes only the root manifest version. Its parent owns the
validated source tree; the workflow token does not trigger another push CI run.
*/
function validatedSource(git, sha) {
    const subject = git(["show", "-s", "--format=%s", sha]);
    if (!subject.startsWith(RELEASE_SUBJECT)) return sha;

    const tag = subject.slice(RELEASE_SUBJECT.length);
    const parents = git(["rev-list", "--parents", "-n", "1", sha]).split(" ");
    const [, parent] = parents;
    if (!VERSION_TAG.test(tag) || parents.length !== 2 || git(["show", "-s", "--format=%ce", sha]) !== RELEASE_BOT_EMAIL) {
        return sha;
    }
    if (git(["diff", "--name-only", parent, sha]) !== "package.json") return sha;
    const before = manifestAt(git, parent);
    const after = manifestAt(git, sha);
    if (after.private !== true || after.version !== tag.slice(1) || before.version === after.version) return sha;
    if (!isDeepStrictEqual({ ...before, version: after.version }, after)) return sha;
    return parent;
}

function passedGates(gh, sha, report) {
    for (const workflow of requiredWorkflows) {
        const passed = gh([
            "run",
            "list",
            "--workflow",
            workflow,
            "--commit",
            sha,
            "--branch",
            "main",
            "--event",
            "push",
            "--limit",
            "100",
            "--json",
            "conclusion,event",
            "--jq",
            'any(.[]; .conclusion == "success" and .event == "push")'
        ]);
        if (passed !== "true") {
            report(workflow + " has no successful push run for " + sha);
            return false;
        }
    }
    report("Required push checks passed for " + sha);
    return true;
}

/**
Repair a missing GitHub release before calculating another version. Never
create or move a Git tag here: semantic-release is the sole version authority.
*/
function reconcileLatestTag(git, gh, report, head, repositoryUrl) {
    const tag = git(["tag", "--merged", head, "--list", "v*", "--sort=-version:refname"])
        .split("\n")
        .find((candidate) => VERSION_TAG.test(candidate));
    if (tag === undefined) return null;

    const sha = git(["rev-parse", tag + "^{commit}"]);
    const manifest = manifestAt(git, sha);
    if (manifest.private !== true || manifest.version !== tag.slice(1)) {
        throw new Error("Release tag does not match its private root manifest: " + tag);
    }
    const published = gh([
        "api",
        "--paginate",
        "repos/{owner}/{repo}/releases?per_page=100",
        "--jq",
        ".[] | select(.draft == false and .prerelease == false) | .tag_name"
    ]).split("\n");
    if (!published.includes(tag)) {
        const source = validatedSource(git, sha);
        if (!passedGates(gh, source, report)) throw new Error("Cannot recover unvalidated release tag " + tag);
        const notes = source === sha ? "" : git(["show", "-s", "--format=%b", sha]);
        const body = formatReleaseBody(
            notes,
            {
                firstRelease: source === sha,
                repositoryUrl,
                tag,
                version: tag.slice(1)
            },
            MAX_GITHUB_RELEASE_BODY_LENGTH
        );
        gh(["release", "create", tag, "--verify-tag", "--title", tag, "--notes-file", "-"], body);
        report("Recovered missing GitHub release " + tag);
    }
    return sha;
}

export function checkRelease({ git, gh, report, repositoryUrl }) {
    const head = git(["rev-parse", "HEAD"]);
    if (reconcileLatestTag(git, gh, report, head, repositoryUrl) === head) {
        report("The current main commit is already released.");
        return false;
    }
    return passedGates(gh, validatedSource(git, head), report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const run = (command, args, input) => execFileSync(command, args, { encoding: "utf8", input }).trim();
    const report = (message) => {
        console.log(message);
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
    };
    const ready = checkRelease({
        git: (args) => run("git", args),
        gh: (args, input) => run("gh", args, input),
        report,
        repositoryUrl: (process.env.GITHUB_SERVER_URL || "https://github.com").replace(/\/$/u, "") + "/" + process.env.GITHUB_REPOSITORY + ".git"
    });
    appendFileSync(process.env.GITHUB_OUTPUT, "ready=" + ready + "\n");
}
