-- Panya metadata stored next to ImgBed's D1 schema.
-- The media bytes live in the ImgBed Telegram channel; this table only
-- keeps the original filename and caption for each ImgBed object id.

CREATE TABLE IF NOT EXISTS panya_items (
    id TEXT PRIMARY KEY,
    original_name TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    uploaded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_panya_items_uploaded_at
    ON panya_items(uploaded_at DESC);

-- Existing Panya object uploaded through the local ImgBed bridge.
INSERT OR REPLACE INTO panya_items
    (id, original_name, caption, mime, kind, size, uploaded_at)
VALUES (
    '1796070790448_panya-mx3q69lx-c2ff6f95.jpg',
    'https___cdn.ruarxive.org_public_saved_istmat_covers_65889.jpg',
    '',
    'image/jpeg',
    'image',
    201852,
    '2026-11-30T20:33:08.182Z'
);
