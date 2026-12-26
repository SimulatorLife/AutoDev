/**
A Runtime that opens a game session and is then killed outright, with its
command supervisor, as a crash or a power cut would.

Run as a program it is that Runtime; imported it starts one.
*/
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { GameSessionSandbox } from "../../src/playtesting/game-session/index.ts";
import { isEntryPoint } from "../../src/shared/entry-point.ts";
import { scriptCandidate } from "./game-session.ts";

export interface OrphanOwner {
    readonly log: string;
    /**
  Resolves once the owner is gone, and its lease with it.
  */
    crash(): Promise<void>;
}

function kill(pid: number): void {
    try {
        process.kill(pid, "SIGKILL");
    } catch {
        // Already gone.
    }
}

export async function startOrphanOwner(t: TestContext, target: { readonly root: string; readonly workspace: string }): Promise<OrphanOwner> {
    const owner: ChildProcess = spawn(process.execPath, [fileURLToPath(import.meta.url), target.root, target.workspace], {
        stdio: ["ignore", "pipe", "inherit"]
    });
    t.after(() => {
        kill(owner.pid!);
    });
    const lines = createInterface({ input: owner.stdout! });
    // Closed output means the fixture Runtime ended first.
    const [line] = (await Promise.race([once(lines, "line"), once(lines, "close")])) as [string?];
    lines.close();
    if (typeof line !== "string") throw new TypeError("The fixture Runtime ended before it started the game.");
    const { log } = JSON.parse(line) as { log: string };
    return {
        log,
        async crash() {
            const [session = ""] = readdirSync(path.join(target.root, "s"));
            const record = JSON.parse(readFileSync(path.join(target.root, "s", session, "session.json"), "utf8")) as {
                supervisors: { pid: number }[];
            };
            for (const supervisor of record.supervisors) kill(supervisor.pid);
            const exited = once(owner, "exit");
            kill(owner.pid!);
            await exited;
        }
    };
}

async function own(root: string, workspace: string): Promise<void> {
    const limits = { wallTimeMs: 120_000, launchAttemptsPerEpisode: 1 };
    const opened = await new GameSessionSandbox({ root }).open({
        workspace,
        source: "commit",
        grant: {
            limits: {
                ...limits,
                episodeCount: 1,
                inputsPerEpisode: 1,
                toolCallsPerEpisode: 1,
                modelCostUsdCentsPerEpisode: 1,
                artifactBytesPerEpisode: 1024
            },
            allowRegistryInstall: false,
            revokedAt: null
        },
        limits,
        signal: new AbortController().signal
    });
    if (opened.status !== "open") throw new Error(opened.reason);
    await opened.session.launch(scriptCandidate("start"));
    while (!opened.session.readLog("attempt-1-serve")?.includes("PIDS ")) await delay(50);
    console.log(JSON.stringify({ log: opened.session.readLog("attempt-1-serve") }));
    await delay(120_000);
}

if (isEntryPoint(import.meta.url)) await own(process.argv[2]!, process.argv[3]!);
