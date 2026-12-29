// ESLint Flat Config for AutoDev.
//
// Agents: Do NOT relax these rules to make a change pass. Fix the underlying
// design/code issue or add a narrowly scoped exception with an explanation.
//
// Rules and strictness follow SimulatorLife/RacingGame's configuration, adapted
// to a Node-only codebase: Node globals instead of browser ones, and
// AutoDev's own module layers in place of the game's architecture. Like
// RacingGame this is syntax-aware rather than type-checked TypeScript linting.

import pluginE18e from "@e18e/eslint-plugin";
import { fixupPluginRules, includeIgnoreFile } from "@eslint/compat";
import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import pluginBoundaries from "eslint-plugin-boundaries";
import pluginDeMorgan from "eslint-plugin-de-morgan";
import pluginEslintComments from "eslint-plugin-eslint-comments";
import pluginImport from "eslint-plugin-import-x";
import pluginNoSecrets from "eslint-plugin-no-secrets";
import pluginPromise from "eslint-plugin-promise";
import pluginRegexp from "eslint-plugin-regexp";
import pluginSecurity from "eslint-plugin-security";
import pluginSimpleImportSort from "eslint-plugin-simple-import-sort";
import pluginSonarjs from "eslint-plugin-sonarjs";
import pluginUnicorn from "eslint-plugin-unicorn";
import pluginUnusedImports from "eslint-plugin-unused-imports";
import { defineConfig } from "eslint/config";
import globals from "globals";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tseslint from "typescript-eslint";

const REPOSITORY_ROOT = path.dirname(fileURLToPath(import.meta.url));
const GIT_IGNORE_FILE = path.join(REPOSITORY_ROOT, ".gitignore");
// The workspace packages intentionally have separate compiler configurations
// (including Next.js's bundler/JSX settings). Both resolver APIs must use the
// same options; project references are not required for this lint-only lookup.
const workspaceTypeScriptResolverOptions = {
    project: [
        "./tsconfig.json",
        "./core/tsconfig.json",
        "./data/tsconfig.json",
        "./runtime/tsconfig.json",
        "./runtime/tsconfig.browser.json",
        "./console/tsconfig.json"
    ],
    noWarnOnMultipleProjects: true
};
const tsImportResolver = createTypeScriptImportResolver(workspaceTypeScriptResolverOptions);

const typeScriptPlugin = { "@typescript-eslint": tseslint.plugin };
/**
 * The files that are tests.
 *
 * A test states its fixtures, so a literal repeated across a fixture and a
 * regex built inside an assertion are the shape of a test rather than a smell
 * in it. The acceptance specs are tests by every other measure -- they drive
 * the product in a browser and assert what it did -- so they belong to the same
 * bar, and the acceptance directory was simply not covered by the glob that
 * carries it. The acceptance's *fixture* is not a test: it stands in for the
 * Control API, so it keeps the Runtime's bar.
 */
const TEST_FILES = [
    "**/tests/**/*.ts",
    "**/tests/**/*.tsx",
    "**/e2e/**/*.spec.ts",
    "**/e2e/**/*.spec.tsx",
    // The e2e support file holds browser-side code, the way the specs do: the
    // helpers it measures with are serialised into the page, so they cannot be
    // hoisted out of the callback that runs them.
    "**/e2e/acceptance-helpers.ts"
];

const baseIgnorePatterns = [
    "**/*.d.ts",
    "**/node_modules/**",
    "**/coverage/**",
    "**/.next/**",
    "**/.next-dev/**",
    "**/.next-*/**",
    "tmp/**",
    ".tmp/**",
    "**/.probe/**",
    "**/.scratch-*/**",
    "**/*.md",
    ".DS_Store",
    "docs/**",
    // Generated from .rulesync/ by `rulesync generate`; the source is linted.
    ".agents/**",
    ".claude/**",
    // Generated Codex settings can be unreadable inside the Commands sandbox.
    // Prune the directory itself, not just files reached during traversal.
    ".codex/",
    ".github/skills/**"
];

