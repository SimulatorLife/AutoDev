/**
Observe externally initiated ChatGPT work, without claiming native turn
lifecycle or granting execution authority. One observer per gateway pool.
*/
import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";

import { nativeSessionIdentity, type NativeSessionObservation, OBSERVED_WORKSPACE } from "../shared/native-session-observation.ts";

type PostObservation = (observation: NativeSessionObservation) => Promise<void>;

interface ConversationActivity {
    count: number;
    workspace: string | null;
    queue: Promise<void>;
    heartbeat?: NodeJS.Timeout;
}

export interface ChatgptSessionObserver {
    begin(key: string, workspace?: string | null): { sessionId: string; finish(): void } | undefined;
}

const MAX_ACTIVE_CONVERSATIONS = 1024;
const HEARTBEAT_MS = 15_000;

export function createChatgptSessionObserver(post: PostObservation): ChatgptSessionObserver {
    const active = new Map<string, ConversationActivity>();
    return {
        begin(key, workspace = null) {
            if (!isChatgptConversationDigest(key)) return undefined;
            const sessionId = nativeSessionIdentity({
                client: "chatgpt",
                sessionId: key
            });
            if (!sessionId) return undefined;
            const label = workspace !== null && OBSERVED_WORKSPACE.test(workspace) ? workspace : null;
            let activity = active.get(key);
            if (!activity) {
                if (active.size >= MAX_ACTIVE_CONVERSATIONS) return undefined;
                activity = { count: 0, workspace: label, queue: Promise.resolve() };
                active.set(key, activity);
            }
            const entry = activity;
            const isWorkspaceChanged = label !== null && entry.workspace !== label;
            if (isWorkspaceChanged) entry.workspace = label;
            // Preserve ordering across backends and concurrent calls. Observation
            // failure never changes the tool result or blocks backend execution.
            const enqueue = (event: "tool_start" | "tool_stop") => {
                const observedWorkspace = entry.workspace;
                entry.queue = entry.queue
                    .then(() =>
                        post({
                            client: "chatgpt",
                            sessionId: key,
                            event,
                            model: null,
                            workspace: observedWorkspace
                        })
                    )
                    .catch(() => {
                        // The observation endpoint is best effort.
                    });
            };
            entry.count += 1;
            if (entry.count === 1) {
                enqueue("tool_start");
                entry.heartbeat = setInterval(() => enqueue("tool_start"), HEARTBEAT_MS);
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
                    const drained = entry.queue;
                    void drained.then(() => {
                        if (entry.count === 0 && entry.queue === drained && active.get(key) === entry) {
                            active.delete(key);
                        }
                    });
                }
            };
        }
    };
}
