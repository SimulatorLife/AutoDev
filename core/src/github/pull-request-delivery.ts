/**
The merge decision for a pull request AutoDev agents deliver work through.

One GitHub account does all of the work, and GitHub does not let an account
approve its own pull request. A reviewing agent therefore posts an ordinary
comment review whose body starts with a verdict marker, and an agent that
answers a review thread starts its reply with an addressed marker. Anyone can
write a comment, so a marker counts only when AutoDev's own account wrote it.
*/

const COMMIT_SHA = "[0-9a-f]{40}";
const REVIEW_VERDICT_PATTERN = new RegExp(
    String.raw`^<!-- autodev-review v=1 verdict=(approve|request-changes) head=(${COMMIT_SHA}) round=([1-9]\d{0,2}) -->`,
    "u"
);
const ADDRESSED_REPLY_PATTERN = new RegExp(`^<!-- autodev-addressed v=1 commit=(${COMMIT_SHA}) -->`, "u");
const DELIVERY_BRANCH_PATTERN = /^autodev\/[a-z0-9][a-z0-9._-]{0,99}$/u;

/**
How long after its commit a head may have no checks before their absence
means that the repository has none.
*/
export const PULL_REQUEST_CHECK_GRACE_MS = 2 * 60_000;

export type ReviewVerdict = "approve" | "request-changes";

export interface ReviewVerdictMarker {
    readonly verdict: ReviewVerdict;
    /**
    The commit that was reviewed.
    */
    readonly head: string;
    readonly round: number;
}

export function formatReviewVerdict({ verdict, head, round }: ReviewVerdictMarker): string {
    return `<!-- autodev-review v=1 verdict=${verdict} head=${head} round=${round} -->`;
}

export function parseReviewVerdict(body: string): ReviewVerdictMarker | null {
    const [, verdict, head, round] = REVIEW_VERDICT_PATTERN.exec(body) ?? [];
    return verdict && head && round ? { verdict: verdict as ReviewVerdict, head, round: Number(round) } : null;
}

export function formatAddressedReply(commit: string): string {
    return `<!-- autodev-addressed v=1 commit=${commit} -->`;
}

export function parseAddressedReply(body: string): string | null {
    return ADDRESSED_REPLY_PATTERN.exec(body)?.[1] ?? null;
}

/**
Whether a branch is one AutoDev delivers work on.
*/
export function isDeliveryBranch(branch: string): boolean {
    return DELIVERY_BRANCH_PATTERN.test(branch) && !branch.includes("..") && !branch.endsWith(".") && !branch.endsWith(".lock");
}

/**
A review or thread comment, and whether AutoDev's own account wrote it.
*/
export interface PullRequestComment {
    readonly body: string;
    readonly isOwn: boolean;
}

export interface PullRequestReview extends PullRequestComment {
    /**
    The commit the review was submitted against.
    */
    readonly commit: string | null;
}

export interface PullRequestThread {
    readonly id: string;
    readonly path: string;
    /**
    Null when the commented line is no longer in the diff.
    */
    readonly line: number | null;
    readonly isResolved: boolean;
    readonly firstComment: PullRequestComment | null;
    readonly lastComment: PullRequestComment | null;
}

export type PullRequestChecksState = "success" | "pending" | "failure" | "none";

export interface PullRequestCheck {
    readonly name: string;
    readonly conclusion: string;
    readonly url: string | null;
}

/**
What one read of a pull request observed.
*/
export interface PullRequestState {
    readonly number: number;
    readonly url: string;
    readonly isOpen: boolean;
    readonly isDraft: boolean;
    readonly isFromFork: boolean;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly headSha: string;
    readonly headCommittedAt: string;
    readonly mergeable: "mergeable" | "conflicting" | "unknown";
    /**
    GitHub's own review requirement for the pull request, when it has one.
    */
    readonly reviewDecision: "approved" | "changes-requested" | "review-required" | null;
    /**
    Oldest first.
    */
    readonly reviews: readonly PullRequestReview[];
    readonly threads: readonly PullRequestThread[];
    readonly checks: {
        readonly state: PullRequestChecksState;
        readonly failing: readonly PullRequestCheck[];
    };
    /**
    Whether the read reached the end of the reviews, threads and checks.
    */
    readonly isComplete: boolean;
}

export interface MergeGate {
    readonly decision: "merge" | "wait" | "blocked";
    /**
    Everything that stands in the way. Empty when the decision is `merge`.
    */
    readonly reasons: readonly string[];
    /**
    The only commit this decision is about.
    */
    readonly expectedHeadSha: string;
}

