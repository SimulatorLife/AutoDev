import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    type ObservedProjectCatalog,
    observedProjectCatalogState,
    resolveObservedProjectContext
} from "../src/features/projects/observed-project-context.ts";
import { ObservedProjectCheckoutContext } from "../src/features/projects/ObservedProjectCheckoutContext.ts";

const catalog: ObservedProjectCatalog = {
    readOnly: true,
    status: "available",
    projects: [
        {
            projectId: "project_0123456789abcdef",
            repositoryIds: ["SimulatorLife/AutoDev"],
            checkouts: [
                {
                    checkoutId: "checkout_1111111111111111",
                    checkoutRoot: "/Users/example/AutoDev",
                    branch: "main",
                    identityKind: "git"
                },
                {
                    checkoutId: "checkout_2222222222222222",
                    checkoutRoot: "/Users/example/AutoDev-worktrees/feature",
                    branch: null,
                    identityKind: "git"
                }
            ]
        }
    ]
};

test("observed project context joins exact project IDs, checkout IDs, and checkout roots", () => {
    for (const identity of ["project_0123456789abcdef", "checkout_1111111111111111", "/Users/example/AutoDev"]) {
        const resolution = resolveObservedProjectContext(catalog, identity);
        assert.equal(resolution.identityState, "matched", identity);
        assert.equal(resolution.matches[0]?.project.projectId, "project_0123456789abcdef");
    }
});

test("observed project context does not join repository IDs, path basenames, or other roots", () => {
    for (const identity of ["SimulatorLife/AutoDev", "AutoDev", "/tmp/AutoDev"]) {
        const resolution = resolveObservedProjectContext(catalog, identity);
        assert.equal(resolution.identityState, "unmatched", identity);
        assert.deepEqual(resolution.matches, []);
    }
});

test("available-empty, invalid, and unavailable catalogues remain distinct", () => {
    assert.equal(observedProjectCatalogState({ readOnly: true, status: "available", projects: [] }), "available-empty");
    assert.equal(observedProjectCatalogState({ readOnly: true, status: "invalid", projects: [] }), "invalid");
    assert.equal(observedProjectCatalogState({ readOnly: true, status: "unavailable", projects: [] }), "unavailable");

    for (const status of ["available-empty", "invalid", "unavailable"] as const) {
        const source: ObservedProjectCatalog = {
            readOnly: true,
            status: status === "available-empty" ? "available" : status,
            projects: []
        };
        const markup = renderToStaticMarkup(React.createElement(ObservedProjectCheckoutContext, { catalog: source }));
        assert.match(markup, new RegExp(`data-observed-project-state="${status}"`, "u"));
    }
});

test("a matched project context shows its exact project and checkout facts without controls", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ObservedProjectCheckoutContext, {
            catalog,
            identityValue: "/Users/example/AutoDev"
        })
    );

    assert.match(markup, /data-observed-project-state="matched"/u);
    assert.match(markup, /project_0123456789abcdef/u);
    assert.match(markup, /checkout_1111111111111111/u);
    assert.match(markup, /\/Users\/example\/AutoDev/u);
    assert.match(markup, /Git · main/u);
    assert.doesNotMatch(markup, /<button|<input|<form/u);
});
