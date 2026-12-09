interface Env {
  DB: D1Database;
  CORS_ORIGIN?: string;
  IMPORT_TOKEN?: string;
}

type Finish = 'nonfoil' | 'foil' | 'etched';

interface DbCard {
  id: string;
  name: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  lang: string;
  mana_cost: string | null;
  type_line: string | null;
  oracle_text: string | null;
  rarity: string | null;
  released_at: string | null;
  image_small: string | null;
  image_normal: string | null;
  image_back: string | null;
  colors_json: string;
  color_identity_json: string;
  finishes_json: string;
  prices_json: string;
  price_updated_at: string | null;
  legalities_json: string;
  layout: string | null;
}

const MAX_BATCH_IDS = 75;
const PRICE_REFRESH_MS = 12 * 60 * 60 * 1000;

function corsHeaders(env: Env) {
  return {
    'Access-Control-Allow-Origin': env.CORS_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function json(data: unknown, env: Env, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(env),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200 ? 'public, max-age=60' : 'no-store',
    },
  });
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function publicCard(row: DbCard, live = false) {
  return {
    id: row.id,
    name: row.name,
    set_code: row.set_code,
    set_name: row.set_name,
    collector_number: row.collector_number,
    lang: row.lang,
    mana_cost: row.mana_cost,
    type_line: row.type_line,
    oracle_text: row.oracle_text,
    rarity: row.rarity,
    released_at: row.released_at,
    image_small: row.image_small,
    image_normal: row.image_normal,
    image_back: row.image_back,
    colors: parseJson<string[]>(row.colors_json, []),
    color_identity: parseJson<string[]>(row.color_identity_json, []),
    finishes: parseJson<Finish[]>(row.finishes_json, ['nonfoil']),
    prices: parseJson<Record<string, string | null>>(row.prices_json, {}),
    price_updated_at: row.price_updated_at,
    prices_live: live,
  };
}

function safeLike(value: string) {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`;
}

async function searchCards(request: Request, env: Env) {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const requestedLimit = Number(url.searchParams.get('limit') || 30);
  const limit = Number.isFinite(requestedLimit) ? Math.min(60, Math.max(1, requestedLimit)) : 30;
  if (!q) return json({ data: [] }, env);
  const like = safeLike(q);
  const collectorQuery = q.match(/^(\d{1,4}[a-z]?)\s*\/\s*\d{1,4}$/i)?.[1] || q;
  const result = await env.DB.prepare(`
    SELECT * FROM cards
    WHERE name LIKE ? ESCAPE '\\'
       OR set_name LIKE ? ESCAPE '\\'
       OR set_code LIKE ? ESCAPE '\\'
       OR collector_number LIKE ? ESCAPE '\\'
       OR oracle_text LIKE ? ESCAPE '\\'
       OR mana_cost LIKE ? ESCAPE '\\'
       OR type_line LIKE ? ESCAPE '\\'
    ORDER BY CASE WHEN lower(name) = lower(?) THEN 0 WHEN lower(name) LIKE lower(?) THEN 1 ELSE 2 END,
             released_at DESC
    LIMIT ?
  `).bind(like, like, like, safeLike(collectorQuery), like, like, like, q, `${q}%`, limit).all<DbCard>();
  return json({ data: (result.results || []).map((row) => publicCard(row)) }, env);
}

async function resolvePrinting(request: Request, env: Env) {
  const payload = await request.json().catch(() => ({})) as Record<string, string>;
  const name = (payload.name || '').trim().slice(0, 100);
  const collectorInput = (payload.collector_number || '').trim().replace(/^#/, '').slice(0, 20);
  const collector = collectorInput.match(/^(\d{1,4}[a-z]?)\s*\/\s*\d{1,4}$/i)?.[1] || collectorInput;
  const setCode = (payload.set_code || '').trim().toLowerCase().slice(0, 10);
  const lang = (payload.lang || '').trim().toLowerCase().slice(0, 5);
  if (!name || !collector) return json({ error: 'Kaartnaam en collector number zijn verplicht.' }, env, 400);

  const conditions = ['collector_number = ?', 'name LIKE ?'];
  const bindings: (string | number)[] = [collector, safeLike(name)];
  if (setCode) { conditions.push('lower(set_code) = ?'); bindings.push(setCode); }
  if (lang) { conditions.push('lang = ?'); bindings.push(lang); }
  const result = await env.DB.prepare(`
    SELECT * FROM cards WHERE ${conditions.join(' AND ')}
    ORDER BY CASE WHEN lower(name) = lower(?) THEN 0 ELSE 1 END, released_at DESC
    LIMIT 40
  `).bind(...bindings, name).all<DbCard>();
  const data = (result.results || []).map((row) => publicCard(row));
  return json({ data, exact: data.length === 1 && data[0].name.toLowerCase() === name.toLowerCase() }, env);
}

async function cardById(id: string, env: Env) {
  const row = await env.DB.prepare('SELECT * FROM cards WHERE id = ?').bind(id).first<DbCard>();
  if (!row) return json({ error: 'Kaart niet gevonden in de lokale catalogus.' }, env, 404);

  const lastRefresh = row.price_updated_at ? Date.parse(row.price_updated_at) : 0;
  const shouldRefresh = !lastRefresh || Date.now() - lastRefresh > PRICE_REFRESH_MS;
  if (shouldRefresh) {
    try {
      const response = await fetch(`https://api.scryfall.com/cards/${encodeURIComponent(id)}`, {
        headers: {
          'Accept': 'application/json;q=0.9,*/*;q=0.8',
          'User-Agent': 'ManaVault-MTG-Scanner/0.1 (card lookup)',
        },
      });
      if (response.ok) {
        const live = await response.json() as { prices?: Record<string, string | null> };
        if (live.prices) {
          const refreshedAt = new Date().toISOString();
          await env.DB.prepare('UPDATE cards SET prices_json = ?, price_updated_at = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(live.prices), refreshedAt, refreshedAt, id).run();
          row.prices_json = JSON.stringify(live.prices);
          row.price_updated_at = refreshedAt;
          return json({ data: publicCard(row, true) }, env);
        }
      }
    } catch {
      // A stale catalog price remains available when the live price endpoint is temporarily unavailable.
    }
  }
  return json({ data: publicCard(row, Boolean(row.price_updated_at)) }, env);
}

