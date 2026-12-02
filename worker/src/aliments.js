// ── RECHERCHE D'ALIMENTS DE MARQUE ───────────────────────────────────────────
// Cherche dans Open Food Facts (plus de 3 millions de produits, toutes les
// marques du commerce) pour la recherche du journal, ex : « avoine chocolat
// bjorg ». Deux moteurs sont interrogés en même temps :
//   - search.openfoodfacts.org, le nouveau moteur, rapide et tolérant aux fautes ;
//   - l'ancienne recherche de world.openfoodfacts.org, plus lente mais qui
//     complète quand le premier rate un produit.
// Les résultats sont fusionnés, classés selon les mots tapés (nom + marque),
// et gardés en cache une journée pour répondre tout de suite la fois suivante.
//
// Quand les mots tapés ne sont pas ceux des paquets (« patate », « steak
// haché 5 », une faute de frappe…), une IA propose en même temps 2 ou 3
// formulations « comme sur l'emballage » ; si la première passe trouve peu de
// produits qui correspondent vraiment, on cherche aussi avec ces formulations.
//
//   GET /aliments?q=avoine chocolat bjorg → { produits: [{ nom, marque, kcal, prot, gluc, fib, lip, ... }] }

import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import * as z from 'zod/v4';

const UA = 'CalTrack/1.0 (https://tijiii.github.io)';
const TIMEOUT_MS = 5000;
const IA_TIMEOUT_MS = 4000;
const TIMEOUT_2E_PASSE_MS = 3500;
const ASSEZ_BONS = 6; // au-delà, la première passe suffit et on n'attend pas l'IA
const CACHE_TTL = 86400;
const MAX_RESULTS = 30;
const MOTS_VIDES = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'au', 'aux', 'et', 'en', 'a']);

// Mots du quotidien → mots des fiches produits (« patates » n'apparaît presque
// jamais : les paquets disent « pommes de terre »)
const SYNONYMES = [
  [/\bpatates?\b(?!\s+douces?)/g, 'pommes de terre'],
  [/\bpdt\b/g, 'pommes de terre'],
  [/\bsurgeles?\b|\bsurgelees?\b/g, 'surgelees'],
  [/\bblanc de poulet\b/g, 'filet de poulet'],
  [/\byaourts?\b/g, 'yaourt'],
];

// Enseignes : leurs produits sont rangés par marque (brands_tags)
const ENSEIGNES = [
  ['monoprix', 'monoprix'], ['carrefour', 'carrefour'], ['auchan', 'auchan'],
  ['marque repere', 'marque-repere'], ['leclerc', 'marque-repere'], ['casino', 'casino'],
  ['franprix', 'franprix'], ['picard', 'picard'], ['intermarche', 'intermarche'],
  ['lidl', 'lidl'], ['aldi', 'aldi'], ['super u', 'u'], ['systeme u', 'u'], ['bio village', 'bio-village'],
];

function enseigneDe(qn) {
  for (const [mot, tag] of ENSEIGNES) {
    if ((' ' + qn + ' ').includes(' ' + mot + ' ')) return { tag, reste: (' ' + qn + ' ').replace(' ' + mot + ' ', ' ').trim() };
  }
  return null;
}

function avecSynonymes(qn) {
  let t = qn;
  for (const [re, rempl] of SYNONYMES) t = t.replace(re, rempl);
  return t;
}
const FIELDS = 'code,product_name,product_name_fr,generic_name_fr,brands,quantity,serving_size,nutriments,countries_tags';

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Les champs n'ont pas toujours la même forme selon le moteur : texte, liste,
// ou texte par langue ({ fr, main, ... }).
function text(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(text).filter(Boolean).join(', ');
  if (typeof v === 'object') return text(v.fr || v.main || Object.values(v)[0]);
  return String(v).trim();
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function kcalOf(n) {
  if (num(n['energy-kcal_100g']) > 0) return num(n['energy-kcal_100g']);
  if (num(n['energy_100g']) > 0) return num(n['energy_100g']) / 4.184; // kJ
  return 0;
}

function toProduit(p) {
  const n = p.nutriments || {};
  const nom = text(p.product_name_fr) || text(p.product_name) || text(p.generic_name_fr);
  const kcal = kcalOf(n);
  if (!nom || kcal <= 0) return null;
  const r1 = x => Math.round(num(x) * 10) / 10;
  const portion = parseFloat(text(p.serving_size));
  return {
    code: text(p.code),
    nom,
    marque: text(p.brands).split(',')[0].trim(),
    quantite: text(p.quantity),
    kcal: Math.round(kcal),
    prot: r1(n.proteins_100g),
    gluc: r1(n.carbohydrates_100g),
    fib: r1(n.fiber_100g),
    lip: r1(n.fat_100g),
    portionG: /g\b/i.test(text(p.serving_size)) && portion > 0 ? portion : null,
    france: (p.countries_tags || []).includes('en:france'),
  };
}

async function fetchJson(url, signal) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`Open Food Facts ${res.status}`);
  return res.json();
}

