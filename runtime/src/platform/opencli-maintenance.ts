/**
The caller's side of a planned OpenCLI browser service replacement.
*/
import { randomUUID } from "node:crypto";

import type { requestOpencliMaintenance } from "../shared/opencli-maintenance.ts";
import type { ServiceDrainOutcome } from "./router-maintenance.ts";

export type OpencliMaintenanceRequest = (
    action: Parameters<typeof requestOpencliMaintenance>[2],
    nonce: string
) => ReturnType<typeof requestOpencliMaintenance>;

/**
Close the browser service to new turns if it is idle, or say why it was left
serving. A busy service is never fenced: its turns can run for hours, and the
Router routes to it until it is replaced.
*/
export async function drainOpencliProxy(request: OpencliMaintenanceRequest): Promise<ServiceDrainOutcome> {
    const nonce = randomUUID();
    const status = await request("drain", nonce);
    if (!status) return { refusal: "the running service offers no verifiable maintenance drain" };
    if (status.drainedFor !== nonce) {
        return { refusal: status.drainedFor ? "another maintenance drain is in progress" : `${status.activeWork} browser operation(s) are running` };
    }
    return {
        lease: {
            pid: status.pid,
            confirm: async () => {
                const current = await request("drain", nonce);
                return current?.drainedFor === nonce && current.pid === status.pid;
            },
            release: async () => {
                await request("release", nonce);
            }
        }
    };
}
