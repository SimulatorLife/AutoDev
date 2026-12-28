import assert from "node:assert/strict";
import test from "node:test";

import type {
    ControlApiActor as CoreControlApiActor,
    ControlApiAuthorization as CoreControlApiAuthorization,
    ControlApiAvailability as CoreControlApiAvailability,
    ControlApiConfig as CoreControlApiConfig,
    ControlApiRole as CoreControlApiRole,
    OperationHistoryEntry as CoreOperationHistoryEntry
} from "@simulatorlife/autodev-core";
import type {
    ControlApiActor as RuntimeControlApiActor,
    ControlApiAuthorization as RuntimeControlApiAuthorization,
    ControlApiAvailability as RuntimeControlApiAvailability,
    ControlApiConfig as RuntimeControlApiConfig
} from "@simulatorlife/autodev-runtime/control-api";
import type { GithubWorkflowsViewOptions as RuntimeGithubWorkflowsViewOptions } from "@simulatorlife/autodev-runtime/control-api/github";

import type { ControlApiMutationRecord as RuntimeControlApiMutationRecord } from "../src/control-api/operation-audit.ts";
import type {
    AutoDevelopmentOperationActor as RuntimeAutoDevelopmentOperationActor,
    AutoDevelopmentOperationsRouteOptions
} from "../src/control-api/operations.ts";

type RuntimeAutoDevelopmentOperationAudit = Parameters<NonNullable<AutoDevelopmentOperationsRouteOptions["audit"]>>[0];

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const PUBLIC_CONTROL_API_TYPE_PARITY: [
    AreMutuallyAssignable<RuntimeControlApiActor, CoreControlApiActor>,
    AreMutuallyAssignable<RuntimeControlApiAuthorization, CoreControlApiAuthorization>,
    AreMutuallyAssignable<RuntimeControlApiAvailability, CoreControlApiAvailability>,
    AreMutuallyAssignable<RuntimeControlApiConfig, CoreControlApiConfig>
] = [true, true, true, true];

/**
The Runtime operation contracts name the Core owners instead of restating
their vocabulary. A Runtime copy that drifts from Core fails the parity
check rather than silently serving a second role or outcome vocabulary.
*/
const RUNTIME_CONTROL_API_OWNER_PARITY: [
    AreMutuallyAssignable<RuntimeAutoDevelopmentOperationActor, Pick<CoreControlApiActor, "actor" | "role" | "hostAdmin">>,
    AreMutuallyAssignable<RuntimeAutoDevelopmentOperationAudit["outcome"], CoreOperationHistoryEntry["outcome"]>,
    AreMutuallyAssignable<RuntimeControlApiMutationRecord["outcome"], CoreOperationHistoryEntry["outcome"]>,
    AreMutuallyAssignable<NonNullable<RuntimeGithubWorkflowsViewOptions["actorRole"]>, CoreControlApiRole>
] = [true, true, true, true];

test("the Runtime Control API entry exposes the Core authorization contracts", () => {
    assert.deepEqual(PUBLIC_CONTROL_API_TYPE_PARITY, [true, true, true, true]);
});

test("the Runtime operation contracts read the Core role and outcome owners", () => {
    assert.deepEqual(RUNTIME_CONTROL_API_OWNER_PARITY, [true, true, true, true]);
});
