import assert from "node:assert/strict";
import test from "node:test";

import { searchObservedSessions } from "../../src/diagnostics/session-search.ts";
import { CHILD, fixture, ROOT } from "./fixture.ts";

test("an exact session id resolves to its observed session with its surface and workspace", () => {
    const f = fixture();
    try {
        const hits = searchObservedSessions({ codexHome: f.home, routerLog: f.routerLog, query: ` ${ROOT} `, limit: 10 });
        assert.equal(hits[0]?.id, ROOT);
        assert.equal(hits[0]?.workspace, "repo");
        assert.equal(hits[0]?.matchType, "exact");
        assert.equal(hits.filter((hit) => hit.matchType === "exact").length, 1);
    } finally {
        f.cleanup();
    }
});

test("a subagent thread id resolves to the root session it belongs to", () => {
    const f = fixture();
    try {
        const [hit] = searchObservedSessions({ codexHome: f.home, routerLog: f.routerLog, query: CHILD, limit: 10 });
        assert.equal(hit?.id, ROOT);
        assert.equal(hit?.matchType, "exact");
    } finally {
        f.cleanup();
    }
});

test("free-form words match recent sessions as text, and unrelated words match nothing", () => {
    const f = fixture();
    try {
        const hits = searchObservedSessions({ codexHome: f.home, routerLog: f.routerLog, query: "repo", limit: 10 });
        assert.equal(hits.length > 0, true);
        assert.equal(
            hits.every((hit) => hit.matchType === "text" && hit.workspace === "repo"),
            true
        );
        assert.deepEqual(searchObservedSessions({ codexHome: f.home, routerLog: f.routerLog, query: "zzzz-nothing", limit: 10 }), []);
    } finally {
        f.cleanup();
    }
});
