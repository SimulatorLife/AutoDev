import assert from "node:assert/strict";
import test from "node:test";

import { readControlApiProviderCatalogSnapshot, setControlApiProviderCliVersionSource } from "../src/control-api/provider-catalog.ts";
import { setControlApiAgentOccupancySource } from "../src/control-api/provider-health.ts";
import { ProviderCliVersionService } from "../src/providers/cli-versions.ts";

interface ProviderVersionEntry {
    readonly provider: string;
    readonly cli: {
        readonly status: string;
        readonly kind?: string;
        readonly command: string | null;
        readonly version?: string;
        readonly reason?: string;
        readonly observedAt?: string;
    };
}

async function readVersions() {
    const catalog = await readControlApiProviderCatalogSnapshot();
    return catalog.versions;
}

test("a Runtime that has not read the versions says so for every provider", async () => {
    setControlApiProviderCliVersionSource(null);
    const read = await readVersions();
    assert.equal(read.schema, "autodev-control-provider-versions-v1");
    assert.equal(read.source, "runtime-provider-cli-versions");
    const providers = read.providers as ProviderVersionEntry[];
    assert.ok(providers.length > 0);
    for (const entry of providers) {
        // No version was read, so none is reported. An empty version would read
        // as "the CLI is on version nothing", which is not a thing.
        assert.equal(entry.cli.status, "unavailable");
        assert.equal(entry.cli.version, undefined);
        assert.equal(entry.cli.reason, "Runtime has not started provider CLI version discovery.");
    }
});

test("the versions read carries the version the Runtime observed", async () => {
    const service = new ProviderCliVersionService({
        providerIds: () => ["claude"],
        locate: () => ({
            command: "claude",
            program: "/opt/bin/claude",
            args: []
        }),
        capture: () => Promise.resolve({ ok: true, version: "2.1.280" }),
        now: () => new Date("2026-11-09T12:00:00.000Z")
    });
    await service.refresh();
    setControlApiProviderCliVersionSource(() => service.snapshot());
    try {
        const read = await readVersions();
        const providers = read.providers as ProviderVersionEntry[];
        const claude = providers.find((entry) => entry.provider === "claude");
        assert.equal(claude?.cli.status, "observed");
        assert.equal(claude?.cli.command, "claude");
        assert.equal(claude?.cli.version, "2.1.280");
        assert.equal(claude?.cli.observedAt, "2026-11-09T12:00:00.000Z");
    } finally {
        setControlApiProviderCliVersionSource(null);
    }
});

test("the providers read says how many agent slots are taken, and never guesses when the authority cannot be read", async (t) => {
    t.after(() => setControlApiAgentOccupancySource(null));
    const readSlots = async () => {
        const catalog = await readControlApiProviderCatalogSnapshot();
        return new Map(catalog.providers.providers.map(({ id, occupiedAgentSlots }) => [id, occupiedAgentSlots]));
    };
    setControlApiAgentOccupancySource(() => Promise.resolve({ claude: 4 }));
    const observed = await readSlots();
    assert.equal(observed.get("claude"), 4);
    assert.equal(observed.get("codex"), 0);

    setControlApiAgentOccupancySource(() => Promise.reject(new Error("ingress is restarting")));
    const unreadable = await readSlots();
    assert.equal(unreadable.get("claude"), null);
    setControlApiAgentOccupancySource(null);
    const unpublished = await readSlots();
    assert.equal(unpublished.get("claude"), null);
});
