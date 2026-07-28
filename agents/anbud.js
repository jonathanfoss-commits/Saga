/* Anbudsradaren (Doffin): daglig research av offentlige anbud. To skills i
 * nattskiftet: run() henter kunngjøringer fra Doffins offentlige API, forfilter
 * gratis i kode (CPV/nøkkelord/frist) og AI-screener de beste kandidatene til
 * go/no-go. drafts() lager fullt tilbudsutkast – men KUN for anbud eieren har
 * gitt klarsignal i appen (Kommando → Anbud). Levering av anbud er ALLTID
 * eierens manuelle handling (eier-gate: forpliktelse/utsendelse), og pris
 * settes aldri av agenten (eier-gate: pengebruk).
 *
 * Sannhetslaget: data/anbud/pipeline.json (statusmaskin), data/anbud/runs/
 * (daterte kjøringer), data/anbud/utkast/<id>.json (utkast til gjennomgang).
 * Statuser: vurdert → klarsignal (eier) → utkast_klart → levert (eier);
 * avvist (eier) og utløpt (frist passert) avslutter.
 *
 * Offentlig config: config/anbud.json (generiske CPV-kategorier – ikke
 * forretningsdata). Privat profil: data/anbud/profil.json i saga-data
 * (firmabeskrivelse, referanser, overstyring av cpvPrefixes/keywords).
 */
"use strict";
const path = require("path");
const { ROOT, dataPath, readJSON, writeJSON, llm, today, MOCK } = require("./lib/common");

const PIPELINE = () => dataPath("anbud", "pipeline.json");
const PORTAL = "https://dof-notices-prod-api.developer.azure-api.net/";

function loadCfg() {
  const cfg = readJSON(path.join(ROOT, "config", "anbud.json"), {});
  const profil = readJSON(dataPath("anbud", "profil.json"), {});
  /* Profilen kan overstyre søket (privat), men aldri fjerne takene */
  return {
    apiUrl: cfg.apiUrl, downloadUrl: cfg.downloadUrl,
    pageParam: cfg.pageParam || "page", pageSizeParam: cfg.pageSizeParam || "numHitsPerPage",
    daysBack: cfg.daysBack || 3, pageSize: cfg.pageSize || 100,
    maxPages: cfg.maxPages || 3, maxScreenPerNight: cfg.maxScreenPerNight || 8,
    maxDraftsPerNight: cfg.maxDraftsPerNight || 2,
    cpvPrefixes: profil.cpvPrefixes || cfg.cpvPrefixes || {},
    keywords: profil.keywords || cfg.keywords || [],
    profil,
  };
}

/* API-svaret er ikke formelt versjonert mot oss – normaliser defensivt og
 * kast aldri på ukjente felt. Uten id er kunngjøringen ubrukelig (ingen URL). */
function normalizeNotice(raw) {
  const n = raw || {};
  const id = n.noticeId || n.id || n.doffinReference || n.reference || null;
  if (!id) return null;
  const buyer = typeof n.buyerName === "string" ? n.buyerName
    : (n.buyer && typeof n.buyer === "object" && n.buyer.name) || (typeof n.buyer === "string" ? n.buyer : "");
  const first = (...c) => c.find((x) => typeof x === "string" && x) || "";
  return {
    id: String(id),
    title: first(n.title, n.heading, "(uten tittel)"),
    buyer,
    published: first(n.publishedDate, n.publicationDate, n.published).slice(0, 10),
    deadline: first(n.deadline, n.deadlineDate, n.tenderDeadline, n.submissionDeadline).slice(0, 10),
    cpv: [].concat(n.cpvCodes || n.cpv || []).map(String),
    description: first(n.description, n.shortDescription, n.summary).slice(0, 800),
    url: "https://doffin.no/notices/" + id,
  };
}

/* Gratis forfilter i kode: nye (ikke i pipeline), CPV-prefiks ELLER nøkkelord,
 * og frist som ikke er passert. AI ser kun det som overlever – det er slik
 * daglig research holder seg innenfor 200 kr-taket. */
