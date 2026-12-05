// ============================================================
// wingkiiy Job AI — Cron: Collect & Analyze Vacancies (Multi-User Load-Balanced)
// ============================================================
// GET /api/cron/collect-vacancies
// Protected by Authorization: Bearer {CRON_SECRET}
// Prioritizes least-recently-synced users first (fair round-robin)
// and allocates balanced AI & time charge budgets per user.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import { runCollectionPipeline } from "@/lib/collectionPipeline";
import prisma from "@/lib/db";
import { purgePool } from "@/lib/vacancyPool";
import { isProfileConfigured } from "@/lib/ruleFilter";
import { safeEqual } from "@/lib/timingSafe";

export const maxDuration = 300;
const PROFILE_WORKERS = 2;

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization") || "";

  if (!cronSecret || !safeEqual(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  try {
    const cronDeadline = Date.now() + 250_000;
    const profiles = await prisma.searchPreference.findMany({
      where: { isActive: true },
      select: { userId: true, collectionStatus: true, targetRoles: true, searchKeywordsEn: true, searchKeywordsRu: true },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      distinct: ["userId"],
    });
    const activePrefs = profiles.filter(isProfileConfigured);

    if (activePrefs.length === 0) {
      return NextResponse.json(
        { success: false, error: "No active users with search preferences." },
        { status: 400 }
      );
    }

    // Fair Load Balancer: sort users so least-recently-synced profiles run first
    activePrefs.sort((a, b) => {
      const statusA = a.collectionStatus as { finishedAt?: string } | null;
      const statusB = b.collectionStatus as { finishedAt?: string } | null;
      const timeA = Date.parse(statusA?.finishedAt ?? "") || 0;
      const timeB = Date.parse(statusB?.finishedAt ?? "") || 0;
      return timeA - timeB || a.userId.localeCompare(b.userId);
    });

    const purged = await purgePool().catch((e) => {
      console.error("[Cron] purgePool failed:", e);
      return null;
    });

    // Allocate fair AI charge per user so no single user exhausts the shared LLM quota
    const aiChargePerUser = Math.max(1, Math.min(20, Math.floor(80 / activePrefs.length)));

    const results: Record<string, unknown> = { pool: purged, aiChargePerUser };
    let next = 0;
    let completed = 0;
    let failed = 0;
    const workerCount = Math.min(PROFILE_WORKERS, activePrefs.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (next < activePrefs.length) {
        const remaining = cronDeadline - Date.now() - 4_000;
        if (remaining < 20_000) return;
        const rounds = Math.ceil((activePrefs.length - next) / workerCount);
        const maxDurationMs = Math.min(70_000, remaining, Math.max(20_000, Math.floor(remaining / rounds)));
        const { userId } = activePrefs[next++];
        try {
          const result = await runCollectionPipeline(userId, { maxDurationMs, maxAiCalls: aiChargePerUser, concurrency: 2 });
          results[userId] = result;
          if (result.success) completed++;
          else failed++;
        } catch (error) {
          console.error("[Cron] Collection failed for one profile", error instanceof Error ? error.name : "UnknownError");
          results[userId] = { success: false, error: "Profile collection failed" };
          failed++;
        }
      }
    }));
    const deferred = activePrefs.length - next;
    console.info("[Cron] Vacancy collection", { eligible: activePrefs.length, completed, failed, deferred });
    return NextResponse.json({ success: true, users: activePrefs.length, completed, failed, deferred, results });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[Cron] Error:", err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
