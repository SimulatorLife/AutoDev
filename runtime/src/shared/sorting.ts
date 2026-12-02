/**
The Runtime's access to Core's shared ordering primitive.

Core owns `compareStrings` because deciding how two identifiers compare is a
shared primitive with no Runtime dependency: the playtesting area sorts
manifest keys with it, the data layer sorts rollout and session identifiers
with it, and the Runtime must order the same identifiers the same way when
it sorts them itself.

The platform and MCP layers are deliberately kept off Core by the
architecture policy -- platform lifecycle reads `data`, `runtime-config` and
this shared layer, and the MCP layer reads this shared layer -- so the
Runtime's shared layer, the bottom of the Runtime stack, is where they reach
Core's comparator. Every Runtime module reads the comparator from here, so
the platform layer and the router cannot end up with two spellings of the
same order.

The order itself is code-unit order, the order `Array#sort()` produces when
it is given no comparator, and it is deliberately not locale-aware: the
lists the Runtime sorts feed hashes and published state, and a locale-aware
order would make those depend on the machine that produced them.
*/
export { compareStrings } from "@simulatorlife/autodev-core";
