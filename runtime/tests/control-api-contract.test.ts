import assert from "node:assert/strict";
import test from "node:test";

import type {
    ControlApiActor as CoreControlApiActor,
    ControlApiAuthorization as CoreControlApiAuthorization,
    ControlApiAvailability as CoreControlApiAvailability,
    ControlApiConfig as CoreControlApiConfig
} from "@simulatorlife/autodev-core";
import type {
    ControlApiActor as RuntimeControlApiActor,
    ControlApiAuthorization as RuntimeControlApiAuthorization,
    ControlApiAvailability as RuntimeControlApiAvailability,
    ControlApiConfig as RuntimeControlApiConfig
} from "@simulatorlife/autodev-runtime/control-api";

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const PUBLIC_CONTROL_API_TYPE_PARITY: [
    AreMutuallyAssignable<RuntimeControlApiActor, CoreControlApiActor>,
    AreMutuallyAssignable<RuntimeControlApiAuthorization, CoreControlApiAuthorization>,
    AreMutuallyAssignable<RuntimeControlApiAvailability, CoreControlApiAvailability>,
    AreMutuallyAssignable<RuntimeControlApiConfig, CoreControlApiConfig>
] = [true, true, true, true];

test("the Runtime Control API entry exposes the Core authorization contracts", () => {
    assert.deepEqual(PUBLIC_CONTROL_API_TYPE_PARITY, [true, true, true, true]);
});
