import { defineConfig } from "vite-plus"

// Run @effect/vitest against the same Vitest instance as vp test.
export default defineConfig({
  resolve: { alias: { vitest: "vite-plus/test" } },
  test: { server: { deps: { inline: ["@effect/vitest"] } } },
})
