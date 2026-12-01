/**
 * Observe externally initiated ChatGPT work, without claiming native turn
 * lifecycle or granting execution authority. One observer per gateway pool.
 */
import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";

import {
  nativeSessionIdentity,
  type NativeSessionObservation
} from "../shared/native-session-observation.ts";

type PostObservation = (observation: NativeSessionObservation) => Promise<void>;

interface ConversationActivity {
  count: number;
  workspace: string | null;
  queue: Promise<void>;
  heartbeat?: NodeJS.Timeout;
}

export interface ChatgptSessionObserver {
  begin(
    key: string,
    workspace?: string | null
  ): { sessionId: string; finish(): void } | undefined;
}

const MAX_ACTIVE_CONVERSATIONS = 1024;
const HEARTBEAT_MS = 15_000;

export function createChatgptSessionObserver(
  post: PostObservation
): ChatgptSessionObserver {
  const active = new Map<string, ConversationActivity>();
  return {
    begin(key, workspace = null) {
      if (!isChatgptConversationDigest(key)) return undefined;
      const sessionId = nativeSessionIdentity({
        client: "chatgpt",
        sessionId: key
      });
      if (!sessionId) return undefined;
      let activity = active.get(key);
      if (!activity) {
        if (active.size >= MAX_ACTIVE_CONVERSATIONS) return undefined;
        activity = { count: 0, workspace, queue: Promise.resolve() };
        active.set(key, activity);
      } else if (workspace !== null) {
        activity.workspace = workspace;
      }
      const entry = activity;
      // Preserve ordering across backends and concurrent calls. Observation
      // failure never changes the tool result or blocks backend execution.
      const enqueue = (event: "tool_start" | "tool_stop") => {
        entry.queue = entry.queue
          .then(() => post({
            client: "chatgpt",
            sessionId: key,
            event,
            model: null,
            workspace: entry.workspace
          }))
          .catch(() => {
            // The observation endpoint is best effort.
          });
      };
      entry.count += 1;
      if (entry.count === 1) {
        enqueue("tool_start");
        entry.heartbeat = setInterval(() => enqueue("tool_start"), HEARTBEAT_MS);
        entry.heartbeat.unref();
      }
      let finished = false;
      return {
        sessionId,
        finish() {
          if (finished) return;
          finished = true;
          entry.count -= 1;
          if (entry.count !== 0) return;
          clearInterval(entry.heartbeat);
          enqueue("tool_stop");
          const drained = entry.queue;
          void drained.then(() => {
            if (
              entry.count === 0 &&
              entry.queue === drained &&
              active.get(key) === entry
            ) {
              active.delete(key);
            }
          });
        }
      };
    }
  };
}
