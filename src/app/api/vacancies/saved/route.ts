import { NextRequest, NextResponse } from "next/server";
import { getApiUser } from "@/lib/auth-helpers";
import { receiptId, removeSaved, savedId, savedPageSize, undoSaved } from "@/lib/savedActions";

export async function POST(req: NextRequest) {
  const user = await getApiUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => null);
  try {
    if (body?.action === "remove" && Array.isArray(body.ids) && body.ids.length > 0 &&
      body.ids.length <= savedPageSize && body.ids.every((id: unknown) => typeof id === "string" && savedId.test(id))) {
      return NextResponse.json(await removeSaved(user.id, [...new Set<string>(body.ids)]));
    }
    if (body?.action === "undo" && typeof body.receipt === "string" && receiptId.test(body.receipt)) {
      return NextResponse.json(await undoSaved(user.id, body.receipt));
    }
    return NextResponse.json({ error: "Invalid saved selection" }, { status: 400 });
  } catch {
    return NextResponse.json({ error: "Could not update Saved" }, { status: 500 });
  }
}
