/**
The network boundary of one visual browser session.

Playwright's request routing sees the first request of a redirect chain and
none of its hops, so a page on the bound origin could redirect the browser
anywhere. The session browser therefore reaches the network only through this
loopback proxy, which forwards to the one bound origin and refuses every
other host, port and scheme before a connection is made.
*/
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";

export interface VisualOriginProxy {
    /**
  The proxy address the browser is launched with.
  */
    readonly server: string;
    close(): Promise<void>;
}

/**
Headers that describe the hop to this proxy rather than the request itself.
*/
const PROXY_HOP_HEADERS = ["proxy-connection", "proxy-authorization"] as const;

/**
The bound origin as a connection target. URL keeps the brackets of an IPv6
literal, which a socket address does not take.
*/
function originTarget(origin: string) {
    const url = new URL(origin);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return { authority: `${url.hostname}:${port}`, hostname: url.hostname.replaceAll(/^\[|\]$/gu, ""), port: Number(port) };
}

function requestOrigin(request: IncomingMessage): string | null {
    try {
        return new URL(request.url ?? "").origin;
    } catch {
        return null;
    }
}

/**
Start the proxy for one bound origin. `onRefused` is called once for every
plain-HTTP request the proxy refuses: that is where a page's HTTP redirect hop
to another host is stopped, so it is the one place that sees every such hop.
A refused tunnel is not reported: a CONNECT names only a host, and the
browser's own services (autofill, for one) open tunnels that no page asked for.
*/
export async function openVisualOriginProxy(origin: string, options: { readonly onRefused?: () => void } = {}): Promise<VisualOriginProxy> {
    const target = originTarget(origin);
    const tunnels = new Set<Duplex>();
    const trackTunnel = (socket: Duplex, peer: Duplex): void => {
        tunnels.add(socket);
        socket.once("close", () => {
            tunnels.delete(socket);
            peer.destroy();
        });
        socket.on("error", () => socket.destroy());
    };

    const forward = (request: IncomingMessage, response: ServerResponse): void => {
        if (requestOrigin(request) !== origin) {
            options.onRefused?.();
            response.writeHead(403, { "content-length": "0", connection: "close" }).end();
            return;
        }
        const url = new URL(request.url!);
        const headers = { ...request.headers };
        for (const name of PROXY_HOP_HEADERS) delete headers[name];
        const upstream = httpRequest(
            { hostname: target.hostname, port: target.port, method: request.method, path: url.pathname + url.search, headers },
            (answer) => {
                response.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers);
                answer.pipe(response);
                answer.on("error", () => response.destroy());
            }
        );
        // A game that cannot be reached reads as a failed connection, not as a
        // page this proxy wrote.
        upstream.on("error", () => response.destroy());
        response.on("close", () => upstream.destroy());
        request.pipe(upstream);
    };

    const tunnel = (request: IncomingMessage, client: Duplex, head: Buffer): void => {
        if (request.url?.toLowerCase() !== target.authority.toLowerCase()) {
            client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            return;
        }
        const upstream: Socket = connect({ host: target.hostname, port: target.port });
        trackTunnel(client, upstream);
        trackTunnel(upstream, client);
        upstream.once("connect", () => {
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
        });
    };

    const server = createServer(forward);
    server.on("connect", tunnel);
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    server.on("error", () => undefined);

    return {
        server: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
        async close() {
            const closed = Promise.withResolvers<void>();
            server.close(() => closed.resolve());
            server.closeAllConnections();
            for (const socket of tunnels) socket.destroy();
            await closed.promise;
        }
    };
}
