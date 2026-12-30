import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiSearchResult } from "@simulatorlife/autodev-core";

import { navigationPaletteResults, serverResultToPaletteResult } from "../src/components/navigation/CommandPaletteDialog.ts";
import { paletteResultById, paletteResultId } from "../src/components/navigation/palette-result-identity.ts";
import { CANONICAL_NAV_GROUPS } from "../src/lib/navigation.ts";

function workspace(id: string): ControlApiSearchResult {
    return { kind: "workspace", id, title: id, detail: "Workspace", consolePath: `/workspaces/${id}`, matchType: "text" };
}

// Two real workspaces whose names differ only in where the punctuation falls.
const LOOKALIKES = [workspace("fixture/game-one"), workspace("fixture-game/one")].map(serverResultToPaletteResult);

test("each lookalike result is selected by its own id and opens its own route", () => {
    for (const result of LOOKALIKES) assert.equal(paletteResultById(LOOKALIKES, result.id)?.path, result.path);
    assert.equal(new Set(LOOKALIKES.map((result) => result.path)).size, 2);
    assert.equal(paletteResultById(LOOKALIKES, null), null);
    assert.equal(paletteResultById(LOOKALIKES, "command-palette-result-unknown"), null);
});

test("an id is distinct for every kind, case and boundary, and a legal element id", () => {
    const ids = [
        paletteResultId("workspace", "/workspaces/a-b"),
        paletteResultId("workspace", "/workspaces/A-b"),
        paletteResultId("workspace", "/workspaces/a/b"),
        paletteResultId("session", "/workspaces/a-b"),
        paletteResultId("workspace-", "workspaces/a-b"),
        paletteResultId("workspace", "/workspaces/é"),
        ...LOOKALIKES.map((result) => result.id),
        ...navigationPaletteResults().map((result) => result.id)
    ];
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, /^command-palette-result-[0-9a-f]+-[0-9a-f]+$/u);
});

test("the navigation results keep the Console's canonical order", () => {
    assert.deepEqual(
        navigationPaletteResults().map((result) => result.title),
        CANONICAL_NAV_GROUPS.flatMap((group) => [...group.sections])
    );
});
