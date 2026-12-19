import assert from "node:assert/strict";
import test from "node:test";

import { ProviderRefreshLoop } from "../src/providers/provider-refresh-loop.ts";

test("a provider refresh loop starts once and stops permanently", (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    let refreshes = 0;
    const loop = new ProviderRefreshLoop(async () => {
        refreshes += 1;
    }, 10);

    try {
        loop.start();
        loop.start();
        assert.equal(refreshes, 1);

        context.mock.timers.tick(10);
        assert.equal(refreshes, 2);

        loop.stop();
        assert.equal(loop.isStopped, true);
        context.mock.timers.tick(20);
        assert.equal(refreshes, 2);

        loop.start();
        context.mock.timers.tick(20);
        assert.equal(refreshes, 2);
    } finally {
        loop.stop();
    }
});
