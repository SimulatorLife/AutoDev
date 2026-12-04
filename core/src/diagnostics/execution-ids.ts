/**
Exact task and goal identifiers, recognised without a schema library.

These predicates are read by the Console's command palette, which every
page ships to the browser. They live apart from the lookup contract in
`execution-lookup.ts` because that module builds its zod schemas at load
time, and a browser bundle that needs only the predicates would otherwise
carry zod and those schemas into every page.
*/

import { parseChatgptConversationReference } from "../usage/chatgpt-conversation-reference.ts";

const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9-]{0,110}$/u;

export function exactTaskId(value: string): string | null {
    const id = value.trim();
    return TASK_ID_PATTERN.test(id) ? id : null;
}

export function exactGoalId(value: string): string | null {
    const reference = parseChatgptConversationReference(value);
    return reference?.kind === "conversation" && reference.source === "uuid" ? reference.uuid : null;
}
