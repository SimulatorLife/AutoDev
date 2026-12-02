import { mkdirSync } from "node:fs";
import path from "node:path";

import { materializeRuntimeSourceGeneration } from "../../src/platform/runtime-source-generation.ts";

export function routerWorkerTree(home: string, source: string) {
  const nodeModules = path.join(home, ".deps-0000000000000000", "node_modules");
  mkdirSync(nodeModules, { recursive: true });
  const files = new Map([
    ["router/server.ts", source],
    ["router/ingress-main.ts", ""],
    [
      "package.json",
      '{"name":"@simulatorlife/autodev-runtime","type":"module"}\n'
    ]
  ]);
  return { files, nodeModules };
}

export function publishRouterWorker(home: string, source: string): string {
  const { generation } = materializeRuntimeSourceGeneration(
    home,
    routerWorkerTree(home, source)
  );
  return path.join(home, generation, "router", "server.ts");
}
