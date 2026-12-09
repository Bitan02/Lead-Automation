import { defineConfig } from "tsup";

/* Same approach as apps/api and apps/worker: bundle @repo/* source, keep npm libraries external. */
export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  sourcemap: true,
  clean: true,
  noExternal: [/^@repo\//],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
