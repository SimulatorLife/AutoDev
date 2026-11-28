/**
The operator's Codex login, shared with isolated Codex homes.

Runtime launches some Codex turns in a private `CODEX_HOME` so they load none
of the operator's configuration, hooks, instructions or MCP servers. Those
turns still run on the operator's own Codex account, so the isolated home
links the operator's login file rather than copying it: a token refresh
written by the isolated turn lands in the one login file every other Codex
process reads.
*/
import { existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const CODEX_AUTH_FILE = "auth.json";

/**
The Codex home whose login isolated turns share.
*/
export function operatorCodexHome(
  environment: NodeJS.ProcessEnv = process.env
): string {
  return (
    environment.CODEX_HOME?.trim() ||
    path.join(environment.HOME?.trim() || homedir(), ".codex")
  );
}

/**
Whether the operator's Codex home holds a login an isolated turn can use.
*/
export function hasCodexLogin(sourceCodexHome: string): boolean {
  const source = path.join(sourceCodexHome, CODEX_AUTH_FILE);
  return existsSync(source) && lstatSync(source).isFile();
}

/**
Link the operator's Codex login into an isolated Codex home, replacing any
link a previous turn left there.
*/
export function linkCodexLogin(
  sourceCodexHome: string,
  isolatedCodexHome: string
): void {
  const source = path.join(sourceCodexHome, CODEX_AUTH_FILE);
  if (!hasCodexLogin(sourceCodexHome)) {
    throw new Error(
      `The source Codex login ${source} is missing; run \`codex login\` first.`
    );
  }
  const destination = path.join(isolatedCodexHome, CODEX_AUTH_FILE);
  rmSync(destination, { force: true });
  symlinkSync(source, destination);
}
