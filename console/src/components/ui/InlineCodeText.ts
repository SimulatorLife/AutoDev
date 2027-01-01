import React from "react";

/**
A sentence from a service, with the commands it quotes in backticks set as
code. Text without a closed pair of backticks is shown as written.
*/
export function InlineCodeText({ text }: { readonly text: string }): React.JSX.Element {
    const parts = text.split("`");
    if (parts.length % 2 === 0) return React.createElement(React.Fragment, null, text);
    return React.createElement(
        React.Fragment,
        null,
        // Splitting on the mark leaves the quoted text at the odd positions.
        ...parts.map((part, index) =>
            index % 2 === 0 ? part : React.createElement("code", { key: index, className: "font-mono wrap-anywhere text-fg-secondary" }, part)
        )
    );
}
