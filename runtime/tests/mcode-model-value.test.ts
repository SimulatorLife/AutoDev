/**
How the Router selects a model MiniMax Code advertises.

MiniMax Code names a model by an encoded value rather than by the id the
Router allocates, and a custom provider -- the way Lattice is served -- arrives
with a percent-encoded vendor segment and no variant.
*/

import assert from "node:assert/strict";
import test from "node:test";

import { isMcodeModelValueForModel, selectMcodeModelValue } from "../src/acp/mcode-model-value.ts";

test("a MiniMax Code value names the model it carries, decoded", () => {
    assert.equal(isMcodeModelValueForModel("m:minimax:MiniMax-M3.1-Flash:v:thinking", "MiniMax-M3.1-Flash"), true);
    assert.equal(isMcodeModelValueForModel("m:minimax:MiniMax-M3.1-Flash:v:thinking", "MiniMax-M3"), false);
    // A custom provider's vendor segment is percent-encoded, and a model it
    // offers without a variant carries the no-variant marker.
    assert.equal(isMcodeModelValueForModel("m:custom_provider%3Alattice:pylon-vega-gemma4:u", "pylon-vega-gemma4"), true);
    assert.equal(isMcodeModelValueForModel("m:custom_provider%3Alattice:pylon-vega-gemma4:u", "lattice-auto"), false);
    assert.equal(isMcodeModelValueForModel("pylon-vega-gemma4", "pylon-vega-gemma4"), false);
});

test("the selected value wins, then the thinking variant, then any variant", () => {
    const values = ["m:minimax:MiniMax-M3.1-Flash:v:thinking", "m:minimax:MiniMax-M3.1-Flash:v:none-thinking", "m:minimax:MiniMax-M3:v:thinking"];
    assert.equal(
        selectMcodeModelValue(values, "m:minimax:MiniMax-M3.1-Flash:v:none-thinking", "MiniMax-M3.1-Flash"),
        "m:minimax:MiniMax-M3.1-Flash:v:none-thinking"
    );
    assert.equal(selectMcodeModelValue(values, undefined, "MiniMax-M3.1-Flash"), "m:minimax:MiniMax-M3.1-Flash:v:thinking");
    assert.equal(selectMcodeModelValue(values, undefined, "MiniMax-M3"), "m:minimax:MiniMax-M3:v:thinking");
});

test("a custom provider's model is selected by its own encoded value", () => {
    const values = ["m:minimax:MiniMax-M3:v:thinking", "m:custom_provider%3Alattice:pylon-vega-gemma4:u"];
    assert.equal(selectMcodeModelValue(values, undefined, "pylon-vega-gemma4"), "m:custom_provider%3Alattice:pylon-vega-gemma4:u");
    assert.equal(selectMcodeModelValue(values, undefined, "pylon-vega-qwen35-9b"), undefined);
});
