import { NextResponse } from "next/server";
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export async function GET() {
  const todos = await prisma.todo.findMany({
    orderBy: {
      createdAt: "desc"
    },
    take: 20
  });

  return NextResponse.json({ todos });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { title?: string };
  const title = body.title?.trim() || "DeployAgent test todo";
  const todo = await prisma.todo.create({
    data: {
      title
    }
  });

  return NextResponse.json({ todo }, { status: 201 });
}
