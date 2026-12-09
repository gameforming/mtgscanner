import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import readline from 'node:readline';
import { parser } from 'stream-json';
import { streamArray } from 'stream-json/streamers/StreamArray.js';

const bulkType = process.argv[2] || 'default_cards';
const apiUrl = process.env.MANA_VAULT_API_URL?.replace(/\/$/, '');
const importToken = process.env.MANA_VAULT_IMPORT_TOKEN;
const batchSize = 100;

if (!['default_cards', 'all_cards'].includes(bulkType)) {
  console.error('Gebruik: node scripts/import-scryfall.mjs default_cards|all_cards');
  process.exit(1);
}
if (!apiUrl || !importToken) {
  console.error('Stel MANA_VAULT_API_URL en MANA_VAULT_IMPORT_TOKEN in.');
  process.exit(1);
}

async function sendBatch(cards, bulkUpdatedAt) {
  if (!cards.length) return 0;
  const response = await fetch(`${apiUrl}/api/admin/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${importToken}` },
    body: JSON.stringify({ cards, bulk_updated_at: bulkUpdatedAt }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Catalog import HTTP ${response.status}: ${result.error || 'onbekende fout'}`);
  return Number(result.imported || 0);
}

async function main() {
  console.log(`Scryfall bulk metadata ophalen (${bulkType})…`);
  const metaResponse = await fetch('https://api.scryfall.com/bulk-data', {
    headers: { 'Accept': 'application/json', 'User-Agent': 'ManaVault-MTG-Scanner/0.1 (bulk catalog sync)' },
  });
  if (!metaResponse.ok) throw new Error(`Scryfall bulk metadata gaf HTTP ${metaResponse.status}`);
  const metadata = await metaResponse.json();
  const item = metadata.data?.find((entry) => entry.type === bulkType);
  if (!item) throw new Error(`Bulkbestand ${bulkType} niet gevonden in Scryfall metadata.`);
  const downloadUrl = item.jsonl_download_uri || item.download_uri;
  if (!downloadUrl) throw new Error('Geen download-URL gevonden in Scryfall metadata.');

  console.log(`Download en streaming import starten: ${item.name || bulkType}`);
  const downloadResponse = await fetch(downloadUrl, {
    headers: { 'Accept': 'application/json;q=0.9,*/*;q=0.8', 'User-Agent': 'ManaVault-MTG-Scanner/0.1 (bulk catalog sync)' },
  });
  if (!downloadResponse.ok || !downloadResponse.body) throw new Error(`Bulkdownload gaf HTTP ${downloadResponse.status}`);
  const source = Readable.fromWeb(downloadResponse.body);
  const contentStream = downloadUrl.endsWith('.gz') ? source.pipe(createGunzip()) : source;
  const isJsonl = Boolean(item.jsonl_download_uri) || /\.jsonl(?:\.gz)?$/i.test(downloadUrl);
  let batch = [];
  let imported = 0;
  let seen = 0;

  async function queueCard(card) {
    if (!card?.id || !card?.name || !card?.collector_number) return;
    batch.push(card);
    seen += 1;
    if (batch.length >= batchSize) {
      imported += await sendBatch(batch, item.updated_at || new Date().toISOString());
      batch = [];
      if (imported && imported % 5000 < batchSize) console.log(`${imported.toLocaleString('en-US')} kaartuitgaven geïmporteerd…`);
    }
  }

  if (isJsonl) {
    const lines = readline.createInterface({ input: contentStream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      await queueCard(JSON.parse(line));
    }
  } else {
    const arrayStream = contentStream.pipe(parser()).pipe(streamArray());
    for await (const entry of arrayStream) await queueCard(entry.value);
  }

  if (batch.length) imported += await sendBatch(batch, item.updated_at || new Date().toISOString());
  console.log(`Klaar. ${imported.toLocaleString('en-US')} kaartuitgaven geïmporteerd uit ${bulkType}.`);
  console.log(`Scryfall bulk bijgewerkt: ${item.updated_at || 'onbekend'}. Records gelezen: ${seen.toLocaleString('en-US')}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
