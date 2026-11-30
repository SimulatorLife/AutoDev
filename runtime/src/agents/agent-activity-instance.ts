/**
The Runtime's one live-session authority.

Every observer of a live session writes into this tracker: the Router's
native-session intake records the sessions a host runs on its own, and the
XACPX session manager records the sessions AutoDev runs through ACP or an
opencli site. They share one tracker so the Control API's `liveSessions`
projection -- and with it the Console's live-session table -- cannot disagree
about which sessions are running.

The tracker is a process-wide instance on purpose: a session is live for as
long as any part of the Runtime is still serving it, and a per-caller tracker
would report a session that one observer knows about as absent from the
other.
*/
import {
  createAgentActivityTracker,
  resolveAgentActivityTtlMs
} from "./agent-activity.ts";

export const AGENT_ACTIVITY_TTL_MS = resolveAgentActivityTtlMs();

export const agentActivity = createAgentActivityTracker({
  ttlMs: AGENT_ACTIVITY_TTL_MS
});
