import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { notifyVacancyManually } from "@/lib/vacancyTelegramDelivery";
import type { AIAnalysisResult, NormalizedVacancy, HHSalary, RedFlag } from "@/types";
import { buildRuleBasedResult } from "@/lib/aiAnalyzer";
import { getApiUser, getOwnedVacancy } from "@/lib/auth-helpers";

function toNormalizedVacancy(v: NonNullable<Awaited<ReturnType<typeof getOwnedVacancy>>>): NormalizedVacancy {
  return {
    hhId: v.hhId,
    title: v.title,
    company: v.company ?? undefined,
    area: v.area ?? undefined,
    salary: (v.salary as HHSalary) ?? undefined,
    url: v.url ?? undefined,
    applyUrl: v.applyUrl ?? undefined,
    apiUrl: v.apiUrl ?? undefined,
    experience: v.experience ?? undefined,
    employment: v.employment ?? undefined,
    schedule: v.schedule ?? undefined,
    workFormat: (v.workFormat as NormalizedVacancy["workFormat"]) ?? undefined,
    snippet: (v.snippet as NormalizedVacancy["snippet"]) ?? undefined,
    description: v.description ?? undefined,
    descriptionHash: v.descriptionHash ?? undefined,
    sourceKeyword: v.sourceKeyword ?? undefined,
  };
}

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getApiUser();
    if (!user) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;

    const dbVacancy = await getOwnedVacancy(id, user.id);
    if (!dbVacancy) {
      return NextResponse.json({ success: false, error: "Vacancy not found" }, { status: 404 });
    }

    const vacancy = toNormalizedVacancy(dbVacancy);
    const a = dbVacancy.analysis;
    
    let aiAnalysis: AIAnalysisResult;

    if (a && a.summary !== "Generated on demand") {
      aiAnalysis = {
        match_score: a.matchScore,
        confidence: a.confidence ?? 100,
        recommendation: (a.recommendation as "apply" | "maybe" | "skip"),
        match_reasons: (a.matchReasons as string[]) ?? [],
        missing_requirements: (a.missingRequirements as string[]) ?? [],
        red_flags: readRedFlags(a.redFlags),
        best_language: (a.bestLanguage as "english" | "russian"),
        cover_letter: a.coverLetter ?? "",
        summary: a.summary ?? "",
        questions_to_recruiter: [],
      };
    } else {
      // Use rule-based fallback if no analysis exists
      aiAnalysis = buildRuleBasedResult(vacancy);
      
      // If we have a cover letter, preserve it
      if (a?.coverLetter) {
        aiAnalysis.cover_letter = a.coverLetter;
      }
    }

    // Resolve user's linked Telegram chat in multi-user mode
    const link = await prisma.telegramLink.findFirst({
      where: { userId: user.id, isActive: true, telegramChatId: { not: null } },
      orderBy: [{ linkedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
    });
    const chatId = link?.telegramChatId;
    if (!chatId) {
      return NextResponse.json(
        {
          success: false,
          error: "No Telegram account connected. Please connect your Telegram in Settings first.",
        },
        { status: 400 }
      );
    }

    const outcome = await notifyVacancyManually({
      userId: user.id,
      vacancyId: id,
      vacancy,
      analysis: aiAnalysis,
      chatId,
      language: link.language || "en",
      notes: "Manually sent to Telegram via Dashboard",
    });

    if (outcome === "duplicate") return NextResponse.json({ success: true, alreadyDelivered: true });
    if (outcome === "sent") return NextResponse.json({ success: true });
    if (outcome === "skipped") {
      return NextResponse.json({ success: false, error: "Telegram delivery is currently unavailable for this vacancy" }, { status: 409 });
    }
    return NextResponse.json({ success: false, error: "Telegram API failed to send" }, { status: 500 });
  } catch (err) {
    console.error("[POST /api/vacancies/[id]/send-telegram]", err);
    return NextResponse.json(
      { success: false, error: "Failed to send to Telegram" },
      { status: 500 }
    );
  }
}

function readRedFlags(input: unknown): RedFlag[] {
  if (!Array.isArray(input)) return [];
  return input.filter((flag: unknown): flag is RedFlag => {
    if (typeof flag !== "object" || flag === null) return false;
    return "trigger_text" in flag && typeof flag.trigger_text === "string"
      && "reason" in flag && typeof flag.reason === "string"
      && "severity" in flag && (flag.severity === "low" || flag.severity === "medium" || flag.severity === "high");
  });
}
