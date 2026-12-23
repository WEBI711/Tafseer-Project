import { query } from "./db";
import { embed } from "./llm";
import { tidy } from "./text";
import { parseRefs, type AyahRange } from "./refs";
import type {
  DocDocument,
  AyahBlock,
  Citation,
  DocBlock,
  Filters,
  JuzCover,
  ResponseDoc,
  ResponseGroup,
  SurahView,
} from "./types";

export type { AyahBlock, Citation, Filters, ResponseDoc, ResponseGroup, SurahView };

const JUZ_AR = [
  "",
  "الجزء الأول", "الجزء الثاني", "الجزء الثالث", "الجزء الرابع", "الجزء الخامس",
  "الجزء السادس", "الجزء السابع", "الجزء الثامن", "الجزء التاسع", "الجزء العاشر",
  "الجزء الحادي عشر", "الجزء الثاني عشر", "الجزء الثالث عشر", "الجزء الرابع عشر",
  "الجزء الخامس عشر", "الجزء السادس عشر", "الجزء السابع عشر", "الجزء الثامن عشر",
  "الجزء التاسع عشر", "الجزء العشرون", "الجزء الحادي والعشرون",
  "الجزء الثاني والعشرون", "الجزء الثالث والعشرون", "الجزء الرابع والعشرون",
  "الجزء الخامس والعشرون", "الجزء السادس والعشرون", "الجزء السابع والعشرون",
  "الجزء الثامن والعشرون", "الجزء التاسع والعشرون", "الجزء الثلاثون",
];


