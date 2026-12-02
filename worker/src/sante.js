// ── APPLE SANTÉ (VIA UN RACCOURCI iOS) ───────────────────────────────────────
// Une web app ne peut pas lire Apple Santé. Un Raccourci iOS, lancé par une
// automatisation, lit les pas (et le poids) du jour et les envoie ici avec le
// jeton de l'app. L'app les récupère ensuite et les range dans son suivi.
//
//   POST /sante?t=JETON&pas=12345[&kg=84,2][&d=AAAA-MM-JJ] → { ok, message }
//        (le jeton se trouve dans Suivi → Cardio → Apple Santé)
//   GET  /sante?t=JETON → { pas: {date: n}, poids: {date: kg}, maj }

import { heureLocale } from './rappels.js';

const CLE = 'sante';
const JOURS_GARDES = 60;

// « 12 345 », « 12345,7 », « 12,345 » → 12345 ; « 84,2 kg » → 84.2
function nombre(v, entier) {
  let t = String(v ?? '').replace(/[\s  ]/g, '').replace(/[^\d.,-]/g, '');
  if (!t) return null;
  if (entier && /^\d{1,3}([.,]\d{3})+$/.test(t)) t = t.replace(/[.,]/g, '');
  t = t.replace(',', '.');
  const n = entier ? Math.round(parseFloat(t)) : Math.round(parseFloat(t) * 10) / 10;
  return Number.isFinite(n) ? n : null;
}

async function jetonValide(env, t) {
  if (!t || String(t).length < 16) return false;
  const db = await env.CALTRACK.get('db', 'json');
  const attendu = db && db.data && db.data.state && db.data.state.santeToken;
  return !!attendu && attendu === t;
}

export async function handleSante(request, env, cors, json, url) {
  const t = url.searchParams.get('t');
  if (!(await jetonValide(env, t))) return json({ error: 'Jeton invalide : recopie l\'adresse depuis CalTrack.' }, 401, cors);
  const data = (await env.CALTRACK.get(CLE, 'json')) || { pas: {}, poids: {} };

  if (request.method === 'GET') return json(data, 200, cors);
  if (request.method !== 'POST') return json({ error: 'Méthode non autorisée' }, 405, cors);

  // Les valeurs viennent de l'adresse ; un corps JSON est accepté aussi
  let body = {};
  try { body = await request.json(); } catch {}
  const prendre = (k) => url.searchParams.get(k) ?? body[k];
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(prendre('d') || '')) ? prendre('d') : heureLocale('Europe/Paris').date;
  const pas = nombre(prendre('pas'), true);
  const kg = nombre(prendre('kg'), false);
  const recu = [];
  if (pas != null && pas >= 0 && pas < 200000) { data.pas[d] = pas; recu.push(`${pas} pas`); }
  if (kg != null && kg > 30 && kg < 300) { data.poids[d] = kg; recu.push(`${String(kg).replace('.', ',')} kg`); }
  if (!recu.length) return json({ error: 'Rien de lisible : ajoute pas=… (et kg=…) à l\'adresse.' }, 400, cors);

  const limite = new Date(Date.now() - JOURS_GARDES * 86400000).toISOString().slice(0, 10);
  for (const k of ['pas', 'poids']) for (const jour of Object.keys(data[k])) if (jour < limite) delete data[k][jour];
  data.maj = new Date().toISOString();
  await env.CALTRACK.put(CLE, JSON.stringify(data));
  return json({ ok: true, message: `CalTrack : ${recu.join(' et ')} enregistrés pour le ${d.split('-').reverse().join('/')}.` }, 200, cors);
}
