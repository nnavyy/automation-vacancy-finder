BEGIN;

CREATE TABLE IF NOT EXISTS "telegram_vacancy_deliveries" (
  "userId" TEXT NOT NULL,
  "hhId" TEXT NOT NULL,
  "fingerprint" TEXT,
  "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "telegram_vacancy_deliveries_pkey" PRIMARY KEY ("userId", "hhId"),
  CONSTRAINT "telegram_vacancy_deliveries_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "telegram_vacancy_deliveries_repost_idx"
  ON "telegram_vacancy_deliveries" ("userId", "fingerprint", "reservedAt");

CREATE OR REPLACE FUNCTION telegram_vacancy_fingerprint(
  listing_title TEXT,
  listing_company TEXT,
  listing_area TEXT,
  vacancy_content TEXT
) RETURNS TEXT
LANGUAGE SQL IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN parts[1] <> '' AND parts[2] <> '' THEN md5(array_to_json(ARRAY[
    parts[1], parts[2],
    CASE WHEN parts[4] ~ '(remote|удал[её]|дистанцион|work from home)' THEN NULL ELSE parts[3] END
  ])::text) END
  FROM (
    SELECT array_agg(
      translate(
        btrim(regexp_replace(translate(coalesce(part, ''), U&'\00A0\202F\2007', '   '), '[[:space:]]+', ' ', 'g')),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ',
        'abcdefghijklmnopqrstuvwxyzабвгдеёжзийклмнопрстуфхцчшщъыьэюя'
      ) ORDER BY position
    ) AS parts
    FROM unnest(ARRAY[listing_title, listing_company, listing_area, vacancy_content]) WITH ORDINALITY AS input(part, position)
  ) AS normalized
$$;

WITH historical_delivery AS (
  SELECT
    v."userId",
    CASE WHEN btrim(v."hhId") ~ '^[0-9]+$'
      THEN coalesce(nullif(ltrim(btrim(v."hhId"), '0'), ''), '0')
      ELSE btrim(v."hhId")
    END AS "hhId",
    v."title",
    v."company",
    v."area",
    concat_ws(' ', v."title", v."schedule", v."description", v."workFormat"::text, v."snippet"::text) AS vacancy_content,
    l."createdAt",
    l."id"
  FROM "application_logs" AS l
  JOIN "vacancies" AS v ON v."id" = l."vacancyId"
  WHERE l."action" IN ('notified', 'sent_to_telegram') AND btrim(v."hhId") <> ''
)
INSERT INTO "telegram_vacancy_deliveries" AS prior
  ("userId", "hhId", "fingerprint", "reservedAt", "sentAt")
SELECT DISTINCT ON ("userId", "hhId") "userId", "hhId",
  telegram_vacancy_fingerprint("title", "company", "area", vacancy_content), "createdAt", "createdAt"
FROM historical_delivery
ORDER BY "userId", "hhId", "createdAt" DESC, "id" DESC
ON CONFLICT ("userId", "hhId") DO UPDATE SET
  "fingerprint" = coalesce(EXCLUDED."fingerprint", prior."fingerprint"),
  "reservedAt" = greatest(EXCLUDED."reservedAt", prior."reservedAt"),
  "sentAt" = EXCLUDED."sentAt"
WHERE prior."sentAt" IS NULL OR prior."sentAt" < EXCLUDED."sentAt";

COMMIT;
