import assert from "node:assert/strict";
import test from "node:test";

import { isMcodeModelValueForModel, mcodeVariantEffort, parseMcodeModelValue, selectMcodeModelValue } from "../src/shared/mcode-model-value.ts";

test("MiniMax Code advertises qualified model values with optional variants", () => {
    assert.deepEqual(parseMcodeModelValue("minimax/MiniMax-M3.1-Flash"), {
        provider: "minimax",
        model: "MiniMax-M3.1-Flash",
        variant: null
    });
    assert.deepEqual(parseMcodeModelValue("minimax/MiniMax-M3.1-Flash#thinking"), {
        provider: "minimax",
        model: "MiniMax-M3.1-Flash",
        variant: "thinking"
    });
    assert.equal(isMcodeModelValueForModel("minimax/MiniMax-M3.1-Flash#thinking", "MiniMax-M3", "minimax"), false);
    assert.equal(isMcodeModelValueForModel("custom_provider:lattice/pylon-qwen4-35b-a3b", "pylon-qwen4-35b-a3b", "lattice"), true);
    for (const value of ["MiniMax-M3", "/MiniMax-M3", "minimax/", "minimax/#thinking", "minimax/MiniMax-M3#"]) {
        assert.equal(parseMcodeModelValue(value), null);
    }
});

test("prefer an advertised thinking variant for explicit reasoning effort without changing the model", () => {
    const thinking = "minimax/MiniMax-M3.1-Flash#thinking";
    const nonThinking = "minimax/MiniMax-M3.1-Flash#none-thinking";
    const other = "minimax/MiniMax-M3";
    const values = [thinking, nonThinking, other];
    assert.equal(selectMcodeModelValue(values, nonThinking, "MiniMax-M3.1-Flash", "minimax"), nonThinking);
    assert.equal(selectMcodeModelValue(values, nonThinking, "MiniMax-M3.1-Flash", "minimax", "high"), thinking);
    assert.equal(selectMcodeModelValue(values, undefined, "MiniMax-M3.1-Flash", "minimax"), thinking);
    assert.equal(selectMcodeModelValue(values, undefined, "MiniMax-M3", "minimax", "high"), other);
});

test("an effort of none takes the non-thinking variant, and a variant states only the effort it stands for", () => {
    const thinking = "minimax/MiniMax-M3#thinking";
    const nonThinking = "minimax/MiniMax-M3#none-thinking";
    assert.equal(selectMcodeModelValue([nonThinking, thinking], thinking, "MiniMax-M3", "minimax", "none"), nonThinking);
    assert.equal(selectMcodeModelValue([nonThinking, thinking], undefined, "MiniMax-M3", "minimax", "none"), nonThinking);
    assert.equal(selectMcodeModelValue([thinking], thinking, "MiniMax-M3", "minimax", "none"), thinking);
    assert.equal(mcodeVariantEffort(thinking), "high");
    assert.equal(mcodeVariantEffort(nonThinking), "none");
    assert.equal(mcodeVariantEffort("minimax/MiniMax-M3"), null);
    assert.equal(mcodeVariantEffort("minimax/MiniMax-M3#toString"), null);
});

test("model selection cannot cross the allocated provider even when model IDs collide", () => {
    const native = "minimax/shared-model#thinking";
    const lattice = "custom_provider:lattice/shared-model";
    const other = "custom_provider:other/shared-model";
    const apiKey = "minimax_api/shared-model";
    assert.equal(selectMcodeModelValue([native, other, lattice], native, "shared-model", "lattice"), lattice);
    assert.equal(selectMcodeModelValue([native, apiKey, lattice], lattice, "shared-model", "minimax"), native);
    assert.equal(selectMcodeModelValue([native, other], native, "shared-model", "lattice"), undefined);
    assert.equal(selectMcodeModelValue([apiKey], undefined, "shared-model", "minimax"), undefined);
});
