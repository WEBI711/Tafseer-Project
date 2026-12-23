"""Build the derived search layer (surah / ayah / commentary) from the
structured model, then embed the commentary.

Reads only what `load_structured.py` wrote; truncates and rebuilds the
search tables. Embedding goes through the same OpenAI-compatible gateway
the loader uses (ingestion/.env). Run with `--no-embed` to build without
embeddings (keyword search only).

Stored `content` stays verbatim. Only the text sent to the embedding model
carries context (surah, ayah, section, translation, the heading above the
note), so a short note such as "Prohibition of Gambling:" still embeds as
part of its passage. Headings are folded into the next note and not embedded
on their own.
"""
from __future__ import annotations

import os
import re
import sys

import psycopg
from dotenv import load_dotenv
from pgvector.psycopg import register_vector
from psycopg.types.json import Jsonb

from .load import embed_texts

load_dotenv(override=True)

# "2:204 , 205 and 206" -> 204, 205, 206.  "253" -> 253 (same surah).
NUM = re.compile(r"\d+")
# An ayah number the author writes inside a note: "(255) Ayat Al-Kursi has…",
# "ALLAH'S ATTRIBUTES AND "AYAT-AL-KURSI" (255)".
INLINE_MARKER = re.compile(r"\((?:(\d{1,3})\s*:\s*)?(\d{1,3})\)")
# How far past a unit's last ayah an inline marker may point.
MARKER_REACH = 5


def ayah_numbers(ref: str, surah_number: int) -> list[int]:
    """Ayah numbers a unit covers, from its translation ref."""
    body = ref.split(":", 1)[1] if ":" in ref else ref
    nums = [int(n) for n in NUM.findall(body)]
    return nums or []


def build_search(embed: bool) -> dict:
    conn = psycopg.connect(
        os.getenv("DATABASE_URL", "postgresql://tafseer:tafseer@localhost:5433/tafseer"),
        autocommit=False,
    )
    register_vector(conn)
    stats = {
        "surah": 0, "ayah": 0, "ayah_notes": 0, "surah_notes": 0, "inline_ayat": 0,
        "translation_rows": 0, "embedded": 0, "unembedded": 0,
    }

    with conn.cursor() as cur, conn.cursor() as inner:
        cur.execute("TRUNCATE commentary, ayah, surah RESTART IDENTITY CASCADE")
        builder = Builder(inner, stats, translated_ayat(cur))

        for part_id, surah_number, name_en, source_file, juz in cur.execute(
            """SELECT p.id, p.surah_number, p.name_en, p.source_file, j.number
               FROM part p JOIN juz j ON j.id = p.juz_id
               ORDER BY j.number, p.ord"""
        ).fetchall():
            builder.start_part(surah_number, name_en, source_file, juz)

            # Surah-level notes: front matter (intro prose) and recap (takeaways).
            for label, text, items in cur.execute(
                "SELECT label, text, items FROM front_matter_unit WHERE part_id = %s ORDER BY ord",
                (part_id,),
            ).fetchall():
                builder.surah_note(join_note(label, text, items), "prose", label or "Introduction")
            for title, items in cur.execute(
                "SELECT title, items FROM recap WHERE part_id = %s ORDER BY ord",
                (part_id,),
            ).fetchall():
                builder.surah_note(join_note(title, None, items), "prose", "Key takeaways")

            for sec_id, sec_title in cur.execute(
                "SELECT id, title FROM section WHERE part_id = %s ORDER BY ord",
                (part_id,),
            ).fetchall():
                for unit_id, arabic_lines, translation in cur.execute(
                    "SELECT id, arabic_lines, translation FROM ayah_unit WHERE section_id = %s ORDER BY ord",
                    (sec_id,),
                ).fetchall():
                    items = inner.execute(
                        # A translation quoted from another surah (kind quote with a ref) is ayah text.
                        """SELECT CASE WHEN kind = 'quote' AND ref IS NOT NULL THEN 'ayah_quote' ELSE kind END,
                                  text, marks
                           FROM commentary_item WHERE ayah_unit_id = %s AND kind <> 'image' ORDER BY ord""",
                        (unit_id,),
                    ).fetchall()
                    builder.unit(sec_title, arabic_lines, translation, items)

        builder.translation_rows()
        conn.commit()

        if embed and builder.pending:
            # The gateway rejects empty strings; those rows stay keyword-only.
            embeddable = [(cid, t) for cid, t in builder.pending if t.strip()]
            vectors = embed_texts([t for _, t in embeddable])
            done = 0
            for (cid, _), vec in zip(embeddable, vectors):
                if vec is None:
                    continue
                conn.execute("UPDATE commentary SET embedding = %s WHERE id = %s", (vec, cid))
                done += 1
            conn.commit()
            stats["embedded"] = done
            stats["unembedded"] = len(builder.pending) - done

    conn.close()
    return stats


