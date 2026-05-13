import path from "node:path";
import type {
  DatabaseDiscovery,
  EnvFileSummary,
  Framework,
  MigrationDiscovery,
  MonorepoDiscovery,
  PackageManager,
  ProjectDiscovery
} from "./types.js";
import { listFilesRecursive, pathExists, readJsonFile, readTextFile } from "./fs.js";

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

export async function discoverProject(root: string): Promise<ProjectDiscovery> {
  const packageJsonPath = path.join(root, "package.json");
  const packageJson = (await readJsonFile<PackageJson>(packageJsonPath)) ?? {};
  const dependencies = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies
  };
  const files = await listFilesRecursive(root, { maxDepth: 5 });
  const relativeFiles = files.map((file) => path.relative(root, file));
  const envFiles = await discoverEnvFiles(root, relativeFiles);
  const envKeys = Array.from(new Set(envFiles.flatMap((file) => file.keys))).sort();
  const packageManager = await detectPackageManager(root);
  const framework = detectFramework(dependencies, relativeFiles);
  const database = detectDatabase(dependencies, relativeFiles, envKeys);
  const monorepo = await detectMonorepo(root, packageJson);
  const buildCommand = packageJson.scripts?.build ? `${pmCommand(packageManager)} run build` : undefined;
  const devCommand = packageJson.scripts?.dev ? `${pmCommand(packageManager)} run dev` : undefined;
  const warnings = warningsFor(packageJson, framework);
  const unsupported = detectUnsupported(root, relativeFiles, packageJson, framework);

  return {
    root,
    packageManager,
    packageName: packageJson.name ?? path.basename(root),
    framework,
    installCommand: installCommand(packageManager),
    buildCommand,
    devCommand,
    outputDirectory: detectOutputDirectory(framework),
    envFiles,
    envKeys,
    database,
    monorepo,
    warnings,
    unsupported
  };
}

async function detectPackageManager(root: string): Promise<PackageManager> {
  if (await pathExists(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (await pathExists(path.join(root, "yarn.lock"))) return "yarn";
  if (await pathExists(path.join(root, "bun.lockb"))) return "bun";
  if (await pathExists(path.join(root, "bun.lock"))) return "bun";
  if (await pathExists(path.join(root, "package-lock.json"))) return "npm";
  return "npm";
}

function pmCommand(packageManager: PackageManager): string {
  if (packageManager === "unknown") return "npm";
  return packageManager;
}

function installCommand(packageManager: PackageManager): string {
  switch (packageManager) {
    case "pnpm":
      return "pnpm install";
    case "yarn":
      return "yarn install";
    case "bun":
      return "bun install";
    case "npm":
    case "unknown":
      return "npm install";
  }
}

function detectFramework(dependencies: Record<string, string | undefined>, files: string[]): Framework {
  if (dependencies.next || files.some((f) => /^next\.config\.(js|mjs|ts)$/.test(f))) return "nextjs";
  if (dependencies["@sveltejs/kit"] || files.includes("svelte.config.js")) return "sveltekit";
  if (dependencies["@remix-run/node"] || dependencies["@remix-run/react"]) return "remix";
  if (dependencies.astro || files.some((f) => f.startsWith("astro.config."))) return "astro";
  if (dependencies.vite || files.some((file) => file.startsWith("vite.config."))) return "vite";
  if (dependencies.express || dependencies.fastify || files.some((file) => file.startsWith("server."))) return "node";
  return "unknown";
}

function detectOutputDirectory(framework: Framework): string | undefined {
  switch (framework) {
    case "vite":
    case "astro":
      return "dist";
    case "nextjs":
    case "sveltekit":
    case "remix":
    case "node":
    case "unknown":
      return undefined;
  }
}

async function discoverEnvFiles(root: string, files: string[]): Promise<EnvFileSummary[]> {
  const envFiles = files.filter((file) => {
    const name = path.basename(file);
    return name === ".env" || name.startsWith(".env.");
  });
  const summaries: EnvFileSummary[] = [];

  for (const envFile of envFiles) {
    const contents = (await readTextFile(path.join(root, envFile))) ?? "";
    summaries.push({
      path: envFile,
      keys: parseEnvKeys(contents)
    });
  }

  return summaries;
}

function parseEnvKeys(contents: string): string[] {
  const keys = new Set<string>();
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) keys.add(match[1]);
  }
  return Array.from(keys).sort();
}

