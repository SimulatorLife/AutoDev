/**
The Router ends its in-process playtesting run control without introducing a
dependency on the playtesting implementation. The run-control owner registers
its lifecycle once; no owner exists when playtesting was never initialized.
*/
interface PlaytestingLifecycle {
    hasOutstandingOperations(): boolean;
    shutdown(): Promise<void>;
}

const playtestingLifecycle: { owner: PlaytestingLifecycle | null } = { owner: null };

export function registerPlaytestingLifecycle(owner: PlaytestingLifecycle): void {
    playtestingLifecycle.owner = owner;
}

export function hasOutstandingPlaytestingOperations(): boolean {
    return playtestingLifecycle.owner?.hasOutstandingOperations() ?? false;
}

export function closePlaytesting(): Promise<void> {
    return playtestingLifecycle.owner?.shutdown() ?? Promise.resolve();
}
