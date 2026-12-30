import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createWorkerRetirementFence } from "../src/router/worker-retirement.ts";

test("worker retirement waits for both the accepted handler and its response, then permanently fences both listeners", async (t) => {
    let hasOtherOperations = true;
    const fence = createWorkerRetirementFence(() => !hasOtherOperations);
    const handlerRelease = Promise.withResolvers<void>();
    const heldResponse = Promise.withResolvers<ServerResponse>();
    let admissions = 0;
    const main = createServer((request, response) =>
        fence.dispatch(request, response, async () => {
            admissions += 1;
            response.end("accepted");
            await handlerRelease.promise;
        })
    );
    const control = createServer((request, response) =>
        fence.dispatch(request, response, async () => {
            admissions += 1;
            response.write("waiting");
            heldResponse.resolve(response);
        })
    );
    for (const server of [main, control]) server.listen(0, "127.0.0.1");
    await Promise.all([once(main, "listening"), once(control, "listening")]);
    t.after(async () => {
        handlerRelease.resolve();
        await Promise.all(
            [main, control].map(async (server) => {
                server.closeAllConnections();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            })
        );
    });
    const mainAddress = main.address();
    const controlAddress = control.address();
    assert.ok(mainAddress && typeof mainAddress !== "string");
    assert.ok(controlAddress && typeof controlAddress !== "string");
    const mainUrl = `http://127.0.0.1:${mainAddress.port}`;
    const controlUrl = `http://127.0.0.1:${controlAddress.port}`;

    assert.equal(fence.tryClose("first-probe"), false, "other owners may still receive follow-ups after a busy probe");
    assert.equal(await (await fetch(mainUrl)).text(), "accepted");
    hasOtherOperations = false;
    assert.equal(fence.tryClose("first-probe"), false, "an HTTP reply does not settle its asynchronous handler");
    const waitingResponse = await fetch(controlUrl);
    const stream = waitingResponse.body!.getReader();
    assert.match(new TextDecoder().decode((await stream.read()).value), /waiting/u);
    handlerRelease.resolve();
    await setImmediate();
    assert.equal(fence.tryClose("first-probe"), false, "a completed handler may still own its open response");
    (await heldResponse.promise).end("complete");
    assert.match(new TextDecoder().decode((await stream.read()).value), /complete/u);
    assert.equal((await stream.read()).done, true);
    assert.equal(admissions, 2);
    assert.equal(fence.tryClose("first-probe"), true);
    assert.equal(fence.isClosed(), true);
    for (const url of [mainUrl, controlUrl]) {
        const refused = await fetch(url);
        assert.equal(refused.status, 503);
        assert.deepEqual(await refused.json(), { error: { code: "router_draining", retryable: true } });
    }
    assert.equal(admissions, 2, "no callback can admit work once the retirement fence acknowledges");
    assert.equal(fence.tryClose("new-probe"), true);
    assert.equal(fence.release("first-probe"), false, "a stale release cannot undo a newer authenticated fence");
    assert.equal(fence.isClosed(), true);
    assert.equal(fence.release("new-probe"), true, "only the matching tentative fence may reopen after failed shared admission");
    assert.equal(fence.isClosed(), false);
    assert.equal(await (await fetch(mainUrl)).text(), "accepted");
});

test("unavailable operation-owner evidence cannot establish a retirement fence", () => {
    let isOwnerAvailable = false;
    const fence = createWorkerRetirementFence(() => {
        if (!isOwnerAvailable) throw new Error("owner evidence unavailable");
        return true;
    });
    assert.equal(fence.tryClose("first-probe"), false);
    assert.equal(fence.isClosed(), false);
    isOwnerAvailable = true;
    assert.equal(fence.tryClose("first-probe"), true);
});
