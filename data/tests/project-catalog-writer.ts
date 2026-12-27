import { ObservedProjectCatalogBusyError, type ProjectObservationWrite, recordProjectObservation } from "../src/workspaces/project-catalog.ts";

interface ProjectCatalogProcessInput {
    readonly checkoutPath: string;
    readonly options: {
        readonly home: string;
        readonly environment: NodeJS.ProcessEnv;
    };
}

const data = JSON.parse(process.argv[2]!) as ProjectCatalogProcessInput;
let observation: ProjectObservationWrite | undefined;
for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
        observation = recordProjectObservation(data.checkoutPath, data.options);
        break;
    } catch (error) {
        if (attempt === 19 || !(error instanceof ObservedProjectCatalogBusyError)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
}
if (!observation) throw new Error("Project observation did not settle.");
process.stdout.write(
    JSON.stringify({
        projectId: observation.project.projectId,
        checkoutId: observation.project.checkoutId,
        catalogPath: observation.catalogPath
    })
);