const baseRestrictedSyntax = [
    {
        selector: "LabeledStatement",
        message: "Labels make control flow harder to follow."
    },
    {
        selector: "ForInStatement",
        message: "Use Object.keys/values/entries with for...of instead of for...in."
    }
];

const focusedTestRestrictedSyntax = [
    ...baseRestrictedSyntax,
    {
        selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(only|skip)$/]",
        message: "Focused/skipped tests must not be committed."
    }
];

// One owner per source file. Mirrors the layering described in
// docs/typescript-target-state.md: shared primitives at the bottom, the
// router and the provider bridges side by side (neither imports the other),
// platform lifecycle over config, and the CLI and hooks on top.
const element = (type, pattern) => ({ type, pattern, partialMatch: false });
const architectureFiles = [
    { category: "console-entrypoint", pattern: "console/src/index.ts" },
    { category: "package-config", pattern: "console/next.config.ts" },
    {
        category: "console-routes",
        pattern: "console/src/lib/routes.ts"
    },
    {
        // The observed-project resolver is a pure shared contract, like the
        // route builders: it resolves identities out of a catalogue the
        // Runtime already published, and it reads no server state.
        category: "console-observed-project",
        pattern: "console/src/lib/observed-project-context.ts"
    },
    {
        // Pure browser/server bounded HTTP response reader with no server-layer imports.
        category: "console-bounded-response",
        pattern: "console/src/lib/bounded-response.ts"
    },
    {
        category: "console-generated-operations",
        pattern: "console/src/lib/server/operations-openapi.ts"
    },
    {
        category: "runtime-router-status",
        pattern: "runtime/src/router/status.ts"
    },
    {
        category: "runtime-router-events",
        pattern: "runtime/src/router/events.ts"
    },
    {
        category: "runtime-router-live-feed",
        pattern: "runtime/src/router/live-feed.ts"
    }
];
const architectureElements = [
    element("core", "core/src/**"),
    element("data", "data/src/**"),
    element("runtime-acp", "runtime/src/acp/**"),
    element("runtime-xacpx", "runtime/src/xacpx/**"),
    element("runtime-playtesting", "runtime/src/playtesting/**"),
    element("runtime-control-api", "runtime/src/control-api/**"),
    element("runtime-mcp", "runtime/src/mcp/**"),
    element("runtime-agents", "runtime/src/agents/**"),
    element("runtime-providers", "runtime/src/providers/**"),
    element("runtime-platform", "runtime/src/platform/**"),
    element("runtime-qualification", "runtime/src/qualification/**"),
    element("runtime-router-concurrency", "runtime/src/router/concurrency/**"),
    element("runtime-router-cooldown", "runtime/src/router/cooldown/**"),
    element("runtime-router-lifecycle", "runtime/src/router/lifecycle/**"),
    element("runtime-router-persistence", "runtime/src/router/persistence/**"),
    element("runtime-shared", "runtime/src/shared/**"),
    element("runtime-telemetry-context", "runtime/src/telemetry/resource-context/**"),
    element("runtime-telemetry", "runtime/src/telemetry/**"),
    element("runtime-config", "runtime/src/config/**"),
    element("runtime-router", "runtime/src/router/**"),
    element("runtime-hooks", "runtime/src/hooks/**"),
    element("runtime-cli", "runtime/src/cli/**"),
    element("console-app", "console/app/**"),
    element("console-components", "console/src/components/**"),
    element("console-features", "console/src/features/**"),
    element("console-lib", "console/src/lib/**"),
    element("test", "core/tests/**"),
    element("test", "data/tests/**"),
    element("test", "console/tests/**"),
    element("skill-script", ".rulesync/skills/**"),
    element("test", "tests/**")
];

