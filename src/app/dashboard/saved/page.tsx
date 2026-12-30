import prisma from "@/lib/db";
import { requireUser } from "@/lib/auth-helpers";
import { savedPageSize } from "@/lib/savedActions";
import SavedList from "./SavedList";

export default async function SavedPage({ searchParams }: {
  searchParams: Promise<{ page?: string }>;
}) {
  const user = await requireUser();
  const requested = Number((await searchParams).page);
  const where = {
    userId: user.id, status: "saved",
    NOT: { hhId: { startsWith: "manual-" } }, url: { startsWith: "http" },
  };
  const total = await prisma.vacancy.count({ where });
  const pages = Math.max(1, Math.ceil(total / savedPageSize));
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, pages) : 1;
  const vacancies = total ? await prisma.vacancy.findMany({
    where, skip: (page - 1) * savedPageSize, take: savedPageSize,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: {
      id: true, hhId: true, title: true, company: true, area: true,
      salary: true, url: true, rawData: true, createdAt: true,
      analysis: { select: { matchScore: true, recommendation: true, redFlags: true } },
    },
  }) : [];
  const items = vacancies.map(v => {
    const { rawData, analysis, salary } = v;
    const published = rawData && typeof rawData === "object" && "published_at" in rawData &&
      typeof rawData.published_at === "string" ? Date.parse(rawData.published_at) : NaN;
    const pay = salary && typeof salary === "object" && !Array.isArray(salary) ? salary : {};
    return {
      id: v.id, title: v.title, company: v.company, area: v.area,
      date: Number.isFinite(published) ? published : v.createdAt.getTime(),
      from: typeof pay.from === "number" ? pay.from : null,
      to: typeof pay.to === "number" ? pay.to : null,
      currency: typeof pay.currency === "string" ? pay.currency : "RUR",
      url: /^\d+$/.test(v.hhId) ? `https://hh.ru/vacancy/${v.hhId}` : v.url && /^https?:\/\//i.test(v.url) ? v.url : null,
      score: analysis?.matchScore ?? null, recommendation: analysis?.recommendation ?? null,
      flags: Array.isArray(analysis?.redFlags) ? analysis.redFlags.length : 0,
    };
  });
  return <SavedList items={items} total={total} page={page} pages={pages} />;
}
