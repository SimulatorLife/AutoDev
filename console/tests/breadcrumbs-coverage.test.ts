import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";

const CONSOLE_ROOT = join(import.meta.dirname, "..");
const APP_ROOT = join(CONSOLE_ROOT, "app");
const SOURCE_ROOT = join(CONSOLE_ROOT, "src");
const BREADCRUMBS_COMPONENT = join(CONSOLE_ROOT, "src/components/navigation/Breadcrumbs.ts");
const ACCEPTANCE_SPEC = join(CONSOLE_ROOT, "e2e/breadcrumbs-acceptance.spec.ts");

function filesUnder(root: string): readonly string[] {
    const found: string[] = [];
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) {
            found.push(...filesUnder(path));
        } else {
            found.push(path);
        }
    }
    return found;
}

/**
One route of the Console, as its path segments.
*/
interface Route {
    /**
  The route's segments, with the dynamic ones as `[name]`.
  */
    readonly segments: readonly string[];
    /**
  The page file that serves it.
  */
    readonly page: string;
}

function routes(): readonly Route[] {
    return filesUnder(APP_ROOT)
        .filter((path) => path.endsWith(`${sep}page.tsx`) || path.endsWith(`${sep}page.ts`))
        .map((page) => ({
            segments: relative(APP_ROOT, page).split(sep).slice(0, -1),
            page
        }));
}

/**
The routes that address one resource rather than a collection.
*/
function detailRoutes(): readonly Route[] {
    return routes().filter((route) => route.segments.some((segment) => segment.startsWith("[")));
}

function routePath(route: Route): string {
    return `/${route.segments.join("/")}`;
}

test("every detail route delegates its breadcrumb to the shared header", () => {
    const detail = detailRoutes();
    assert.ok(detail.length > 0);
    for (const route of detail) {
        const source = readFileSync(route.page, "utf8");
        assert.match(source, /breadcrumbs:/u, routePath(route));
        assert.match(source, /ConsolePageShell/u, routePath(route));
    }
    assert.match(readFileSync(join(APP_ROOT, "usage/page.ts"), "utf8"), /usageDetailBreadcrumbs/u);
});

test("the breadcrumb landmark has one owner", () => {
    // A second place that renders the landmark is a second trail with its own
    // markup, and the trails would stop agreeing about what a trail is.
    const owners = filesUnder(SOURCE_ROOT).filter((path) => {
        if (path === BREADCRUMBS_COMPONENT) return false;
        try {
            return readFileSync(path, "utf8").includes('aria-label="Breadcrumb"');
        } catch {
            return false;
        }
    });
    assert.deepEqual(owners, []);
});

test("the browser acceptance drives every detail route", () => {
    // A route can render a trail and still be a surface no browser has seen.
    // The acceptance names each route by the static part of its path, so a
    // detail route that is added without being driven fails here.
    const spec = readFileSync(ACCEPTANCE_SPEC, "utf8");
    for (const route of detailRoutes()) {
        for (const segment of route.segments) {
            if (segment.startsWith("[")) continue;
            assert.ok(spec.includes(`/${segment}/`), `the browser acceptance does not drive ${routePath(route)}`);
        }
    }
});
