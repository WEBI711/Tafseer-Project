"""Structured parser regression tests. Run: python tests/test_structured.py (from ingestion/).

Guards the formatting the reader needs from the Word docs:
  1. an ayah's Arabic stays with its translation, even after commentary
  2. bordered paragraphs (call-out boxes) are flagged boxed
  3. underlined words are kept as underline marks
  4. tables are stored as a JSON grid at their place in the text
  5. one paragraph with the next ayah's Arabic and translation opens that ayah
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from docx import Document  # noqa: E402
from docx.oxml import OxmlElement  # noqa: E402
from docx.oxml.ns import qn  # noqa: E402

from tafseer_ingest.structured import _body_items, _parse_segment  # noqa: E402

AYAH_1_AR = "بِسْمِ اللَّهِ الرَّحْمَنِ الرَّحِيمِ"
AYAH_2_AR = "الْحَمْدُ لِلَّهِ رَبِّ الْعَالَمِينَ"
AYAH_3_AR = "الرَّحْمَنِ الرَّحِيمِ"


def main() -> int:
    units = parse_units(build_doc())

    assert [(len(u["arabic_lines"]), u["translation"]["ref"]) for u in units] == [
        (1, "1:1"), (1, "1:2"), (1, "1:3")], units
    first = units[0]["commentary"]
    assert not any(c["kind"] == "quote" for c in first), f"ayah 2's Arabic became a quote: {first}"

    boxed = next(c for c in first if c["text"].startswith("Lesson"))
    assert boxed.get("boxed") is True, boxed

    emphasis = next(c for c in first if c["text"].startswith("Remember"))
    assert {"kind": "underline", "text": "always"} in emphasis.get("marks", []), emphasis

    table = next(c for c in units[1]["commentary"] if c["kind"] == "table")
    assert json.loads(table["text"]) == [["Theme", "Guidance"]], table

    print("structured.py regression tests: OK")
    return 0


# Helpers

def build_doc():
    doc = Document()
    for line in ["JUZ 1", "SURAH 1 – AL FATIHAH", "GROUP 1: THE OPENING", AYAH_1_AR,
                 "(1:1) In the name of Allah, the Most Merciful.",
                 "Commentary on the first ayah."]:
        doc.add_paragraph(line)
    add_bordered(doc, "Lesson: begin every act with His name.")
    p = doc.add_paragraph("Remember ")
    p.add_run("always").underline = True
    p.add_run(" to begin with His name.")
    # the next ayah's Arabic comes after commentary, then its translation
    doc.add_paragraph(AYAH_2_AR)
    doc.add_paragraph("(1:2) All praise belongs to Allah.")
    table = doc.add_table(rows=1, cols=2)
    table.cell(0, 0).text, table.cell(0, 1).text = "Theme", "Guidance"
    doc.add_paragraph("Commentary on the second ayah.")
    doc.add_paragraph(f"{AYAH_3_AR}\n(1:3) The Most Merciful, the Most Kind.")
    return doc


def add_bordered(doc, text: str):
    p = doc.add_paragraph(text)
    borders = OxmlElement("w:pBdr")
    for side in ("top", "left", "bottom", "right"):
        edge = OxmlElement(f"w:{side}")
        edge.set(qn("w:val"), "single")
        borders.append(edge)
    p._p.get_or_add_pPr().append(borders)


def parse_units(doc) -> list[dict]:
    part = _parse_segment(list(_body_items(doc)), False, Path("sample.docx"), [], [])
    return [u for s in part["sections"] for u in s["ayah_units"]]


if __name__ == "__main__":
    sys.exit(main())
