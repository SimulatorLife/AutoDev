/**
Exact task, goal and session identifiers, recognised without a schema library.

These predicates are read by the Console's command palette, which every
page ships to the browser. They live apart from the lookup contract in
`execution-lookup.ts` because that module builds its zod schemas at load
time, and a browser bundle that needs only the predicates would otherwise
carry zod and those schemas into every page.
*/

import { parseChatgptConversationReference } from "../usage/chatgpt-conversation-reference.ts";
import { safeAutoDevelopmentSessionId } from "../usage/session-id.ts";

/**
An AutoDev session id: a `local:` or `chatgpt:` namespace and a non-empty
identity after it.
*/
const AUTODEV_SESSION_ID_PATTERN = /^(?:local|chatgpt):\S/u;

const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9-]{0,110}$/u;

/**
MiniMax Code's own session id: `mvs_` followed by the host's session UUID
without its dashes.
*/
const MINIMAX_CODE_SESSION_ID_PATTERN = /^mvs_[0-9a-f]{32}$/iu;

/**
The session id format the UUID-based hosts show their operator: Claude Code
shows the conversation's UUID, and a Codex rollout is filed under its
session's UUID.
*/
const PROVIDER_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function exactTaskId(value: string): string | null {
    const id = value.trim();
    return TASK_ID_PATTERN.test(id) ? id : null;
}

export function exactGoalId(value: string): string | null {
    const reference = parseChatgptConversationReference(value);
    return reference?.kind === "conversation" && reference.source === "uuid" ? reference.uuid : null;
}

/**
The session id an operator can paste into a lookup.

Every supported host shows its operator a session id of its own: MiniMax
Code shows `mvs_...`, Claude Code and Codex show a UUID, and AutoDev's own
delegated sessions are `child-<role>-<hex>`. A host-native session's
internal identity namespaces the host's id by the client that owns it, and
an operator who copied that identity pastes it as it stands.

The predicate reads the *shape* of the text only. It never claims that a
session exists: the lookup that follows is what resolves the id against
observed evidence, and an id that matches nothing says so.
*/
export function exactSessionId(value: string): string | null {
    const id = value.trim();
    if (!id) return null;
    if (id.startsWith("native:") || id.startsWith("child-")) {
        return safeAutoDevelopmentSessionId(id) === id ? id : null;
    }
    if (MINIMAX_CODE_SESSION_ID_PATTERN.test(id) || PROVIDER_SESSION_ID_PATTERN.test(id)) return id;
    return null;
}

/**
Any session id a search can resolve exactly: a host session id
(`exactSessionId`) or an AutoDev session id (`local:`/`chatgpt:`).
*/
export function exactSessionReference(value: string): string | null {
    const id = value.trim();
    const hostSessionId = exactSessionId(id);
    if (hostSessionId !== null) return hostSessionId;
    return AUTODEV_SESSION_ID_PATTERN.test(id) && safeAutoDevelopmentSessionId(id) === id ? id : null;
}

/**
Whether free-form search input is itself an execution identifier.

Search infers what the operator typed from its shape: a delegated task id, a
goal or session id (`exactSessionReference`), or a ChatGPT conversation
reference (including a rejected one, which is still a reference and must not
fall through to a text search). Such input resolves to one execution
destination rather than to catalog text matches.
*/
export function isExactExecutionReference(value: string): boolean {
    return exactTaskId(value) !== null || exactSessionReference(value) !== null || parseChatgptConversationReference(value) !== null;
}

/**
The Console Usage page for one goal, delegated task or session: the
destination every execution search result and lookup links to.
*/
export function usageExecutionPath(key: "goalId" | "taskId" | "sessionId", id: string): string {
    return `/usage?${new URLSearchParams({ [key]: id }).toString()}`;
}
