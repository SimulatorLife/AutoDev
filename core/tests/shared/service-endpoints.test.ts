import assert from "node:assert/strict";
import test from "node:test";

import {
    isClientAddressPort,
    resolveBoundedInteger,
    resolveDurationMs,
    resolveServiceHost,
    resolveServicePort,
    serviceEndpointOrigin,
    serviceEndpointUrl
} from "../../src/shared/index.ts";

test("service ports use only their explicit fallback for unset and empty values", () => {
    const listener = { kind: "listener", name: "listener", fallback: 4100 } as const;
    const address = { kind: "client-address", name: "address", fallback: 4200 } as const;

    assert.equal(resolveServicePort(undefined, listener), 4100);
    assert.equal(resolveServicePort("", listener), 4100);
    assert.equal(resolveServicePort(undefined, address), 4200);
    assert.equal(resolveServicePort("", address), 4200);
    assert.equal(resolveServicePort("4101", listener), 4101);
});

test("service ports accept decimal digits only and safe integer numbers", () => {
    const listener = { kind: "listener", name: "listener", fallback: 4100 } as const;
    for (const value of ["4100abc", "0x1004", "+4100", "41.0", "4.1e3", "41 00", " 4100", "４１００"]) {
        assert.throws(() => resolveServicePort(value, listener), RangeError, value);
    }

    assert.throws(() => resolveServicePort(4100.5, listener), RangeError);
    assert.throws(() => resolveServicePort(NaN, listener), RangeError);
    assert.throws(() => resolveServicePort(Infinity, listener), RangeError);
});

test("service ports enforce client and listener boundaries", () => {
    const listener = { kind: "listener", name: "listener", fallback: 4100 } as const;
    const address = { kind: "client-address", name: "address", fallback: 4100 } as const;
    const restrictedListener = { ...listener, minimum: 1024 };

    assert.equal(resolveServicePort(1, listener), 1);
    assert.equal(resolveServicePort(1024, restrictedListener), 1024);
    assert.equal(resolveServicePort(65_535, listener), 65_535);
    assert.throws(() => resolveServicePort(65_536, listener), RangeError);
    assert.throws(() => resolveServicePort(1023, restrictedListener), RangeError);

    assert.equal(resolveServicePort(1, address), 1);
    assert.equal(resolveServicePort(1024, address), 1024);
    assert.equal(resolveServicePort(65_535, address), 65_535);
    assert.throws(() => resolveServicePort(0, address), RangeError);
    assert.throws(() => resolveServicePort(65_536, address), RangeError);
});

test("port zero requires an explicitly ephemeral listener policy", () => {
    const listener = { kind: "listener", name: "listener", fallback: 4100 } as const;
    const ephemeral = { ...listener, allowEphemeral: true };
    const restrictedEphemeral = { ...ephemeral, minimum: 1 };
    const address = { kind: "client-address", name: "address", fallback: 4100, allowEphemeral: true } as const;

    assert.throws(() => resolveServicePort(0, listener), RangeError);
    assert.equal(resolveServicePort(0, ephemeral), 0);
    assert.throws(() => resolveServicePort(0, restrictedEphemeral), RangeError);
    assert.throws(() => resolveServicePort(0, address), RangeError);
});

test("isClientAddressPort narrows only valid nonzero service ports", () => {
    assert.equal(isClientAddressPort(1), true);
    assert.equal(isClientAddressPort(65_535), true);
    assert.equal(isClientAddressPort(0), false);
    assert.equal(isClientAddressPort(1.5), false);
    assert.equal(isClientAddressPort("4100"), false);
    assert.equal(isClientAddressPort(undefined), false);
});

test("bounded integers use explicit fallbacks and strict inclusive bounds", () => {
    const policy = { name: "attempts", fallback: 4, minimum: 1, maximum: 10 } as const;

    assert.equal(resolveBoundedInteger(undefined, policy), 4);
    assert.equal(resolveBoundedInteger("", policy), 4);
    assert.equal(resolveBoundedInteger("10", policy), 10);
    assert.throws(() => resolveBoundedInteger("10abc", policy), RangeError);
    assert.throws(() => resolveBoundedInteger("1.5", policy), RangeError);
    assert.throws(() => resolveBoundedInteger(11, policy), RangeError);
    assert.throws(() => resolveBoundedInteger(0, policy), RangeError);
});

