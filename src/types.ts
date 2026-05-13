export type PackageManager = "npm" | "pnpm" | "yarn" | "bun" | "unknown";

export type Framework =
  | "nextjs"
  | "vite"
  | "astro"
  | "sveltekit"
  | "remix"
  | "node"
  | "unknown";

export interface ProjectDiscovery {
  root: string;
  packageManager: PackageManager;
  packageName: string;
  framework: Framework;
  installCommand: string;
  buildCommand?: string;
  devCommand?: string;
  outputDirectory?: string;
  envFiles: EnvFileSummary[];
  envKeys: string[];
  database: DatabaseDiscovery;
  monorepo?: MonorepoDiscovery;
  warnings: string[];
  unsupported?: { reason: string };
}

export interface EnvFileSummary {
  path: string;
  keys: string[];
}

export interface DatabaseDiscovery {
  needed: boolean;
  envKey: string;
  indicators: string[];
  orm?: "prisma" | "drizzle" | "unknown";
  migrations?: MigrationDiscovery;
}

export interface MigrationDiscovery {
  tool: "prisma" | "drizzle";
  command: string;
  hasMigrationFiles: boolean;
}

export interface MonorepoDiscovery {
  kind: "npm-workspaces" | "pnpm-workspaces" | "turbo" | "unknown";
  workspaces: string[];
}

export interface ShellResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ShellRunner {
  (command: string, args: string[], opts?: ShellRunOptions): Promise<ShellResult>;
}

export interface ShellRunOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string>;
  inheritStdio?: boolean;
  timeoutMs?: number;
}

export interface ToolResult {
  ok: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface DeploymentUrls {
  preview?: string;
  production?: string;
  inspector?: string;
  dashboard?: string;
}

export interface FinishReport {
  success: boolean;
  summary: string;
  urls: DeploymentUrls;
  envVars: string[];
  secretRefs: string[];
  neonProjectId?: string;
  neonDatabaseName?: string;
  warnings: string[];
}
