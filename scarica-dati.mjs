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
const TENGO = ['name', 'brand', 'operator', 'shop', 'amenity', 'leisure', 'sport', 'healthcare',
  'addr:street', 'addr:place', 'addr:housenumber', 'addr:postcode', 'addr:city', 'addr:town', 'addr:village', 'addr:province',
  'phone', 'contact:phone', 'mobile', 'contact:mobile', 'phone:mobile', 'email', 'contact:email',
  'website', 'contact:website', 'url', 'opening_hours'];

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
rel(area.p)["boundary"="administrative"]["admin_level"="8"]["ref:ISTAT"~"^${istat}"];
map_to_area->.comuni;
foreach.comuni->.c(
  .c out tags;
  (${CATEGORIE})->.r;
  .r out tags center qt;
);`;
  const j = await overpass(query);
  const comuni = [], luoghi = [], visti = new Set();
  let comune = null;
  for (const e of j.elements) {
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
    const t = {};
    for (const k of TENGO) if (e.tags?.[k]) t[k] = e.tags[k];
    luoghi.push([id, +lat.toFixed(6), +lon.toFixed(6), comune, t]);
  }
  if (!luoghi.length) throw new Error('nessun luogo ricevuto');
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
  if (/natal|christmas|babbo|presep|weihnacht|avvento/.test(t)) return 'natale';
  if (/congress|convegn|conferenz|summit|forum|simposi|meeting|workshop/.test(t)) return 'convegno';
  if (/\bvin[oi]\b|wine|degust|cantin|calici|enolog/.test(t)) return 'vino';
  if (/piant|fior|vivai|garden|giardin|florovivai|orchide/.test(t)) return 'piante';
  if (/fiera|expo|salone|fair|esposizion/.test(t)) return 'fiera';
  if (/mercat|market|sagra|antiquar|vintage|artigian/.test(t)) return 'mercato';
  return null; // concerti, spettacoli ecc.: non utili per il lavoro F2F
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

async function aggiornaEventi(comuni) {
  console.log('\n▶ Eventi');
  const oggi = oggiISO(), eventi = new Map();
  // 1. eventi già pubblicati (si tengono finché non sono finiti)
  if (SITO) {
    try {
      const r = await fetch(`${SITO}data/eventi.json?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
      if (r.ok) for (const e of (await r.json()).e || []) if (e.auto && (e.to || e.from) >= oggi) eventi.set(chiaveEvento(e), e);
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
    const tutte = Object.keys(NOMI_PROV).flatMap(p => RICERCHE.map(q => [p, `${q} ${NOMI_PROV[p]}`]));
    const giorno = Math.floor(Date.now() / 864e5), inizio = (giorno * RICERCHE_PER_NOTTE) % tutte.length;
    for (let i = 0; i < RICERCHE_PER_NOTTE; i++) {
      const [prov, q] = tutte[(inizio + i) % tutte.length];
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
  const lista = [...eventi.values()].sort((a, b) => a.from.localeCompare(b.from));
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
    const w = t.website || t['contact:website'] || t.url; if (!w) continue;
    const manca = !(t.email || t['contact:email']) || !(t.phone || t['contact:phone'] || t.mobile || t['contact:mobile']);
    const k = chiaveSito(w); if (!k) continue;
    const u = usi.get(k) || { w, n: 0, manca: false }; u.n++; u.manca ||= manca; usi.set(k, u);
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
    tutteLeProvince.push(dati);
    await writeFile(`data/${sigla}.json`, JSON.stringify(dati));
    indice.province[sigla] = { u: dati.u, luoghi: dati.p.length };
    for (const [c, n] of dati.c) tuttiComuni.push({ n, c, p: sigla });
    await attesa(5_000); // rispetto per i server gratuiti
  }

  await aggiornaEventi(tuttiComuni);
  await aggiornaContatti(tutteLeProvince);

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
