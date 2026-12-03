// Toscana F2F Location Finder — scarica ogni notte i luoghi della Toscana da OpenStreetMap
// e li salva nella cartella "data", che l'app legge in meno di un secondo.
// Viene eseguito in automatico da GitHub (file .github/workflows/pubblica.yml): non serve installare nulla.

import { mkdir, writeFile } from 'node:fs/promises';

const PROVINCE = [
  ['FI', '048'], ['PI', '050'], ['LI', '049'], ['LU', '046'], ['PT', '047'],
  ['PO', '100'], ['AR', '051'], ['SI', '052'], ['GR', '053'], ['MS', '045'],
];
const SERVER = (process.env.OVERPASS || 'https://overpass-api.de/api/interpreter,https://overpass.private.coffee/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter').split(',');
const SITO = process.env.SITO || '';              // indirizzo del sito già pubblicato (per riusare i dati del giorno prima)
const SOLO_PRECEDENTI = process.env.EVENTO === 'push'; // dopo un caricamento manuale: riusa i dati esistenti se ci sono
const NOMINATIM = process.env.NOMINATIM || 'https://nominatim.openstreetmap.org';
const SERPAPI = process.env.SERPAPI_URL || 'https://serpapi.com/search.json';
const UA = 'ToscanaF2F-LocationFinder/1.0 (GitHub Actions; aggiornamento notturno)';

// Solo i dati che servono all'app (contatti, indirizzo, orari, tipo di luogo)
const TENGO = ['name', 'brand', 'operator', 'brand:wikidata', 'operator:wikidata', 'shop', 'amenity', 'leisure', 'sport', 'healthcare',
  'addr:street', 'addr:place', 'addr:housenumber', 'addr:postcode', 'addr:city', 'addr:town', 'addr:village', 'addr:province',
  'phone', 'contact:phone', 'mobile', 'contact:mobile', 'phone:mobile', 'email', 'contact:email',
  'website', 'contact:website', 'url', 'opening_hours', 'indoor', 'building', 'climbing', 'natural', 'description', 'religion', 'tourism'];

const CATEGORIE =
  'nwr["shop"~"^(supermarket|mall|department_store)$"](area.c);' +
  'nwr["amenity"~"^(pharmacy|hospital|clinic|marketplace|conference_centre|exhibition_centre)$"](area.c);' +
  'nwr["healthcare"~"^(clinic|centre)$"](area.c);' +
  'nwr["leisure"~"^(fitness_centre|sports_centre)$"](area.c);' +
  'nwr["sport"="climbing"](area.c);';

const attesa = ms => new Promise(r => setTimeout(r, ms));

async function overpass(query) {
  let errore;
  for (let giro = 0; giro < 3; giro++) {
    for (const url of SERVER) {
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
          body: 'data=' + encodeURIComponent(query),
          signal: AbortSignal.timeout(900_000),
        });
        if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
        const j = await r.json();
        if (!Array.isArray(j.elements)) throw new Error(`${new URL(url).host}: risposta non valida`);
        if (j.remark && /error|timed out|out of memory/i.test(j.remark)) throw new Error(`${new URL(url).host}: ${j.remark}`);
        return j;
      } catch (e) {
        errore = e;
        console.log(`   ⚠ ${e.message} — provo il server successivo`);
        await attesa(10_000);
      }
    }
    console.log(`   ⏳ tutti i server occupati, nuovo giro tra ${60 * (giro + 1)} s`);
    await attesa(60_000 * (giro + 1));
  }
  throw errore;
}

async function scaricaProvincia(sigla, istat) {
  // Per ogni comune della provincia: prima il comune, poi i suoi luoghi.
  // Così ogni luogo sa in quale comune si trova (serve al filtro "Comune / città").
  const query = `[out:json][timeout:900];
area["ISO3166-2"="IT-${sigla}"]->.p;
(rel(area.p)["boundary"="administrative"]["admin_level"="8"]["ref:ISTAT"~"^${istat}"]; rel(area.p)["boundary"="administrative"]["admin_level"="8"][!"ref:ISTAT"];)->.confini;
.confini map_to_area->.comuni;
(${CATEGORIE.replaceAll('(area.c)', '(area.p)')})->.tutti;
(${CATEGORIE.replaceAll('(area.c)', '(area.comuni)')})->.dentro;
(.tutti; - .dentro;)->.orfani;
.orfani out tags center qt;
foreach.comuni->.c(
  .c out tags;
  (${CATEGORIE})->.r;
  .r out tags center qt;
);
.confini out tags center;`;
  const j = await overpass(query);
  const comuni = [], luoghi = [], visti = new Set();
  let comune = null;
  const confini = [];
  for (const e of j.elements) {
    if (e.type === 'relation') { // tutti i comuni, anche quelli con il confine "rotto" su OpenStreetMap
      if (e.tags?.name && e.center) confini.push({ c: e.tags['ref:ISTAT'] || 'nome:' + e.tags.name, n: e.tags.name, lat: e.center.lat, lon: e.center.lon });
      continue;
    }
    if (e.type === 'area') {
      comune = e.tags?.['ref:ISTAT'] || null;
      if (comune && e.tags?.name && !comuni.some(c => c[0] === comune)) comuni.push([comune, e.tags.name]);
      continue;
    }
    const id = `${e.type}/${e.id}`;
    if (visti.has(id)) continue;
    visti.add(id);
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (lat == null) continue;
    const g = e.tags || {};
    if (!(g.name || g.brand || g.operator)) continue;                                   // senza nome: non utile
    if (g.opening_hours === 'closed' || g.disused === 'yes' || (g.end_date && g.end_date < new Date().toISOString().slice(0, 10))) continue; // chiuso
    const t = {};
    for (const k of TENGO) if (g[k]) t[k] = g[k];
    luoghi.push([id, +lat.toFixed(6), +lon.toFixed(6), comune, t]);
  }
  if (!luoghi.length) throw new Error('nessun luogo ricevuto');
  // comuni mancanti (confine non utilizzabile come area): si aggiungono all'elenco
  for (const b of confini) if (!b.c.startsWith('nome:') && !comuni.some(c => c[0] === b.c || c[1] === b.n)) { comuni.push([b.c, b.n]); console.log(`   + comune ${b.n} aggiunto dall'elenco dei confini`); }
  // luoghi rimasti senza comune: per la città scritta nell'indirizzo, altrimenti per il centro comunale più vicino
  let assegnati = 0;
  for (const l of luoghi) {
    if (l[3]) continue;
    const citta = norm(l[4]['addr:city'] || '');
    const perNome = citta && (comuni.find(c => norm(c[1]) === citta) || confini.find(b => norm(b.n) === citta));
    let codice = perNome?.[0] || perNome?.c;
    if (!codice && confini.length) {
      const d = b => (b.lat - l[1]) ** 2 + ((b.lon - l[2]) * Math.cos(l[1] * Math.PI / 180)) ** 2;
      codice = confini.reduce((a, b) => (d(b) < d(a) ? b : a)).c;
      codice = comuni.find(c => c[0] === codice || c[1] === confini.find(b => b.c === codice)?.n)?.[0] || codice;
    }
    if (codice) { l[3] = codice; assegnati++; }
  }
  // comuni senza codice ISTAT su OpenStreetMap: si tengono solo se hanno ricevuto dei luoghi
  for (const b of confini) if (b.c.startsWith('nome:') && !comuni.some(c => c[1] === b.n) && luoghi.some(l => l[3] === b.c)) { comuni.push([b.c, b.n]); console.log(`   + comune ${b.n} aggiunto (senza codice ISTAT)`); }
  if (assegnati) console.log(`   + ${assegnati} luoghi assegnati al comune per indirizzo o vicinanza`);
  comuni.sort((a, b) => a[1].localeCompare(b[1], 'it'));
  return { u: new Date().toISOString(), s: sigla, c: comuni, p: luoghi };
}