async function cardsByIds(request: Request, env: Env) {
  const payload = await request.json().catch(() => ({})) as { ids?: string[] };
  const ids = [...new Set((payload.ids || []).filter((id) => typeof id === 'string' && id.length <= 80))].slice(0, MAX_BATCH_IDS);
  if (!ids.length) return json({ data: [] }, env);
  const placeholders = ids.map(() => '?').join(',');
  const result = await env.DB.prepare(`SELECT * FROM cards WHERE id IN (${placeholders})`).bind(...ids).all<DbCard>();
  const rows = result.results || [];
  const staleRows = rows.filter((row) => {
    const refreshedAt = row.price_updated_at ? Date.parse(row.price_updated_at) : 0;
    return !refreshedAt || Date.now() - refreshedAt > PRICE_REFRESH_MS;
  });

  // One Scryfall collection request can refresh up to 75 exact printings at once.
  // This avoids making one API request per card while keeping each user's prices current.
  if (staleRows.length) {
    try {
      const priceResponse = await fetch('https://api.scryfall.com/cards/collection', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json;q=0.9,*/*;q=0.8',
          'User-Agent': 'ManaVault-MTG-Scanner/0.1 (collection price refresh)',
        },
        body: JSON.stringify({ identifiers: staleRows.map((row) => ({ id: row.id })) }),
      });
      if (priceResponse.ok) {
        const priceData = await priceResponse.json() as { data?: Array<{ id: string; prices?: Record<string, string | null> }> };
        const priceById = new Map((priceData.data || []).map((card) => [card.id, card.prices || {}]));
        const refreshedAt = new Date().toISOString();
        const updates = staleRows
          .filter((row) => priceById.has(row.id))
          .map((row) => env.DB.prepare('UPDATE cards SET prices_json = ?, price_updated_at = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(priceById.get(row.id)), refreshedAt, refreshedAt, row.id));
        if (updates.length) {
          await env.DB.batch(updates);
          for (const row of rows) {
            const freshPrices = priceById.get(row.id);
            if (freshPrices) {
              row.prices_json = JSON.stringify(freshPrices);
              row.price_updated_at = refreshedAt;
            }
          }
        }
      }
    } catch {
      // Keep the bulk catalog price as a fallback if Scryfall is temporarily unavailable.
    }
  }
  return json({ data: rows.map((row) => publicCard(row, Boolean(row.price_updated_at))) }, env);
}


async function adminImport(request: Request, env: Env) {
  if (!env.IMPORT_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.IMPORT_TOKEN}`) {
    return json({ error: 'Niet geautoriseerd.' }, env, 401);
  }
  const payload = await request.json().catch(() => ({})) as { cards?: Array<Record<string, any>>; bulk_updated_at?: string };
  const cards = (payload.cards || []).slice(0, 100);
  if (!cards.length) return json({ error: 'Geen kaartrecords ontvangen.' }, env, 400);
  const statements = cards.filter((card) => card.id && card.name && card.collector_number).map((card) => {
    const image = (size: 'small' | 'normal') => card.image_uris?.[size] || card.card_faces?.find((face: any) => face.image_uris?.[size])?.image_uris?.[size] || null;
    const text = (value: unknown) => value == null ? null : String(value);
    const jsonText = (value: unknown, fallback: unknown): string => JSON.stringify(value ?? fallback) || '{}';
    return env.DB.prepare(`INSERT INTO cards (id,name,set_code,set_name,collector_number,lang,mana_cost,type_line,oracle_text,rarity,released_at,image_small,image_normal,image_back,colors_json,color_identity_json,finishes_json,prices_json,price_updated_at,legalities_json,layout,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,set_code=excluded.set_code,set_name=excluded.set_name,collector_number=excluded.collector_number,lang=excluded.lang,mana_cost=excluded.mana_cost,type_line=excluded.type_line,oracle_text=excluded.oracle_text,rarity=excluded.rarity,released_at=excluded.released_at,image_small=excluded.image_small,image_normal=excluded.image_normal,image_back=excluded.image_back,colors_json=excluded.colors_json,color_identity_json=excluded.color_identity_json,finishes_json=excluded.finishes_json,prices_json=excluded.prices_json,legalities_json=excluded.legalities_json,layout=excluded.layout,updated_at=excluded.updated_at`)
      .bind(
        String(card.id), String(card.name), String(card.set || ''), String(card.set_name || card.set || ''),
        String(card.collector_number), String(card.lang || 'en'),
        text(card.mana_cost) || text(card.card_faces?.map((face: any) => face.mana_cost || '').filter(Boolean).join(' // ')),
        text(card.type_line) || text(card.card_faces?.map((face: any) => face.type_line || '').filter(Boolean).join(' // ')),
        text(card.oracle_text) || text(card.card_faces?.map((face: any) => face.oracle_text || '').filter(Boolean).join(' // ')),
        text(card.rarity), text(card.released_at), image('small'), image('normal'),
        card.card_faces?.[1]?.image_uris?.normal || null, jsonText(card.colors, []), jsonText(card.color_identity, []), jsonText(card.finishes, ['nonfoil']),
        jsonText(card.prices, {}), null, jsonText(card.legalities, {}), text(card.layout), new Date().toISOString(),
      );
  });
  if (!statements.length) return json({ error: 'Geen geldige kaartrecords.' }, env, 400);
  await env.DB.batch(statements);
  if (payload.bulk_updated_at) {
    await env.DB.prepare("INSERT INTO catalog_meta(key,value) VALUES ('catalog_updated_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(payload.bulk_updated_at).run();
  }
  return json({ ok: true, imported: statements.length }, env);
}

async function handle(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env) });
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '') || '/';

  try {
    if (path === '/api/health' && request.method === 'GET') {
      const meta = await env.DB.prepare("SELECT value FROM catalog_meta WHERE key = 'catalog_updated_at'").first<{ value: string }>();
      const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM cards').first<{ count: number }>();
      return json({ ok: true, card_count: count?.count || 0, catalog_updated_at: meta?.value || null }, env);
    }
    if (path === '/api/search' && request.method === 'GET') return await searchCards(request, env);
    if (path === '/api/resolve' && request.method === 'POST') return await resolvePrinting(request, env);
    if (path === '/api/cards/by-ids' && request.method === 'POST') return await cardsByIds(request, env);
    if (path === '/api/admin/import' && request.method === 'POST') return await adminImport(request, env);
    const cardMatch = path.match(/^\/api\/card\/([0-9a-f-]{36})$/i);
    if (cardMatch && request.method === 'GET') return await cardById(cardMatch[1], env);
    return json({ error: 'Endpoint niet gevonden.' }, env, 404);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Onbekende serverfout.' }, env, 500);
  }
}

export default { fetch: handle };
