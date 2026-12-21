import type { ControlApiWorkspaceCodeGraphStatusResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { WorkspaceCodeGraphSection } from "../../../../src/features/workspaces/WorkspaceCodeGraphSection.ts";
import { controlApiFailureCode, type ControlApiResult } from "../../../../src/lib/server/control-api.ts";

export async function WorkspaceCodeGraphStatusRead({
    statusPromise
}: {
    readonly statusPromise: Promise<ControlApiResult<ControlApiWorkspaceCodeGraphStatusResponse>>;
}): Promise<React.JSX.Element> {
    const result = await statusPromise;
    return React.createElement(WorkspaceCodeGraphSection, {
        status: result.kind === "ok" ? result.data : null,
        ...(result.kind !== "ok" && {
            unavailable: {
                code: controlApiFailureCode(result),
                message: result.message
            }
        })
    });
}
