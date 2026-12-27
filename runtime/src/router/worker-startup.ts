/**
Send only phase evidence to this worker's actual IPC supervisor; this is
not readiness and never renews the supervisor's bounded startup deadline.
*/
type WorkerStartupStage = "module_load_started" | "module_loaded" | "listener_start" | "shared_state" | "xacpx_ipc";

export function reportWorkerStartupStage(stage: WorkerStartupStage): void {
    const generationId = process.env.AUTODEV_ROUTER_WORKER_GENERATION?.trim();
    if (!generationId || !process.connected || !process.send) return;
    process.send({ type: "autodev-router-worker-stage", generationId, stage }, () => {});
}
