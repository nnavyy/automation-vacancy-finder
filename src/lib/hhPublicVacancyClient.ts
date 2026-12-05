// ============================================================
// Nanda AI Job Assistant — HH Vacancy Client (RSS-based)
// ============================================================
// Fetches vacancies from hh.ru via the public RSS feed endpoint
// (no API token or dev account required).
//
// RSS endpoint: https://hh.ru/search/vacancy/rss?text=...
//
// Handles pagination, rate limiting, normalization,
// and deduplication by hhId.
// ============================================================

import axios from "axios";
import { createHash } from "crypto";
import type {
  NormalizedVacancy,
  SearchPreferenceData,
  HHSalary,
} from "@/types";

// ── Constants ─────────────────────────────────────────────────

const HH_RSS_BASE = "https://hh.ru/search/vacancy/rss";

/** Browser-like User-Agent to avoid DDoS-Guard blocks */
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Max RSS pages to fetch per query (RSS returns ~20 items per page) */
const MAX_PAGES_PER_QUERY = 3;

/** Max vacancies the system will store per user at any one time */
export const MAX_VACANCIES_PER_USER = 200;

// ── Utility Helpers ───────────────────────────────────────────

/**
 * Sleeps for the given number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitWithinDeadline(ms: number, deadline: number): Promise<boolean> {
  if (Date.now() + ms >= deadline) return false;
  await sleep(ms);
  return Date.now() < deadline;
}

/**
 * Strips HTML tags from a string and normalises whitespace.
 */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Computes an MD5 hash for content deduplication / change detection.
 */
function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

// ── RSS XML Parser ────────────────────────────────────────────

interface RSSItem {
  title: string;
  link: string;
  pubDate: string;
  description: string;
}

/**
 * Parses RSS XML string into an array of RSSItem objects.
 * Uses simple regex parsing (no XML library dependency needed).
 */
function parseRSSItems(xml: string): RSSItem[] {
  const items: RSSItem[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];

    const title = (itemXml.match(/<title>(.*?)<\/title>/) || [])[1] || "";
    const link = (itemXml.match(/<link>(.*?)<\/link>/) || [])[1] || "";
    const pubDate = (itemXml.match(/<pubDate>(.*?)<\/pubDate>/) || [])[1] || "";

    // Description is in CDATA
    const descMatch = itemXml.match(
      /<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/
    );
    const description = descMatch ? descMatch[1] : "";

    if (title && link) {
      items.push({ title, link, pubDate, description });
    }
  }

  return items;
}

/**
 * Extracts structured data from the RSS description HTML.
 *
 * The description typically contains:
 *   <p>Вакансия компании: CompanyName</p>
 *   <p>Создана: 14.05.2026</p>
 *   <p>Регион: Москва</p>
 *   <p>Предполагаемый уровень месячного дохода: от X до Y $</p>
 */
function parseRSSDescription(desc: string): {
  company?: string;
  area?: string;
  salary?: HHSalary;
} {
  const result: { company?: string; area?: string; salary?: HHSalary } = {};

  // Extract company
  const companyMatch = desc.match(/Вакансия компании:\s*(.*?)(?:<\/p>|$)/i);
  if (companyMatch) {
    result.company = stripHtml(companyMatch[1]).trim();
  }

  // Extract area/region
  const regionMatch = desc.match(/Регион:\s*(.*?)(?:<\/p>|$)/i);
  if (regionMatch) {
    result.area = stripHtml(regionMatch[1]).trim();
  }

  // Extract salary
  const salaryMatch = desc.match(
    /(?:месячного дохода|дохода):\s*(.*?)(?:<\/p>|$)/i
  );
  if (salaryMatch) {
    const salaryStr = stripHtml(salaryMatch[1]).trim();
    result.salary = parseSalaryString(salaryStr);
  }

  return result;
}

/**
 * Parses a salary string like "от 50 000 до 80 000 руб." into HHSalary.
 */
