-- Ayah text the author quotes inside commentary (set in the translation font
-- in the source docx). Each mark is the exact quoted words, in order:
--   [{"kind": "ayah", "text": "For what crime"}]
-- Words, not offsets: the app tidies whitespace when it renders.
-- Whole quoted-ayah paragraphs use commentary kind 'ayah_quote' instead.
ALTER TABLE commentary_item ADD COLUMN IF NOT EXISTS marks JSONB NOT NULL DEFAULT '[]';
ALTER TABLE commentary ADD COLUMN IF NOT EXISTS marks JSONB NOT NULL DEFAULT '[]';
