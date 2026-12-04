/**
Path-literal scanner for the OpenLIT client.

`openlit-internal-links.test.ts` only inspects an `href`/`redirect` *shape*,
which is not the same as seeing every link: `href={cond ? "/a" : `/b/${id}`}`
has no literal href, so a shape-based scan inspects nothing. The tenancy
residue this guards — `/organisation/project/${projectId}/connectors`, left
behind by the tenancy removal — was exactly that shape, and it survived every
review. So every absolute path literal in the client has to resolve as well.

This is a module rather than part of the test so that two callers can run it:
the standalone guard, and `openlit-patches-apply.test.ts`, which has an
applied tree on disk and would otherwise need a guard that only runs when
somebody remembers to set an environment variable.

Every exclusion below is a measured one, i.e. it was added because it fired
on a literal that is genuinely not a route, and each one is scoped as tightly
as the finding allowed:
  - `matchesApi` wildcard: `/api/evaluation/llm/Hallucination` against
    `/api/evaluation/llm/[evalType]`
  - the API prefix rule: `pathname.startsWith("/api")` in check-auth
  - middleware matchers are *not* excluded — `"/settings/:path*"` is reduced
    to `/settings` and matched as a page prefix, which is what makes a stale
    `"/exceptions"` entry a finding rather than a suppressed one
  - the document-extension rule: `/openlit/${slug(content)}.md` in the Claude
    memory adapter
  - `utils/validation.ts`, which matches macOS/Linux path roots inside error
    message text
*/
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";

function isDirectory(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

/**
True when `client` looks like an OpenLIT client checkout.
*/
export function hasClientTree(client: string): boolean {
    return !!client && isDirectory(join(client, "src/app")) && isDirectory(join(client, "src"));
}

function walk(directory: string, out: string[] = []): string[] {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path, out);
        else out.push(path);
    }
    return out;
}

const normalise = (r: string) => (r === "/" ? "/" : r.replace(/\/$/u, ""));

function beforeDelimiter(value: string, delimiter: string): string {
    const index = value.indexOf(delimiter);
    return index === -1 ? value : value.slice(0, index);
}

function toRoute(app: string, file: string): string {
    const stripped = relative(app, file).replace(/\/(page|route)\.tsx?$/u, "");
    const withoutFile = stripped === "page.tsx" || stripped === "route.ts" ? "" : stripped;
    return (
        "/" +
        withoutFile
            .split("/")
            .filter((seg) => seg && (!seg.startsWith("(") || !seg.endsWith(")")))
            .join("/")
            .replace(/\/$/u, "")
    );
}

function readRouteSets(client: string): {
    pages: Set<string>;
    api: Set<string>;
} {
    const app = join(client, "src/app");
    const pages = new Set<string>();
    const api = new Set<string>();
    for (const file of walk(app)) {
        const relativePath = relative(app, file);
        if (/(^|\/)page\.tsx?$/u.test(relativePath)) pages.add(normalise(toRoute(app, file)));
        else if (/(^|\/)route\.tsx?$/u.test(relativePath)) api.add(normalise(toRoute(app, file)));
    }
    return { pages, api };
}

/**
`/settings/:path*` matches `/settings` and every page below it.
*/
function stripMatcher(token: string): string {
    return token.replace(/\/:\w+\*$/u, "");
}

/**
An interpolated suffix names a fixed prefix plus a value only known at
runtime, so the target is truncated at the first `${` and wildcard-matched.
*/
function doesMatchRoute(target: string, routes: Set<string>): boolean {
    const withoutQuery = beforeDelimiter(target, "?");
    const withoutFragment = beforeDelimiter(withoutQuery, "#");
    const withoutInterpolation = beforeDelimiter(withoutFragment, "${");
    const base = normalise(withoutInterpolation.replace(/\/$/u, ""));
    if (routes.has(base)) return true;
    const segs = base.split("/").filter(Boolean);
    for (const route of routes) {
        const routeSegs = normalise(route).split("/").filter(Boolean);
        const catchAll = routeSegs.findIndex((s) => s.startsWith("[..."));
        if (catchAll !== -1) {
            if (segs.length >= catchAll && segs.slice(0, catchAll).every((s, index) => routeSegs[index] === s)) {
                return true;
            }
            continue;
        }
        if (routeSegs.length !== segs.length) {
            if (
                segs.length < routeSegs.length &&
                segs.every((seg, index) => routeSegs[index] === seg) &&
                routeSegs.slice(segs.length).every((s) => s.startsWith("["))
            ) {
                return true;
            }
            continue;
        }
        if (routeSegs.every((seg, index) => seg.startsWith("[") || seg === segs[index])) {
            return true;
        }
    }
    return false;
}

/**
A middleware matcher is a prefix assertion, so a shorter route resolves it.
*/
function doesMatchMatcherPrefix(target: string, routes: Set<string>): boolean {
    const base = normalise(stripMatcher(target));
    if (routes.has(base)) return true;
    const baseSegs = base.split("/").filter(Boolean);
    for (const route of routes) {
        const routeSegs = normalise(route).split("/").filter(Boolean);
        if (baseSegs.every((seg, index) => routeSegs[index] === seg)) return true;
    }
    return false;
}

