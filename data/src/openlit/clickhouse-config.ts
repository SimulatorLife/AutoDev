import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { DEFAULT_CLICKHOUSE_URL } from "../clickhouse/clickhouse-client.ts";

const DATABASE_PASSWORD_LINE = /^OPENLIT_DB_PASSWORD=(.*)$/mu;

export interface OpenLitClickHouseOptions {
  readonly codexHome?: string;
  readonly clickhouseUrl?: string;
  readonly dbUser?: string;
  readonly dbPassword?: string;
  readonly dbName?: string;
}

export interface OpenLitClickHouseConnection {
  readonly clickhouseUrl: string;
  readonly endpoint: string;
}

function readDatabasePassword(codexHome: string): string {
  const secretFile = path.join(codexHome, "openlit-secrets.env");
  if (!existsSync(secretFile)) return "";
  const match = readFileSync(secretFile, "utf8").match(DATABASE_PASSWORD_LINE);
  return match?.[1]?.trim() ?? "";
}

/**
Resolve ClickHouse credentials once for every Data-owned OpenLIT projection adapter.
*/
export function resolveOpenLitClickHouseConnection(
  options: OpenLitClickHouseOptions = {},
  environment: NodeJS.ProcessEnv = process.env
): OpenLitClickHouseConnection {
  const codexHome =
    options.codexHome?.trim() ||
    environment.CODEX_HOME ||
    path.join(environment.HOME || homedir(), ".codex");
  const clickhouseUrl =
    options.clickhouseUrl ||
    environment.CLICKHOUSE_URL ||
    DEFAULT_CLICKHOUSE_URL;
  const databaseUser =
    options.dbUser || environment.OPENLIT_DB_USER || "default";
  const databasePassword =
    options.dbPassword ||
    environment.OPENLIT_DB_PASSWORD ||
    readDatabasePassword(codexHome);
  const databaseName =
    options.dbName || environment.OPENLIT_DB_NAME || "openlit";
  const endpoint = `${clickhouseUrl}/?user=${encodeURIComponent(
    databaseUser
  )}&password=${encodeURIComponent(databasePassword)}&database=${encodeURIComponent(
    databaseName
  )}`;
  return { clickhouseUrl, endpoint };
}
