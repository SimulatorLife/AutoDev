import type { ControlApiConcurrencyLimitSource, ControlApiConcurrencyStatus } from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { boundedLimitStep, type LimitRange, LimitStepper, UnlimitedLimitButton } from "../../components/forms/LimitControls.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";

export interface ConcurrencyLimitControlProperties {
    readonly concurrency?: ControlApiConcurrencyStatus | undefined;
    readonly returnTo: string;
}

const MAX_LIMIT = 999;
const DEFAULT_UNLIMITED_LIMIT = 8;

/**
The range a session concurrency limit may take, and the limit an unlimited
value steps from.

Zero is a real limit here: it is "no subagent threads at all", which is a
decision the operator can make. An unlimited limit has no number to step
from, so it steps from the limit the config file declares, and from the
router's own default when the file declared none.
*/
function concurrencyLimitRange(configFileLimit: number | null | undefined): LimitRange {
    return { min: 0, max: MAX_LIMIT, unlimitedBase: configFileLimit ?? DEFAULT_UNLIMITED_LIMIT };
}

/**
What the config file declares, in the operator's words.

The limit is absent when the file was there and could not be read, and that
is not a file that declares no limit: it says the cap the operator
configured is not the cap in force. So the three states keep three words.
*/
function configFileLimitLabel(limit: number | null | undefined): string {
    if (limit === undefined) return "not read";
    if (limit === null) return "Unlimited";
    return String(limit);
}

/**
What the operator is told about where the limit in force came from.

The Runtime publishes the source, so the Console renders it rather than
inferring it: a stored override, the limit the config file declares, or
nothing that could be read declaring a limit. A config file nobody could
read is named as such -- "the limit is the default" would be a claim about a
file the Runtime never read.
*/
function limitSourceLabel(source: ControlApiConcurrencyLimitSource | undefined, configFileLimit: number | null | undefined): string {
    // The config file's limit is absent when the file was there and could not be
    // read: nobody knows what it declares, so the page cannot say where the
    // limit in force came from.
    if (configFileLimit === undefined) return "Config file not read";
    if (source === "config_file") return "From config file";
    if (source === "default") return "Default configuration";
    // A source the Console has no word for. `stored_override` is rendered by the
    // stored-override branch and never reaches here; anything else is a value
    // this build does not know, and saying so is better than inventing a
    // source.
    return NOT_OBSERVED_LABEL;
}

/**
Interactive concurrency control for orchestrator subagent threads.

Provides stepper (− / +), explicit Unlimited selection, and reset-to-config
when a runtime stored override is in effect. Monotonically tracks revision
to detect and refuse conflicting concurrent operator edits.
*/
export function ConcurrencyLimitControl({ concurrency, returnTo }: ConcurrencyLimitControlProperties): React.JSX.Element {
    if (!concurrency || concurrency.effectivePerSessionLimit === undefined) {
        return React.createElement("span", { className: MUTED_META_CLASS, "data-status": "not-observed" }, NOT_OBSERVED_LABEL);
    }

    const effectiveLimit = concurrency.effectivePerSessionLimit;
    const isUnlimited = effectiveLimit === null;
    const configSource = concurrency.configSource;
    const isStoredOverride = configSource === "stored_override";
    const configFileLimit = concurrency.maxConcurrentThreadsPerSession;
    const limitRange = concurrencyLimitRange(configFileLimit);
    const decreaseValue = String(boundedLimitStep(effectiveLimit, -1, limitRange));
    const increaseValue = String(boundedLimitStep(effectiveLimit, 1, limitRange));
    const valueAttribute = String(effectiveLimit);

    const sourceLabel = isStoredOverride
        ? React.createElement(
              "span",
              {
                  className: "text-warning font-medium",
                  "data-concurrency-source": "stored_override"
              },
              "Stored override active",
              ` (config file: ${configFileLimitLabel(configFileLimit)})`
          )
        : React.createElement(
              "span",
              {
                  className: MUTED_TEXT_CLASS,
                  "data-concurrency-source": configSource ?? "not-observed"
              },
              limitSourceLabel(configSource, configFileLimit)
          );
    const revisionLabel =
        concurrency.revision === undefined
            ? null
            : React.createElement(
                  "span",
                  {
                      className: `${MUTED_TEXT_CLASS} tabular-nums`,
                      "data-concurrency-revision": String(concurrency.revision)
                  },
                  `• rev ${concurrency.revision}`
              );

    const stepper = React.createElement(
        "div",
        {
            className: "inline-flex items-center gap-1",
            "data-concurrency-stepper": "true"
        },
        React.createElement(LimitStepper, {
            value: effectiveLimit,
            decrease: {
                name: "setLimit",
                value: decreaseValue,
                ariaLabel: "Decrease session concurrency limit",
                title: "Decrease session concurrency limit",
                dataAttributes: { "data-step": "concurrency-minus" }
            },
            increase: {
                name: "setLimit",
                value: increaseValue,
                ariaLabel: "Increase session concurrency limit",
                title: "Increase session concurrency limit",
                dataAttributes: { "data-step": "concurrency-plus" }
            },
            valueDataAttributes: { "data-concurrency-value": valueAttribute },
            valueTitle: isUnlimited ? "Unlimited (no ceiling)" : undefined,
            valueClassName: "border border-border rounded bg-surface"
        })
    );

    return React.createElement(
        // A write surface inside a table cell is a group of controls rather
        // than a landmark: the operator finds it in the cell, and an
        // anonymous landmark for every row is a list of names that name nothing.
        "form",
        {
            role: "group",
            action: "/api/agents/concurrency",
            method: "POST",
            className: "flex flex-col items-start gap-1.5",
            "data-concurrency-form": "true"
        },
        React.createElement("input", {
            type: "hidden",
            name: "returnTo",
            value: returnTo
        }),
        concurrency.revision === undefined
            ? null
            : React.createElement("input", {
                  type: "hidden",
                  name: "revision",
                  value: String(concurrency.revision)
              }),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            stepper,
            React.createElement(UnlimitedLimitButton, {
                name: "setUnlimited",
                value: "true",
                isUnlimited,
                ariaLabel: "Set session concurrency limit to Unlimited",
                title: "Unlimited means no per-session subagent ceiling. Agents can spawn up to system capacity.",
                dataAttributes: { "data-concurrency-unlimited": "true" }
            }),
            isStoredOverride
                ? React.createElement(
                      Button,
                      {
                          type: "submit",
                          name: "resetToConfigFile",
                          value: "true",
                          size: "compact",
                          variant: "outline",
                          className: "inline-flex shrink-0 items-center gap-1 text-xs",
                          ariaLabel: "Reset session concurrency limit to config file",
                          title: "Clear stored override and restore limit from config file",
                          dataAttributes: { "data-concurrency-reset": "true" }
                      },
                      "Reset to config"
                  )
                : null
        ),
        React.createElement("div", { className: "flex flex-wrap items-center gap-1.5 text-xs" }, sourceLabel, revisionLabel)
    );
}