async function searchNew(q, signal) {
  const base = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}&langs=fr`;
  let data;
  try {
    data = await fetchJson(`${base}&page_size=40&fields=${FIELDS}`, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    // Si le moteur refuse la liste de champs, on prend les fiches complètes.
    data = await fetchJson(`${base}&page_size=20`, signal);
  }
  return data.hits || [];
}

async function searchOld(q, signal, marque) {
  // marque : filtre sur la marque (ex : tous les « monoprix » qui contiennent les mots)
  const filtre = marque ? `&tagtype_0=brands&tag_contains_0=contains&tag_0=${encodeURIComponent(marque)}` : '';
  const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=40&lc=fr&fields=${FIELDS}${filtre}`;
  const data = await fetchJson(url, signal);
  return data.products || [];
}

function motsDe(t) {
  return [...new Set(normalize(t).split(' '))].filter(m => m.length > 1 && !MOTS_VIDES.has(m));
}

// Score d'un produit pour une formulation : chaque mot retrouvé dans la marque,
// au début d'un mot du nom, ou ailleurs ; gros bonus si tous les mots y sont.
function scorePour(nom, marque, mots) {
  if (!mots.length) return 0;
  let score = 0, trouves = 0;
  for (const m of mots) {
    if (marque.split(' ').includes(m)) { score += 3; trouves++; }
    else if (nom.split(' ').some(w => w.startsWith(m))) { score += 2; trouves++; }
    else if ((nom + ' ' + marque).includes(m)) { score += 1; trouves++; }
  }
  return trouves === mots.length ? score + 5 : score;
}

// Formulations à comparer : la phrase tapée, avec synonymes, et celles de l'IA
function variantes(q, alternatives = []) {
  const qn = normalize(q);
  const v = [motsDe(qn), motsDe(avecSynonymes(qn)), ...alternatives.map(motsDe)];
  const vus = new Set();
  return v.filter(mots => mots.length && !vus.has(mots.join(' ')) && vus.add(mots.join(' ')));
}

// Un produit vaut le score de la formulation qu'il respecte le mieux ; à
// égalité, les produits vendus en France passent devant.
function rank(produits, q, alternatives) {
  const vs = variantes(q, alternatives);
  return produits
    .map((p, i) => {
      const nom = normalize(p.nom), marque = normalize(p.marque);
      let score = Math.max(0, ...vs.map(mots => scorePour(nom, marque, mots)));
      if (p.france) score += 0.5;
      return { p, score, i };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(x => x.p);
}

// Produits qui contiennent tous les mots d'au moins une formulation
function nbBons(produits, q, alternatives) {
  const vs = variantes(q, alternatives);
  return produits.filter(p => {
    const nom = normalize(p.nom), marque = normalize(p.marque);
    return vs.some(mots => scorePour(nom, marque, mots) >= 5 + mots.length);
  }).length;
}

const Reformulation = z.object({
  requetes: z.array(z.string()).describe("2 ou 3 recherches courtes, telles qu'écrites sur les emballages en France"),
});

const SYSTEM_REFORMULE = `Tu aides une appli de suivi nutritionnel à chercher des aliments dans Open Food Facts (produits vendus en France).
On te donne ce que l'utilisateur a tapé, souvent en langage parlé, abrégé ou avec des fautes.
Propose 2 ou 3 recherches courtes (2 à 5 mots) qui ont le plus de chances de trouver ce produit, avec les mots écrits sur les paquets :
- terme officiel au lieu du mot familier (« patate » → « pommes de terre », « steak haché » → « steak haché pur boeuf »)
- fautes corrigées, abréviations développées
- garde la marque ou l'enseigne si elle est citée (Monoprix, Picard, Carrefour…) et les précisions utiles (surgelé, 0 %, nature…)
- varie les formulations (nom générique, nom courant du produit)
N'invente pas de marque. Sans accents ni ponctuation superflue.`;

async function reformuler(q, env, signal) {
  if (!env || !env.ANTHROPIC_API_KEY) return [];
  try {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0 });
    const response = await client.beta.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 300,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: betaZodOutputFormat(Reformulation) },
      system: SYSTEM_REFORMULE,
      messages: [{ role: 'user', content: q }],
    }, { signal });
    if (response.stop_reason === 'refusal' || !response.parsed_output) return [];
    const qn = normalize(q);
    return [...new Set(response.parsed_output.requetes.map(r => String(r).trim().slice(0, 80)))]
      .filter(r => r && normalize(r) !== qn)
      .slice(0, 3);
  } catch {
    return []; // l'IA est un plus : sans elle, on garde la recherche classique
  }
}

