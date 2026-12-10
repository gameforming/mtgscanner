import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const PORT = Number(process.env.PORT || 3001);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist');
const SCRYFALL_API = 'https://api.scryfall.com';
const USER_AGENT = 'ManaVaultMTGScanner/1.0 (Render hosted app)';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
let lastScryfallRequestAt = 0;

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

function fromCache(key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function toCache(key, value) {
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  // Keep the in-memory cache bounded on the small Render instance.
  if (cache.size > 500) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
}

async function scryfallFetch(url, options = {}) {
  const now = Date.now();
  const wait = Math.max(0, 125 - (now - lastScryfallRequestAt));
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  lastScryfallRequestAt = Date.now();

  const response = await fetch(url, {
    ...options,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json;q=0.9,*/*;q=0.8',
      ...(options.headers || {}),
    },
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.details || body.error || `Scryfall gaf fout ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function mapCard(card) {
  const firstFace = card.card_faces?.[0];
  const secondFace = card.card_faces?.[1];
  const images = card.image_uris || firstFace?.image_uris || {};
  const backImages = secondFace?.image_uris || {};

  return {
    id: card.id,
    name: card.name,
    set_code: card.set,
    set_name: card.set_name,
    collector_number: card.collector_number,
    lang: card.lang,
    mana_cost: card.mana_cost ?? firstFace?.mana_cost ?? null,
    mana_value: card.mana_value ?? card.cmc ?? null,
    type_line: card.type_line ?? firstFace?.type_line ?? null,
    oracle_text: card.oracle_text ?? firstFace?.oracle_text ?? null,
    rarity: card.rarity ?? null,
    released_at: card.released_at ?? null,
    image_small: images.small ?? null,
    image_normal: images.normal ?? null,
    image_back: backImages.normal ?? null,
    colors: card.colors || firstFace?.colors || [],
    color_identity: card.color_identity || [],
    finishes: card.finishes || ['nonfoil'],
    prices: card.prices || {},
  };
}

async function searchScryfall(query, limit = 60) {
  const cacheKey = `search:${query}:${limit}`;
  const cached = fromCache(cacheKey);
  if (cached) return cached;

  const url = new URL(`${SCRYFALL_API}/cards/search`);
  url.searchParams.set('q', query);
  url.searchParams.set('unique', 'prints');
  url.searchParams.set('order', 'released');
  url.searchParams.set('dir', 'desc');
  url.searchParams.set('page', '1');

  try {
    const result = await scryfallFetch(url.toString());
    const data = (result.data || []).slice(0, limit).map(mapCard);
    const payload = { data, has_more: Boolean(result.has_more) };
    toCache(cacheKey, payload);
    return payload;
  } catch (error) {
    if (error.status === 404) return { data: [], has_more: false };
    throw error;
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'manavault-render-api', scryfall: 'connected-on-demand' });
});

app.get('/api/suggest', async (req, res) => {
  const query = String(req.query.q || '').trim().slice(0, 80);
  if (query.length < 2) return res.json({ data: [] });
  const cacheKey = `suggest:${query.toLowerCase()}`;
  const cached = fromCache(cacheKey);
  if (cached) return res.json(cached);
  try {
    const names = new Set();
    const autocompleteUrl = new URL(`${SCRYFALL_API}/cards/autocomplete`);
    autocompleteUrl.searchParams.set('q', query);
    try {
      const autocomplete = await scryfallFetch(autocompleteUrl.toString());
      (autocomplete.data || []).forEach((name) => names.add(name));
    } catch { /* fuzzy lookup below is a useful fallback */ }

    // Scryfall's fuzzy named-card endpoint adds typo-tolerant recovery.
    try {
      const fuzzyUrl = new URL(`${SCRYFALL_API}/cards/named`);
      fuzzyUrl.searchParams.set('fuzzy', query);
      const fuzzy = await scryfallFetch(fuzzyUrl.toString());
      if (fuzzy.name) names.add(fuzzy.name);
      // For split/adventure/transform names, the full card name is retained.
    } catch { /* no close fuzzy match is normal while the user is still typing */ }

    const payload = { data: [...names].slice(0, 10) };
    toCache(cacheKey, payload);
    res.json(payload);
  } catch (error) {
    res.status(502).json({ error: error.message || 'Kaartsuggesties ophalen is mislukt.' });
  }
});

