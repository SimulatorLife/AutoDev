import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiSkillContentResponse, ReconciliationView } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ruleSyncSourceReading } from "../src/components/code/rule-sync-frontmatter.ts";
import { SkillDetailView } from "../src/features/skills/SkillDetailView.ts";
import { ruleSyncSourceBodyText } from "../src/lib/rulesync-frontmatter.ts";

/**
Neither the lib adapter nor the presentation wrapper around the Data layer's
RuleSync parser had a test of its own. The parser's own grammar (missing,
invalid YAML, a mapping-shaped document that is not a mapping) is covered in
`data/tests/data.test.ts`; what is covered here is the Console's collapse of
that grammar into "the author's text" or "unreadable", and the page's use of
that collapse -- the distinction `SkillDetailView`'s own doc comment calls
out: a source whose frontmatter cannot be read is not a source without a
body.
*/

test("ruleSyncSourceBodyText returns the author's text under valid frontmatter", () => {
    assert.equal(ruleSyncSourceBodyText("---\nname: audit\n---\nBody text.\n"), "Body text.\n");
    // CRLF line endings are canonical RuleSync's own wire format.
    assert.equal(ruleSyncSourceBodyText("---\r\nname: audit\r\n---\r\nBody text.\r\n"), "Body text.\r\n");
    // A frontmatter block with no body at all is still valid -- the body is empty, not missing.
    assert.equal(ruleSyncSourceBodyText("---\nname: audit\n---\n"), "");
});

test("ruleSyncSourceBodyText answers null for every shape of unreadable frontmatter", () => {
    for (const source of [
        "No frontmatter at all.",
        "---\nname: [\n---\nBody.\n", // invalid YAML
        "---\n- audit\n---\nBody.\n" // valid YAML, but a list rather than a mapping
    ]) {
        assert.equal(ruleSyncSourceBodyText(source), null, `expected null for: ${JSON.stringify(source)}`);
    }
});

test("ruleSyncSourceReading wraps the body text in a typed reading rather than a bare nullable string", () => {
    assert.deepEqual(ruleSyncSourceReading("---\nname: audit\n---\nBody.\n"), { kind: "readable", body: "Body.\n" });
    assert.deepEqual(ruleSyncSourceReading("No frontmatter at all."), { kind: "unreadable" });
});

const RECONCILIATION: ReconciliationView = {
    status: {
        convergence: "converged",
        desiredGeneration: "a".repeat(64),
        observedGeneration: "a".repeat(64),
        lastApplyAt: "2026-10-13T12:00:00.000Z",
        lastObservationAt: "2026-10-13T12:00:00.000Z",
        lastError: null,
        explanation: "Canonical skill projections are current."
    },
    history: []
};

function sourceWithContent(content: string): ControlApiSkillContentResponse {
    return {
        schema: "autodev-control-skill-content-v2",
        name: "release-checklist",
        path: ".rulesync/skills/release-checklist/SKILL.md",
        content,
        revision: "a".repeat(64),
        reconciliation: RECONCILIATION
    };
}

test("a skill source with unreadable frontmatter renders the rendered pane as unreadable, not as an empty or literal body", () => {
    const detail = renderToStaticMarkup(
        React.createElement(SkillDetailView, {
            source: sourceWithContent("# Release\n\nNo frontmatter precedes this heading.\n")
        })
    );
    assert.match(detail, /Skill frontmatter could not be read\. Inspect the source\./u);
    // The rendered pane must not fall back to showing the whole document as though
    // the heading were the parsed body -- that would hide the very fact the notice exists to report.
    // (A rendered `# Release` heading is demoted to an `h4` by PromptMarkdown; either tag is absent here.)
    assert.doesNotMatch(detail, /[Rr]elease</u);
});

test("a skill source with unreadable frontmatter still offers the raw source unchanged", () => {
    const content = "# Release\n\nNo frontmatter precedes this heading.\n";
    const detail = renderToStaticMarkup(
        React.createElement(SkillDetailView, {
            source: sourceWithContent(content)
        })
    );
    // The raw view is not gated on the frontmatter parsing: the Source button must stay enabled and
    // show the exact bytes, since the raw view exists precisely for the case the rendered view cannot answer.
    assert.match(detail, /aria-label="Source representation"/u);
    assert.doesNotMatch(detail, /data-source-unavailable="true"/u);
});

test("a skill source with valid frontmatter renders only the body, not the frontmatter block", () => {
    const detail = renderToStaticMarkup(
        React.createElement(SkillDetailView, {
            source: sourceWithContent("---\nname: release-checklist\ndescription: Release steps.\n---\n\n# Release\n")
        })
    );
    assert.doesNotMatch(detail, /Skill frontmatter could not be read/u);
    // `# Release` is rendered through PromptMarkdown, which demotes a document h1 to an h4.
    assert.match(detail, /<h4[^>]*>Release</u);
    assert.doesNotMatch(detail, /description: Release steps\./u);
});