async function precedente(sigla) {
  if (!SITO) return null;
  try {
    const r = await fetch(`${SITO}data/${sigla}.json?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j.p) && j.p.length ? j : null;
  } catch { return null; }
}



// ─────────────────────────────────────────────────────────────────────────────
// EVENTI: fiere, mercatini di Natale, congressi, mercati, eventi del vino e delle piante
//  • eventi.json (nella cartella principale del progetto): eventi inseriti a mano, sempre inclusi
//  • Google Events tramite SerpApi, se hai salvato la chiave SERPAPI_KEY nei "Secrets" di GitHub
// ─────────────────────────────────────────────────────────────────────────────
const NOMI_PROV = { FI: 'Firenze', PI: 'Pisa', LI: 'Livorno', LU: 'Lucca', PT: 'Pistoia', PO: 'Prato', AR: 'Arezzo', SI: 'Siena', GR: 'Grosseto', MS: 'Massa Carrara' };
const RICERCHE = ['mercatini di Natale', 'fiere', 'congressi e convegni', 'mercati e mostre mercato'];
const RICERCHE_PER_NOTTE = +(process.env.RICERCHE_PER_NOTTE || 8); // 8 a notte ≈ 240 al mese: rientra nel piano gratuito SerpApi (250)
const oggiISO = () => new Date().toISOString().slice(0, 10);

function tipoEvento(testo) {
  const t = testo.toLowerCase();
  if (/congress|convegn|conferenz|simposi|summit|seminari|giornate di studio|\bforum\b|corso ecm|\becm\b|\bmeeting\b/.test(t) && !/mercat|market|sagra|festa\b/.test(t)) return 'convegno';
  const show = /concert|spettacol|teatro|cinema|recital|musical|opera lirica|balletto|danza|cabaret|stand.?up|show\b|live\b|festival musical|blues|jazz|dj set/.test(t) && !/flower show|dog show|car show|horse show|cooking show|expo\b/.test(t);
  if (show && !/mercat|villaggio|market|fiera|bancarell/.test(t)) return 'spettacolo';
  if (/natal|christmas|babbo|presep|weihnacht|avvento|befana|capodanno/.test(t)) return 'natale';
  if (/\bvin[oi]\b|wine|degust|cantin|calici|enolog|enogastronom/.test(t)) return 'vino';
  if (/piant|fior|flower|\bplant|botanic|vivai|garden|giardin|florovivai|orchide/.test(t)) return 'piante';
  if (/fiera|expo\b|salone|\bfair\b|esposizion|mostra mercato|flower show|dog show|car show/.test(t)) return 'fiera';
  if (/mercat|market|sagra|antiquar|vintage|artigian|bancarell/.test(t)) return 'mercato';
  return 'evento';
}

const MESI = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function dateDa(testo) { // "Sat, Dec 5, 10 AM – Sun, Dec 20, 7 PM" → ['2026-12-05','2026-12-20']
  const trovate = [...String(testo).matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/gi)];
  if (!trovate.length) return null;
  const ora = new Date();
  const iso = m => {
    const mese = MESI[m[1].toLowerCase().slice(0, 3)], giorno = +m[2];
    let anno = ora.getUTCFullYear();
    if (mese < ora.getUTCMonth() - 2) anno++; // es. a dicembre, "Jan 6" è dell'anno dopo
    return `${anno}-${String(mese + 1).padStart(2, '0')}-${String(giorno).padStart(2, '0')}`;
  };
  const da = iso(trovate[0]), a = iso(trovate[trovate.length - 1]);
  return [da, a < da ? da : a];
}

async function geocodifica(indirizzo) { // Nominatim: 1 richiesta al secondo, con identificazione
  try {
    await attesa(1100);
    const r = await fetch(`${NOMINATIM}/search?format=jsonv2&limit=1&countrycodes=it&addressdetails=1&q=${encodeURIComponent(indirizzo)}`,
      { headers: { 'User-Agent': UA, 'Accept-Language': 'it' }, signal: AbortSignal.timeout(20_000) });
    const j = await r.json();
    if (!j[0]) return null;
    const lat = +j[0].lat, lon = +j[0].lon, a = j[0].address || {};
    if (lat < 42.2 || lat > 44.5 || lon < 9.6 || lon > 12.4) return null; // fuori dalla Toscana
    return { lat: +lat.toFixed(5), lon: +lon.toFixed(5), comune: a.city || a.town || a.village || a.municipality || '' };
  } catch { return null; }
}

const chiaveEvento = e => `${String(e.name).toLowerCase().replace(/[^a-z0-9à-ù]+/g, ' ').trim()}|${e.from}`;

// mercati fissi verificati (file mercati.json): si aggiunge la posizione sulla mappa se manca
async function aggiornaMercati() {
  console.log('\n▶ Mercati fissi (mercati.json)');
  let lista = [];
  try { lista = JSON.parse(await (await import('node:fs/promises')).readFile('mercati.json', 'utf8')); }
  catch (e) { console.log(e.code === 'ENOENT' ? '   ℹ nessun file mercati.json' : '   ⚠ mercati.json non valido: ' + e.message); return; }
  const out = [];
  for (const m of Array.isArray(lista) ? lista : []) {
    if (!m.nome || !m.prov || !m.comune) { console.log('   ⚠ mercato senza nome, provincia o comune: saltato'); continue; }
    if (m.lat == null || m.lon == null) {
      const g = await posizione(m.indirizzo ? `${m.indirizzo}, ${m.comune}` : m.comune, m.comune, m.prov);
      if (!g) { console.log(`   ⚠ posizione non trovata per "${m.nome}": aggiungi lat e lon`); continue; }
      Object.assign(m, { lat: g.lat, lon: g.lon });
      await attesa(1100);
    }
    out.push({ id: norm(m.nome).replace(/[^a-z0-9]+/g, '-'), ...m });
  }
  await writeFile('data/mercati.json', JSON.stringify({ u: new Date().toISOString(), m: out }));
  console.log(`   ✔ ${out.length} mercati fissi`);
}

async function aggiornaEventi(comuni) {
  console.log('\n▶ Eventi');
  const oggi = oggiISO(), eventi = new Map();
  // 1. eventi già pubblicati (si tengono finché non sono finiti)
  if (SITO) {
    try {
      const r = await fetch(`${SITO}data/eventi.json?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
      if (r.ok) for (const e of (await r.json()).e || []) if (e.auto && (e.to || e.from) >= oggi) { const k2 = tipoEvento(e.name); if (k2 !== 'evento') e.kind = k2; eventi.set(chiaveEvento(e), e); }
    } catch {}
  }
  console.log(`   ↺ ${eventi.size} eventi automatici ancora in corso`);
  // 2. eventi inseriti a mano nel file eventi.json
  let manuali = [];
  try { manuali = JSON.parse(await (await import('node:fs/promises')).readFile('eventi.json', 'utf8')); } catch (e) { if (e.code !== 'ENOENT') console.log('   ⚠ eventi.json non valido:', e.message); }
  for (const e of Array.isArray(manuali) ? manuali : []) {
    if (!e.name || !e.from || !e.prov) { console.log('   ⚠ evento manuale senza nome, data o provincia: saltato'); continue; }
    if ((e.to || e.from) < oggi) continue;
    if (e.lat == null || e.lon == null) {
      const g = await geocodifica(`${e.addr || ''} ${e.comune || ''} ${NOMI_PROV[e.prov] || ''}`);
      if (!g) { console.log(`   ⚠ indirizzo non trovato per "${e.name}": aggiungi lat e lon`); continue; }
      Object.assign(e, { lat: g.lat, lon: g.lon, comune: e.comune || g.comune });
    }
    eventi.set(chiaveEvento(e), { kind: tipoEvento(`${e.name} ${e.kind || ''}`) || 'fiera', ...e, manuale: true });
  }
  console.log(`   ✎ ${manuali.length || 0} eventi nel file eventi.json`);
  // 3. Google Events (SerpApi), a rotazione per restare nel piano gratuito
  const chiave = process.env.SERPAPI_KEY;
  if (chiave && SOLO_PRECEDENTI) console.log('   ℹ caricamento manuale: Google Events si aggiorna stanotte (risparmio le ricerche gratuite)');
  else if (chiave) {
    // oltre a Google Events, a rotazione: eventi pubblici di Facebook e post di Instagram indicizzati da Google
    const meseAnno = new Date().toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
    const tutte = Object.keys(NOMI_PROV).flatMap(p => [...RICERCHE.map(q => [p, `${q} ${NOMI_PROV[p]}`]),
      [p, `site:facebook.com/events ${NOMI_PROV[p]}`], [p, `site:instagram.com evento ${NOMI_PROV[p]} ${meseAnno}`]]);
    const nomiComuni = comuni.map(c => ({ n: c.n, k: norm(c.n), p: c.p })).filter(c => c.k.length > 3).sort((a, b) => b.k.length - a.k.length);
    const giorno = Math.floor(Date.now() / 864e5), inizio = (giorno * RICERCHE_PER_NOTTE) % tutte.length;
    for (let i = 0; i < RICERCHE_PER_NOTTE; i++) {
      const [prov, q] = tutte[(inizio + i) % tutte.length];
      if (q.startsWith('site:')) { await ricercaSocial(q, prov, eventi, oggi, chiave, nomiComuni); continue; }
      try {
        const r = await fetch(`${SERPAPI}?engine=google_events&hl=en&gl=it&q=${encodeURIComponent(q)}&api_key=${chiave}`, { signal: AbortSignal.timeout(60_000) });
        const j = await r.json();
        if (j.error) throw new Error(j.error);
        let nuovi = 0;
        for (const x of j.events_results || []) {
          const kind = tipoEvento(`${x.title} ${x.description || ''}`); // solo dall'evento stesso, non dalla ricerca
          const date = dateDa(x.date?.when || x.date?.start_date || '');
          if (!kind || !date || date[1] < oggi) continue;
          const ev = { name: x.title, kind, prov, from: date[0], to: date[1], time: x.date?.when || '', addr: (x.address || []).join(', '),
            site: x.link || x.ticket_info?.[0]?.link || '', venue: x.venue?.name || '', fonte: 'Google Events', auto: true, visto: oggi };
          const k = chiaveEvento(ev);
          if (eventi.has(k)) continue;
          const g = await geocodifica(ev.addr || `${ev.venue} ${NOMI_PROV[prov]}`);
          if (!g) continue;
          Object.assign(ev, { lat: g.lat, lon: g.lon, comune: g.comune });
          eventi.set(k, ev); nuovi++;
        }
        console.log(`   🔎 "${q}": ${nuovi} eventi nuovi`);
      } catch (e) { console.log(`   ⚠ "${q}": ${e.message}`); }
    }
  } else console.log('   ℹ SERPAPI_KEY non impostata: solo eventi inseriti a mano');
  // 4. radar: siti che raccolgono gli eventi della Toscana (gratis, senza limiti di ricerche)
  await radarEventi(eventi, oggi, comuni);
  const lista = [...eventi.values()].sort((a, b) => a.from.localeCompare(b.from));
  await writeFile('data/fonti-stato.json', JSON.stringify({ u: new Date().toISOString(), f: STATO_FONTI }));
  await writeFile('data/eventi.json', JSON.stringify({ u: new Date().toISOString(), e: lista }));
  console.log(`   ✔ ${lista.length} eventi salvati`);
}

