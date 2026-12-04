import { parseRuleSyncFrontmatter } from "../../lib/rulesync-frontmatter.ts";

/**
The body of a canonical RuleSync source: the author's text under the
frontmatter.

The shared presentation layer is the layer a feature is allowed to reach
that is also allowed to read the Console's lib layer, so it is where a
page's question about a canonical source is answered. The feature asks for
the body it shows; the parser that decides what a body is stays in the lib
layer, read from the Data layer that owns the grammar, so the Console
cannot end up with a second spelling of what a canonical source says.

Null when the frontmatter could not be read -- it is missing, its YAML does
not parse, or it is not a mapping. A source whose frontmatter cannot be
read is not a source without a body, and the page says so instead of
showing the frontmatter as if it were the author's text.
*/
export function ruleSyncSourceBody(content: string): string | null {
    const parsed = parseRuleSyncFrontmatter(content);
    return parsed.kind === "valid" ? parsed.body : null;
}
