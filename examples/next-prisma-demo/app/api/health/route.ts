import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "next-prisma-demo",
    timestamp: new Date().toISOString()
  });
}