function prefilter(notices, cfg, pipeline) {
  const seen = new Set((pipeline.items || []).map((i) => i.id));
  const prefixes = Object.values(cfg.cpvPrefixes || {}).flat();
  const kw = (cfg.keywords || []).map((k) => k.toLowerCase());
  const t = today();
  return notices.filter(Boolean).filter((n) => {
    if (seen.has(n.id)) return false;
    if (n.deadline && n.deadline < t) return false;
    const cpvHit = n.cpv.some((c) => prefixes.some((p) => c.startsWith(p)));
    const text = (n.title + " " + n.description).toLowerCase();
    const kwHit = kw.some((k) => text.includes(k));
    return cpvHit || kwHit;
  });
}

async function fetchDoffin(cfg) {
  const cutoff = new Date(Date.now() - cfg.daysBack * 86400000).toISOString().slice(0, 10);
  const out = [];
  for (let page = 1; page <= cfg.maxPages; page++) {
    const url = cfg.apiUrl + "?" + cfg.pageParam + "=" + page + "&" + cfg.pageSizeParam + "=" + cfg.pageSize;
    const res = await fetch(url, { headers: { "Ocp-Apim-Subscription-Key": process.env.DOFFIN_API_KEY, accept: "application/json" } });
    if (!res.ok) throw new Error("Doffin-API " + res.status + ": " + (await res.text()).slice(0, 200));
    const j = await res.json();
    const hits = (j.hits || j.notices || j.results || j.items || (Array.isArray(j) ? j : [])).map(normalizeNotice).filter(Boolean);
    out.push(...hits.filter((n) => !n.published || n.published >= cutoff));
    /* Stopp når siden er tom, ikke full, eller alt er eldre enn vinduet */
    if (!hits.length || hits.length < cfg.pageSize || hits.every((n) => n.published && n.published < cutoff)) break;
  }
  return out;
}

/* Deterministisk demo/test-data – alltid merket TEST, aldri ekte oppdragsgivere */
function mockNotices() {
  const plus = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  return [
    { id: "TEST-2026-001", title: "TEST: Ny nettside og designprofil for etat", buyer: "Testdirektoratet", published: today(), deadline: plus(21), cpv: ["72413000"], description: "TEST-kunngjøring: utvikling av nettsted med universell utforming og ny visuell profil.", url: "https://doffin.no/notices/TEST-2026-001" },
    { id: "TEST-2026-002", title: "TEST: Rammeavtale filmproduksjon", buyer: "Testkommunen", published: today(), deadline: plus(30), cpv: ["92111000"], description: "TEST-kunngjøring: rammeavtale for informasjonsfilmer og foto.", url: "https://doffin.no/notices/TEST-2026-002" },
    { id: "TEST-2026-003", title: "TEST: Konsulentbistand virksomhetsstrategi", buyer: "Testfylket", published: today(), deadline: plus(14), cpv: ["79410000"], description: "TEST-kunngjøring: rådgivning innen strategi og organisasjonsutvikling.", url: "https://doffin.no/notices/TEST-2026-003" },
  ];
}

const MOCK_SCREEN = JSON.stringify([
  { id: "TEST-2026-001", score: 82, anbefaling: "GÅ", hvorfor: "Treffer kjernen (nettside + design); overkommelig omfang." },
  { id: "TEST-2026-002", score: 65, anbefaling: "USIKKER", hvorfor: "Rammeavtale krever referanser på volum – sjekk kvalifikasjonskrav." },
  { id: "TEST-2026-003", score: 35, anbefaling: "DROPP", hvorfor: "Strategibistand på fylkesnivå krever team vi ikke har." },
]);

/* Robust JSON-uthenting fra LLM-svar (modellen kan pakke inn i prosa/```-blokker) */
function parseJsonArray(text) {
  const a = text.indexOf("["), b = text.lastIndexOf("]");
  if (a === -1 || b <= a) return null;
  try { return JSON.parse(text.slice(a, b + 1)); } catch { return null; }
}

