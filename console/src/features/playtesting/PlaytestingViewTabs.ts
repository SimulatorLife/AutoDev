"use client";

import React from "react";

import { TabNav } from "../../components/tabs/Tabs.ts";
import { parsePlaytestingScope, type PlaytestingScope, type PlaytestingView, playtestingViewHref } from "./playtesting-url.ts";
import { useChosenAddress } from "./use-chosen-address.ts";

/**
The Playtesting views, as links that keep the sessions chosen for review.

Choosing a session or a layout changes the address without another server
render, so the scope these links were rendered with can be older than the
choice. The address is read here instead.
*/
export function PlaytestingViewTabs({
    scope,
    tabs
}: {
    readonly scope: PlaytestingScope;
    readonly tabs: readonly { readonly id: PlaytestingView; readonly label: string }[];
}): React.JSX.Element {
    const address = useChosenAddress();
    const chosen = address === null ? scope : parsePlaytestingScope({ layout: address.getAll("layout"), sessions: address.getAll("sessions") });
    const current = { ...scope, layout: chosen.layout, selectedEpisodeIds: chosen.selectedEpisodeIds };
    return React.createElement(TabNav, {
        navLabel: "Playtesting views",
        basePath: "/playtesting",
        tabs,
        activeTabId: scope.view,
        hrefFor: (view) => playtestingViewHref(current, view as PlaytestingView)
    });
}