/** Reader mode: one surah, sections -> ayat -> verbatim commentary. */
export async function surahView(number: number): Promise<SurahView | null> {
  // Derived from the per-juz structured tables (FORMAT.md v7): one document
  // per surah part, blocks emitted from sections and ayah units — the same
  // block kinds the Reader renders, now backed by the structured model.
  type PartRow = {
    id: number; source_file: string; juz: number; surah_number: number;
    name_en: string; bismillah: string | null; chunk_marker: string | null;
    from_ayah: number; to_ayah: number;
    section_index: SectionIndex | null;
    opens_juz: boolean;
  };
  const parts = await query<PartRow>(
    `SELECT p.id, p.source_file, j.number AS juz, p.surah_number, p.name_en,
            p.bismillah, p.chunk_marker, p.from_ayah, p.to_ayah, p.section_index,
            p.ord = (SELECT min(ord) FROM part WHERE juz_id = p.juz_id) AS opens_juz
     FROM part p JOIN juz j ON j.id = p.juz_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord`,
    [number],
  );
  if (!parts.length) return null;

  const frontMatter = await query<{ part_id: number; label: string | null; text: string | null; items: Item[] }>(
    `SELECT f.part_id, f.label, f.text, f.items
     FROM front_matter_unit f JOIN part p ON p.id = f.part_id
     WHERE p.surah_number = $1 ORDER BY f.part_id, f.ord`,
    [number],
  );
  const covers = await juzCovers(parts.filter((p) => p.opens_juz).map((p) => p.juz));

  const sections = await query<{
    part_id: number; id: number; ord: number; title: string | null; intro: Item[];
  }>(
    `SELECT s.part_id, s.id, s.ord, s.title, s.intro
     FROM section s JOIN part p ON p.id = s.part_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord, s.ord`.replace(
      "WHERE p.surah_number", "JOIN juz j ON j.id = p.juz_id WHERE p.surah_number"),
    [number],
  );

  const units = await query<{
    part_id: number; section_id: number; ord: number;
    arabic_lines: string[]; translation: { ref: string; text: string; ref_surah: number | null } | null;
  }>(
    `SELECT s.part_id, s.id AS section_id, u.ord, u.arabic_lines, u.translation
     FROM ayah_unit u
     JOIN section s ON s.id = u.section_id
     JOIN part p ON p.id = s.part_id
     JOIN juz j ON j.id = p.juz_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord, s.ord, u.ord`,
    [number],
  );

  const commentary = await query<{
    section_id: number; unit_ord: number; ord: number; kind: string; text: string; ref: string | null; marks: Mark[]; boxed: boolean;
  }>(
    `SELECT s.id AS section_id, u.ord AS unit_ord, ci.ord, ci.kind, ci.text, ci.ref, ci.marks, ci.boxed
     FROM commentary_item ci
     JOIN ayah_unit u ON u.id = ci.ayah_unit_id
     JOIN section s ON s.id = u.section_id
     JOIN part p ON p.id = s.part_id
     JOIN juz j ON j.id = p.juz_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord, s.ord, u.ord, ci.ord`,
    [number],
  );

  const recaps = await query<{
    part_id: number; id: number; ord: number; title: string | null; items: Item[];
  }>(
    `SELECT r.id, r.part_id, r.ord, r.title, r.items
     FROM recap r JOIN part p ON p.id = r.part_id
     JOIN juz j ON j.id = p.juz_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord, r.ord`,
    [number],
  );

  const commByUnit = new Map<string, Item[]>();
  for (const c of commentary) {
    const key = `${c.section_id}:${c.unit_ord}`;
    const list = commByUnit.get(key) ?? [];
    list.push({ kind: c.kind, text: c.text, ref: c.ref, marks: c.marks, boxed: c.boxed });
    commByUnit.set(key, list);
  }
  const unitsBySection = new Map<number, typeof units>();
  for (const u of units) {
    const list = unitsBySection.get(u.section_id) ?? [];
    list.push(u);
    unitsBySection.set(u.section_id, list);
  }

  const documents: DocDocument[] = parts.map((part) => {
    const blocks: DocBlock[] = [];
    const push = (b: Omit<DocBlock, "ord">) =>
      blocks.push({ ...b, text: tidy(b.text), ord: blocks.length });
    if (part.bismillah) push({ kind: "arabic", text: part.bismillah, ref_surah: null, ref_ayah: null, section_id: null });
    push({ kind: "juz_header", text: `Juz ${part.juz}`, ref_surah: null, ref_ayah: null, section_id: null });
    push({ kind: "surah_header", text: `Surah ${part.surah_number} – ${part.name_en}`, ref_surah: null, ref_ayah: null, section_id: null });
    if (part.chunk_marker) push({ kind: "prose", text: part.chunk_marker, ref_surah: null, ref_ayah: null, section_id: null });
    push({ kind: "prose", text: `Ayat ${part.from_ayah}–${part.to_ayah}`, ref_surah: null, ref_ayah: null, section_id: null });

    // Name / Period of Revelation / Subject and Topics, as the Word doc sets them under the surah title
    for (const f of frontMatter.filter((f) => f.part_id === part.id)) {
      if (f.label) push({ kind: "heading", text: f.label, ref_surah: null, ref_ayah: null, section_id: null });
      for (const b of frontMatterBlocks(f.text, f.items ?? [])) push(b);
    }
    // the index sits before the first section heading, or right after it
    // where the Word doc puts it there (Al-Fatiha's "GROUP 1")
    const index = part.section_index;
    if (!index?.after_heading) for (const b of sectionIndexBlocks(index)) push(b);

    for (const [i, sec] of sections.filter((s) => s.part_id === part.id).entries()) {
      if (sec.title) push({ kind: "section_heading", text: sec.title, ref_surah: null, ref_ayah: null, section_id: sec.id });
      if (i === 0 && index?.after_heading) for (const b of sectionIndexBlocks(index)) push(b);
      for (const it of sec.intro ?? []) push(itemBlock(it));
      for (const u of unitsBySection.get(0) ?? []) { /* unreachable, keeps types honest */ }
      for (const u of units.filter((x) => x.section_id === sec.id)) {
        for (const a of u.arabic_lines ?? []) push({ kind: "arabic", text: a, ref_surah: null, ref_ayah: null, section_id: null });
        const t = u.translation;
        if (t) {
          // "2:255", "2 : 204 , 205" or a bare "253" (same surah): the first ayah number.
          const ayah = Number(/(?:\d+\s*:\s*)?(\d+)/.exec(t.ref)?.[1]) || null;
          push({ kind: "translation", text: t.text, ref_surah: t.ref_surah, ref_ayah: ayah, section_id: null, ref_label: t.ref || null });
        }
        for (const c of commByUnit.get(`${sec.id}:${u.ord}`) ?? []) {
          push(itemBlock(c));
        }
      }
    }
    for (const r of recaps.filter((r) => r.part_id === part.id)) {
      // The recap id anchors the block so the Explorer's takeaways entry can
      // scroll straight to it.
      if (r.title) push({ kind: "heading", text: r.title, ref_surah: null, ref_ayah: null, section_id: null, recap_id: r.id });
      for (const it of r.items ?? []) push({ ...itemBlock(it), kind: blockKind(it.kind), text: it.text });
    }
    return { source_file: part.source_file, juz: part.juz, blocks, cover: part.opens_juz ? covers.get(part.juz) ?? null : null };
  });

  const first = parts[0];
  return { number, name_en: first.name_en ?? "", juz: first.juz, documents };
}