const allSourceElements = [
    "runtime-config",
    "runtime-router",
    "runtime-control-api",
    "runtime-cli",
    "core",
    "data",
    "runtime-acp",
    "runtime-xacpx",
    "runtime-playtesting",
    "runtime-mcp",
    "runtime-agents",
    "runtime-providers",
    "runtime-platform",
    "runtime-qualification",
    "runtime-router-concurrency",
    "runtime-router-cooldown",
    "runtime-router-lifecycle",
    "runtime-router-persistence",
    "runtime-shared",
    "runtime-hooks",
    "runtime-telemetry-context",
    "runtime-telemetry",
    "console-app",
    "console-components",
    "console-features",
    "console-lib"
];

const allowOnly = (from, to) => ({
    from: { element: { type: from } },
    allow: { to: { element: { types: { anyOf: [from, ...to] } } } }
});

const allowOnlyElementPaths = (from, paths) => ({
    from: { element: { type: from } },
    allow: { to: { element: { path: paths } } }
});

const allowFileOnly = (category, to) => ({
    from: { file: { categories: category } },
    allow: { to: { element: { types: { anyOf: to } } } }
});

const architecturePolicies = [
    // Telemetry records read-only Git evidence through Data's shared subprocess API.
    allowOnly("runtime-telemetry", ["core", "data", "runtime-shared", "runtime-telemetry-context"]),
    allowOnly("runtime-hooks", ["core", "data", "runtime-agents", "runtime-mcp", "runtime-platform", "runtime-shared", "runtime-telemetry"]),
    // Endpoint, port, and duration contracts are foundational Core types shared by Runtime and Console.
    allowOnly("runtime-platform", ["core", "data", "runtime-config", "runtime-shared"]),
    // Qualification observes the installed system across the layers that own
    // its parts: the platform's services and installers, the router's policy
    // and recovery evidence, and the MCP layer's Commands and goal records.
    // It reads them; it never owns them.
    allowOnly("runtime-qualification", ["core", "data", "runtime-config", "runtime-mcp", "runtime-platform", "runtime-router", "runtime-shared"]),
    allowOnly("runtime-mcp", ["runtime-shared"]),
    allowOnly("runtime-agents", ["core", "runtime-shared"]),
    allowOnly("runtime-providers", ["data", "runtime-agents", "runtime-shared", "runtime-telemetry", "runtime-telemetry-context"]),
    // The configuration layer projects the role declarations and reads the
    // permission policy, so it consumes Core's sandbox vocabulary and the Data
    // layer's policy reader rather than reimplementing either of them.
    allowOnly("runtime-config", ["core", "data", "runtime-shared"]),
    allowOnly("runtime-acp", ["runtime-mcp", "runtime-shared"]),
    allowOnly("runtime-xacpx", [
        "core",
        "data",
        "runtime-acp",
        "runtime-agents",
        "runtime-hooks",
        "runtime-mcp",
        "runtime-router",
        "runtime-router-concurrency",
        "runtime-router-cooldown",
        "runtime-shared",
        "runtime-telemetry",
        "runtime-telemetry-context"
    ]),
    allowOnly("runtime-router", [
        "runtime-agents",
        "runtime-control-api",
        "runtime-telemetry",
        "runtime-xacpx",
        "core",
        "data",
        "runtime-router-cooldown",
        "runtime-router-lifecycle",
        "runtime-router-persistence",
        "runtime-mcp",
        "runtime-router-concurrency",
        "runtime-shared",
        "runtime-telemetry-context"
    ]),
    // The Control API applies named RuleSync mutations through the existing
    // platform materializer; it does not shell out to caller-selected commands.
    // A playtested game runs under the confinement profile, process supervisor
    // and registry proxy that the MCP layer owns for Commands.
    allowOnly("runtime-playtesting", ["core", "data", "runtime-control-api", "runtime-mcp", "runtime-router", "runtime-shared"]),
    allowOnly("runtime-control-api", [
        "core",
        "data",
        "runtime-platform",
        "runtime-playtesting",
        "runtime-qualification",
        "runtime-router",
        "runtime-router-concurrency",
        "runtime-router-cooldown",
        "runtime-router-lifecycle",
        "runtime-router-persistence",
        "runtime-shared",
        "runtime-telemetry"
    ]),
    // CLI commands compose Runtime domain APIs and consume Core-owned schemas
    // rather than reimplementing contracts or reaching into platform internals.
    allowOnly("runtime-cli", [
        "core",
        "data",
        "runtime-config",
        "runtime-control-api",
        "runtime-platform",
        "runtime-playtesting",
        "runtime-qualification",
        "runtime-router",
        "runtime-shared"
    ]),
    allowOnlyElementPaths("core", "core/src"),
    allowOnlyElementPaths("data", ["data/src", "core/src"]),
    // The concurrency status the Runtime publishes is the Control API's
    // contract: the words it names are Core's vocabulary, so the layer reads
    // them from Core rather than keeping a second, drifting copy of them.
    allowOnly("runtime-router-concurrency", ["core", "runtime-agents", "runtime-shared"]),
    allowOnly("runtime-router-cooldown", ["core", "runtime-shared"]),
    allowOnly("runtime-router-lifecycle", ["runtime-shared"]),
    // The persistence layer restores the records the router wrote, and a record
    // is restorable only if the layer knows what shape it has. Those shapes are
    // Core's contracts, so the layer reads them from Core rather than keeping a
    // second, drifting copy of them.
    allowOnly("runtime-router-persistence", ["core", "data", "runtime-shared"]),
    allowOnly("runtime-shared", ["core", "data"]),
    allowOnly("runtime-telemetry-context", []),
    allowOnly("console-app", ["core", "console-components", "console-features", "console-lib"]),
    allowOnly("console-components", ["core", "console-lib"]),
    allowOnly("console-features", ["core", "console-components"]),
    // Route builders are pure shared contracts, not server-side data access.
    {
        from: { element: { type: "console-features" } },
        allow: { to: { file: { categories: "console-routes" } } }
    },
    // The observed-project resolver is the same kind of pure shared contract:
    // a feature reads observed identities out of the catalogue the Runtime
    // published, and never reaches for the server layer itself.
    {
        from: { element: { type: "console-features" } },
        allow: { to: { file: { categories: "console-observed-project" } } }
    },
    {
        from: { element: { type: "console-features" } },
        allow: { to: { file: { categories: "console-bounded-response" } } }
    },
    // The generated operation types are declarations without runtime code, so a
    // feature may read a contract type from them: the dependency is type-only
    // and nothing of the server layer reaches the browser bundle.
    {
        from: { element: { type: "console-features" } },
        dependency: { kind: "type" },
        allow: { to: { file: { categories: "console-generated-operations" } } }
    },
    allowOnly("console-lib", ["core", "data"]),
    {
        from: { file: { categories: "console-routes" } },
        disallow: {
            to: {
                element: {
                    types: { anyOf: allSourceElements.filter((type) => type !== "core") }
                }
            }
        }
    },
    allowFileOnly("runtime-router-status", []),
    allowFileOnly("runtime-router-events", ["runtime-shared"]),
    allowFileOnly("runtime-router-live-feed", []),
    allowFileOnly("runtime-router", ["runtime-router-events", "runtime-router-live-feed"]),
    allowFileOnly("test", ["runtime-router-events", "runtime-router-live-feed"]),
    allowFileOnly("runtime-router-auth", []),
    allowFileOnly("runtime-router", ["runtime-router-auth"]),
    allowFileOnly("test", ["runtime-router-auth"]),
    allowFileOnly("runtime-cli", ["runtime-router-status"]),
    allowFileOnly("test", ["runtime-router-status"]),
    // next.config.ts applies Console build policy owned by console/src/lib.
    allowFileOnly("package-config", ["console-lib"]),
    allowFileOnly("console-entrypoint", ["console-app", "console-components", "console-features", "console-lib"]),
    {
        from: { element: { type: "test" } },
        allow: { to: { file: { categories: "console-entrypoint" } } }
    },
    // Skill scripts ship inside a skill folder and run standalone.
    allowOnly("skill-script", []),
    allowOnly("test", [...allSourceElements, "skill-script"])
];

