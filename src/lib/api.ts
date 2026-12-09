import type { CardRecord, Finish } from '../types';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '');

export function apiConfigured() {
  return Boolean(API_BASE && !API_BASE.includes('YOUR_WORKER_URL'));
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (!API_BASE || API_BASE.includes('YOUR_WORKER_URL')) {
    throw new Error('De kaartserver is nog niet ingesteld. Volg de Cloudflare-stappen in README.md.');
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Serverfout (${response.status})`);
  return body as T;
}

export async function searchCards(q: string) {
  return request<{ data: CardRecord[] }>(`/api/search?q=${encodeURIComponent(q)}&limit=60`);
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
