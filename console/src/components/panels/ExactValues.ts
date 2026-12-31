import React from "react";

import { CopyTextButton } from "../ui/CopyTextButton.ts";
import { MONO_META_CLASS, MUTED_META_CLASS } from "../ui/text-classes.ts";

export interface ExactValue {
    readonly term: string;
    readonly value: string;
    /**
    What the copy control says it copies, such as "path".
    */
    readonly copyLabel: string;
}

export interface ExactValuesProperties {
    readonly values: readonly ExactValue[];
    readonly dataAttributes?: Readonly<Record<string, string>> | undefined;
}

/**
The exact identifiers of an entity, stated once and whole, each with a copy
control. A list names an entity by what an operator recognises; its detail page
is where the path or revision itself belongs.
*/
export function ExactValues({ values, dataAttributes }: ExactValuesProperties): React.JSX.Element {
    return React.createElement(
        "dl",
        { className: "grid grid-cols-1 items-center gap-x-3 gap-y-2 text-xs sm:grid-cols-[max-content_1fr]", ...dataAttributes },
        ...values.flatMap(({ term, value, copyLabel }) => [
            React.createElement("dt", { key: term, className: MUTED_META_CLASS }, term),
            React.createElement(
                "dd",
                { key: `${term}-value`, className: "flex min-w-0 flex-wrap items-center gap-2" },
                React.createElement("code", { className: `min-w-0 wrap-anywhere ${MONO_META_CLASS}` }, value),
                React.createElement(CopyTextButton, { value, label: copyLabel })
            )
        ])
    );
}