app.get('/api/search', async (req, res) => {
  const query = String(req.query.q || '').trim();
  const limit = Math.min(175, Math.max(1, Number(req.query.limit) || 60));
  if (query.length < 2) return res.json({ data: [], has_more: false });

  try {
    // Quote-free text lets Scryfall search card names, rules text, set codes and more.
    let result = await searchScryfall(query, limit);
    // If a name-like query returns nothing, recover common typos with Scryfall's
    // fuzzy card-name endpoint and search the canonical name. Keep normal
    // Scryfall query syntax untouched when it already produced results.
    if (!result.data.length && !/[():]/.test(query)) {
      try {
        const fuzzyUrl = new URL(`${SCRYFALL_API}/cards/named`);
        fuzzyUrl.searchParams.set('fuzzy', query);
        const fuzzy = await scryfallFetch(fuzzyUrl.toString());
        if (fuzzy.name) result = await searchScryfall(`!"${fuzzy.name.replaceAll('"', '')}"`, limit);
      } catch { /* no close name match: return the original empty result */ }
    }
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message || 'Kaarten zoeken bij Scryfall is mislukt.' });
  }
});

app.post('/api/resolve', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const collectorNumber = String(req.body?.collector_number || '').trim();
  const setCode = String(req.body?.set_code || '').trim();
  const lang = String(req.body?.lang || '').trim();

  if (!name || !collectorNumber) {
    return res.status(400).json({ error: 'Vul zowel de kaartnaam als het collector number in.' });
  }

  const cleanName = name.replaceAll('"', '').replace(/[{}]/g, ' ').trim();
  const cleanNumber = collectorNumber.replace(/[{}]/g, '').trim();
  const parts = [`!"${cleanName}"`, `number:${cleanNumber}`];
  if (setCode) parts.push(`set:${setCode.toLowerCase()}`);
  if (lang) parts.push(`lang:${lang.toLowerCase()}`);

  try {
    const result = await searchScryfall(parts.join(' '), 60);
    const exact = result.data.filter((card) =>
      card.name.toLowerCase() === cleanName.toLowerCase() &&
      card.collector_number.toLowerCase() === cleanNumber.toLowerCase() &&
      (!setCode || card.set_code.toLowerCase() === setCode.toLowerCase())
    );
    res.json({ data: exact.length ? exact : result.data, exact: exact.length > 0 });
  } catch (error) {
    res.status(502).json({ error: error.message || 'De juiste kaartuitgave zoeken is mislukt.' });
  }
});

app.get('/api/card/:id', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Ongeldige Scryfall ID.' });
  const key = `card:${id}`;
  const cached = fromCache(key);
  if (cached) return res.json({ data: cached });

  try {
    const card = mapCard(await scryfallFetch(`${SCRYFALL_API}/cards/${encodeURIComponent(id)}`));
    toCache(key, card);
    res.json({ data: card });
  } catch (error) {
    res.status(error.status === 404 ? 404 : 502).json({ error: error.message || 'Kaart ophalen is mislukt.' });
  }
});

app.post('/api/cards/by-ids', async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
    .filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))];
  if (ids.length > 75) return res.status(400).json({ error: 'Vraag maximaal 75 kaarten tegelijk op.' });
  if (!ids.length) return res.json({ data: [] });

  const missing = ids.filter((id) => !fromCache(`card:${id}`));
  try {
    if (missing.length) {
      const identifiers = missing.map((id) => ({ id }));
      const result = await scryfallFetch(`${SCRYFALL_API}/cards/collection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers }),
      });
      for (const rawCard of result.data || []) {
        toCache(`card:${rawCard.id}`, mapCard(rawCard));
      }
    }

    const data = ids.map((id) => fromCache(`card:${id}`)).filter(Boolean);
    res.json({ data });
  } catch (error) {
    res.status(502).json({ error: error.message || 'Kaartgegevens ophalen is mislukt.' });
  }
});

// Serve the React app and API from this single Render service.
app.use(express.static(DIST_DIR, { maxAge: '1h', index: false }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(DIST_DIR, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ManaVault draait op poort ${PORT}`);
});
