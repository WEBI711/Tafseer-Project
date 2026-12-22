-- Paragraphs the author sets in a bordered box in the source docx (call-outs:
-- "Background", "Lesson of the above Ayats", key points). Consecutive boxed
-- items form one box in the reader. Section intro and recap items carry the
-- same flag as "boxed": true in their jsonb.
ALTER TABLE commentary_item ADD COLUMN IF NOT EXISTS boxed BOOLEAN NOT NULL DEFAULT false;
