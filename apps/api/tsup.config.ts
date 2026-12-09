import { defineConfig } from "tsup";

// Bundle workspace packages (they ship TypeScript source); keep npm dependencies external.
export default defineConfig({
  entry: ["src/main.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  sourcemap: true,
  clean: true,
  noExternal: [/^@repo\//],
});
