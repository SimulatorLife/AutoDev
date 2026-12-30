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
function boundedLimitStep(current: number | null, delta: number, range: LimitRange): number {
    const base = current ?? range.unlimitedBase;
    return Math.min(range.max, Math.max(range.min, base + delta));
}

interface LimitStepperProperties {
    /**
  The limit in force; `null` is the explicit Unlimited choice.
  */
    readonly value: number | null;
    readonly range: LimitRange;
    /**
  The field name both steps submit their value under.
  */
    readonly name: string;
    /**
  What is limited, completing "Decrease ..." and "Increase ...".
  */
    readonly subject: string;
    /**
  The `data-step` prefix that identifies this stepper's two buttons.
  */
    readonly stepId: string;
    /**
  Marks the value element for tests and stable browser assertions.
  */
    readonly valueDataAttributes: Readonly<Record<string, string>>;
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
above them and the form they submit are the feature's own layout. A step that
would submit the limit already in force is disabled, and every other step's
title names the value it sets.
*/
export function LimitStepper({
    value,
    range,
    name,
    subject,
    stepId,
    valueDataAttributes,
    valueClassName
}: LimitStepperProperties): React.JSX.Element {
    const stepButton = (delta: -1 | 1): React.JSX.Element => {
        const next = boundedLimitStep(value, delta, range);
        const isBoundary = next === value;
        const action = `${delta < 0 ? "Decrease" : "Increase"} ${subject}`;
        return React.createElement(
            Button,
            {
                type: "submit",
                name,
                value: String(next),
                size: "icon",
                className: LIMIT_STEP_BUTTON_CLASS,
                disabled: isBoundary,
                ariaLabel: action,
                title: isBoundary ? `Already at the ${delta < 0 ? "minimum" : "maximum"} of ${next}` : `Set to ${next}`,
                dataAttributes: { "data-step": `${stepId}-${delta < 0 ? "minus" : "plus"}` }
            },
            delta < 0 ? "−" : "+"
        );
    };
    return React.createElement(
        React.Fragment,
        null,
        stepButton(-1),
        React.createElement(
            "span",
            {
                className: valueClassName === undefined ? LIMIT_VALUE_CLASS : `${LIMIT_VALUE_CLASS} ${valueClassName}`,
                ...valueDataAttributes,
                ...(value === null && { role: "img", "aria-label": "Unlimited", title: "Unlimited" })
            },
            value === null ? "∞" : String(value)
        ),
        stepButton(1)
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
be missing, so the button says so and shows the choice it has made. Once it is
the limit in force there is nothing left to submit, so the button is pressed
and disabled.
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
            disabled: isUnlimited,
            ariaPressed: isUnlimited,
            ariaLabel,
            title,
            dataAttributes
        },
        indicator,
        "Unlimited"
    );
}
