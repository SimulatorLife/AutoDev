import assert from "node:assert/strict";
import test from "node:test";

import { formatCostUsd, formatLatencyMs } from "../src/components/ui/metrics.ts";

test("a cost keeps missing, zero, tiny, sub-cent and ordinary amounts apart", () => {
    assert.equal(formatCostUsd(null), "Not observed");
    assert.equal(formatCostUsd(0), "$0.00");
    assert.equal(formatCostUsd(0.0000004), "<$0.000001");
    assert.equal(formatCostUsd(0.004), "$0.004");
    assert.equal(formatCostUsd(0.0081), "$0.0081");
    assert.equal(formatCostUsd(0.5), "$0.50");
    assert.equal(formatCostUsd(541.080125), "$541.08");
});

test("a latency keeps missing and zero apart and chooses a readable unit", () => {
    assert.equal(formatLatencyMs(null), "Not observed");
    assert.equal(formatLatencyMs(0), "0 ms");
    assert.equal(formatLatencyMs(0.004), "4 µs");
    assert.equal(formatLatencyMs(0.5), "500 µs");
    assert.equal(formatLatencyMs(12.34), "12.3 ms");
    assert.equal(formatLatencyMs(120.4), "120.4 ms");
    assert.equal(formatLatencyMs(1250), "1.3 s");
});