test("durations use their explicit fallback and enforce inclusive bounds", () => {
    const standard = { name: "timeout", fallback: 1000, maximum: 5000 } as const;
    const bounded = { name: "bounded timeout", fallback: 10, minimum: 10, maximum: 5000 } as const;

    assert.equal(resolveDurationMs(undefined, standard), 1000);
    assert.equal(resolveDurationMs("", standard), 1000);
    assert.equal(resolveDurationMs(0, { name: "zero timeout", fallback: 0, maximum: 0 }), 0);
    assert.equal(resolveDurationMs(10, bounded), 10);
    assert.equal(resolveDurationMs(5000, bounded), 5000);
    assert.throws(() => resolveDurationMs(9, bounded), RangeError);
    assert.throws(() => resolveDurationMs(5001, bounded), RangeError);
    assert.throws(() => resolveDurationMs(-1, standard), RangeError);
    assert.throws(() => resolveDurationMs("-1", standard), RangeError);
    assert.throws(() => resolveDurationMs("999999999999999999999999999", standard), RangeError);
});

test("durations reject non-decimal strings and non-integer numbers", () => {
    const policy = { name: "timeout", fallback: 100, maximum: 5000 } as const;
    for (const value of ["1.5", "1e2", "+2", " 2 ", "2 0", "１２"]) {
        assert.throws(() => resolveDurationMs(value, policy), RangeError, value);
    }
    assert.throws(() => resolveDurationMs(1.5, policy), RangeError);
    assert.throws(() => resolveDurationMs(NaN, policy), RangeError);
});

test("service hosts accept DNS names, IPv4, and raw or bracketed IPv6", () => {
    assert.equal(resolveServiceHost("example.com", "localhost", "host"), "example.com");
    assert.equal(resolveServiceHost("LOCALHOST", "fallback", "host"), "localhost");
    assert.equal(resolveServiceHost("127.0.0.1", "localhost", "host"), "127.0.0.1");
    assert.equal(resolveServiceHost("::1", "localhost", "host"), "::1");
    assert.equal(resolveServiceHost("[::1]", "localhost", "host"), "::1");
    assert.equal(resolveServiceHost(undefined, "localhost", "host"), "localhost");
    assert.equal(resolveServiceHost("", "127.0.0.1", "host"), "127.0.0.1");
});

test("service hosts reject schemes, ports, paths, malformed IPs, and whitespace", () => {
    const invalidHosts = [
        "https://example.com",
        "example.com:4100",
        "example.com/health",
        "example.com?ready=1",
        "bad host",
        "999.1.1.1",
        "127.1",
        "01.2.3.4",
        "[::1",
        "::1]",
        "[:::1]",
        "host_name"
    ];

    for (const host of invalidHosts) {
        assert.throws(() => resolveServiceHost(host, "localhost", "host"), RangeError, host);
    }
    assert.throws(() => resolveServiceHost(undefined, "http://localhost", "host"), RangeError);
});

test("serviceEndpointUrl brackets IPv6 and formats the listener URL", () => {
    const listenerPort = resolveServicePort(4100, {
        kind: "listener",
        name: "listener",
        fallback: 4100
    });
    const localhost = resolveServiceHost("localhost", "127.0.0.1", "host");
    const ipv6 = resolveServiceHost("::1", "localhost", "host");

    assert.equal(serviceEndpointOrigin(localhost, listenerPort), "http://localhost:4100");
    assert.equal(serviceEndpointOrigin(ipv6, listenerPort), "http://[::1]:4100");
    assert.equal(serviceEndpointUrl(localhost, listenerPort, "/health"), "http://localhost:4100/health");
    assert.equal(serviceEndpointUrl(ipv6, listenerPort, "/health"), "http://[::1]:4100/health");
    assert.throws(() => serviceEndpointUrl(localhost, listenerPort, "health"), RangeError);
    assert.throws(() => serviceEndpointUrl(localhost, listenerPort, "/health?ready=1"), RangeError);
});
