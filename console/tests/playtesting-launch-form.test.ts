import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { playtestingGrant, playtestingLimits, readyPlaytestingCapabilities } from "../../runtime/tests/support/playtesting-grant.ts";
import { PlaytestingLaunchForm, PlaytestingLaunchReadinessNotice } from "../src/features/playtesting/PlaytestingLaunchForm.ts";
import { readPlaytestingLimits } from "../src/features/workspaces/PlaytestingLimitFields.ts";

const WORKSPACE_ID = "owner/game";
const FIELD_NAME_COLLATOR = new Intl.Collator("en");

type Capabilities = ReturnType<typeof readyPlaytestingCapabilities>;

function renderForm(capabilities: Capabilities): string {
    return renderToStaticMarkup(
        React.createElement(PlaytestingLaunchForm, {
            capabilities,
            workspaceId: WORKSPACE_ID,
            isLocked: false,
            isStarting: false,
            onLaunch: () => {}
        })
    );
}

function renderReadiness(capabilities: Capabilities | null, failure: string | null = null): string {
    return renderToStaticMarkup(React.createElement(PlaytestingLaunchReadinessNotice, { capabilities, failure, workspaceId: WORKSPACE_ID }));
}

/**
The attributes of the one input with this name and value.
*/
function radio(markup: string, name: string, value: string): string {
    const input = Array.from(markup.matchAll(/<input[^>]*>/gu), ([tag]) => tag).find(
        (tag) => tag.includes(`name="${name}"`) && tag.includes(`value="${value}"`)
    );
    assert.ok(input, `${name}=${value} must be offered`);
    return input;
}

test("only the source Runtime can launch is selectable, and the others say why", () => {
    const markup = renderForm(readyPlaytestingCapabilities(WORKSPACE_ID));
    assert.match(radio(markup, "launchSource", "commit"), /disabled/u);
    assert.match(radio(markup, "launchSource", "working-tree"), /disabled/u);
    assert.match(markup, /has no game sandbox/u);
    assert.match(markup, /Only a game already served at a URL can be played here/u);
    const url = radio(markup, "launchSource", "url");
    assert.match(url, /checked/u);
    assert.doesNotMatch(url, /disabled/u);
    assert.equal(renderReadiness(readyPlaytestingCapabilities(WORKSPACE_ID)), "");
});

test("the Play dialog asks only for the launch source, persona, focus and limits", () => {
    const markup = renderForm(readyPlaytestingCapabilities(WORKSPACE_ID));
    const names = new Set(
        Array.from(markup.matchAll(/<(?:input|select|textarea)[^>]*\bname="([^"]+)"/gu), (match) => match[1]).filter(
            (name): name is string => name !== undefined
        )
    );
    assert.deepEqual(
        [...names].sort(FIELD_NAME_COLLATOR.compare),
        [
            "areasOfFocus",
            "artifactBytesPerEpisode",
            "episodeCount",
            "gameUrl",
            "inputsPerEpisode",
            "launchAttemptsPerEpisode",
            "launchSource",
            "modelCostUsdCentsPerEpisode",
            "persona",
            "toolCallsPerEpisode",
            "wallTimeMs"
        ].sort(FIELD_NAME_COLLATOR.compare)
    );
    assert.doesNotMatch(markup, /policy|scenario|seed|execution mode|game target/iu, "no policy, scenario, seed, mode or target is offered");
});

test("a persona that needs the README is not offered for a URL", () => {
    const markup = renderForm(readyPlaytestingCapabilities(WORKSPACE_ID));
    assert.match(radio(markup, "persona", "readme-informed-player"), /disabled/u);
    assert.match(radio(markup, "persona", "first-time-player"), /checked/u);
});

test("the budgets start at one episode within the grant's limits and cannot ask for more", () => {
    const grant = playtestingGrant(WORKSPACE_ID, { limits: playtestingLimits({ episodeCount: 3 }) });
    const markup = renderForm(readyPlaytestingCapabilities(WORKSPACE_ID, { grant }));
    const episodes = /<input[^>]*name="episodeCount"[^>]*>/u.exec(markup)?.[0] ?? "";
    assert.match(episodes, /max="3"/u);
    assert.match(episodes, /value="1"/u);
    assert.match(/<input[^>]*name="wallTimeMs"[^>]*>/u.exec(markup)?.[0] ?? "", /value="60"/u);
});

test("without a grant the page names what is missing, links to it and starts nothing", () => {
    const capabilities = readyPlaytestingCapabilities(WORKSPACE_ID, { grant: null });
    const notice = renderReadiness(capabilities);
    assert.match(notice, /data-reason="playtesting-grant-required"/u);
    assert.match(notice, /href="\/workspaces\/owner\/game"/u);
    const form = renderForm(capabilities);
    assert.match(/<button[^>]*data-playtesting-launch-submit[^>]*>/u.exec(form)?.[0] ?? "", /disabled=""/u);
    assert.doesNotMatch(form, /name="episodeCount"/u);
});

test("capabilities that could not be read say so", () => {
    assert.match(renderReadiness(null, "Runtime did not answer."), /Runtime did not answer\./u);
});

test("the limits a form states are read in stored units and refused, not clamped, above the ceiling", () => {
    const ceiling = playtestingLimits({ wallTimeMs: 60_000, modelCostUsdCentsPerEpisode: 100 });
    const form = new FormData();
    const stated = {
        episodeCount: "1",
        wallTimeMs: "30",
        inputsPerEpisode: "4",
        toolCallsPerEpisode: "10",
        modelCostUsdCentsPerEpisode: "0.29",
        artifactBytesPerEpisode: "1",
        launchAttemptsPerEpisode: "1"
    };
    for (const [name, value] of Object.entries(stated)) form.set(name, value);
    assert.deepEqual(readPlaytestingLimits(form, ceiling), {
        limits: {
            episodeCount: 1,
            wallTimeMs: 30_000,
            inputsPerEpisode: 4,
            toolCallsPerEpisode: 10,
            modelCostUsdCentsPerEpisode: 29,
            artifactBytesPerEpisode: 1024 * 1024,
            launchAttemptsPerEpisode: 1
        }
    });
    form.set("wallTimeMs", "61");
    assert.deepEqual(readPlaytestingLimits(form, ceiling), { invalid: "Time per episode" });
    form.set("wallTimeMs", "");
    assert.deepEqual(readPlaytestingLimits(form, ceiling), { invalid: "Time per episode" });
});
