const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
Close a service on the first stop signal, and keep listening until it is
closed.

The listener has to outlast the signal. While a child process runs, the
subprocess library listens too, and sends the signal again to end this process
when it finds no other listener. A one-shot listener is already gone by then,
so the service would die part-way through its own close.

Returns the function that stops listening, for a caller whose process goes on.
*/
export function onStopSignal(stop: () => void): () => void {
    let isRequested = false;
    const listener = (): void => {
        if (isRequested) return;
        isRequested = true;
        stop();
    };
    for (const signal of STOP_SIGNALS) process.on(signal, listener);
    return () => {
        for (const signal of STOP_SIGNALS) process.off(signal, listener);
    };
}
