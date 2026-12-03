/**
A single-file line for async work, on p-queue's scheduler rather than a
hand-maintained promise tail.
*/
import PQueue from "p-queue";

/**
Runs operations one at a time in call order; a failed operation does not
block the ones queued after it, and each caller receives its own operation's
result or rejection.
*/
export function createSerialQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
    const queue = new PQueue({ concurrency: 1 });
    return <T>(operation: () => Promise<T>): Promise<T> => queue.add(operation) as Promise<T>;
}
