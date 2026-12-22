import React from "react";

import { Button } from "./Button.ts";

/**
The Console's bounded numeric limit control.

Two features offer the same control: the provider row's agent limits and the
agents page's session concurrency limit. Each of them spelled the stepper,
the value and the Unlimited button for itself, and the copies had drifted:
the provider's stepper started an unlimited axis at 1 while the concurrency
stepper started it at the limit the config file declares, and the two
controls drew their value differently.

So the control lives here, and what the features still own is stated as
data: the range a limit may take, the value an unlimited limit steps from,
the field names and actions their forms post, and the words their operators
read.
*/

/**
The range a limit may take, and the limit an unlimited value steps from.
*/
export interface LimitRange {
    /**
  The smallest limit the control may set.
  */
    readonly min: number;
    /**
  The largest limit the control may set.
  */
    readonly max: number;
    /**
  The limit an unlimited value steps from.

  An unlimited limit has no number to step from, so the control needs one:
  the provider's axes start at their minimum, because zero is not a limit
  there, and the concurrency control starts at the limit the config file
  declares, or at the router's own default when the file declared none.
  */
    readonly unlimitedBase: number;
}

/**
The value one step of the control sets, clamped to the range it may take.

An unlimited value steps from the range's base rather than from zero, so
stepping away from "no limit" never lands on a limit that forbids the work
the operator was limiting.
*/
export function boundedLimitStep(current: number | null, delta: number, range: LimitRange): number {
    const base = current ?? range.unlimitedBase;
    return Math.min(range.max, Math.max(range.min, base + delta));
}

/**
One step of the control: the field name it submits under, the value it
would set, and the words that name it.
*/
interface LimitStepButtonProperties {
    readonly name: string;
    readonly value: string;
    readonly ariaLabel: string;
    readonly title: string;
    readonly dataAttributes: Readonly<Record<string, string>>;
}

interface LimitStepperProperties {
    /**
  The limit in force; `null` is the explicit Unlimited choice.
  */
    readonly value: number | null;
    readonly decrease: LimitStepButtonProperties;
    readonly increase: LimitStepButtonProperties;
    /**
  Marks the value element for tests and stable browser assertions.
  */
    readonly valueDataAttributes: Readonly<Record<string, string>>;
    /**
  The value element's title, when the limit has a state to name.
  */
    readonly valueTitle?: string | undefined;
    /**
  Extra classes on the value element.
  */
    readonly valueClassName?: string | undefined;
}

const LIMIT_STEP_BUTTON_CLASS = "inline-flex shrink-0 items-center justify-center leading-none";
const LIMIT_VALUE_CLASS = "inline-flex h-7 w-8 shrink-0 items-center justify-center text-center font-mono text-xs tabular-nums text-fg";

/**
The `− n +` control that sets a bounded limit.

The stepper renders only its own controls: the row they sit in, the label
above them and the form they submit are the feature's own layout.
*/
export function LimitStepper({
    value,
    decrease,
    increase,
    valueDataAttributes,
    valueTitle,
    valueClassName
}: LimitStepperProperties): React.JSX.Element {
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(
            Button,
            {
                type: "submit",
                name: decrease.name,
                value: decrease.value,
                size: "icon",
                className: LIMIT_STEP_BUTTON_CLASS,
                ariaLabel: decrease.ariaLabel,
                title: decrease.title,
                dataAttributes: decrease.dataAttributes
            },
            "−"
        ),
        React.createElement(
            "span",
            {
                className: valueClassName === undefined ? LIMIT_VALUE_CLASS : `${LIMIT_VALUE_CLASS} ${valueClassName}`,
                ...valueDataAttributes,
                ...(valueTitle !== undefined && { title: valueTitle })
            },
            value === null ? "∞" : String(value)
        ),
        React.createElement(
            Button,
            {
                type: "submit",
                name: increase.name,
                value: increase.value,
                size: "icon",
                className: LIMIT_STEP_BUTTON_CLASS,
                ariaLabel: increase.ariaLabel,
                title: increase.title,
                dataAttributes: increase.dataAttributes
            },
            "+"
        )
    );
}

interface UnlimitedLimitButtonProperties {
    /**
  The field name the button submits its value under.
  */
    readonly name: string;
    /**
  The value the button sets.
  */
    readonly value: string;
    /**
  Whether the limit in force is the Unlimited choice.
  */
    readonly isUnlimited: boolean;
    readonly ariaLabel: string;
    readonly title: string;
    /**
  The feature's own selector for this control.
  */
    readonly dataAttributes: Readonly<Record<string, string>>;
}

/**
The control that sets a limit to Unlimited.

Unlimited is a choice an operator makes rather than a value that happens to
be missing, so the button says so and shows the choice it has made.
*/
export function UnlimitedLimitButton({
    name,
    value,
    isUnlimited,
    ariaLabel,
    title,
    dataAttributes
}: UnlimitedLimitButtonProperties): React.JSX.Element {
    const indicator = React.createElement(
        "span",
        {
            className: `inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                isUnlimited ? "border-accent bg-accent text-fg-inverse" : "border-border-strong bg-surface"
            }`,
            "aria-hidden": "true"
        },
        isUnlimited ? React.createElement("span", { className: "text-micro font-bold leading-none" }, "✓") : null
    );
    return React.createElement(
        Button,
        {
            type: "submit",
            name,
            value,
            size: "compact",
            variant: "secondary",
            className: "inline-flex shrink-0 items-center gap-1.5",
            ariaLabel,
            title,
            dataAttributes: {
                ...dataAttributes,
                "data-checked": isUnlimited ? "true" : "false"
            }
        },
        indicator,
        "Unlimited"
    );
}