function parseSalaryString(str: string): HHSalary | undefined {
  if (!str || str === "не указан") return undefined;

  const salary: HHSalary = {};

  // Detect currency
  if (str.includes("$") || str.toLowerCase().includes("usd")) {
    salary.currency = "USD";
  } else if (str.includes("€") || str.toLowerCase().includes("eur")) {
    salary.currency = "EUR";
  } else {
    salary.currency = "RUR";
  }

  // Remove spaces in numbers (e.g., "50 000" → "50000")
  const cleaned = str.replace(/\s/g, "");

  // Extract "от X" (from)
  const fromMatch = cleaned.match(/от(\d+)/i);
  if (fromMatch) {
    salary.from = parseInt(fromMatch[1], 10);
  }

  // Extract "до X" (to)
  const toMatch = cleaned.match(/до(\d+)/i);
  if (toMatch) {
    salary.to = parseInt(toMatch[1], 10);
  }

  // If neither from nor to, try to find any number
  if (!salary.from && !salary.to) {
    const numMatch = cleaned.match(/(\d+)/);
    if (numMatch) {
      salary.from = parseInt(numMatch[1], 10);
    }
  }

  if (!salary.from && !salary.to) return undefined;

  return salary;
}

/**
 * Extracts the HH vacancy ID from a URL like "https://hh.ru/vacancy/132430381"
 */
function extractVacancyId(url: string): string {
  const match = url.match(/vacancy\/(\d+)/);
  return match ? match[1] : url;
}

// ── RSS Fetching ──────────────────────────────────────────────

/**
 * Fetches one page of vacancy results from the HH RSS feed.
 *
 * @param query - Search query string
 * @param pref  - Active search preferences
 * @param page  - Page number (0-indexed)
 * @returns Parsed RSS items, or null when the page could not be refreshed.
 */
async function fetchRSSPage(
  query: string,
  pref: SearchPreferenceData,
  page: number,
  deadline: number,
): Promise<RSSItem[] | null> {
  const params: Record<string, string | number> = {
    text: query,
    page,
  };

  // Add area filter (defaults to nationwide 113)
  params.area = (pref as any).area ? Number((pref as any).area) : 113;

  // Note: We do NOT force strict params.schedule or single params.experience here,
  // because HH.ru's RSS search would prematurely exclude hybrid/flexible jobs or vacancies
  // with alternate experience tiers that match the candidate. The pipeline filters and
  // evaluates work format and experience accurately with full AI & rule heuristics.

  const MAX_RETRIES = 2;
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const timeout = Math.floor(Math.min(15_000, deadline - Date.now()));
    if (timeout <= 0) return null;
    try {
      const response = await axios.get(HH_RSS_BASE, {
        params,
        headers: { "User-Agent": USER_AGENT },
        timeout,
        signal: AbortSignal.timeout(timeout),
        validateStatus: () => true,
      });

      if (response.status === 200) {
        const body = String(response.data);
        return /<rss(?:\s|>)/i.test(body) ? parseRSSItems(body) : null;
      }

      // Rate-limited or server error — backoff and retry
      if (response.status === 429 || response.status === 503) {
        const backoffMs = 1500 * Math.pow(2, attempt) + Math.random() * 500;
        console.warn(
          `[HH RSS] ${response.status} on query "${query}" page ${page} — backoff ${Math.round(backoffMs)}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`
        );
        if (attempt === MAX_RETRIES || !(await waitWithinDeadline(backoffMs, deadline))) return null;
        continue;
      }

      console.warn(
        `[HH RSS] Non-200 status ${response.status} for query "${query}" page ${page}`
      );
      return null;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) {
        if (!(await waitWithinDeadline(800 * (attempt + 1), deadline))) return null;
      }
    }
  }

  console.error(
    `[HH RSS] Error fetching query "${query}" page ${page} after ${MAX_RETRIES + 1} attempts:`,
    lastError instanceof Error ? lastError.message : lastError
  );
  return null;
}

// ── Normalize ─────────────────────────────────────────────────

/**
 * Fetches the vacancy page HTML and extracts the JSON-LD description.
 * This provides the full job requirements which the RSS feed lacks.
 */
