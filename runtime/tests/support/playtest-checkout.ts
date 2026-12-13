/**
Real committed-build preparation for Playtesting tests, isolated from CODEX_HOME.
*/
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
    parseWorkspaceConfig,
    WORKSPACE_CONFIG_FILE,
    type WorkspacePlaytestApproval,
    type WorkspacePlaytestSection
} from "@simulatorlife/autodev-core";
import { parseJsoncObject } from "@simulatorlife/autodev-data/files";

import { type PreparedPlaytestSandbox, preparePlaytestSandbox } from "../../src/playtesting/docker-sandbox.ts";

/**
The synthetic fixture game's directory: its `autodev.jsonc` and adapter modules.
*/
export const PLAYTEST_FIXTURE_ROOT = fileURLToPath(new URL("../fixtures/playtesting/", import.meta.url));

/**
The fixture workspace config as a mutable plain object.
*/
export function readFixtureWorkspaceConfigObject(): Record<string, unknown> & { playtest: Record<string, any> } {
    return parseJsoncObject(readFileSync(path.join(PLAYTEST_FIXTURE_ROOT, WORKSPACE_CONFIG_FILE), "utf8"), WORKSPACE_CONFIG_FILE) as Record<
        string,
        unknown
    > & { playtest: Record<string, any> };
}

/**
The fixture's validated `playtest` section.
*/
export function readFixturePlaytestSection(): WorkspacePlaytestSection {
    return parseWorkspaceConfig(readFixtureWorkspaceConfigObject()).playtest!;
}

/**
Write the fixture `autodev.jsonc` into a checkout, optionally edited first.
*/
export function writeFixtureWorkspaceConfig(
    root: string,
    edit: (config: ReturnType<typeof readFixtureWorkspaceConfigObject>) => void = () => {}
): void {
    const config = readFixtureWorkspaceConfigObject();
    edit(config);
    writeFileSync(path.join(root, WORKSPACE_CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");
}

/**
Commit every file in a fixture checkout so the Runtime can snapshot it.
*/
export function commitFixtureCheckout(root: string): string {
    execFileSync("git", ["init", "--quiet", root]);
    execFileSync("git", ["-C", root, "add", "--all"]);
    execFileSync("git", ["-C", root, "-c", "user.email=test@example.invalid", "-c", "user.name=Playtest test", "commit", "--quiet", "-m", "fixture"]);
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8"
    }).trim();
}

/**
The production preparer with a temporary snapshot root.
*/
export function isolatedPlaytestPreparer(): {
    readonly prepare: (approval: WorkspacePlaytestApproval) => PreparedPlaytestSandbox;
    readonly cleanup: () => void;
} {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), "autodev-playtest-snapshots-"));
    const snapshotRoot = realpathSync(temporaryRoot);
    return {
        prepare: (approval) => preparePlaytestSandbox(approval, { snapshotRoot }),
        cleanup: () => rmSync(snapshotRoot, { recursive: true, force: true })
    };
}
