import path from "node:path";
import { describe, expect, it } from "vitest";
import { discoverProject } from "../src/discovery.js";

const fixturesRoot = path.join(process.cwd(), "test", "fixtures");

function fixturePath(name: string): string {
  return path.join(fixturesRoot, name);
}

describe("discoverProject", () => {
  it("discovers a plain Next.js app with no database", async () => {
    const discovery = await discoverProject(fixturePath("next-basic"));
    expect(discovery).toMatchObject({
      packageName: "next-basic",
      framework: "nextjs",
      packageManager: "npm",
      installCommand: "npm install",
      buildCommand: "npm run build"
    });
    expect(discovery.database.needed).toBe(false);
    expect(discovery.unsupported).toBeUndefined();
  });

  it("detects Prisma + Postgres requirements", async () => {
    const discovery = await discoverProject(fixturePath("prisma-neon"));
    expect(discovery.database).toMatchObject({
      needed: true,
      envKey: "DATABASE_URL",
      orm: "prisma"
    });
    expect(discovery.database.migrations).toMatchObject({
      tool: "prisma",
      command: "npx prisma migrate deploy"
    });
  });

  it("flags the bundled Next/Prisma example as deployable", async () => {
    const root = path.join(process.cwd(), "examples", "next-prisma-demo");
    const discovery = await discoverProject(root);
    expect(discovery.framework).toBe("nextjs");
    expect(discovery.database.needed).toBe(true);
    expect(discovery.database.orm).toBe("prisma");
    expect(discovery.unsupported).toBeUndefined();
  });
});