export async function fetchVacancyJsonLd(url: string, deadline = Infinity): Promise<string | null> {
  const timeout = Math.floor(Math.min(4_000, deadline - Date.now()));
  if (timeout <= 0) return null;
  try {
    const response = await axios.get(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "text/html",
      },
      timeout,
      signal: AbortSignal.timeout(timeout),
      validateStatus: () => true,
    });

    if (response.status === 200) {
      const html = String(response.data);
      const jsonLdMatch = html.match(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i
      );

      if (jsonLdMatch) {
        try {
          const data = JSON.parse(jsonLdMatch[1]);
          if (data.description) {
            return stripHtml(data.description);
          }
        } catch {
          // Ignore parse errors
        }
      }
    }
  } catch {
    // Ignore network errors
  }
  return null;
}

/**
 * Converts an RSS item into the NormalizedVacancy format used by the pipeline.
 */
function normalizeRSSItem(
  item: RSSItem,
  sourceKeyword: string
): NormalizedVacancy {
  const hhId = extractVacancyId(item.link);
  const parsed = parseRSSDescription(item.description);
  const descriptionText = stripHtml(item.description);

  return {
    hhId,
    title: stripHtml(item.title),
    company: parsed.company,
    area: parsed.area,
    salary: parsed.salary,
    url: item.link,
    applyUrl: item.link,
    apiUrl: `https://api.hh.ru/vacancies/${hhId}`,
    description: descriptionText,
    descriptionHash: md5(descriptionText),
    sourceKeyword,
    snippet: {
      requirement: descriptionText,
    },
  };
}

// ── Main Collection Function ──────────────────────────────────

/**
 * Collects and deduplicates pages for one cache key. A partial refresh can
 * populate the cache while leaving the marker stale for a later run.
 */
export async function collectVacanciesForQuery(
  pref: SearchPreferenceData,
  query: string,
  deadline: number,
): Promise<{ vacancies: NormalizedVacancy[]; completed: boolean }> {
  const vacancies = new Map<string, NormalizedVacancy>();
  for (let page = 0; page < MAX_PAGES_PER_QUERY; page++) {
    const items = await fetchRSSPage(query, pref, page, deadline);
    if (!items) return { vacancies: [...vacancies.values()], completed: false };
    for (const item of items) {
      const hhId = extractVacancyId(item.link);
      if (!vacancies.has(hhId)) vacancies.set(hhId, normalizeRSSItem(item, query));
    }

    // Short pages end pagination. A full last page completes the bounded scan.
    if (items.length < 15 || page + 1 === MAX_PAGES_PER_QUERY) break;
    if (!(await waitWithinDeadline(150, deadline))) return { vacancies: [...vacancies.values()], completed: false };
  }
  return { vacancies: [...vacancies.values()], completed: true };
}

// ── Vacancy Validity Probe ────────────────────────────────────

/**
 * Checks whether a vacancy is still open on HH.ru by sending a lightweight
 * HEAD request. Returns false if the vacancy returns 404 (deleted/closed).
 *
 * Used by the notify-pending cron to mark stale vacancies as "closed".
 *
 * @param hhId - The HH.ru vacancy ID (numeric string)
 * @returns true if still open, false if 404 or unreachable
 */
export async function checkVacancyStillOpen(hhId: string): Promise<boolean> {
  const numericId = hhId.replace(/\D/g, "");
  if (!numericId) return true; // Cannot determine — assume open

  const url = `https://hh.ru/vacancy/${numericId}`;
  try {
    const response = await axios.head(url, {
      headers: { "User-Agent": USER_AGENT },
      timeout: 6000,
      validateStatus: () => true,
      maxRedirects: 3,
    });

    if (response.status === 404 || response.status === 410) {
      console.log(`[HH Validity] Vacancy ${hhId} returned ${response.status} — marking closed`);
      return false;
    }

    // Bot challenges, rate limits and upstream outages are not proof of closure.
    return true;
  } catch {
    // Network error — assume open to avoid false positives
    return true;
  }
}
