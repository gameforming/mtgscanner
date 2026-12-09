
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  set_code TEXT NOT NULL,
  set_name TEXT NOT NULL,
  collector_number TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'en',
  mana_cost TEXT,
  type_line TEXT,
  oracle_text TEXT,
  rarity TEXT,
  released_at TEXT,
  image_small TEXT,
  image_normal TEXT,
  image_back TEXT,
  colors_json TEXT NOT NULL DEFAULT '[]',
  color_identity_json TEXT NOT NULL DEFAULT '[]',
  finishes_json TEXT NOT NULL DEFAULT '["nonfoil"]',
  prices_json TEXT NOT NULL DEFAULT '{}',
  price_updated_at TEXT,
  legalities_json TEXT NOT NULL DEFAULT '{}',
  layout TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cards_set_collector ON cards(set_code, collector_number);
CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_cards_collector ON cards(collector_number);
CREATE INDEX IF NOT EXISTS idx_cards_lang ON cards(lang);

CREATE TABLE IF NOT EXISTS catalog_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
