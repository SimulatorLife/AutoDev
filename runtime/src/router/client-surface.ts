/**
The client surface a request was started from, resolved at ingress.

A client names itself: Codex sends the `originator` header with every model
request and repeats it as the product token of its `User-Agent`. The
resolution lives here, apart from the request handler, because more than one
ingress reads it -- the routed request and the session API both have to
answer the same question the same way.
*/
import type { IncomingMessage } from "node:http";

import { type ClientSurface, clientSurfaceFromOriginator, clientSurfaceFromUserAgent, clientVersionFromUserAgent } from "@simulatorlife/autodev-core";

/**
Resolve the client surface that originated an HTTP request from Codex's
`originator` header, falling back to the product token of `User-Agent`.
Returns `null` when neither header carries an observable originator.
*/
export function requestClientSurface(request: IncomingMessage): ClientSurface | null {
    const rawOriginator = request.headers.originator;
    const originator = Array.isArray(rawOriginator) ? rawOriginator[0] : rawOriginator;
    const fromOriginator = clientSurfaceFromOriginator(originator);
    if (fromOriginator !== null) return fromOriginator;
    return clientSurfaceFromUserAgent(requestUserAgent(request));
}

/**
The exact client version a request's `User-Agent` reports for the client
surface already resolved for it.

A Codex `User-Agent` carries the Codex core's own build in its leading
product version and, for a client that drives that core (the Codex app and
its VS Code extension), the client's own build in the final
`(<clientInfo.name>; <clientInfo.version>)` group the app-server's
`initialize` contract produces. Only the client's own build is the client's
version; the core's build stays engine evidence. A `User-Agent` that names
another product, or no recognized client, yields `null`; the raw header is
never returned.
*/
export function requestClientVersion(request: IncomingMessage, clientSurface: ClientSurface | null): string | null {
    return clientVersionFromUserAgent(requestUserAgent(request), clientSurface);
}

function requestUserAgent(request: IncomingMessage): string | undefined {
    const rawUserAgent = request.headers["user-agent"];
    return Array.isArray(rawUserAgent) ? rawUserAgent[0] : rawUserAgent;
}
