import React from "react";

import { SUCCESS_TONE_CLASS } from "./tones.ts";

/**
The Console's one definition of a state-coloured button.

A control that shows a state and can change it is a button wearing a status
colour: the agent enablement pill and the model enablement pill are the same
control, and they were the same control written twice -- the same chrome
string, the same three tones, and the same paragraph explaining why the
hover strengthens the border instead of tinting the fill. Two features
changing the same vocabulary is how they drift apart.

They had also drifted already: the two spellings of the chrome were
identical, and neither of them carried a pointer cursor, so a control that
shows a state and takes a click still pointed at nothing. The pointer is the
primary signal that a thing is clickable, and the shared button vocabulary
carries it for every other control in the Console.

`warning/10` is deliberately not `WARNING_TONE_CLASS`'s `/15`: the hover
state here strengthens the border instead of tinting the fill, because a
heavier translucent background pulls the status text below the WCAG AA
contrast floor, and a pill that becomes unreadable on hover is not a hover
state. See the family note in `components/ui/tones.ts`.
*/

export const STATE_PILL_TONE_CLASS = {
    on: `${SUCCESS_TONE_CLASS} hover:border-success/70`,
    off: "bg-warning/10 text-warning border-warning/60 hover:border-warning/70",
    unknown: "bg-neutral/15 text-fg-muted border-neutral/60"
} as const;

/**
The chrome every state-coloured button wears, whatever it is about.

A disabled button keeps the not-allowed cursor: the control is still a
target, and saying so is more useful than an arrow that claims it is not.

`min-h-6` is the 24px floor of WCAG 2.5.8, and it belongs here for the same
reason it belongs on the link chips: this pill is a *button*, not a piece of
prose, and a button is an inline-block box, so `min-height` applies to it and
the floor is real rather than decorative. Without it the pill measured 22px --
`text-xs` on a 16px line, plus `py-0.5` and the border -- and the control
that enables and disables an agent role was the smallest target on the page.
*/
export const STATE_PILL_BUTTON_CLASS =
    "inline-flex min-h-6 items-center whitespace-nowrap rounded border px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed";

/**
The state a state-coloured button shows.

`on` is the affirmative state, `off` the negative one, and `unknown` the
state that says the value was not observed. It is a closed set because the
tone map above is, and a control that showed a fourth state would need a
fourth tone that no one has named.
*/
export type StatePillState = keyof typeof STATE_PILL_TONE_CLASS;

/**
The state-coloured submit button.

Every control that shows a state and applies its opposite is this button: the
agent role's enablement pill, the model enablement pill, the GitHub workflow
and managed-job pills. They are the same control -- same chrome, same three
tones, same target floor, same accessible-name rule -- and each of them used
to spell the whole `<button>` element itself, so the four drifted apart
wherever one of them was edited.

They drifted in the two ways this control can drift. The agent pill carried
a `disabled` attribute the model pill did not, so one of them refused the
click and the other let the browser take a form submission the Runtime would
refuse. And the accessible name -- the one thing that says the state to a
screen reader, since the visible word is the state and the activation is its
opposite -- was spelled per feature, so the agent pill and the model pill
announced their state with two different rules.

This component owns the element, so the four call sites own only what is
actually different between them: which state they show, what they are
called, and where they apply the change.
*/
export interface StatePillButtonProperties {
    /**
  The state the button shows. Its word is the button's visible label, and
  its tone is the button's colour.
  */
    readonly state: StatePillState;
    /**
  The visible label. The button shows the state, so this is the state's
  word rather than the action's.
  */
    readonly label: string;
    /**
  The accessible name and the hover title.

  `aria-label` replaces the button's content, so this has to carry the
  visible word as well as the action: a name that carried only the action
  left the state reachable by sight alone, and every row's pill announced
  the same "Disable" whatever it was showing.
  */
    readonly accessibleName: string;
    /**
  The control cannot apply the change, and says so in its name.
  */
    readonly disabled: boolean;
    /**
  The `data-enablement` value that identifies which control this is, such
  as `agent` or `model`.
  */
    readonly kind: string;
    /**
  The `data-enablement-target` value that identifies what it acts on.
  */
    readonly target: string;
    /**
  The `data-status` value that reports the observed state.
  */
    readonly status: string;
    /**
  The control is unavailable rather than disabled: it still reports its
  state, but the reason it cannot act travels with it.
  */
    readonly unavailable: boolean;
}

/**
The one state-coloured submit button.

It renders a native `<button type="submit">` because these controls apply a
change by submitting a form to a typed Console route: there is no client
state to hold the choice, and the page that renders after the redirect shows
the Runtime-confirmed value. Only the chrome is shared.
*/
export function StatePillButton({
    state,
    label,
    accessibleName,
    disabled,
    kind,
    target,
    status,
    unavailable
}: StatePillButtonProperties): React.JSX.Element {
    return React.createElement(
        "button",
        {
            type: "submit",
            disabled,
            "aria-label": accessibleName,
            title: accessibleName,
            "data-enablement": kind,
            "data-enablement-target": target,
            "data-status": status,
            ...(unavailable && {
                "data-enablement-unavailable": "true"
            }),
            className: `${STATE_PILL_BUTTON_CLASS} ${STATE_PILL_TONE_CLASS[state]}`
        },
        label
    );
}
