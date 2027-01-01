import React from "react";

import { SELECT_CONTROL_CLASS } from "../ui/field-classes.ts";
import { MUTED_META_CLASS } from "../ui/text-classes.ts";
import { SELECT_CONTROL_WRAPPER_CLASS, SelectChevron } from "./SelectChevron.ts";

/**
The Console's single select control.

Selects stay native elements so keyboard behaviour, form submission, and
platform picker behaviour remain correct, but every one of them is styled
here. Native `appearance` is dropped so the closed control cannot fall back
to the platform's light widget, which is how a light select ended up inside
a dark-only product; the chevron is drawn from the shared icon set instead.

The dropdown list itself is themed by the document-level
`color-scheme: dark` in `app/globals.css`, so the opened list matches the
closed control.

The control chrome itself lives in `ui/field-classes.ts`, because it is shared
with the controls that have no component -- a text input, a date input. What
the select adds to that shared chrome is its cursor: a select is a target, so
it shows the pointer, while a text field shows the caret.
*/

const CONTROL_CLASS = SELECT_CONTROL_CLASS;

interface SelectOption {
    readonly value: string;
    readonly label: string;
    readonly disabled?: boolean | undefined;
}

export interface SelectFieldProperties {
    readonly name: string;
    /**
  DOM id for the control, when one control repeats on a page.
  
  The id is what a `<label for>` points at, so two controls sharing an id
  leave every label ambiguous: the screen reader announces whichever one the
  DOM happens to resolve, and clicking either label focuses the first. `name`
  cannot be used for this, because the name is the wire contract with the
  route and several role controls legitimately submit `priority` from
  different forms on the same page.
  */
    readonly id?: string | undefined;
    /**
  Accessible label rendered before the control.
  */
    readonly label: string;
    /**
  Render `label` for assistive technology only.
  
  A dense grid row already names its control in visible text beside it -- the
  role name next to that role's priority and model selects, for instance --
  so repeating the label in front of every control doubles the words without
  adding any. The label still reaches a screen reader, which is the point: it
  is removed from the *visual* layout, not from the accessible name.
  `aria-label` would be wrong here because it would replace the name rather
  than reuse the same string the reader can see on the row, which is what
  lets the two be checked against each other.
  */
    readonly hideLabel?: boolean | undefined;
    readonly options: readonly SelectOption[];
    /**
  One value, or several when the control is a `multiple` select.
  */
    readonly defaultValue?: string | readonly string[] | undefined;
    /**
  The selected value, for a control whose owner decides what it shows.
  
  With `value` the control is controlled: it shows what its owner says and
  nothing else, so a page re-read after a write shows what the server
  holds. A `defaultValue` is read once, when the control mounts, and a
  changed one is ignored after that.
  */
    readonly value?: string | undefined;
    readonly disabled?: boolean | undefined;
    /**
  An additive semantic color treatment; it never replaces the shared chrome.
  */
    readonly tone?: "warning" | undefined;
    /**
  Why the control is disabled, in one sentence.
  
  The target state is explicit: an unobserved or immutable control stays in
  place, disabled, "with the reason available". Staying disabled without the
  reason is the failure -- a filter the reader cannot use, beside three they
  can, with nothing to say whether it is broken, not yet populated, or
  permanently fixed. It is a separate prop rather than a convention because a
  convention is exactly what let four `/usage` selects ship with no reason at
  all: the visible label already said "Unknown", so each site looked
  complete.
  
  Rendered to pointer and assistive-technology users through `title` and
  `aria-describedby`. A caller can also show the full reason beside the control
  when the operator needs that reason to choose the next action. `aria-label`
  is deliberately not used -- it would replace the visible "Workspace:" label
  instead of adding to it.
  */
    readonly disabledReason?: string | undefined;
    /**
  Show the disabled reason next to this control as well as describing it to
  assistive technology. Use this where an unavailable control needs an
  immediate on-screen explanation.
  */
    readonly showDisabledReason?: boolean | undefined;
    /**
  Allow selecting several values while the control stays one row tall.
  Callers that submit a plain GET form pair this with their own hidden
  inputs, because a `multiple` select serializes as repeated names.
  */
    readonly multiple?: boolean | undefined;
    /**
  Called when a single selection changes in a client-rendered form.
  */
    readonly onChange?: ((event: React.ChangeEvent<HTMLSelectElement>) => void) | undefined;
    readonly className?: string | undefined;
    /**
  Marks the control for tests and stable browser assertions.
  */
    /**
  Put the label above the control, as a text field beside it does.
  */
    readonly stacked?: boolean | undefined;
    readonly testId?: string | undefined;
    /**
  Extra data-* state flags. Visual styling belongs to `tone` or the shared control class.
  */
    readonly dataAttributes?: Readonly<Record<`data-${string}`, string>> | undefined;
}