interface GateFinding {
    readonly decision: "wait" | "blocked";
    readonly reason: string;
}

const blocked = (reason: string): GateFinding => ({ decision: "blocked", reason });
const waiting = (reason: string): GateFinding => ({ decision: "wait", reason });

function identityFindings(state: PullRequestState, baseBranch: string): GateFinding[] {
    return [
        ...(state.isOpen ? [] : [blocked("the pull request is not open")]),
        ...(state.isDraft ? [blocked("the pull request is a draft")] : []),
        ...(state.isFromFork ? [blocked("the head branch is in a fork")] : []),
        ...(isDeliveryBranch(state.headBranch) ? [] : [blocked(`the head branch ${state.headBranch} is not an autodev/ branch`)]),
        ...(state.baseBranch === baseBranch ? [] : [blocked(`the base branch is ${state.baseBranch}, not ${baseBranch}`)]),
        ...(state.isComplete ? [] : [blocked("the pull request has more reviews, threads or checks than one read covers")]),
        ...(state.mergeable === "conflicting" ? [blocked("the head conflicts with the base branch")] : []),
        ...(state.mergeable === "unknown" ? [waiting("GitHub has not computed whether the head can be merged")] : [])
    ];
}

/**
The latest verdict on the current head. A verdict names the commit it is
about, and must have been submitted against that same commit.
*/
export function currentVerdict(state: PullRequestState): ReviewVerdict | null {
    const verdicts = state.reviews
        .filter((review) => review.isOwn && review.commit === state.headSha)
        .map((review) => parseReviewVerdict(review.body))
        .filter((marker) => marker?.head === state.headSha);
    return verdicts.at(-1)?.verdict ?? null;
}

/**
Whether nobody still has to answer a review thread.
*/
export function isThreadSettled({ isResolved, lastComment }: PullRequestThread): boolean {
    return isResolved || (lastComment?.isOwn === true && parseAddressedReply(lastComment.body) !== null);
}

/**
The number the next verdict carries. A round is one reviewed head, so a second
verdict on the same head stays in its round.
*/
export function nextReviewRound(state: PullRequestState): number {
    const reviewed = state.reviews
        .filter((review) => review.isOwn)
        .map((review) => parseReviewVerdict(review.body)?.head)
        .filter((head) => head !== undefined && head !== state.headSha);
    return new Set(reviewed).size + 1;
}

function reviewFindings(state: PullRequestState): GateFinding[] {
    const verdict = currentVerdict(state);
    const openThreads = state.threads.filter((thread) => !isThreadSettled(thread)).length;
    return [
        ...(state.reviewDecision === "changes-requested" ? [blocked("a reviewer requested changes on GitHub")] : []),
        ...(state.reviewDecision === "review-required" ? [blocked("the repository requires an approving review from another account")] : []),
        ...(verdict === "request-changes" ? [blocked("the review of this head requested changes")] : []),
        ...(verdict === null ? [waiting("this head has no review verdict")] : []),
        ...(openThreads > 0 ? [blocked(`${openThreads} review thread${openThreads === 1 ? " is" : "s are"} neither resolved nor addressed`)] : [])
    ];
}

function checkFindings({ checks, headCommittedAt }: PullRequestState, now: number): GateFinding[] {
    if (checks.state === "success") return [];
    if (checks.state === "pending") return [waiting("checks are still running")];
    if (checks.state === "failure") {
        const names = checks.failing.map((check) => check.name).join(", ");
        return [blocked(names ? `failing checks: ${names}` : "the checks failed")];
    }
    const isNewHead = now - Date.parse(headCommittedAt) < PULL_REQUEST_CHECK_GRACE_MS;
    return [isNewHead ? waiting("no checks have been reported yet") : blocked("the repository reports no checks for this head")];
}

/**
Whether a pull request may be merged, from one read of it.

Anything that needs somebody to act blocks the merge. What only needs time
says to wait.
*/
export function evaluateMergeGate(state: PullRequestState, { baseBranch, now }: { readonly baseBranch: string; readonly now: number }): MergeGate {
    const findings = [...identityFindings(state, baseBranch), ...reviewFindings(state), ...checkFindings(state, now)];
    const isBlocked = findings.some((finding) => finding.decision === "blocked");
    return {
        decision: isBlocked ? "blocked" : findings.length > 0 ? "wait" : "merge",
        reasons: findings.map((finding) => finding.reason),
        expectedHeadSha: state.headSha
    };
}
