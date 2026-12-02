// ── RAPPELS DES COMPLÉMENTS (WEB PUSH) ───────────────────────────────────────
// Chaque appareil qui active les rappels donne son abonnement push, ses heures
// de rappel et son fuseau. Toutes les 5 minutes (cron de wrangler.toml), on
// envoie le rappel dont l'heure vient de passer, sauf si le complément est déjà
// coché aujourd'hui dans la base. La notification part sans contenu : le
// service worker demande ensuite le texte à POST /push/message.
//
// Les clés VAPID sont créées au premier besoin et gardées dans KV : aucun
// secret à configurer.
//
//   GET  /push/key        → { publicKey }
//   POST /push/abonnement   { subscription, rappels, tz, off? } → { ok }
//   POST /push/message      { endpoint } → { title, body, tag }
//   POST /push/test         { endpoint } → { ok }

const PREFIX = 'push:';
const MAX_ABONNEMENTS = 10;
const RETARD_MAX_MIN = 60; // passé ce délai, un rappel manqué n'est plus envoyé
const POISSONS_GRAS = /saumon|maquereau|sardine|hareng|truite|anchois/;
const DEFAUT = { title: 'CalTrack', body: 'Pense à tes compléments du jour.', tag: 'caltrack-rappel' };

function b64u(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function idAbonnement(endpoint) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return PREFIX + b64u(h).slice(0, 32);
}

export async function clesVapid(env) {
  const v = await env.CALTRACK.get('vapid', 'json');
  if (v) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const cles = {
    priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
    pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)),
  };
  await env.CALTRACK.put('vapid', JSON.stringify(cles));
  return cles;
}

// En-tête Authorization VAPID (RFC 8292) : un JWT ES256 signé pour le service push
export async function enteteVapid(env, endpoint) {
  const v = await clesVapid(env);
  const cle = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const sujet = (env.ALLOWED_ORIGINS || 'https://tijiii.github.io').split(',')[0].trim();
  const jwt = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: sujet,
  });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, cle, new TextEncoder().encode(jwt));
  return `vapid t=${jwt}.${b64u(sig)}, k=${v.pub}`;
}

async function envoyerPush(env, endpoint) {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: await enteteVapid(env, endpoint), TTL: '14400', Urgency: 'high', 'Content-Length': '0' },
  });
  return r.status;
}

export function heureLocale(tz) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  } catch {
    return heureLocale('Europe/Paris');
  }
  const g = (t) => parts.find((p) => p.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: Number(g('hour')) * 60 + Number(g('minute')) };
}

function minutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function poissonGras(state) {
  const j = state.journal || {};
  return Object.values(j).some((foods) => (foods || []).some((f) => POISSONS_GRAS.test(String(f.nom || '').toLowerCase())));
}

// Texte du rappel, sans ce qui est déjà coché aujourd'hui. null : rien à rappeler.
function texteRappel(id, state, date) {
  const pris = (state.complements || {})[date] || {};
  const reglages = state.compSettings || {};
  if (id === 'creatine') {
    const items = [];
    if (!pris.creatine) items.push('créatine 3–5 g');
    if (reglages.vitD && !pris.vitd) items.push('vitamine D');
    if (!poissonGras(state) && !pris.omega3) items.push('oméga-3');
    if (!items.length) return null;
    const t = items.join(', ');
    return { title: 'Compléments du jour', body: t.charAt(0).toUpperCase() + t.slice(1) + '.', tag: 'caltrack-creatine' };
  }
  if (id === 'collagene') {
    if (pris.collagene) return null;
    return { title: 'Collagène avant la séance', body: 'Collagène 10–15 g avec de la vitamine C, 30–60 min avant la séance ou la rééduc.', tag: 'caltrack-collagene' };
  }
  return null;
}

