interface ClosablePage {
    readonly close: () => Promise<void>;
}

async function measureBatch<Item, OpenPage extends ClosablePage, Result>(
    batch: readonly Item[],
    openPage: () => Promise<OpenPage>,
    measure: (page: OpenPage, item: Item) => Promise<Result>
): Promise<readonly Result[]> {
    const openings = await Promise.allSettled(batch.map(() => openPage()));
    const pages = openings.flatMap((opening) => (opening.status === "fulfilled" ? [opening.value] : []));
    try {
        const refusal = openings.find((opening) => opening.status === "rejected");
        if (refusal !== undefined) throw refusal.reason;
        return await Promise.all(batch.map((item, index) => measure(pages[index]!, item)));
    } finally {
        await Promise.all(pages.map((page) => page.close()));
    }
}

/**
Measure every item on a page of its own, holding at most `size` pages open.

Batches run one after another, and each batch closes its pages before the
next one opens, whether or not its measurements succeeded.
*/
export async function measureInPageBatches<Item, OpenPage extends ClosablePage, Result>(
    items: readonly Item[],
    size: number,
    openPage: () => Promise<OpenPage>,
    measure: (page: OpenPage, item: Item) => Promise<Result>
): Promise<readonly Result[]> {
    const results: Result[] = [];
    for (let start = 0; start < items.length; start += size) {
        const batch = items.slice(start, start + size);
        // eslint-disable-next-line no-await-in-loop -- one batch at a time is what bounds the open pages
        results.push(...(await measureBatch(batch, openPage, measure)));
    }
    return results;
}
