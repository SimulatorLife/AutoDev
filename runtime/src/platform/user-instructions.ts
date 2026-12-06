import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compareStrings } from "../shared/sorting.ts";
import { runRulesyncGenerate } from "./runtime-files.ts";

/**
The providers whose user-level instructions carry AutoDev's agent baseline
(`.rulesync/global/rules/agent-baseline.md`): the instructions every AutoDev
agent shares, on every provider and in every workspace. They have their own
RuleSync input root, read only by this user-level render, so the repository's
project-level projection never carries a second copy. A role's own subagent prompt
adds only what is specific to that role, so the baseline must reach each
provider natively rather than through the role prompt.
*/
const USER_INSTRUCTION_TARGETS = ["codexcli", "claudecode", "antigravity-cli", "copilotcli"] as const;
const PROJECTED_CODEX_HOME = ".codex";
const USER_INSTRUCTIONS_SOURCE = path.join(".rulesync", "global");

/**
Render the user-level instruction files, keyed by their path relative to the
user's home. RuleSync's global mode writes into whatever home it is given, so
it renders into a private one and the caller places the files.
*/
export function renderUserInstructions(repositoryRoot: string): Map<string, string> {
    const projectedHome = mkdtempSync(path.join(tmpdir(), "autodev-instructions-home-"));
    try {
        runRulesyncGenerate(
            repositoryRoot,
            {
                global: true,
                inputRoots: [path.join(repositoryRoot, USER_INSTRUCTIONS_SOURCE)],
                targets: [...USER_INSTRUCTION_TARGETS],
                features: ["rules"],
                silent: true
            },
            projectedHome
        );
        const files = new Map<string, string>();
        const relatives = readdirSync(projectedHome, { recursive: true, encoding: "utf8" }).sort(compareStrings);
        for (const relative of relatives) {
            const projected = path.join(projectedHome, relative);
            if (lstatSync(projected).isFile()) files.set(relative, readFileSync(projected, "utf8"));
        }
        return files;
    } finally {
        rmSync(projectedHome, { recursive: true, force: true });
    }
}

/**
Where a rendered user-level instruction file is installed. Codex reads its
user-level files from `$CODEX_HOME`, which need not be `~/.codex`.
*/
export function userInstructionTarget(relative: string, home: string, codexHome: string): string {
    const [first, ...rest] = relative.split(path.sep);
    return first === PROJECTED_CODEX_HOME ? path.join(codexHome, ...rest) : path.join(home, relative);
}

/**
The user-level instructions as one `AGENTS.md`: the form a provider that
reads only `AGENTS.md` (MiniMax Code) installs.
*/
export function renderUserAgentsMd(repositoryRoot: string): string {
    const agentsMd = renderUserInstructions(repositoryRoot).get(path.join(PROJECTED_CODEX_HOME, "AGENTS.md"));
    if (agentsMd === undefined) throw new Error("RuleSync did not render the user-level AGENTS.md");
    return agentsMd;
}
