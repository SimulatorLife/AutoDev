/**
Shareable, workspace-scoped address state for Playtesting lists and replay.
*/
import { type ControlApiPlaytestingResource, hasControlCharacters, PLAYTESTS_MAX_ANALYSIS_SESSIONS } from "@simulatorlife/autodev-core";

import { type RawQueryValue, singleQueryValue } from "../../lib/routes.ts";

const PLAYTESTING_VIEWS = ["overview", "sessions", "findings", "compare"] as const;
export type PlaytestingView = (typeof PLAYTESTING_VIEWS)[number];
export type PlaytestingLayout = "list" | "grid";

const PLAYTESTING_FILTER_KEYS = [
    "buildSha",
    "status",
    "gameOutcome",
    "severity",
    "batchId",
    "reviewStatus",
    "startedAtFrom",
    "startedAtTo",
    "investigationStatus",
    "verificationStage",
    "evidenceStatus",
    "instrument",
    "approved",
    "q"
] as const;

const FILTERS_BY_VIEW: Readonly<Record<PlaytestingView, ReadonlySet<PlaytestingFilterKey>>> = {
    overview: new Set<PlaytestingFilterKey>(),
    sessions: new Set<PlaytestingFilterKey>(["q", "buildSha", "status", "gameOutcome", "batchId", "reviewStatus", "startedAtFrom", "startedAtTo"]),
    findings: new Set<PlaytestingFilterKey>(["severity", "investigationStatus", "verificationStage", "evidenceStatus"]),
    compare: new Set<PlaytestingFilterKey>()
};
export type PlaytestingFilterKey = (typeof PLAYTESTING_FILTER_KEYS)[number];

function orderedPresentFilterKeys(source: object): PlaytestingFilterKey[] {
    const result: PlaytestingFilterKey[] = [];
    for (const key of PLAYTESTING_FILTER_KEYS) {
        if (Object.hasOwn(source, key)) {
            result.push(key);
        }
    }
    return result;
}

/**
Query keys accepted by each server-filtered Data resource.
*/
export const PLAYTESTING_FILTERS_BY_RESOURCE = {
    batches: ["buildSha", "status"],
    episodes: ["q", "batchId", "buildSha", "status", "gameOutcome", "reviewStatus", "startedAtFrom", "startedAtTo"],
    findings: ["severity", "investigationStatus", "verificationStage", "evidenceStatus"],
    "human-studies": ["instrument", "approved"],
    benchmarks: [],
    experiments: [],
    comparisons: []
} as const satisfies Record<ControlApiPlaytestingResource, readonly PlaytestingFilterKey[]>;

export interface PlaytestingScope {
    readonly view: PlaytestingView;
    readonly layout: PlaytestingLayout;
    readonly workspaceId: string | null;
    readonly filters: Readonly<Partial<Record<PlaytestingFilterKey, string>>>;
    readonly limit: number;
    readonly cursor: string | null;
    readonly step: number | null;
    /**
  Finding to restore focus to when the inspector returns to its source list.
  */
    readonly returnFindingId: string | null;
    /**
  The analyst review whose detail is open in the Findings view.
  */
    readonly selectedReviewId: string | null;
    /**
  The finding whose detail is open in the Findings view.
  */
    readonly selectedFindingId: string | null;
    /**
  The comparison the Compare view shows; null shows the newest one.
  */
    readonly selectedComparisonId: string | null;
    /**
  Focused batch in the live view; bounded so it stays shareable.
  */
    readonly liveBatchId: string | null;
    /**
  Explicit analysis selection; bounded by the same limit Runtime enforces.
  */
    readonly selectedEpisodeIds: readonly string[];
    readonly invalidSelection: boolean;
    readonly invalidQuery: boolean;
}

const DEFAULT_PLAYTESTING_PAGE_SIZE = 50;
export const PLAYTESTING_PAGE_SIZES = [25, 50, 100] as const;
const PLAYTESTING_ROUTE = "/playtesting";
const HASH_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d{0,2}$/u;
const STEP_PATTERN = /^(0|[1-9]\d{0,5})$/u;
const FINDING_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
/**
The shape of a finding id that the Console will ask the Control API for.

The loose pattern above is right for a reference that is only carried
around -- a "return to this finding" marker. A finding the Console is going
to *open* is looked up by id, and the API resolves the canonical id only:
the `finding-` prefix and the fingerprint. An address that names anything
else would resolve to nothing, so the address refuses to carry it.
*/
const SELECTED_FINDING_ID_PATTERN = /^finding-[a-f\d]{64}$/u;
const SELECTED_COMPARISON_ID_PATTERN = /^comparison-[A-Za-z0-9._:-]{1,128}$/u;
/**
Review ids are bounded so the Findings view's address state stays shareable.
*/
const REVIEW_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
/**
Batch ids are bounded so the live view's address state stays shareable.
*/
const BATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

