import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { withClickHouseConnectionRetry } from "../../src/clickhouse/retry.ts";

test("ClickHouse transport retries wait for each linear backoff", async (context) => {
  const { timers } = context.mock;
  timers.enable({ apis: ["setTimeout"] });
  const reset = new Error("Connection reset", {
    cause: { code: "ECONNRESET" }
  });
  const attempts: number[] = [];
  const result = withClickHouseConnectionRetry(
    async (attempt) => {
      attempts.push(attempt);
      if (attempt < 2) throw reset;
      return "connected";
    },
    { baseDelayMs: 20 }
  );

  // Let each attempt settle so its retry timer has been scheduled.
  await setImmediate();
  timers.tick(19);
  await setImmediate();
  assert.deepEqual(attempts, [0]);
  timers.tick(1);
  await setImmediate();
  assert.deepEqual(attempts, [0, 1]);

  timers.tick(39);
  await setImmediate();
  assert.deepEqual(attempts, [0, 1]);
  timers.tick(1);
  await setImmediate();
  assert.deepEqual(attempts, [0, 1, 2]);
  assert.equal(await result, "connected");
});
