import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { runSnapshotCron } from "@/lib/services/cron";

// Give the sweep room to run; the job also self-limits via its own time budget.
export const maxDuration = 60;

function extractCronSecret(request: Request): string | null {
  const fromHeader = request.headers.get("x-cron-key");
  const auth = request.headers.get("authorization");
  const fromAuth =
    auth && auth.toLowerCase().startsWith("bearer ")
      ? auth.slice("bearer ".length)
      : null;
  return fromHeader || fromAuth;
}

async function handle(request: Request) {
  // Require CRON_SECRET in production
  if (process.env.NODE_ENV === "production") {
    if (!env.CRON_SECRET) {
      return NextResponse.json(
        { message: "Cron endpoint disabled in production" },
        { status: 403 },
      );
    }
    const secret = extractCronSecret(request);
    if (secret !== env.CRON_SECRET) {
      return NextResponse.json(
        { message: "Unauthorized. Provide X-Cron-Key header or Authorization Bearer token." },
        { status: 401 },
      );
    }
  } else if (env.CRON_SECRET) {
    // In development, still check if CRON_SECRET is set
    const secret = extractCronSecret(request);
    if (secret && secret !== env.CRON_SECRET) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }
  }

  try {
    const data = await runSnapshotCron();
    return NextResponse.json({
      ok: true,
      data,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "执行快照任务失败";
    console.error("Cron snapshot error:", error);
    return NextResponse.json({
      ok: false,
      message: errorMessage,
      timestamp: new Date().toISOString(),
    }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return handle(request);
}

// Support Vercel Cron (GET by default)
export async function GET(request: Request) {
  return handle(request);
}