/**
The analysis selection is explicit and bounded. An empty, oversized or
malformed value is refused rather than silently trimmed, so a shared link
either reproduces the operator's selection exactly or says it was invalid.
*/
function parseSessionSelection(value: string | undefined): {
    readonly episodeIds: readonly string[];
    readonly invalid: boolean;
} {
    if (value === undefined) return { episodeIds: [], invalid: false };
    if (value.length === 0 || value.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS * 257) {
        return { episodeIds: [], invalid: true };
    }
    const parts = value.split(",");
    const episodeIds: string[] = [];
    for (const part of parts) {
        if (part.length === 0 || !SESSION_ID_PATTERN.test(part)) return { episodeIds: [], invalid: true };
        if (!episodeIds.includes(part)) episodeIds.push(part);
    }
    if (episodeIds.length === 0 || episodeIds.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS) {
        return { episodeIds: [], invalid: true };
    }
    return { episodeIds, invalid: false };
}

function hasRepeatedValues(value: RawQueryValue): boolean {
    return Array.isArray(value) && value.length > 1;
}

function isView(value: string | undefined): value is PlaytestingView {
    return (PLAYTESTING_VIEWS as readonly (string | undefined)[]).includes(value);
}

function normalizedFilters(
    input: Record<string, RawQueryValue>,
    view: PlaytestingView
): {
    readonly filters: Partial<Record<PlaytestingFilterKey, string>>;
    readonly invalid: boolean;
} {
    const filters: Partial<Record<PlaytestingFilterKey, string>> = {};
    const supported = FILTERS_BY_VIEW[view];
    let isInvalid = false;
    for (const key of orderedPresentFilterKeys(input)) {
        const raw = input[key];
        const candidate = singleQueryValue(raw);
        if (hasRepeatedValues(raw)) isInvalid = true;
        if (!candidate) continue;
        const value = candidate.trim();
        if (value.length === 0 || value.length > 256) {
            isInvalid = true;
            continue;
        }
        if (key === "buildSha" && !HASH_PATTERN.test(value)) {
            isInvalid = true;
            continue;
        }
        if (!supported.has(key)) {
            isInvalid = true;
            continue;
        }
        filters[key] = value;
    }
    return { filters, invalid: isInvalid };
}

function parseLimit(value: string | undefined): {
    readonly limit: number;
    readonly invalid: boolean;
} {
    if (value === undefined) {
        return { limit: DEFAULT_PLAYTESTING_PAGE_SIZE, invalid: false };
    }
    if (!POSITIVE_INTEGER_PATTERN.test(value)) {
        return { limit: DEFAULT_PLAYTESTING_PAGE_SIZE, invalid: true };
    }
    const limit = Number(value);
    return (PLAYTESTING_PAGE_SIZES as readonly number[]).includes(limit)
        ? { limit, invalid: false }
        : { limit: DEFAULT_PLAYTESTING_PAGE_SIZE, invalid: true };
}

function parseStep(value: string | undefined): {
    readonly step: number | null;
    readonly invalid: boolean;
} {
    if (value === undefined) return { step: null, invalid: false };
    if (!STEP_PATTERN.test(value)) return { step: null, invalid: true };
    return { step: Number(value), invalid: false };
}

/**
An id the address selects: the trimmed value when it matches its pattern, and
whether a value was given that did not.
*/
function parseSelectedId(raw: string | undefined, pattern: RegExp): { readonly id: string | null; readonly invalid: boolean } {
    const candidate = raw?.trim() || null;
    const id = candidate !== null && pattern.test(candidate) ? candidate : null;
    return { id, invalid: candidate !== null && id === null };
}

