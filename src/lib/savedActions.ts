import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/db";

export const savedPageSize = 20;
export const savedId = /^[a-zA-Z0-9_-]{1,48}$/;
export const receiptId = /^[a-f0-9]{32}$/;

// One atomic PostgreSQL statement per gesture. Keep the original sort timestamp
// in the removal log so Undo restores the exact positions, including other pages.
export async function removeSaved(userId: string, ids: string[]) {
  if (!ids.length || ids.length > savedPageSize || !ids.every(id => savedId.test(id))) {
    throw new Error("Invalid saved selection");
  }
  const receipt = randomBytes(16).toString("hex");
  const changed = await prisma.$queryRaw<{ id: string }[]>`
    WITH chosen AS (
      SELECT id, "updatedAt" FROM vacancies
      WHERE "userId" = ${userId} AND status = 'saved' AND id IN (${Prisma.join(ids)})
      ORDER BY id FOR UPDATE
    ), removed AS (
      UPDATE vacancies AS v SET status = 'new', "updatedAt" = now() AT TIME ZONE 'UTC'
      FROM chosen WHERE v.id = chosen.id
      RETURNING v.id, chosen."updatedAt" AS previous, v."updatedAt"
    )
    INSERT INTO application_logs (id, "vacancyId", action, notes, "createdAt")
    SELECT ${receipt} || ':' || id, id, 'unsave', previous::text, "updatedAt" FROM removed
    RETURNING "vacancyId" AS id
  `;
  return { ids: changed.map(row => row.id), receipt: changed.length ? receipt : null };
}

export async function undoSaved(userId: string, receipt: string) {
  if (!receiptId.test(receipt)) throw new Error("Invalid saved receipt");
  // The owner, status and timestamp must still match the removal. In particular
  // an old Undo cannot resurrect a role after a later remove, skip or apply.
  const changed = await prisma.$queryRaw<{ id: string }[]>`
    WITH restored AS (
      UPDATE vacancies AS v SET status = 'saved', "updatedAt" = log.notes::timestamp
      FROM application_logs AS log
      WHERE log.id = ${receipt} || ':' || v.id AND log."vacancyId" = v.id
        AND log.action = 'unsave' AND v."userId" = ${userId}
        AND v.status = 'new' AND v."updatedAt" = log."createdAt"
      RETURNING v.id
    )
    INSERT INTO application_logs (id, "vacancyId", action, notes, "createdAt")
    SELECT ${receipt} || ':undo:' || id, id, 'restore', 'Restored to Saved', now() AT TIME ZONE 'UTC' FROM restored
    RETURNING "vacancyId" AS id
  `;
  return { ids: changed.map(row => row.id), receipt: null };
}
