import type { CardRecord, Finish } from '../types';

// Frontend and Scryfall proxy are deployed together on the same Render service.
const API_BASE = '';

export function apiConfigured() {
  return true;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Serverfout (${response.status})`);
  return body as T;
}

export async function searchCards(q: string) {
  return request<{ data: CardRecord[]; has_more?: boolean }>(`/api/search?q=${encodeURIComponent(q)}&limit=60`);
}

export async function getCardSuggestions(q: string) {
  if (q.trim().length < 2) return [] as string[];
  const result = await request<{ data: string[] }>(`/api/suggest?q=${encodeURIComponent(q.trim())}`);
  return result.data || [];
}

export async function resolvePrint(query: {
  name: string;
  collector_number: string;
  set_code?: string;
  lang?: string;
}) {
  return request<{ data: CardRecord[]; exact: boolean }>('/api/resolve', {
    method: 'POST',
    body: JSON.stringify(query),
  });
}

export async function getCard(id: string) {
  return request<{ data: CardRecord }>(`/api/card/${encodeURIComponent(id)}`);
}

export async function getCardsByIds(ids: string[]) {
  if (!ids.length) return [] as CardRecord[];
  const result = await request<{ data: CardRecord[] }>('/api/cards/by-ids', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
  return result.data;
}

export function priceFor(card: CardRecord, finish: Finish = 'nonfoil') {
  const key = finish === 'foil' ? 'eur_foil' : finish === 'etched' ? 'eur_etched' : 'eur';
  const raw = card.prices?.[key];
  return raw ? Number(raw) : null;
}

export function euro(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR' }).format(value);
}