export function parsePlaytestingScope(input: Record<string, RawQueryValue>): PlaytestingScope {
    const rawView = singleQueryValue(input.view);
    const rawLayout = singleQueryValue(input.layout);
    const rawWorkspace = singleQueryValue(input.workspaceId);
    const rawLimit = singleQueryValue(input.limit);
    const rawCursor = singleQueryValue(input.cursor);
    const rawStep = singleQueryValue(input.step);
    const rawReturnFinding = singleQueryValue(input.returnFinding);
    const rawReview = singleQueryValue(input.review);
    const rawFinding = singleQueryValue(input.finding);
    const rawComparison = singleQueryValue(input.comparisonId);
    const rawLiveBatch = singleQueryValue(input.liveBatch);
    const rawSelection = singleQueryValue(input.sessions);
    const view = isView(rawView) ? rawView : "overview";
    const layout = rawLayout === "grid" ? "grid" : "list";
    const isLayoutInvalid = rawLayout !== undefined && !["list", "grid"].includes(rawLayout);
    const parsedFilters = normalizedFilters(input, view);
    const parsedLimit = parseLimit(rawLimit);
    const parsedStep = parseStep(rawStep);
    const workspaceId = rawWorkspace?.trim() || null;
    const cursor = rawCursor?.trim() || null;
    const candidateFindingId = rawReturnFinding?.trim() || null;
    const returnFindingId = candidateFindingId && FINDING_ID_PATTERN.test(candidateFindingId) ? candidateFindingId : null;
    const { id: selectedReviewId, invalid: isReviewInvalid } = parseSelectedId(rawReview, REVIEW_ID_PATTERN);
    const { id: selectedFindingId, invalid: isSelectedFindingInvalid } = parseSelectedId(rawFinding, SELECTED_FINDING_ID_PATTERN);
    const { id: selectedComparisonId, invalid: isComparisonInvalid } = parseSelectedId(rawComparison, SELECTED_COMPARISON_ID_PATTERN);
    const { id: liveBatchId, invalid: isLiveBatchInvalid } = parseSelectedId(rawLiveBatch, BATCH_ID_PATTERN);
    const selection = parseSessionSelection(rawSelection);
    const selectionInvalid = hasRepeatedValues(input.sessions) || selection.invalid;
    const workspaceInvalid = workspaceId !== null && (workspaceId.length > 256 || hasControlCharacters(workspaceId));
    const isCursorInvalid = cursor !== null && cursor.length > 2048;
    const isFindingInvalid = candidateFindingId !== null && returnFindingId === null;

    return {
        view,
        layout,
        workspaceId,
        filters: parsedFilters.filters,
        limit: parsedLimit.limit,
        cursor,
        step: parsedStep.step,
        returnFindingId,
        liveBatchId,
        selectedReviewId,
        selectedFindingId,
        selectedComparisonId,
        selectedEpisodeIds: selection.episodeIds,
        invalidSelection: selectionInvalid,
        invalidQuery:
            hasRepeatedValues(input.view) ||
            hasRepeatedValues(input.layout) ||
            isLayoutInvalid ||
            (rawView !== undefined && !isView(rawView)) ||
            hasRepeatedValues(input.workspaceId) ||
            hasRepeatedValues(input.limit) ||
            hasRepeatedValues(input.cursor) ||
            hasRepeatedValues(input.step) ||
            hasRepeatedValues(input.returnFinding) ||
            hasRepeatedValues(input.review) ||
            hasRepeatedValues(input.finding) ||
            hasRepeatedValues(input.comparisonId) ||
            hasRepeatedValues(input.liveBatch) ||
            selectionInvalid ||
            parsedFilters.invalid ||
            parsedLimit.invalid ||
            parsedStep.invalid ||
            workspaceInvalid ||
            isCursorInvalid ||
            isFindingInvalid ||
            isSelectedFindingInvalid ||
            isComparisonInvalid ||
            isReviewInvalid ||
            isLiveBatchInvalid
    };
}