function fusionner(results, seen, produits) {
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const raw of r.value) {
      const p = toProduit(raw);
      if (!p) continue;
      const key = p.code || normalize(p.nom + ' ' + p.marque);
      if (seen.has(key)) continue;
      seen.add(key);
      produits.push(p);
    }
  }
}

export async function searchAliments(q, env) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const ctrlIA = new AbortController();
  const timerIA = setTimeout(() => ctrlIA.abort(), IA_TIMEOUT_MS);
  // L'IA réfléchit pendant la première passe, pour ne pas allonger l'attente
  const iaPromise = reformuler(q, env, ctrlIA.signal);
  // Plusieurs recherches en parallèle : la phrase telle quelle, avec les
  // synonymes, et filtrée sur l'enseigne si elle est citée (« frites monoprix »).
  // Une recherche qui échoue n'empêche pas les autres.
  const qn = normalize(q), qs = avecSynonymes(qn), ens = enseigneDe(qs);
  const taches = [searchNew(q, ctrl.signal), searchOld(q, ctrl.signal)];
  // L'ancien moteur est limité à quelques recherches par minute : on le garde
  // pour la phrase telle quelle et le filtre d'enseigne
  if (qs !== qn) taches.push(searchNew(qs, ctrl.signal));
  if (ens) {
    if (ens.reste) taches.push(searchNew(`${ens.reste} brands_tags:"${ens.tag}"`, ctrl.signal));
    taches.push(searchOld(ens.reste || ens.tag, ctrl.signal, ens.tag));
  }
  const results = await Promise.allSettled(taches);
  clearTimeout(timer);
  const seen = new Set();
  const produits = [];
  fusionner(results, seen, produits);
  let ok = results.some(r => r.status === 'fulfilled');

  // Deuxième passe avec les formulations de l'IA si la première a peu trouvé
  let alternatives = [];
  if (nbBons(produits, q) < ASSEZ_BONS) {
    alternatives = await iaPromise;
    if (alternatives.length) {
      const ctrl2 = new AbortController();
      const timer2 = setTimeout(() => ctrl2.abort(), TIMEOUT_2E_PASSE_MS);
      const results2 = await Promise.allSettled(alternatives.map(a => searchNew(a, ctrl2.signal)));
      clearTimeout(timer2);
      fusionner(results2, seen, produits);
      ok = ok || results2.some(r => r.status === 'fulfilled');
    }
  } else {
    ctrlIA.abort();
  }
  clearTimeout(timerIA);
  return { ok, produits: rank(produits, q, alternatives).slice(0, MAX_RESULTS), alternatives };
}

export async function handleAliments(request, env, cors, json) {
  if (request.method !== 'GET') return json({ error: 'Méthode non autorisée' }, 405, cors);
  if (!cors.ok) return json({ error: 'Origine non autorisée' }, 403, cors);

  const q = (new URL(request.url).searchParams.get('q') || '').trim().slice(0, 100);
  if (q.length < 2) return json({ produits: [] }, 200, cors);

  const cache = caches.default;
  const cacheKey = new Request(`https://caltrack-cache/aliments-v3?q=${encodeURIComponent(normalize(q))}`);
  const cached = await cache.match(cacheKey);
  if (cached) return json(await cached.text(), 200, cors);

  const { ok, produits } = await searchAliments(q, env);
  if (!ok) return json({ error: 'Open Food Facts ne répond pas, réessaie.' }, 502, cors);
  const body = JSON.stringify({ produits });
  if (produits.length) {
    await cache.put(cacheKey, new Response(body, { headers: { 'Cache-Control': `max-age=${CACHE_TTL}` } }));
  }
  return json(body, 200, cors);
}
