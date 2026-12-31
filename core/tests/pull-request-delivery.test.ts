import assert from "node:assert/strict";
import test from "node:test";

import {
    evaluateMergeGate,
    formatAddressedReply,
    formatReviewVerdict,
    isDeliveryBranch,
    nextReviewRound,
    parseAddressedReply,
    parseReviewVerdict,
    PULL_REQUEST_CHECK_GRACE_MS,
    type PullRequestState,
    type PullRequestThread
} from "../src/github/pull-request-delivery.ts";

const HEAD = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);
const COMMITTED_AT = "2026-12-31T00:00:00Z";
const LATER = Date.parse(COMMITTED_AT) + PULL_REQUEST_CHECK_GRACE_MS;

function verdict(
    kind: "approve" | "request-changes",
    { head = HEAD, isOwn = true, round = 1, ...review }: { head?: string; isOwn?: boolean; round?: number; commit?: string } = {}
) {
    return { body: `${formatReviewVerdict({ verdict: kind, head, round })}\nDetails.`, isOwn, commit: review.commit ?? head };
}

function thread(lastComment: PullRequestThread["lastComment"], isResolved = false): PullRequestThread {
    return { id: "thread", path: "src/login.ts", line: 3, firstComment: null, lastComment, isResolved };
}

function pullRequest(overrides: Partial<PullRequestState> = {}): PullRequestState {
    return {
        number: 7,
        url: "https://github.com/owner/repo/pull/7",
        isOpen: true,
        isDraft: false,
        isFromFork: false,
        baseBranch: "main",
        headBranch: "autodev/fix-login",
        headSha: HEAD,
        headCommittedAt: COMMITTED_AT,
        mergeable: "mergeable",
        reviewDecision: null,
        reviews: [verdict("approve")],
        threads: [],
        checks: { state: "success", failing: [] },
        isComplete: true,
        ...overrides
    };
}

const gate = (overrides: Partial<PullRequestState> = {}, now = LATER) => evaluateMergeGate(pullRequest(overrides), { baseBranch: "main", now });

test("an approved head with passing checks and settled threads may be merged, and only that head", () => {
    const answered = thread({ body: `${formatAddressedReply(HEAD)}\nFixed.`, isOwn: true });
    const resolved = thread(null, true);
    assert.deepEqual(gate({ threads: [answered, resolved] }), { decision: "merge", reasons: [], expectedHeadSha: HEAD });
});

test("a pull request that is not an ordinary AutoDev delivery is blocked", () => {
    const cases: readonly (readonly [Partial<PullRequestState>, RegExp])[] = [
        [{ isOpen: false }, /not open/u],
        [{ isDraft: true }, /draft/u],
        [{ isFromFork: true }, /fork/u],
        [{ headBranch: "feature/login" }, /not an autodev/u],
        [{ baseBranch: "release" }, /base branch is release/u],
        [{ isComplete: false }, /one read covers/u],
        [{ mergeable: "conflicting" }, /conflicts/u],
        [{ reviewDecision: "changes-requested" }, /requested changes on GitHub/u],
        [{ reviewDecision: "review-required" }, /another account/u]
    ];
    for (const [overrides, reason] of cases) {
        const result = gate(overrides);
        assert.equal(result.decision, "blocked", String(reason));
        assert.match(result.reasons.join("; "), reason);
    }
});

test("only AutoDev's own verdict on the current head counts", () => {
    assert.equal(gate({ reviews: [verdict("approve", { isOwn: false })] }).decision, "wait");
    assert.equal(gate({ reviews: [verdict("approve", { head: OLD_HEAD })] }).decision, "wait");
    assert.equal(gate({ reviews: [verdict("approve", { commit: OLD_HEAD })] }).decision, "wait");
    assert.equal(gate({ reviews: [{ body: "Looks good.", isOwn: true, commit: HEAD }] }).decision, "wait");
    const quoted = { ...verdict("approve"), body: `> ${verdict("approve").body}` };
    assert.equal(gate({ reviews: [quoted] }).decision, "wait");
});

