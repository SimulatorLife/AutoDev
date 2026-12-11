/**
A single-file line for async work, on p-queue's scheduler rather than a
hand-maintained promise tail. Stream owners can await `onIdle()` before
finishing their lifecycle.
*/
import PQueue from "p-queue";

type SerialQueue = {
    <T>(operation: () => Promise<T>): Promise<T>;
    onIdle(): Promise<void>;
};

/**
Runs operations one at a time in call order; a failed operation does not
block the ones queued after it, and each caller receives its own operation's
result or rejection.
*/
export function createSerialQueue(): SerialQueue {
    const queue = new PQueue({ concurrency: 1 });
    return Object.assign(<T>(operation: () => Promise<T>): Promise<T> => queue.add(operation) as Promise<T>, { onIdle: () => queue.onIdle() });
}
