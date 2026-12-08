import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

/**
The schema library the packages that still pin the 3.x line resolve.

Those packages -- the LSP server, the ACP orchestration library, and the JSON
schema bridge the MCP SDK uses -- cannot take the 4.x line, and the 3.x line
has no release of its own that carries the fix for the advisory below. The
repository therefore keeps a local patch (patches/zod@3.25.76.patch) that
refuses an oversized array before its elements are parsed, and this test
reads the library the way those packages resolve it.
*/
function pinnedZod(): {
    readonly z: {
        readonly string: () => { readonly min: (length: number) => unknown };
        readonly array: (element: unknown) => {
            readonly max: (limit: number) => {
                readonly safeParse: (input: readonly unknown[]) => {
                    readonly success: boolean;
                    readonly error?: { readonly issues: readonly { readonly code: string }[] };
                };
            };
        };
    };
} {
    const require = createRequire(import.meta.url);
    const consumerRequire = createRequire(require.resolve("lsp-mcp-server/package.json"));
    return consumerRequire("zod") as ReturnType<typeof pinnedZod>;
}

test("an array longer than its bound is refused on its size alone", () => {
    const { z } = pinnedZod();
    const schema = z.array(z.string().min(5)).max(10);
    // Every element but the first ten thousand is longer than five
    // characters, so an unpatched library reports one issue per failing
    // element before it reports the size.
    const result = schema.safeParse(Array.from({ length: 100_000 }, (_, index) => String(index)));
    assert.equal(result.success, false);
    assert.equal(
        result.error?.issues.length,
        1,
        "the oversized array is refused before its elements are parsed, so the validator allocates no per-element issues"
    );
    assert.equal(result.error?.issues[0]?.code, "too_big");
});

test("an array within its bound still parses", () => {
    const { z } = pinnedZod();
    const result = z.array(z.string().min(1)).max(10).safeParse(["a", "b"]);
    assert.equal(result.success, true);
});