test("the latest verdict on a head replaces the earlier one", () => {
    const approve = verdict("approve");
    const refuse = verdict("request-changes", { round: 2 });
    assert.equal(gate({ reviews: [approve, refuse] }).decision, "blocked");
    assert.equal(gate({ reviews: [refuse, approve] }).decision, "merge");
    assert.equal(gate({ reviews: [refuse, approve, verdict("request-changes", { isOwn: false })] }).decision, "merge");
});

test("a review round is one reviewed head", () => {
    const earlier = verdict("request-changes", { head: OLD_HEAD });
    const current = verdict("approve");
    const foreign = verdict("approve", { head: OLD_HEAD, isOwn: false });
    const roundAfter = (...reviews: PullRequestState["reviews"]) => nextReviewRound(pullRequest({ reviews }));
    assert.equal(roundAfter(), 1);
    assert.equal(roundAfter(current), 1, "a second verdict on this head stays in its round");
    assert.equal(roundAfter(earlier, earlier, current), 2);
    assert.equal(roundAfter(foreign), 1);
});

test("a thread is settled by resolving it or by AutoDev's marked reply being its last word", () => {
    const reply = { body: formatAddressedReply(HEAD), isOwn: true };
    assert.equal(gate({ threads: [thread(reply)] }).decision, "merge");
    for (const lastComment of [null, { ...reply, isOwn: false }, { body: "Done.", isOwn: true }]) {
        const result = gate({ threads: [thread(lastComment)] });
        assert.equal(result.decision, "blocked");
        assert.deepEqual(result.reasons, ["1 review thread is neither resolved nor addressed"]);
    }
});

test("running checks wait, failed ones block by name, and missing ones block once the head is not new", () => {
    assert.equal(gate({ checks: { state: "pending", failing: [] } }).decision, "wait");
    const failed = gate({ checks: { state: "failure", failing: [{ name: "gates", conclusion: "FAILURE", url: null }] } });
    assert.deepEqual([failed.decision, failed.reasons], ["blocked", ["failing checks: gates"]]);
    const missing = { checks: { state: "none", failing: [] } } as const;
    assert.equal(gate(missing, LATER - 1).decision, "wait");
    assert.equal(gate(missing).decision, "blocked");
});

test("something to act on outweighs something to wait for, and every reason is reported", () => {
    const result = gate({ mergeable: "unknown", isDraft: true, checks: { state: "pending", failing: [] } });
    assert.equal(result.decision, "blocked");
    assert.equal(result.reasons.length, 3);
});

test("markers are read back as written and refused in any other form", () => {
    const marker = { verdict: "request-changes", head: HEAD, round: 12 } as const;
    assert.deepEqual(parseReviewVerdict(formatReviewVerdict(marker)), marker);
    assert.equal(parseAddressedReply(formatAddressedReply(HEAD)), HEAD);
    const written = formatReviewVerdict(marker);
    for (const body of [` ${written}`, written.replace("v=1", "v=2"), written.replace(HEAD, "abc"), written.replace("round=12", "round=0")]) {
        assert.equal(parseReviewVerdict(body), null, body);
    }
    assert.equal(parseAddressedReply("<!-- autodev-addressed v=1 commit=abc -->"), null);
});

test("a delivery branch is one safe segment under autodev/", () => {
    for (const branch of ["autodev/fix-login", "autodev/1.2_a"]) assert.equal(isDeliveryBranch(branch), true, branch);
    for (const branch of [
        "autodev/",
        "autodev/a/b",
        "autodev/-a",
        "autodev/a..b",
        "autodev/a.",
        "autodev/a.lock",
        "autodev/A",
        "main",
        "x/autodev/a"
    ]) {
        assert.equal(isDeliveryBranch(branch), false, branch);
    }
});
