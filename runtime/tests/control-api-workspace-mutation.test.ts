import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { CONTROL_API_OPERATIONS_PATH } from "../src/control-api/operations.ts";
import { errorCode, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { sha256 } from "./support/hash.ts";

const SERVICE_TOKEN = "w".repeat(64);
const OPERATOR_ACTOR = "workspace-mutation-operator";
const VIEWER_ACTOR = "workspace-mutation-viewer";
const WORKSPACE_CATALOG_READ_PATH = `${CONTROL_API_OPERATIONS_PATH}/list-workspace-catalog`;
const WORKSPACE_CATALOG_UPDATE_PATH = `${CONTROL_API_OPERATIONS_PATH}/update-workspace-catalog-entry`;

/**
The canonical catalog the write starts from.

It declares two workspaces so a write that lands in the wrong place is
visible: the entry that changed and the entry that did not are told apart
by the file itself.
*/
const CATALOG = `{
  "schema": "autodev-workspaces-v1",
  "workspaces": [
    {
      "id": "SimulatorLife/AutoDev",
      "baseBranch": "main",
      "enabled": true,
      "agentRoles": null
    },
    {
      "id": "SimulatorLife/Colourful-Life",
      "baseBranch": "master",
      "enabled": true,
      "agentRoles": null
    }
  ]
}
`;

interface Fixture {
    readonly repositoryRoot: string;
    readonly catalogPath: string;
}

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

function fixture(): Fixture {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-mutation-"));
    createdRoots.push(root);
    const repositoryRoot = path.join(root, "repo");
    mkdirSync(path.join(repositoryRoot, "config"), { recursive: true });
    const catalogPath = path.join(repositoryRoot, "config", "workspaces.json");
    writeFileSync(catalogPath, CATALOG, "utf8");
    return { repositoryRoot, catalogPath };
}

async function withControlApiCredential<T>(run: () => Promise<T>): Promise<T> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
    process.env.AUTODEV_CONTROL_OPERATORS = OPERATOR_ACTOR;
    process.env.AUTODEV_CONTROL_VIEWERS = VIEWER_ACTOR;
    try {
        return await run();
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
    }
}

function request(
    method: string,
    url: string,
    body?: unknown,
    actor: string | null = OPERATOR_ACTOR,
    token: string | null = SERVICE_TOKEN
): IncomingMessage {
    const payload = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = {
        host: "127.0.0.1",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload))
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (actor !== null) headers["x-autodev-actor"] = actor;
    return Object.assign(Readable.from([payload]), {
        method,
        url,
        headers
    }) as unknown as IncomingMessage;
}

async function call(
    method: string,
    url: string,
    options: { readonly repositoryRoot: string },
    body?: unknown,
    actor: string | null = OPERATOR_ACTOR,
    token: string | null = SERVICE_TOKEN
): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
    const response = responseRecorder();
    await withControlApiCredential(async () => {
        await didHandleControlApiRequest(request(method, url, body, actor, token), response, url, options);
    });
    const envelope = responseBody(response);
    const data = envelope?.data;
    return {
        statusCode: response.statusCode,
        body: data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : envelope
    };
}

test("the workspaces read publishes the revision a write is compared against", async () => {
    const options = fixture();
    const result = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.schema, "autodev-control-workspaces-v3");
    assert.equal(result.body?.source, "config/workspaces.json");
    assert.equal(result.body?.readOnly, false);
    assert.equal(result.body?.catalogStatus, "valid");
    // The revision is the handle the write compares against, so it is the
    // sha256 of the catalog's exact bytes on disk.
    const catalogBytes = readFileSync(path.join(options.repositoryRoot, "config", "workspaces.json"));
    assert.equal(result.body?.revision, sha256(catalogBytes));
    assert.match(String(result.body?.revision), /^[a-f0-9]{64}$/u);

    // The catalog is the canonical source, and the Runtime reads it on every
    // request, so the reconciliation says what the Runtime observed about it:
    // the generation it holds, observed, and converged.
    const reconciliation = result.body?.reconciliation as
        | {
              readonly status: {
                  readonly convergence: string;
                  readonly desiredGeneration: string | null;
                  readonly observedGeneration: string | null;
              };
              readonly history: readonly unknown[];
          }
        | undefined;
    assert.equal(reconciliation?.status.convergence, "converged");
    assert.equal(reconciliation?.status.desiredGeneration, result.body?.revision);
    assert.equal(reconciliation?.status.observedGeneration, result.body?.revision);
    assert.ok(Array.isArray(reconciliation?.history));
});