def join_note(label, text, items) -> str:
    """Verbatim note text: the prose body, optionally labeled, plus list items."""
    parts = []
    if label and text:
        parts.append(f"{label}: {text}")
    elif text:
        parts.append(text)
    elif label:
        parts.append(label)
    for it in items or []:
        if it.get("kind") != "image":  # an image item's text is its file path
            parts.append(it["text"])
    return "\n".join(p for p in parts if p).strip()


def main(argv: list[str]) -> int:
    embed = "--no-embed" not in argv
    stats = build_search(embed)
    print(stats)
    return 0


# Helpers


class Builder:
    """Writes search rows in walk order and collects (id, embed text) pairs."""

    def __init__(self, cur, stats: dict, translated: dict[int, set[int]]):
        self.cur = cur
        self.stats = stats
        self.translated = translated
        self.surah_ids: dict[int, int] = {}
        self.ayah_ids: dict[tuple[int, int], int] = {}
        self.ayah_text: dict[int, tuple[str, str | None]] = {}  # ayah id -> (ref, translation)
        self.noted: set[int] = set()
        self.pending: list[tuple[int, str]] = []

    def start_part(self, surah_number, name_en, source_file, juz):
        self.surah_number = surah_number
        self.name = name_en or f"Surah {surah_number}"
        self.source_file = source_file
        self.juz = juz
        sid = self.surah_ids.get(surah_number)
        if sid is None:
            sid = self.cur.execute(
                "INSERT INTO surah (number, name_en) VALUES (%s, %s) RETURNING id",
                (surah_number, self.name),
            ).fetchone()[0]
            self.surah_ids[surah_number] = sid
            self.stats["surah"] += 1
        self.sid = sid

    def surah_note(self, content: str, kind: str, label: str):
        if not content:
            return
        context = f"Surah {self.surah_number} ({self.name}) - {label}."
        self.insert(None, content, kind, f"{context}\n{content}")
        self.stats["surah_notes"] += 1

    def unit(self, sec_title, arabic_lines, translation, items):
        if not translation:
            # Arabic-only unit (Bismillah, preamble): no ayah to attach to,
            # but its commentary is still real notes -> surah-level.
            for kind, text, marks in items:
                self.insert(None, text, kind, f"Surah {self.surah_number} ({self.name}).\n{text}", marks)
                self.stats["surah_notes"] += 1
            return
        nums = ayah_numbers(translation["ref"], self.surah_number)
        text_ar = "\n".join(arabic_lines or [])
        current = [self.ayah(n, text_ar, translation["text"], sec_title) for n in nums]
        heading: str | None = None
        for kind, text, marks in items:
            marker = self.inline_marker(text, nums)
            if marker is not None:
                # The author started the next ayah's notes inside this unit.
                current = [self.ayah(marker, None, None, sec_title)]
                nums = [marker]
                self.stats["inline_ayat"] += 1
            context = self.context(current, sec_title, heading)
            if kind == "heading":
                for aid in current:
                    self.insert(aid, text, kind, None, marks)
                    self.stats["ayah_notes"] += 1
                heading = text
                continue
            for aid in current:
                self.insert(aid, text, kind, f"{context}\n{text}", marks)
                self.stats["ayah_notes"] += 1

    def translation_rows(self):
        """Ayat with no notes still need a searchable row: their translation."""
        for aid, (ref, translation) in self.ayah_text.items():
            if aid in self.noted or not translation:
                continue
            surah_id = self.cur.execute("SELECT surah_id FROM ayah WHERE id = %s", (aid,)).fetchone()[0]
            self.cur.execute(
                """INSERT INTO commentary (ayah_id, surah_id, content, kind, ord, source_file, juz)
                   VALUES (%s, %s, %s, 'translation', DEFAULT, NULL, NULL) RETURNING id""",
                (aid, surah_id, translation),
            )
            cid = self.cur.fetchone()[0]
            self.pending.append((cid, f"{ref}. Ayah translation: {translation}"))
            self.stats["translation_rows"] += 1

    def ayah(self, number, text_ar, translation, sec_title) -> int:
        aid = self.ayah_ids.get((self.sid, number))
        if aid is None:
            aid = self.cur.execute(
                """INSERT INTO ayah (surah_id, number, text_ar, translation, section_title)
                   VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                (self.sid, number, text_ar, translation, sec_title),
            ).fetchone()[0]
            self.ayah_ids[(self.sid, number)] = aid
            self.ayah_text[aid] = (f"Surah {self.surah_number} ({self.name}), ayah {number}", translation)
            self.stats["ayah"] += 1
        return aid

    def inline_marker(self, text: str, nums: list[int]) -> int | None:
        """An ayah number inside a note that starts the notes of a later ayah
        which has no translation line of its own anywhere in the surah."""
        if not nums:
            return None
        last = max(nums)
        for m in INLINE_MARKER.finditer(text[:160]):
            surah, n = m.group(1), int(m.group(2))
            if surah is not None and int(surah) != self.surah_number:
                continue  # a cross-reference to another surah
            if surah is None and re.search(r"Surah\s[^()]{0,30}$", text[: m.start()]):
                continue  # "Surah Al Haj (22)" names a surah, not an ayah
            if last < n <= last + MARKER_REACH and n not in self.translated.get(self.surah_number, set()):
                return n
        return None

    def context(self, ayah_ids: list[int], sec_title, heading) -> str:
        ref, translation = self.ayah_text.get(ayah_ids[0], ("", None))
        if len(ayah_ids) > 1:
            last_ref = self.ayah_text.get(ayah_ids[-1], ("", None))[0]
            ref = f"{ref}-{last_ref.rsplit(' ', 1)[-1]}"
        lines = [ref + "."]
        if sec_title:
            lines.append(f"Section: {sec_title}.")
        if translation:
            lines.append(f"Ayah translation: {translation[:500]}")
        if heading:
            lines.append(f"Heading: {heading}")
        return "\n".join(lines)

    def insert(self, ayah_id, content, kind, embed_text, marks=None):
        # ord = the row id: insertion order is stable because we insert in walk order.
        cid = self.cur.execute(
            """INSERT INTO commentary (ayah_id, surah_id, content, kind, ord, source_file, juz, marks)
               VALUES (%s, %s, %s, %s, DEFAULT, %s, %s, %s) RETURNING id""",
            (ayah_id, self.sid, content, kind, self.source_file, self.juz, Jsonb(marks or [])),
        ).fetchone()[0]
        if ayah_id is not None:
            self.noted.add(ayah_id)
        if embed_text:
            self.pending.append((cid, embed_text))


def translated_ayat(cur) -> dict[int, set[int]]:
    """Ayat that have a translation line of their own, per surah."""
    out: dict[int, set[int]] = {}
    for surah_number, ref in cur.execute(
        """SELECT p.surah_number, u.translation->>'ref'
           FROM ayah_unit u JOIN section s ON s.id = u.section_id JOIN part p ON p.id = s.part_id
           WHERE u.translation->>'ref' IS NOT NULL"""
    ).fetchall():
        out.setdefault(surah_number, set()).update(ayah_numbers(ref, surah_number))
    return out


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
