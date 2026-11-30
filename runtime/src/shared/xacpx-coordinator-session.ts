import { isRecord } from "@simulatorlife/autodev-core";

function sessionId(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

/**
The ingress and worker must resolve the same coordinator from each RPC.
*/
export function orchestrationCoordinatorSession(
  method: string | undefined,
  parameters: unknown
): string | null {
  if (!isRecord(parameters)) return null;
  switch (method) {
    case "delegate.request": {
      return sessionId(parameters.sourceHandle);
    }
    case "task.list": {
      const filter = isRecord(parameters.filter)
        ? parameters.filter
        : parameters;
      return sessionId(filter.coordinatorSession);
    }
    case "coordinator.close":
    case "coordinator.unregister_external": {
      return sessionId(parameters.coordinatorSession ?? parameters.sourceHandle);
    }
    case "task.cancel": {
      return (
        sessionId(parameters.coordinatorSession) ?? sessionId(parameters.sourceHandle)
      );
    }
    case "coordinator.register_external":
    case "group.new":
    case "task.get":
    case "task.watch":
    case "task.approve":
    case "agent.list":
    case "agent.send": {
      return sessionId(parameters.coordinatorSession);
    }
    default: {
      return null;
    }
  }
}
