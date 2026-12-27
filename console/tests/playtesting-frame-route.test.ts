import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { NextRequest } from "next/server.js";

import { GET } from "../app/api/playtesting/episodes/[episodeId]/media/[artifactId]/route.ts";

const TOKEN = "server-only-control-token";

function restoreEnvironment(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

test("frame proxy keeps service credentials server-side and returns bounded raster bytes", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBase = process.env.AUTODEV_CONTROL_API_BASE_URL;

    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
    let requestAuthorization = "";
    const fetchMock1 = mock.method(globalThis, "fetch", (async (_input, init) => {
        requestAuthorization = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(bytes, {
            status: 200,
            headers: { "content-type": "image/png" }
        });
    }) as typeof fetch);
    try {
        const response = await GET(new NextRequest("http://console.test/api/playtesting/episodes/episode-1/media/frame-1?workspaceId=owner%2Fgame"), {
            params: Promise.resolve({
                episodeId: "episode-1",
                artifactId: "frame-1"
            })
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/png");
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
        assert.equal(requestAuthorization, `Bearer ${TOKEN}`);
        assert.equal(response.headers.get("authorization"), null);
    } finally {
        fetchMock1.mock.restore();
        restoreEnvironment("AUTODEV_CONTROL_API_TOKEN", previousToken);
        restoreEnvironment("AUTODEV_CONTROL_API_BASE_URL", previousBase);
    }
});

test("frame proxy streams bounded highlight GIF89a bytes", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBase = process.env.AUTODEV_CONTROL_API_BASE_URL;

    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x3b]);
    const fetchMock2 = mock.method(
        globalThis,
        "fetch",
        (async () =>
            new Response(gifBytes, {
                status: 200,
                headers: { "content-type": "image/gif" }
            })) as typeof fetch
    );
    try {
        const response = await GET(new NextRequest("http://console.test/api/playtesting/episodes/episode-1/media/gif-1?workspaceId=owner%2Fgame"), {
            params: Promise.resolve({
                episodeId: "episode-1",
                artifactId: "gif-1"
            })
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/gif");
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), gifBytes);
    } finally {
        fetchMock2.mock.restore();
        restoreEnvironment("AUTODEV_CONTROL_API_TOKEN", previousToken);
        restoreEnvironment("AUTODEV_CONTROL_API_BASE_URL", previousBase);
    }
});

test("frame proxy refuses missing workspace scope before any backend read", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;

    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    let reads = 0;
    const fetchMock3 = mock.method(globalThis, "fetch", (async () => {
        reads += 1;
        return Response.json({});
    }) as typeof fetch);
    try {
        const response = await GET(new NextRequest("http://console.test/api/playtesting/episodes/episode-1/media/frame-1"), {
            params: Promise.resolve({
                episodeId: "episode-1",
                artifactId: "frame-1"
            })
        });
        assert.equal(response.status, 400);
        assert.equal(reads, 0);
    } finally {
        fetchMock3.mock.restore();
        restoreEnvironment("AUTODEV_CONTROL_API_TOKEN", previousToken);
    }
});

test("media proxy serves a launch log, even an empty one, as plain UTF-8 and refuses HTML", async () => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousBase = process.env.AUTODEV_CONTROL_API_BASE_URL;
    process.env.AUTODEV_CONTROL_API_TOKEN = TOKEN;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    const bodies: { readonly body: string; readonly type: string }[] = [
        { body: "<b>ready</b> on 127.0.0.1:5173\n", type: "text/plain; charset=utf-8" },
        { body: "", type: "text/plain; charset=utf-8" },
        { body: "<b>ready</b>", type: "text/html" }
    ];
    const fetchMock = mock.method(globalThis, "fetch", (async () => {
        const next = bodies.shift()!;
        return new Response(next.body, { status: 200, headers: { "content-type": next.type } });
    }) as typeof fetch);
    const read = () =>
        GET(new NextRequest("http://console.test/api/playtesting/episodes/episode-1/media/launch-log-1?workspaceId=owner%2Fgame"), {
            params: Promise.resolve({ episodeId: "episode-1", artifactId: "launch-log-1" })
        });
    try {
        const log = await read();
        assert.equal(log.status, 200);
        assert.equal(log.headers.get("content-type"), "text/plain; charset=utf-8");
        assert.equal(log.headers.get("x-content-type-options"), "nosniff");
        assert.equal(log.headers.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.equal(await log.text(), "<b>ready</b> on 127.0.0.1:5173\n");
        const empty = await read();
        assert.equal(empty.status, 200);
        assert.equal(await empty.text(), "");
        assert.equal((await read()).status, 502);
    } finally {
        fetchMock.mock.restore();
        restoreEnvironment("AUTODEV_CONTROL_API_TOKEN", previousToken);
        restoreEnvironment("AUTODEV_CONTROL_API_BASE_URL", previousBase);
    }
});