/**
 * Commentary items are stored with fine-grained kinds (lesson, hadith, quote,
 * cross_ref…). The ones the reader styles distinctly pass through; anything
 * else falls back to prose.
 */
const BLOCK_KINDS: DocBlock["kind"][] = [
  "heading", "list_item", "arabic", "translation", "lesson", "hadith", "cross_ref", "quote", "ayah_quote",
  "table", "image",
];

/** A commentary item as stored in jsonb (section intro, recap items). */
type Item = { kind: string; text: string; ref?: string | null; marks?: Mark[]; boxed?: boolean; after_line?: number };
type SectionIndex = { header: string | null; titles: string[]; after_heading?: boolean };
type Mark = { kind: string; text: string };

/** The texts of an item's marks of one kind: quoted ayah words by default, or underlined words. */
function markTexts(marks: Mark[] | null | undefined, kind: "ayah" | "underline" = "ayah"): string[] | undefined {
  const texts = (marks ?? []).filter((m) => m.kind === kind).map((m) => m.text);
  return texts.length ? texts : undefined;
}

/** A commentary, intro, recap or front-matter item as a reader block. */
function itemBlock(item: Item): Omit<DocBlock, "ord"> {
  return {
    kind: itemKind(item),
    text: item.ref ? `(${item.ref}) ${item.text}` : item.text,
    ref_surah: null,
    ref_ayah: null,
    section_id: null,
    marks: markTexts(item.marks),
    underlines: markTexts(item.marks, "underline"),
    boxed: item.boxed || undefined,
  };
}

/**
 * An ayah translation quoted from another surah carries its ref: it is ayah
 * text, set like a translation. A "quote" with no Latin letters is the next
 * ayah's Arabic, filed as a quote by the parser: it is set like verse text.
 */
function itemKind(item: { kind: string; text?: string; ref?: string | null }): DocBlock["kind"] {
  if (item.kind === "quote" && item.ref) return "ayah_quote";
  if (item.kind === "quote" && item.text && !/[A-Za-z]/.test(item.text)) return "arabic";
  return blockKind(item.kind);
}

function blockKind(kind: string): DocBlock["kind"] {
  return (BLOCK_KINDS as string[]).includes(kind) ? (kind as DocBlock["kind"]) : "prose";
}

/** The "Introduction to the sections" heading and its list of section titles. */
function sectionIndexBlocks(index: SectionIndex | null): Omit<DocBlock, "ord">[] {
  if (!index?.titles?.length) return [];
  const block = (kind: DocBlock["kind"], text: string) => ({ kind, text, ref_surah: null, ref_ayah: null, section_id: null });
  return [
    block("heading", index.header ?? "Introduction to the sections"),
    ...index.titles.map((title) => block("list_item", title)),
  ];
}

/**
 * A front-matter unit's prose with its tables and images put back between
 * the paragraphs: an item's after_line is the number of text lines before it.
 */
