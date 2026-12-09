import { NextResponse } from "next/server";
import { buildDoc } from "@/lib/search";

export const dynamic = "force-dynamic";

/** Response document for cited ayat: `?ref=2:255` or `?ref=2:255-257`. */
export async function GET(req: Request) {
  const ref = new URL(req.url).searchParams.get("ref") ?? "";
  const m = /^(\d{1,3}):(\d{1,3})(?:[-–](\d{1,3}))?$/.exec(ref.trim());
  if (!m) return NextResponse.json({ error: "ref must look like 2:255 or 2:255-257" }, { status: 400 });
  const surah = Number(m[1]);
  const from = Number(m[2]);
  const to = Math.min(Number(m[3] ?? from), from + 30);
  const refs = Array.from({ length: to - from + 1 }, (_, i) => ({ surah, ayah: from + i }));
  const doc = await buildDoc(refs, ref);
  if (!doc) return NextResponse.json({ error: `no commentary for ${ref}` }, { status: 404 });
  return NextResponse.json(doc);
}
