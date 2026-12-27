import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import test from "node:test";

import { openVisualOriginProxy } from "../src/playtesting/visual-origin-proxy.ts";

async function game(onRequest: (url: string, headers: NodeJS.Dict<string | string[]>) => void) {
    const server = createServer((request, response) => {
        onRequest(request.url ?? "", request.headers);
        response.writeHead(200, { "content-type": "text/plain" }).end("game");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return { server, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}

async function throughProxy(proxy: string, target: string): Promise<{ readonly status: number | undefined; readonly body: string }> {
    const { hostname, port } = new URL(proxy);
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number | undefined; body: string }>();
    httpRequest({ hostname, port, path: target, headers: { host: "ignored.example", "proxy-connection": "keep-alive" } }, (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode, body }));
    })
        .on("error", reject)
        .end();
    return promise;
}

async function tunnelStatus(proxy: string, authority: string): Promise<string> {
    const { hostname, port } = new URL(proxy);
    const socket = connect({ host: hostname, port: Number(port) });
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`);
    const [head] = (await once(socket, "data")) as [Buffer];
    socket.destroy();
    const text = head.toString("latin1");
    return text.slice(0, text.indexOf("\r\n"));
}

test("the origin proxy forwards the bound origin and refuses every other one", async () => {
    const seen: string[] = [];
    const other: string[] = [];
    const bound = await game((url, headers) => {
        seen.push(url);
        assert.equal(headers["proxy-connection"], undefined);
    });
    const elsewhere = await game((url) => void other.push(url));
    let refused = 0;
    const proxy = await openVisualOriginProxy(bound.origin, {
        onRefused: () => {
            refused += 1;
        }
    });
    try {
        assert.deepEqual(await throughProxy(proxy.server, bound.origin + "/play?level=2"), { status: 200, body: "game" });
        assert.deepEqual(seen, ["/play?level=2"]);
        const port = new URL(bound.origin).port;
        for (const target of [elsewhere.origin + "/", `http://localhost:${port}/`, `https://127.0.0.1:${port}/`, "/relative", "file:///etc/hosts"]) {
            assert.equal((await throughProxy(proxy.server, target)).status, 403, target);
        }
        assert.deepEqual(other, []);
        assert.deepEqual(seen, ["/play?level=2"]);
        assert.equal(refused, 5, "every refused request is reported, and the forwarded one is not");
    } finally {
        await proxy.close();
        bound.server.close();
        elsewhere.server.close();
    }
});

test("the origin proxy tunnels to the bound host and port only", async () => {
    let connections = 0;
    const upstream = createTcpServer((socket) => {
        connections += 1;
        socket.on("error", () => undefined);
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const authority = `127.0.0.1:${String((upstream.address() as AddressInfo).port)}`;
    let refused = 0;
    const proxy = await openVisualOriginProxy("https://" + authority, {
        onRefused: () => {
            refused += 1;
        }
    });
    try {
        assert.match(await tunnelStatus(proxy.server, authority), / 200 /u);
        assert.equal(connections, 1);
        for (const target of ["127.0.0.1:1", "example.com:443", authority + ".example.com:443"]) {
            assert.match(await tunnelStatus(proxy.server, target), / 403 /u);
        }
        assert.equal(connections, 1);
        assert.equal(refused, 0, "a refused tunnel names no page request, so it is not reported");
    } finally {
        await proxy.close();
        upstream.close();
    }
});
