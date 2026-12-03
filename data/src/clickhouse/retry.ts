/**
Connection-level retry shared by every ClickHouse read and write path.

The OpenLIT stack talks to ClickHouse over plain HTTP, so a dropped socket
is an ordinary transport failure rather than a data error. Both the
statement client and the evaluation repository need the same behaviour:
retry a connection reset, refusal, or timeout, and surface anything else to
the caller unchanged. Keeping the policy in one place stops the two paths
from drifting apart on which failures are retryable.

Cockatiel owns the retry mechanics: how many attempts are made, how long
each waits, and that a wait ends before the next attempt starts. What stays
here is the decision the mechanics cannot make -- which failures are worth
retrying at all -- and the schedule the attempts follow.
*/

import { handleWhen, IterableBackoff, retry } from "cockatiel";

/**
Syscall codes that mean the connection itself failed, not the statement.
*/
const RETRYABLE_SYSCALL_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]);

export interface ClickHouseRetryOptions {
    /**
  Additional attempts made after the first one fails. Defaults to 2.
  */
    readonly maxRetries?: number;
    /**
  Base delay in milliseconds; the wait grows linearly with the attempt.
  */
    readonly baseDelayMs?: number;
}

/**
True when a failure is a connection-level transport error worth retrying.

The code is read from the error's `cause`, which is where Node surfaces the
underlying syscall failure for `fetch` rejections.
*/
function isRetryableClickHouseTransportError(error: unknown): boolean {
    const cause = (error as { readonly cause?: unknown } | null | undefined)?.cause;
    const code = (cause as { readonly code?: unknown } | null | undefined)?.code;
    return typeof code === "string" && RETRYABLE_SYSCALL_CODES.has(code);
}

/**
The waits between attempts: the base delay, then twice it, then three times
it. The wait grows with the attempt, so a socket that keeps resetting backs
off instead of being hammered.
*/
function linearBackoffDelays(baseDelayMs: number, attempts: number): number[] {
    return Array.from({ length: Math.max(attempts, 1) }, (_, index) => baseDelayMs * (index + 1));
}

/**
Run `operation` and retry it while it fails with a retryable transport
error, up to `maxRetries` additional attempts.

Attempts are sequential by design: a retry must observe the previous
attempt's outcome before the next request starts, so a reset socket is never
raced by a second in-flight statement.
*/
export function withClickHouseConnectionRetry<T>(operation: (attempt: number) => Promise<T>, options: ClickHouseRetryOptions = {}): Promise<T> {
    const maxRetries = options.maxRetries ?? 2;
    const baseDelayMs = options.baseDelayMs ?? 100;
    const policy = retry(handleWhen(isRetryableClickHouseTransportError), {
        maxAttempts: maxRetries,
        backoff: new IterableBackoff(linearBackoffDelays(baseDelayMs, maxRetries))
    });
    return policy.execute((context) => operation(context.attempt));
}
