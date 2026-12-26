/**
Decide where a started game is served: only an address one of the session's
own processes listens on, only on loopback, and only once it answers with an
HTML document.
*/
import { request } from "node:http";

import type { SessionListener } from "./session-processes.ts";

export interface AnnouncedAddress {
    readonly port: number;
    readonly path: string;
}

export interface GameAddress {
    readonly origin: string;
    readonly entryPath: string;
    readonly addressSource: "announced" | "listening-socket";
}

export interface HtmlProbe {
    readonly status: number;
    readonly isHtml: boolean;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);
const PROBE_TIMEOUT_MS = 5000;
const HTML_MEDIA_TYPE_PATTERN = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu;
// The colours a terminal program may put inside the address it prints.
// eslint-disable-next-line no-control-regex -- the escape character is what is being removed
const ANSI_SEQUENCE_PATTERN = /\u{1B}\[[\d;]*[A-Za-z]/gu;
const ANNOUNCED_URL_PATTERN = /\bhttp:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})(\/[^\s"'<>)\]]*|)/giu;

/**
The local addresses a process printed, newest first.
*/
export function announcedAddresses(output: string): readonly AnnouncedAddress[] {
    return Array.from(output.replaceAll(ANSI_SEQUENCE_PATTERN, "").matchAll(ANNOUNCED_URL_PATTERN), (match) => ({
        port: Number(match[1]),
        path: match[2] || "/"
    })).toReversed();
}

export function isLoopbackListener(listener: SessionListener): boolean {
    return LOOPBACK_HOSTS.has(listener.host);
}

/**
The addresses worth asking, in order: those the process announced and really
listens on, then its other listening sockets.
*/
export function gameAddressCandidates(listeners: readonly SessionListener[], announced: readonly AnnouncedAddress[]): readonly GameAddress[] {
    const candidates = new Map<string, GameAddress>();
    const add = (listener: SessionListener, entryPath: string, addressSource: GameAddress["addressSource"]): void => {
        const origin = `http://${listener.host}:${String(listener.port)}`;
        if (!candidates.has(origin)) candidates.set(origin, { origin: new URL(origin).origin, entryPath, addressSource });
    };
    const loopback = listeners.filter((listener) => isLoopbackListener(listener));
    for (const address of announced) {
        for (const listener of loopback) if (listener.port === address.port) add(listener, address.path, "announced");
    }
    for (const listener of loopback) add(listener, "/", "listening-socket");
    return candidates.values().toArray();
}

/**
Ask one address for its document. Null when it does not answer in time.
*/
export function probeHtml(origin: string, entryPath: string, signal: AbortSignal): Promise<HtmlProbe | null> {
    const answered = Promise.withResolvers<HtmlProbe | null>();
    try {
        const probe = request(
            new URL(entryPath, origin),
            { headers: { accept: "text/html" }, signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]), agent: false },
            (response) => {
                answered.resolve({
                    status: response.statusCode ?? 0,
                    isHtml: HTML_MEDIA_TYPE_PATTERN.test(response.headers["content-type"] ?? "")
                });
                response.destroy();
            }
        );
        probe.once("error", () => answered.resolve(null));
        probe.end();
    } catch {
        answered.resolve(null);
    }
    return answered.promise;
}
