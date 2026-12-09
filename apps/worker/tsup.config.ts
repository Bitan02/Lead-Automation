import { defineConfig } from "tsup";

/*
 * Workspace packages (@repo/*) ship TypeScript source, so they are bundled. Every npm library they
 * use is listed in this app's package.json so it stays external: loaded from node_modules at
 * runtime, where OpenTelemetry can instrument it. The banner gives any remaining CommonJS code a
 * working `require`.
 */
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
