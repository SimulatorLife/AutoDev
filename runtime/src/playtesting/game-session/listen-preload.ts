/**
The listen constraint Runtime loads into every Node and Python process of a game.

A stock `listen(port)`, an Express app or a dev server that binds `::` asks
for every interface. Runtime does not change the game to fix that: it loads
a preload into each process the session starts, children included, before the
game's own code, and the preload places an unspecified or all-interface
address on loopback. Node loads its preload through NODE_OPTIONS, and Python
loads its own as the `sitecustomize` module on PYTHONPATH. An explicit host, a path, a
file descriptor and a handle are left as the game wrote them.

The preloads are written for each session into the session's own directory,
outside the snapshot and the directories the game may write, and are
read-only. They are the first line only: a process that clears those
variables, a native binary or a server of another runtime is not reached, and the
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
const LISTEN_LOOPBACK_PRELOAD = String.raw`"use strict";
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

/**
The preload's source for Python, which imports `sitecustomize` at start-up.
It keeps to syntax that the Python 3.9 of Apple's developer tools accepts.
*/
const PYTHON_LISTEN_LOOPBACK_PRELOAD = `"""Runtime's listen constraint for a game's Python processes.

A socket bound to every interface is bound to loopback instead, so a stock
"python3 -m http.server" stays reachable from the player's browser on this
machine and from nowhere else. An explicit host and a Unix socket path are
left as the game wrote them.
"""
import mimetypes
import os
import socket
import sys

_UNSPECIFIED_HOSTS = {"", "0.0.0.0", "::", "::0"}
_LOOPBACK = {socket.AF_INET: "127.0.0.1", socket.AF_INET6: "::1"}
_original_bind = socket.socket.bind


def _bind(self, address):
    loopback = _LOOPBACK.get(self.family)
    if loopback is not None and isinstance(address, tuple) and address and address[0] in _UNSPECIFIED_HOSTS:
        address = (loopback,) + address[1:]
    return _original_bind(self, address)


socket.socket.bind = _bind

# The host's own media type files are outside the sandbox, and reading one
# would end every request. Python's built-in table answers instead.
mimetypes.knownfiles = []

# A sitecustomize of the interpreter's or the game's own still runs.
_directory = os.path.dirname(os.path.abspath(__file__))
sys.path[:] = [entry for entry in sys.path if os.path.abspath(entry) != _directory]
_this = sys.modules.pop("sitecustomize", None)
try:
    import sitecustomize
except ModuleNotFoundError as error:
    if error.name != "sitecustomize":
        raise
    if _this is not None:
        sys.modules["sitecustomize"] = _this
`;

function digestOf(source: string): string {
    return createHash("sha256").update(source).digest("hex");
}

export const GAME_LISTEN_CONSTRAINT: PlaytestLaunchListenConstraint = {
    mechanism: "runtime-preload",
    preloads: { node: digestOf(LISTEN_LOOPBACK_PRELOAD), python: digestOf(PYTHON_LISTEN_LOOPBACK_PRELOAD) },
    rewrittenHosts: ["unspecified", "0.0.0.0", "::", "::0"],
    ipv4Loopback: "127.0.0.1",
    ipv6Loopback: "::1",
    backstop: "listens-beyond-loopback"
};

const NODE_PRELOAD_FILE = "listen-loopback.cjs";

/**
Write the preloads, read-only, into a directory of their own below
`directory`, and return that directory.
*/
export function writeListenLoopbackPreloads(directory: string): string {
    const preloadDirectory = path.join(directory, "p");
    mkdirSync(preloadDirectory, { mode: 0o700 });
    writeFileSync(path.join(preloadDirectory, NODE_PRELOAD_FILE), LISTEN_LOOPBACK_PRELOAD, { mode: 0o400, flag: "wx" });
    writeFileSync(path.join(preloadDirectory, "sitecustomize.py"), PYTHON_LISTEN_LOOPBACK_PRELOAD, { mode: 0o400, flag: "wx" });
    chmodSync(preloadDirectory, 0o500);
    return preloadDirectory;
}

/**
The variables that load the preloads. The Node path is quoted, as NODE_OPTIONS
reads it, so a home directory with a space in it still loads.
*/
export function listenLoopbackEnvironment(preloadDirectory: string): { readonly NODE_OPTIONS: string; readonly PYTHONPATH: string } {
    return {
        NODE_OPTIONS: "--require " + JSON.stringify(path.join(preloadDirectory, NODE_PRELOAD_FILE)),
        PYTHONPATH: preloadDirectory
    };
}
