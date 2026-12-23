/** Shared shapes. Client-safe: no DB or SDK imports. */

export type TreeSection = {
  id: number;
  title: string;
  from_ayah: number | null;
  to_ayah: number | null;
};

/** A takeaway block ("MY KEY TAKEAWAYS" recap) at the end of one surah part. */
export type TreeTakeaway = {
  id: number;
  title: string | null;
};

/** One surah as it appears under one juz (a surah recurs when it spans juz). */
export type TreeSurah = {
  juz: number;
  number: number;
  name_en: string;
  ayat: number;
  continued: boolean;
  sections: TreeSection[];
  takeaways: TreeTakeaway[];
};

/** A standalone (non-surah) source document, e.g. the Introduction. */
export type TreeDoc = {
  source_file: string;
  title: string;
};

/** Reader payload for a standalone document: its blocks, as written. */
export type DocView = {
  source_file: string;
  title: string;
  juz: number | null;
  blocks: DocBlock[];
};

export type CommentaryRow = {
  id: number;
  content: string;
  source_file: string | null;
};

/** One paragraph of a source document, in order, with its role. */
export type DocBlock = {
  ord: number;
  kind:
    | "juz_header"
    | "surah_header"
    | "section_heading"
    | "heading"
    | "list_item"
    | "arabic"
    | "translation"
    | "table"
    | "prose"
    | "lesson"
    | "hadith"
    | "cross_ref"
    | "quote"
    | "ayah_quote"
    | "image";
  text: string;
  ref_surah: number | null;
  ref_ayah: number | null;
  section_id: number | null;
  recap_id?: number | null;
  /** A translation's ayah reference as the author printed it, e.g. "2:204 , 205 and 206". */
  ref_label?: string | null;
  /** Ayah words the author quotes inside this paragraph, verbatim and in order. */
  marks?: string[];
  /** Words the author underlines for emphasis, verbatim and in order. */
  underlines?: string[];
  /** Set in a bordered call-out box in the source; consecutive boxed blocks share one box. */
  boxed?: boolean;
};

/** One source docx, as it was written. */
export type DocDocument = {
  source_file: string;
  juz: number | null;
  blocks: DocBlock[];
  /** The juz cover page, on the document that opens its juz. */
  cover?: JuzCover | null;
};

/** A juz cover page (the "CP" docx): title, Arabic opener, surahs covered, credits. */
export type JuzCover = {
  juz: number;
  arabic: string | null;
  translit: string | null;
  meaning: string | null;
  surahs: { number: number; name_en: string; from_ayah: number; to_ayah: number }[];
  credits: string[];
};

/**
 * Reader payload: the surah's source documents (one per docx, in reading
 * order), each a faithful block sequence. The derived ayah/section view is not
 * used here — the reader shows the document, not our model of it.
 */
export type SurahView = {
  number: number;
  name_en: string;
  juz: number;
  documents: DocDocument[];
};

export type AyahBlock = {
  number: number;
  text_ar: string | null;
  translation: string | null;
  score: number;
  section_title: string | null;
  commentary: { content: string; source_file: string | null; score: number; kind?: string; marks?: string[] }[];
};

export type ResponseGroup = {
  juz: number;
  juz_ar: string;
  surah: number;
  name_en: string;
  continued: boolean;
  ayat: AyahBlock[];
};

export type Citation = {
  ref: string;
  surah: string;
  excerpt: string;
  source_file: string;
  score: number;
};

export type ResponseDoc = {
  query: string;
  groups: ResponseGroup[];
  stats: { ayat: number; surahs: number; juz: number };
  cites: Citation[];
};

/** File-explorer payload: surah nodes under their juz, plus standalone docs. */
export type Tree = {
  surahs: TreeSurah[];
  docs: TreeDoc[];
};

export type Filters = { surah?: number; juz?: number };