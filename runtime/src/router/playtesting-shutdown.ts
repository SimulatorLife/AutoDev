/**
The Router stops the playtesting run-control service it hosts when the
process ends.

The architecture policy keeps the Router layer off the playtesting layer,
because the playtesting layer may reach the Router and the reverse edge would
close a cycle. The Router still owns the shutdown: it is the process that
ends, and the playtesting run control is in-process state that must not
outlive it. So the playtesting layer registers its shutdown here, once, when
it creates the run control it owns, and the Router calls whatever is
registered.

Nothing is registered when no run control was ever created, and closing
nothing is exactly what the Router did before the run control existed.
*/
const playtestingShutdown: { handler: (() => Promise<void>) | null } = { handler: null };

/**
Register the playtesting run-control shutdown, or clear it with `null`.
*/
export function setPlaytestingShutdown(handler: (() => Promise<void>) | null): void {
    playtestingShutdown.handler = handler;
}

/**
Stop the playtesting run-control service, if one was registered.
*/
export function closePlaytesting(): Promise<void> {
    const handler = playtestingShutdown.handler;
    return handler === null ? Promise.resolve() : handler();
}
