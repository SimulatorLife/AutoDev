import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { CONTROL_API_OPERATIONS_PATH, CONTROL_API_SKILLS_OPERATION_NAME } from "@simulatorlife/autodev-core";

import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const SERVICE_TOKEN = "s".repeat(64);
const VIEWER_ACTOR = "get-skills-operation-viewer";
const GET_SKILLS_PATH = `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_SKILLS_OPERATION_NAME}`;

function request(): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method: "GET",
        url: GET_SKILLS_PATH,
        headers: {
            host: "127.0.0.1",
            authorization: `Bearer ${SERVICE_TOKEN}`,
            "x-autodev-actor": VIEWER_ACTOR
        }
    }) as unknown as IncomingMessage;
}

test("get-skills returns the declared skill through its canonical operation", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "autodev-get-skills-operation-"));
    const previous = {
        home: process.env.HOME,
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        codexHome: process.env.CODEX_HOME
    };
    const repositoryRoot = join(root, "repo");
    const home = join(root, "home");
    const codexHome = join(root, "codex");
    const name = "canonical-operation-fixture";
    const description = "A skill declared for the canonical operation test.";

    try {
        const skillDirectory = join(repositoryRoot, ".rulesync", "skills", name);
        mkdirSync(skillDirectory, { recursive: true });
        mkdirSync(home, { recursive: true });
        mkdirSync(codexHome, { recursive: true });
        writeFileSync(
            join(skillDirectory, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${description}\n---\n\nFixture skill body.\n`,
            "utf8"
        );

        process.env.HOME = home;
        process.env.CODEX_HOME = codexHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = SERVICE_TOKEN;
        process.env.AUTODEV_CONTROL_VIEWERS = VIEWER_ACTOR;
        process.env.AUTODEV_CONTROL_OPERATORS = "";

        const response = responseRecorder();
        const handled = await didHandleControlApiRequest(request(), response, GET_SKILLS_PATH, {
            repositoryRoot,
            home,
            codexHome
        });

        assert.equal(handled, true);
        assert.equal(response.statusCode, 200);
        const envelope = JSON.parse(response.body) as {
            readonly ok?: boolean;
            readonly data?: {
                readonly schema?: string;
                readonly readOnly?: boolean;
                readonly valid?: boolean;
                readonly skills?: readonly { readonly name: string; readonly description: string }[];
            };
        };
        assert.equal(envelope.ok, true);
        assert.equal(envelope.data?.schema, "autodev-control-skills-v2");
        assert.equal(envelope.data?.readOnly, true);
        assert.equal(envelope.data?.valid, true);
        assert.ok(envelope.data?.skills?.some((skill) => skill.name === name && skill.description === description));
    } finally {
        const restore = (key: string, value: string | undefined): void => {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        };
        restore("HOME", previous.home);
        restore("AUTODEV_CONTROL_API_TOKEN", previous.token);
        restore("AUTODEV_CONTROL_VIEWERS", previous.viewers);
        restore("AUTODEV_CONTROL_OPERATORS", previous.operators);
        restore("CODEX_HOME", previous.codexHome);
        rmSync(root, { recursive: true, force: true });
    }
});