function parametersForScope(
    scope: PlaytestingScope,
    options: {
        readonly includeCursor?: boolean;
        readonly includeStep?: boolean;
    } = {}
): URLSearchParams {
    const parameters = new URLSearchParams();
    if (scope.view !== "overview") parameters.set("view", scope.view);
    if (scope.layout !== "list") parameters.set("layout", scope.layout);
    if (scope.workspaceId) parameters.set("workspaceId", scope.workspaceId);
    for (const key of orderedPresentFilterKeys(scope.filters)) {
        const value = scope.filters[key];
        if (value) parameters.set(key, value);
    }
    if (scope.limit !== DEFAULT_PLAYTESTING_PAGE_SIZE) {
        parameters.set("limit", String(scope.limit));
    }
    if (options.includeCursor !== false && scope.cursor) {
        parameters.set("cursor", scope.cursor);
    }
    if (options.includeStep !== false && scope.step !== null) {
        parameters.set("step", String(scope.step));
    }
    // The focused live batch is address state, so a refresh or Back returns the
    // operator to the batch they were watching rather than a bare list.
    if (scope.liveBatchId) parameters.set("liveBatch", scope.liveBatchId);
    // The open review is address state too: a shared link, a refresh or Back
    // returns to the same analyst hypothesis rather than a closed list. It only
    // means something in the view that shows reviews.
    if (scope.selectedReviewId && scope.view === "findings") {
        parameters.set("review", scope.selectedReviewId);
    }
    // The open finding is address state for the same reason the open review is:
    // a shared link, a refresh or Back returns to the same finding rather than
    // to a bare list. It only means something in the view that shows findings.
    if (scope.selectedFindingId && scope.view === "findings") {
        parameters.set("finding", scope.selectedFindingId);
    }
    // The comparison shown is address state for the same reason, in the view
    // that shows comparisons.
    if (scope.selectedComparisonId && scope.view === "compare") {
        parameters.set("comparisonId", scope.selectedComparisonId);
    }
    // The selection is address state so a shared link, a refresh or Back
    // reproduces the same set of sessions.
    if (scope.selectedEpisodeIds.length > 0) {
        parameters.set("sessions", scope.selectedEpisodeIds.join(","));
    }
    return parameters;
}

function withQuery(path: string, parameters: URLSearchParams): string {
    const query = parameters.toString();
    return query ? `${path}?${query}` : path;
}

/**
Current view with all active filters and cursor state.
*/
export function playtestingListHref(scope: PlaytestingScope): string {
    return withQuery(PLAYTESTING_ROUTE, parametersForScope(scope));
}

/**
Switching views retains shared filters but resets its independent keyset cursor.
*/
export function playtestingViewHref(scope: PlaytestingScope, view: PlaytestingView): string {
    const supported = FILTERS_BY_VIEW[view];
    const filters: Partial<Record<PlaytestingFilterKey, string>> = {};
    for (const key of supported) {
        const value = scope.filters[key];
        if (value) filters[key] = value;
    }
    const next: PlaytestingScope = {
        ...scope,
        view,
        filters,
        cursor: null,
        step: null,
        // A review detail belongs to the Findings view; leaving it behind keeps the
        // other views' addresses free of a selection they cannot show.
        selectedReviewId: view === "findings" ? scope.selectedReviewId : null,
        // A finding detail belongs to the Findings view for the same reason.
        selectedFindingId: view === "findings" ? scope.selectedFindingId : null,
        selectedComparisonId: view === "compare" ? scope.selectedComparisonId : null
    };
    return withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false }));
}

/**
A keyset page link for the active list; filters remain exactly as selected.
*/
export function playtestingPageHref(scope: PlaytestingScope, cursor: string): string {
    const parameters = parametersForScope(scope, {
        includeCursor: false,
        includeStep: false
    });
    if (cursor) parameters.set("cursor", cursor);
    return withQuery(PLAYTESTING_ROUTE, parameters);
}

/**
Sessions view with exactly this episode preselected for optional analysis.
*/
export function playtestingAnalyzeEpisodeHref(scope: PlaytestingScope, episodeId: string): string {
    return playtestingViewHref({ ...scope, selectedEpisodeIds: [episodeId] }, "sessions");
}

/**
The arrival anchor for an open analyst review.

The link that opens a review names it, so the browser lands on the panel
rather than at the top of a document whose list is fifteen rows long.
*/
export const PLAYTESTING_REVIEW_DETAIL_ANCHOR_ID = "playtesting-review-detail";

/**
The Findings view with one analyst review's detail open.

The detail is address state, so the link is shareable and Back returns to
the list with the same review open rather than closing it.
*/
export function playtestingReviewHref(scope: PlaytestingScope, reviewId: string): string {
    if (!REVIEW_ID_PATTERN.test(reviewId)) {
        return playtestingViewHref(scope, "findings");
    }
    const next: PlaytestingScope = {
        ...scope,
        view: "findings",
        selectedReviewId: reviewId,
        cursor: null,
        step: null
    };
    return (
        withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false })) +
        `#${PLAYTESTING_REVIEW_DETAIL_ANCHOR_ID}`
    );
}

/**
The Findings view with the review detail closed and the filters unchanged.
*/
export function playtestingReviewCloseHref(scope: PlaytestingScope): string {
    const next: PlaytestingScope = { ...scope, selectedReviewId: null };
    return withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false }));
}

/**
The arrival anchor for an open finding.

The link that opens a finding names it, so the browser lands on the panel
rather than at the top of a document whose list is many rows long.
*/
export const PLAYTESTING_FINDING_DETAIL_ANCHOR_ID = "playtesting-finding-detail";

