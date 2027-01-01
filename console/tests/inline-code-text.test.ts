import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { InlineCodeText } from "../src/components/ui/InlineCodeText.ts";
import { PromptMarkdown } from "../src/features/prompts/prompt-markdown.ts";

const markup = (text: string): string => renderToStaticMarkup(React.createElement(InlineCodeText, { text })).replaceAll(/ class="[^"]*"/gu, "");

test("a command quoted in a sentence is set as code", () => {
    assert.equal(markup("Run `autodev doctor`, then `autodev status`."), "Run <code>autodev doctor</code>, then <code>autodev status</code>.");
    assert.equal(markup("Nothing quoted."), "Nothing quoted.");
    assert.equal(markup("An `unclosed mark"), "An `unclosed mark");
});

test("inline code in a prompt stays inside its sentence", () => {
    const html = renderToStaticMarkup(React.createElement(PromptMarkdown, { body: "Call `exec_command` once." }));
    const code = /<code[^>]*class="([^"]*)"/u.exec(html)?.[1]?.split(" ") ?? [];
    assert.ok(code.includes("font-mono"));
    assert.ok(!code.includes("block"), code.join(" "));
});
