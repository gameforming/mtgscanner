export type Finish = 'nonfoil' | 'foil' | 'etched';

export interface CardRecord {
  id: string;
  name: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  lang: string;
  mana_cost: string | null;
  mana_value?: number | null;
  type_line: string | null;
  oracle_text: string | null;
  rarity: string | null;
  released_at: string | null;
  image_small: string | null;
  image_normal: string | null;
  image_back?: string | null;
  colors: string[];
  color_identity: string[];
  finishes: Finish[];
  prices: {
    eur?: string | null;
    eur_foil?: string | null;
    eur_etched?: string | null;
    usd?: string | null;
    usd_foil?: string | null;
    tix?: string | null;
  };
  price_updated_at?: string | null;
  prices_live?: boolean;
  quantity?: number;
  finish?: Finish;
}

export interface CollectionRow {
  scryfall_id: string;
  finish: Finish;
  quantity: number;
  created_at?: string;
}
