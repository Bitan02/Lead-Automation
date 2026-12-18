#!/usr/bin/env node
/**
 * Packs apps/web as a standalone Next.js project for Hostinger's Node.js web apps (or any host
 * that builds a plain Next.js app from an upload).
 *
 * Hostinger builds one folder with npm, so the monorepo bits are folded in:
 * - packages/auth/src/permissions.ts is copied into src/lib (the web app's only workspace import);
 * - tsconfig.json no longer extends the repo root;
 * - dependencies are pinned to the versions installed here, with a package-lock.json;
 * - build tools (Tailwind, TypeScript, types) are regular dependencies, so the build works even
 *   if the host skips devDependencies;
 * - .env.production sets the API address. The rewrites in next.config.ts read it at build time.
 *
 * Usage: node tools/deploy/hostinger-web.mjs --api-url https://your-api.example.com
 * Output: dist/hostinger-web/ (the project) and dist/hostinger-web.tar.gz (upload this).
 */
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const web = join(root, "apps/web");
const dist = join(root, "dist");
const out = join(dist, "hostinger-web");

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const apiUrl = (arg("api-url") ?? process.env.API_INTERNAL_URL ?? "").replace(/\/+$/, "");
if (!/^https:\/\/[^/]+$/.test(apiUrl)) {
  process.stderr.write("Pass the API's public origin: --api-url https://your-api.example.com\n");
  process.exit(1);
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
/** The version actually installed here, so the host builds exactly what we tested. */
const installed = (name, from = web) => {
  for (const dir of [from, root]) {
    const p = join(dir, "node_modules", name, "package.json");
    if (existsSync(p)) return readJson(p).version;
  }
  throw new Error(`${name} is not installed; run pnpm install first`);
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1. The app itself.
for (const f of ["src", "next.config.ts", "postcss.config.mjs", "next-env.d.ts"]) {
  cpSync(join(web, f), join(out, f), { recursive: true });
}
if (existsSync(join(web, "public"))) cpSync(join(web, "public"), join(out, "public"), { recursive: true });

// 2. The one workspace import, vendored.
cpSync(join(root, "packages/auth/src/permissions.ts"), join(out, "src/lib/permissions.ts"));
const authClient = join(out, "src/lib/auth-client.ts");
const before = readFileSync(authClient, "utf8");
const after = before.replace('from "@repo/auth/permissions"', 'from "@/lib/permissions"');
if (after === before) throw new Error("auth-client.ts no longer imports @repo/auth/permissions");
writeFileSync(authClient, after);

const configPath = join(out, "next.config.ts");
// Hostinger's build sandbox blocks loopback TCP, which Turbopack's PostCSS child processes need.
const config = readFileSync(configPath, "utf8")
  .replace(/\n\s*transpilePackages: \[[^\]]*\],/, "")
  .replace(
    "const nextConfig: NextConfig = {",
    'const nextConfig: NextConfig = {\n  experimental: { turbopackPluginRuntimeStrategy: "workerThreads" },',
  );
if (!config.includes("turbopackPluginRuntimeStrategy")) throw new Error("next.config.ts changed shape");
writeFileSync(configPath, config);

// 3. tsconfig without the repo-root base.
const base = readJson(join(root, "tsconfig.base.json"));
const own = readJson(join(web, "tsconfig.json"));
delete own.extends;
own.compilerOptions = { ...base.compilerOptions, ...own.compilerOptions };
writeFileSync(join(out, "tsconfig.json"), `${JSON.stringify(own, null, 2)}\n`);

// 4. package.json with pinned versions.
const pkg = readJson(join(web, "package.json"));
const names = [
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}),
  "typescript",
  "@types/node",
].filter((n) => !n.startsWith("@repo/"));
const dependencies = Object.fromEntries(names.sort().map((n) => [n, installed(n)]));
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "lead-automation-web",
      version: "1.0.0",
      private: true,
      type: "module",
      engines: { node: ">=20" },
      scripts: { build: "next build", start: "next start" },
      dependencies,
    },
    null,
    2,
  )}\n`,
);

// 5. Build-time settings. Not secret: the API address is public.
writeFileSync(
  join(out, ".env.production"),
  [
    "# Read by next.config.ts (rewrites) and the settings page at build time.",
    `API_INTERNAL_URL=${apiUrl}`,
    `NEXT_PUBLIC_API_URL=${apiUrl}`,
    "",
  ].join("\n"),
);

// 6. Lockfile, then the archive.
execSync("npm install --package-lock-only --ignore-scripts --no-audit --no-fund", {
  cwd: out,
  stdio: "inherit",
});
const archive = join(dist, "hostinger-web.tar.gz");
rmSync(archive, { force: true });
// Relative paths: GNU tar on Windows reads "C:" as a remote host.
execFileSync("tar", ["-czf", "hostinger-web.tar.gz", "-C", "hostinger-web", "."], {
  cwd: dist,
  stdio: "inherit",
});

process.stdout.write(`\nReady: ${archive}\nAPI: ${apiUrl}\n`);
