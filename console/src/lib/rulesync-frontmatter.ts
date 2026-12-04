import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";

/**
The Console's access to the Data layer's RuleSync grammar.

The Data layer owns the grammar of a canonical RuleSync source. It is the
layer that reads the working tree and the layer the Runtime validates a
write with, so a frontmatter question answered anywhere else would be a
second answer to the same question, and the preview of a source and the
write of that source could disagree about the same text.

A feature may not read the Data layer itself. The architecture policy keeps
the Data layer behind the Console's lib layer, because the lib layer is the
Console's single access point to server-side data access and a feature is
presentation: a feature that reached into the Data layer would be a page
whose reading of a canonical source came from a parser the page owned rather
than from the one the Runtime validates with. The parser is therefore
reached here, in the lib layer, and the Console's shared presentation layer
is what asks for it on a feature's behalf.

What a frontmatter parse found is the Data layer's own vocabulary, and the
Console's pages speak in terms of the text they show rather than in terms of
the kinds a parse can end in. This module therefore answers in the Console's
terms: the author's text under the frontmatter, or null when the frontmatter
could not be read.

A source whose frontmatter cannot be read is not a source without a body,
and the page says so instead of showing the frontmatter as if it were the
author's text.
*/
export function ruleSyncSourceBodyText(content: string): string | null {
    const parsed = parseRuleSyncFrontmatter(content);
    return parsed.kind === "valid" ? parsed.body : null;
}
