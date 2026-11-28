import assert from "node:assert/strict";
import test from "node:test";

import {
  isLoopbackAddress,
  routerAuthorizationValid
} from "@simulatorlife/autodev-runtime/router/auth";

test("isLoopbackAddress identifies loopback IPv4, IPv6, and localhost", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("127.0.0.2"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("localhost"), true);

  assert.equal(isLoopbackAddress("192.168.1.1"), false);
  assert.equal(isLoopbackAddress("10.0.0.1"), false);
  assert.equal(isLoopbackAddress("8.8.8.8"), false);
  assert.equal(isLoopbackAddress(""), false);
  assert.equal(isLoopbackAddress(null), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("routerAuthorizationValid admits only the exact bearer credential", () => {
  const token = "bridge-secret-token";
  assert.equal(routerAuthorizationValid({ headers: {} }, token), false);
  assert.equal(
    routerAuthorizationValid(
      { headers: { authorization: `Bearer ${token}` } },
      token
    ),
    true
  );
  assert.equal(
    routerAuthorizationValid(
      { headers: { authorization: [`Bearer ${token}`, "Bearer other"] } },
      token
    ),
    true
  );
  for (const authorization of [
    "Bearer wrong",
    token,
    `bearer ${token}`,
    `Bearer ${token} `
  ]) {
    assert.equal(
      routerAuthorizationValid({ headers: { authorization } }, token),
      false,
      authorization
    );
  }
});

test("routerAuthorizationValid admits nothing without a configured credential", () => {
  assert.equal(routerAuthorizationValid({ headers: {} }, ""), false);
  assert.equal(
    routerAuthorizationValid({ headers: { authorization: "Bearer " } }, ""),
    false
  );
});
