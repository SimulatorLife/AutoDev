import { createSerialQueue } from "../shared/serial-queue.ts";
import { getDefaultPersistenceManager } from "./persistence/index.ts";

/**
Serializes every Runtime-owned mutation of persisted Router state so a
rollback can never overwrite a concurrent update.
*/
export const serializeRouterStateMutation = createSerialQueue();

/**
Persist the current Router policy before a mutation reports success.
*/
export async function persistRoutingPolicy(): Promise<void> {
    const persisted = await getDefaultPersistenceManager().persistNow();
    if (!persisted) throw new Error("Routing policy persistence failed.");
}