function profileText(profil) {
  return profil && profil.beskrivelse
    ? `${profil.firma || "Firmaet"}: ${profil.beskrivelse}\nStyrker: ${(profil.styrker || []).join(", ") || "–"}\nReferanser: ${(profil.referanser || []).map((r) => (typeof r === "string" ? r : r.title || "")).join("; ") || "–"}`
    : "Leverer tjenester innen IT/digitalisering, design/kommunikasjon, film/foto/medieproduksjon og rådgivning. (Privat profil mangler – legg data/anbud/profil.json i datarepoet for skarpere vurderinger.)";
}

/* Frister ≤ 7 dager på anbud eieren følger er kritiske (vises også i fokus-modus) */
function criticalLines(pipeline) {
  const soon = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  return (pipeline.items || [])
    .filter((i) => ["klarsignal", "utkast_klart"].includes(i.status) && i.deadline && i.deadline <= soon)
    .map((i) => `⏱ Anbudsfrist ${i.deadline}: «${i.title}» (${i.status === "utkast_klart" ? "utkast klart – lever selv" : "venter på utkast"})`);
}

/* Skill 1 (mandat: research): hent + forfilter + AI-screening → pipeline */
async function run() {
  const cfg = loadCfg();
  const pipeline = readJSON(PIPELINE(), { schema: 1, items: [] });
  const t = today();
  /* Frist passert uten leveranse → utløpt (ærlig opprydding, aldri stille sletting) */
  for (const i of pipeline.items) {
    if (["vurdert", "klarsignal", "utkast_klart"].includes(i.status) && i.deadline && i.deadline < t) {
      i.status = "utløpt"; i.utløptAt = new Date().toISOString();
    }
  }

  const lines = [];
  let notices = [];
  if (MOCK) notices = mockNotices();
  else if (!process.env.DOFFIN_API_KEY) lines.push(`Doffin-søket er ikke konfigurert: legg inn secret DOFFIN_API_KEY (gratis abonnement: ${PORTAL}).`);
  else {
    try { notices = await fetchDoffin(cfg); }
    catch (e) { lines.push("Doffin-søket feilet i natt: " + e.message.slice(0, 160)); }
  }

  const candidates = prefilter(notices, cfg, pipeline).slice(0, cfg.maxScreenPerNight);
  let screened = 0, ga = 0;
  if (candidates.length) {
    const { text } = await llm({
      agent: "anbud",
      system: `Du er SAGAs anbudsrådgiver. Vurder offentlige anbud mot leverandørprofilen: realistisk vinnersjanse, omfang og kvalifikasjonskrav. Svar KUN med JSON-array: [{"id","score":0-100,"anbefaling":"GÅ"|"USIKKER"|"DROPP","hvorfor":"én setning på norsk"}]. Vær ærlig – DROPP er et godt svar.`,
      user: `LEVERANDØRPROFIL:\n${profileText(cfg.profil)}\n\nKANDIDATER:\n${JSON.stringify(candidates.map(({ id, title, buyer, deadline, cpv, description }) => ({ id, title, buyer, deadline, cpv, description })), null, 1)}\n\nVurderingen:`,
      mockText: MOCK_SCREEN,
    });
    const verdicts = parseJsonArray(text) || [];
    for (const c of candidates) {
      const v = verdicts.find((x) => x && x.id === c.id) || {};
      const item = {
        ...c, status: "vurdert", addedAt: new Date().toISOString(),
        score: typeof v.score === "number" ? v.score : null,
        anbefaling: ["GÅ", "USIKKER", "DROPP"].includes(v.anbefaling) ? v.anbefaling : "USIKKER",
        hvorfor: v.hvorfor || "AI-vurderingen kunne ikke tolkes – vurder selv.",
      };
      pipeline.items.unshift(item);
      screened++; if (item.anbefaling === "GÅ") ga++;
    }
  }
  pipeline.items = pipeline.items.slice(0, 300); /* eldst/avsluttet ryddes – git-historikken er arkivet */
  pipeline.updatedAt = new Date().toISOString();
  writeJSON(PIPELINE(), pipeline);
  writeJSON(dataPath("anbud", "runs", t + ".json"), {
    schema: 1, date: t, generatedAt: new Date().toISOString(), mode: MOCK ? "mock" : "live",
    fetched: notices.length, screened, ga,
  });

  if (screened) lines.unshift(`${screened} nye anbud vurdert (${ga} anbefalt GÅ) – gi klarsignal/avvis i appen under Anbud.`);
  else if (!lines.length) lines.push(`Ingen nye relevante anbud i natt (${notices.length} kunngjøringer sjekket).`);
  return { lines, critical: criticalLines(pipeline), screened, ga };
}

