/**
Observe externally initiated ChatGPT work, without claiming native turn
lifecycle or granting execution authority. One observer per gateway pool.
*/
import { isChatgptConversationDigest, mergeNativeWorkspaceObservation, NATIVE_TOOL_HEARTBEAT_MS } from "@simulatorlife/autodev-core";

import {
    nativeSessionIdentity,
    type NativeSessionObservation,
    OBSERVED_WORKSPACE,
    type ObservedWorkspaceBinding
} from "../shared/native-session-observation.ts";
import { createSerialQueue, type SerialQueue } from "../shared/serial-queue.ts";

type PostObservation = (observation: NativeSessionObservation) => Promise<void>;

interface ConversationActivity {
    count: number;
    workspace: string | null;
    workspaceBinding?: ObservedWorkspaceBinding;
    queue: SerialQueue;
    heartbeat?: NodeJS.Timeout;
}

export interface ChatgptSessionObserver {
    begin(key: string, workspace?: string | null, workspaceBinding?: ObservedWorkspaceBinding): { sessionId: string; finish(): void } | undefined;
}

const MAX_ACTIVE_CONVERSATIONS = 1024;

/**
The observer declines a conversation that is not an admitted ChatGPT
conversation. The decline is a named value so every path of `begin` states a
value: the session it opened, or the decline.
*/
const NO_OBSERVED_SESSION = undefined;

export function createChatgptSessionObserver(post: PostObservation): ChatgptSessionObserver {
    const active = new Map<string, ConversationActivity>();
    return {
        begin(key, workspace, workspaceBinding) {
            if (!isChatgptConversationDigest(key)) return NO_OBSERVED_SESSION;
            const sessionId = nativeSessionIdentity({
                client: "chatgpt",
                sessionId: key
            });
            if (!sessionId) return NO_OBSERVED_SESSION;
            const label = typeof workspace === "string" && OBSERVED_WORKSPACE.test(workspace) ? workspace : null;
            let activity = active.get(key);
            if (!activity) {
                if (active.size >= MAX_ACTIVE_CONVERSATIONS) return NO_OBSERVED_SESSION;
                activity = { count: 0, workspace: null, queue: createSerialQueue() };
                active.set(key, activity);
            }
            const entry = activity;
            const next = mergeNativeWorkspaceObservation(
                { workspace: entry.workspace, ...(entry.workspaceBinding && { workspaceBindingObserved: true }) },
                { workspace: label, ...(workspaceBinding && { workspaceBindingObserved: true }) }
            );
            const isWorkspaceChanged =
                entry.workspace !== next.workspace ||
                (workspaceBinding !== undefined &&
                    (entry.workspaceBinding?.role !== workspaceBinding.role || entry.workspaceBinding.session !== workspaceBinding.session));
            entry.workspace = next.workspace;
            if (workspaceBinding) entry.workspaceBinding = workspaceBinding;
            // Preserve ordering across backends and concurrent calls. Observation
            // failure never changes the tool result or blocks backend execution.
            const enqueue = (event: "tool_start" | "tool_stop") => {
                const observedWorkspace = entry.workspace;
                const observedBinding = entry.workspaceBinding;
                void entry.queue(async () => {
                    try {
                        await post({
                            client: "chatgpt",
                            sessionId: key,
                            event,
                            model: null,
                            provider: null,
                            workspace: observedWorkspace,
                            ...(observedBinding && { workspaceBinding: observedBinding })
                        });
                    } catch {
                        // The observation endpoint is best effort.
                    }
                });
            };
            entry.count += 1;
            if (entry.count === 1) {
                enqueue("tool_start");
                entry.heartbeat = setInterval(() => enqueue("tool_start"), NATIVE_TOOL_HEARTBEAT_MS);
                entry.heartbeat.unref();
            } else if (isWorkspaceChanged) {
                // A newly admitted call can enrich an overlapping unbound control
                // observation. Publish the verified label without waiting for heartbeat.
                enqueue("tool_start");
            }
            let isFinished = false;
            return {
                sessionId,
                finish() {
                    if (isFinished) return;
                    isFinished = true;
                    entry.count -= 1;
                    if (entry.count !== 0) return;
                    clearInterval(entry.heartbeat);
                    enqueue("tool_stop");
                    void entry.queue.onIdle().then(() => {
                        if (entry.count === 0 && active.get(key) === entry) {
                            active.delete(key);
                        }
                        return undefined;
                    });
                }
            };
        }
    };
}