// ─────────────────────────────────────────────────────────────────────────────
// CONTATTI DAI SITI UFFICIALI: per i luoghi senza telefono o email su OpenStreetMap,
// legge il loro sito web e prende SOLO i link espliciti "mailto:" e "tel:"
// (più le email scritte nella pagina con lo stesso dominio del sito). Mai dati inventati.
// ─────────────────────────────────────────────────────────────────────────────
const SITI_PER_NOTTE = +(process.env.SITI_PER_NOTTE || 500);
const ricontrollo = 30 * 864e5;
const chiaveSito = w => { try { const u = new URL(/^https?:\/\//i.test(w) ? w : 'https://' + w); return (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '')).toLowerCase(); } catch { return null; } };
const EMAIL_NO = /\.(png|jpe?g|gif|webp|svg)$|example\.|sentry|wixpress|domain\.com|email\.com|yourdomain|@2x/i;

async function pagina(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(12_000) });
  if (!r.ok || !/text\/html/i.test(r.headers.get('content-type') || '')) return null;
  const testo = (await r.text()).slice(0, 1_500_000);
  return { url: r.url, html: testo };
}
function estrai(html, host) {
  const dec = s => s.replace(/&#64;|&#x40;|%40/gi, '@').replace(/&amp;/g, '&');
  const h = dec(html), email = new Set(), tel = new Set();
  for (const m of h.matchAll(/href\s*=\s*["']\s*mailto:([^"'?\s]+)/gi)) email.add(decodeURIComponent(m[1]).toLowerCase());
  for (const m of h.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) { const e = m[0].toLowerCase(); if (host && e.endsWith('@' + host) || host && e.endsWith('.' + host)) email.add(e); }
  for (const m of h.matchAll(/href\s*=\s*["']\s*tel:([^"']+)/gi)) {
    const n = decodeURIComponent(m[1]).replace(/[^\d+]/g, '');
    if (n.replace(/\D/g, '').length >= 6 && n.replace(/\D/g, '').length <= 14) tel.add(n);
  }
  return { e: [...email].filter(e => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e) && !EMAIL_NO.test(e)).slice(0, 4), t: [...tel].slice(0, 4) };
}
async function contattiDelSito(sito) {
  const base = /^https?:\/\//i.test(sito) ? sito : 'https://' + sito;
  const home = await pagina(base);
  if (!home) return null;
  const host = new URL(home.url).hostname.replace(/^www\./, '');
  let trovati = estrai(home.html, host), fonte = home.url;
  if (!trovati.e.length || !trovati.t.length) { // prova la pagina "Contatti"
    const link = [...home.html.matchAll(/href\s*=\s*["']([^"'#]+)["'][^>]*>([^<]{0,60})</gi)]
      .find(m => /contatt|contact|dove-siamo|dove siamo|chi-siamo/i.test(m[1] + ' ' + m[2]));
    if (link) {
      try {
        const u = new URL(link[1], home.url);
        if (u.hostname.replace(/^www\./, '') === host) {
          const p = await pagina(u.href);
          if (p) { const t = estrai(p.html, host); if (t.e.length || t.t.length) { trovati = { e: [...new Set([...trovati.e, ...t.e])].slice(0, 4), t: [...new Set([...trovati.t, ...t.t])].slice(0, 4) }; fonte = p.url; } }
        }
      } catch {}
    }
  }
  return { ...trovati, p: fonte };
}

async function aggiornaContatti(province) {
  console.log('\n▶ Contatti dai siti ufficiali');
  let archivio = {};
  if (SITO) { try { const r = await fetch(`${SITO}data/contatti.json?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) }); if (r.ok) archivio = (await r.json()).s || {}; } catch {} }
  const usi = new Map(); // sito → quanti luoghi lo usano (per riconoscere i siti delle catene)
  for (const d of province) for (const [, , , , t] of d.p) {
    const w = t.website || t['contact:website'] || t.url || t['website:marchio']; if (!w) continue;
    const manca = !(t.email || t['contact:email']) || !(t.phone || t['contact:phone'] || t.mobile || t['contact:mobile']);
    const k = chiaveSito(w); if (!k) continue;
    const u = usi.get(k) || { w, n: 0, manca: false }; u.n += (w === t['website:marchio'] ? 4 : 1); u.manca ||= manca; usi.set(k, u);
  }
  const daFare = [...usi.entries()].filter(([k, u]) => u.manca && (!archivio[k] || Date.now() - Date.parse(archivio[k].d) > ricontrollo)).slice(0, SOLO_PRECEDENTI ? 0 : SITI_PER_NOTTE);
  console.log(`   ${usi.size} siti in archivio, ${daFare.length} da controllare stanotte`);
  let ok = 0, i = 0;
  const lavoratore = async () => {
    while (i < daFare.length) {
      const [k, u] = daFare[i++];
      try {
        const c = await contattiDelSito(u.w);
        archivio[k] = { e: c?.e || [], t: c?.t || [], p: c?.p || '', d: new Date().toISOString(), g: u.n > 3 ? 1 : 0 };
        if (c && (c.e.length || c.t.length)) ok++;
      } catch { archivio[k] = { e: [], t: [], p: '', d: new Date().toISOString(), g: u.n > 3 ? 1 : 0 }; }
    }
  };
  await Promise.all(Array.from({ length: 8 }, lavoratore));
  for (const [k, u] of usi) if (archivio[k]) archivio[k].g = u.n > 3 ? 1 : 0;
  for (const k of Object.keys(archivio)) if (!usi.has(k)) delete archivio[k]; // siti non più usati
  await writeFile('data/contatti.json', JSON.stringify({ u: new Date().toISOString(), s: archivio }));
  console.log(`   ✔ contatti trovati su ${ok} siti stanotte`);
}

// ─────────────────────────────────────────────────────────────────────────────
// INDIRIZZI: per i luoghi senza via su OpenStreetMap, la ricava dalla posizione GPS (Photon, OpenStreetMap)
// e la ricorda per 6 mesi. Così ogni scheda ha via, civico (se esiste), CAP e città.
// ─────────────────────────────────────────────────────────────────────────────
const INDIRIZZI_PER_NOTTE = +(process.env.INDIRIZZI_PER_NOTTE || 4000);
const PHOTON = process.env.PHOTON || 'https://photon.komoot.io';
const WIKIDATA = process.env.WIKIDATA || 'https://www.wikidata.org/w/api.php';
async function completaIndirizzi(province) {
  console.log('\n▶ Indirizzi');
  let archivio = {};
  if (SITO) { try { const r = await fetch(`${SITO}data/indirizzi.json?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) }); if (r.ok) archivio = (await r.json()).a || {}; } catch {} }
  const seiMesi = 180 * 864e5, daFare = [];
  const posto = (lat, lon) => `${lat.toFixed(5)},${lon.toFixed(5)}`;
  const applica = (t, a) => {
    if (!a || !a.s) return false;
    t['addr:street'] = a.s; if (a.h && !t['addr:housenumber']) t['addr:housenumber'] = a.h;
    if (a.p && !t['addr:postcode']) t['addr:postcode'] = a.p; if (a.c && !t['addr:city']) t['addr:city'] = a.c;
    t['addr:fonte'] = 'posizione'; return true;
  };
  let senza = 0;
  for (const d of province) for (const r of d.p) {
    const t = r[4]; if (t['addr:street'] || t['addr:place']) continue;
    senza++;
    const k = posto(r[1], r[2]), a = archivio[k];
    if (a && Date.now() - a.d < seiMesi) applica(t, a); else daFare.push(r);
  }
  const lista = SOLO_PRECEDENTI ? [] : daFare.slice(0, INDIRIZZI_PER_NOTTE);
  console.log(`   ${senza} luoghi senza via su OpenStreetMap, ${lista.length} da cercare stanotte`);
  let i = 0, ok = 0;
  const lavoratore = async () => {
    while (i < lista.length) {
      const r = lista[i++], k = posto(r[1], r[2]);
      try {
        const res = await fetch(`${PHOTON}/reverse?lat=${r[1]}&lon=${r[2]}&lang=it&limit=1`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
        const p = (await res.json()).features?.[0]?.properties || {};
        archivio[k] = { s: p.street || (p.type === 'street' ? p.name : '') || '', h: p.housenumber || '', p: p.postcode || '', c: p.city || p.locality || p.district || '', d: Date.now() };
        if (applica(r[4], archivio[k])) ok++;
      } catch {}
      await attesa(150); // uso moderato del servizio gratuito
    }
  };
  await Promise.all(Array.from({ length: 4 }, lavoratore));
  await writeFile('data/indirizzi.json', JSON.stringify({ u: new Date().toISOString(), a: archivio }));
  console.log(`   ✔ ${ok} indirizzi completati stanotte`);
}

// ─────────────────────────────────────────────────────────────────────────────
// CATENE: per i punti vendita senza sito né contatti (es. supermercati, farmacie di gruppo),
// prende dal registro pubblico Wikidata il sito ufficiale del marchio (e telefono/email se presenti).
// Nella scheda sono indicati come "contatto generale del marchio".
// ─────────────────────────────────────────────────────────────────────────────
async function contattiDelleCatene(province) {
  console.log('\n▶ Contatti delle catene');
  const ids = new Set();
  for (const d of province) for (const [, , , , t] of d.p) {
    const q = t['brand:wikidata'] || t['operator:wikidata'];
    if (q && /^Q\d+$/.test(q) && !(t.website || t['contact:website'] || t.url)) ids.add(q);
  }
  const marchi = {};
  const lista = [...ids];
  for (let i = 0; i < lista.length; i += 50) {
    try {
      const r = await fetch(`${WIKIDATA}?action=wbgetentities&props=claims&format=json&ids=${lista.slice(i, i + 50).join('|')}`,
        { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
      const j = await r.json();
      for (const [q, en] of Object.entries(j.entities || {})) {
        const v = p => en.claims?.[p]?.find(c => c.rank !== 'deprecated')?.mainsnak?.datavalue?.value;
        const web = v('P856'), tel = v('P1329'), mail = v('P968');
        marchi[q] = { w: typeof web === 'string' ? web : '', t: typeof tel === 'string' ? tel : '', e: typeof mail === 'string' ? mail.replace(/^mailto:/, '') : '' };
      }
    } catch (e) { console.log('   ⚠ Wikidata:', e.message); }
    await attesa(1000);
  }
  let n = 0;
  for (const d of province) for (const [, , , , t] of d.p) {
    const m = marchi[t['brand:wikidata'] || t['operator:wikidata']]; if (!m) continue;
    if (m.w && !(t.website || t['contact:website'] || t.url)) { t['website:marchio'] = m.w; n++; }
    if (m.t) t['phone:marchio'] = m.t;
    if (m.e) t['email:marchio'] = m.e;
  }
  console.log(`   ✔ ${Object.keys(marchi).length} marchi, ${n} punti vendita collegati al sito del marchio`);
}

// ─────────────────────────────────────────────────────────────────────────────
// RADAR EVENTI: ogni notte legge i siti che raccolgono gli eventi della Toscana e prende,
// per ogni evento futuro: nome, date, orari, indirizzo, comune, organizzatore e contatti pubblicati.
//  • eventiesagre.it (migliaia di eventi toscani: fiere, mercati, sagre, mostre mercato, spettacoli...)
//  • i siti elencati in fonti-eventi.json (se pubblicano gli eventi nel formato standard schema.org)
// Ogni evento conserva il link alla pagina da cui è stato preso. Nessun dato inventato.
// ─────────────────────────────────────────────────────────────────────────────
const RADAR_BASE = process.env.RADAR_BASE || 'https://www.eventiesagre.it';
const SIGLE = Object.keys(NOMI_PROV).join('|');
const htmlTesto = h => String(h)
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ')
  .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|td|dt|dd|section|article)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&apos;|&rsquo;/g, "'").replace(/&quot;/g, '"')
  .replace(/&egrave;/g, 'è').replace(/&agrave;/g, 'à').replace(/&ograve;/g, 'ò').replace(/&ugrave;/g, 'ù').replace(/&igrave;/g, 'ì').replace(/&eacute;/g, 'é')
  .replace(/[ \t]+/g, ' ').replace(/ *\n[\s]*/g, '\n');
const isoDa = s => { const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; };
const titoloBello = s => String(s).replace(/\s+/g, ' ').trim();

function leggiSchedaEventiesagre(html, url) {
  const t = htmlTesto(html);
  const iDove = t.search(/\bDate:|\bDal:|\bDove:/);                       // la scheda inizia da qui (evita menu e piè di pagina)
  if (iDove < 0) return null;
  const sch = t.slice(Math.max(0, iDove - 50));
  const dal = isoDa((sch.match(/\bDal:?\s*(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1]) || isoDa((sch.match(/\bIl:?\s*(\d{1,2}\/\d{1,2}\/\d{4})/) || [])[1]);
  if (!dal) return null;
  const al = isoDa((sch.match(/\bAl:?\s*(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1]) || dal;
  const dove = ((sch.match(/Dove:\s*([\s\S]*?)(?:\n\s*Contatti|\n\s*Fonte|Scheda Evento)/i) || [])[1] || '')
    .split('\n').map(x => x.trim()).filter(x => x && !/^logo comune$/i.test(x) && !/^toscana\s*-\s*italia$/i.test(x));
  const riga = (sch.match(/Scheda Evento([\s\S]{0,700})/i) || [])[1] || '';
  const cp = [...`${riga}\n${sch}`.matchAll(new RegExp(`([A-ZÀ-Ù][A-Za-zÀ-ù'.\\- ]{1,40}?)\\s*\\((${SIGLE})\\)`, 'g'))][0];
  if (!cp) return null;                                                     // non è in Toscana (o comune non indicato)
  cp[1] = cp[1].split(/\s[-–]\s|,\s*/).pop().trim();                       // "Teatro del Giglio - Lucca" → "Lucca"
  const ore = riga.match(/dalle ore (\d{1,2}[:.]\d{2})(?:\s*alle ore (\d{1,2}[:.]\d{2}))?/i);
  // contatti: solo dentro la scheda dell'evento, mai quelli del sito
  const hIni = html.search(/Dove:|Dal:|Date:/i), hSch = hIni >= 0 ? html.slice(hIni, hIni + 20000) : '';
  const bloccoHtml = (hSch.match(/Contatti([\s\S]*?)(?:Fonte|Scheda Evento)/i) || [])[1] || '';
  const bloccoTxt = (sch.match(/Contatti([\s\S]*?)(?:\n\s*Fonte|Scheda Evento|Evento Passato)/i) || [])[1] || '';
  const tel = [...bloccoTxt.matchAll(/(?:Tel\.?|Telefono|Cell\.?|Cellulare)\s*:?\s*([+\d][\d .\/-]{5,20}\d)/gi)].map(m => m[1].replace(/\s+/g, ' ').trim());
  const email = [...new Set([...hSch.matchAll(/mailto:([^"'?\s>]+)/gi), ...bloccoTxt.matchAll(/([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g)]
    .map(m => decodeURIComponent(m[1]).toLowerCase()).filter(e => !/eventiesagre/.test(e)))];
  const links = [...bloccoHtml.matchAll(/href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map(m => ({ h: m[1], t: m[2].replace(/<[^>]+>/g, '').trim() }));
  const web = (links.find(l => /sito/i.test(l.t) && /^https?:/.test(l.h) && !/eventiesagre|facebook|instagram/i.test(l.h)) || {}).h || '';
  const fb = (links.find(l => /facebook\.com/i.test(l.h)) || {}).h || '';
  const org = ((sch.match(/\n\s*Fonte\s*:?\s*\n?\s*([^\n]{2,90})/i) || [])[1] || '').replace(/Evento Passato.*$/i, '').trim();
  const nomeH1 = titoloBello(htmlTesto((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || ''));
  const slug = decodeURIComponent(url.split('/').pop().replace(/^\d+_/, '').replace(/\.html$/, '').replace(/\+/g, ' '));
  return {
    name: nomeH1 && nomeH1.length > 4 && nomeH1.length < 160 ? nomeH1 : slug, from: dal, to: al < dal ? dal : al,
    prov: cp[2], comune: cp[1].trim(), addr: [dove[0] || '', cp[1].trim()].filter(Boolean).join(', '),
    time: ore ? `dalle ${ore[1].replace('.', ':')}${ore[2] ? ' alle ' + ore[2].replace('.', ':') : ''}` : '',
    site: web || url, org: { n: org, web, phone: tel[0] || '', email: email[0] || '', fb },
    fonte: 'eventiesagre.it', fonteUrl: url,
  };
}

async function radarEventi(eventi, oggi, comuni = []) {
  console.log('\n▶ Radar eventi');
  const giaVisti = new Set([...eventi.values()].map(e => e.rid).filter(Boolean));
  const primaVolta = giaVisti.size < 100;
  const pagine = +(process.env.RADAR_PAGINE || (primaVolta ? 260 : 80));     // elenco: 10 eventi per pagina, i più recenti per primi
  const limite = new Date(Date.now() + 240 * 864e5).toISOString().slice(0, 10); // eventi fino a 8 mesi da oggi
  // 1) elenco degli eventi toscani (solo i collegamenti alle schede)
  const schede = new Map();
  for (let p = 0; p < pagine; p++) {
    const url = `${RADAR_BASE}/cerca/cat/sez/mesi/Toscana/prov/cit/rilib${p ? `/pag-${p}.htm` : ''}`;
    try {
      const pg = await pagina(url);
      if (!pg) break;
      let nuove = 0;
      for (const m of pg.html.matchAll(/href=["'](?:https?:\/\/www\.eventiesagre\.it)?(\/([A-Za-z_+%0-9]+)\/(\d{6,9})_[^"'#?]+\.html)["']/g)) {
        const [, perc, cat, id] = m;
        if (/^Itinerari/i.test(cat) || schede.has(id)) continue;           // escursioni e visite guidate: non servono al F2F
        schede.set(id, RADAR_BASE + perc); nuove++;
      }
      if (!nuove && p > 3) break;
    } catch (e) { console.log(`   ⚠ pagina elenco ${p}: ${e.message}`); }
    await attesa(400);
  }
  const daLeggere = [...schede.entries()].filter(([id]) => !giaVisti.has('eas-' + id));
  console.log(`   ${schede.size} eventi in elenco, ${daLeggere.length} schede nuove da leggere`);
  // 2) lettura delle schede nuove (3 alla volta, con pause)
  let i = 0, presi = 0, fuori = 0;
  const geo = new Map();
  const lavoratore = async () => {
    while (i < daLeggere.length) {
      const [id, url] = daLeggere[i++];
      try {
        const pg = await pagina(url);
        const e = pg && leggiSchedaEventiesagre(pg.html, url);
        if (!e || /calendario mensile|eventi e sagre regione/i.test(e.name)) { fuori++; continue; }
        if (e.to < oggi || e.from > limite) { fuori++; continue; }
        e.kind = tipoEvento(`${e.name} ${url.split('/')[3] || ''}`);
        e.rid = 'eas-' + id; e.auto = true; e.visto = oggi;
        if ((Date.parse(e.to) - Date.parse(e.from)) / 864e5 > 60) e.lungo = true;   // periodi lunghi: verificare i giorni sul sito
        const k = `${e.addr}|${e.comune}`;
        if (!geo.has(k)) geo.set(k, await posizione(`${e.addr}`, e.comune, e.prov));
        const g = geo.get(k); if (!g) { fuori++; continue; }
        Object.assign(e, g);
        eventi.set(chiaveEvento(e), e); presi++;
      } catch {}
      await attesa(300);
    }
  };
  await Promise.all(Array.from({ length: 3 }, lavoratore));
  console.log(`   ✔ ${presi} eventi nuovi dal radar (${fuori} scartati: passati, troppo lontani o fuori Toscana)`);
  STATO_FONTI.push({ fonte: 'eventiesagre.it', eventi: presi, metodo: 'lettore dedicato (solo eventi nuovi)', data: oggi });
  await fontiAggiuntive(eventi, oggi, limite, comuni);
}

// posizione sulla mappa: prima l'indirizzo, altrimenti il centro del comune (Photon, OpenStreetMap)
const centri = new Map();
async function posizione(indirizzo, comune, prov) {
  const cerca = async q => {
    try {
      const r = await fetch(`${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=1&bbox=9.6,42.2,12.4,44.5`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
      const f = (await r.json()).features?.[0];
      return f ? { lat: +f.geometry.coordinates[1].toFixed(5), lon: +f.geometry.coordinates[0].toFixed(5) } : null;
    } catch { return null; }
  };
  const viaUtile = indirizzo && norm(indirizzo) !== norm(comune) && !/^centro storico/i.test(indirizzo);
  const p = viaUtile ? await cerca(`${indirizzo}, ${prov}`) : null;
  if (p) return { ...p, approx: false };
  const k = `${comune}|${prov}`;
  if (!centri.has(k)) centri.set(k, await cerca(`${comune}, ${NOMI_PROV[prov]}, Toscana`));
  const c = centri.get(k);
  return c ? { ...c, approx: true } : null;
}
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

// eventi pubblicati sui social (Facebook, Instagram) e trovati da Google: si tengono solo se nel testo
// ci sono una data completa (con l'anno) e un comune toscano
async function ricercaSocial(q, prov, eventi, oggi, chiave, nomiComuni) {
  try {
    const r = await fetch(`${SERPAPI}?engine=google&google_domain=google.it&gl=it&hl=it&num=20&q=${encodeURIComponent(q)}&api_key=${chiave}`, { signal: AbortSignal.timeout(60_000) });
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    const social = /facebook/.test(q) ? 'Facebook' : 'Instagram';
    let nuovi = 0;
    for (const x of j.organic_results || []) {
      const titolo = String(x.title || '').replace(/\s*[|·–-]\s*(Facebook|Instagram).*$/i, '').replace(/^.*?on Instagram:\s*/i, '').replace(/^["“]|["”]$/g, '').trim();
      const testo = `${titolo}. ${x.snippet || ''} ${(x.rich_snippet?.top?.extensions || []).join(' ')}`;
      const date = dateDalTesto(testo);
      if (!titolo || titolo.length < 5 || !date || date[1] < oggi || date[0] > date[1]) continue;
      const c = nomiComuni.find(c => new RegExp(`(^|[^a-zà-ù])${c.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-zà-ù]|$)`, 'i').test(testo));
      if (!c) continue;
      const ev = { name: titolo.slice(0, 140), prov: c.p, comune: c.n, from: date[0], to: date[1], addr: '', site: x.link || '', fonteUrl: x.link || '',
        org: { n: '', web: '', phone: '', email: '', fb: social === 'Facebook' ? x.link || '' : '' }, fonte: `${social} (trovato con Google)`, auto: true, visto: oggi };
      const k = chiaveEvento(ev);
      if (eventi.has(k)) continue;
      const g = await posizione('', c.n, c.p); if (!g) continue;
      Object.assign(ev, g, { kind: tipoEvento(testo) });
      eventi.set(k, ev); nuovi++;
    }
    console.log(`   🔎 ${social} "${q}": ${nuovi} eventi nuovi`);
  } catch (e) { console.log(`   ⚠ "${q}": ${e.message}`); }
}

// altri siti (file fonti-eventi.json). Per ogni fonte prova, in ordine:
//  1. lettore dedicato (es. "tipo": "destinationflorence")
//  2. calendario WordPress "The Events Calendar" (API pubblica del sito)
//  3. file calendario .ics
//  4. eventi in formato standard schema.org nella pagina e nelle sue schede
//  5. solo se "lettura": "pagina": titolo, date e comune letti dal testo della scheda (regole severe)
const STATO_FONTI = [];
let FINE_FONTI = Infinity;
async function fontiAggiuntive(eventi, oggi, limite, comuni) {
  let fonti = [];
  try { fonti = JSON.parse(await (await import('node:fs/promises')).readFile('fonti-eventi.json', 'utf8')); } catch { return; }
  const nomiComuni = comuni.map(c => ({ n: c.n, k: norm(c.n), p: c.p })).filter(c => c.k.length > 3).sort((a, b) => b.k.length - a.k.length);
  const aggiungi = async (e, fonte) => {
    if (!e || !e.name || !e.from || !e.prov) return false;
    if ((e.to || e.from) < oggi || e.from > limite) return false;
    const g = await posizione(e.addr, e.comune, e.prov); if (!g) return false;
    Object.assign(e, g, { kind: tipoEvento(`${e.name} ${e.descr || ''} ${e.cat || ''}`), auto: true, visto: oggi, fonte });
    delete e.descr; delete e.cat;
    eventi.set(chiaveEvento(e), e); return true;
  };
  // tempo massimo per le fonti aggiuntive (il lavoro notturno deve restare sotto il limite di GitHub):
  // ogni notte si parte da una fonte diversa, così in pochi giorni tutte vengono lette
  const fineFonti = FINE_FONTI = Date.now() + +(process.env.FONTI_MINUTI || 30) * 60_000;
  const elenco = (Array.isArray(fonti) ? fonti : []).filter(f => f.attiva !== false);
  const giro = elenco.length ? Math.floor(Date.parse(oggi) / 864e5) % elenco.length : 0;
  const ordinate = [...elenco.slice(giro), ...elenco.slice(0, giro)];
  // schede già lette negli ultimi 7 giorni: non si rileggono (i loro eventi restano in archivio)
  const recenti = new Set([...eventi.values()].filter(e => e.fonteUrl && e.visto && (Date.parse(oggi) - Date.parse(e.visto)) < 7 * 864e5).map(e => e.fonteUrl));
  for (const f of ordinate) {
    const nome = f.nome || f.url || f.tipo;
    if (Date.now() > fineFonti) { console.log(`   ⏸ ${nome}: rimandata alla prossima notte (tempo esaurito)`); continue; }
    let presi = 0, metodo = '';
    try {
      if (f.tipo === 'destinationflorence') { metodo = 'lettore dedicato'; for (const e of await destinationFlorence(oggi, new Set([...eventi.values()].filter(e => e.fonteUrl && e.visto && (Date.parse(oggi) - Date.parse(e.visto)) < 7 * 864e5).map(e => e.fonteUrl)))) if (await aggiungi(e, 'Destination Florence (Comune di Firenze)')) presi++; }
      else if (f.url) {
        const host = new URL(f.url).hostname, base = new URL(f.url).origin;
        // 2. calendario WordPress
        const wp = await calendarioWordPress(base, oggi, f.prov);
        if (wp.length) { metodo = 'calendario WordPress'; for (const e of wp) if (await aggiungi(e, f.nome || host)) presi++; }
        else {
          const pg = await pagina(f.url);
          if (!pg) throw new Error('pagina non leggibile');
          // altre pagine dell'elenco (es. "elenchi": [...] oppure "pagine": 6 con "pagina": "...?page={n}")
          const elenchi = [...(f.elenchi || []), ...Array.from({ length: Math.max(0, (+f.pagine || 1) - 1) }, (_, i) => (f.pagina || '').replace('{n}', i + 1)).filter(Boolean)];
          for (const u of elenchi) { try { const p2 = await pagina(u); if (p2) pg.html += '\n' + p2.html; } catch {} await attesa(400); }
          // 3. file .ics collegato
          const ics = (pg.html.match(/href=["']([^"']+(?:\.ics|[?&]ical=1)[^"']*)["']/i) || [])[1];
          let lista = ics ? await calendarioIcs(new URL(ics, pg.url).href, f.prov, nomiComuni) : [];
          if (lista.length) metodo = 'file calendario .ics';
          // 4. formato standard nella pagina e nelle schede collegate
          if (!lista.length) {
            const link = [...new Set([...pg.html.matchAll(/href=["']([^"'#]+)["']/g)].map(m => { try { return new URL(m[1], pg.url).href; } catch { return null; } })
              .filter(u => u && new URL(u).hostname === host && u !== pg.url && !/\.(pdf|jpe?g|png|zip|docx?)$/i.test(u) && (f.filtro ? new RegExp(f.filtro, 'i').test(u) : /event|agenda|appuntament|manifestaz|spettacol|congress|convegn|fier|mercat|corso|corsi|formazione/i.test(new URL(u).pathname))))].slice(0, +(f.max ?? 40));
            const pagine = [pg];
            for (const u of link) { if (recenti.has(u)) continue; if (Date.now() > fineFonti) break; try { const p2 = await pagina(u); if (p2) pagine.push(p2); } catch {} await attesa(400); }
            // per ogni scheda: prima il formato standard, altrimenti (se permesso) la lettura del testo
            const metodi = new Set();
            for (const [n, p2] of pagine.entries()) {
              const std = eventiSchema(p2.html, p2.url, f.prov, nomiComuni);
              if (std.length) { metodi.add('formato standard'); for (const e of std) lista.push({ ...e, fonteUrl: p2.url }); continue; }
              if ((n > 0 || f.singola) && f.lettura === 'pagina') { const e = dalTesto(p2.html, p2.url, f, nomiComuni, oggi); if (e) { lista.push(e); metodi.add('lettura della pagina'); } }
            }
            metodo = [...metodi].join(' + ');
          }
          for (const e of lista) if (await aggiungi({ fonteUrl: e.fonteUrl || f.url, ...e }, f.nome || host)) presi++;
        }
      }
      console.log(`   ✔ ${nome}: ${presi} eventi${metodo ? ` (${metodo})` : ''}`);
    } catch (e) { console.log(`   ⚠ ${nome}: ${e.message}`); }
    STATO_FONTI.push({ fonte: nome, eventi: presi, metodo: metodo || 'nessun evento leggibile', data: oggi });
  }
}

// Destination Florence (portale turistico del Comune di Firenze): schede da mappa del sito
async function destinationFlorence(oggi, giaLette = new Set()) {
  const base = 'https://www.destinationflorence.com';
  const idx = await (await fetch(`${base}/sitemap.xml`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) })).text();
  const figli = [...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1].replace(/&amp;/g, '&'));
  const schede = [];
  for (const f of figli.length ? figli : [`${base}/sitemap.xml`]) {
    try {
      const x = await (await fetch(f, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) })).text();
      for (const m of x.matchAll(/<url>\s*<loc>([^<]*\/it\/eventi\/[^<]+)<\/loc>(?:\s*<lastmod>([^<]+)<\/lastmod>)?/g)) schede.push({ u: m[1], d: m[2] || '' });
    } catch {}
    await attesa(500);
  }
  // le più aggiornate per prime; massimo 400 schede a notte
  schede.sort((a, b) => b.d.localeCompare(a.d));
  const out = [];
  let lette = 0;
  // schede già lette nell'ultima settimana: si saltano (si rileggono ogni 7 giorni per gli aggiornamenti)
  for (const { u } of schede.filter(x => !giaLette.has(x.u)).slice(0, +(process.env.DFL_MAX || 120))) {
    if (Date.now() > FINE_FONTI) break;
    try { const pg = await pagina(u); if (pg) { out.push(...leggiDestinationFlorence(pg.html, u, oggi)); lette++; } } catch {}
    await attesa(400);
  }
  console.log(`   Destination Florence: ${schede.length} schede in mappa, ${lette} lette`);
  return out;
}
function leggiDestinationFlorence(html, url, oggi) {
  const t = htmlTesto(html);
  const titolo = titoloBello(htmlTesto((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || ''));
  if (!titolo) return [];
  const inizio = t.indexOf(titolo), corpo = t.slice(inizio >= 0 ? inizio : 0);
  const fine = corpo.search(/\n(?:Potrebbe interessarti|Ti potrebbe interessare|Scopri anche|Newsletter|Seguici)/i);
  const sch = fine > 0 ? corpo.slice(0, fine) : corpo.slice(0, 8000);
  const val = lab => (sch.match(new RegExp(`\\n${lab}\\s*\\n\\s*([^\\n]{2,120})`, 'i')) || [])[1]?.trim() || '';
  const comune = val('Comuni') || 'Firenze';
  const sitoWeb = ((html.slice(html.indexOf(titolo)).match(/Sito web[\s\S]{0,300}?href=["'](https?:[^"']+)["']/i) || [])[1]) || '';
  const htmlSch = html.slice(Math.max(0, html.indexOf(titolo)), html.indexOf(titolo) + 30000);
  const email = ((htmlSch.match(/mailto:([^"'?\s>]+)/i) || [])[1] || '').toLowerCase();
  const tel = ((htmlSch.match(/href=["']tel:([^"']+)["']/i) || [])[1] || '').trim();
  const pulisciMail = email && !/touristinfo@comune\.fi\.it/.test(email) ? email : '';
  const categoria = (sch.match(/\n(Fiere, Mercati, Sagre|Mostre|Teatro|Musica[^\n]*|Film Festival|Cinema[^\n]*|Convegni[^\n]*|Congressi[^\n]*|Feste[^\n]*|Sport[^\n]*)\n/i) || [])[1] || '';
  // ogni blocco "Quando" è un appuntamento (una pagina può averne più di uno, es. due piazze)
  const blocchi = sch.split(/\nQuando\s*\n/i);
  const out = [];
  for (let b = 1; b < blocchi.length; b++) {
    const prima = blocchi[b - 1].split('\n').map(x => x.trim()).filter(Boolean);
    const sotto = (prima.reverse().find(x => x.length > 6 && !/^ogni |^(prezzi|dove|ingresso)/i.test(x) && !/^\d/.test(x)) || '');
    const blocco = blocchi[b].split(/\n(?:Prezzi|Dove)\s*\n/i)[0];
    const dove = (blocchi[b].match(/\nDove\s*\n\s*([^\n]{2,120})/i) || [])[1]?.trim() || '';
    const date = [...blocco.matchAll(/(\d{2})\/(\d{2})\/(\d{4})/g)].map(m => `${m[3]}-${m[2]}-${m[1]}`);
    if (!date.length) continue;
    const ore = (blocco.match(/(\d{1,2}[:.]\d{2})\s*[-–]\s*(\d{1,2}[:.]\d{2})/) || []);
    const intervallo = /\bdal\b|\bal\b|fino al/i.test(blocco) && date.length === 2;
    const future = date.filter(d => d >= oggi).sort();
    const e = {
      name: blocchi.length > 2 && sotto ? sotto : titolo, prov: 'FI', comune, addr: dove ? `${dove}, ${comune}` : '',
      time: ore[1] ? `${ore[1]} – ${ore[2]}` : '', site: sitoWeb || url, fonteUrl: url, cat: categoria,
      org: { n: '', web: sitoWeb, phone: tel, email: pulisciMail, fb: '' }, rid: 'dfl-' + url.split('/').pop() + '-' + b,
    };
    if (intervallo) { e.from = date[0]; e.to = date[1]; if (e.to < oggi) continue; }
    else { if (!future.length) continue; e.from = future[0]; e.to = future[future.length - 1]; e.dates = future; }
    if ((Date.parse(e.to) - Date.parse(e.from)) / 864e5 > 60 && !e.dates) e.lungo = true;
    out.push(e);
  }
  return out;
}

// calendario WordPress "The Events Calendar": API pubblica /wp-json/tribe/events/v1/events
async function calendarioWordPress(base, oggi, provDefault) {
  try {
    const r = await fetch(`${base}/wp-json/tribe/events/v1/events?per_page=50&start_date=${oggi}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.events || []).map(x => {
      const v = x.venue || {}, o = [].concat(x.organizer || [])[0] || {};
      const cap = String(v.zip || ''), prov = ({ 50: 'FI', 56: 'PI', 57: 'LI', 55: 'LU', 51: 'PT', 59: 'PO', 52: 'AR', 53: 'SI', 58: 'GR', 54: 'MS' })[cap.slice(0, 2)] || provDefault;
      return { name: htmlTesto(x.title || '').trim(), from: String(x.start_date || '').slice(0, 10), to: String(x.end_date || '').slice(0, 10), prov, comune: v.city || NOMI_PROV[prov] || '',
        addr: [v.venue, v.address].filter(Boolean).join(', '), time: String(x.start_date || '').slice(11, 16) !== '00:00' ? `dalle ${String(x.start_date).slice(11, 16)}` : '',
        site: x.website || x.url, fonteUrl: x.url, descr: htmlTesto(x.excerpt || '').slice(0, 300),
        org: { n: htmlTesto(o.organizer || ''), web: o.website || '', phone: o.phone || '', email: o.email || '', fb: '' } };
    }).filter(e => e.prov);
  } catch { return []; }
}

// file calendario .ics
async function calendarioIcs(url, provDefault, nomiComuni) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
    const txt = (await r.text()).replace(/\r?\n[ \t]/g, '');
    const out = [];
    for (const blk of txt.split('BEGIN:VEVENT').slice(1)) {
      const v = k => ((blk.match(new RegExp(`\\n${k}[^:\\n]*:([^\\n]*)`)) || [])[1] || '').replace(/\\,/g, ',').replace(/\\n/g, ' ').trim();
      const d = s => (s.match(/(\d{4})(\d{2})(\d{2})/) || []).slice(1).join('-');
      const luogo = v('LOCATION'), cap = (luogo.match(/\b(5\d{4})\b/) || [])[1] || '';
      const c = nomiComuni.find(c => norm(luogo).includes(c.k));
      const prov = ({ 50: 'FI', 56: 'PI', 57: 'LI', 55: 'LU', 51: 'PT', 59: 'PO', 52: 'AR', 53: 'SI', 58: 'GR', 54: 'MS' })[cap.slice(0, 2)] || c?.p || provDefault;
      if (!prov) continue;
      out.push({ name: v('SUMMARY'), from: d(v('DTSTART')), to: d(v('DTEND')) || d(v('DTSTART')), prov, comune: c?.n || NOMI_PROV[prov], addr: luogo, site: v('URL') || url, fonteUrl: v('URL') || url, descr: v('DESCRIPTION').slice(0, 300), org: { n: v('ORGANIZER').replace(/^.*CN=([^;:]+).*$/, '$1'), web: '', phone: '', email: (v('ORGANIZER').match(/mailto:([^\s;]+)/i) || [])[1] || '', fb: '' } });
    }
    return out.filter(e => e.name && e.from);
  } catch { return []; }
}

// lettura del testo di una scheda (solo per le fonti con "lettura": "pagina"): regole severe
//  - titolo = intestazione principale della scheda
//  - date e comune cercati solo nel testo subito sotto il titolo (o nell'indirizzo della scheda)
//  - eventi solo online / webinar / FAD scartati
//  - telefono ed email presi solo se non sono quelli generici del sito (piè di pagina o stesso dominio)
const MESI_IT = { gennaio: 1, febbraio: 2, marzo: 3, aprile: 4, maggio: 5, giugno: 6, luglio: 7, agosto: 8, settembre: 9, ottobre: 10, novembre: 11, dicembre: 12 };
const MESI_ALTRI = { jan: 'gennaio', feb: 'febbraio', mar: 'marzo', apr: 'aprile', may: 'maggio', jun: 'giugno', jul: 'luglio', aug: 'agosto', sep: 'settembre', oct: 'ottobre', nov: 'novembre', dec: 'dicembre',
  gen: 'gennaio', mag: 'maggio', giu: 'giugno', lug: 'luglio', ago: 'agosto', set: 'settembre', ott: 'ottobre', dic: 'dicembre' };
function dateDalTesto(t) {
  // "20 Dec 2026", "20th December 2026", "20 dic. 2026" → "20 dicembre 2026"
  t = t.replace(/(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|gen|mag|giu|lug|ago|set|ott|dic)[a-z]*\.?(?=[\s,]+(?:20\d\d|\d{1,2}|$))/gi, (m, d, k) => `${d} ${MESI_ALTRI[k.toLowerCase()]}`)
       .replace(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d\d)/gi, (m, mm, d, y) => `${d} ${MESI_ALTRI[mm.slice(0, 3).toLowerCase()]} ${y}`);
  const mesi = Object.keys(MESI_IT).join('|'), z = n => String(n).padStart(2, '0'), M = x => MESI_IT[x.toLowerCase()];
  let m;
  // 14 novembre [2026] al 6 gennaio 2027 · 19 e 20 dicembre 2026 · 4-8 dicembre 2026
  if ((m = t.match(new RegExp(`(\\d{1,2})(?:°|º)?(?:\\s+(${mesi}))?(?:\\s+(20\\d\\d))?\\s*(?:-|–|al|e|fino al|until|to|through)\\s*(?:\\w+\\s+)?(\\d{1,2})\\s+(${mesi})\\s+(20\\d\\d)`, 'i')))) {
    const a2 = +m[6], m2 = M(m[5]), m1 = m[2] ? M(m[2]) : m2, a1 = m[3] ? +m[3] : (m1 > m2 ? a2 - 1 : a2);
    return [`${a1}-${z(m1)}-${z(m[1])}`, `${a2}-${z(m2)}-${z(m[4])}`];
  }
  if ((m = t.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d\d)\s*(?:-|–|al|>|→)\s*(\d{1,2})\/(\d{1,2})\/(20\d\d)\b/))) return [`${m[3]}-${z(m[2])}-${z(m[1])}`, `${m[6]}-${z(m[5])}-${z(m[4])}`];
  if ((m = t.match(new RegExp(`(\\d{1,2})(?:°|º)?\\s+(${mesi})\\s+(20\\d\\d)`, 'i')))) { const d = `${m[3]}-${z(M(m[2]))}-${z(m[1])}`; return [d, d]; }
  if ((m = t.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d\d)\b/))) { const d = `${m[3]}-${z(m[2])}-${z(m[1])}`; return [d, d]; }
  return null;
}
function dalTesto(html, url, f, nomiComuni, oggi) {
  const titolo = titoloBello(htmlTesto((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || ''));
  if (!titolo || titolo.length < 6) return null;
  const t = htmlTesto(html), i = t.indexOf(titolo);
  if (i < 0) return null;
  let vicino = t.slice(i, i + 1500);
  let date = dateDalTesto(vicino);
  if (!date) { vicino = t.slice(Math.max(0, i - 400), i + 1500); date = dateDalTesto(vicino); }
  if (!date || date[1] < oggi || date[0] > date[1]) return null;
  const parole = c => new RegExp(`(^|[^a-zà-ù])${c.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-zà-ù]|$)`, 'i');
  const percorso = decodeURIComponent(new URL(url).pathname).replace(/[-_/]+/g, ' ');
  let c = nomiComuni.find(c => parole(c).test(percorso)) || nomiComuni.find(c => parole(c).test(vicino));
  if (!c && /\b(online|on-line|webinar|fad|livestream|streaming|a distanza)\b/i.test(vicino)) return null;
  if (!c && f.prov) c = { n: f.comune || NOMI_PROV[f.prov], p: f.prov };
  if (!c) return null;
  const host = new URL(url).hostname.replace(/^www\./, '');
  const pos = Math.max(0, html.indexOf(titolo)), corpo = html.slice(pos, pos + 12000), piede = (html.match(/<footer[\s\S]*$/i) || [])[0] || (html.length > 15000 ? html.slice(-3000) : '');
  const email = ((corpo.match(/mailto:([^"'?\s>]+)/gi) || []).map(x => x.slice(7).toLowerCase()).find(x => !x.endsWith('@' + host) && !piede.includes(x))) || '';
  const tel = ((corpo.match(/href=["']tel:([^"']+)["']/gi) || []).map(x => x.replace(/^href=["']tel:|["']$/gi, '').trim()).find(x => !piede.includes(x))) || '';
  const sito = (corpo.match(/<a[^>]+href=["'](https?:[^"']+)["'][^>]*>[^<]{0,60}(?:organizza|sito ufficiale|sito dell'evento|sito web|maggiori informazioni)[^<]{0,40}</i) || [])[1] || '';
  const fascia = vicino.match(/\b(\d{1,2}[:.]\d{2})\s*(?:-|–|alle)\s*(\d{1,2}[:.]\d{2})\b/);
  const ore = fascia ? [0, `${fascia[1]} – ${fascia[2]}`] : vicino.match(/(?:ore|dalle)\s*(\d{1,2}[:.]\d{2})/i);
  const luogo = ((vicino.match(/\b(?:presso|sede|luogo|dove)\s*:?\s*([^\n]{4,90})/i) || [])[1] || (vicino.match(/((?:[^\n,]{2,60}[,–-]\s*)?\b(?:via|viale|piazza|piazzale|corso|largo|lungarno|borgo)\s[^\n,]{2,50})/i) || [])[1] || '').trim();
  return { name: titolo.slice(0, 160), from: date[0], to: date[1], prov: c.p, comune: c.n, addr: luogo && !/online|webinar/i.test(luogo) ? `${luogo}, ${c.n}` : '',
    time: ore ? (fascia ? ore[1] : `dalle ${ore[1].replace('.', ':')}`) : '', site: sito || url, fonteUrl: url, descr: vicino.slice(0, 300),
    lungo: (Date.parse(date[1]) - Date.parse(date[0])) / 864e5 > 60 || undefined,
    org: { n: f.organizzatore || '', web: sito, phone: tel, email, fb: '' } };
}

function eventiSchema(html, url, provDefault, nomiComuni = []) {
  const out = [];
  const visita = o => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(visita);
    const ty = [].concat(o['@type'] || []).join(' ');
    if (/Event|Festival/.test(ty) && o.startDate) {
      const g = s => (String(s || '').match(/\d{4}-\d{2}-\d{2}/) || [''])[0];
      const loc = [].concat(o.location || [])[0] || {}, a = typeof loc.address === 'object' ? loc.address : {};
      const cap = String(a.postalCode || '').trim(), comune = (typeof a.addressLocality === 'string' ? a.addressLocality : '') || '';
      const online = /Virtual/i.test([].concat(loc['@type'] || []).join(' ')) || /Online/i.test(String(o.eventAttendanceMode || '')) && !/Mixed/i.test(String(o.eventAttendanceMode || ''));
      const capToscana = cap && { 50: 'FI', 56: 'PI', 57: 'LI', 55: 'LU', 51: 'PT', 59: 'PO', 52: 'AR', 53: 'SI', 58: 'GR', 54: 'MS' }[cap.slice(0, 2)];
      if (online || (/^\d{5}$/.test(cap) && !capToscana)) { if (o['@graph']) visita(o['@graph']); return; } // online o fuori Toscana
      const cT = !capToscana && comune ? nomiComuni.find(c => c.k === norm(comune)) : null;
      if (!capToscana && !cT && comune && nomiComuni.length && !provDefault) { if (o['@graph']) visita(o['@graph']); return; } // comune fuori Toscana
      const prov = capToscana || cT?.p || provDefault;
      const org = [].concat(o.organizer || [])[0] || {};
      if (prov && g(o.startDate)) out.push({
        name: titoloBello(typeof o.name === 'string' ? o.name : ''), from: g(o.startDate), to: g(o.endDate) || g(o.startDate), prov, comune: comune || NOMI_PROV[prov],
        addr: [typeof loc.name === 'string' ? loc.name : '', typeof loc.address === 'string' ? loc.address : a.streetAddress || ''].filter(Boolean).join(', '),
        time: (String(o.startDate).match(/T(\d{2}:\d{2})/) || [])[1] ? `dalle ${String(o.startDate).match(/T(\d{2}:\d{2})/)[1]}` : '',
        site: typeof o.url === 'string' ? o.url : url,
        org: { n: typeof org.name === 'string' ? org.name : '', web: typeof org.url === 'string' ? org.url : '', phone: typeof org.telephone === 'string' ? org.telephone : '', email: typeof org.email === 'string' ? org.email.replace(/^mailto:/, '') : '' },
        descr: typeof o.description === 'string' ? o.description.slice(0, 300) : '',
      });
    }
    if (o['@graph']) visita(o['@graph']);
    if (o.itemListElement) visita([].concat(o.itemListElement).map(x => x.item || x));
    if (o.subEvent) visita(o.subEvent);
  };
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) { try { visita(JSON.parse(m[1])); } catch {} }
  return out.filter(e => e.name);
}

// ─── Programma principale ───
async function principale() {
  await mkdir('data', { recursive: true });
  const indice = { u: new Date().toISOString(), province: {} };
  const tuttiComuni = [];
  let mancanti = 0;
  const tutteLeProvince = [];

  for (const [sigla, istat] of PROVINCE) {
    console.log(`▶ Provincia ${sigla}`);
    let dati = SOLO_PRECEDENTI ? await precedente(sigla) : null;
    if (dati) console.log(`   ↺ riuso i dati già pubblicati (${dati.p.length} luoghi)`);
    if (!dati) {
      try {
        dati = await scaricaProvincia(sigla, istat);
        console.log(`   ✔ ${dati.p.length} luoghi in ${dati.c.length} comuni`);
      } catch (e) {
        console.log(`   ✖ download non riuscito (${e.message})`);
        dati = await precedente(sigla);
        if (dati) console.log(`   ↺ tengo i dati del giorno prima (${dati.p.length} luoghi)`);
      }
    }
    if (!dati) { mancanti++; continue; }
    dati.p = dati.p.filter(r => r[4].name || r[4].brand || r[4].operator);
    tutteLeProvince.push(dati);
    indice.province[sigla] = { u: dati.u, luoghi: dati.p.length };
    for (const [c, n] of dati.c) tuttiComuni.push({ n, c, p: sigla });
    await attesa(5_000); // rispetto per i server gratuiti
  }

  await completaIndirizzi(tutteLeProvince);   // ogni luogo con via, civico, CAP e città
  await contattiDelleCatene(tutteLeProvince); // supermercati, farmacie di catena ecc.: sito ufficiale del marchio
  await aggiornaContatti(tutteLeProvince);    // contatti letti dai siti ufficiali
  for (const d of tutteLeProvince) await writeFile(`data/${d.s}.json`, JSON.stringify(d));
  await aggiornaEventi(tuttiComuni);
  await aggiornaMercati();

  tuttiComuni.sort((a, b) => a.n.localeCompare(b.n, 'it'));
  await writeFile('data/comuni.json', JSON.stringify({ u: indice.u, d: tuttiComuni }));
  await writeFile('data/indice.json', JSON.stringify(indice, null, 1));
  console.log(`\nFatto: ${Object.keys(indice.province).length} province salvate, ${tuttiComuni.length} comuni.`);
  if (mancanti === PROVINCE.length) {
    console.log('Nessun dato disponibile: il sito resta com\'era.');
    process.exit(1);
  }

}
await principale();