/* Full kunngjøringstekst (GET /public/v2/download/{doffinId}) gir bedre
 * utkast; feiler kallet brukes pipeline-dataene alene – aldri en stoppende feil. */
async function downloadNotice(cfg, id) {
  if (MOCK || !cfg.downloadUrl || !process.env.DOFFIN_API_KEY) return "";
  try {
    const res = await fetch(cfg.downloadUrl + encodeURIComponent(id), { headers: { "Ocp-Apim-Subscription-Key": process.env.DOFFIN_API_KEY, accept: "application/json" } });
    return res.ok ? (await res.text()).slice(0, 6000) : "";
  } catch { return ""; }
}

/* Skill 2 (mandat: utkast): fullt tilbudsutkast KUN for eier-klarsignal.
 * Utkastet er til gjennomgang – pris og levering er alltid eierens handling. */
async function drafts() {
  const cfg = loadCfg();
  const pipeline = readJSON(PIPELINE(), { schema: 1, items: [] });
  const ready = (pipeline.items || []).filter((i) => i.status === "klarsignal").slice(0, cfg.maxDraftsPerNight);
  const lines = [];
  for (const i of ready) {
    const fullText = await downloadNotice(cfg, i.id);
    const { text } = await llm({
      agent: "anbud-utkast",
      maxTokens: 3500,
      system: `Du er SAGAs anbudsskriver. Skriv et strukturert tilbudsutkast på norsk med seksjonene: Sammendrag, Forståelse av oppdraget, Løsningsforslag, Gjennomføring og fremdrift, Team og referanser, Spørsmål til oppdragsgiver, Sjekkliste før levering. Marker alt du ikke vet som [FYLL INN]. Pris skrives ALDRI – sett [EIER: pris settes av deg]. Vær konkret og nøktern; ingen påstander uten dekning i profilen.`,
      user: `LEVERANDØRPROFIL:\n${profileText(cfg.profil)}\n\nANBUDET:\n${JSON.stringify({ id: i.id, title: i.title, buyer: i.buyer, deadline: i.deadline, cpv: i.cpv, description: i.description, url: i.url }, null, 1)}${fullText ? "\n\nFULL KUNNGJØRING (utdrag fra Doffin):\n" + fullText : ""}\n\nTilbudsutkastet:`,
      mockText: `# Sammendrag\nTEST-utkast for «${i.title}». [FYLL INN]\n\n# Pris\n[EIER: pris settes av deg]`,
    });
    writeJSON(dataPath("anbud", "utkast", i.id + ".json"), {
      schema: 1, id: i.id, title: i.title, buyer: i.buyer, deadline: i.deadline, url: i.url,
      generatedAt: new Date().toISOString(), mode: MOCK ? "mock" : "live",
      note: "Utkast til EIERENS gjennomgang. Levering skjer alltid manuelt av eier (KGV/Mercell); pris settes av eier.",
      text,
    });
    i.status = "utkast_klart"; i.utkastAt = new Date().toISOString();
    lines.push(`Utkast klart: «${i.title}» (frist ${i.deadline || "ukjent"}) – les i appen, sett pris og lever selv.`);
  }
  if (ready.length) { pipeline.updatedAt = new Date().toISOString(); writeJSON(PIPELINE(), pipeline); }
  return { lines, drafted: ready.length };
}

module.exports = { run, drafts, _test: { normalizeNotice, prefilter, loadCfg, parseJsonArray } };
if (require.main === module) run().then((r) => drafts().then((d) => console.log("anbud ok:", r.screened, "vurdert,", d.drafted, "utkast"))).catch((e) => { console.error(e.message); process.exit(1); });
