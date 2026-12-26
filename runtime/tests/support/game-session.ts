/**
Small game repositories and the sandbox the game-session tests open them in.

Every fixture is local: no test here needs a network, a registry or a real
framework.
*/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { PlaytestConsideredLaunchCandidate, PlaytestLaunchCandidate } from "@simulatorlife/autodev-core";
import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";

import {
    type GameSession,
    GameSessionSandbox,
    type GameSessionSandboxOptions,
    type OpenGameSessionRequest
} from "../../src/playtesting/game-session/index.ts";
import { removePrivateTree } from "../../src/playtesting/game-session/private-tree.ts";
import { findPnpmGlobalBinary } from "../../src/shared/managed-toolchain.ts";
import { hasSandbox } from "./confined-network.ts";

/**
Whether this machine can run a real confined launch.
*/
export const canLaunchGames: boolean = hasSandbox && findPnpmGlobalBinary("pnpm") !== null;

export const PNPM_LOCKFILE = "lockfileVersion: '9.0'\n";

export type FixtureFiles = Readonly<Record<string, string>>;

export function writeFixtureFiles(root: string, files: FixtureFiles): void {
    for (const [name, content] of Object.entries(files)) {
        const target = path.join(root, name);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
    }
}

export function fixtureGit(root: string, ...arguments_: readonly string[]): string {
    return runCheckedCommandSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...arguments_], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
    }).trim();
}

export function temporaryDirectory(t: TestContext): string {
    const created = mkdtempSync(path.join(tmpdir(), "autodev-game-"));
    const root = realpathSync(created);
    t.after(() => removePrivateTree(root));
    return root;
}

/**
A committed game repository.
*/
export function gameRepository(t: TestContext, files: FixtureFiles): string {
    const root = temporaryDirectory(t);
    writeFixtureFiles(root, files);
    fixtureGit(root, "init", "--quiet", "--initial-branch=main");
    fixtureGit(root, "add", "--all");
    fixtureGit(root, "commit", "--quiet", "--message=fixture");
    return root;
}

export function packageManifest(scripts: Readonly<Record<string, string>>, extra: Readonly<Record<string, unknown>> = {}): string {
    return JSON.stringify({ name: "fixture-game", version: "1.0.0", private: true, scripts, ...extra });
}

/**
A Node server that answers `path` with a page and announces nothing.
*/
export function pageServer(options: { readonly host?: string; readonly path?: string; readonly before?: string } = {}): string {
    return `${options.before ?? ""}
import { createServer } from "node:http";
const page = ${JSON.stringify(options.path ?? "/")};
const server = createServer((request, response) => {
    const found = request.url === page;
    response.writeHead(found ? 200 : 404, { "content-type": "text/html" });
    response.end(found ? "<!doctype html><title>game</title>" : "missing");
});
server.listen(0, ${JSON.stringify(options.host ?? "127.0.0.1")}, () => globalThis.onListening?.(server.address().port));
`;
}

export function considered(candidate: PlaytestLaunchCandidate, evidence: readonly string[] = ["package.json"]): PlaytestConsideredLaunchCandidate {
    return { candidate, reason: "The fixture declares it.", evidence };
}

export function scriptCandidate(
    script: string,
    overrides: Partial<Extract<PlaytestLaunchCandidate, { readonly kind: "script" }>> = {}
): PlaytestConsideredLaunchCandidate {
    return considered({ kind: "script", packagePath: ".", script, install: false, buildScript: null, ...overrides });
}

export interface OpenedGame {
    readonly session: GameSession;
    readonly sandbox: GameSessionSandbox;
    /**
  The sandbox's private root.
  */
    readonly root: string;
    readonly controller: AbortController;
}

export async function openGame(
    t: TestContext,
    workspace: string,
    options: GameSessionSandboxOptions & {
        readonly source?: OpenGameSessionRequest["source"];
        readonly allowRegistryInstall?: boolean;
        readonly attempts?: number;
        readonly wallTimeMs?: number;
    } = {}
): Promise<OpenedGame> {
    const { source = "commit", allowRegistryInstall = false, attempts = 3, wallTimeMs = 120_000, ...sandboxOptions } = options;
    // Closed before its files are removed: test hooks run in this order.
    let close = (): Promise<unknown> => Promise.resolve();
    t.after(() => close());
    const root = sandboxOptions.root ?? path.join(temporaryDirectory(t), "p");
    const sandbox = new GameSessionSandbox({ ...sandboxOptions, root });
    const controller = new AbortController();
    const opened = await sandbox.open({
        workspace,
        source,
        grant: {
            limits: {
                episodeCount: 1,
                wallTimeMs,
                inputsPerEpisode: 1,
                toolCallsPerEpisode: 1,
                modelCostUsdCentsPerEpisode: 1,
                artifactBytesPerEpisode: 1024,
                launchAttemptsPerEpisode: attempts
            },
            allowRegistryInstall,
            revokedAt: null
        },
        limits: { wallTimeMs, launchAttemptsPerEpisode: attempts },
        signal: controller.signal
    });
    assert.equal(opened.status, "open");
    const { session } = opened as Extract<typeof opened, { readonly status: "open" }>;
    close = () => session.close();
    return { session, sandbox, root, controller };
}