function frontMatterBlocks(text: string | null, items: Item[]): Omit<DocBlock, "ord">[] {
  const lines = text ? text.split("\n") : [];
  const prose = (from: number, to: number) => lines.slice(from, to).join("\n");
  const blocks: Omit<DocBlock, "ord">[] = [];
  let cursor = 0;
  for (const it of items) {
    const at = Math.min(it.after_line ?? lines.length, lines.length);
    if (at > cursor && prose(cursor, at).trim()) blocks.push({ kind: "prose", text: prose(cursor, at), ref_surah: null, ref_ayah: null, section_id: null });
    cursor = Math.max(cursor, at);
    blocks.push(itemBlock(it));
  }
  if (prose(cursor, lines.length).trim()) blocks.push({ kind: "prose", text: prose(cursor, lines.length), ref_surah: null, ref_ayah: null, section_id: null });
  return blocks;
}

/** Cover pages of the given juz, keyed by juz number. */
async function juzCovers(juzNumbers: number[]): Promise<Map<number, JuzCover>> {
  const covers = new Map<number, JuzCover>();
  if (!juzNumbers.length) return covers;
  const rows = await query<{
    id: number; number: number; arabic_header: string | null; translit: string | null;
    meaning: string | null; credits: string | null; cp_text: string;
  }>(
    `SELECT id, number, arabic_header, cp_header_lines->>1 AS translit,
            arabic_header_meaning AS meaning, credits, cp_text
     FROM juz WHERE number = ANY($1)`,
    [juzNumbers],
  );
  const coverage = await query<{ juz_id: number; surah_number: number; name_en: string; from_ayah: number; to_ayah: number }>(
    `SELECT juz_id, surah_number, name_en, from_ayah, to_ayah
     FROM juz_coverage WHERE juz_id = ANY($1) ORDER BY surah_number, from_ayah`,
    [rows.map((r) => r.id)],
  );
  for (const r of rows) {
    covers.set(r.number, {
      juz: r.number,
      arabic: r.arabic_header,
      translit: r.translit,
      meaning: r.meaning,
      surahs: coverage
        .filter((c) => c.juz_id === r.id)
        .map((c) => ({ number: c.surah_number, name_en: c.name_en, from_ayah: c.from_ayah, to_ayah: c.to_ayah })),
      credits: coverCredits(r.cp_text, r.credits),
    });
  }
  return covers;
}

/**
 * The cover's credit lines. The parsed credits column drops the "Student…"
 * line and the feedback email, so read them from the cover text when it has
 * them: from "Curated by" to the email line.
 */
