/**
The listen constraint Runtime loads into every Node process of a game.

A stock `listen(port)`, an Express app or a dev server that binds `::` asks
for every interface. Runtime does not change the game to fix that: it loads
this preload through NODE_OPTIONS into each Node process the session starts,
children included, before the game's own code, and the preload places an
unspecified or all-interface address on loopback. An explicit host, a path, a
file descriptor and a handle are left as the game wrote them.

The preload is written for each session into the session's own directory,
outside the snapshot and the directories the game may write, and is
read-only. It is the first line only: a process that clears NODE_OPTIONS, a
native binary or a server of another runtime is not reached by it, and the
session's `listens-beyond-loopback` check still ends any listener it sees
beyond loopback.
*/
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { PlaytestLaunchListenConstraint } from "@simulatorlife/autodev-core";

/**
The preload's source, as Node loads it with `--require`. CommonJS, so it runs
before an ES module entry as well as a CommonJS one.
*/
export const LISTEN_LOOPBACK_PRELOAD = String.raw`"use strict";
/*
Runtime's listen constraint for a game's Node processes.

Runtime loads this file into every Node process of a game session through
NODE_OPTIONS, before the game's own code. A server that asks to listen on
every interface, or names no interface, listens on loopback instead: a
stock "listen(port)" or a dev server's default "::" stays reachable from
the player's browser on this machine and from nowhere else. An explicit
host is left as the game wrote it, and a path, file descriptor or handle is
never touched. A server this file does not reach (a native binary, a
process that cleared NODE_OPTIONS) is still ended by Runtime when it is
seen listening beyond loopback.

The file lives outside the game's snapshot and its writable directories.
*/
const net = require("node:net");
const dgram = require("node:dgram");

const UNSPECIFIED_HOSTS = new Set([undefined, null, "", "0.0.0.0", "::", "::0"]);
const IPV4_LOOPBACK = "127.0.0.1";
const IPV6_LOOPBACK = "::1";

function loopbackFor(host, isIpv6Only) {
    if (!UNSPECIFIED_HOSTS.has(host)) return host;
    return isIpv6Only ? IPV6_LOOPBACK : IPV4_LOOPBACK;
}

function isPortValue(value) {
    return value === undefined || value === null || typeof value === "number" || (typeof value === "string" && /^\d+$/u.test(value));
}

function isObject(value) {
    return typeof value === "object" && value !== null;
}

const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function listen(...args) {
    const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
    const callbackArgs = callback === undefined ? [] : [callback];
    const [first] = args;
    if (isObject(first)) {
        // A handle, a file descriptor or a path is not an address to constrain.
        if ("handle" in first || "_handle" in first || "fd" in first || first.path !== undefined) return originalListen.call(this, ...args, ...callbackArgs);
        return originalListen.call(this, { ...first, host: loopbackFor(first.host, first.ipv6Only === true) }, ...callbackArgs);
    }
    if (!isPortValue(first)) return originalListen.call(this, ...args, ...callbackArgs);
    const host = typeof args[1] === "string" ? args[1] : undefined;
    const backlog = typeof args[1] === "number" ? args[1] : typeof args[2] === "number" ? args[2] : undefined;
    const options = { port: first ?? 0, host: loopbackFor(host, false), ...(backlog !== undefined && { backlog }) };
    return originalListen.call(this, options, ...callbackArgs);
};

const originalBind = dgram.Socket.prototype.bind;
dgram.Socket.prototype.bind = function bind(...args) {
    const isIpv6 = this.type === "udp6";
    const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
    const callbackArgs = callback === undefined ? [] : [callback];
    const [first] = args;
    if (isObject(first)) {
        if ("fd" in first) return originalBind.call(this, ...args, ...callbackArgs);
        return originalBind.call(this, { ...first, address: loopbackFor(first.address, isIpv6) }, ...callbackArgs);
    }
    const address = typeof args[1] === "string" ? args[1] : undefined;
    return originalBind.call(this, { port: first ?? 0, address: loopbackFor(address, isIpv6) }, ...callbackArgs);
};
`;

export const LISTEN_LOOPBACK_PRELOAD_SHA256 = createHash("sha256").update(LISTEN_LOOPBACK_PRELOAD).digest("hex");

export const GAME_LISTEN_CONSTRAINT: PlaytestLaunchListenConstraint = {
    mechanism: "node-preload",
    preloadSha256: LISTEN_LOOPBACK_PRELOAD_SHA256,
    rewrittenHosts: ["unspecified", "0.0.0.0", "::", "::0"],
    ipv4Loopback: "127.0.0.1",
    ipv6Loopback: "::1",
    backstop: "listens-beyond-loopback"
};

/**
Write the preload, read-only, into a directory of its own below `directory`,
and return its path.
*/
export function writeListenLoopbackPreload(directory: string): string {
    const preloadDirectory = path.join(directory, "p");
    mkdirSync(preloadDirectory, { mode: 0o700 });
    const file = path.join(preloadDirectory, "listen-loopback.cjs");
    writeFileSync(file, LISTEN_LOOPBACK_PRELOAD, { mode: 0o400, flag: "wx" });
    chmodSync(preloadDirectory, 0o500);
    return file;
}

/**
The NODE_OPTIONS that load the preload. The path is quoted, as NODE_OPTIONS
reads it, so a home directory with a space in it still loads.
*/
export function listenLoopbackNodeOptions(preloadPath: string): string {
    return "--require " + JSON.stringify(preloadPath);
}
