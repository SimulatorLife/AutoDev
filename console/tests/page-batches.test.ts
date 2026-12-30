import assert from "node:assert/strict";
import { test } from "node:test";

import { measureInPageBatches } from "../e2e/page-batches.ts";

function countingBrowser() {
    const counts = { open: 0, peak: 0, opened: 0 };
    return {
        counts,
        openPage: async () => {
            counts.open += 1;
            counts.opened += 1;
            counts.peak = Math.max(counts.peak, counts.open);
            return {
                close: async () => {
                    counts.open -= 1;
                }
            };
        }
    };
}

for (const size of [1, 4]) {
    test(`measures every item in order with at most ${size} pages open`, async () => {
        const { counts, openPage } = countingBrowser();
        const items = Array.from({ length: 10 }, (_, index) => index);
        const results = await measureInPageBatches(items, size, openPage, async (_page, item) => {
            await new Promise((resolve) => setImmediate(resolve));
            return item * 2;
        });
        assert.deepEqual(
            results,
            items.map((item) => item * 2)
        );
        assert.deepEqual(counts, { open: 0, peak: size, opened: 10 });
    });
}

test("closes the batch and opens no further pages when a measurement fails", async () => {
    const { counts, openPage } = countingBrowser();
    await assert.rejects(
        measureInPageBatches([0, 1, 2, 3], 2, openPage, async (_page, item) => {
            if (item === 1) throw new Error("page failed");
        }),
        /page failed/u
    );
    assert.deepEqual(counts, { open: 0, peak: 2, opened: 2 });
});

test("closes the pages already open when the next one cannot open", async () => {
    const { counts, openPage } = countingBrowser();
    await assert.rejects(
        measureInPageBatches(
            [0, 1],
            2,
            async () => {
                if (counts.opened === 1) throw new Error("browser refused");
                return openPage();
            },
            async () => {}
        ),
        /browser refused/u
    );
    assert.equal(counts.open, 0);
});