export async function runRappels(env) {
  const liste = await env.CALTRACK.list({ prefix: PREFIX });
  if (!liste.keys.length) return;
  const db = await env.CALTRACK.get('db', 'json');
  const state = (db && db.data && db.data.state) || {};
  for (const { name } of liste.keys) {
    const rec = await env.CALTRACK.get(name, 'json');
    if (!rec || !rec.sub || !rec.sub.endpoint) continue;
    const now = heureLocale(rec.tz || 'Europe/Paris');
    const sent = rec.sent || {};
    const messages = [];
    for (const [id, hhmm] of Object.entries(rec.rappels || {})) {
      const t = minutes(hhmm);
      if (t == null || sent[id] === now.date || now.min < t || now.min - t > RETARD_MAX_MIN) continue;
      sent[id] = now.date;
      const m = texteRappel(id, state, now.date);
      if (m) messages.push(m);
    }
    if (!messages.length) {
      if (JSON.stringify(sent) !== JSON.stringify(rec.sent || {})) await env.CALTRACK.put(name, JSON.stringify({ ...rec, sent }));
      continue;
    }
    // Deux rappels à la même heure : une seule notification
    const pending = messages.length === 1 ? messages[0]
      : { title: 'Compléments du jour', body: messages.map((m) => m.body).join(' '), tag: 'caltrack-rappel' };
    await env.CALTRACK.put(name, JSON.stringify({ ...rec, sent, pending }));
    const status = await envoyerPush(env, rec.sub.endpoint).catch(() => 0);
    if (status === 404 || status === 410) await env.CALTRACK.delete(name);
  }
}

export async function handlePush(request, env, cors, json, url) {
  if (!cors.ok) return json({ error: 'Origine non autorisée' }, 403, cors);
  const route = url.pathname.replace(/^\/push\/?/, '');

  if (route === 'key' && request.method === 'GET') {
    return json({ publicKey: (await clesVapid(env)).pub }, 200, cors);
  }
  if (request.method !== 'POST') return json({ error: 'Méthode non autorisée' }, 405, cors);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Requête illisible' }, 400, cors); }

  if (route === 'abonnement') {
    const sub = body.subscription || {};
    if (!/^https:\/\//.test(String(sub.endpoint || ''))) return json({ error: 'Abonnement invalide' }, 400, cors);
    const cle = await idAbonnement(sub.endpoint);
    if (body.off) { await env.CALTRACK.delete(cle); return json({ ok: true }, 200, cors); }
    const ancien = await env.CALTRACK.get(cle, 'json');
    if (!ancien && (await env.CALTRACK.list({ prefix: PREFIX })).keys.length >= MAX_ABONNEMENTS) {
      return json({ error: 'Trop d\'appareils abonnés' }, 429, cors);
    }
    const rappels = {};
    for (const id of ['creatine', 'collagene']) {
      const v = (body.rappels || {})[id];
      if (minutes(v) != null) rappels[id] = v;
    }
    const rec = {
      sub: { endpoint: sub.endpoint, keys: sub.keys || {} },
      rappels,
      tz: String(body.tz || 'Europe/Paris').slice(0, 64),
      sent: (ancien && ancien.sent) || {},
    };
    // Une heure déplacée plus tard dans la journée doit pouvoir resonner aujourd'hui
    if (ancien) for (const id of Object.keys(rec.sent)) if (ancien.rappels?.[id] !== rappels[id]) delete rec.sent[id];
    await env.CALTRACK.put(cle, JSON.stringify(rec));
    return json({ ok: true }, 200, cors);
  }

  const endpoint = String(body.endpoint || '');
  if (!/^https:\/\//.test(endpoint)) return json({ error: 'Abonnement invalide' }, 400, cors);
  const cle = await idAbonnement(endpoint);

  if (route === 'message') {
    const rec = await env.CALTRACK.get(cle, 'json');
    return json((rec && rec.pending) || DEFAUT, 200, cors);
  }
  if (route === 'test') {
    const rec = await env.CALTRACK.get(cle, 'json');
    if (!rec) return json({ error: 'Rappels pas activés sur cet appareil' }, 404, cors);
    await env.CALTRACK.put(cle, JSON.stringify({ ...rec, pending: { title: 'CalTrack', body: 'Les rappels marchent ✓', tag: 'caltrack-test' } }));
    const status = await envoyerPush(env, endpoint);
    if (status === 404 || status === 410) { await env.CALTRACK.delete(cle); return json({ error: 'Abonnement expiré, réactive les rappels' }, 410, cors); }
    if (status >= 400) return json({ error: `Le service de notifications a refusé (${status})` }, 502, cors);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: 'Introuvable' }, 404, cors);
}