const INLINE_LAYOUT = { field: "flex flex-wrap items-center gap-2", control: "" } as const;
/**
A stacked field fills its column, so its control does too and the arrow
stays inside the box.
*/
const STACKED_LAYOUT = { field: "flex flex-col gap-1", control: " w-full" } as const;

export function SelectField({
    name,
    id,
    label,
    hideLabel,
    options,
    defaultValue,
    value,
    disabled,
    tone,
    disabledReason,
    showDisabledReason,
    multiple,
    onChange,
    stacked,
    className,
    testId,
    dataAttributes
}: SelectFieldProperties): React.JSX.Element {
    const controlId = id ?? `select-${name}`;
    const layout = stacked === true ? STACKED_LAYOUT : INLINE_LAYOUT;
    // The wrapper carries the control's box. `max-w-full` on the inner span is
    // what lets a caller's width actually bind: a native select sizes to its
    // widest option, so without it the control overflows the wrapper however
    // narrow the wrapper is set, and a control repeated down a table takes a
    // different width per row depending on that row's longest option. That is
    // what makes row heights uneven on the Providers table.
    const reasonId = `${controlId}-reason`;
    // Only a disabled control needs to explain itself, so the description is
    // rendered for that case alone rather than left empty on every live control.
    const describedBy = disabled === true && disabledReason !== undefined && disabledReason !== "" ? reasonId : undefined;
    const optionElements = options.map((option) =>
        React.createElement(
            "option",
            {
                key: option.value,
                value: option.value,
                ...(option.disabled !== undefined && { disabled: option.disabled })
            },
            option.label
        )
    );
    return React.createElement(
        "div",
        {
            className: `${layout.field} min-w-0${className === undefined ? "" : ` ${className}`}`
        },
        React.createElement(
            "label",
            {
                htmlFor: controlId,
                className: hideLabel === true ? "sr-only" : MUTED_META_CLASS
            },
            label
        ),
        React.createElement(
            "span",
            { className: SELECT_CONTROL_WRAPPER_CLASS },
            React.createElement(
                "select",
                {
                    id: controlId,
                    name,
                    ...(value === undefined ? (defaultValue === undefined ? {} : { defaultValue }) : { value }),
                    ...(disabled !== undefined && { disabled }),
                    ...(describedBy !== undefined && { "aria-describedby": describedBy }),
                    ...(disabled === true && disabledReason !== undefined && { title: disabledReason }),
                    // A multi-select collapses to a single row so it reads like a
                    // dropdown while still accepting several values.
                    ...(multiple === true && { multiple: true, size: 1 }),
                    ...(onChange !== undefined && { onChange }),
                    // `tone` only adds color variants; the shared border, dimensions,
                    // padding, chevron space and disabled behavior remain on every select.
                    className: `${CONTROL_CLASS}${layout.control}${
                        tone === "warning"
                            ? " data-[tone=warning]:border-warning/60 data-[tone=warning]:bg-warning/15 data-[tone=warning]:text-warning"
                            : ""
                    }`,
                    ...(testId !== undefined && { "data-select": testId }),
                    ...dataAttributes,
                    ...(tone !== undefined && { "data-tone": tone })
                },
                ...optionElements
            ),
            // The chevron is the shared one, so a select that wears the shared chrome
            // outside this component draws the same indicator.
            React.createElement(SelectChevron)
        ),
        describedBy === undefined
            ? null
            : React.createElement(
                  "span",
                  {
                      id: reasonId,
                      className: showDisabledReason === true ? "basis-full min-w-0 break-words text-xs leading-snug text-fg-secondary" : "sr-only",
                      ...(showDisabledReason === true && { "data-select-disabled-reason": testId ?? controlId })
                  },
                  disabledReason
              )
    );
}
