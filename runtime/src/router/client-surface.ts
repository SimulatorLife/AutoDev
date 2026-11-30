/**
The client surface a request was started from, resolved at ingress.

A client names itself: Codex sends the `originator` header with every model
request and repeats it as the product token of its `User-Agent`. The
resolution lives here, apart from the request handler, because more than one
ingress reads it -- the routed request and the session API both have to
answer the same question the same way.
*/
import type { IncomingMessage } from "node:http";

import {
  type ClientSurface,
  clientSurfaceFromOriginator,
  clientSurfaceFromUserAgent
} from "@simulatorlife/autodev-core";

/**
Resolve the client surface that originated an HTTP request from Codex's
`originator` header, falling back to the product token of `User-Agent`.
Returns `null` when neither header carries an observable originator.
*/
export function requestClientSurface(
  request: IncomingMessage
): ClientSurface | null {
  const rawOriginator = request.headers.originator;
  const originator = Array.isArray(rawOriginator)
    ? rawOriginator[0]
    : rawOriginator;
  const fromOriginator = clientSurfaceFromOriginator(originator);
  if (fromOriginator !== null) return fromOriginator;
  const rawUserAgent = request.headers["user-agent"];
  const userAgent = Array.isArray(rawUserAgent)
    ? rawUserAgent[0]
    : rawUserAgent;
  return clientSurfaceFromUserAgent(userAgent);
}