function detectDatabase(
  dependencies: Record<string, string | undefined>,
  files: string[],
  envKeys: string[]
): DatabaseDiscovery {
  const indicators: string[] = [];
  let orm: DatabaseDiscovery["orm"];

  if (dependencies["@prisma/client"] || dependencies.prisma || files.includes("prisma/schema.prisma")) {
    indicators.push("Prisma dependency or schema detected");
    orm = "prisma";
  }
  if (dependencies["drizzle-orm"] || files.some((file) => file.startsWith("drizzle.config."))) {
    indicators.push("Drizzle dependency or config detected");
    orm = orm ?? "drizzle";
  }
  if (dependencies.pg || dependencies.postgres || dependencies["@neondatabase/serverless"]) {
    indicators.push("Postgres client dependency detected");
  }
  if (envKeys.some((key) => ["DATABASE_URL", "POSTGRES_URL", "PGHOST"].includes(key))) {
    indicators.push("Database environment variable detected");
  }

  const envKey = envKeys.find((key) => key === "DATABASE_URL") ?? "DATABASE_URL";

  return {
    needed: indicators.length > 0,
    envKey,
    indicators,
    orm: orm ?? (indicators.length > 0 ? "unknown" : undefined),
    migrations: detectMigrations(files, orm)
  };
}

function detectMigrations(files: string[], orm: DatabaseDiscovery["orm"]): MigrationDiscovery | undefined {
  if (orm === "prisma") {
    const hasMigrationFiles = files.some((file) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(file));
    return {
      tool: "prisma",
      command: "npx prisma migrate deploy",
      hasMigrationFiles
    };
  }

  if (orm === "drizzle") {
    const hasMigrationFiles = files.some((file) => file.startsWith("drizzle/") && file.endsWith(".sql"));
    return {
      tool: "drizzle",
      command: "npx drizzle-kit migrate",
      hasMigrationFiles
    };
  }

  return undefined;
}

async function detectMonorepo(root: string, packageJson: PackageJson): Promise<MonorepoDiscovery | undefined> {
  if (packageJson.workspaces) {
    return {
      kind: "npm-workspaces",
      workspaces: Array.isArray(packageJson.workspaces) ? packageJson.workspaces : packageJson.workspaces.packages ?? []
    };
  }

  if (await pathExists(path.join(root, "pnpm-workspace.yaml"))) {
    return { kind: "pnpm-workspaces", workspaces: [] };
  }

  if (await pathExists(path.join(root, "turbo.json"))) {
    return { kind: "turbo", workspaces: [] };
  }

  return undefined;
}

function warningsFor(packageJson: PackageJson, framework: Framework): string[] {
  const warnings: string[] = [];
  if (!packageJson.scripts?.build && framework !== "node") {
    warnings.push("No build script found; Vercel framework defaults may still work but verification will be weaker.");
  }
  if (framework === "unknown") {
    warnings.push("Could not identify a supported framework with high confidence.");
  }
  return warnings;
}

function detectUnsupported(
  root: string,
  files: string[],
  packageJson: PackageJson,
  framework: Framework
): ProjectDiscovery["unsupported"] {
  if (files.some((f) => f === "Dockerfile" || f === "docker-compose.yml")) {
    return { reason: "Project uses Docker. deploy-agent v1 supports Vercel-deployable JS/TS apps only." };
  }
  if (files.some((f) => f === "requirements.txt" || f === "pyproject.toml" || f === "Pipfile")) {
    return { reason: "Python projects are not supported in v1." };
  }
  if (files.some((f) => f === "go.mod" || f === "Cargo.toml")) {
    return { reason: "Go/Rust projects are not supported in v1." };
  }
  if (framework === "node") {
    return {
      reason:
        "Long-running Node servers (Express/Fastify without a serverless adapter) are not yet supported. Use Next.js, Vite, or Astro for v1."
    };
  }
  return undefined;
}
