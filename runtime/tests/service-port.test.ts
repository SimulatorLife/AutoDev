import assert from "node:assert/strict";
import test from "node:test";

import { servicePort } from "../src/platform/mcp-gateway-service.ts";

test("service ports use only an explicit unset or empty fallback", () => {
    assert.equal(servicePort(undefined, 4321, "gateway port"), 4321);
    assert.equal(servicePort("", 4321, "gateway port"), 4321);
    assert.equal(servicePort(undefined, 5432, "tunnel port"), 5432);
});

test("service ports accept strict decimal integers within the managed listener range", () => {
    assert.equal(servicePort("1024", 4321, "service port"), 1024);
    assert.equal(servicePort("65535", 4321, "service port"), 65_535);
    assert.equal(servicePort(4321, 5000, "service port"), 4321);
});

test("service ports reject coercion, whitespace, zero, and out-of-range values", () => {
    for (const value of [" 4321", "4321 ", "4321abc", "0x10e1", "+4321", "43.21", "4.321e3", "0", "1023", "65536"]) {
        assert.throws(() => servicePort(value, 4321, "service port"), RangeError, value);
    }

    assert.throws(() => servicePort(NaN, 4321, "service port"), RangeError);
    assert.throws(() => servicePort(4321.5, 4321, "service port"), RangeError);
});

test("service port fallbacks follow the same listener bounds", () => {
    assert.throws(() => servicePort(undefined, 0, "service port"), RangeError);
    assert.throws(() => servicePort("", 1023, "service port"), RangeError);
    assert.throws(() => servicePort(undefined, 65_536, "service port"), RangeError);
});
