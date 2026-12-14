/**
The canonical Tools catalog projection.

RuleSync owns declarations; the execution contract owns role exposure. The
data adapter joins those sources, while this module marks whether both reads
were observed and validates the response envelope shared with the Console.
*/
import { CONTROL_API_TOOLS_SCHEMA_ID, controlApiToolsResponseSchema } from "@simulatorlife/autodev-core";
import { RuleSyncRepository, ToolCatalogAdapter } from "@simulatorlife/autodev-data";

import { getDefaultExecutionContract, isExecutionContractObserved } from "../shared/execution-contract.ts";

export function readToolsCatalog(repositoryRoot: string) {
    const executionContract = getDefaultExecutionContract();
    const executionContractObserved = isExecutionContractObserved();
    const mcpState = new RuleSyncRepository(repositoryRoot).loadMcpState();
    const catalog = new ToolCatalogAdapter({ repositoryRoot }).fromMcpState(mcpState, executionContract.roles ?? {});
    const hasRulesyncTools = catalog.tools.some((tool) => tool.sourceAuthority === "rulesync-mcp" || tool.sourceAuthority === "rulesync-plugin");
    const coverage =
        catalog.validity === "valid" ? (catalog.tools.length === 0 ? "unavailable" : hasRulesyncTools ? "complete" : "partial") : "unknown";

    return controlApiToolsResponseSchema.parse({
        schema: CONTROL_API_TOOLS_SCHEMA_ID,
        source: catalog.source,
        readOnly: true,
        coverage,
        validity: catalog.validity,
        executionContractObserved,
        totalTools: executionContractObserved && catalog.validity === "valid" ? catalog.tools.length : null,
        tools: catalog.tools,
        usageLink: "/usage"
    });
}
