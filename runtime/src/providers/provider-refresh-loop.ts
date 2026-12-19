/**
Owns the periodic refresh timer and stopped state shared by provider services.
*/
export class ProviderRefreshLoop {
    private refreshTimer: ReturnType<typeof setInterval> | null = null;
    private stopped = false;
    private readonly refresh: () => Promise<void>;
    private readonly refreshIntervalMs: number;

    constructor(refresh: () => Promise<void>, refreshIntervalMs: number) {
        this.refresh = refresh;
        this.refreshIntervalMs = refreshIntervalMs;
    }

    get isStopped(): boolean {
        return this.stopped;
    }

    start(): void {
        if (this.stopped || this.refreshTimer !== null) return;
        void this.refresh();
        this.refreshTimer = setInterval(() => void this.refresh(), this.refreshIntervalMs);
        this.refreshTimer.unref();
    }

    stop(): void {
        this.stopped = true;
        if (this.refreshTimer !== null) clearInterval(this.refreshTimer);
        this.refreshTimer = null;
    }
}
