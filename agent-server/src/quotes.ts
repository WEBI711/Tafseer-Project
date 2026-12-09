import { query } from "../../app/src/lib/db";

/**
 * Removes the quote marks from any quoted span that is not verbatim corpus
 * text, so the user never sees an invented quote (PLAN.md: every quote shown
 * must be retrievable verbatim). The words stay, now as a paraphrase.
 */
export async function guardQuotes(text: string): Promise<string> {
  const corpus = await corpusText();
  return text.replace(QUOTE, (match, lead: string, _open: string, inner: string) =>
    isVerbatim(inner, corpus) ? match : `${lead}${inner}`);
}

/** Quoted spans of a draft that are not verbatim corpus text. */
export async function findBadQuotes(text: string): Promise<string[]> {
  const corpus = await corpusText();
  return [...text.matchAll(QUOTE)].map((m) => m[3]).filter((inner) => !isVerbatim(inner, corpus));
}

/**
 * Drops sentences that tell the user something was put in the reader, for a
 * turn in which nothing was rendered: the agent sometimes promises a render it
 * never made.
 */
export function dropReaderClaims(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => !(READER.test(sentence) && SHOWN.test(sentence)))
        .join(" "),
    )
    .filter((para) => para.trim())
    .join("\n\n");
}

// Helpers

function isVerbatim(inner: string, corpus: string): boolean {
  const segments = inner
    .split(/\.\.\.|…/)
    .map((s) => normalise(s).replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, ""))
    .filter((s) => s.length >= 12);
  return !segments.length || segments.every((s) => corpus.includes(s));
}

const READER = /\breader\b|القارئ/i;
const SHOWN = /\b(open|opened|put|placed|added|show|showing|shown|render|rendered|loaded|pulled|laid out|is now|are now|in front of you)\b|عرض|وضع|فتح/i;

/** A quoted span of 20+ characters: straight, curly or guillemet quotes. */
const QUOTE = /(^|[\s(\[—–:*])(["“«])([^"“”«»\n]{20,600}?)(["”»])(?=[\s.,;:!?)\]—–*]|$)/g;

let cache: Promise<string> | null = null;

function corpusText(): Promise<string> {
  cache ??= query<{ t: string }>(
    `SELECT content AS t FROM commentary
     UNION ALL SELECT translation FROM ayah WHERE translation IS NOT NULL
     UNION ALL SELECT translation->>'text' FROM ayah_unit WHERE translation IS NOT NULL
     UNION ALL SELECT text FROM commentary_item
     UNION ALL SELECT arabic_lines::text FROM ayah_unit`,
  ).then((rows) => normalise(rows.map((r) => r.t).join("\n")));
  return cache;
}

function normalise(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[˹˺]/g, "")
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .toLowerCase();
}
