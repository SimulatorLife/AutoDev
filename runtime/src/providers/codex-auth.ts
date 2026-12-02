import { readFile } from "node:fs/promises";

/**
The Codex auth file the codex route authenticates with. It is resolved per
call so a deployment -- or a test -- can point the router at a specific
file without restarting the process.
*/
function codexAuthFile(environment: NodeJS.ProcessEnv): string {
  const codexHome =
    environment.CODEX_HOME ?? `${environment.HOME ?? process.cwd()}/.codex`;
  return environment.CODEX_ROUTER_AUTH_FILE ?? `${codexHome}/auth.json`;
}

export async function loadCodexAuth(
  environment: NodeJS.ProcessEnv = process.env
): Promise<{
  token: string;
  accountId: string;
}> {
  const file = codexAuthFile(environment);
  const auth = JSON.parse(await readFile(file, "utf8"));
  const token = auth.tokens?.access_token;
  const accountId = auth.tokens?.account_id;
  if (!token || !accountId)
    throw new Error(
      `Codex auth is missing access_token or account_id in ${file}`
    );
  return { token, accountId };
}
