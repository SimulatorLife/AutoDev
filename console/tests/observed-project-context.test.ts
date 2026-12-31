import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { WorkspaceCheckouts } from "../src/components/WorkspaceCheckouts.ts";
import {
    type ObservedProjectCatalog,
    recordedWorkspaceLabel,
    resolveObservedProjectContext,
    workspaceIdentityLabels
} from "../src/lib/observed-project-context.ts";

const catalog: ObservedProjectCatalog = {
    readOnly: true,
    status: "available",
    projects: [
        {
            projectId: "project_0123456789abcdef",
            configuredWorkspaceIds: [],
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
    assert.equal(resolveObservedProjectContext({ readOnly: true, status: "available", projects: [] }, "AutoDev").catalogState, "available-empty");
    assert.equal(resolveObservedProjectContext({ readOnly: true, status: "invalid", projects: [] }, "AutoDev").catalogState, "invalid");
    assert.equal(resolveObservedProjectContext({ readOnly: true, status: "unavailable", projects: [] }, "AutoDev").catalogState, "unavailable");

    for (const status of ["available-empty", "invalid", "unavailable"] as const) {
        const source: ObservedProjectCatalog = {
            readOnly: true,
            status: status === "available-empty" ? "available" : status,
            projects: []
        };
        const markup = renderToStaticMarkup(React.createElement(WorkspaceCheckouts, { catalog: source, identityValue: "AutoDev" }));
        assert.match(markup, new RegExp(`data-observed-project-state="${status}"`, "u"));
    }
});

test("a matched project context shows its exact project and checkout facts without controls", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspaceCheckouts, {
            catalog,
            identityValue: "/Users/example/AutoDev"
        })
    );

    assert.match(markup, /data-observed-project-state="matched"/u);
    assert.match(markup, /SimulatorLife\/AutoDev/u);
    assert.doesNotMatch(markup, />project_0123456789abcdef</u);
    assert.match(markup, /checkout_1111111111111111/u);
    assert.match(markup, /\/Users\/example\/AutoDev/u);
    assert.match(markup, /\/Users\/example\/AutoDev<\/code> · main/u);
    assert.doesNotMatch(markup, /<button|<input|<form/u);
});

test("workspace labels never merge historical aliases, ambiguous physical IDs, or unknown workspaces", () => {
    const id = catalog.projects[0]!.projectId;
    const ids = [id, "SimulatorLife/AutoDev", "project_aaaaaaaaaaaaaaaa", ""];
    const names = workspaceIdentityLabels(catalog, ids);
    assert.deepEqual(names.get(id), { label: "SimulatorLife/AutoDev", identified: true });
    assert.equal(names.get("SimulatorLife/AutoDev")?.identified, false);
    assert.equal(names.get("project_aaaaaaaaaaaaaaaa")?.identified, false);
    assert.notEqual(names.get("SimulatorLife/AutoDev")?.label, names.get("project_aaaaaaaaaaaaaaaa")?.label);
    assert.equal(names.get("")?.label, "Not attributed");
    const conflicting = workspaceIdentityLabels({ ...catalog, projects: [catalog.projects[0]!, catalog.projects[0]!] }, [id]);
    assert.equal(conflicting.get(id)?.identified, false);
});

test("a record that names no workspace says so instead of listing every workspace", () => {
    for (const identityValue of [null, undefined, ""]) {
        const markup = renderToStaticMarkup(React.createElement(WorkspaceCheckouts, { catalog, identityValue }));
        assert.match(markup, /data-observed-project-state="unobserved"/u);
        assert.doesNotMatch(markup, /data-observed-checkout/u);
    }
});

test("a session keeps the workspace it recorded, and never shows a bare physical ID", () => {
    assert.equal(recordedWorkspaceLabel(catalog, "/Users/example/AutoDev-worktrees/feature"), "SimulatorLife/AutoDev");
    assert.equal(recordedWorkspaceLabel(catalog, "/elsewhere/AutoDev"), "/elsewhere/AutoDev");
    assert.equal(recordedWorkspaceLabel(catalog, "project-0123456789abcdef"), "Unknown workspace");
});