const tsConfig = defineConfig({
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
        ecmaVersion: 2024,
        sourceType: "module",
        globals: globals.node,
        parser: tseslint.parser
    },
    extends: [
        js.configs.recommended,
        pluginDeMorgan.configs.recommended,
        pluginUnicorn.configs.recommended,
        pluginPromise.configs["flat/recommended"],
        ...tseslint.configs.recommended
    ],
    linterOptions: { reportUnusedDisableDirectives: true },
    plugins: {
        ...typeScriptPlugin,
        e18e: pluginE18e,
        sonarjs: pluginSonarjs,
        security: pluginSecurity,
        import: pluginImport,
        regexp: pluginRegexp,
        "no-secrets": pluginNoSecrets,
        "eslint-comments": fixupPluginRules(pluginEslintComments),
        "unused-imports": pluginUnusedImports,
        "simple-import-sort": pluginSimpleImportSort
    },
    settings: {
        "import-x/extensions": [".js", ".ts"],
        "import-x/resolver-next": [tsImportResolver]
    },
    rules: {
        "no-unused-vars": "off",
        "@typescript-eslint/no-unused-vars": "off",
        "unused-imports/no-unused-imports": "error",
        "unused-imports/no-unused-vars": [
            "error",
            {
                vars: "all",
                varsIgnorePattern: "^_",
                args: "after-used",
                argsIgnorePattern: "^_"
            }
        ],

        /* Correctness / bug prevention. */
        "array-callback-return": ["error", { allowImplicit: true }],
        "consistent-return": ["error", { treatUndefinedAsUnspecified: true }],
        "default-case-last": "error",
        "default-param-last": "error",
        "dot-notation": "error",
        eqeqeq: ["error", "always", { null: "ignore" }],
        "no-await-in-loop": "error",
        "no-constant-binary-expression": "error",
        "no-constructor-return": "error",
        "no-debugger": "error",
        "no-dupe-else-if": "error",
        "no-dupe-keys": "error",
        "no-duplicate-case": "error",
        "no-duplicate-imports": "error",
        "no-implied-eval": "error",
        "no-loss-of-precision": "error",
        "no-misleading-character-class": "error",
        "no-new-native-nonconstructor": "error",
        "no-new-wrappers": "error",
        "no-promise-executor-return": "error",
        "no-prototype-builtins": "error",
        "no-return-assign": ["error", "always"],
        "no-return-await": "error",
        "no-self-compare": "error",
        "no-shadow": "off",
        "no-throw-literal": "error",
        "no-unassigned-vars": "error",
        "no-undef": "off",
        "no-unmodified-loop-condition": "error",
        "no-unreachable-loop": "error",
        "no-unsafe-optional-chaining": "error",
        "no-useless-assignment": "error",
        "no-useless-catch": "error",
        "no-useless-constructor": "error",
        "no-useless-escape": "error",
        "no-useless-return": "error",
        "no-with": "error",
        "prefer-object-has-own": "error",
        "prefer-regex-literals": "error",
        radix: ["error", "as-needed"],
        "require-atomic-updates": "error",
        "require-await": "error",
        yoda: ["error", "never", { exceptRange: true }],

        /* Repository policy / organization. */
        "no-console": "error",
        "no-restricted-syntax": ["error", ...baseRestrictedSyntax],
        "no-warning-comments": "off",

        /* TypeScript syntax-aware rules. */
        "@typescript-eslint/consistent-type-imports": "error",
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/no-shadow": "error",

        /* Import hygiene / coupling. */
        "import/export": "error",
        "import/first": "error",
        "import/max-dependencies": ["error", { max: 30, ignoreTypeImports: true }],
        "import/newline-after-import": ["error", { count: 1 }],
        "import/no-cycle": "error",
        "import/no-deprecated": "error",
        "import/no-extraneous-dependencies": ["error", { packageDir: [".", "./console", "./runtime", "./core", "./data"] }],
        "import/no-mutable-exports": "error",
        "import/no-self-import": "error",
        // MCP SDK wildcard export declarations use NodeNext `.js` substitution; the
        // import plugin resolver cannot map that declaration suffix. Runtime's
        // package typecheck and MCP protocol tests cover these direct imports.
        "import/no-unresolved": ["error", { ignore: ["^@modelcontextprotocol/sdk/"] }],
        "import/no-useless-path-segments": "error",
        "simple-import-sort/exports": "error",
        "simple-import-sort/imports": "error",
        "unicorn/filename-case": ["error", { cases: { kebabCase: true, pascalCase: true } }],

        /* SonarJS DRY/control-flow smells. */
        "sonarjs/cognitive-complexity": ["error", 20],
        "sonarjs/no-all-duplicated-branches": "error",
        "sonarjs/no-collapsible-if": "error",
        "sonarjs/no-duplicate-string": ["error", { threshold: 4 }],
        "sonarjs/no-duplicated-branches": "error",
        "sonarjs/no-identical-conditions": "error",
        "sonarjs/no-identical-expressions": "error",
        "sonarjs/no-identical-functions": "error",
        "sonarjs/no-ignored-exceptions": "error",
        "sonarjs/no-ignored-return": "error",
        "sonarjs/no-inverted-boolean-check": "error",
        "sonarjs/no-redundant-boolean": "error",
        "sonarjs/no-small-switch": "error",
        "sonarjs/no-sonar-comments": "error",
        "sonarjs/prefer-immediate-return": "error",

        /* Targeted allocation/runtime performance rules. */
        "e18e/no-spread-in-reduce": "error",
        "e18e/prefer-array-fill": "error",
        "e18e/prefer-array-from-map": "error",
        "e18e/prefer-includes-over-regex-test": "error",
        "e18e/prefer-slice-over-split-index": "error",
        "e18e/prefer-static-collator": "error",
        "e18e/prefer-static-regex": "error",

        /* Regex / security. */
        "regexp/no-super-linear-backtracking": "error",
        "regexp/optimal-quantifier-concatenation": "error",
        "security/detect-bidi-characters": "error",
        "security/detect-child-process": "error",
        "security/detect-eval-with-expression": "error",
        "security/detect-new-buffer": "error",
        "security/detect-unsafe-regex": "error",

        /* Promise hygiene. */
        "promise/no-multiple-resolved": "error",
        "promise/no-return-wrap": "error",

        /* Unicorn: keep correctness wins; avoid stylistic churn. */
        "unicorn/consistent-function-scoping": "error",
        "unicorn/error-message": "error",
        "unicorn/no-abusive-eslint-disable": "error",
        "unicorn/no-array-callback-reference": "off",
        "unicorn/no-array-for-each": "off",
        "unicorn/no-array-method-this-argument": "off",
        "unicorn/no-array-reduce": "off",
        "unicorn/no-array-reverse": "off",
        "unicorn/no-array-sort": "off",
        "unicorn/no-await-in-promise-methods": "error",
        "unicorn/no-empty-file": "error",
        "unicorn/prefer-literal-ascii": "error",
        "unicorn/prefer-unicode-code-point-escapes": "error",
        "unicorn/no-new-array": "error",
        "unicorn/no-null": "off",
        "unicorn/no-object-as-default-parameter": "error",
        "unicorn/no-this-assignment": "error",
        "unicorn/no-unreadable-array-destructuring": "error",
        "unicorn/no-useless-length-check": "error",
        "unicorn/no-useless-undefined": "off",
        "unicorn/no-zero-fractions": "error",
        "unicorn/prefer-array-some": "off",
        "unicorn/prefer-at": ["error", { checkAllIndexAccess: false }],
        "unicorn/prefer-code-point": "off",
        "unicorn/prefer-default-parameters": "off",
        "unicorn/prefer-single-call": "error",
        "unicorn/prefer-spread": "off",
        "unicorn/prefer-switch": "off",
        "unicorn/prefer-ternary": "off",
        "unicorn/prefer-top-level-await": "off",
        "unicorn/name-replacements": "error",

        /* Credential / disable-comment hygiene. */
        "no-secrets/no-secrets": [
            "error",
            {
                tolerance: 4.6,
                ignoreContent: ["-----BEGIN"],
                ignoreIdentifiers: ["API_KEY"]
            }
        ],
        "eslint-comments/no-unused-disable": "error",
        "eslint-comments/require-description": ["error", { ignore: ["eslint-enable", "eslint-env"] }]
    }
});

