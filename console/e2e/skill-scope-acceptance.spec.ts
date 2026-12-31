import { expect, test } from "@playwright/test";

import { doesDocumentFitViewport, waitForPageContent } from "./acceptance-helpers.ts";

/**
The skills list says where each skill is installed.

A catalogue entry is a name, a description and a path; none of those says
**where** the skill lives on the machine, and a row naming a role an agent
could not reach looked exactly like a row naming one it could. The operator
had no way to tell the two apart on the page the question is asked on.

The Installed In column is the answer, and it is read-only by construction: the
scope is a fact about the install, read live off the filesystem, so the
Console offers no control that changes it.

The second half of the answer is where the assignment lands. A skill inside
a repository belongs to that repository's workspace alone, so its roles are
assigned inside that workspace and nowhere else -- and the row has to say
so, because the operator is about to write there.

This guard also covers the ground under both of those: the scope is a fact
the Runtime reads and the Console renders, and a fixture that leaves the
fact out does not make the page say less. It makes the page fail to render
at all, which is what the Console's own browser fixture did for a while.
*/
test("the Skills list says where each skill is installed and where its roles apply", async ({ page }) => {
    await page.goto("/skills");
    await waitForPageContent(page);

    await expect(page.getByRole("columnheader", { name: "Installed In" })).toBeVisible();

    // The row states the scope, the workspace the skill belongs to, and the
    // read-only eligible roles that can invoke it.
    const row = page.locator("tbody tr").filter({ hasText: "code-review" });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("Repo", { exact: true })).toBeVisible();
    await expect(row.getByText("fixture/game", { exact: true })).toBeVisible();
    await expect(row.getByText("Assigned", { exact: true })).toBeVisible();
    await expect(row.getByText("worker", { exact: true })).toBeVisible();
});

test("a skill that is installed nowhere says so rather than naming a scope", async ({ page }) => {
    await page.goto("/skills");
    await waitForPageContent(page);

    // A catalogue entry that is installed nowhere is the state an operator is
    // most likely to be confused by: it looks like a skill, it is in the
    // catalogue, and no agent role can invoke it. The row has to say so in
    // every column that can carry the fact -- where it lives, who may invoke
    // it, and whether it is reachable.
    const row = page.locator("tbody tr").filter({ hasText: "release-notes" });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("Not installed", { exact: true })).toBeVisible();
    await expect(row.getByText("Unreachable", { exact: true })).toBeVisible();
    await expect(row.getByText("No roles assigned", { exact: true })).toBeVisible();

    // Every row states a scope or says the skill is installed nowhere. A row
    // that says neither is a row the operator cannot act on.
    const scopes = await page.locator("tbody tr [data-skill-scope]").allInnerTexts();
    expect(scopes.length).toBeGreaterThan(0);
    for (const scope of scopes) {
        expect(scope.trim().length).toBeGreaterThan(0);
    }
});

test("the card counts the configured skills against the catalogue it holds", async ({ page }) => {
    await page.goto("/skills");
    await waitForPageContent(page);

    // The catalogue holds two entries and one of them is installed, so the
    // card says both numbers: the configured one is what an agent can reach,
    // and the catalogue is what the sidebar counts.
    await expect(page.getByText("of 2 in the catalog", { exact: false }).first()).toBeVisible();
});

for (const width of [390, 1280]) {
    test(`a skill's own page gives its exact path and location at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto("/skills");
        await waitForPageContent(page);
        const row = page.locator("tbody tr").filter({ hasText: "code-review" });
        await expect(row.getByText("SKILL.md")).toHaveCount(0);
        await row.getByRole("link", { name: "code-review", exact: true }).click();
        await expect(page).toHaveURL(/\/skills\/code-review$/u);
        const identity = page.locator('[data-section="skill-source-identity"]');
        await expect(identity.getByText(".rulesync/skills/code-review/SKILL.md", { exact: true })).toBeVisible();
        await expect(identity.getByRole("button", { name: "Copy exact path" })).toBeVisible();
        expect(await doesDocumentFitViewport(page)).toBe(true);
    });
}
