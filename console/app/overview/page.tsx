import type { Metadata } from "next";
import React from "react";

import { PageBody } from "../../src/components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../src/components/layout/Panel.ts";
import { RuntimeLiveProjectionProvider } from "../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { LoadingSpinner } from "../../src/components/status/LoadingSpinner.ts";
import { OverviewSignals } from "../../src/features/overview/OverviewSignals.ts";
import type { ControlApiConfig } from "../../src/lib/server/control-api.ts";
import { ConsolePageShell, readNodeContext } from "../_console.ts";
import { readOverview } from "./overview-reads.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Overview" };

/**
Awaits the slow source reads so the landing content can stream first.
*/
async function OverviewSignalsSection({ config }: { readonly config: ControlApiConfig | null }): Promise<React.JSX.Element> {
    const data = await readOverview(config);
    // The live-activity panel is the Runtime's live state, and the browser
    // polls it from the shared live path rather than asking the router to
    // re-render the whole route -- which on this page would re-read the
    // fleet scan and the twenty-four hour Usage aggregation every five
    // seconds.
    return React.createElement(RuntimeLiveProjectionProvider, { initial: data.liveProjection }, React.createElement(OverviewSignals, { data }));
}

function OverviewSignalsLoading(): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: `${DETAIL_PANEL_CLASS} flex justify-center`,
            "aria-busy": "true",
            "data-overview-signals-loading": ""
        },
        React.createElement(LoadingSpinner, { label: "Loading overview" })
    );
}

export default function OverviewPage(): React.JSX.Element {
    const { section, config } = readNodeContext("/overview");
    const signalsFallback = React.createElement(OverviewSignalsLoading);
    const signalsContent = React.createElement(OverviewSignalsSection, {
        config
    });
    const signalsSuspense = React.createElement(React.Suspense, { fallback: signalsFallback }, signalsContent);

    return React.createElement(ConsolePageShell, { section }, React.createElement(PageBody, { feature: "overview" }, signalsSuspense));
}