export default defineConfig([
    { ignores: baseIgnorePatterns },

    /* Lint the repository the way git sees it. A scratch directory, a build
     output or a captured artifact is not repository content, so it must not
     decide whether the lint gate passes -- `prettier --ignore-path .gitignore`
     already works this way, and the two gates have to agree on what "the
     repository" means. */
    includeIgnoreFile(GIT_IGNORE_FILE),

    /* Lint the lint tooling itself rather than leaving JS config unchecked. */
    {
        files: ["eslint.config.js", "release.config.js", "scripts/*.mjs"],
        ...js.configs.recommended,
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: "module",
            globals: globals.node
        }
    },

    ...tsConfig,

    /* Classified source dependencies are default-deny and mirror the documented layers. */
    {
        files: [
            "tests/**/*.ts",
            ".rulesync/skills/**/*.ts",
            "core/**/*.ts",
            "data/**/*.ts",
            "runtime/src/acp/**/*.ts",
            "runtime/src/agents/**/*.ts",
            "runtime/src/hooks/**/*.ts",
            "runtime/src/xacpx/**/*.ts",
            "runtime/src/playtesting/**/*.ts",
            "runtime/src/router/**/*.ts",
            "runtime/src/control-api/**/*.ts",
            "runtime/src/config/**/*.ts",
            "runtime/src/cli/**/*.ts",
            "runtime/src/platform/**/*.ts",
            "runtime/src/shared/**/*.ts",
            "runtime/src/telemetry/**/*.ts",
            "console/app/**/*.{ts,tsx}",
            "console/next.config.ts",
            "console/src/index.ts",
            "console/src/components/**/*.{ts,tsx}",
            "console/src/features/**/*.{ts,tsx}",
            "console/src/lib/**/*.{ts,tsx}",
            "console/tests/**/*.{ts,tsx}"
        ],
        plugins: { boundaries: pluginBoundaries },
        settings: {
            "boundaries/elements": architectureElements,
            "boundaries/files": architectureFiles,
            "boundaries/root-path": REPOSITORY_ROOT,
            "boundaries/elements-single-type": true,
            "boundaries/include": [
                "tests/**/*",
                ".rulesync/skills/**/*",
                "core/**/*",
                "data/**/*",
                "runtime/src/acp/**/*",
                "runtime/src/agents/**/*",
                "runtime/src/hooks/**/*",
                "runtime/src/xacpx/**/*",
                "runtime/src/playtesting/**/*",
                "runtime/src/router/**/*",
                "runtime/src/control-api/**/*",
                "runtime/src/config/**/*",
                "runtime/src/cli/**/*",
                "runtime/src/platform/**/*",
                "runtime/src/qualification/**/*",
                "runtime/src/shared/**/*",
                "runtime/src/telemetry/**/*",
                "console/app/**/*",
                "console/next.config.ts",
                "console/src/index.ts",
                "console/src/components/**/*",
                "console/src/features/**/*",
                "console/src/lib/**/*",
                "console/tests/**/*"
            ],
            // eslint-plugin-boundaries resolves imports through eslint-module-utils,
            // which uses the legacy resolver settings rather than import-x's resolver-next API.
            "import/resolver": {
                typescript: workspaceTypeScriptResolverOptions,
                node: { moduleDirectory: ["node_modules", "runtime/node_modules"] }
            },
            "boundaries/legacy-warnings": false
        },
        rules: {
            "boundaries/no-unknown-files": "error",
            "boundaries/no-unknown-dependencies": ["error", { require: "any" }],
            "boundaries/dependencies": [
                "error",
                {
                    default: "disallow",
                    checkUnknownLocals: false,
                    policies: architecturePolicies
                }
            ]
        }
    },

    /* Pure shared primitives get the tightest KISS/coupling ceiling. */
    {
        files: ["runtime/src/shared/**/*.ts"],
        rules: {
            complexity: ["error", { max: 20 }],
            "import/max-dependencies": ["error", { max: 12, ignoreTypeImports: true }],
            "max-lines": ["error", { max: 400, skipBlankLines: true, skipComments: true }],
            "max-lines-per-function": ["error", { max: 80, skipBlankLines: true, skipComments: true }],
            "max-params": ["error", 5],
            "max-statements": ["error", 50],
            "no-param-reassign": ["error", { props: true }],
            "sonarjs/cognitive-complexity": ["error", 15]
        }
    },

    // Next's bracketed dynamic route parameters are identifiers, not file names.
    // Keep checking filenames and static directories below the dynamic segment.
    {
        files: ["console/app/**/*.{ts,tsx}"],
        rules: {
            "unicorn/filename-case": [
                "error",
                {
                    cases: { kebabCase: true, pascalCase: true },
                    directoryRoots: [/^console\/app\/(?:.*\/)?\[\[?[^\]/]+\]\]?$/u]
                }
            ]
        }
    },

    // Playwright evaluate callbacks run in the browser. Model that execution
    // environment so isolated-functions still rejects captured local variables.
    {
        files: ["console/e2e/**/*.{ts,tsx}"],
        languageOptions: { globals: globals.browser },
        rules: {
            "unicorn/isolated-functions": ["error", { overrideGlobals: globals.browser }]
        }
    },

    /* Tests keep correctness/import rules while retaining bounded fixture headroom. */
    {
        files: TEST_FILES,
        plugins: { ...typeScriptPlugin },
        rules: {
            complexity: ["error", { max: 35 }],
            "import/max-dependencies": "off",
            "max-lines": "off",
            "max-lines-per-function": "off",
            "max-nested-callbacks": ["error", 6],
            "max-statements": "off",
            "no-await-in-loop": "off",
            // Tests stub a process-global property (globalThis.fetch, process.env.X)
            // and restore it in a finally block after awaited work; node:test runs a
            // file's tests sequentially, so those property restores are not races.
            "require-atomic-updates": ["error", { allowProperties: true }],
            "no-console": "off",
            "no-implicit-coercion": "off",
            "no-promise-executor-return": "off",
            "no-restricted-syntax": ["error", ...focusedTestRestrictedSyntax],
            "no-secrets/no-secrets": "off",
            "no-throw-literal": "off",
            "require-await": "off",
            "sonarjs/no-duplicate-string": "off",
            "sonarjs/no-identical-functions": "off",
            // A runtime-allocation rule: a regex literal in an assertion runs once,
            // and hoisting hundreds of them away from their assertions would cost
            // readability for no gain.
            "e18e/prefer-static-regex": "off",
            "unicorn/consistent-function-scoping": "off",
            "unicorn/import-style": "off",
            "unicorn/no-await-expression-member": "off",
            "unicorn/no-useless-undefined": "off",
            "unicorn/prefer-module": "off",
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-require-imports": "off"
        }
    },

    eslintConfigPrettier
]);
