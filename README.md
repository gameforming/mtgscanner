# ManaVault — MTG Collection Scanner

**Eén repository. Eén Render-service. Eén Supabase-project.**

Geen Cloudflare, geen D1-database, geen bulkimport en geen aparte API-URL.

## Zo zet je hem online

### 1. Supabase koppelen

1. Maak een project op [supabase.com](https://supabase.com/).
2. Open **SQL Editor**.
3. Open `supabase/schema.sql` uit deze repository, kopieer alles en voer het uit in Supabase.
4. Open **Authentication → Providers → Email** en zet e-mail/wachtwoord aan.
5. Open **Project Settings → API** en kopieer de **Project URL** en de **anon/publishable key**. Gebruik nooit de `service_role` key.

### 2. Alles naar GitHub uploaden

1. Maak op [github.com](https://github.com/) een nieuwe lege repository.
2. Upload **alle bestanden en mappen uit deze projectmap** naar de hoofdmap van die repository. Dus ook `src`, `public`, `supabase`, `server.js`, `package.json` en `render.yaml`.
3. Zorg dat `package.json` in de hoofdmap van GitHub staat, niet in een extra map eronder.

### 3. GitHub aan Render koppelen

1. Ga naar [render.com](https://render.com/) en kies **New → Blueprint**.
2. Koppel GitHub en selecteer je ManaVault-repository.
3. Render leest `render.yaml` en maakt één Node Web Service aan.
4. Vul bij de gevraagde environment variables in:
   - `VITE_SUPABASE_URL` = jouw Supabase Project URL.
   - `VITE_SUPABASE_ANON_KEY` = jouw Supabase anon/publishable key.
5. Kies **Apply**. Render installeert de packages, bouwt de app en start de server.

Klaar. Je krijgt één website-adres op `*.onrender.com`. Als je later bestanden naar GitHub pusht, bouwt Render de app opnieuw.

### 4. Supabase login-adres instellen

Zodra Render je website heeft gepubliceerd:

1. Kopieer je Render website-adres, bijvoorbeeld `https://manavault-mtg-scanner.onrender.com`.
2. Ga in Supabase naar **Authentication → URL Configuration**.
3. Zet dat adres bij **Site URL**.
4. Voeg hetzelfde adres toe bij **Redirect URLs**.

Daarna kunnen gebruikers een account maken en op meerdere apparaten met hetzelfde account inloggen.

---

## Wat doet de Render-server?

De frontend en de Scryfall-server draaien samen als één Render-service. De browser praat alleen met `/api` op dezelfde website. De Render-server haalt kaartgegevens bij Scryfall op, zet de kaartgegevens om naar het formaat van ManaVault en cachet veelgebruikte antwoorden tijdelijk. Je hoeft geen kaartcatalogus te importeren of een tweede server aan te maken.

De server levert kaartnaam, set, collector number, mana cost, oracle text/abilities, afbeeldingen, kleuren, uitvoering en Scryfall-prijzen voor de exacte printing. De prijs wordt getoond in euro's en gebruikt de juiste prijs per uitvoering (non-foil, foil of etched).

**Prijsdata:** dit zijn Scryfall-marktindicaties, geen gegarandeerde verkoopprijs of realtime biedingen. Scryfall werkt prijsvelden periodiek bij. Zie [Scryfall API-gebruik](https://scryfall.com/docs/api) en de [Scryfall API FAQ](https://scryfall.com/docs/faqs/i-m-having-trouble-accessing-the-scryfall-api-or-i-m-blocked-17).

## Wat wordt waar opgeslagen?

- **Supabase Auth:** e-mailadres en beveiligde accountgegevens.
- **Supabase `collection`:** alleen de gebruiker-ID, Scryfall-ID, finish en quantity. Geen kaartafbeeldingen of volledige kaarttekst.
- **Scryfall via Render:** kaartgegevens, abilities, afbeeldingen en prijsindicaties. De Render-server cachet API-antwoorden tijdelijk; je hoeft geen eigen kaartendatabase te beheren.

De collectie heeft één database-rij per unieke combinatie van gebruiker + Scryfall-printing + finish. Dubbele exemplaren verhogen alleen `quantity`. De scanrij wordt met één Supabase-functie in één batch toegevoegd.

## Wat zit erin?

- E-mail/wachtwoord accounts via Supabase.
- Collectie per gebruiker, gesynchroniseerd tussen apparaten.
- Zoeken, kleurfilters en sorteren.
- Kaarten herkennen met camera of foto.
- OCR leest zowel kaartnaam als collector number onderaan de kaart.
- Printing-kandidaten tonen set, nummer, taal en afbeelding.
- Meerdere kaarten achter elkaar scannen; ze verschijnen eerst in de controle-rij onderaan.
- Kaarten uit de rij verwijderen/controleren en daarna met één knop gezamenlijk toevoegen.
- Dubbele kaarten worden automatisch samengevoegd tot een quantity.
- Deck checker en extra collectie-tools.
- Mobile-first ontwerp.

## Lokaal starten (optioneel)

```bash
npm install
```

Kopieer `.env.example` naar `.env`, vul je twee Supabase-waarden in en start:

```bash
npm run dev
```

Open de lokale URL die Vite toont. De camera werkt op localhost of op een website met HTTPS.

## Veelgestelde vragen

**Moet ik GitHub Pages aanzetten?** Nee. Render host de volledige app en de API samen. GitHub is de plek waar je de bestanden bewaart.

**Moet ik Cloudflare of een aparte Render API maken?** Nee. Er is één Render Web Service.

**Moet ik een bulkbestand downloaden of importeren?** Nee. De Render-server haalt kaartgegevens op wanneer de app ze nodig heeft en cachet die antwoorden.

**Waar komen afbeeldingen vandaan?** De kaartafbeeldingen worden via Scryfall's afbeeldings-URL's getoond. De app slaat geen kopieën van de afbeeldingen in Supabase op.

**Hoe nauwkeurig is de scanner?** OCR leest de naam en het collector number uit de foto. Bij meerdere mogelijke printings controleer je de lijst met matches. De app voegt niets toe totdat je de volledige scanrij bevestigt.

**Wordt de collectie publiek?** Nee. De Supabase Row Level Security-regels beperken lezen en wijzigen tot de ingelogde gebruiker die de collectie bezit.
