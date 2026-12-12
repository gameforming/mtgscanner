import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const modelSpecs = [
  { file: 'PP-OCRv6_small_det.tar', expected: 'PP-OCRv6_small_det', minBytes: 1_000_000 },
  { file: 'PP-OCRv6_small_rec.tar', expected: 'PP-OCRv6_small_rec', minBytes: 3_000_000 },
];

function readTarEntries(buffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').split('\0')[0].trim();
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (!name || !Number.isFinite(size) || size < 0) throw new Error('Ongeldige TAR-header. Gebruik een ongecomprimeerd USTAR-archief.');
    const start = offset + 512;
    const end = start + size;
    if (end > buffer.length) throw new Error(`TAR-entry '${name}' is afgebroken.`);
    entries.set(path.basename(name), buffer.subarray(start, end));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

for (const spec of modelSpecs) {
  const modelPath = path.join(root, 'public', 'models', spec.file);
  let bytes;
  try { bytes = await fs.readFile(modelPath); }
  catch {
    throw new Error(`Model ontbreekt: public/models/${spec.file}. Upload beide PaddleOCR .tar-bestanden naar GitHub voordat Render bouwt.`);
  }
  if (bytes.length < spec.minBytes) throw new Error(`${spec.file} is onverwacht klein (${bytes.length} bytes). Controleer de upload.`);
  const entries = readTarEntries(bytes);
  if (!entries.has('inference.onnx') || !entries.has('inference.yml')) {
    throw new Error(`${spec.file} moet inference.onnx en inference.yml bevatten.`);
  }
  const yaml = entries.get('inference.yml').toString('utf8');
  const found = yaml.match(/^\s*model_name\s*:\s*["']?([^\s"'#]+)["']?\s*$/m)?.[1];
  if (found !== spec.expected) {
    throw new Error(`${spec.file}: verwacht model_name '${spec.expected}', gevonden '${found || 'geen'}'.`);
  }
  console.log(`OCR-model gecontroleerd: ${spec.file} (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`);
}

let runtimeEntry;
try { runtimeEntry = require.resolve('onnxruntime-web'); }
catch { runtimeEntry = path.join(root, 'node_modules', 'onnxruntime-web', 'dist', 'ort.min.js'); }
const runtimeCandidates = [path.join(root, 'node_modules', 'onnxruntime-web', 'dist'), path.dirname(runtimeEntry)];
let runtimeDist = runtimeCandidates[0];
for (const candidate of runtimeCandidates) {
  try {
    const names = await fs.readdir(candidate);
    if (names.some((name) => name.endsWith('.wasm'))) { runtimeDist = candidate; break; }
  } catch { /* try the next path */ }
}
const publicRuntime = path.join(root, 'public', 'onnxruntime-web');
await fs.mkdir(publicRuntime, { recursive: true });
const files = await fs.readdir(runtimeDist, { withFileTypes: true });
let copied = 0;
for (const file of files) {
  if (!file.isFile() || !/\.(?:wasm|mjs|js)$/i.test(file.name)) continue;
  await fs.copyFile(path.join(runtimeDist, file.name), path.join(publicRuntime, file.name));
  copied++;
}
if (!copied) throw new Error(`Geen ONNX Runtime WASM-bestanden gevonden in ${runtimeDist}. Controleer onnxruntime-web.`);
console.log(`ONNX Runtime browserbestanden gekopieerd: ${copied} bestanden naar public/onnxruntime-web/`);