/**
API paths are routinely built by appending parameters to a prefix, so a
segment-wise prefix against `[param]` routes is the correct test rather than
the wildcard rule. `pathname.startsWith("/api")` is an idiom here, hence the
`baseSegs` prefix case — scoped to API targets, because a *page* literal
that is only a prefix of another page (e.g. `/agents`) is a dead link.
*/
function doesMatchApiRoute(target: string, routes: Set<string>): boolean {
    const withoutQuery = beforeDelimiter(target, "?");
    const withoutInterpolation = beforeDelimiter(withoutQuery, "${");
    const base = normalise(withoutInterpolation.replace(/\/$/u, ""));
    if (routes.has(base)) return true;
    const segs = base.split("/").filter(Boolean);
    for (const route of routes) {
        const routeSegs = normalise(route).split("/").filter(Boolean);
        const catchAll = routeSegs.findIndex((s) => s.startsWith("[..."));
        if (catchAll !== -1) {
            if (segs.length >= catchAll && segs.slice(0, catchAll).every((s, index) => routeSegs[index] === s)) {
                return true;
            }
            continue;
        }
        if (routeSegs.length >= segs.length && segs.every((s, index) => routeSegs[index]?.startsWith("[") || routeSegs[index] === s)) {
            return true;
        }
        if (segs.every((s, index) => routeSegs[index] === s)) return true;
    }
    return false;
}

const PATH_LITERAL = /["'`](\/[A-Za-z0-9][^"'`\s]*)/gu;
const NOT_A_PATH: readonly RegExp[] = [
    /^\/[a-z]+,$/u, // a regex replacement flag such as "/g,"
    /^\/(use-assessments|session-outcome)\??$/u, // fragments joined onto a base
    /\.(md|json|ya?ml|txt|csv)$/u // a document inside a repository, not a route
];
const FILE_NOT_ABOUT_ROUTES: Record<string, string> = {
    // Matches macOS/Linux filesystem path roots inside error-message text.
    "utils/validation.ts": "filesystem path prefixes"
};

const stripComments = (source: string) => source.replaceAll(/\/\*[\s\S]*?\*\//gu, "").replaceAll(/(^|[^:])\/\/[^\n]*/gu, "$1");

function isNonRouteLiteral(target: string): boolean {
    return /^\/(_next|images|static|favicon)/u.test(target) || NOT_A_PATH.some((pattern) => pattern.test(target));
}

function hasLiteralRoute(target: string, pages: Set<string>, api: Set<string>): boolean {
    const isMatcher = /:\w+\*$/u.test(target);
    const candidate = isMatcher ? stripMatcher(target) : target;
    if (candidate === "/api" || candidate.startsWith("/api/")) {
        return doesMatchApiRoute(candidate, api);
    }
    return isMatcher ? doesMatchMatcherPrefix(candidate, pages) : doesMatchRoute(target, pages);
}

function deadPathLiteralsInFile(file: string, source: string, pages: Set<string>, api: Set<string>): string[] {
    const relativePath = relative(source, file);
    if (Object.hasOwn(FILE_NOT_ABOUT_ROUTES, relativePath)) return [];

    const body = stripComments(readFileSync(file, "utf8"));
    const dead: string[] = [];
    PATH_LITERAL.lastIndex = 0;
    for (const match of body.matchAll(PATH_LITERAL)) {
        const target = match[1]!;
        if (isNonRouteLiteral(target) || hasLiteralRoute(target, pages, api)) {
            continue;
        }
        dead.push(`${relativePath} -> ${target}`);
    }
    return dead;
}

/**
Every path literal under `client/src` that resolves to no route.
*/
export function deadPathLiterals(client: string): string[] {
    const source = join(client, "src");
    const { pages, api } = readRouteSets(client);
    const files = walk(source).filter((file) => /\.tsx?$/u.test(file) && !file.includes("__tests__"));
    return files.flatMap((file) => deadPathLiteralsInFile(file, source, pages, api));
}

/**
Every client source module under `src/` (tests excluded), as paths relative
to `src/`.

Callers must derive their scope from this rather than transcribe a file list:
a hand-written list is green for the files it names and blind to everything
added after it, which is exactly how a guard ends up passing forever without
ever examining the code it governs.
*/
export function clientSourceModules(client: string): string[] {
    const source = join(client, "src");
    if (!isDirectory(source)) throw new Error(`no client source tree at ${source}`);
    return walk(source)
        .filter((file) => /\.tsx?$/u.test(file))
        .filter((file) => !file.includes(`${sep}__tests__${sep}`))
        .map((file) => relative(source, file))
        .sort(compareStrings);
}

/**
The middleware chain (CSRF, auth, demo-account) only runs on
`config.matcher`, so a page outside it is silently ungated. `/` is the one
exception: it is a redirect with no request of its own.
*/
export function pagesOutsideMiddleware(client: string): string[] {
    const { pages } = readRouteSets(client);
    const middleware = readFileSync(join(client, "src/middleware.ts"), "utf8");
    const at = middleware.indexOf("matcher:");
    const matcher = middleware.slice(at, middleware.indexOf("];", at));
    const patterns: string[] = [];
    PATH_LITERAL.lastIndex = 0;
    for (const m of stripComments(matcher).matchAll(PATH_LITERAL)) {
        if (!m[1]!.startsWith("/api")) patterns.push(m[1]!);
    }
    if (patterns.length === 0) throw new Error("no page patterns parsed from config.matcher");
    return [...pages]
        .filter((page) => page !== "/")
        .filter((page) => patterns.every((p) => !doesMatchMatcherPrefix(p, new Set([page]))))
        .sort(compareStrings);
}
