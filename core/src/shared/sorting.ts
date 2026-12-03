/**
The one owner of "how two strings compare" in code-unit order.

`Array#sort()` without a comparator orders elements by their string
representation, so the order it produces is never written down: it is the
order `String` comparison gives, and nothing in the call site says so.
Every module that needed a stable order then spelled that comparison out
again -- `left < right ? -1 : left > right ? 1 : 0`, `localeCompare`, a
hoisted `Intl.Collator` -- and the spellings disagreed with each other.

That disagreement is not cosmetic. A canonical hash computed over sorted
keys, a policy that picks the lexicographically first legal action, and a
manifest whose keys are compared field by field all read the order the
sort produced, so two spellings of "sorted" means two spellings of the
same answer -- and the answer leaks into hashes, so it cannot be changed
later without changing every hash that already exists.

This is code-unit order: the order `Array#sort()` produces when it is
given no comparator, so adopting it preserves the order these values
already had. It is deliberately not locale-aware. A locale-aware order is
a property of the machine doing the sorting rather than of the values
being sorted: `Intl.Collator` with no locale reads the host's default
locale, so the same identifiers could sort differently on two machines and
produce two different hashes for the same manifest. The values compared
here are identifiers, keys and reasons that must compare the same
everywhere.
*/
export function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