test("a workspace write changes the canonical catalog and answers with the new revision", async () => {
    const options = fixture();
    const read = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    const revision = String(read.body?.revision);

    const result = await call("PATCH", WORKSPACE_CATALOG_UPDATE_PATH, options, {
        workspaceId: "SimulatorLife/AutoDev",
        expectedRevision: revision,
        baseBranch: "release",
        agentRoles: ["worker"]
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.schema, "autodev-control-workspace-patch-v2");
    assert.equal(result.body?.id, "SimulatorLife/AutoDev");
    assert.equal(result.body?.changed, true);
    assert.notEqual(result.body?.revision, revision);
    const workspace = result.body?.workspace as
        | {
              readonly id: string;
              readonly baseBranch: string;
              readonly enabled: boolean;
              readonly agentRoles: readonly string[] | null;
          }
        | undefined;
    assert.equal(workspace?.id, "SimulatorLife/AutoDev");
    assert.equal(workspace?.baseBranch, "release");
    assert.equal(workspace?.enabled, true);
    assert.deepEqual(workspace?.agentRoles, ["worker"]);

    // The write reports the shared desired-vs-actual view and what it changed.
    // The observation is a second read of the canonical catalog, so the write
    // that landed is the generation the Runtime now holds.
    const patch = result.body as
        | {
              readonly reconciliation: {
                  readonly status: {
                      readonly convergence: string;
                      readonly desiredGeneration: string | null;
                      readonly observedGeneration: string | null;
                  };
              };
              readonly diff: {
                  readonly summary: string;
                  readonly identifier: string;
              };
          }
        | undefined;
    assert.equal(patch?.reconciliation.status.convergence, "converged");
    assert.equal(patch?.reconciliation.status.desiredGeneration, result.body?.revision);
    assert.equal(patch?.reconciliation.status.observedGeneration, result.body?.revision);
    // The diff names the fields that moved, in the catalog's own vocabulary.
    assert.match(patch?.diff.summary ?? "", /base branch/u);
    assert.match(patch?.diff.summary ?? "", /role scope/u);
    assert.doesNotMatch(patch?.diff.summary ?? "", /enablement/u);
    assert.equal(patch?.diff.identifier, result.body?.revision);

    // The file on disk carries the change, in the shape it already had.
    const written = readFileSync(options.catalogPath, "utf8");
    assert.match(written, /"baseBranch": "release"/u);
    assert.match(written, /"agentRoles": \[\n\s+"worker"\n\s+\]/u);
    assert.ok(written.endsWith("}\n"));
    assert.ok(written.includes('\n  "schema": "autodev-workspaces-v1",\n'));
    // The entry the write did not name is untouched.
    assert.match(written, /"id": "SimulatorLife\/Colourful-Life"/u);
    assert.match(written, /"baseBranch": "master"/u);
    // The answer names the file that is now on disk.
    assert.equal(result.body?.revision, sha256(written));
});

test("a workspace write is refused when the catalog moved since it was read", async () => {
    const options = fixture();
    const read = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    const revision = String(read.body?.revision);
    const before = readFileSync(options.catalogPath, "utf8");

    // Another writer changes the catalog first.
    writeFileSync(options.catalogPath, before.replace('"baseBranch": "master"', '"baseBranch": "trunk"'), "utf8");
    const moved = readFileSync(options.catalogPath, "utf8");

    const result = await call("PATCH", WORKSPACE_CATALOG_UPDATE_PATH, options, {
        workspaceId: "SimulatorLife/AutoDev",
        expectedRevision: revision,
        enabled: false
    });
    assert.equal(result.statusCode, 409);
    assert.equal(errorCode(result.body), "autodev_control_workspace_revision_conflict");
    // The refused write did not touch the file.
    assert.equal(readFileSync(options.catalogPath, "utf8"), moved);
});

test("a malformed workspace write is refused and the catalog is untouched", async () => {
    const options = fixture();
    const read = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    const revision = String(read.body?.revision);
    const before = readFileSync(options.catalogPath, "utf8");

    const bodies: readonly unknown[] = [
        // No revision to compare against.
        { workspaceId: "SimulatorLife/AutoDev", enabled: false },
        // A revision that is not one.
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: "not-a-revision", enabled: false },
        // A field of the wrong type.
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision, enabled: "yes" },
        // A role scope that is not a list of names.
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision, agentRoles: "worker" },
        // An identity is not a field a write may set.
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision, id: "SimulatorLife/Other" },
        // A write that changes nothing.
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision }
    ];
    for (const body of bodies) {
        const result = await call("PATCH", WORKSPACE_CATALOG_UPDATE_PATH, options, body);
        assert.equal(result.statusCode, 400, JSON.stringify(body));
        assert.equal(errorCode(result.body), "VALIDATION_ERROR", JSON.stringify(body));
    }
    assert.equal(readFileSync(options.catalogPath, "utf8"), before);
});

