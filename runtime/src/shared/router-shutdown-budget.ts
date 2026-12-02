/** Default managed Router lifecycle budgets. The outer launchd job must
outlive a candidate startup already in flight and the worker shutdown.
*/
export const ROUTER_WORKER_STARTUP_TIMEOUT_MS = 20_000;
export const ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;
export const ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS =
  Math.ceil(
    (ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS) /
      1000
  ) + 10;
