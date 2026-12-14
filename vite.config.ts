import { recommended as effectRecommended } from "@effect/tsgo/oxlint-presets"
import { defineConfig } from "vite-plus"
import { fileURLToPath } from "node:url"

export default defineConfig({
  staged: {
    "*.{astro,js,jsx,ts,tsx,mjs,cjs,md,mdx,yaml,yml,toml,json}":
      "vp fmt --no-error-on-unmatched-pattern",
  },
  fmt: {
    printWidth: 80,
    semi: false,
    sortPackageJson: false,
    astro: true,
    ignorePatterns: ["apps/web/src/layouts/BaseLayout.astro"],
    overrides: [{ files: ["**/*.astro"], options: { printWidth: 100 } }],
  },
  lint: {
    // Based on https://github.com/Effect-TS/effect/blob/main/packages/tools/oxc/oxlintrc.json
    extends: [effectRecommended],
    plugins: ["typescript", "import", "oxc", "eslint", "unicorn", "node"],
    categories: { correctness: "error", suspicious: "error", perf: "error" },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    ignorePatterns: [".direnv", "dist"],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: ["apps/web/src/layouts/BaseLayout.astro"],
        rules: { "eslint/no-var": "off" },
      },
      {
        files: ["packages/api-reference/src/ApiReference.ts"],
        rules: { "typescript/no-unsafe-enum-comparison": "off" },
      },
      {
        files: [
          "apps/web/test/features/motw-vote/sqlite-d1.ts",
          "apps/web/src/features/podcast/components/PodcastChapters.tsx",
        ],
        rules: { "typescript/no-unsafe-class-instance-assignment": "off" },
      },
      {
        files: ["**/{test,tests,examples}/**", "**/*.{spec,test}.*"],
        rules: {
          "eslint/no-restricted-imports": "off",
          "effecttsgo/unknown-in-effect-catch": "off",
          "effecttsgo/multiple-effect-provide": "off",
          "eslint/no-console": "off",
        },
      },
      {
        files: [
          "**/scripts/**",
          "packages/api-reference/src/Generate.ts",
          "apps/web/src/lib/incremental-build-report.ts",
        ],
        rules: { "eslint/no-console": "off" },
      },
    ],
    rules: {
      // The native categories also enable opt-in rules outside the Effect preset.
      "effecttsgo/strict-effect-provide": "off",
      "effecttsgo/any-unknown-in-error-context": "off",
      "effecttsgo/effect-try-without-catch": "off",
      // The site intentionally uses unstable APIs from the Effect ecosystem.
      "effecttsgo/unstable-api-usage": "off",
      "effecttsgo/global-error-in-effect-failure": "off",
      "import/no-unassigned-import": ["error", { allow: ["**/*.css"] }],
      "eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "effect",
              message:
                "Import directly from the Effect module, e.g. import * as Effect from 'effect/Effect'.",
            },
          ],
        },
      ],
      "typescript/consistent-type-imports": [
        "error",
        { fixStyle: "inline-type-imports" },
      ],
      "typescript/no-import-type-side-effects": "error",
      "import/no-duplicates": "error",
      "import/no-self-import": "error",
      "import/no-empty-named-blocks": "error",
      "typescript/no-unnecessary-type-assertion": "error",
      "typescript/no-unnecessary-type-constraint": "error",
      "typescript/no-useless-empty-export": "error",
      "eslint/no-console": ["error", { allow: ["warn", "error"] }],
      "eslint/no-var": "error",
      "eslint/no-useless-constructor": "error",
      "unicorn/no-abusive-eslint-disable": "error",
      "eslint/no-unneeded-ternary": "error",
      "eslint/no-useless-concat": "error",
      "oxc/misrefactored-assign-op": "error",
      "unicorn/prefer-array-flat-map": "error",
      "unicorn/no-accessor-recursion": "error",
      "oxc/no-map-spread": "off",
      "eslint/object-shorthand": "off",
      "eslint/no-shadow": "off",
      "eslint/no-unused-vars": "off",
      "eslint/require-yield": "off",
      "eslint/no-fallthrough": "off",
      "eslint/no-await-in-loop": "off",
      "unicorn/no-new-array": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/no-array-sort": "off",
      "unicorn/no-array-reverse": "off",
      "unicorn/require-post-message-target-origin": "off",
      "unicorn/prefer-add-event-listener": "off",
      "unicorn/prefer-set-has": "off",
      "no-underscore-dangle": "off",
      "typescript/no-explicit-any": "off",
      "typescript/no-empty-interface": "off",
      "typescript/ban-ts-comment": "off",
      "typescript/no-namespace": "off",
      "typescript/no-non-null-assertion": "off",
      "typescript/no-dynamic-delete": "off",
      "typescript/no-invalid-void-type": "off",
      "typescript/no-unsafe-function-type": "off",
      "typescript/unified-signatures": "off",
      "typescript/no-empty-object-type": "off",
      "typescript/no-confusing-non-null-assertion": "off",
      "typescript/array-type": [
        "error",
        { default: "generic", readonly: "generic" },
      ],
      "typescript/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "import/namespace": "off",
      "typescript/no-misused-spread": "off",
      "typescript/unbound-method": "off",
      // Type-aware additions beyond the upstream syntax-only lint run.
      "typescript/consistent-return": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
  },
  test: {
    projects: [
      {
        resolve: {
          alias: {
            "@/": fileURLToPath(new URL("./apps/web/src/", import.meta.url)),
            "astro:assets": fileURLToPath(
              new URL("./apps/web/test/stubs/astro-assets.ts", import.meta.url),
            ),
            "astro:content": fileURLToPath(
              new URL(
                "./apps/web/test/stubs/astro-content.ts",
                import.meta.url,
              ),
            ),
            "virtual:open-graph-metadata": fileURLToPath(
              new URL(
                "./apps/web/test/stubs/open-graph-metadata.ts",
                import.meta.url,
              ),
            ),
          },
        },
        test: {
          name: "web",
          root: "apps/web",
          include: ["test/**/*.test.ts"],
        },
      },
      "apps/!(web)",
      "packages/*",
    ],
  },
  run: {
    cache: true,
    tasks: {
      "api-reference:generate": "vp exec api-reference generate",

      "icons:generate": [
        "vp exec icon-generator generate",
        "fa7-brands:github",
        "fa7-brands:discord",
        "fa7-brands:x-twitter",
        "fa7-brands:youtube",
        "fa7-brands:linkedin",
        "fa7-brands:bluesky",
        "fa7-brands:spotify",
        "fa7-brands:npm",
        "--output apps/web/src/assets/icons",
      ].join(" "),

      "astro:sync": {
        command: "vp -C apps/web exec astro sync",
        cache: false,
      },

      build: {
        command: "vp -C apps/web exec astro build",
        dependsOn: ["icons:generate"],
      },

      check: {
        command: ["vp check", "vp -C apps/web exec astro check"],
        dependsOn: ["astro:sync", "icons:generate"],
      },

      "dev:web": {
        command: "vp -C apps/web exec astro dev",
        cache: false,
        dependsOn: ["icons:generate"],
      },

      fmt: "vp fmt --check",
      "fmt:fix": {
        command: "vp fmt",
        cache: false,
      },

      lint: {
        command: "vp lint",
        dependsOn: ["astro:sync"],
      },
      "lint:fix": {
        command: "vp lint --fix",
        cache: false,
        dependsOn: ["astro:sync"],
      },

      test: "vp test",
      "test:e2e": {
        command: "vp exec playwright test",
        cache: false,
      },
    },
  },
})
