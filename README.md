# ManaVault — MTG Collection Scanner

Een mobile-first Magic: The Gathering collectie-app met accountlogin, Scryfall-printingcatalogus, kaartscanner, decklist-checker en collectie-overzicht.

## Architectuur

- **Frontend:** React + TypeScript + Vite. Publiceert als statische site op GitHub Pages.
- **Accounts en eigen collectie:** Supabase Auth + Postgres. Row Level Security zorgt dat een gebruiker alleen de eigen collectie kan lezen en wijzigen.
- **Kaartcatalogus:** Cloudflare Worker + D1. De Worker importeert Scryfall bulkdata en serveert zoekresultaten, kaartafbeeldings-URL's, namen, mana costs, oracle text, setcodes, collector numbers en andere kaartmetadata.
- **Afbeeldingen:** de catalogus bewaart de image-URL's uit Scryfall; de daadwerkelijke afbeeldingsbestanden blijven op de Scryfall image-CDN staan. Zo hoeft je eigen database niet onnodig alle kaartafbeeldingen te dupliceren.
- **Prijzen:** Scryfall-prijsvelden worden aan de exacte printing gekoppeld. De collectiepagina ververst verouderde prijsvelden in batches van maximaal 75 exacte Scryfall-ID's per API-call; het selecteren van een scan ververst de gekozen printing eveneens. De centrale catalogus cachet prijsverversingen 12 uur.

De persoonlijke collectie bewaart alleen de kleine gegevens die nodig zijn om je bezit te reconstrueren: `scryfall_id`, `finish`, `quantity` en tijdstempels. Kaartnaam, tekst, set, afbeelding en prijzen staan niet dubbel in Supabase. `finish` is noodzakelijk omdat dezelfde printing als non-foil, foil of etched kan bestaan. De scansessie wordt met de Supabase-RPC `add_collection_batch` atomair opgeteld, zodat gelijktijdige updates geen aantallen overschrijven.

## Scanner: kaartnummer en juiste printing

De scanner gebruikt browsercamera of een geüploade foto en Tesseract OCR. OCR leest de kaartnaam uit een uitsnede bovenaan en het collector number uit een aparte uitsnede van de kaartvoet, bijvoorbeeld `123/280`. De gebruiker kan de OCR-velden corrigeren. Vervolgens zoekt de API naar printings met zowel naam als collector number. Als meerdere sets overeenkomen, toont de app de uitgaven met afbeelding, set, kaartnummer en taal zodat je de juiste printing kunt kiezen. Een setcode is optioneel handmatig in te voeren; die staat niet altijd als leesbare tekst op de fysieke kaart.

De finish (non-foil, foil, etched) wordt ook geselecteerd voordat de kaart aan de scansessie wordt toegevoegd. Je kunt achter elkaar langs een stapel kaarten gaan: iedere herkende printing verschijnt eerst in een horizontale scanrij onderaan het scherm. Je controleert de volledige rij, verwijdert eventuele missers en gebruikt daarna één knop om alles in één batch op te slaan. Dubbele scans van dezelfde printing/finish worden samengevoegd tot één quantity-update. De finishkeuze voorkomt dat een normale kaart per ongeluk de foil-prijs krijgt.

## 1. Supabase instellen

