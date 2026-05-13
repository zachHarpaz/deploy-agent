import { describe, expect, it } from "vitest";
import path from "node:path";
import { dispatchTool, type ToolContext } from "../src/tools.js";
import { SecretStore } from "../src/secrets.js";
import type { ShellResult, ShellRunOptions, ShellRunner } from "../src/types.js";
import { discoverProject } from "../src/discovery.js";

interface RecordedCall {
  command: string;
  args: string[];
  options?: ShellRunOptions;
}

function makeRunner(responses: Record<string, ShellResult>): { runner: ShellRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: ShellRunner = async (command, args, options) => {
    calls.push({ command, args, options });
    const key = [command, ...args].join(" ");
    if (responses[key]) return responses[key];
    // Try prefix match for flexibility.
    const prefix = Object.keys(responses).find((k) => key.startsWith(k));
    if (prefix) return responses[prefix];
    return { command: key, exitCode: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

async function makeContext(): Promise<ToolContext> {
  const root = path.join(process.cwd(), "test", "fixtures", "next-basic");
  const discovery = await discoverProject(root);
  const { runner } = makeRunner({});
  return {
    root,
    discovery,
    vercelRun: runner,
    neonRun: runner,
    secrets: new SecretStore(),
    autoApprove: true
  };
}

describe("tool dispatch", () => {
  it("get_discovery returns project discovery", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool("get_discovery", {}, ctx);
    expect(result.ok).toBe(true);
    expect((result.data as { discovery: { framework: string } }).discovery.framework).toBe("nextjs");
  });

  it("read_file rejects absolute paths", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool("read_file", { path: "/etc/passwd" }, ctx);
    expect(result.ok).toBe(false);
  });

  it("read_file reads a project file", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool("read_file", { path: "package.json" }, ctx);
    expect(result.ok).toBe(true);
    expect((result.data as { content: string }).content).toContain("next-basic");
  });

  it("vercel_whoami parses a logged-in response", async () => {
    const ctx = await makeContext();
    const { runner } = makeRunner({
      "vercel whoami": { command: "vercel whoami", exitCode: 0, stdout: "vibecoder\n", stderr: "" }
    });
    ctx.vercelRun = runner;
    const result = await dispatchTool("vercel_whoami", {}, ctx);
    expect(result.ok).toBe(true);
    expect((result.data as { user: string }).user).toBe("vibecoder");
  });

  it("vercel_whoami reports not logged in", async () => {
    const ctx = await makeContext();
    const { runner } = makeRunner({
      "vercel whoami": { command: "vercel whoami", exitCode: 1, stdout: "", stderr: "Not logged in" }
    });
    ctx.vercelRun = runner;
    const result = await dispatchTool("vercel_whoami", {}, ctx);
    expect(result.ok).toBe(false);
  });

  it("neon_connection_string stores secret and returns secretRef", async () => {
    const ctx = await makeContext();
    const { runner } = makeRunner({
      "neonctl connection-string main --project-id orange-lab-123 --database-name app --pooled": {
        command: "neonctl connection-string",
        exitCode: 0,
        stdout: "postgres://user:pass@host/app?sslmode=require",
        stderr: ""
      }
    });
    ctx.neonRun = runner;
    const result = await dispatchTool(
      "neon_connection_string",
      { projectId: "orange-lab-123", databaseName: "app", branch: "main", pooled: true },
      ctx
    );
    expect(result.ok).toBe(true);
    const ref = (result.data as { secretRef: string }).secretRef;
    expect(ref).toBe("secret:DATABASE_URL");
    expect(ctx.secrets.get(ref)?.value).toContain("postgres://");
  });

  it("vercel_set_env uses secretRef values and removes then adds", async () => {
    const ctx = await makeContext();
    ctx.secrets.put("DATABASE_URL", "postgres://u:p@h/d", "neon:test");
    const { runner, calls } = makeRunner({
      "vercel env rm DATABASE_URL preview --yes": { command: "", exitCode: 1, stdout: "", stderr: "not found" },
      "vercel env add DATABASE_URL preview": { command: "", exitCode: 0, stdout: "added", stderr: "" }
    });
    ctx.vercelRun = runner;
    const result = await dispatchTool(
      "vercel_set_env",
      { key: "DATABASE_URL", target: "preview", secretRef: "secret:DATABASE_URL" },
      ctx
    );
    expect(result.ok).toBe(true);
    const addCall = calls.find((c) => c.args[0] === "env" && c.args[1] === "add");
    expect(addCall?.options?.input).toBe("postgres://u:p@h/d\n");
  });

  it("vercel_set_env rejects missing secretRef", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool(
      "vercel_set_env",
      { key: "DATABASE_URL", target: "preview", secretRef: "secret:missing" },
      ctx
    );
    expect(result.ok).toBe(false);
  });

  it("finish records the final report on the context", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool(
      "finish",
      {
        success: true,
        summary: "Deployed preview.",
        previewUrl: "https://app.vercel.app",
        envVars: ["DATABASE_URL"],
        warnings: []
      },
      ctx
    );
    expect(result.ok).toBe(true);
    expect(ctx.finalReport?.success).toBe(true);
    expect(ctx.finalReport?.urls.preview).toBe("https://app.vercel.app");
  });

  it("read_env_files stores values as secretRefs without leaking raw values", async () => {
    const ctx = await makeContext();
    // Write a temporary env file.
    const envPath = path.join(ctx.root, ".env.local");
    const { writeFile, rm } = await import("node:fs/promises");
    await writeFile(envPath, "TEST_SECRET=hunter2\nOTHER=plain\n");
    try {
      const result = await dispatchTool("read_env_files", {}, ctx);
      expect(result.ok).toBe(true);
      const entries = (result.data as { envFiles: Array<{ keys: string[]; secretRefs: Record<string, string> }> }).envFiles;
      const match = entries.find((e) => e.keys.includes("TEST_SECRET"));
      expect(match?.secretRefs.TEST_SECRET).toBe("secret:TEST_SECRET");
      expect(JSON.stringify(result)).not.toContain("hunter2");
      expect(ctx.secrets.get("secret:TEST_SECRET")?.value).toBe("hunter2");
    } finally {
      await rm(envPath).catch(() => {});
    }
  });

  it("smoke_test classifies 200 as ok and 401 as protected", async () => {
    const ctx = await makeContext();
    const responses: Record<string, ShellResult> = {
      "vercel curl -si https://example.vercel.app/api/health": {
        command: "",
        exitCode: 0,
        stdout: 'HTTP/2 200 \r\ncontent-type: application/json\r\n\r\n{"ok":true}',
        stderr: ""
      },
      "vercel curl -si https://example.vercel.app/api/todos": {
        command: "",
        exitCode: 0,
        stdout: "HTTP/2 401 \r\ncontent-type: text/html\r\n\r\n<html>Authentication Required</html>",
        stderr: ""
      }
    };
    const { runner } = makeRunner(responses);
    ctx.vercelRun = runner;
    const result = await dispatchTool(
      "smoke_test",
      { url: "https://example.vercel.app", paths: ["/api/health", "/api/todos"] },
      ctx
    );
    expect(result.ok).toBe(true);
    const results = (result.data as { results: Array<{ path: string; status: number; classification: string }> }).results;
    expect(results[0]).toMatchObject({ path: "/api/health", status: 200, classification: "ok" });
    expect(results[1]).toMatchObject({ path: "/api/todos", status: 401, classification: "protected" });
  });

  it("unknown tool returns ok:false", async () => {
    const ctx = await makeContext();
    const result = await dispatchTool("does_not_exist", {}, ctx);
    expect(result.ok).toBe(false);
  });
});
