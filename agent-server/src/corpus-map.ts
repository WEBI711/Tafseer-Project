import { query } from "../../app/src/lib/db";

/**
 * A one-line-per-surah map of the corpus for the system prompt: name, juz,
 * the start of the author's subject note, and the first section headings.
 * It lets the agent go straight to the right surah and suggest related ones.
 */
export async function loadCorpusMap(): Promise<string> {
  const surahs = await query<{ number: number; name_en: string; juz: number[] }>(
    `SELECT p.surah_number AS number, min(p.name_en) AS name_en, array_agg(DISTINCT j.number ORDER BY j.number) AS juz
     FROM part p JOIN juz j ON j.id = p.juz_id GROUP BY p.surah_number ORDER BY p.surah_number`,
  );
  const subjects = await query<{ number: number; text: string }>(
    `SELECT DISTINCT ON (p.surah_number) p.surah_number AS number, coalesce(f.text, f.items->0->>'text') AS text
     FROM front_matter_unit f JOIN part p ON p.id = f.part_id
     WHERE f.label ~* '^(theme|subject|topics)' ORDER BY p.surah_number, f.ord`,
  );
  const sections = await query<{ number: number; title: string }>(
    `SELECT p.surah_number AS number, s.title FROM section s JOIN part p ON p.id = s.part_id
     WHERE s.title IS NOT NULL AND s.title NOT LIKE 'SURAH %'
     ORDER BY p.surah_number, s.from_ayah NULLS LAST, s.ord`,
  );
  const subjectOf = new Map(subjects.map((s) => [s.number, s.text]));
  const sectionsOf = new Map<number, string[]>();
  for (const s of sections) sectionsOf.set(s.number, [...(sectionsOf.get(s.number) ?? []), s.title]);

  return surahs.map((s) => {
    const juz = s.juz.length > 1 ? `juz ${s.juz[0]}-${s.juz[s.juz.length - 1]}` : `juz ${s.juz[0]}`;
    const subject = subjectOf.get(s.number) ? ` Subject: ${clip(oneLine(subjectOf.get(s.number)!), 120)}` : "";
    const heads = (sectionsOf.get(s.number) ?? []).map((t) => clip(oneLine(t).replace(/\s*\(\d[\d\s,–-]*\)\s*$/, ""), 50));
    const line = `${s.number} ${titleCase(s.name_en)} (${juz}).${subject} Sections: ${heads.join("; ")}`;
    return clip(line, 300);
  }).join("\n");
}

// Helpers

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}
