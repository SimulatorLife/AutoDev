/** Default managed Router lifecycle budgets. The outer launchd job must
outlive a candidate startup already in flight and the worker shutdown.
*/
export const ROUTER_WORKER_STARTUP_TIMEOUT_MS = 20_000;
export const ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS = 5000;
export const ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;
/** Client timeout for `/v1/generations` and `/v1/rollback`: covers one
already-queued worker startup plus this request's own startup, verification,
and bounded startup-failure cleanup.
*/
export const ROUTER_INGRESS_ACTIVATION_CLIENT_TIMEOUT_MS =
    (ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS) * 2 + 10_000;
export const ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS = Math.ceil((ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS) / 1000) + 10;
