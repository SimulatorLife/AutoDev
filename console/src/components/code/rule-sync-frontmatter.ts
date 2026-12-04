import { ruleSyncSourceBodyText } from "../../lib/rulesync-frontmatter.ts";

/**
How a page shows a canonical RuleSync source.

The shared presentation layer is the layer a feature is allowed to reach
that is also allowed to read the Console's lib layer, so it is where a
page's question about a canonical source is answered. The feature asks for
the reading it shows; the parser that decides what a body is stays in the
lib layer, read from the Data layer that owns the grammar, so the Console
cannot end up with a second spelling of what a canonical source says.

A page shows one of two things: the author's text under the frontmatter,
or the fact that the frontmatter could not be read. That choice is the
presentation layer's, because every page that shows a canonical source
makes it the same way -- a source whose frontmatter cannot be read is not
a source without a body, and the page says so instead of showing the
frontmatter as if it were the author's text.
*/
export type RuleSyncSourceReading = { readonly kind: "readable"; readonly body: string } | { readonly kind: "unreadable" };

export function ruleSyncSourceReading(content: string): RuleSyncSourceReading {
    const body = ruleSyncSourceBodyText(content);
    return body === null ? { kind: "unreadable" } : { kind: "readable", body };
}
