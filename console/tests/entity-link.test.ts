import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ACTION_LINK_CLASS, ENTITY_LINK_CLASS, MONO_ID_LINK_CLASS } from "../src/components/ui/text-classes.ts";

const FEATURES = resolve(dirname(fileURLToPath(import.meta.url)), "../src/features");

/**
Every feature source file, so a rule about feature views is checked against
all of them rather than against the ones somebody remembered.
*/
function featureFiles(directory = FEATURES): string[] {
    const files: string[] = [];
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...featureFiles(full));
            continue;
        }
        if (/\.tsx?$/u.test(entry.name)) files.push(full);
    }
    return files;
}

/**
The Console's link to a named entity — a provider, model, agent, prompt or
server you can open — is one interactive role with one hover treatment.

It had three. `/mcps` and `/tools` signalled the link by shifting to the
accent colour; `/agents` and `/prompts` signalled it by underlining;
`/github`'s provider summary did both. Fifty-nine links did one thing and
seventy-nine the other for the same gesture, so what a link looked like
depended on which page the operator had come from.

These pin the decision rather than the diff. The *action* link is a
different role — already accent-coloured at rest, underlining on hover —
and it has its own shared treatment, so a view that writes the accent and
the underline out by hand is writing a second treatment for the same
gesture rather than a variant of this one.
*/

const ENTITY_LINK_VIEWS = [
    "agents/AgentsView.ts",
    "prompts/PromptsView.ts",
    "providers/ModelDetailView.ts",
    "providers/ProviderDetailView.ts",
    "providers/ProviderTableColumns.ts",
    "mcps/McpsView.ts",
    "tools/ToolsView.ts",
    "hooks/HooksView.ts"
];

test("the entity link is visibly accented and underlines on hover", () => {
    // The accent is the hover half, not the resting one: the entity link rests
    // in the colour the surrounding text was written in and lights up in the
    // accent, while the action link rests in the accent. An accent at rest
    // would also put two utilities for one property in every class string that
    // composes the entity treatment beside a colour of its own -- `MONO_ID_CLASS`
    // says `text-fg`, `Chip`'s tone says `text-fg-secondary` -- and the
    // stylesheet, not the author, would decide which one wins.
    assert.match(ENTITY_LINK_CLASS, /hover:text-accent/u, "entity links shift to the accent color on hover");
    assert.match(ENTITY_LINK_CLASS, /hover:underline/u);
    assert.match(ENTITY_LINK_CLASS, /underline-offset-4/u);
});

test("the entity link and the action link keep different rest states", () => {
    // The difference between "this name opens that thing" and "this control
    // leaves here" is visible before the pointer arrives. A link that rested in
    // the accent on both roles would be one role written twice.
    assert.ok(
        !/(?:^|\s)text-accent(?:\s|$)/u.test(ENTITY_LINK_CLASS),
        `the entity link must not rest in the accent, got ${ENTITY_LINK_CLASS}`
    );
    assert.match(ACTION_LINK_CLASS, /(?:^|\s)text-accent(?:\s|$)/u, "the action link rests in the accent");
});

test("the shared name-link class composes the entity treatment", () => {
    // Composition rather than restatement: if these two drift apart again the
    // name links and the inline entity links disagree, which is the original
    // defect one layer down.
    assert.ok(MONO_ID_LINK_CLASS.includes(ENTITY_LINK_CLASS), `MONO_ID_LINK_CLASS must contain ENTITY_LINK_CLASS, got ${MONO_ID_LINK_CLASS}`);
});

test("no entity-link view spells its own hover treatment", () => {
    const offenders: string[] = [];
    for (const relativePath of ENTITY_LINK_VIEWS) {
        const source = readFileSync(join(FEATURES, relativePath), "utf8");
        const usesShared = source.includes("ENTITY_LINK_CLASS") || source.includes("MONO_ID_LINK_CLASS");
        if (!usesShared) offenders.push(`${relativePath}: uses neither shared class`);
        // The hand-spelled form that predates the constant.
        if (/underline-offset-4\s+hover:underline/u.test(source)) {
            offenders.push(`${relativePath}: still spells the underline pair inline`);
        }
    }
    assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("no view spells the action link's treatment by hand", () => {
    // The accent and the underline are the action link's whole treatment, and
    // the playtesting strand wrote the pair out twenty-odd times without the
    // underline offset the shared treatment carries -- so the same gesture
    // underlined at two different offsets depending on the page.
    const offenders: string[] = [];
    for (const file of featureFiles()) {
        const source = readFileSync(file, "utf8");
        if (/text-accent[^"'\s]*\s+hover:underline/u.test(source)) {
            offenders.push(`${file}: spells the accent underline pair inline`);
            continue;
        }
        if (source.includes("hover:underline") && !source.includes("ACTION_LINK_CLASS") && !source.includes("ENTITY_LINK_CLASS")) {
            offenders.push(`${file}: underlines on hover with no shared treatment`);
        }
    }
    assert.deepEqual(offenders, [], offenders.join("\n"));
});
