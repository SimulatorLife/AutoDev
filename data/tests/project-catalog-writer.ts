import { parentPort, workerData } from "node:worker_threads";

import { recordProjectObservation } from "../src/workspaces/project-catalog.ts";

interface ProjectCatalogWorkerData {
    readonly checkoutPath: string;
    readonly options: {
        readonly home: string;
        readonly environment: NodeJS.ProcessEnv;
    };
}

const data = workerData as ProjectCatalogWorkerData;
const observation = recordProjectObservation(data.checkoutPath, data.options);
parentPort?.postMessage({
    projectId: observation.project.projectId,
    checkoutId: observation.project.checkoutId,
    catalogPath: observation.catalogPath
});
