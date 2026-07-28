/*
 * Anbudsradar-tester (Node, uten nettverk): mock-kjøring fyller pipeline med
 * vurderte TEST-anbud, utkast lages KUN etter eier-klarsignal, uten
 * DOFFIN_API_KEY sies det ærlig fra (ingen kall), og forfilteret holder
 * AI-kostnaden nede (CPV/nøkkelord/frist/dedup i ren kode).
 *
 * Run:  node tests/anbud.test.js
 */
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
let failures = 0;
function check(name, cond, detail) {
  console.log((cond ? "  ✅ " : "  ❌ ") + name + (cond ? "" : "  → " + JSON.stringify(detail)));
  if (!cond) failures++;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "saga-anbud-"));
/* Kjøres i barneprosess: agents/lib/common.js leser DATA_DIR ved require */
function runNode(script, env, dataDir) {
  return execFileSync("node", ["-e", script], {
    cwd: ROOT, encoding: "utf-8",
    env: { ...process.env, ANTHROPIC_API_KEY: "", MOCK_LLM: "", DOFFIN_API_KEY: "", ...env, DATA_DIR: dataDir },
  });
}
const runAgent = `require("./agents/anbud").run().then((r) => console.log(JSON.stringify(r)));`;
const runDrafts = `require("./agents/anbud").drafts().then((r) => console.log(JSON.stringify(r)));`;

/* 1: mock-kjøring → pipeline med vurderte TEST-anbud + datert kjøringslogg */
{
  const d = tmp();
  const out = JSON.parse(runNode(runAgent, { MOCK_LLM: "1" }, d));
  const pl = JSON.parse(fs.readFileSync(path.join(d, "anbud", "pipeline.json"), "utf-8"));
  check("mock: alle TEST-anbud screenes til status vurdert", pl.items.length === 3 && pl.items.every((i) => i.status === "vurdert" && i.id.startsWith("TEST-")), pl.items);
  check("mock: GÅ/USIKKER/DROPP + score + hvorfor fra AI-vurderingen", pl.items.some((i) => i.anbefaling === "GÅ") && pl.items.every((i) => i.anbefaling && i.hvorfor), pl.items);
  check("mock: brief-linje ber eieren gi klarsignal i appen", out.lines.join(" ").includes("klarsignal"), out.lines);
  check("mock: datert kjøringslogg i data/anbud/runs/", fs.existsSync(path.join(d, "anbud", "runs")), fs.readdirSync(path.join(d, "anbud")));

  /* 1b: samme natt på nytt → dedup, ingen dobbeltføring */
  JSON.parse(runNode(runAgent, { MOCK_LLM: "1" }, d));
  const pl2 = JSON.parse(fs.readFileSync(path.join(d, "anbud", "pipeline.json"), "utf-8"));
  check("mock: kjente anbud dedupes (ingen dobbeltføring)", pl2.items.length === 3, pl2.items.length);
}

/* 2: utkast lages KUN etter eier-klarsignal – og aldri med pris */
{
  const d = tmp();
  JSON.parse(runNode(runAgent, { MOCK_LLM: "1" }, d));
  const plPath = path.join(d, "anbud", "pipeline.json");
  let out = JSON.parse(runNode(runDrafts, { MOCK_LLM: "1" }, d));
  check("uten klarsignal: ingen utkast (eier-gaten holder)", out.drafted === 0 && !fs.existsSync(path.join(d, "anbud", "utkast")), out);

  const pl = JSON.parse(fs.readFileSync(plPath, "utf-8"));
  pl.items[0].status = "klarsignal"; /* eierens handling i appen (Truth) */
  fs.writeFileSync(plPath, JSON.stringify(pl, null, 2));
  out = JSON.parse(runNode(runDrafts, { MOCK_LLM: "1" }, d));
  const id = pl.items[0].id;
  const draft = JSON.parse(fs.readFileSync(path.join(d, "anbud", "utkast", id + ".json"), "utf-8"));
  const after = JSON.parse(fs.readFileSync(plPath, "utf-8"));
  check("klarsignal → utkastfil med eier-notat (levering/pris er eierens)", out.drafted === 1 && draft.note.includes("eier") && draft.text.includes("[EIER: pris settes av deg]"), draft);
  check("klarsignal → status utkast_klart med tidsstempel", after.items[0].status === "utkast_klart" && !!after.items[0].utkastAt, after.items[0]);
}

/* 3: live uten DOFFIN_API_KEY → ærlig instruks, ingen kall, ingen krasj */
{
  const d = tmp();
  const out = JSON.parse(runNode(runAgent, { ANTHROPIC_API_KEY: "sk-skal-ikke-brukes" }, d));
  check("uten DOFFIN_API_KEY: briefen sier hvordan nøkkelen skaffes", out.screened === 0 && out.lines.join(" ").includes("DOFFIN_API_KEY"), out);
}

/* 4: forfilteret (ren kode, null AI-kost): CPV-prefiks, nøkkelord, frist, dedup */
{
  const { _test } = require(path.join(ROOT, "agents", "anbud.js"));
  const cfg = { cpvPrefixes: { it: ["72"] }, keywords: ["film"] };
  const plus = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const mk = (id, cpv, title, deadline) => ({ id, cpv, title, description: "", deadline, url: "" });
  const notices = [
    mk("a", ["72413000"], "Nettsted", plus(10)),          /* CPV-treff */
    mk("b", ["45000000"], "Filmproduksjon", plus(10)),    /* nøkkelord-treff */
    mk("c", ["45000000"], "Veiarbeid", plus(10)),         /* irrelevant */
    mk("d", ["72413000"], "Utgått", plus(-1)),            /* frist passert */
    mk("e", ["72413000"], "Kjent", plus(10)),             /* allerede i pipeline */
  ];
  const got = _test.prefilter(notices, cfg, { items: [{ id: "e" }] }).map((n) => n.id);
  check("forfilter: CPV + nøkkelord inn, irrelevant/utløpt/kjent ut", JSON.stringify(got) === '["a","b"]', got);

  const n = _test.normalizeNotice({ noticeId: 42, heading: "T", buyer: { name: "Etat" }, deadlineDate: "2026-09-01T12:00:00Z", cpvCodes: [72413000] });
  check("normalisering tåler ukjente feltvarianter fra API-et", n.id === "42" && n.buyer === "Etat" && n.deadline === "2026-09-01" && n.cpv[0] === "72413000" && n.url.includes("/notices/42"), n);
  check("normalisering: uten id forkastes kunngjøringen", _test.normalizeNotice({ title: "x" }) === null, null);
}

/* 5: nattskiftet ende-til-ende (mock) → Anbud-seksjon og handling i briefen */
{
  const d = tmp();
  execFileSync("node", ["agents/night-shift.js"], {
    cwd: ROOT, encoding: "utf-8",
    env: { ...process.env, ANTHROPIC_API_KEY: "", DOFFIN_API_KEY: "", MOCK_LLM: "1", DATA_DIR: d },
  });
  const brief = JSON.parse(fs.readFileSync(path.join(d, "brief-latest.json"), "utf-8"));
  const sec = (brief.sections || []).find((s) => s.title === "Anbud (Doffin)");
  check("morgenbriefen har Anbud-seksjon med funn", !!sec && sec.lines.length > 0, brief.sections.map((s) => s.title));
  check("morgenbriefen ber eieren om klarsignal (handling)", JSON.stringify(brief.actions).includes("klarsignal"), brief.actions);
}

console.log(failures === 0 ? "\nALL ANBUD TESTS PASSED" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