test("a write to a workspace the catalog does not declare is refused", async () => {
    const options = fixture();
    const read = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    const revision = String(read.body?.revision);
    const before = readFileSync(options.catalogPath, "utf8");

    const result = await call("PATCH", WORKSPACE_CATALOG_UPDATE_PATH, options, {
        workspaceId: "SimulatorLife/Nothing",
        expectedRevision: revision,
        enabled: false
    });
    assert.equal(result.statusCode, 404);
    assert.equal(errorCode(result.body), "autodev_control_workspace_unknown");
    assert.equal(readFileSync(options.catalogPath, "utf8"), before);
});

test("a workspace write without an operator is refused", async () => {
    const options = fixture();
    const read = await call("GET", WORKSPACE_CATALOG_READ_PATH, options);
    const revision = String(read.body?.revision);
    const before = readFileSync(options.catalogPath, "utf8");

    // No credential at all.
    const anonymous = await call(
        "PATCH",
        WORKSPACE_CATALOG_UPDATE_PATH,
        options,
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision, enabled: false },
        null,
        null
    );
    assert.equal(anonymous.statusCode, 401);
    assert.equal(errorCode(anonymous.body), "autodev_control_api_unauthorized");

    // A viewer is authorized to read, not to write the canonical catalog.
    const viewer = await call(
        "PATCH",
        WORKSPACE_CATALOG_UPDATE_PATH,
        options,
        { workspaceId: "SimulatorLife/AutoDev", expectedRevision: revision, enabled: false },
        VIEWER_ACTOR
    );
    assert.equal(viewer.statusCode, 403);
    assert.equal(errorCode(viewer.body), "autodev_control_api_forbidden");

    assert.equal(readFileSync(options.catalogPath, "utf8"), before);
});

test("the superseded direct workspace routes are retired", async () => {
    const options = fixture();
    const collection = await call("GET", "/control/workspaces", options);
    const detail = await call("PATCH", "/control/workspaces/SimulatorLife/AutoDev", options, { enabled: false });
    assert.equal(collection.statusCode, 404);
    assert.equal(detail.statusCode, 404);
    assert.equal(errorCode(detail.body), "autodev_control_api_unknown_path");
});
