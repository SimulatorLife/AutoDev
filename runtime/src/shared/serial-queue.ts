/**
A single-file line for async work, on p-queue's scheduler rather than a
hand-maintained promise tail. Stream owners can await `onIdle()` before
finishing their lifecycle.
*/
import PQueue from "p-queue";

export type SerialQueue = {
    <T>(operation: () => T | PromiseLike<T>): Promise<Awaited<T>>;
    onIdle(): Promise<void>;
};

/**
Runs operations one at a time in call order; a failed operation does not
block the ones queued after it, and each caller receives its own operation's
result or rejection.
*/
export function createSerialQueue(): SerialQueue {
    const queue = new PQueue({ concurrency: 1 });
    return Object.assign(<T>(operation: () => T | PromiseLike<T>): Promise<Awaited<T>> => queue.add(operation) as Promise<Awaited<T>>, {
        onIdle: () => queue.onIdle()
    });
}

/**
One serial queue per key, backed by p-queue's concurrency scheduler.
Equal-priority operations are FIFO; explicit priority may reserve the next turn.

Operations for one key never overlap. Different keys proceed independently;
a rejected operation rejects only its own caller and does not block the next
operation for that key. An idle queue is removed so completed keys do not
accumulate for the lifetime of the Runtime.
*/
export type KeyedSerialQueue = {
    <T>(key: string, operation: () => T | PromiseLike<T>, priority?: number): Promise<Awaited<T>>;
};

export function createKeyedSerialQueue(): KeyedSerialQueue {
    const queues = new Map<string, PQueue>();
    return <T>(key: string, operation: () => T | PromiseLike<T>, priority = 0): Promise<Awaited<T>> => {
        let queue = queues.get(key);
        if (!queue) {
            queue = new PQueue({ concurrency: 1 });
            queues.set(key, queue);
        }

        const result = queue.add(operation, { priority }) as Promise<Awaited<T>>;
        void queue.onIdle().then(() => {
            if (queue.size === 0 && queue.pending === 0 && queues.get(key) === queue) queues.delete(key);
            return undefined;
        });
        return result;
    };
}
