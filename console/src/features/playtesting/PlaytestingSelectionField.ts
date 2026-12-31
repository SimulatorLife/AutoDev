"use client";

import React from "react";

import { useChosenAddress } from "./use-chosen-address.ts";

/**
The sessions chosen for analyst review, as a field a filter form submits.

Choosing a session changes the address without another server render, so the
scope a form was rendered with can be older than the selection. The address is
read here instead.
*/
export function PlaytestingSelectionField(): React.JSX.Element | null {
    const sessions = useChosenAddress()?.get("sessions");
    return sessions ? React.createElement("input", { type: "hidden", name: "sessions", value: sessions }) : null;
}
