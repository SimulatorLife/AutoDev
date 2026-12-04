import assert from "node:assert/strict";
import test from "node:test";

import { isClickHouseUnavailable } from "./clickhouse-availability.ts";

/**
The shape undici raises when a single address refused the connection.
*/
function fetchFailed(cause: unknown): TypeError {
    return new TypeError("fetch failed", { cause });
}

function connectionError(code: string): Error {
    const error = new Error("connect");
    Object.defineProperty(error, "code", { value: code });
    return error;
}

/**
The shape undici raises when it tried several addresses at once.
*/
function aggregateFetchFailed(code: string): TypeError {
    const connection = connectionError(code);
    const aggregate = new AggregateError([connection], "all failed");
    return fetchFailed(aggregate);
}

test("a refused connection reads as an unavailable ClickHouse, however fetch reported it", () => {
    const refusedConnection = connectionError("ECONNREFUSED");
    const directFetchFailure = fetchFailed(refusedConnection);
    assert.equal(isClickHouseUnavailable(directFetchFailure), true);
    assert.equal(isClickHouseUnavailable(aggregateFetchFailed("ECONNREFUSED")), true);

    const codeOnlyFailure = fetchFailed({ code: "ECONNREFUSED" });
    assert.equal(isClickHouseUnavailable(codeOnlyFailure), true);
});

test("a refused connection buried two causes deep still reads as unavailable", () => {
    const innermost = connectionError("ECONNREFUSED");
    const middle = new Error("connect", { cause: innermost });
    const nested = new TypeError("fetch failed", { cause: middle });
    assert.equal(isClickHouseUnavailable(nested), true);
});

test("only a refused connection counts as an absent ClickHouse", () => {
    // A host that does not resolve is a misconfiguration, not an absent server,
    // and must fail loudly rather than quietly skip.
    assert.equal(isClickHouseUnavailable(aggregateFetchFailed("ENOTFOUND")), false);
    assert.equal(isClickHouseUnavailable(fetchFailed("not an error")), false);
});

test("a real product failure is never mistaken for an absent server", () => {
    assert.equal(isClickHouseUnavailable(new Error("ClickHouse statement failed (507): Not enough memory")), false);
    assert.equal(isClickHouseUnavailable(undefined), false);
    assert.equal(isClickHouseUnavailable("ECONNREFUSED"), false);
});

test("a cause chain that loops cannot hang the guard", () => {
    const looping: { cause?: unknown } = {};
    looping.cause = looping;
    assert.equal(isClickHouseUnavailable(looping), false);
});
