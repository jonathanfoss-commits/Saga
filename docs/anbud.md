# Anbudsradaren – daglig research av offentlige anbud (Doffin)

Nattskiftet researcher [Doffin](https://doffin.no) hver natt (04:00 og 10:00 UTC),
finner anbud som treffer porteføljens fagområder, AI-vurderer dem til go/no-go –
og utvikler fullt tilbudsutkast **kun** for anbud eieren har gitt klarsignal.
Levering av anbud og prissetting er ALLTID eierens manuelle handling
(eier-gate: forpliktelse/utsendelse/pengebruk).

## Flyten

```
Doffin API ──(gratis søk)──▶ forfilter i kode ──(1 AI-kall)──▶ go/no-go
     │        CPV/nøkkelord/frist/dedup          score + hvorfor
     ▼
data/anbud/pipeline.json (saga-data)
     │
     ├─ status «vurdert» ──▶ appen (Kommando → Anbud): eieren gir
     │                        ✅ klarsignal eller ✕ avvis (Truth-laget)
     ├─ status «klarsignal» ──▶ neste natt: fullt tilbudsutkast
     │                          → data/anbud/utkast/<id>.json
     ├─ status «utkast_klart» ──▶ eieren leser utkastet i appen,
     │                            setter pris og leverer SELV (KGV/Mercell)
     └─ frist passert ──▶ status «utløpt» (ærlig opprydding)
```

To skills i nattskiftet (`agents/anbud.js`):

- **anbudsradar** (mandat `research`): henter kunngjøringer publisert siste
  `daysBack` dager, forfilter gratis i ren kode, én batchet AI-screening av de
  opptil `maxScreenPerNight` beste kandidatene.
- **anbudsutkast** (mandat `utkast`): tilbudsutkast for opptil
  `maxDraftsPerNight` klarsignal-anbud pr. natt. Utkastet markerer alt ukjent
  som `[FYLL INN]` og skriver aldri pris (`[EIER: pris settes av deg]`).

Kostnadsdisiplin: Doffin-søket er gratis; AI brukes kun på screening (én kall)
og utkast (maks to). Alt bokføres i `data/agent-costs.json` under samme harde
månedstak som resten av nattskiftet (`config/budget.json`).

## Oppsett

1. **DOFFIN_API_KEY** (gratis): registrer deg på
   [Doffins API-portal](https://dof-notices-prod-api.developer.azure-api.net/),
   opprett et abonnement på Public-API-et og legg nøkkelen som secret
   `DOFFIN_API_KEY` i kode-repoet (Settings → Secrets → Actions). Uten nøkkel
   sier morgenbriefen ærlig fra – aldri en stille feil.
2. **Privat anbudsprofil** (anbefalt): `data/anbud/profil.json` i saga-data gir
   skarpere vurderinger og bedre utkast. Forretningsdata hører hjemme DER, aldri
   i dette offentlige repoet (docs/privacy-audit.md):

```json
{
  "schema": 1,
  "firma": "…",
  "beskrivelse": "Hva firmaet leverer, kapasitet, geografi.",
  "styrker": ["…"],
  "referanser": ["Kunde/prosjekt: hva som ble levert"],
  "cpvPrefixes": { "valgfritt": ["overstyrer config/anbud.json"] },
  "keywords": ["valgfritt – overstyrer config/anbud.json"]
}
```

## API-endepunktene (verifisert mot portalen 28.07.2026)

Portalen (`dof-notices-prod-api.developer.azure-api.net`) er kun dokumentasjon
og nøkkelutstedelse – selve kallene går til:

- `GET https://api.doffin.no/public/v2/search` – søk/liste over kunngjøringer
- `GET https://api.doffin.no/public/v2/download/{doffinId}` – full kunngjøring
  (brukes av utkast-skillen for bedre kontekst)

Begge med header `Ocp-Apim-Subscription-Key: <DOFFIN_API_KEY>`. Parameternavn
for paginering står i `config/anbud.json` (`pageParam`/`pageSizeParam`) og kan
justeres uten kodeendring om API-et avviker.

## Søkekontrakten (offentlig config)

`config/anbud.json` holder de GENERISKE kategoriene (CPV-prefikser for
IT/digitalisering, design/kommunikasjon, film/foto/media, rådgivning – hele
Norge) og takene. API-svaret normaliseres defensivt (`normalizeNotice`); feiler
API-et eller endrer form, lander en ærlig feilmelding i morgenbriefen i stedet
for et stille hull.

## Kontrakter som håndheves i test (tests/anbud.test.js)

- Utkast lages ALDRI uten eier-klarsignal, og aldri med pris.
- Uten DOFFIN_API_KEY: ærlig instruks i briefen, ingen kall.
- Forfilteret (CPV/nøkkelord/frist/dedup) kjører i ren kode – null AI-kost.
- Mock-kjøring er deterministisk og alltid merket TEST.