function coverCredits(cpText: string, credits: string | null): string[] {
  const lines = cpText.split("\n").map((l) => l.trim()).filter(Boolean);
  const start = lines.findIndex((l) => l.startsWith("Curated by"));
  if (start >= 0) {
    const end = lines.findIndex((l, i) => i >= start && l.includes("@"));
    return lines.slice(start, end >= 0 ? end + 1 : start + 4);
  }
  return (credits ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
}

type Hit = {
  content: string;
  kind?: string;
  marks?: Mark[];
  source_file: string | null;
  cjuz: number | null;
  ayah_number: number | null;
  surah_number: number;
  name_en: string;
  section_title: string | null;
  text_ar: string | null;
  translation: string | null;
  score: number;
};

export async function retrieve(
  text: string,
  filters: Filters = {},
  limit = 80,
): Promise<Hit[]> {
  const vec = `[${(await embed(text)).join(",")}]`;
  const rows = await query<Omit<Hit, "score"> & { vsim: number; krank: number }>(
    `SELECT c.content, c.kind, c.marks, c.source_file, c.juz AS cjuz,
            a.number AS ayah_number, s.number AS surah_number, s.name_en,
            a.section_title,
            a.text_ar, a.translation,
            1 - (c.embedding <=> $1::vector) AS vsim,
            ts_rank_cd(c.tsv, plainto_tsquery('english', $2)) AS krank
     FROM commentary c
     LEFT JOIN ayah a ON a.id = c.ayah_id
     JOIN surah s ON s.id = c.surah_id
     WHERE c.embedding IS NOT NULL
       AND ($3::int IS NULL OR s.number = $3)
       AND ($4::int IS NULL OR c.juz = $4)
     ORDER BY GREATEST(1 - (c.embedding <=> $1::vector),
                       ts_rank_cd(c.tsv, plainto_tsquery('english', $2)) * 3) DESC
     LIMIT ${limit}`,
    [vec, text, filters.surah ?? null, filters.juz ?? null],
  );
  const ranked = rows.map((r) => {
    const vsim = Number(r.vsim ?? 0);
    const krank = Number(r.krank ?? 0);
    return { ...r, score: Math.round(Math.max(vsim, Math.min(krank * 3, 1)) * 100) / 100 };
  });
  // Ayat the query names directly ("2:255", "Baqarah 286") go first.
  const direct = await directHits(parseRefs(text, await surahNames()), filters);
  const seen = new Set(direct.map((h) => h.content));
  return [...direct, ...ranked.filter((h) => !seen.has(h.content))].slice(0, Math.max(limit, direct.length));
}

/**
 * Search -> response document: hits grouped juz -> surah -> ayah in canonical
 * order, full commentary per matched ayah (decision 4). All text verbatim.
 */
export async function search(
  text: string,
  filters: Filters = {},
  limitAyat = 14,
): Promise<ResponseDoc> {
  const rows = await retrieve(text, filters);

  // Relevance gate. Candidates are ordered by score, but embedding search
  // always returns a tail of loosely-related passages; rendering that tail as
  // "ayat the corpus connects to this query" would misrepresent the corpus.
  // The floor is relative to the best *ayah-level* hit (surah-level notes are
  // long and score higher for any query), with a minimum so a document never
  // renders nearly empty.
  const hits = rows.filter((r) => r.ayah_number !== null);
  const best = hits[0]?.score ?? 0;
  // Below this the corpus has nothing on the query (an unrelated question
  // scores ~0.32); render nothing rather than loosely related ayat.
  if (best < NO_MATCH_SCORE) return groupIntoDoc([], text, limitAyat);
  const floor = Math.max(0.2, best * 0.8);
  const kept = hits.filter((r) => r.score >= floor);

  const MIN_AYAT = 6;
  const keptKeys = new Set(kept.map((r) => `${r.surah_number}:${r.ayah_number}`));
  if (keptKeys.size < MIN_AYAT && best >= FILL_SCORE) {
    for (const r of hits) {
      if (keptKeys.size >= MIN_AYAT) break;
      const k = `${r.surah_number}:${r.ayah_number}`;
      if (!keptKeys.has(k)) {
        kept.push(r);
        keptKeys.add(k);
      }
    }
  }

  return groupIntoDoc(
    kept.filter((r): r is Hit & { ayah_number: number } => r.ayah_number !== null),
    text,
    limitAyat,
  );
}

/** Groups ranked hits into the response document: juz -> surah -> ayah, full commentary. */
export function groupIntoDoc(
  hits: (Hit & { ayah_number: number })[],
  query: string,
  limitAyat = 14,
): ResponseDoc {
  const byAyah = new Map<string, AyahBlock & { surah: number; cjuz: number; name_en: string }>();
  for (const r of [...hits].sort((a, b) => b.score - a.score)) {
    const key = `${r.surah_number}:${r.ayah_number}`;
    let hit = byAyah.get(key);
    if (!hit) {
      hit = {
        number: r.ayah_number,
        text_ar: r.text_ar,
        translation: r.translation,
        score: r.score,
        section_title: r.section_title,
        commentary: [],
        surah: r.surah_number,
        cjuz: r.cjuz ?? 99,
        name_en: r.name_en,
      };
      byAyah.set(key, hit);
    }
    // Ayat without notes are searchable through their translation row; the
    // translation already shows on the ayah, so it is not repeated as a note.
    if (r.kind !== "translation") {
      hit.commentary.push({ content: r.content, source_file: r.source_file, score: r.score, kind: r.kind, marks: markTexts(r.marks) });
    }
  }

  const ordered = [...byAyah.values()]
    .sort((a, b) => a.cjuz - b.cjuz || a.surah - b.surah || a.number - b.number)
    .slice(0, limitAyat);

  const groups: ResponseGroup[] = [];
  for (const h of ordered) {
    let g = groups.find((x) => x.juz === h.cjuz && x.surah === h.surah);
    if (!g) {
      g = {
        juz: h.cjuz,
        juz_ar: JUZ_AR[h.cjuz] ?? "",
        surah: h.surah,
        name_en: h.name_en,
        continued: groups.some((x) => x.surah === h.surah),
        ayat: [],
      };
      groups.push(g);
    }
    const { surah: _s, cjuz: _c, name_en: _n, ...block } = h;
    g.ayat.push(block);
  }

  // Citation cards should point at distinct passages: the best excerpt of
  // each of the top three ayat, in relevance order (order preserved for equal
  // scores, so the agent's own ref order carries through in buildDoc).
  const top: Hit[] = [];
  const citedAyah = new Set<string>();
  for (const r of [...hits].sort((a, b) => b.score - a.score)) {
    const k = `${r.surah_number}:${r.ayah_number}`;
    if (citedAyah.has(k)) continue;
    citedAyah.add(k);
    top.push(r);
    if (top.length === 3) break;
  }
  return {
    query,
    groups,
    stats: {
      ayat: ordered.length,
      surahs: new Set(groups.map((g) => g.surah)).size,
      juz: new Set(groups.map((g) => g.juz)).size,
    },
    cites: top.map((r) => ({
      ref: r.ayah_number ? `${r.surah_number}:${r.ayah_number}` : `Surah ${r.surah_number}`,
      surah: r.name_en,
      excerpt: r.content.slice(0, 160),
      source_file: r.source_file ?? "",
      score: r.score,
    })),
  };
}

export type { Hit };

const NO_MATCH_SCORE = 0.35;
const FILL_SCORE = 0.45;

let surahNameCache: Map<number, string> | null = null;

async function surahNames(): Promise<Map<number, string>> {
  if (surahNameCache) return surahNameCache;
  const rows = await query<{ number: number; name_en: string }>("SELECT number, name_en FROM surah");
  surahNameCache = new Map(rows.map((r) => [r.number, r.name_en]));
  return surahNameCache;
}

/**
 * Commentary of the ayat a query names, scored 1. When an ayah has no row of
 * its own (the source wrote "(255)" inside a neighbour's notes), the notes of
 * that surah that carry the number are returned instead.
 */
async function directHits(ranges: AyahRange[], filters: Filters): Promise<Hit[]> {
  const out: Hit[] = [];
  for (const r of ranges) {
    if (filters.surah && filters.surah !== r.surah) continue;
    const select = `SELECT c.content, c.kind, c.marks, c.source_file, c.juz AS cjuz,
            a.number AS ayah_number, s.number AS surah_number, s.name_en,
            a.section_title, a.text_ar, a.translation, 1::float AS score
     FROM commentary c
     LEFT JOIN ayah a ON a.id = c.ayah_id
     JOIN surah s ON s.id = c.surah_id`;
    const rows = await query<Hit>(
      `${select} WHERE s.number = $1 AND a.number BETWEEN $2 AND $3 ORDER BY a.number, c.ord LIMIT 40`,
      [r.surah, r.from, r.to],
    );
    const present = new Set(rows.map((row) => row.ayah_number));
    for (let ayah = r.from; ayah <= r.to; ayah++) {
      if (present.has(ayah)) continue;
      rows.push(...(await query<Hit>(
        `${select} WHERE s.number = $1 AND c.content ~ $2 ORDER BY a.number NULLS LAST, c.ord LIMIT 10`,
        [r.surah, `\\((${r.surah}\\s*:\\s*)?${ayah}\\)|${r.surah}:${ayah}(?![0-9])`],
      )));
    }
    out.push(...rows.map((row) => ({ ...row, score: 1 })));
  }
  return out;
}

/**
 * Response document for the agent's render tool: full verbatim commentary for
 * the chosen ayat, in canonical order. Score is 1 (the agent picked them).
 */
export async function buildDoc(
  refs: { surah: number; ayah: number }[],
  title: string,
): Promise<ResponseDoc | null> {
  if (!refs.length) return null;
  const params: number[] = [];
  const ors = refs.map((r) => {
    params.push(r.surah, r.ayah);
    const i = params.length;
    return `(s.number = $${i - 1} AND a.number = $${i})`;
  });
  const rows = await query<Omit<Hit, "score" | "ayah_number"> & { ayah_number: number }>(
    `SELECT c.content, c.kind, c.marks, c.source_file, c.juz AS cjuz,
            a.number AS ayah_number, s.number AS surah_number, s.name_en,
            a.section_title, a.text_ar, a.translation
     FROM commentary c
     JOIN ayah a ON a.id = c.ayah_id
     JOIN surah s ON s.id = c.surah_id
     WHERE ${ors.join(" OR ")}
     ORDER BY s.number, a.number, c.ord`,
    params,
  );
  if (!rows.length) return null;
  // Reorder the rows into the agent's ref order before grouping: display stays
  // canonical (groupIntoDoc re-sorts), but the citation cards then follow the
  // agent's own priority instead of the DB's canonical first three.
  const rank = new Map(refs.map((r, i) => [`${r.surah}:${r.ayah}`, i]));
  const ordered = [...rows].sort(
    (a, b) =>
      (rank.get(`${a.surah_number}:${a.ayah_number}`) ?? Infinity) -
      (rank.get(`${b.surah_number}:${b.ayah_number}`) ?? Infinity),
  );
  return groupIntoDoc(ordered.map((r) => ({ ...r, score: 1 })), title, refs.length);
}

export type SurahOverview = {
  number: number;
  name_en: string;
  intro: { label: string | null; text: string }[];
  sections: { title: string; from_ayah: number | null; to_ayah: number | null }[];
  takeaways: { title: string | null; items: string[] }[];
};

/**
 * The corpus's own map of one surah: its introduction (name, period of
 * revelation, subject), the section headings with their ayah ranges, and the
 * author's key-takeaway recaps. All text verbatim.
 */
export async function surahOverview(number: number): Promise<SurahOverview | null> {
  const parts = await query<{ id: number; name_en: string }>(
    `SELECT p.id, p.name_en FROM part p JOIN juz j ON j.id = p.juz_id
     WHERE p.surah_number = $1 ORDER BY j.number, p.ord`,
    [number],
  );
  if (!parts.length) return null;
  const ids = parts.map((p) => p.id);
  const intro = await query<{ label: string | null; text: string | null; items: { text: string }[] }>(
    `SELECT label, text, items FROM front_matter_unit WHERE part_id = ANY($1) ORDER BY part_id, ord`,
    [ids],
  );
  const sections = await query<{ title: string; from_ayah: number | null; to_ayah: number | null }>(
    `SELECT title, from_ayah, to_ayah FROM section
     WHERE part_id = ANY($1) AND title IS NOT NULL AND title NOT LIKE 'SURAH %'
     ORDER BY from_ayah NULLS FIRST, ord`,
    [ids],
  );
  const recaps = await query<{ title: string | null; items: { text: string }[] }>(
    `SELECT title, items FROM recap WHERE part_id = ANY($1) ORDER BY part_id, ord`,
    [ids],
  );
  return {
    number,
    name_en: parts[0].name_en,
    intro: intro.map((r) => ({
      label: r.label,
      text: tidy([r.text ?? "", ...(r.items ?? []).map((it) => it.text)].filter(Boolean).join("\n")),
    })),
    sections,
    takeaways: recaps.map((r) => ({ title: r.title, items: (r.items ?? []).map((it) => tidy(it.text)) })),
  };
}