/**
The Findings view with one finding's detail open.

The detail is address state, so the link is shareable and Back returns to
the list with the same finding open rather than closing it.
*/
export function playtestingFindingHref(scope: PlaytestingScope, findingId: string): string {
    if (!SELECTED_FINDING_ID_PATTERN.test(findingId)) {
        return playtestingViewHref(scope, "findings");
    }
    const next: PlaytestingScope = {
        ...scope,
        view: "findings",
        selectedFindingId: findingId,
        // One detail is open at a time: opening a finding from a review closes
        // that review rather than leaving two panels claiming the reader's
        // attention.
        selectedReviewId: null,
        cursor: null,
        step: null
    };
    return (
        withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false })) +
        `#${PLAYTESTING_FINDING_DETAIL_ANCHOR_ID}`
    );
}

/**
The Compare view showing one comparison; the address is shareable and Back
returns to the comparison shown before.
*/
export function playtestingComparisonHref(scope: PlaytestingScope, comparisonId: string): string {
    const next: PlaytestingScope = {
        ...scope,
        view: "compare",
        selectedComparisonId: SELECTED_COMPARISON_ID_PATTERN.test(comparisonId) ? comparisonId : null,
        selectedFindingId: null,
        selectedReviewId: null,
        cursor: null,
        step: null
    };
    return withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false }));
}

/**
The Findings view with the finding detail closed and the filters unchanged.
*/
export function playtestingFindingCloseHref(scope: PlaytestingScope): string {
    const next: PlaytestingScope = { ...scope, selectedFindingId: null };
    return withQuery(PLAYTESTING_ROUTE, parametersForScope(next, { includeCursor: false, includeStep: false }));
}

/**
Full-page episode route preserving the originating list and exact step.
*/
export function playtestingEpisodeHref(scope: PlaytestingScope, episodeId: string, step: number | null = null, returnFindingId?: string): string {
    const parameters = parametersForScope({ ...scope, step }, { includeCursor: true, includeStep: step !== null });
    if (returnFindingId && FINDING_ID_PATTERN.test(returnFindingId)) {
        parameters.set("returnFinding", returnFindingId);
    }
    return withQuery(`${PLAYTESTING_ROUTE}/sessions/${encodeURIComponent(episodeId)}`, parameters);
}

/**
Return to the exact source list and restore the cited finding anchor.
*/
export function playtestingInspectorBackHref(scope: PlaytestingScope): string {
    const href = playtestingListHref({ ...scope, step: null });
    return scope.returnFindingId ? `${href}#finding-${encodeURIComponent(scope.returnFindingId)}` : href;
}

/**
Replace all list filters and reset pagination in one URL transition.
*/
export function playtestingFilterHref(
    scope: PlaytestingScope,
    updates: Partial<Record<PlaytestingFilterKey, string | null>> & {
        readonly workspaceId?: string | null;
        readonly view?: PlaytestingView;
        readonly limit?: number;
    }
): string {
    const filters = { ...scope.filters };
    for (const key of orderedPresentFilterKeys(updates)) {
        const value = updates[key];
        if (value) filters[key] = value;
        else delete filters[key];
    }
    return playtestingListHref({
        ...scope,
        view: updates.view ?? scope.view,
        workspaceId: updates.workspaceId === undefined ? scope.workspaceId : updates.workspaceId,
        limit: updates.limit ?? scope.limit,
        cursor: null,
        step: null,
        filters
    });
}

/**
The scope a form must carry so that submitting it does not quietly undo
what the operator has already chosen.

A GET form rebuilds the query string from its own controls, so anything the
form does not represent is lost when it is submitted. `except` names the
filters the form owns: they are carried by the form's own controls, and
carrying them a second time would submit the same name twice.
*/
export function playtestingPreservedFields(
    scope: PlaytestingScope,
    except: readonly PlaytestingFilterKey[]
): readonly { readonly name: string; readonly value: string }[] {
    const preserved: { name: string; value: string }[] = [];
    if (scope.view !== "overview") preserved.push({ name: "view", value: scope.view });
    if (scope.workspaceId) preserved.push({ name: "workspaceId", value: scope.workspaceId });
    preserved.push({ name: "layout", value: scope.layout });
    for (const key of PLAYTESTING_FILTER_KEYS) {
        if (except.includes(key)) continue;
        const value = scope.filters[key];
        if (value) preserved.push({ name: key, value });
    }
    return preserved;
}