1. Maak een project op [Supabase](https://supabase.com/).
2. Open **SQL Editor** en voer `supabase/schema.sql` volledig uit.
3. Open **Authentication → Providers → Email** en zorg dat e-mail/wachtwoord is ingeschakeld.
4. Open **Authentication → URL Configuration** en stel de Site URL in op je GitHub Pages-adres. Voeg ook `https://<gebruikersnaam>.github.io/<repo>/**` en `http://localhost:5173/**` toe aan de toegestane redirect-URL's.
5. Noteer bij **Project Settings → API** de Project URL en de anon/publishable key.
6. Maak in de project-root een `.env` bestand op basis van `.env.example`:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR_SUPABASE_ANON_KEY
VITE_API_BASE_URL=https://YOUR_WORKER_URL
```

Gebruik nooit de Supabase `service_role` key in de frontend. De anon/publishable key is bedoeld voor gebruik in de browser in combinatie met de ingestelde RLS policies.

## 2. Cloudflare kaartserver instellen

1. Maak een account op [Cloudflare](https://dash.cloudflare.com/).
2. Open een terminal in de map `worker` en installeer de dependencies:

```bash
cd worker
npm install
npx wrangler login
```

3. Maak de D1 database:

```bash
npx wrangler d1 create mana-vault-cards
```

4. Cloudflare toont een `database_id`. Plak die in `worker/wrangler.toml` op de plek van `REPLACE_WITH_YOUR_D1_DATABASE_ID`.
5. Maak de tabellen en indexen:

```bash
npx wrangler d1 execute mana-vault-cards --remote --file=./schema.sql
```

6. Zet een eigen import-token als Worker secret. Gebruik een lang willekeurig wachtwoord/token:

```bash
npx wrangler secret put IMPORT_TOKEN
```

7. Deploy de Worker:

```bash
npx wrangler deploy
```

Je Worker-URL lijkt op `https://mana-vault-api.<jouw-subdomein>.workers.dev`. Zet deze URL als `VITE_API_BASE_URL` in het root `.env` bestand en later als GitHub Actions secret.

### Scryfall bulkdata importeren

De import haalt de actuele bulk-download-URL op via Scryfall. Bestandsnamen/URLs worden dus niet hardcoded. De streamende importer verwerkt JSONL/gzip waar beschikbaar en ondersteunt ook de JSON-array downloadvariant.

Stel in je terminal in de `worker` map de Worker URL en hetzelfde import-token in.

macOS / Linux:

```bash
export MANA_VAULT_API_URL=https://mana-vault-api.<jouw-subdomein>.workers.dev
export MANA_VAULT_IMPORT_TOKEN='HETZELFDE_TOKEN_DAT_JE_BIJ_WRANGLER_SECRET_PUT_GEBRUIKTE'
npm run import:default
```

Windows PowerShell:

```powershell
$env:MANA_VAULT_API_URL="https://mana-vault-api.<jouw-subdomein>.workers.dev"
$env:MANA_VAULT_IMPORT_TOKEN="HETZELFDE_TOKEN_DAT_JE_BIJ_WRANGLER_SECRET_PUT_GEBRUIKTE"
npm run import:default
```

- `npm run import:default` importeert alle printings in de standaard Scryfall-selectie (Engels, of de gedrukte taal wanneer een kaart alleen in die taal beschikbaar is).
- `npm run import:all` importeert printings in alle talen. Dit is groter en vraagt meer databaseopslag.

Begin met `default_cards` om de app te testen. Je kunt later `all_cards` uitvoeren om de catalogus uit te breiden. De import is upsert-gebaseerd en kan opnieuw worden uitgevoerd.

**Opslaggrenzen:** Cloudflare D1 biedt maximaal 500 MB per database op Free en 10 GB op Workers Paid. Supabase Free heeft 500 MB databasequota; Pro start met 8 GB disk en kan autoschalen. De app heeft geen hardcoded limiet van 150.000 of 33 miljoen kaarten. De interface laadt de collectie in pagina's van 60 rijen. Supabase bewaart één rij per unieke printing + finish met een quantity-veld; miljoenen exemplaren van dezelfde kaart gebruiken dus niet miljoenen rijen. De echte bovengrens is de opslag/compute-quota van je Supabase-plan en het aantal unieke printings. Zie de actuele planlimieten voordat je een miljoenen-rijenproject publiek uitrolt.

## 3. Lokaal testen

In de root van het project:

```bash
npm install
cp .env.example .env
# Vul de drie VITE_ variabelen in
npm run dev
```

Open de Vite-URL die in de terminal verschijnt. De camera vereist HTTPS of localhost en toestemming voor cameragebruik. Op mobiel kun je ook een foto uploaden.

## 4. Op GitHub zetten en automatisch publiceren

1. Maak op GitHub een lege repository, bijvoorbeeld `mana-vault`.
2. Commit en push alle bestanden uit deze map naar de `main` branch.
3. Open **Settings → Pages** en kies **GitHub Actions** als source.
4. Open **Settings → Secrets and variables → Actions** en voeg deze repository secrets toe:

| Secret | Waarde |
|---|---|
| `VITE_SUPABASE_URL` | Supabase Project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase anon/publishable key |
| `VITE_API_BASE_URL` | Cloudflare Worker URL |

5. Push naar `main` of start de workflow **Deploy ManaVault to GitHub Pages** handmatig vanuit **Actions**.

De workflow detecteert de GitHub-repositorynaam automatisch en zet daarmee de juiste Vite base path voor GitHub Pages.

## API endpoints

| Methode | Endpoint | Functie |
|---|---|---|
| GET | `/api/health` | Catalogusstatus en aantal kaartrecords |
| GET | `/api/search?q=...` | Zoeken in naam, set, nummer en oracle text |
| POST | `/api/resolve` | Exacte printing zoeken op naam + collector number (+ optionele setcode/taal) |
| GET | `/api/card/{scryfall_id}` | Kaartmetadata en prijsverversing via Scryfall Card API |
| POST | `/api/cards/by-ids` | Metadata van een batch Scryfall-ID's ophalen |
| POST | `/api/admin/import` | Beveiligde bulkimport, vereist `Authorization: Bearer <IMPORT_TOKEN>` |

De frontend gebruikt daarnaast de Supabase-RPC `add_collection_batch(items)` om de bevestigde scanrij in één veilige transactie op te tellen.

## Prijsdata: belangrijke nuance

De app gebruikt de Scryfall-prijsvelden als marketplace-prijsindicatie en toont EUR als standaard (`eur`, `eur_foil`, `eur_etched`) voor exact die printing en finish. Scryfall beschrijft deze waarden als dagelijkse schattingen/marktwaarden van aangesloten aanbieders; dit is dus marktdata, maar geen realtime orderboek of gegarandeerde verkoopprijs. De API-refresh loopt via de server, niet rechtstreeks vanuit elke browser. De scanner en collectiepagina halen prijsvelden via Scryfall Card API-lookups op (de collectie doet dit per batch van maximaal 75 printings); de Worker cachet die prijs 12 uur om onnodige API-calls te voorkomen. De collectiepagina gebruikt de laatst geïmporteerde catalogusprijs totdat de kaart opnieuw is ververst. Marketplace-prijzen zijn indicaties, geen gegarandeerde verkoopprijs of realtime bieding; conditie, taal, verzending en daadwerkelijke verkoopprijs kunnen afwijken.

## Wat zit al in deze starter

- E-mail/wachtwoord account aanmaken en inloggen.
- Eigen collectie laden en synchroniseren per gebruiker.
- Collectie zoeken (over de hele collectie), filteren op kleur en sorteren op naam, datum, waarde of aantal. De collectie wordt in pagina's van 60 kaarten geladen.
- Camera- en foto-uploadscanner met aparte OCR-uitsneden voor kaartnaam en collector number onderaan de kaart.
- Horizontale scanrij onderaan het scherm: eerst alle kaarten nalopen, daarna in één batch bevestigen en toevoegen.
- Exacte printing-kandidaten met set, collector number, taal en afbeelding.
- Finishkeuze (non-foil / foil / etched) en toevoegen aan Supabase.
- Decklist plakken en namen laten controleren tegen de kaartcatalogus.
- Collectiestatistieken, kleurverdeling en topkaarten op waarde.
- Mobile-first layout en GitHub Pages deployment workflow.

## Bekende MVP-grenzen

- OCR is een hulpmiddel en geen garantie: reflectie, sleeves, kleine nummers en oude kaarten kunnen handmatige correctie vragen.
- Set-symboolherkenning is nog geen automatische visuele classificatie. Daarom is de set optioneel te filteren en kiest de gebruiker bij meerdere matches de juiste uitgave.
- Deck checker controleert in deze eerste versie kaartnamen tegen de catalogus; het controleert nog geen format legality, commander rules, sideboard-structuur of ontbrekende kaarten in je eigen collectie.
- Bulkimport moet eerst uitgevoerd zijn voordat zoeken/scannen de volledige catalogus kan doorzoeken.
