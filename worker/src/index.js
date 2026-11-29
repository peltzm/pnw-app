/* ═══════════════════════════════════════════════════════════════
 * PNW Kilanka-Proxy — Cloudflare Worker
 * Praxis NeueWege · Berichtsgenerator-Backend (Schritt 1)
 *
 * Endpunkte:
 *   GET /api/meine-klienten   → Klienten des angemeldeten Mitarbeiters
 *                               (HB/MB/V), vorbefüllungsfertig für S1/S2
 *   GET /api/health           → Statuscheck ohne Auth (kein Datenzugriff)
 *
 * Deploy-Marker 03.10.2026: Neustart des Worker-Builds nach Cloudflare-Störung (Zugriffssteuerung, Testmodus)
 *
 * Sicherheit:
 *   - Kilanka-Token liegt NUR als Worker-Secret (KILANKA_TOKEN)
 *   - Jeder Datenzugriff erfordert ein gültiges Entra-ID-Token
 *     (Signatur gegen JWKS, Issuer, Audience, Ablauf)
 *   - Need-to-know: Der Worker liefert ausschließlich Klienten,
 *     bei denen der angemeldete Nutzer aktive*r Hauptbetreuer,
 *     Mitbetreuer oder Vertretung ist
 * ═══════════════════════════════════════════════════════════════ */

// ── Konfiguration (nicht geheim) ──────────────────────────────────
const TENANT_ID = "1ac059d9-8d39-43ab-a8db-bd9197bde0f4";
const CLIENT_ID = "f7e00950-2421-43b5-b48a-447bf8e7d4b3";
const KILANKA_BASE = "https://neue-wege.kilanka.de/be/api/public/v2";
const MAIL_DOMAIN = "praxisneuewege.de";

// ── Relution (MDM) — Org PraxisNeueWege1 auf live.relution.io ────
// Auth: statischer Access Token (Portal: Profil → Access Token) als
// Worker-Secret RELUTION_TOKEN im Header X-User-Access-Token.
const RELUTION_BASE = "https://live.relution.io";
const RELUTION_CACHE_TTL_MIN = 10;
let relutionCache = { fetchedAt: 0, geraete: null };

// Nur diese Felder verlassen den Worker — kein Durchreichen unbekannter
// Relution-Strukturen an den Client.
function relutionNormalisieren(d) {
  const info = d.deviceInfo || d.info || {};
  return {
    uuid: d.uuid || d.id || null,
    name: d.name || info.deviceName || null,
    serialNumber: d.serialNumber || info.serialNumber || null,
    imei: d.imei || info.imei || null,
    platform: d.platform || null,
    status: d.status || d.complianceStatus || null,
    model: d.model || d.deviceModel || info.model || null,
    manufacturer: d.manufacturer || info.manufacturer || null,
    osVersion: d.osVersion || d.operatingSystemVersion || info.osVersion || null,
    phoneNumber: d.phoneNumber || info.phoneNumber || null,
    username: d.username || d.userName || (d.user && (d.user.name || d.user.userName)) || null,
    ownership: d.ownership || null,
    enrollmentDate: d.enrollmentDate || d.creationDate || null,
    lastConnectionDate: d.lastConnectionDate || null,
  };
}

async function fetchRelutionGeraete(env) {
  const jetzt = Date.now();
  if (relutionCache.geraete && jetzt - relutionCache.fetchedAt < RELUTION_CACHE_TTL_MIN * 60000) {
    return relutionCache.geraete;
  }
  const body = JSON.stringify({
    limit: 500,
    offset: 0,
    getNonpagedCount: true,
    sortOrder: { sortFields: [{ name: "lastConnectionDate", ascending: false }] },
  });
  const headers = {
    "X-User-Access-Token": env.RELUTION_TOKEN,
    "Content-Type": "application/json",
    Accept: "application/json",
    "Accept-Charset": "UTF-8",
  };
  // Bevorzugt: v2-Query-Endpunkt (laut Relution-Doku). Fallback auf die
  // einfache v1-Liste, falls der Endpunkt der Instanz abweicht.
  let r = await fetch(`${RELUTION_BASE}/api/management/v2/devices/baseInfo/query`, {
    method: "POST", headers, body,
  });
  if (r.status === 404 || r.status === 405) {
    r = await fetch(`${RELUTION_BASE}/api/v1/devices?limit=500`, { headers });
  }
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`Relution ${r.status}: ${t.slice(0, 300)}`);
  }
  const d = await r.json();
  const roh = d.results || d.items || d.value || (Array.isArray(d) ? d : []);
  const geraete = roh.map(relutionNormalisieren);
  relutionCache = { fetchedAt: jetzt, geraete };
  return geraete;
}

const ALLOWED_ORIGINS = [
  "https://apps.praxisneuewege.de",
  "http://localhost:8000", // lokale Entwicklung
  "http://localhost:5173",
];

// Kilanka-Antwort im Worker-Isolate zwischenspeichern (Minuten).
// Schont das Rate-Limit (10 Req / 5 s) und beschleunigt die App.
const CACHE_TTL_MIN = 10;

// Bei jeder Worker-Änderung hochzählen — /api/health zeigt damit, ob der Deploy angekommen ist
const WORKER_VERSION = "2026-11-29.1 (bericht-datei)";
// OP-Abgleich: Rechnungen mit Datum vor diesem Stichtag gelten als Altbestand
const OP_STICHTAG = "2026-01-01";

// Ausnahmen von der E-Mail-Namenskonvention:
// Kilanka user.id (String!) → Entra-UPN (lowercase).
// Befüllen nach dem Abgleich-Script (Spalte KilankaId der PRUEFEN-Zeilen).
const UPN_OVERRIDES = {
  // Kilanka führt „Lena Marie", der Entra-Anmeldename lautet lena.blumoser@… (verifiziert 22.09.2026 im M365 Admin Center)
  "d2c5db84-09d8-4f9b-9466-2f2939af5710": "lena.blumoser@praxisneuewege.de", // Blumoser, Lena Marie
};

// timeBase (Kilanka) → Kontingenttyp-Dropdown der App
const TIMEBASE_MAP = {
  week: "Wochenstunden",
  month_current: "Monatsstunden",
  month: "Monatsstunden (30 Tage pro Monat)", // Annahme: timeBase-Wert der 30-Tage-Variante — bei Auftreten prüfen
  pool: "Poolstunden",
};

// ── Kilanka-Graph: exakt die benötigten Felder, nichts Sensibles ──
// Verschachtelte Sammlungen lassen sich NICHT ueber $offset nachladen — es gibt
// nur $limit. Ohne Angabe greift ein undokumentierter Server-Default, der still
// abschneidet. Deshalb hier bewusst grosszuegig und explizit; pruefeGrenzen()
// meldet, sobald eine Sammlung ihr Limit tatsaechlich ausreizt.
const N_LIMIT = {
  actions: 200,            // Massnahmen je Klient ueber die gesamte Fallhistorie
  attendants: 100,         // Betreuer-Zuordnungen je Massnahme
  quotas: 100,             // Kontingente je Massnahme
  approvals: 200,          // Bewilligungen je Kontingent (bei quartalsweiser Bewilligung ~4/Jahr)
  workQualifications: 50,  // Qualifikationseintraege je Mitarbeiter
};

function pruefeGrenzen(clients) {
  const treffer = new Set();
  const pruefe = (name, arr) => {
    if (Array.isArray(arr) && arr.length >= N_LIMIT[name]) treffer.add(`${name} (${arr.length})`);
  };
  for (const c of clients || []) {
    pruefe("actions", c.actions);
    for (const a of c.actions || []) {
      pruefe("attendants", a.attendants);
      pruefe("quotas", a.quotas);
      for (const q of a.quotas || []) pruefe("approvals", q.approvals);
    }
  }
  if (treffer.size) {
    console.warn(
      "Kilanka: verschachtelte Sammlung am $limit — Daten moeglicherweise unvollstaendig: " +
      [...treffer].join(", ") + ". N_LIMIT in worker/src/index.js anheben."
    );
  }
}

const CLIENT_GRAPH = {
  id: 1, recName: 1, name: 1, firstName: 1, dayOfBirth: 1,
  street: 1, zip: 1, city: 1, deletedAt: 1,
  contacts: {
    kind: { name: 1 },
    custodian: 1,
    contact: {
      recName: 1, name: 1, firstName: 1, street: 1, zip: 1, city: 1,
      contactMechanisms: { type: 1, mechanismType: { name: 1 }, value: 1 },
    },
  },
  actions: {
    recName: 1, mainAction: 1, deletedAt: 1,
    validFrom: 1, validUntil: 1,
    legalBasis: { name: 1 },
    department: { id: 1, name: 1, shortName: 1 }, // shortName = Kurzname (Probe; Fallback: contacts-Map)
    departmentResponsible: { id: 1, recName: 1 }, // E-Mail der Sachbearbeitung kommt ueber die Kontakt-ID aus dem Adressbuch (contacts)
    fileReference: 1, reportDueDate: 1, nextMeeting: 1,
    attendants: {
      validFrom: 1, validUntil: 1, amount: 1, // amount = Verteilungsgewicht (z. B. 50/50 bei Tandem)
      user: { id: 1, recName: 1 },
      attendantKind: { name: 1 },
      $limit: N_LIMIT.attendants,
    },
    quotas: {
      name: 1, type: 1, limitPeriod: 1, timeBase: 1,
      deletedAt: 1, // seit 13.07. verfügbar (Kilanka-Support) — gelöschte Kontingente ausfiltern
      // ACHTUNG: "quantity" hier NIE anfragen (killt quotas-Zweig, s. Doku §4)
      approvals: { id: 1, validFrom: 1, validUntil: 1, hours: 1, $limit: N_LIMIT.approvals }, // id seit 13.07. freigegeben → präzise Rechnungs-Zuordnung (FLS-Ist)
      $limit: N_LIMIT.quotas,
    },
    $limit: N_LIMIT.actions,
  },
  $limit: 1000,
};

// Users-Graph: nur ID + aktuell gültige Qualifikation (fuer Betreuer-Vorbefuellung)
const USERS_GRAPH = {
  id: 1,
  deletedAt: 1,
  workQualifications: {
    validFrom: 1,
    validUntil: 1,
    qualification: { name: 1 },
    $limit: N_LIMIT.workQualifications,
  },
  $limit: 1000,
};

// ═══════════════════════════════════════════════════════════════
// Kilanka-Sondertypen entpacken ($date/$datetime/$duration/$interval/$decimal)
// ═══════════════════════════════════════════════════════════════
function kDate(w) {
  if (w == null) return null;
  if (typeof w === "string") return w ? new Date(w) : null;
  const v = w.$date ?? w.$datetime;
  return v ? new Date(v) : null;
}

function durationToHours(w) {
  if (w == null) return null;
  if (typeof w === "number") return w;
  const s = typeof w === "string" ? w : (w.$duration ?? w.$interval ?? null);
  if (s == null) {
    if (w.$decimal != null) return parseFloat(w.$decimal);
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const hm = s.match(/^(\d+):(\d{2})(?::(\d{2}))?$/); // "HH:MM(:SS)"
  if (hm) return +hm[1] + +hm[2] / 60 + (hm[3] ? +hm[3] / 3600 : 0);
  // ISO-8601-Dauer, z.B. P2DT3H30M
  const iso = s.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!iso) return null;
  return (+iso[1] || 0) * 24 + (+iso[2] || 0) + (+iso[3] || 0) / 60 + (+iso[4] || 0) / 3600;
}

function isoDate(d) {
  return d ? d.toISOString().slice(0, 10) : null;
}

// Gültigkeit: validFrom ≤ heute ≤ validUntil, null/fehlend = offen
function isCurrent(vfRaw, vuRaw, now) {
  const vf = kDate(vfRaw), vu = kDate(vuRaw);
  if (vf && vf > now) return false;
  if (vu && vu < now) return false;
  return true;
}

function isArchived(recName) {
  return typeof recName === "string" && recName.startsWith("[archiviert]");
}

// ═══════════════════════════════════════════════════════════════
// E-Mail-Ableitung nach PNW-Konvention: "Peltz, Sonja" → sonja.peltz@…
// ═══════════════════════════════════════════════════════════════
function deriveEmail(recName) {
  const m = /^(.+?),\s*(.+)$/.exec(recName || "");
  if (!m) return null;
  let s = `${m[2]}.${m[1]}`.toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .normalize("NFD").replace(/\p{Mn}/gu, "")
    .replace(/[^a-z0-9.\-]/g, "");
  return `${s}@${MAIL_DOMAIN}`;
}

function upnForAttendant(user) {
  return (UPN_OVERRIDES[String(user.id)] ?? deriveEmail(user.recName) ?? "").toLowerCase();
}

// ═══════════════════════════════════════════════════════════════
// Entra-ID-Token-Validierung (RS256 gegen JWKS, mit Key-Cache)
// Akzeptiert ID-Token (aud = CLIENT_ID) oder Access-Token für die
// eigene API (aud = api://CLIENT_ID).
// ═══════════════════════════════════════════════════════════════
let jwksCache = { keys: null, fetchedAt: 0 };

async function getJwks() {
  const MAX_AGE = 6 * 60 * 60 * 1000; // 6 h
  if (jwksCache.keys && Date.now() - jwksCache.fetchedAt < MAX_AGE) return jwksCache.keys;
  const r = await fetch(
    `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`
  );
  if (!r.ok) throw new Error(`JWKS-Abruf fehlgeschlagen: ${r.status}`);
  const { keys } = await r.json();
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function validateEntraToken(authHeader) {
  const token = (authHeader || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false, error: "Kein Token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "Kein JWT" };

  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    return { ok: false, error: "Token nicht dekodierbar" };
  }
  if (header.alg !== "RS256") return { ok: false, error: "Unerwarteter Algorithmus" };

  const now = Math.floor(Date.now() / 1000);
  // exp ist PFLICHT: ein Token ohne Ablaufangabe waere sonst unbegrenzt gueltig.
  // Entra setzt exp immer — fehlt es, stimmt etwas grundsaetzlich nicht.
  if (typeof payload.exp !== "number") return { ok: false, error: "Token ohne Ablaufzeit" };
  if (payload.exp < now - 60) return { ok: false, error: "Token abgelaufen" };
  if (payload.nbf && payload.nbf > now + 60) return { ok: false, error: "Token noch nicht gültig" };

  const issOk =
    payload.iss === `https://login.microsoftonline.com/${TENANT_ID}/v2.0` ||
    payload.iss === `https://sts.windows.net/${TENANT_ID}/`;
  if (!issOk) return { ok: false, error: "Falscher Issuer" };

  const audOk = payload.aud === CLIENT_ID || payload.aud === `api://${CLIENT_ID}`;
  if (!audOk) return { ok: false, error: "Falsche Audience" };

  // Signatur prüfen
  const keys = await getJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    jwksCache = { keys: null, fetchedAt: 0 }; // Key-Rollover: Cache verwerfen
    return { ok: false, error: "Signaturschlüssel unbekannt" };
  }
  const key = await crypto.subtle.importKey(
    "jwk", jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false, ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) return { ok: false, error: "Signatur ungültig" };

  const upn = (payload.preferred_username || payload.upn || payload.email || "").toLowerCase();
  if (!upn) return { ok: false, error: "Kein UPN im Token" };
  return { ok: true, upn, name: payload.name || "" };
}

// ═══════════════════════════════════════════════════════════════
// Kilanka-Abruf mit Retry (502) und Isolate-Cache
// ═══════════════════════════════════════════════════════════════
let clientCache = { data: null, fetchedAt: 0 };
let rosterCache = { data: null, fetchedAt: 0 };

// Dienstpläne (rosters): Plan-Metadaten + eingeplante User — freigeschaltet
// laut Probe 15.07.2026. Keine Schichten/Stunden in der API, nur Planungs-Status.
const ROSTER_GRAPH = {
  id: 1, name: 1, deletedAt: 1,
  plans: {
    id: 1, name: 1, validFrom: 1, validUntil: 1, published: 1, deletedAt: 1,
    users: { id: 1, $limit: 200 },
    $limit: 500,
  },
  $limit: 100,
};

async function fetchKilankaRosters(env) {
  if (rosterCache.data && Date.now() - rosterCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return rosterCache.data;
  }
  // Wie bei clients seitenweise laden — $limit allein liefert nur die erste Seite.
  const data = [];
  const limit = ROSTER_GRAPH.$limit || 100;
  for (let offset = 0; ; offset += limit) {
    const page = await kilankaPost(env, "rosters", { ...ROSTER_GRAPH, $offset: offset });
    if (Array.isArray(page)) data.push(...page);
    if (!Array.isArray(page) || page.length < limit) break;
  }
  rosterCache = { data, fetchedAt: Date.now() };
  return rosterCache.data;
}

// Kilanka-User-ID → aktuell gültiger, veröffentlichter Dienstplan zum Stichtag.
// Bei mehreren Treffern gewinnt der Plan mit dem spätesten Ende.
async function dienstplanMap(env, now) {
  const rosters = await fetchKilankaRosters(env);
  const map = new Map();
  for (const r of rosters || []) {
    if (kDate(r.deletedAt)) continue;
    for (const p of r.plans || []) {
      if (kDate(p.deletedAt) || p.published !== true) continue;
      if (!isCurrent(p.validFrom, p.validUntil, now)) continue;
      const info = {
        plan: [r.name, p.name].filter(Boolean).join(" · "),
        bis: isoDate(kDate(p.validUntil)),
      };
      for (const u of p.users || []) {
        const id = String(u.id);
        const alt = map.get(id);
        if (!alt || (kDate(p.validUntil) || 0) > (kDate(alt._bis) || 0)) {
          map.set(id, { ...info, _bis: p.validUntil });
        }
      }
    }
  }
  for (const v of map.values()) delete v._bis;
  return map;
}
let qualiCache = { map: null, fetchedAt: 0 };

async function kilankaPost(env, model, graph) {
  const body = JSON.stringify(graph);
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(`${KILANKA_BASE}/${model}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.KILANKA_TOKEN}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body,
    });
    if (r.ok) {
      const json = await r.json();
      return json.data ?? json;
    }
    lastErr = `Kilanka ${r.status} bei ${model}`; // Modell im Text: sonst ist bei 403 nicht erkennbar, welche Freigabe fehlt
    if (r.status === 502 || r.status === 429) {
      // 429: Rate-Limit 10 Anfragen / 5 s — Fenster abwarten statt sofort aufzugeben
      await new Promise((res) => setTimeout(res, (r.status === 429 ? 2000 : 800) * attempt));
      continue;
    }
    break;
  }
  throw new Error(lastErr || "Kilanka nicht erreichbar");
}

async function fetchKilankaClients(env) {
  if (clientCache.data && Date.now() - clientCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return clientCache.data;
  }
  // Paginiert laden: mit dem Archiv (Jugendamt-Cockpit wertet Fälle ab 04/2024
  // aus, inkl. archivierter) kann der Bestand die alte 1000er-Seite sprengen.
  const data = [];
  const limit = CLIENT_GRAPH.$limit || 1000;
  for (let offset = 0; ; offset += limit) {
    const page = await kilankaPost(env, "clients", { ...CLIENT_GRAPH, $offset: offset });
    if (Array.isArray(page)) data.push(...page);
    if (!Array.isArray(page) || page.length < limit) break;
  }
  pruefeGrenzen(data);
  clientCache = { data, fetchedAt: Date.now() };
  return data;
}

// Map: Kilanka user.id -> aktuell gueltige Qualifikation (Wortlaut aus Kilanka)
async function fetchQualiMap(env, now) {
  if (qualiCache.map && Date.now() - qualiCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return qualiCache.map;
  }
  const map = {};
  try {
    const users = await kilankaPost(env, "users", USERS_GRAPH);
    for (const u of users || []) {
      if (kDate(u.deletedAt)) continue;
      const gueltige = (u.workQualifications || [])
        .filter((q) => q.qualification?.name && isCurrent(q.validFrom, q.validUntil, now))
        .sort((a, b) => (kDate(b.validFrom)?.getTime() || 0) - (kDate(a.validFrom)?.getTime() || 0));
      if (gueltige.length) map[String(u.id)] = gueltige[0].qualification.name;
    }
    qualiCache = { map, fetchedAt: Date.now() };
  } catch (e) {
    // Qualifikationen sind nice-to-have: bei Fehler ohne sie weitermachen
    console.warn("Quali-Abruf fehlgeschlagen:", e.message);
  }
  return map;
}

// ═══════════════════════════════════════════════════════════════
// Fachlogik: Klienten des Nutzers, vorbefüllungsfertig
// ═══════════════════════════════════════════════════════════════
const ROLE_RANK = { Hauptbetreuer: 3, Mitbetreuer: 2, Vertretung: 1 };
const ROLE_SHORT = { Hauptbetreuer: "HB", Mitbetreuer: "MB", Vertretung: "V" };

function pickApproval(approvals, now) {
  const list = (approvals || []).map((a) => ({
    von: kDate(a.validFrom),
    bis: kDate(a.validUntil),
    stunden: durationToHours(a.hours),
  }));
  const current = list.filter(
    (a) => (!a.von || a.von <= now) && (!a.bis || a.bis >= now)
  );
  if (current.length) {
    // Bei mehreren gültigen: jüngster Beginn gewinnt
    return { ...current.sort((x, y) => (y.von?.getTime() || 0) - (x.von?.getTime() || 0))[0], status: "aktuell" };
  }
  if (!list.length) return null;
  const past = list.filter((a) => a.bis && a.bis < now)
    .sort((x, y) => y.bis.getTime() - x.bis.getTime());
  if (past.length) return { ...past[0], status: "abgelaufen" };
  const future = list.filter((a) => a.von && a.von > now)
    .sort((x, y) => x.von.getTime() - y.von.getTime());
  if (future.length) return { ...future[0], status: "zukuenftig" };
  return { ...list[0], status: "unbekannt" };
}

// Bewilligte Wochenstunden (FLS) einer Massnahme aus dem aktuell gültigen
// Kontingent ableiten — gleiche Umrechnung wie sollWochenstunden im
// Mitarbeiter-Cockpit (week 1:1, month_current ×12/52, pool ÷ Bewilligungswochen).
// Mengen-Kontingente (timeBase quantity, z. B. Fahrten) und nicht (mehr)
// gültige Bewilligungen liefern null.
function bewilligteWochenstunden(action, now) {
  for (const q of action.quotas || []) {
    if (kDate(q.deletedAt)) continue;
    if (q.timeBase === "quantity") continue;
    const appr = pickApproval(q.approvals, now);
    if (!appr || appr.stunden == null || appr.status !== "aktuell") continue;
    switch (q.timeBase) {
      case "week":
        return Math.round(appr.stunden * 100) / 100;
      case "month_current":
        return Math.round(((appr.stunden * 12) / 52) * 100) / 100;
      case "pool": {
        const wochen = appr.von && appr.bis ? Math.max(1, (appr.bis - appr.von) / 6048e5) : null;
        return wochen ? Math.round((appr.stunden / wochen) * 100) / 100 : null;
      }
      default:
        return null;
    }
  }
  return null;
}

function buildClientProfile(client, action, role, now, qualiMap, kontaktMails) {
  // Kontingent: mit timeBase gültige Bewilligung suchen; Mengen-Kontingente
  // (timeBase quantity) für Fachleistungsstunden ignorieren
  let stunden = null, stundenTyp = "", kontingentHinweis = "", bewVon = null, bewBis = null;
  for (const q of action.quotas || []) {
    if (kDate(q.deletedAt)) continue; // gelöschtes Kontingent
    if (q.timeBase === "quantity") continue;
    const appr = pickApproval(q.approvals, now);
    if (!appr || appr.stunden == null) continue;
    let wert = appr.stunden;
    bewVon = appr.von; bewBis = appr.bis;
    stundenTyp = TIMEBASE_MAP[q.timeBase] || "";
    if (!stundenTyp) kontingentHinweis = q.name || "Kontingenttyp in Kilanka nicht gepflegt";
    if (appr.status !== "aktuell") {
      kontingentHinweis = appr.status === "abgelaufen"
        ? `Bewilligung abgelaufen ${isoDate(appr.bis)}`
        : appr.status === "zukuenftig"
          ? `Bewilligung ab ${isoDate(appr.von)}`
          : kontingentHinweis;
    }
    stunden = Math.round(wert * 100) / 100;
    break; // erstes verwertbares Kontingent der Maßnahme
  }

  const sorgeberechtigte = (client.contacts || [])
    .filter((c) => c.custodian === true && c.contact)
    .map((c) => ({
      vorname: c.contact.firstName || "",
      familienname: c.contact.name || "",
      beziehung: c.kind?.name || "",
    }));

  const weitereKinder = (client.contacts || [])
    .filter((c) => /geschwister|bruder|schwester/i.test(c.kind?.name || "") && c.contact)
    .map((c) => ({
      vorname: c.contact.firstName || "",
      familienname: c.contact.name || "",
    }));

  // Eltern/Geschwister für den Startkompass (Formulare-App): Mutter/Vater unabhängig vom Sorgerecht,
  // mit Adresse und Telefon aus dem Kontakt (Mobil vor Festnetz; E-Mail/Fax ausgeschlossen)
  const _telVon = (ct) => {
    const ms = (ct?.contactMechanisms || []).filter((m) => m.value && !/mail|fax/i.test(m.mechanismType?.name || m.type || ""));
    const mob = ms.find((m) => /mobil|handy/i.test(m.mechanismType?.name || ""));
    return String((mob || ms[0])?.value || "").trim();
  };
  const _personVon = (c) => ({
    vorname: c.contact.firstName || "",
    familienname: c.contact.name || "",
    adresse: [c.contact.street, [c.contact.zip, c.contact.city].filter(Boolean).join(" ")].filter(Boolean).join(", "),
    telefon: _telVon(c.contact),
    sorgeberechtigt: c.custodian === true,
  });
  const _elternTeil = (rx) => {
    const cs = (client.contacts || []).filter((c) => c.contact && rx.test(c.kind?.name || ""));
    const exakt = cs.filter((c) => rx.test(c.kind?.name || "") && /^(mutter|vater)$/i.test((c.kind?.name || "").trim()));
    const pick = (exakt.length ? exakt : cs).sort((a, b) => (b.custodian === true) - (a.custodian === true))[0];
    return pick ? _personVon(pick) : null;
  };
  const mutter = _elternTeil(/mutter/i);
  const vater = _elternTeil(/vater/i);
  const geschwister = (client.contacts || [])
    .filter((c) => /geschwister|bruder|schwester/i.test(c.kind?.name || "") && c.contact)
    .map((c) => ({ ..._personVon(c), beziehung: c.kind?.name || "" }));

  // Alle aktiven Betreuer der Maßnahme (HB zuerst, dann MB, dann V) —
  // Namen in Anzeigeform "Vorname Nachname" (passend zur M365-Auswahlliste)
  const betreuerMap = new Map();
  const stichtagBetreuer = stichtagFuer(action, now);
  for (const att of action.attendants || []) {
    if (!att.user || isArchived(att.user.recName)) continue;
    if (!isCurrent(att.validFrom, att.validUntil, stichtagBetreuer)) continue;
    const rolle = att.attendantKind?.name;
    if (!ROLE_RANK[rolle]) continue;
    const prev = betreuerMap.get(String(att.user.id));
    if (!prev || ROLE_RANK[rolle] > ROLE_RANK[prev.rolle]) {
      const m = /^(.+?),\s*(.+)$/.exec(att.user.recName || "");
      betreuerMap.set(String(att.user.id), {
        name: m ? `${m[2]} ${m[1]}` : att.user.recName,
        rolle, rolleKurz: ROLE_SHORT[rolle],
        quali: (qualiMap && qualiMap[String(att.user.id)]) || "",
      });
    }
  }
  const betreuer = [...betreuerMap.values()].sort(
    (a, b) => ROLE_RANK[b.rolle] - ROLE_RANK[a.rolle] || a.name.localeCompare(b.name, "de")
  );

  return {
    kilankaId: String(client.id ?? ""),
    anzeigeName: client.recName,
    rolle: role,
    rolleKurz: ROLE_SHORT[role],
    massnahme: {
      name: action.recName || "",
      hauptmassnahme: action.mainAction === true,
    },
    // ── Vorbefüllung S1 ──
    Jugendamt: action.department?.name || "",
    Hilfeart: action.legalBasis?.name || "",
    Sachbearbeitung_JA: action.departmentResponsible?.recName || "",
    Sachbearbeitung_JA_Mail: (kontaktMails && kontaktMails.get(String(action.departmentResponsible?.id ?? ""))) || "",
    Hilfebeginn: isoDate(kDate(action.validFrom)),
    Hilfe_Ende: isoDate(kDate(action.validUntil)),
    Naechstes_HPG: isoDate(kDate(action.nextMeeting)),
    Bericht_faellig: isoDate(kDate(action.reportDueDate)),
    Aktenzeichen: action.fileReference || "",
    Fachleistungsstunden: stunden,
    Stunden_Typ: stundenTyp,
    Kontingent_Hinweis: kontingentHinweis,
    Bewilligung_Von: isoDate(bewVon),
    Bewilligung_Bis: isoDate(bewBis),
    Betreuer: betreuer,
    // ── Vorbefüllung S2 ──
    Kind_Vorname: client.firstName || "",
    Kind_Familienname: client.name || "",
    Kind_Geburtsdatum: isoDate(kDate(client.dayOfBirth)),
    Kind_Strasse: client.street || "",
    Kind_PLZ_Ort: [client.zip, client.city].filter(Boolean).join(" "),
    Sorgeberechtigte: sorgeberechtigte,
    WeitereKinder: weitereKinder,
    Mutter: mutter,
    Vater: vater,
    Geschwister: geschwister,
  };
}

// Alle Maßnahmen, in denen der Nutzer als HB/MB/V zugeordnet ist — auch beendete.
// Ausgeschlossen sind nur gelöschte bzw. archivierte Klienten, Maßnahmen und Betreuer:
// Berichte (v. a. Abschlussberichte) werden regelmäßig NACH dem Maßnahmenende
// geschrieben. Die Betreuer-Zuordnung wird zum Stichtag der Maßnahme bewertet
// (bei beendeten Maßnahmen: deren Enddatum), nicht zum heutigen Tag.
function clientsForUser(allClients, upn, now, qualiMap, ansprechpartnerMap, amtKurz) {
  const result = [];
  for (const client of allClients) {
    if (kDate(client.deletedAt) || isArchived(client.recName)) continue;

    const matches = [];
    for (const action of client.actions || []) {
      if (kDate(action.deletedAt)) continue;
      if (action.validFrom && kDate(action.validFrom) > now) continue; // künftige Maßnahme
      const stichtag = stichtagFuer(action, now);
      for (const att of action.attendants || []) {
        if (!att.user || isArchived(att.user.recName)) continue;
        if (!isCurrent(att.validFrom, att.validUntil, stichtag)) continue;
        const role = att.attendantKind?.name;
        if (!ROLE_RANK[role]) continue;
        if (upnForAttendant(att.user) !== upn) continue;
        matches.push({ action, role });
      }
    }
    if (!matches.length) continue;

    // Je Maßnahme die höchste Rolle, Maßnahmen einzeln ausliefern
    const perAction = new Map();
    for (const m of matches) {
      const key = m.action.recName || JSON.stringify(m.action.validFrom);
      const prev = perAction.get(key);
      if (!prev || ROLE_RANK[m.role] > ROLE_RANK[prev.role]) perAction.set(key, m);
    }
    for (const m of perAction.values()) {
      const profil = buildClientProfile(client, m.action, m.role, now, qualiMap, amtKurz && amtKurz.mails);
      profil.aktiv = isCurrent(m.action.validFrom, m.action.validUntil, now);
      profil.Ansprechpartner_JA = (ansprechpartnerMap && ansprechpartnerMap.get(String(m.action.department?.id ?? ""))) || [];
      profil.Ansprechpartner_JA_Mails = (ansprechpartnerMap && ansprechpartnerMap.mails && ansprechpartnerMap.mails.get(String(m.action.department?.id ?? ""))) || {};
      profil.Ansprechpartner_JA_Anreden = (ansprechpartnerMap && ansprechpartnerMap.anreden && ansprechpartnerMap.anreden.get(String(m.action.department?.id ?? ""))) || {};
      // Jugendamt: Kurzname aus Kilanka (Behörden-Stammdaten), Langname als Referenz mitliefern
      profil.Jugendamt_Lang = m.action.department?.name || "";
      profil.Jugendamt = m.action.department?.shortName
        || (amtKurz && amtKurz.get(String(m.action.department?.id ?? "")))
        || profil.Jugendamt_Lang;
      result.push(profil);
    }
  }
  // Laufende Maßnahmen zuerst, dann nach Rolle, dann nach Name
  return result.sort(
    (a, b) =>
      (b.aktiv ? 1 : 0) - (a.aktiv ? 1 : 0) ||
      ROLE_RANK[b.rolle] - ROLE_RANK[a.rolle] ||
      a.anzeigeName.localeCompare(b.anzeigeName, "de")
  );
}

// Stichtag für die Bewertung einer Maßnahme: heute, bei beendeten deren Enddatum
function stichtagFuer(action, now) {
  const bis = kDate(action.validUntil);
  return bis && bis < now ? bis : now;
}

// Je Jugendamt (department.id) alle in Kilanka eingetragenen Ansprechpartner sammeln —
// über sämtliche nicht gelöschten Maßnahmen aller nicht gelöschten Klienten.
// Ergibt die Auswahlliste "Sachbearbeitung Jugendamt" ohne zusätzliche API-Freigabe.
// Alle Jugendämter (Langname → Kurzname) aus den Maßnahmen — damit die App auch
// Bestandsberichte ohne Klientenzuordnung auf den Kurznamen umstellen kann.
function aemterListe(allClients, amtKurz) {
  const map = new Map();
  for (const client of allClients) {
    if (kDate(client.deletedAt)) continue;
    for (const action of client.actions || []) {
      if (kDate(action.deletedAt)) continue;
      const d = action.department;
      if (!d || !d.name) continue;
      const kurz = d.shortName || (amtKurz && amtKurz.get(String(d.id ?? ""))) || "";
      if (kurz && !map.has(d.name)) map.set(d.name, kurz);
    }
  }
  return [...map].map(([lang, kurz]) => ({ lang, kurz })).sort((a, b) => a.kurz.localeCompare(b.kurz, "de"));
}

function ansprechpartnerJeAmt(allClients, kontaktMails, kontaktAnreden) {
  const map = new Map();
  const anr = new Map();   // Amt -> (Name -> Anrede "Frau"/"Herr" aus dem Kilanka-Adressbuch)
  for (const client of allClients) {
    if (kDate(client.deletedAt)) continue;
    for (const action of client.actions || []) {
      if (kDate(action.deletedAt)) continue;
      const amt = String(action.department?.id ?? "");
      const name = action.departmentResponsible?.recName;
      if (!amt || !name) continue;
      if (!map.has(amt)) map.set(amt, new Map());
      const mail = (kontaktMails && kontaktMails.get(String(action.departmentResponsible?.id ?? ""))) || "";
      if (!map.get(amt).get(name)) map.get(amt).set(name, mail);   // Name -> Mailadresse (erste gefundene)
      const anrede = (kontaktAnreden && kontaktAnreden.get(String(action.departmentResponsible?.id ?? ""))) || "";
      if (!anr.has(amt)) anr.set(amt, new Map());
      if (anrede && !anr.get(amt).get(name)) anr.get(amt).set(name, anrede);
    }
  }
  const out = new Map();
  for (const [amt, m] of map) out.set(amt, [...m.keys()].sort((a, b) => a.localeCompare(b, "de")));
  // Mailadressen je Amt als Objekt Name -> Mail (fuer den Berichtsversand an die ASD)
  const mails = new Map();
  for (const [amt, m] of map) mails.set(amt, Object.fromEntries(m));
  out.mails = mails;
  // Anreden je Amt als Objekt Name -> "Frau"/"Herr" (fuer "Hallo Frau Nachname" in der ASD-Mail)
  const anreden = new Map();
  for (const [amt, m] of anr) anreden.set(amt, Object.fromEntries(m));
  out.anreden = anreden;
  return out;
}

// ═══════════════════════════════════════════════════════════════
// Cockpit-Berechtigungen
// GF sehen alle, Teamleitungen ihr Team (Azure-AD directReports,
// dieselbe Hierarchie wie die Organisation-App), alle anderen nur sich.
// ═══════════════════════════════════════════════════════════════
const GF_UPNS = [
  "sonja.peltz@praxisneuewege.de",
  "markus.peltz@praxisneuewege.de",
];

// Graph-Sammlungen vollständig einlesen. Graph liefert pro Antwort nur EINE
// Seite und verlinkt den Rest über @odata.nextLink. Bei $expand ist die
// Seitengröße zudem deutlich kleiner als ein angefordertes $top — ohne diese
// Schleife wäre das Ergebnis still unvollständig.
// Fehler werden geworfen, nicht verschluckt: die Aufrufer sind fail-closed und
// sollen lieber leer als halb befüllt weiterarbeiten.
async function graphAlleSeiten(startUrl, graphToken, kontext) {
  const alle = [];
  let url = startUrl;
  for (let seite = 0; url && seite < 50; seite++) { // Sicherheitslimit: 50 Seiten
    const r = await fetch(url, { headers: { Authorization: `Bearer ${graphToken}` } });
    if (!r.ok) throw new Error(`Graph ${kontext}: HTTP ${r.status} auf Seite ${seite + 1}`);
    const j = await r.json();
    alle.push(...(j.value || []));
    url = j["@odata.nextLink"] || null;
  }
  return alle;
}

// directReports des Aufrufers über SEIN Graph-Token (X-Graph-Token).
// /me/... garantiert: Es sind zwingend die eigenen Reports — nicht fälschbar.
// Rueckgabe { reports, fehler }: "keine Reports" und "Graph nicht erreichbar"
// sind NICHT dasselbe. Vorher fuehrten beide zu rolle="fk" — ein Graph-429 oder
// abgelaufenes X-Graph-Token sperrte damit eine Teamleitung mit der irrefuehrenden
// Meldung aus, das Cockpit sei ihr "vorbehalten".
// Fehlendes Token ist bewusst KEIN Fehler: dann greift wie bisher der fk-Pfad.
async function fetchDirectReports(graphToken) {
  if (!graphToken) return { reports: [], fehler: null };
  try {
    const value = await graphAlleSeiten(
      "https://graph.microsoft.com/v1.0/me/directReports?$select=displayName,userPrincipalName,mail&$top=999",
      graphToken,
      "me/directReports"
    );
    const reports = value
      .map((u) => ({
        upn: (u.mail || u.userPrincipalName || "").toLowerCase(),
        name: u.displayName || u.userPrincipalName || "",
      }))
      .filter((u) => u.upn.endsWith(`@${MAIL_DOMAIN}`));
    return { reports, fehler: null };
  } catch (e) {
    console.warn("directReports nicht ermittelbar:", e.message);
    return { reports: [], fehler: e.message };
  }
}

// 503 statt 403, wenn die Rolle wegen eines Graph-Ausfalls nicht bestimmbar war.
// Ein echter Fachkraft-Zugriff liefert 200 mit leerer Liste und damit fehler=null,
// bekommt also weiterhin sauber 403.
function graphAusfall(dr, origin) {
  if (!dr.fehler) return null;
  return json(
    { error: "Berechtigung derzeit nicht prüfbar — Microsoft Graph antwortet nicht. Bitte in einer Minute erneut versuchen.", detail: dr.fehler },
    503, origin
  );
}

// Betreuer-Namen aus den Klienten-Zuordnungen (upn → recName).
// Immer verfügbar — der attendants-Zweig trägt die ganze App.
async function attendantNamen(env) {
  const map = new Map();
  const clients = await fetchKilankaClients(env);
  for (const client of clients || []) {
    if (kDate(client.deletedAt)) continue;
    for (const action of client.actions || []) {
      for (const att of action.attendants || []) {
        const u = att.user;
        if (!u || isArchived(u.recName)) continue;
        const upn = upnForAttendant(u);
        if (upn && !map.has(upn)) map.set(upn, u.recName);
      }
    }
  }
  return map;
}

// Vorgesetzten-Zuordnung aller Nutzer über EINE Graph-Abfrage
// (gleiche Hierarchie-Quelle wie die Organisation-App).
async function fetchManagerMap(graphToken) {
  const map = new Map();
  if (!graphToken) return map;
  try {
    // Bewusst OHNE $top: mit $expand begrenzt Graph die Seitengröße selbst und
    // lehnt große $top-Werte teilweise ab. Die Seitengröße bestimmt Graph,
    // den Rest holt graphAlleSeiten über @odata.nextLink nach.
    const value = await graphAlleSeiten(
      "https://graph.microsoft.com/v1.0/users?$select=userPrincipalName,mail&$expand=manager($select=displayName,userPrincipalName,mail)",
      graphToken,
      "users/$expand=manager"
    );
    for (const u of value) {
      const upn = (u.mail || u.userPrincipalName || "").toLowerCase();
      const m = u.manager;
      if (!upn || !m) continue;
      map.set(upn, {
        upn: (m.mail || m.userPrincipalName || "").toLowerCase(),
        name: m.displayName || m.userPrincipalName || "",
      });
    }
  } catch (e) {
    // Leere Map = GF-Vorschau zeigt nur die Leitung selbst. Ohne Log war nicht
    // unterscheidbar, ob jemand wirklich kein Team hat oder Graph gescheitert ist.
    console.warn("Manager-Map nicht ermittelbar:", e.message);
  }
  return map;
}

// Alle aktiven Mitarbeitenden aus Kilanka (für die GF-Auswahlliste).
// Fallback: Betreuer aus den Klienten-Zuordnungen (immer verfügbar).
async function alleAktivenMitarbeiter(env) {
  const seen = new Set();
  const list = [];
  const add = (upn, name) => {
    if (!upn || seen.has(upn)) return;
    seen.add(upn);
    list.push({ upn, name: name || upn });
  };
  try {
    const users = await fetchCockpitUsers(env);
    for (const u of users || []) {
      const rn = userRecName(u);
      if (kDate(u.deletedAt) || isArchived(rn)) continue;
      if (/^\s*nicht\s/i.test(rn || "")) continue; // Alteinträge
      add((UPN_OVERRIDES[String(u.id)] ?? deriveEmail(rn) ?? "").toLowerCase(), rn);
    }
  } catch (e) { console.warn("users nicht verfügbar → Fallback unten —", e.message); }
  if (list.length === 0) {
    // recName im users-Graphen nicht freigegeben → Namen aus den
    // Klienten-Zuordnungen ableiten
    const map = await attendantNamen(env);
    for (const [upn, name] of map) add(upn, name);
  }
  return list.sort((a, b) => a.name.localeCompare(b.name, "de"));
}

// ═══════════════════════════════════════════════════════════════
// Mitarbeiter-Cockpit (mitarbeiter-cockpit-beta.html)
// Defensiv: nicht freigegebene Kilanka-Zweige liefern null statt Fehler.
// ═══════════════════════════════════════════════════════════════

// users: Stammdaten fürs Cockpit — unbekannte Felder ignoriert Kilanka still
// Graph exakt entlang der Freigabe vom 13.07.2026:
// kein recName (Name aus name+firstName), kein entryDate (frühester
// Vertragsbeginn), Vertragsstunden in targetHours.weeklyHours.
const COCKPIT_USER_GRAPH = {
  id: 1, name: 1, firstName: 1, deletedAt: 1, weeklyHours: 1,
  targetHours: { validFrom: 1, validUntil: 1, weeklyHours: 1, monthlyHours: 1 },
  contracts: { validFrom: 1, validUntil: 1, orgUnit: { name: 1 } },
  workQualifications: { validFrom: 1, validUntil: 1, qualification: { name: 1 } },
  // Zusatzfelder: Schlüssel = exakte UI-Labels, Werte als {$date} (Doku §14).
  // "Ersthelfer" und "UVV" ergänzen, sobald in Kilanka als Zusatzfeld angelegt.
  udf: {
    "Erhöhung": 1, "Führungszeugnis": 1, "Führerschein": 1, "Datenschutz": 1,
    "Verfassungstreue": 1, "BEH Ausbildung": 1, "Weiter/Fortbildung": 1,
  },
  $limit: 1000,
};

// users liefert kein recName → "Nachname, Vorname" selbst bauen
function userRecName(u) {
  if (u.recName) return u.recName;
  if (u.name && u.firstName) return `${u.name}, ${u.firstName}`;
  return u.name || null;
}

const COCKPIT_ABSENCES_GRAPH = {
  begin: 1, end: 1, totalDays: 1, type: 1, status: 1,
  absenceType: { name: 1, internalName: 1 },
  vacationEntitlement: { description: 1 }, // Urlaubsanspruch (Text, Zahl wird geparst)
  attestationType: 1, attestationDate: 1,  // eAU/AU (lt. offizieller Referenz; Freischaltung wird zur Laufzeit erkannt)
  user: { id: 1, recName: 1 },
  $limit: 1000,
};

// accounting/invoices: FLS-Ist (verifiziert 13.07.2026, s. docs/kilanka-api.md §13)
const COCKPIT_INVOICES_GRAPH = {
  id: 1, number: 1, deletedAt: 1,
  deliveryFrom: 1, deliveryUntil: 1,
  client: { id: 1 },
  lines: { approval: { id: 1 }, quantity: 1, costCenter: 1 },
};

let cockpitUsersCache = { data: null, fetchedAt: 0 };
let cockpitAbsencesCache = { data: null, fetchedAt: 0, verfuegbar: null };
let cockpitInvoicesCache = { data: null, fetchedAt: 0 };

// Minimal-Graph: nur Felder, die nachweislich freigegeben sind (Stand 11.07.)
const COCKPIT_USER_GRAPH_MINIMAL = {
  id: 1, name: 1, firstName: 1, deletedAt: 1,
  workQualifications: { validFrom: 1, validUntil: 1, qualification: { name: 1 } },
  $limit: 1000,
};

async function fetchCockpitUsers(env) {
  if (cockpitUsersCache.data && Date.now() - cockpitUsersCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000)
    return cockpitUsersCache.data;
  let data, voll = true;
  try {
    data = await kilankaPost(env, "users", COCKPIT_USER_GRAPH);
  } catch (e) {
    // Erweiterte Felder (contracts/entryDate/targetHours) noch nicht freigegeben
    // → strukturelle Validierung (Kilanka 400). Rückfall auf Minimal-Graph.
    data = await kilankaPost(env, "users", COCKPIT_USER_GRAPH_MINIMAL);
    voll = false;
  }
  cockpitUsersCache = { data, fetchedAt: Date.now(), voll };
  return data;
}

async function fetchCockpitAbsences(env) {
  const alter = Date.now() - (cockpitAbsencesCache.fetchedAt || 0);
  // Erfolgreiche Antworten: volle TTL. Fehlschläge: nur 45 s halten, damit ein
  // transienter 429 (z. B. durch die Team-Aggregat-Abfrage) den Zweig nicht
  // 10 Minuten lang als "Modell nicht freigegeben" erscheinen lässt.
  if (cockpitAbsencesCache.fetchedAt) {
    if (cockpitAbsencesCache.verfuegbar === true && alter < CACHE_TTL_MIN * 60 * 1000) return cockpitAbsencesCache;
    if (cockpitAbsencesCache.verfuegbar === false && alter < 45 * 1000) return cockpitAbsencesCache;
  }
  try {
    // Die attestation-Felder stammen aus dem WIP-Katalog. Falls der Endpunkt
    // sie (anders als /clients) NICHT still ignoriert, sondern den Request
    // ablehnt, würde die komplette Abwesenheitslogik ausfallen — deshalb:
    // erst mit AU-Feldern versuchen, bei Fehlschlag ohne sie wiederholen.
    const laden = async (graph) => {
      const data = [];
      const limit = graph.$limit || 1000;
      for (let offset = 0; ; offset += limit) {
        const page = await kilankaPost(env, "users/absences", { ...graph, $offset: offset });
        if (Array.isArray(page)) data.push(...page);
        if (!Array.isArray(page) || page.length < limit) break;
      }
      return data;
    };
    let data;
    try {
      data = await laden(COCKPIT_ABSENCES_GRAPH);
    } catch (e) {
      const { attestationType, attestationDate, ...ohneAu } = COCKPIT_ABSENCES_GRAPH;
      data = await laden(ohneAu);
    }
    cockpitAbsencesCache = { data, fetchedAt: Date.now(), verfuegbar: true };
  } catch (e) {
    const strukturell = /Kilanka 4(00|03)/.test(e.message || ""); // Graph nicht freigegeben
    if (!strukturell && cockpitAbsencesCache.verfuegbar === true && cockpitAbsencesCache.data) {
      // Transient (429/5xx) und alte Daten vorhanden → stale weiterverwenden
      cockpitAbsencesCache.fetchedAt = Date.now() - CACHE_TTL_MIN * 60 * 1000 + 60 * 1000; // Retry in ~1 min
      return cockpitAbsencesCache;
    }
    cockpitAbsencesCache = { data: null, fetchedAt: Date.now(), verfuegbar: false, transient: !strukturell };
  }
  return cockpitAbsencesCache;
}

async function fetchCockpitInvoices(env) {
  if (cockpitInvoicesCache.data && Date.now() - cockpitInvoicesCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000)
    return cockpitInvoicesCache.data;
  const alle = [];
  for (let offset = 0; offset < 10000; offset += 1000) {
    const g = { ...COCKPIT_INVOICES_GRAPH, $limit: 1000, $offset: offset };
    const batch = await kilankaPost(env, "accounting/invoices", g);
    if (!batch || !batch.length) break;
    alle.push(...batch);
    if (batch.length < 1000) break;
    await new Promise((r) => setTimeout(r, 700)); // Rate Limit 10/5s
  }
  cockpitInvoicesCache = { data: alle, fetchedAt: Date.now() };
  return alle;
}

// ── Feiertage Bayern (Gauß'sche Osterformel) — identisch zum Frontend-Helper
// in mitarbeiter-cockpit-beta.html, für das arbeitstags-korrigierte Soll ──
function ostersonntag(jahr) {
  const a = jahr % 19, b = Math.floor(jahr / 100), c = jahr % 100, d = Math.floor(b / 4),
    e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3),
    h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return new Date(Date.UTC(jahr, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1));
}
function feiertageBayern(jahr) { // inkl. Mariä Himmelfahrt (gesamtes Einzugsgebiet)
  const plus = (d, t) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + t); return x; };
  const iso = (d) => d.toISOString().slice(0, 10);
  const o = ostersonntag(jahr);
  return new Set([`${jahr}-01-01`, `${jahr}-01-06`, iso(plus(o, -2)), iso(plus(o, 1)),
    `${jahr}-05-01`, iso(plus(o, 39)), iso(plus(o, 50)), iso(plus(o, 60)),
    `${jahr}-08-15`, `${jahr}-10-03`, `${jahr}-11-01`, `${jahr}-12-25`, `${jahr}-12-26`]);
}
function arbeitstageBayern(von, bis) { // Date-Objekte (UTC), Grenzen inklusive
  if (!von || !bis || bis < von) return 0;
  const ft = new Set();
  for (let j = von.getUTCFullYear(); j <= bis.getUTCFullYear(); j++) feiertageBayern(j).forEach((t) => ft.add(t));
  let n = 0;
  for (let d = new Date(von); d <= bis; d.setUTCDate(d.getUTCDate() + 1)) {
    const wt = d.getUTCDay();
    if (wt !== 0 && wt !== 6 && !ft.has(d.toISOString().slice(0, 10))) n++;
  }
  return n;
}

function decimalToNumber(w) {
  if (w == null) return 0;
  if (typeof w === "number") return w;
  return parseFloat(w.$decimal ?? w) || 0;
}

// Urlaubsanspruch aus vacationEntitlement.description parsen:
// "30 + 4" (Anspruch + Übertrag) → Summe (explizit inkl. Übertrag),
// sonst größte plausible Zahl 20–60 (Jahreszahlen wie "2026" zählen nicht).
function parseAnspruch(beschr) {
  if (!beschr) return null;
  const plus = /(\d{1,2})\s*\+\s*(\d{1,2})/.exec(beschr);
  if (plus) return { wert: parseInt(plus[1], 10) + parseInt(plus[2], 10), explizitInklUebertrag: true };
  const kandidaten = (beschr.match(/\d+/g) || []).map(Number).filter((n) => n >= 20 && n <= 60);
  return kandidaten.length ? { wert: Math.max(...kandidaten), explizitInklUebertrag: false } : null;
}

// Anteiliger Jahresanspruch bei Eintritt im Jahr (Zwölftelung, volle Monate)
function anteiligerAnspruch(anspruch, eintrittIso, jahr) {
  const e = eintrittIso ? new Date(eintrittIso + "T12:00:00Z") : null;
  if (!e || e.getUTCFullYear() !== jahr) return anspruch;
  let monate = 12 - e.getUTCMonth();
  if (e.getUTCDate() > 1) monate -= 1; // angebrochener Eintrittsmonat zählt nicht
  return Math.round(anspruch * Math.max(0, monate) / 12 * 2) / 2;
}

function classifyAbsence(a) {
  const t = (a.type || a.absenceType?.internalName || "").toLowerCase();
  const n = (a.absenceType?.name || "").toLowerCase();
  if (n.includes("regeneration") || t.includes("regeneration")) return "regeneration";
  if (t === "vacation" || n.includes("urlaub")) return "urlaub";
  if (n.includes("kind")) return "kindkrank";
  if (t === "sick" || t === "illness" || n.includes("krank")) return "krank";
  return "sonstig";
}

// Klienten-Status (UDFs): Datenschutz, Schweigepflichtentbindung, Bewilligungs-Status
const CLIENT_STATUS_GRAPH = {
  id: 1, deletedAt: 1,
  udf: { "Datenschutz": 1, "Entbindung SP": 1, "Bewilligungs-Status": { recName: 1 } },
  $limit: 1000,
};
let clientStatusCache = { map: null, fetchedAt: 0 };
async function fetchClientStatusMap(env) {
  if (clientStatusCache.map && Date.now() - clientStatusCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000)
    return clientStatusCache.map;
  const map = new Map();
  try {
    const data = await kilankaPost(env, "clients", CLIENT_STATUS_GRAPH);
    for (const cl of data || []) {
      if (kDate(cl.deletedAt)) continue;
      const u = cl.udf || {};
      map.set(String(cl.id), {
        ds: !!kDate(u["Datenschutz"]),
        spe: !!kDate(u["Entbindung SP"]),
        bew: /bewilligt/i.test(u["Bewilligungs-Status"]?.recName || ""),
        bewText: u["Bewilligungs-Status"]?.recName || null,
      });
    }
  } catch (e) { console.warn("Status optional —", e.message); }
  clientStatusCache = { map, fetchedAt: Date.now() };
  return map;
}

// Alle HB-Fälle über ALLE Mitarbeitenden zum Stichtag (id, Name, Amt, Hilfeart,
// Maßnahme) — Grundlage der Amt-basierten Zielerreichung im Manager-Cockpit,
// unabhängig davon, wessen Team in der Tabellen-Sicht steht.
async function alleHbFaelle(env, now) {
  // Karenz für Anschluss-Maßnahmen: Endet eine Maßnahme und folgt die nächste
  // mit einer Lücke von maximal 7 Tagen, gilt der Fall als durchlaufend aktiv —
  // auch wenn der Stichtag genau in die Lücke fällt (typisch: Quartalswechsel,
  // Maßnahme bis 30.06., Anschluss ab 01.07.). Verhindert Schein-Zu-/Abgänge.
  const KARENZ_MS = 7 * 24 * 3600 * 1000;
  const clients = await fetchKilankaClients(env);
  const map = new Map();

  // Archivierte Klienten und Betreuer bleiben in der HISTORISCHEN Auswertung —
  // maßgeblich ist, ob Maßnahme/Betreuung zum Stichtag lief. Das Archiv-Flag hat
  // keinen Zeitstempel; ohne diese Regel fehlen beendete Fälle in alten
  // Beständen und Abgänge werden unsichtbar. Schutz gegen Datenlücken: bei
  // archivierten Einträgen zählen nur Zeiträume MIT Enddatum (sonst würde ein
  // vergessenes validUntil den Fall für immer als aktiv werten).
  const hbAktuell = (action, t) => (action.attendants || []).some((a) => {
    if (!a.user || a.attendantKind?.name !== "Hauptbetreuer") return false;
    if (isArchived(a.user.recName) && !kDate(a.validUntil)) return false;
    return isCurrent(a.validFrom, a.validUntil, t);
  });
  // Für Brücken-Maßnahmen (liegen zeitlich neben dem Stichtag) genügt ein HB.
  const hbVorhanden = (action) => (action.attendants || []).some(
    (a) => a.user && a.attendantKind?.name === "Hauptbetreuer"
  );

  for (const client of clients || []) {
    // Kilanka-Archiv nutzt ZWEI Marker (s. docs/kilanka-api-erkenntnisse.md §7):
    // deletedAt gesetzt ODER recName-Präfix "[archiviert]". Beides bedeutet
    // "Fall beendet und archiviert", NICHT "Datensatz ungültig" — für
    // historische Stichtage müssen diese Fälle mitzählen.
    const archiviertAm = kDate(client.deletedAt);
    const archiviert = !!archiviertAm || isArchived(client.recName);
    const acts = (client.actions || []).filter((a) => {
      if (kDate(a.deletedAt)) return false;
      if (!archiviert) return true;
      const bis = kDate(a.validUntil);
      if (!bis) return false; // Archiv ohne Maßnahmen-Enddatum: nicht werten
      // deletedAt VOR Maßnahmen-Ende → Fehlanlage/Löschung, kein Archiv
      if (archiviertAm && archiviertAm < bis) return false;
      return true;
    });

    // 1) Regulär: Maßnahme mit aktivem HB läuft zum Stichtag
    let treffer = acts.find((a) => isCurrent(a.validFrom, a.validUntil, now) && hbAktuell(a, now));

    // 2) Karenz: Stichtag liegt in einer Übergangs-Lücke ≤ 7 Tage
    if (!treffer) {
      let vorher = null, nachher = null;
      for (const a of acts) {
        if (!hbVorhanden(a)) continue;
        const von = kDate(a.validFrom), bis = kDate(a.validUntil);
        if (bis && bis < now && (!vorher || bis > kDate(vorher.validUntil))) vorher = a;
        if (von && von > now && (!nachher || von < kDate(nachher.validFrom))) nachher = a;
      }
      if (vorher && nachher) {
        const luecke = kDate(nachher.validFrom) - kDate(vorher.validUntil);
        if (luecke >= 0 && luecke <= KARENZ_MS) treffer = nachher; // Amt/Hilfeart der Anschluss-Maßnahme
      }
    }

    if (treffer && !map.has(String(client.id))) {
      map.set(String(client.id), {
        id: String(client.id),
        name: client.recName || String(client.id),
        amt: treffer.department?.name || "",
        hilfeart: treffer.legalBasis?.name || "",
        massnahme: treffer.recName || "",
      });
    }
  }
  return [...map.values()];
}

// ═══════════════════════════════════════════════════════════════
// Jugendamt-Cockpit: alle Hilfen (Maßnahmen) ab 01.04.2024, inkl. Archiv.
// Eine Zeile je (Klient, Maßnahme) mit Amt, Sachbearbeitung, Hilfeart,
// Laufzeit und PNW-Betreuung — Aggregation macht das Frontend.
// ═══════════════════════════════════════════════════════════════
let amtKurznameCache = { map: null, fetchedAt: 0 };
async function fetchAmtKurznamen(env) {
  if (amtKurznameCache.map && Date.now() - amtKurznameCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return amtKurznameCache.map;
  }
  const map = new Map();
  map.mails = new Map();   // Kontakt-ID -> E-Mail
  try {
    for (let offset = 0; ; offset += 1000) {
      const page = await kilankaPost(env, "contacts", {
        id: 1, shortName: 1, email: 1, deletedAt: 1, $limit: 1000, $offset: offset,
      });
      if (!Array.isArray(page)) break;
      for (const k of page) {
        if (k?.shortName) map.set(String(k.id), k.shortName);
        // E-Mail je Kontakt-ID (fuer den Berichtsversand an die ASD-Sachbearbeitung)
        const mail = String(k?.email || "").trim().toLowerCase();
        if (mail && !kDate(k.deletedAt)) map.mails.set(String(k.id), mail);
      }
      if (page.length < 1000) break;
    }
  } catch (e) {
    // Kurznamen sind nice-to-have: bei Fehler (z. B. contacts nicht im
    // Token-Scope) mit vollen Amtsnamen weiterarbeiten
    console.warn("Kurzname-Abruf (contacts) fehlgeschlagen:", e.message);
  }
  // Anrede (Frau/Herr) je Kontakt-ID in eigener Abfrage: fehlt contactTitle im freigegebenen Graphen,
  // bleiben Kurznamen und Mailadressen davon unberuehrt
  map.anreden = new Map();
  try {
    for (let offset = 0; ; offset += 1000) {
      const page = await kilankaPost(env, "contacts", {
        id: 1, contactTitle: { name: 1 }, $limit: 1000, $offset: offset,
      });
      if (!Array.isArray(page)) break;
      for (const k of page) {
        const t = String(k?.contactTitle?.name || "").trim();
        if (/^frau$/i.test(t)) map.anreden.set(String(k.id), "Frau");
        else if (/^herr(n)?$/i.test(t)) map.anreden.set(String(k.id), "Herr");
      }
      if (page.length < 1000) break;
    }
  } catch (e) {
    console.warn("Anrede-Abruf (contacts.contactTitle) fehlgeschlagen:", e.message);
  }
  if (map.size || map.mails.size) amtKurznameCache = { map, fetchedAt: Date.now() };
  return map;
}

const JA_ZEITRAUM_VON = "2024-04-01";

function jugendamtFaelle(clients, now, amtKurz) {
  const von0 = new Date(JA_ZEITRAUM_VON + "T00:00:00Z");
  const rows = [];
  for (const client of clients || []) {
    const archiviertAm = kDate(client.deletedAt);
    const archiviert = !!archiviertAm || isArchived(client.recName);
    const klientName = (client.recName || String(client.id))
      .replace(/^\[archiviert\]\s*/i, "");

    for (const a of client.actions || []) {
      if (kDate(a.deletedAt)) continue; // gelöschte Maßnahme = Fehlanlage
      const von = kDate(a.validFrom);
      let bis = kDate(a.validUntil);

      // Archiv-Schutzregeln (identisch zu alleHbFaelle, s. Doku §7):
      // - Archiv ohne Maßnahmen-Ende: vergessenes validUntil → Archivdatum
      //   als Ende werten (ohne Archivdatum: nicht werten)
      // - Archivierung VOR Maßnahmen-Ende: Fehlanlage/Löschung → nicht werten
      if (archiviert && !bis) {
        if (!archiviertAm) continue;
        bis = archiviertAm;
      } else if (archiviert && archiviertAm && archiviertAm < bis) {
        continue;
      }

      // Zeitraumfilter: Hilfe überlappt [01.04.2024, heute]
      if (bis && bis < von0) continue;       // vor dem Fenster beendet
      if (von && von > now) continue;        // noch nicht begonnen

      const laufend = !bis || bis >= now;
      const endeEff = laufend ? now : bis;
      const dauerMonate = von
        ? Math.round(((endeEff - von) / (30.44 * 864e5)) * 10) / 10
        : null;

      // PNW-Betreuung: alle Zuordnungen mit Rolle; Hauptbetreuer bevorzugt
      // die zum (effektiven) Ende gültige Zuordnung, sonst die jüngste.
      const betreuer = (a.attendants || [])
        .filter((t) => t.user?.recName)
        .map((t) => ({
          name: t.user.recName.replace(/^\[archiviert\]\s*/i, ""),
          rolle: t.attendantKind?.name || "",
          aktuell: isCurrent(t.validFrom, t.validUntil, endeEff),
          _von: kDate(t.validFrom)?.getTime() || 0,
        }));
      const hbs = betreuer.filter((b) => b.rolle === "Hauptbetreuer");
      const hb =
        hbs.find((b) => b.aktuell)?.name ||
        hbs.sort((x, y) => y._von - x._von)[0]?.name ||
        betreuer.find((b) => b.aktuell)?.name || null;
      for (const b of betreuer) delete b._von;

      rows.push({
        klientId: String(client.id),
        klient: klientName,
        archiviert,
        jugendamt:
          a.department?.shortName ||
          (amtKurz && amtKurz.get(String(a.department?.id))) ||
          a.department?.name || "— ohne Amt —",
        jugendamtLang: a.department?.name || null,
        sachbearbeitung: a.departmentResponsible?.recName || null,
        rechtsgrundlage: a.legalBasis?.name || null,
        hilfe: a.recName || null,
        aktenzeichen: a.fileReference || null,
        beginn: isoDate(von),
        ende: laufend ? null : isoDate(bis),
        laufend,
        dauerMonate,
        hb,
        betreuer: betreuer.map(({ name, rolle, aktuell }) => ({ name, rolle, aktuell })),
        wochenstunden: bewilligteWochenstunden(a, now),
      });
    }
  }
  return rows;
}

// Werktage (Mo–Fr) zwischen zwei ISO-Daten, beide inklusive
function werktage(vonIso, bisIso) {
  let n = 0;
  const d = new Date(vonIso + "T12:00:00Z"), ende = new Date(bisIso + "T12:00:00Z");
  while (d <= ende) {
    const w = d.getUTCDay();
    if (w >= 1 && w <= 5) n++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return n;
}

// Vertretungslage: HB-Fälle einer Person mit der Frage, ob im Zeitraum
// [von, bis] eine Vertretung (attendantKind "Vertretung") eingetragen ist.
async function vertretungsLage(env, kilankaUserId, von, bis) {
  const clients = await fetchKilankaClients(env);
  const ueberlappt = (a) =>
    (!kDate(a.validFrom) || kDate(a.validFrom) <= bis) &&
    (!kDate(a.validUntil) || kDate(a.validUntil) >= von);
  const res = [];
  for (const client of clients || []) {
    if (kDate(client.deletedAt) || isArchived(client.recName)) continue;
    for (const action of client.actions || []) {
      if (kDate(action.deletedAt)) continue;
      const aVon = kDate(action.validFrom), aBis = kDate(action.validUntil);
      if ((aBis && aBis < von) || (aVon && aVon > bis)) continue;
      const atts = (action.attendants || []).filter((a) => a.user);
      const istHB = atts.some((a) => String(a.user.id) === kilankaUserId &&
        a.attendantKind?.name === "Hauptbetreuer" && ueberlappt(a));
      if (!istHB) continue;
      const vertr = atts.find((a) => String(a.user.id) !== kilankaUserId &&
        a.attendantKind?.name === "Vertretung" && ueberlappt(a) && !isArchived(a.user.recName));
      res.push({ fall: client.recName || String(client.id), vertretung: vertr ? (vertr.user.recName || "unbekannt") : null });
      break; // ein Eintrag je Fall genügt
    }
  }
  return res.sort((x, y) => x.fall.localeCompare(y.fall, "de"));
}

async function buildCockpit(env, upn, now) {
  const jahr = now.getFullYear();

  // ── a) Klienten, FLS-Soll, approval-IDs, HB-Klienten-IDs ──
  let clients;
  try {
    clients = await fetchKilankaClients(env);
  } catch (e) {
    throw new Error(`Klienten-Abruf: ${e.message}`);
  }
  let hb = 0, mb = 0, v = 0, sollWochenstunden = 0;
  const approvalIds = new Set();
  const hbClientIds = new Set();
  const hbFallNamen = new Map(); // id → recName (für Zu-/Abgangs-Listen im Manager-Cockpit)
  const alleClientIds = new Set(); // HB+MB+V — für Status-Aggregation
  const rolleFaelle = { hb: [], mb: [], v: [] }; // Klientenlisten je Rolle (Detail-Ansicht)
  const clientNamen = new Map();   // id → recName (für Fehlt-Listen der Status-Chips)
  for (const client of clients || []) {
    if (kDate(client.deletedAt) || isArchived(client.recName)) continue;
    let besteRolle = 0;
    for (const action of client.actions || []) {
      if (kDate(action.deletedAt) || !isCurrent(action.validFrom, action.validUntil, now)) continue;
      const att = (action.attendants || []).find(
        (a) => a.user && !isArchived(a.user.recName) &&
               isCurrent(a.validFrom, a.validUntil, now) &&
               ROLE_RANK[a.attendantKind?.name] &&
               upnForAttendant(a.user) === upn
      );
      if (!att) continue;
      const rang = ROLE_RANK[att.attendantKind.name];
      if (rang > besteRolle) besteRolle = rang;
      alleClientIds.add(String(client.id));
      clientNamen.set(String(client.id), client.recName || String(client.id));
      if (rang !== 3) continue; // Soll/Ist nur über Hauptbetreuung (keine Doppelzählung)
      hbClientIds.add(String(client.id));
      hbFallNamen.set(String(client.id), { name: client.recName || String(client.id), amt: action.department?.name || "", hilfeart: action.legalBasis?.name || "", massnahme: action.recName || "" });
      // Anteil aus Kilanka-Zuordnung (amount, z. B. 50/100 bei geteilter Betreuung);
      // Fallback: 1/AnzahlHauptbetreuer, sonst 1.
      const aktuelleHbMb = (action.attendants || []).filter(
        (a) => a.user && ["Hauptbetreuer", "Mitbetreuer"].includes(a.attendantKind?.name) &&
               isCurrent(a.validFrom, a.validUntil, now)
      );
      const amtWert = (v) => {
        const h = durationToHours(v);
        if (h != null) return h;
        const n = parseFloat(v?.$decimal ?? v);
        return Number.isFinite(n) ? n : null;
      };
      const amounts = aktuelleHbMb.map((a) => amtWert(a.amount));
      const meinAmt = amtWert(att.amount);
      const summe = amounts.every((v) => v != null && v > 0) ? amounts.reduce((s, v) => s + v, 0) : null;
      let anteil = 1;
      if (summe && meinAmt) anteil = meinAmt / summe;
      else {
        const hbAnzahl = aktuelleHbMb.filter((a) => a.attendantKind?.name === "Hauptbetreuer").length;
        if (hbAnzahl > 1) anteil = 1 / hbAnzahl;
      }
      for (const q of action.quotas || []) {
        if (kDate(q.deletedAt)) continue; // gelöschtes Kontingent
        if (q.timeBase === "quantity") continue;
        for (const ap of q.approvals || []) {
          if (ap.id) approvalIds.add(String(ap.id));
        }
        const appr = pickApproval(q.approvals, now);
        if (!appr || appr.stunden == null || appr.status !== "aktuell") continue;
        switch (q.timeBase) {
          case "week": sollWochenstunden += appr.stunden * anteil; break;
          case "month_current": sollWochenstunden += ((appr.stunden * 12) / 52) * anteil; break;
          case "pool": {
            const wochen = appr.von && appr.bis ? Math.max(1, (appr.bis - appr.von) / 6048e5) : null;
            if (wochen) sollWochenstunden += (appr.stunden / wochen) * anteil;
            break;
          }
        }
        break; // erstes verwertbares Kontingent der Maßnahme
      }
    }
    if (besteRolle === 3) { hb++; rolleFaelle.hb.push(client.recName || String(client.id)); }
    else if (besteRolle === 2) { mb++; rolleFaelle.mb.push(client.recName || String(client.id)); }
    else if (besteRolle === 1) { v++; rolleFaelle.v.push(client.recName || String(client.id)); }
  }

  // Klienten-Status (UDF) über die betreuten Klienten aggregieren
  let klientenStatus = null;
  try {
    const statusMap = await fetchClientStatusMap(env);
    if (statusMap.size) {
      const zaehle = (f) => {
        let ok = 0, gesamt = 0;
        const fehlt = [];
        for (const id of alleClientIds) {
          const s = statusMap.get(id);
          if (!s) continue;
          gesamt++;
          if (f(s)) ok++;
          else fehlt.push(clientNamen.get(id) || "Fall-ID " + id);
        }
        fehlt.sort((a, b) => a.localeCompare(b, "de"));
        return { ok, gesamt, fehlt };
      };
      klientenStatus = { ds: zaehle((s) => s.ds), spe: zaehle((s) => s.spe), bew: zaehle((s) => s.bew) };
    }
  } catch (e) { console.warn("Klienten-Status (DS/SPE/Bewilligung) nicht ermittelbar —", e.message); }

  // ── b) Stammdaten ──
  let person = null, nachweise = null, erhoehung = null;
  try {
    const users = await fetchCockpitUsers(env);
    const me = (users || []).find((u) => {
      if (kDate(u.deletedAt)) return false;
      const rn = userRecName(u);
      return ((UPN_OVERRIDES[String(u.id)] ?? deriveEmail(rn) ?? "").toLowerCase()) === upn;
    });
    if (me) {
      const vertrag = (me.contracts || []).find((ct) => isCurrent(ct.validFrom, ct.validUntil, now));
      const soll = (me.targetHours || []).find((t) => isCurrent(t.validFrom, t.validUntil, now));
      const quali = (me.workQualifications || [])
        .filter((q) => q.qualification?.name && isCurrent(q.validFrom, q.validUntil, now))
        .sort((a, b) => (kDate(b.validFrom)?.getTime() || 0) - (kDate(a.validFrom)?.getTime() || 0))[0];
      // Vertragsstunden: targetHours.weeklyHours, sonst monthlyHours/(52/12), sonst users.weeklyHours
      let wochenstunden = durationToHours(soll?.weeklyHours);
      if (wochenstunden == null) {
        const mh = durationToHours(soll?.monthlyHours);
        if (mh != null) wochenstunden = (mh * 12) / 52;
      }
      if (wochenstunden == null) wochenstunden = durationToHours(me.weeklyHours);
      // Eintritt: frühester Vertragsbeginn (entryDate nicht im Graphen)
      const eintritt = (me.contracts || [])
        .map((ct) => kDate(ct.validFrom))
        .filter(Boolean)
        .sort((a, b) => a - b)[0] || null;
      const u = me.udf || {};
      const udfDatum = (k) => isoDate(kDate(u[k]));
      nachweise = {
        fuehrungszeugnis: udfDatum("Führungszeugnis"),
        verfassungstreue: udfDatum("Verfassungstreue"),
        datenschutz: udfDatum("Datenschutz"),
        fuehrerschein: udfDatum("Führerschein"),
        behAusbildung: udfDatum("BEH Ausbildung"),
        weiterFortbildung: u["Weiter/Fortbildung"] || null,
      };
      erhoehung = udfDatum("Erhöhung"); // Sichtbarkeit wird in der Route beschränkt
      person = {
        name: userRecName(me),
        kilankaId: String(me.id),
        rolle: quali?.qualification?.name || "Fachkraft",
        team: vertrag?.orgUnit?.name || null,
        qualifikation: quali?.qualification?.name || null,
        eintritt: isoDate(eintritt),
        wochenstundenVertrag: wochenstunden != null ? Math.round(wochenstunden * 100) / 100 : null,
      };
    }
  } catch (e) { console.warn("users-Zweig optional —", e.message); }

  if (!person) {
    // recName im users-Graphen nicht freigegeben → Name aus attendants
    try {
      const nm = (await attendantNamen(env)).get(upn);
      if (nm) {
        person = { name: nm, kilankaId: null, rolle: "Fachkraft", team: null,
                   qualifikation: null, eintritt: null, wochenstundenVertrag: null };
      }
    } catch (e) { console.warn("Personenzuordnung ueber attendantNamen fehlgeschlagen —", e.message); }
  }

  // ── c) Abwesenheiten ──
  let urlaub = null, krankheit = null, abwesenheiten = [];
  const abs = await fetchCockpitAbsences(env);
  if (abs.verfuegbar && person && person.kilankaId) {
    let uGenommen = 0, uGeplant = 0, kTage = 0, kindKrank = 0, letzte = null, fortbildung = 0;
    let regenH1 = null, regenH2 = null, anspruch = null, anspruchQuelle = null;
    let anspruchInklUebertrag = false;
    const abwesenheitenAktuell = []; // laufend krank / Urlaub jetzt + 6 Wochen
    const wegFenster = [];            // alle Abwesenheiten im Fenster (Block-Bildung)
    const uProJahr = new Map();       // Jahr → genommene Urlaubstage (für Übertrag)
    const anspruchProJahr = new Map(); // Jahr → geparster Anspruch
    const geplanteTermine = []; // kommende genehmigte Urlaube inkl. Datum
    for (const a of abs.data || []) {
      if (String(a.user?.id) !== person.kilankaId) continue;
      if ((a.status || "").toLowerCase() !== "approved") continue;
      const begin = kDate(a.begin);
      if (!begin) continue;
      const beginJahr = begin.getFullYear();
      const tage = decimalToNumber(a.totalDays);
      const art = classifyAbsence(a);
      // Urlaube ALLER Jahre sammeln — Basis der Übertragsberechnung
      if (art === "urlaub") {
        uProJahr.set(beginJahr, (uProJahr.get(beginJahr) || 0) + tage);
        const p = parseAnspruch(a.vacationEntitlement?.description || "");
        if (p && (!anspruchProJahr.has(beginJahr) || p.wert > anspruchProJahr.get(beginJahr).wert)) {
          anspruchProJahr.set(beginJahr, { ...p, quelle: a.vacationEntitlement.description });
        }
      }
      // Abwesenheits-Übersicht: laufende Krankmeldungen sowie Urlaube, die
      // jetzt laufen oder in den nächsten 6 Wochen beginnen (jahresunabhängig)
      const abwEnde = kDate(a.end) || begin;
      const horizont = new Date(now.getTime() + 42 * 24 * 3600 * 1000);
      // Für die Wochen-Regel zählen ALLE Abwesenheitsarten (auch Fortbildung,
      // Freizeitausgleich …) — ein Urlaub, der von einer anderen Abwesenheit
      // unterbrochen wird, bleibt dadurch ein zusammenhängender Block.
      if (abwEnde >= now && begin <= horizont) {
        wegFenster.push({ von: begin.getTime(), bis: abwEnde.getTime() });
      }
      if (art === "krank" && begin <= now && abwEnde >= now) {
        // eAU: stille Feldignorierung erkennen — nur werten, wenn die AU-Felder
        // überhaupt im Datensatz ankommen (sonst keine falschen "fehlt"-Warnungen)
        const auFelderDa = a.attestationType !== undefined || a.attestationDate !== undefined;
        const kalendertage = Math.round((abwEnde - begin) / 86400000) + 1;
        abwesenheitenAktuell.push({
          art: "krank", von: isoDate(begin), bis: isoDate(abwEnde),
          kalendertage,
          au: auFelderDa ? !!(a.attestationType || a.attestationDate) : null,
        });
      } else if (art === "urlaub" && abwEnde >= now && begin <= horizont) {
        abwesenheitenAktuell.push({ art: "urlaub", von: isoDate(begin), bis: isoDate(abwEnde) });
      }
      if (beginJahr !== jahr) continue;
      if (art === "urlaub") {
        if (begin > now) {
          uGeplant += tage;
          geplanteTermine.push({ von: isoDate(begin), bis: isoDate(kDate(a.end) || begin), tage });
        } else uGenommen += tage;
      }
      else if (art === "krank") { kTage += tage; if (!letzte || begin > letzte) letzte = begin; }
      else if (art === "kindkrank") { kindKrank += tage; }
      // Abwesenheitstyp „Fortbildung" (verifiziert 20.09.2026) — für den Orientierungsgesprächs-Bogen
      else if (art === "sonstig" && /fortbildung|weiterbildung/i.test(a.absenceType?.name || "")) { fortbildung += tage; }
      else if (art === "regeneration") {
        // TVöD SuE: je 1 Tag pro Halbjahr — frühesten Termin je Halbjahr merken
        if (begin.getUTCMonth() < 6) { if (!regenH1 || begin < regenH1) regenH1 = begin; }
        else { if (!regenH2 || begin < regenH2) regenH2 = begin; }
      }
    }
    const pAktuell = anspruchProJahr.get(jahr);
    if (pAktuell) { anspruch = pAktuell.wert; anspruchQuelle = pAktuell.quelle; anspruchInklUebertrag = pAktuell.explizitInklUebertrag; }
    if (anspruch == null || anspruch < 20 || anspruch > 60) anspruch = 30; // Plausibilitätsrahmen
    anspruch = anteiligerAnspruch(anspruch, person.eintritt, jahr);

    // Übertrag als JAHRESKETTE ab Eintritt (wie Kilankas Stundenkonto):
    // Rest(J) = Rest(J−1) + anteiliger Anspruch(J) − genommen(J).
    // Nur der Saldo des Eintrittsjahrs darf ohne erfasste Urlaube starten;
    // ein volles Beschäftigungsjahr ganz ohne Urlaubsbuchungen gilt als
    // Datenlücke → Übertrag nicht berechenbar (statt falscher Riesenwerte).
    // Entfällt, wenn der Anspruch den Übertrag explizit enthält ("30+4").
    let uebertragTage = null, uebertragBasis = null;
    const eintrittJahr = person.eintritt ? parseInt(person.eintritt.slice(0, 4), 10) : null;
    if (anspruchInklUebertrag) {
      uebertragTage = 0;
      uebertragBasis = "im Anspruch bereits enthalten (" + anspruchQuelle + ")";
    } else if (eintrittJahr != null && eintrittJahr >= jahr) {
      uebertragTage = 0;
      uebertragBasis = `Eintritt ${person.eintritt} — kein Vorjahresanspruch`;
    } else {
      const startJahr = eintrittJahr ?? Math.min(jahr, ...[...uProJahr.keys()].filter((y) => y < jahr));
      if (!Number.isFinite(startJahr) || startJahr >= jahr) {
        uebertragBasis = "keine Vorjahresdaten in Kilanka — Übertrag nicht berechenbar";
      } else {
        let rest = 0, belastbar = true;
        const schritte = [];
        for (let y = startJahr; y < jahr; y++) {
          const gY = uProJahr.get(y);
          if (gY == null && y !== eintrittJahr) { belastbar = false; uebertragBasis = `${y} ohne erfasste Urlaube — Übertrag nicht berechenbar`; break; }
          const aY = anteiligerAnspruch(anspruchProJahr.get(y)?.wert ?? 30, person.eintritt, y);
          rest = rest + aY - (gY || 0);
          schritte.push(`${y}: +${aY} −${Math.round((gY || 0) * 2) / 2}`);
        }
        if (belastbar) {
          uebertragTage = Math.round(rest * 2) / 2;
          uebertragBasis = schritte.join(" · ") + ` → ${uebertragTage} Tage`;
        }
      }
    }

    // Zusammenhängende Blöcke: Überlappungen und Lücken ≤ 3 Kalendertage
    // (Wochenende/Brückentag) verschmelzen. Vertretung ist ab einer Woche
    // (≥ 5 Werktage) nötig — gemessen am Block, nicht am Einzeleintrag.
    wegFenster.sort((x, y) => x.von - y.von);
    const bloecke = [];
    for (const w of wegFenster) {
      const letzter = bloecke[bloecke.length - 1];
      if (letzter && w.von - letzter.bis <= 3 * 86400000) letzter.bis = Math.max(letzter.bis, w.bis);
      else bloecke.push({ ...w });
    }
    for (const e of abwesenheitenAktuell) {
      const von = Date.parse(e.von + "T12:00:00Z");
      const block = bloecke.find((b) => von >= b.von - 86400000 && von <= b.bis + 86400000);
      e.wochenlang = block
        ? werktage(isoDate(new Date(block.von)), isoDate(new Date(block.bis))) >= 5
        : werktage(e.von, e.bis) >= 5;
    }
    abwesenheiten = abwesenheitenAktuell.sort((x, y) => x.von.localeCompare(y.von));
    urlaub = {
      jahr,
      anspruchTage: anspruch,
      anspruchQuelle,
      uebertragTage,
      uebertragBasis,
      genommenTage: Math.round(uGenommen * 2) / 2,
      geplantTage: Math.round(uGeplant * 2) / 2,
      restTage: Math.round((anspruch + (uebertragTage || 0) - uGenommen - uGeplant) * 2) / 2,
      regeneration: { h1: isoDate(regenH1), h2: isoDate(regenH2) },
      geplanteTermine: geplanteTermine.sort((x, y) => x.von.localeCompare(y.von)),
    };
    krankheit = {
      jahr,
      tage: Math.round(kTage * 2) / 2,
      vorjahrTage: null,
      kindKrankTage: Math.round(kindKrank * 2) / 2,
      fortbildungTage: Math.round(fortbildung * 2) / 2,
      letzteAbwesenheit: letzte ? isoDate(letzte) : null,
    };
  }

  // ── d) FLS-Ist aus Rechnungen (Vormonat) ──
  let fls = { sollWochenstunden: Math.round(sollWochenstunden * 10) / 10,
              istMonatsstunden: null, istMonat: null, istQuelle: null };
  try {
    const vormonat = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const monatIso = vormonat.toISOString().slice(0, 7);
    const invoices = await fetchCockpitInvoices(env);
    let summe = 0, treffer = 0;
    for (const inv of invoices || []) {
      if (kDate(inv.deletedAt)) continue;
      const von = kDate(inv.deliveryFrom);
      if (!von || von.toISOString().slice(0, 7) !== monatIso) continue;
      // Präzise Zuordnung über approval.id; Fallback: HB-Klient + approval-Zeile
      const perApproval = approvalIds.size > 0;
      const clientMatch = hbClientIds.has(String(inv.client?.id));
      let hit = false;
      for (const l of inv.lines || []) {
        const apId = l.approval?.id ? String(l.approval.id) : null;
        if (!apId) continue; // Pauschalen/Kilometer raus
        if (perApproval ? !approvalIds.has(apId) : !clientMatch) continue;
        summe += decimalToNumber(l.quantity);
        hit = true;
      }
      if (hit) treffer++;
    }
    fls.istMonatsstunden = Math.round(summe * 100) / 100;
    fls.istMonat = monatIso;
    fls.istQuelle = approvalIds.size > 0 ? "rechnungen (approval-id)" : "rechnungen (klient-fallback)";
    fls.istRechnungen = treffer;

    // Abwesenheitstage im Ist-Monat — Basis für das arbeitstags-korrigierte
    // Soll im Cockpit (fls-Soll ÷ 5 × [Arbeitstage − Abwesenheitstage]).
    // Alle genehmigten Abwesenheiten zählen (Urlaub, Krankheit, Kind krank,
    // Regeneration, Fortbildung/Sonstiges) — jede reduziert die Verfügbarkeit.
    // Anteilige Zählung: Arbeitstage der Überlappung mit dem Monat (Mo–Fr,
    // Feiertage Bayern), gedeckelt auf totalDays (halbe Tage, Teilzeitmuster).
    if (abs.verfuegbar && person && person.kilankaId) {
      const mStart = new Date(Date.UTC(vormonat.getUTCFullYear(), vormonat.getUTCMonth(), 1));
      const mEnde = new Date(Date.UTC(vormonat.getUTCFullYear(), vormonat.getUTCMonth() + 1, 0));
      let abwTage = 0;
      for (const a of abs.data || []) {
        if (String(a.user?.id) !== person.kilankaId) continue;
        if ((a.status || "").toLowerCase() !== "approved") continue;
        const b = kDate(a.begin), e = kDate(a.end) || kDate(a.begin);
        if (!b || !e || e < mStart || b > mEnde) continue;
        const at = arbeitstageBayern(b > mStart ? b : mStart, e < mEnde ? e : mEnde);
        const total = decimalToNumber(a.totalDays);
        abwTage += total > 0 ? Math.min(at, total) : at;
      }
      fls.abwesenheitsTageImMonat = Math.round(abwTage * 2) / 2;
      // Benchmark aus Entgeltkalkulation: 64 % (am Klienten) / 80 % (inkl. Fahrt)
      // der Vertragsstunden, bezogen auf Netto-Anwesenheit
      const atMonat = arbeitstageBayern(mStart, mEnde);
      const nettoAT = Math.max(0, atMonat - abwTage);
      fls.arbeitstageMonat = atMonat;
      fls.nettoArbeitstage = Math.round(nettoAT * 2) / 2;
      if (person && person.wochenstundenVertrag) {
        const tagesStd = person.wochenstundenVertrag / 5;
        fls.benchmark64 = Math.round(nettoAT * tagesStd * 0.64 * 10) / 10;
        fls.benchmark80 = Math.round(nettoAT * tagesStd * 0.8 * 10) / 10;
      }
    }
  } catch (e) { console.warn("Rechnungs-Zweig optional —", e.message); }

  return {
    upn,
    person: person || { name: null, rolle: null, team: null, qualifikation: null, eintritt: null, wochenstundenVertrag: null },
    personVerfuegbar: !!person,
    urlaub, krankheit,
    abwesenheitenVerfuegbar: abs.verfuegbar === true,
    abwesenheiten,
    nachweise,
    erhoehung, // nur TL/GF — Route entfernt das Feld für Fachkraft-Sicht
    firmenwagen: { vorhanden: false, quelle: "fuhrpark-liste folgt" },
    klienten: { aktiv: hb + mb + v, hb, mb, v,
      rolleFaelle: { hb: rolleFaelle.hb.sort((a, b) => a.localeCompare(b, "de")), mb: rolleFaelle.mb.sort((a, b) => a.localeCompare(b, "de")), v: rolleFaelle.v.sort((a, b) => a.localeCompare(b, "de")) },
      status: klientenStatus, hbIds: [...hbClientIds], hbFaelle: [...hbFallNamen].map(([id, f]) => ({ id, name: f.name, amt: f.amt, hilfeart: f.hilfeart, massnahme: f.massnahme })) },
    fls,
    stand: new Date().toISOString(),
  };
}

// ═══════════════════════════════════════════════════════════════
// Zweimonatliche Rückmeldung der Teamleitungen (rueckmeldung.html)
//   GET  /api/rueckmeldung?zeitraum=YYYY-MM[&als=<tl-upn>]
//   POST /api/rueckmeldung  { zeitraum, team?, daten, status }
//   GET  /api/rueckmeldung/liste   (GF: Stand aller Teamleitungen)
//
// Zeitraum = Startmonat der festen Zweimonatsblöcke (01, 03, 05, 07, 09, 11),
// Abgabe bis zum 5. Werktag nach Ende des Zeitraums (Stellenbeschreibung
// Teamleitung, Abschnitt 5). Kennzahlen entstehen ausschließlich aus den
// bereits gecachten Kilanka-Rohdaten (buildCockpit je Mitarbeiter, Rechnungen,
// Abwesenheiten, Stundenkonten) — keine neuen Kilanka-Modelle.
// Freitexte, Fallanfragen und Verlängerungs-Einschätzungen liegen in KV:
//   rueckmeldung:<tl-upn>:<zeitraum>
// ═══════════════════════════════════════════════════════════════
const RM_ZEITRAUM_RE = /^\d{4}-(01|03|05|07|09|11)$/;

function rmZeitraumInfo(zeitraum) {
  const [jy, jm] = zeitraum.split("-").map(Number);
  const m1 = `${jy}-${String(jm).padStart(2, "0")}`;
  const m2 = `${jy}-${String(jm + 1).padStart(2, "0")}`;
  const start = new Date(Date.UTC(jy, jm - 1, 1));
  const ende = new Date(Date.UTC(jy, jm + 1, 0));          // letzter Tag des 2. Monats
  const folge = new Date(Date.UTC(jy, jm + 1, 1));          // 1. Tag nach dem Zeitraum
  // Vorperiode: zwei Monate davor
  const vy = jm === 1 ? jy - 1 : jy, vm = jm === 1 ? 11 : jm - 2;
  return { zeitraum, monate: [m1, m2], start, ende, folge, vorperiode: `${vy}-${String(vm).padStart(2, "0")}` };
}

// Standard-Zeitraum: der zuletzt abgeschlossene Zweimonatsblock
// 5. Werktag (Mo–Fr, ohne Feiertage Bayern) nach dem Ende des Zeitraums
function rmAbgabefrist(ende) {
  const d = new Date(ende.getTime());
  let n = 0;
  while (n < 5) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w === 0 || w === 6) continue;
    if (feiertageBayern(d.getUTCFullYear()).has(d.toISOString().slice(0, 10))) continue;
    n++;
  }
  return d;
}

function rmAktuellerZeitraum(heute) {
  const y = heute.getUTCFullYear(), m = heute.getUTCMonth() + 1; // 1..12
  // letzter abgeschlossener Block beginnt im letzten ungeraden Monat < aktueller Monat
  let sm = m % 2 === 0 ? m - 3 : m - 2;
  let sy = y;
  if (sm < 1) { sm += 12; sy -= 1; }
  return `${sy}-${String(sm).padStart(2, "0")}`;
}

// Fakturierbare Leistungen je Person und Monat — Vorgabe Markus 11.10.2026:
// Alles Abrechenbare zählt, unabhängig von der Betreuerrolle (HB/MB/Vertretung),
// zusätzlich geleistete Stunden im Nordstern (Gruppendienst) und Rufbereitschaft.
//   Klienten-Leistungen (clients/timeSheets): Zeile ist abgerechnet (invoice.id) —
//   oder, solange der Rechnungslauf des Monats noch nicht gelaufen ist, nach
//   Leistungsart: alles außer Fahrt/KM und internen Zeiten (ogKategorie).
//   Rosters (rosters/timeSheets ohne Klientbezug): Kostenstelle Nordstern/Wohngruppe
//   oder Rufbereitschaft.
// Soll: Netto-Arbeitstage × Vertragsstunden/5, davon 80 % fakturierbar (Entgeltkalkulation).
const RM_FAKTURIERBAR_ANTEIL = 0.8;
const RM_TS_GRAPH = { id: 1, date: 1, total: 1, deletedAt: 1, client: { id: 1 }, user: { id: 1 }, service: { id: 1 }, invoice: { id: 1 }, $limit: 1000 };
const RM_RTS_GRAPH = { id: 1, date: 1, total: 1, totalDecimal: 1, user: { id: 1 }, clientTimeSheet: { id: 1 }, costCenter: { id: 1, name: 1, recName: 1 }, $limit: 1000 };
let rmLeistungCache = new Map(); // "von|bis" → { ts, rts, fetchedAt }

async function rmLeistungen(env, vonIso, bisIso) {
  const key = `${vonIso}|${bisIso}`;
  const hit = rmLeistungCache.get(key);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MIN * 60 * 1000) return hit;
  const filter = { date: { $gte: { $date: vonIso }, $lte: { $date: bisIso } } };
  const [ts, rts] = await Promise.all([
    kilankaSeiten(env, "clients/timeSheets", { ...RM_TS_GRAPH, $filter: filter }, 40),
    kilankaSeiten(env, "rosters/timeSheets", { ...RM_RTS_GRAPH, $filter: filter }, 20).catch((e) => { console.warn("rosters/timeSheets optional —", e.message); return []; }),
  ]);
  const out = { ts, rts, fetchedAt: Date.now() };
  if (rmLeistungCache.size > 6) rmLeistungCache.clear();
  rmLeistungCache.set(key, out);
  return out;
}

// Stunden einer Person in einem Monat: { klient, nordstern, rufbereitschaft, vorlaeufig }
function rmMonatsIst(leist, namen, kid, monat, monatAbgerechnet) {
  let klient = 0, nordstern = 0, ruf = 0;
  for (const t of leist.ts) {
    if (String(t.user?.id) !== kid || kDate(t.deletedAt)) continue;
    const tag = ogTag(t.date); if (!tag || tag.slice(0, 7) !== monat) continue;
    const abgerechnet = !!t.invoice?.id;
    if (monatAbgerechnet) { if (!abgerechnet) continue; }
    else { const kat = ogKategorie(namen.get(String(t.service?.id)) || ""); if (kat === "fahrt" || kat === "intern") continue; }
    klient += kStunden(t.total);
  }
  for (const r of leist.rts) {
    if (String(r.user?.id) !== kid || r.clientTimeSheet?.id) continue;
    const tag = ogTag(r.date); if (!tag || tag.slice(0, 7) !== monat) continue;
    const kst = String(r.costCenter?.name || r.costCenter?.recName || "").toLowerCase();
    const h = decimalToNumber(r.totalDecimal) || kStunden(r.total);
    if (/rufbereitschaft|bereitschaft/.test(kst)) ruf += h;
    else if (/nordstern|erziehung und betreuung|wohngruppe|jwg|twg/.test(kst)) nordstern += h;
  }
  return { klient, nordstern, ruf, vorlaeufig: !monatAbgerechnet };
}

// Monat gilt als abgerechnet, sobald im Team mindestens eine Leistung eine Rechnung trägt
function rmMonatAbgerechnet(leist, kids, monat) {
  return leist.ts.some((t) => kids.has(String(t.user?.id)) && t.invoice?.id && (ogTag(t.date) || "").slice(0, 7) === monat);
}

// Kennzahlen eines Teams für einen Zweimonatsblock.
// Je Monat wird buildCockpit zum 1. des Folgemonats aufgerufen — damit trifft
// dessen FLS-„Vormonat" genau den Berichtsmonat (gleiche Regel wie Scorecard).
async function rmTeamKennzahlen(env, mitglieder, info, abs, heute) {
  const personen = [];
  let flsIst = 0, flsSoll = 0, krank = 0, saldo = 0, saldoN = 0, hbEnde = 0, nordstern = 0, ruf = 0;
  const idsStart = new Set(), idsEnde = new Set();
  const istVergangen = info.folge <= heute;
  const leist = await rmLeistungen(env, isoDate(info.start), isoDate(info.ende));
  const namen = await serviceNamen(env);
  // Kilanka-IDs der Teammitglieder (für die Rechnungslauf-Erkennung je Monat)
  const kids = new Set();
  for (const m of mitglieder) { try { const k = await ogKilankaId(env, m.upn); if (k) kids.add(k); } catch (_) {} }
  const abgerechnet = Object.fromEntries(info.monate.map((mo) => [mo, rmMonatAbgerechnet(leist, kids, mo)]));
  let vorlaeufig = false;
  for (const m of mitglieder) {
    const p = { upn: m.upn, name: m.name || m.upn, fls: 0, klientStd: 0, nordsternStd: 0, rufStd: 0, soll: 0, faelle: null, krank: 0, saldo: null, verfuegbar: true, monate: [] };
    let dEnde = null;
    for (const monat of info.monate) {
      const [jy, jm] = monat.split("-").map(Number);
      const bezug = new Date(Date.UTC(jy, jm, 1)); // 1. des Folgemonats
      let d;
      try { d = await buildCockpit(env, m.upn, bezug <= heute ? bezug : heute); }
      catch (e) { p.verfuegbar = false; p.hinweis = e.message; break; }
      if (!d.personVerfuegbar) { p.verfuegbar = false; break; }
      if (!p.name || p.name === m.upn) p.name = d.person.name || p.name;
      p.team = d.person.team || null;
      p.wochenstunden = d.person.wochenstundenVertrag;
      p.kilankaId = d.person.kilankaId;
      dEnde = d;
      // Ist: alle fakturierbaren Stunden der Person (Klienten-Leistungen jeder Rolle,
      // Nordstern, Rufbereitschaft); Soll: 80 % der Netto-Arbeitszeit des Monats
      const { start: ms, ende: me } = monatsGrenzen(monat);
      let ist = null, soll = null, teile = null;
      if (d.person.kilankaId) {
        teile = rmMonatsIst(leist, namen, d.person.kilankaId, monat, abgerechnet[monat]);
        ist = teile.klient + teile.nordstern + teile.ruf;
        if (teile.vorlaeufig && ist > 0) vorlaeufig = true;
      }
      // Netto-Arbeitstage wie im Cockpit: Arbeitstage Bayern minus genehmigte Abwesenheiten
      if (d.person.wochenstundenVertrag) {
        let abwTage = 0;
        if (abs.verfuegbar && d.person.kilankaId) {
          for (const a of abs.data || []) {
            if (String(a.user?.id) !== d.person.kilankaId || (a.status || "").toLowerCase() !== "approved") continue;
            const b = kDate(a.begin), e = kDate(a.end) || kDate(a.begin);
            if (!b || !e || e < ms || b > me) continue;
            const at = arbeitstageBayern(b > ms ? b : ms, e < me ? e : me);
            const total = decimalToNumber(a.totalDays);
            abwTage += total > 0 ? Math.min(at, total) : at;
          }
        }
        const nettoAT = Math.max(0, arbeitstageBayern(ms, me) - abwTage);
        soll = nettoAT * (d.person.wochenstundenVertrag / 5) * RM_FAKTURIERBAR_ANTEIL;
      }
      const kr = (abs.verfuegbar && d.person.kilankaId) ? Math.round(krankTageImMonat(abs.data, d.person.kilankaId, ms, me) * 2) / 2 : null;
      p.monate.push({ monat, fls: ist != null ? Math.round(ist * 10) / 10 : null, soll: soll != null ? Math.round(soll * 10) / 10 : null, krank: kr, abgerechnet: abgerechnet[monat] });
      if (ist != null) { p.fls += ist; p.klientStd += teile.klient; p.nordsternStd += teile.nordstern; p.rufStd += teile.ruf; }
      if (soll != null) p.soll += soll;
      if (kr != null) p.krank += kr;
    }
    if (!p.verfuegbar) { personen.push(p); continue; }
    // Fallbestand: zum Ende des Zeitraums (bzw. heute) und zum Start (Zu-/Abgänge)
    p.faelle = dEnde.klienten.hb;
    for (const id of dEnde.klienten.hbIds) idsEnde.add(id);
    try {
      const dStart = await buildCockpit(env, m.upn, info.start);
      for (const id of dStart.klienten.hbIds) idsStart.add(id);
    } catch (e) { /* Zugänge/Abgänge dann ohne diese Person */ }
    // Stundenkonto: aktueller Saldo (Kilanka führt keine Historie)
    if (p.kilankaId) {
      try {
        const zk = await ogZeitkonten(env, p.kilankaId);
        if (zk.vorhanden && zk.konten.length) { p.saldo = zk.konten[0].stunden; saldo += p.saldo; saldoN++; }
      } catch (e) { /* optional */ }
    }
    p.fls = Math.round(p.fls * 10) / 10;
    p.klientStd = Math.round(p.klientStd * 10) / 10; p.nordsternStd = Math.round(p.nordsternStd * 10) / 10; p.rufStd = Math.round(p.rufStd * 10) / 10;
    p.soll = Math.round(p.soll * 10) / 10;
    p.quote = p.soll > 0 ? Math.round((p.fls / p.soll) * 1000) / 10 : null;
    flsIst += p.fls; flsSoll += p.soll; krank += p.krank; hbEnde += p.faelle; nordstern += p.nordsternStd; ruf += p.rufStd;
    personen.push(p);
  }
  const neu = [...idsEnde].filter((id) => !idsStart.has(id)).length;
  const beendet = [...idsStart].filter((id) => !idsEnde.has(id)).length;
  return {
    abgeschlossen: istVergangen,
    vorlaeufig, // mindestens ein Monat ohne Rechnungslauf → Ist nach Leistungsart geschätzt
    abgerechnet,
    fls: Math.round(flsIst * 10) / 10,
    nordsternStd: Math.round(nordstern * 10) / 10,
    rufStd: Math.round(ruf * 10) / 10,
    flsSoll: Math.round(flsSoll * 10) / 10,
    fakturierbarAnteil: RM_FAKTURIERBAR_ANTEIL,
    auslastung: flsSoll > 0 ? Math.round((flsIst / flsSoll) * 1000) / 10 : null,
    hilfen: { laufend: hbEnde, neu, beendet },
    krankTage: Math.round(krank * 2) / 2,
    stundenkontoSaldo: saldoN ? Math.round(saldo * 10) / 10 : null,
    personen: personen.sort((a, b) => a.name.localeCompare(b.name, "de")),
  };
}

// Hilfen des Teams (Hauptbetreuung bei einem Teammitglied), deren Maßnahme
// oder Bewilligung innerhalb der nächsten drei Monate ab heute endet.
async function rmAuslaufendeHilfen(env, teamUpns, heute) {
  const clients = await fetchKilankaClients(env);
  const amtKurz = await fetchAmtKurznamen(env);
  const horizont = new Date(heute.getTime() + 92 * 86400000);
  const rows = [];
  for (const client of clients || []) {
    if (kDate(client.deletedAt) || isArchived(client.recName)) continue;
    for (const a of client.actions || []) {
      if (kDate(a.deletedAt)) continue;
      if (!isCurrent(a.validFrom, a.validUntil, heute)) continue;
      const hb = (a.attendants || []).find((t) => t.user && t.attendantKind?.name === "Hauptbetreuer" &&
        !isArchived(t.user.recName) && isCurrent(t.validFrom, t.validUntil, heute) && teamUpns.has(upnForAttendant(t.user)));
      if (!hb) continue;
      // Ende der Maßnahme bzw. der aktuell gültigen Bewilligung — das frühere zählt
      const mEnde = kDate(a.validUntil);
      let bEnde = null;
      for (const q of a.quotas || []) {
        if (kDate(q.deletedAt) || q.timeBase === "quantity") continue;
        const appr = pickApproval(q.approvals, heute);
        if (appr && appr.status === "aktuell" && appr.bis) { bEnde = appr.bis; break; }
      }
      let ende = null, endeTyp = null;
      if (mEnde && (!bEnde || mEnde <= bEnde)) { ende = mEnde; endeTyp = "Maßnahme"; }
      else if (bEnde) { ende = bEnde; endeTyp = "Bewilligung"; }
      // Ohne Ende: Hilfe läuft, aber weder Maßnahme noch Bewilligung haben ein Enddatum —
      // d. h. kein (neuer) Bescheid bzw. keine Verlängerung erfasst → Klärungsbedarf, steht ganz oben
      const ohneEnde = !ende;
      if (ohneEnde) endeTyp = "kein Bescheid";
      else if (ende > horizont) continue;
      rows.push({
        ohneEnde,
        key: `${client.id}|${String(a.recName || "").slice(0, 40)}`,
        klientId: String(client.id),
        klient: client.recName || String(client.id),
        massnahme: a.recName || "",
        hilfeart: a.legalBasis?.name || "",
        jugendamt: a.department?.shortName || (amtKurz && amtKurz.get(String(a.department?.id))) || a.department?.name || "",
        aktenzeichen: a.fileReference || null,
        fachkraft: hb.user.recName || "",
        ende: ohneEnde ? null : isoDate(ende),
        endeTyp,
        naechstesHpg: isoDate(kDate(a.nextMeeting)),
        wochenstunden: bewilligteWochenstunden(a, heute),
        ueberfaellig: !ohneEnde && ende < heute,
      });
    }
  }
  // Reihenfolge: zuerst Hilfen ohne Enddatum (Klärungsbedarf), dann nach Ende aufsteigend
  return rows.sort((x, y) => (y.ohneEnde ? 1 : 0) - (x.ohneEnde ? 1 : 0) ||
    (x.ende || "").localeCompare(y.ende || "") || x.klient.localeCompare(y.klient, "de"));
}

async function rmLesen(env, tlUpn, zeitraum) {
  if (!env.PNW_DATEN) return null;
  try { return await env.PNW_DATEN.get(`rueckmeldung:${tlUpn}:${zeitraum}`, "json"); } catch { return null; }
}

// Team einer Teamleitung: die Leitung selbst plus ihre direkten Reports (Entra)
async function rmTeamErmitteln(request, env, caller, istGf, alsParam) {
  if (istGf && alsParam) {
    const mgrMap = await fetchManagerMap(request.headers.get("X-Graph-Token"));
    const alle = await alleAktivenMitarbeiter(env);
    const kopf = alle.find((m) => (m.upn || "").toLowerCase() === alsParam) || { upn: alsParam, name: alsParam };
    const liste = [kopf];
    for (const m of alle) {
      const mu = (m.upn || "").toLowerCase();
      if (mu !== alsParam && ((mgrMap.get(m.upn)?.upn) || "").toLowerCase() === alsParam) liste.push(m);
    }
    return { tl: alsParam, tlName: kopf.name, liste, rolle: "gf" };
  }
  const dr = await fetchDirectReports(request.headers.get("X-Graph-Token"));
  if (dr.fehler) return { fehler: dr.fehler };
  if (!dr.reports.length && !istGf) return { keineLeitung: true };
  const seen = new Set([caller]);
  const liste = [{ upn: caller, name: null }];
  for (const r of dr.reports) if (!seen.has(r.upn)) { seen.add(r.upn); liste.push(r); }
  return { tl: caller, tlName: null, liste, rolle: istGf ? "gf" : "tl" };
}

// Teamleitungen = alle Konten, die in Entra als Manager eines aktiven Mitarbeiters stehen
async function rmTeamleitungen(request, env) {
  const mgrMap = await fetchManagerMap(request.headers.get("X-Graph-Token"));
  const alle = await alleAktivenMitarbeiter(env);
  const tls = new Map();
  for (const m of alle) {
    const mgr = mgrMap.get(m.upn);
    if (!mgr || !mgr.upn.endsWith(`@${MAIL_DOMAIN}`)) continue;
    if (GF_UPNS.some((g) => g.trim().toLowerCase() === mgr.upn)) continue; // GF ist keine Teamleitung
    if (!tls.has(mgr.upn)) tls.set(mgr.upn, { upn: mgr.upn, name: mgr.name, anzahl: 0 });
    tls.get(mgr.upn).anzahl++;
  }
  return [...tls.values()].sort((a, b) => a.name.localeCompare(b.name, "de"));
}

// ═══════════════════════════════════════════════════════════════
// Business Scorecard (business-scorecard-beta.html)
// GET /api/scorecard?monat=YYYY-MM
// Aggregiert vorhandene Bausteine (buildCockpit pro Mitarbeiter,
// Rechnungen wie /api/op-liste) zu Team-Kennzahlen — keine neuen
// Kilanka-Abrufe, nur zusätzliche Aggregation der bereits gecachten
// Rohdaten. Bekannte Lücken dieser ersten Version: FLS-Δ-Vormonat und
// der monatliche Fallbestandsverlauf (Sparkline) sind noch nicht
// befüllt; Mahnstufe ist über die Fälligkeit angenähert, nicht aus
// einem verifizierten Kilanka-Mahnwesen-Feld.
// ═══════════════════════════════════════════════════════════════
const BETRIEBLICHE_VOLLZEIT = 39; // Wochenstunden lt. Stammdaten (siehe Profil)

function monatsGrenzen(monatIso) {
  const [jy, jm] = monatIso.split("-").map(Number);
  return {
    start: new Date(Date.UTC(jy, jm - 1, 1)),
    ende: new Date(Date.UTC(jy, jm, 0)),
  };
}

function quartalsanfang(d) {
  const q = Math.floor(d.getUTCMonth() / 3);
  return new Date(Date.UTC(d.getUTCFullYear(), q * 3, 1));
}

// Monatsscheibe der Krankentage eines Mitarbeiters direkt aus den
// gecachten users/absences-Rohdaten — buildCockpit liefert nur die
// Jahressumme. Gleiche Überlappungs-/Deckelungslogik wie beim
// arbeitstags-korrigierten FLS-Soll in buildCockpit.
function krankTageImMonat(absData, kilankaId, mStart, mEnde) {
  let summe = 0;
  for (const a of absData || []) {
    if (String(a.user?.id) !== kilankaId) continue;
    if ((a.status || "").toLowerCase() !== "approved") continue;
    if (classifyAbsence(a) !== "krank") continue;
    const b = kDate(a.begin), e = kDate(a.end) || b;
    if (!b || !e || e < mStart || b > mEnde) continue;
    const at = arbeitstageBayern(b > mStart ? b : mStart, e < mEnde ? e : mEnde);
    const total = decimalToNumber(a.totalDays);
    summe += total > 0 ? Math.min(at, total) : at;
  }
  return summe;
}

// Finanzen-Block: Aggregation der Rechnungen (gleicher Graph/gleiche
// Stichtag-Regel wie /api/op-liste), nach Monat und Amt/Kostenträger
// statt Einzelrechnungszeilen.
async function buildScorecardFinanzen(env, monatIso) {
  const unwrap = (v) => (v && typeof v === "object" ? (v.$date ?? v.$datetime ?? v.$decimal ?? null) : v);
  const graph = {
    number: 1, date: 1, dueDate: 1, deletedAt: 1, paid: 1,
    stateType: { name: 1 },
    client: { recName: 1 },
    recipient: { recName: 1 },
    recipientName: 1,
    totalWithTax: 1, balance: 1,
    $limit: 500,
  };
  const alle = [];
  for (let offset = 0; offset < 30000; offset += 500) {
    // Rate Limit 10 Anfragen / 5 s — dieser Block läuft nach den buildCockpit-
    // Aufrufen der Mitarbeiterschleife, ohne Pause reißt das die Kilanka-429-
    // Grenze (siehe fetchCockpitInvoices, gleiches Muster).
    if (offset > 0) await new Promise((r) => setTimeout(r, 700));
    const batch = await kilankaPost(env, "accounting/invoices", { ...graph, $offset: offset });
    const arr = Array.isArray(batch) ? batch : [];
    alle.push(...arr);
    if (arr.length < 500) break;
  }

  const [jy, jm] = monatIso.split("-").map(Number);
  const vormonatIso = `${new Date(Date.UTC(jy, jm - 2, 1)).getUTCFullYear()}-${String(new Date(Date.UTC(jy, jm - 2, 1)).getUTCMonth() + 1).padStart(2, "0")}`;
  const heuteIso = new Date().toISOString().slice(0, 10);

  let umsatzMonat = 0, umsatzVormonat = 0, umsatzYtd = 0;
  let offenGesamt = 0, ueberfaelligGesamt = 0, mahnstufe1 = 0, mahnstufe2plus = 0;
  const umsatzJeMonat = new Map();  // "YYYY-MM" → Summe (für die 6-Monats-Sparkline)
  const umsatzJeAmt = new Map();    // Amt/Kostenträger → Summe im Berichtsmonat
  const offenJeAmt = new Map();     // Amt/Kostenträger → { offen, ueberfaellig, aelteste }

  for (const inv of alle) {
    if (unwrap(inv.deletedAt)) continue;
    if (inv.stateType?.name === "Storniert") continue;
    if (String(inv.client?.recName || "").startsWith("[archiviert]")) continue;
    const datum = String(unwrap(inv.date) || "").slice(0, 10);
    if (!datum || datum < OP_STICHTAG) continue;
    const summe = Number(unwrap(inv.totalWithTax)) || 0;
    const amt = inv.recipient?.recName || inv.recipientName || inv.client?.recName || "Unbekannt";
    const ym = datum.slice(0, 7);

    umsatzJeMonat.set(ym, (umsatzJeMonat.get(ym) || 0) + summe);
    if (ym === monatIso) { umsatzMonat += summe; umsatzJeAmt.set(amt, (umsatzJeAmt.get(amt) || 0) + summe); }
    if (ym === vormonatIso) umsatzVormonat += summe;
    if (datum.slice(0, 4) === String(jy) && ym <= monatIso) umsatzYtd += summe;

    const saldo = Number(unwrap(inv.balance)) || 0;
    if (saldo > 0.005 && !unwrap(inv.paid)) {
      offenGesamt += saldo;
      const rec = offenJeAmt.get(amt) || { offen: 0, ueberfaellig: 0, aelteste: 0 };
      rec.offen += saldo;
      const faellig = String(unwrap(inv.dueDate) || "").slice(0, 10);
      if (faellig && faellig < heuteIso) {
        const tage = Math.round((Date.parse(heuteIso) - Date.parse(faellig)) / 86400000);
        ueberfaelligGesamt += saldo;
        rec.ueberfaellig += saldo;
        rec.aelteste = Math.max(rec.aelteste, tage);
        // Näherung, solange das tatsächliche Kilanka-Mahnstufenfeld nicht
        // verifiziert ist: >30 Tage überfällig = Stufe ≥ 2.
        if (tage > 30) mahnstufe2plus++; else mahnstufe1++;
      }
      offenJeAmt.set(amt, rec);
    }
  }

  const umsatzVerlauf = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(jy, jm - 1 - i, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    umsatzVerlauf.push(Math.round(umsatzJeMonat.get(ym) || 0));
  }

  const topSchuldner = [...offenJeAmt.entries()]
    .sort((a, b) => b[1].ueberfaellig - a[1].ueberfaellig)
    .slice(0, 5)
    .map(([amt, v]) => ({ amt, offen: Math.round(v.offen), ueberfaellig: Math.round(v.ueberfaellig), aeltesteTage: v.aelteste }));

  const umsatzNachAmt = [...umsatzJeAmt.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([amt, betrag]) => ({ amt, betrag: Math.round(betrag) }));

  return {
    basis: "Rechnungen des Monats (Rechnungsdatum)",
    umsatzMonat: Math.round(umsatzMonat),
    umsatzVormonat: Math.round(umsatzVormonat),
    umsatzVerlauf,
    umsatzYtd: Math.round(umsatzYtd),
    umsatzNachAmt: umsatzNachAmt.slice(0, 4),
    forderungen: { offenGesamt: Math.round(offenGesamt), ueberfaellig: Math.round(ueberfaelligGesamt), mahnstufe1, mahnstufe2plus },
    topSchuldner,
  };
}


// ═══════════════════════════════════════════════════════════════
// Berichtsablage über App-Berechtigung (Phase 2 SharePoint-Rechte, 11/2026)
//
// Fachkräfte laden die Berichts-PDFs nicht mehr mit ihrem eigenen Konto in
// SharePoint hoch, sondern über diesen Worker. Der Worker meldet sich mit einer
// eigenen App-Registrierung an (Client Credentials, Graph-Berechtigung
// Sites.Selected, Schreibrecht nur auf die Intranet-Site). Damit brauchen
// Mitarbeitende KEIN Schreib-/Leserecht mehr auf den Ordner /Verlaufsberichte.
//
// Secrets (Cloudflare → Settings → Variables and Secrets, Typ "Secret"):
//   SP_CLIENT_ID      Anwendungs-ID der App "PNW Worker SharePoint"
//   SP_CLIENT_SECRET  geheimer Clientschlüssel dieser App
// Fehlen sie, antwortet der Endpunkt mit 501 — die App fällt dann auf den
// bisherigen direkten Graph-Upload zurück (Übergangsphase).
//
// Rechte:
//   Hochladen (POST)            jedes Konto der Organisation (wie bisher)
//   Link ermitteln (GET meta=1) jedes Konto der Organisation (nur webUrl)
//   Inhalt lesen (GET)          nur Teamleitungen (TL-Ambulant) und GF
// ═══════════════════════════════════════════════════════════════
const SP_HOST = "praxisneuewegesonjapeltz978.sharepoint.com";
const BERICHT_ORDNER = ["Verlaufsberichte", "Verlaufsberichte_Beta"];
const BERICHT_LESE_GRUPPEN = ["TL-Ambulant", "GF"];
const BERICHT_NAME_RE = /^[^\/\\:*?"<>|#%\u0000-\u001f]{1,200}\.pdf$/i;
const BERICHT_MAX_BYTES = 50 * 1024 * 1024;

let spAppToken = { token: null, exp: 0 };
let spDriveId = null;

async function spAppTokenHolen(env) {
  if (!env.SP_CLIENT_ID || !env.SP_CLIENT_SECRET) return null;
  if (spAppToken.token && Date.now() < spAppToken.exp - 120000) return spAppToken.token;
  const body = new URLSearchParams({
    client_id: env.SP_CLIENT_ID,
    client_secret: env.SP_CLIENT_SECRET,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });
  const r = await fetch(`https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error(`App-Anmeldung fehlgeschlagen: ${d.error_description || d.error || r.status}`);
  spAppToken = { token: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return spAppToken.token;
}

async function spDriveIdHolen(token) {
  if (spDriveId) return spDriveId;
  const site = await fetch(`https://graph.microsoft.com/v1.0/sites/${SP_HOST}:/?$select=id`, { headers: { Authorization: `Bearer ${token}` } });
  if (!site.ok) throw new Error(`Site nicht erreichbar (${site.status})`);
  const siteId = (await site.json()).id;
  const dr = await fetch(`https://graph.microsoft.com/v1.0/sites/${siteId}/drives?$select=id,name,webUrl`, { headers: { Authorization: `Bearer ${token}` } });
  if (!dr.ok) throw new Error(`Bibliotheken nicht lesbar (${dr.status})`);
  const drives = (await dr.json()).value || [];
  const d = drives.find((x) => /\/Freigegebene%20Dokumente$|\/Freigegebene Dokumente$|\/Shared%20Documents$/i.test(x.webUrl || ""))
         || drives.find((x) => ["Documents", "Dokumente", "Freigegebene Dokumente"].includes(x.name));
  if (!d) throw new Error("Dokumentenbibliothek nicht gefunden");
  spDriveId = d.id;
  return spDriveId;
}

function berichtPfad(ordner, name) {
  const teile = [ordner];
  if (name) teile.push(name);
  return teile.map(encodeURIComponent).join("/");
}

async function berichtDatei(request, env, url, origin) {
  const auth = await validateEntraToken(request.headers.get("Authorization"));
  if (!auth.ok) return json({ error: auth.error }, 401, origin);
  const caller = (auth.upn || "").trim().toLowerCase();
  if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);

  const ordner = url.searchParams.get("ordner") || "";
  const name = url.searchParams.get("name") || "";
  if (!BERICHT_ORDNER.includes(ordner)) return json({ error: "Unzulässiger Ordner" }, 400, origin);
  if (name && !BERICHT_NAME_RE.test(name)) return json({ error: "Unzulässiger Dateiname" }, 400, origin);

  let token;
  try { token = await spAppTokenHolen(env); }
  catch (e) { return json({ error: e.message }, 502, origin); }
  if (!token) return json({ error: "Ablage über Worker nicht eingerichtet (SP_CLIENT_ID/SP_CLIENT_SECRET fehlen)" }, 501, origin);

  let driveId;
  try { driveId = await spDriveIdHolen(token); }
  catch (e) { return json({ error: e.message }, 502, origin); }
  const basis = `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${berichtPfad(ordner, name)}`;

  // ── Hochladen ─────────────────────────────────────────────────
  if (request.method === "POST") {
    if (!name) return json({ error: "Dateiname fehlt" }, 400, origin);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return json({ error: "Leere Datei" }, 400, origin);
    if (bytes.length > BERICHT_MAX_BYTES) return json({ error: "Datei größer als 50 MB" }, 413, origin);
    if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) return json({ error: "Keine PDF-Datei" }, 400, origin);
    let r;
    if (bytes.length <= 4 * 1024 * 1024) {
      r = await fetch(`${basis}:/content?@microsoft.graph.conflictBehavior=replace`, {
        method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/pdf" }, body: bytes,
      });
    } else {
      // Große Anhänge: Upload-Session in Blöcken (Vielfaches von 320 KiB)
      const s = await fetch(`${basis}:/createUploadSession`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
      });
      if (!s.ok) return json({ error: `Upload-Session fehlgeschlagen (${s.status})` }, 502, origin);
      const uploadUrl = (await s.json()).uploadUrl;
      const block = 320 * 1024 * 16;
      for (let pos = 0; pos < bytes.length; pos += block) {
        const teil = bytes.subarray(pos, Math.min(pos + block, bytes.length));
        r = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Length": String(teil.length), "Content-Range": `bytes ${pos}-${pos + teil.length - 1}/${bytes.length}` },
          body: teil,
        });
        if (!r.ok && r.status !== 202) break;
      }
    }
    if (!r.ok) {
      let m = `Upload fehlgeschlagen (${r.status})`;
      try { m = (await r.json()).error?.message || m; } catch {}
      return json({ error: m }, 502, origin);
    }
    const it = await r.json().catch(() => ({}));
    console.log(`[bericht-datei] ${caller} → ${ordner}/${name} (${bytes.length} B)`);
    return json({ ok: true, name: it.name || name, webUrl: it.webUrl || "", id: it.id || "" }, 200, origin);
  }

  // ── Link ermitteln (Datei oder Ordner) ─────────────────────────
  if (url.searchParams.get("meta") === "1") {
    const r = await fetch(`${basis}?$select=name,webUrl,size,lastModifiedDateTime`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 404) return json({ error: "Nicht gefunden" }, 404, origin);
    if (!r.ok) return json({ error: `Graph ${r.status}` }, 502, origin);
    const it = await r.json();
    return json({ name: it.name, webUrl: it.webUrl, size: it.size, geaendert: it.lastModifiedDateTime }, 200, origin);
  }

  // ── Inhalt lesen: nur Teamleitungen und GF ─────────────────────
  if (!name) return json({ error: "Dateiname fehlt" }, 400, origin);
  const z = await appZugriff(request, caller, BERICHT_LESE_GRUPPEN, "/api/bericht-datei");
  if (!z.ok) return json({ error: z.status === 403 ? "Berichte lesen dürfen nur Teamleitungen und Geschäftsführung" : z.error }, z.status, origin);
  const r = await fetch(`${basis}:/content`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return json({ error: "Nicht gefunden" }, 404, origin);
  if (!r.ok) return json({ error: `Graph ${r.status}` }, 502, origin);
  return new Response(r.body, {
    status: 200,
    headers: { "Content-Type": "application/pdf", "Cache-Control": "private, no-store", ...corsHeaders(origin) },
  });
}

// ═══════════════════════════════════════════════════════════════
// HTTP-Handling
// ═══════════════════════════════════════════════════════════════
function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Graph-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// ═══════════════════════════════════════════════════════════════
// Unterschriften — offene Leistungsnachweise (clients/timeSheets)
//
// Loest den bisherigen XLSX-Upload der Unterschriften-App ab: die
// Nachweise kommen direkt aus Kilanka. Sichtbarkeit wie im
// Manager-Cockpit: GF alle, Teamleitung ihr Team (Entra-directReports),
// alle anderen nur sich selbst.
// ═══════════════════════════════════════════════════════════════

// Status, die KEINE offene Unterschrift bedeuten (Kilanka liefert Klartext).
const SIG_ERLEDIGT = new Set(["unterschrieben", "nicht erforderlich"]);

// Bewusst schmal: keine Adressen, keine GPS-Koordinaten. Der Kommentar
// bleibt drin, weil er im Erinnerungsmail die Zuordnung erst moeglich macht.
const TIMESHEET_GRAPH = {
  id: 1, date: 1, start: 1, end: 1, total: 1, state: 1, comment: 1,
  signatureStatus: 1,
  deletedAt: 1, // gelöschte Nachweise liefert die API weiter mit — sonst "fehlende Unterschrift" für Gelöschtes
  client: { id: 1 },
  user: { id: 1 },
  service: { id: 1 },
  activity: { recName: 1 },
  invoice: { id: 1 },
  $limit: 1000,
};

let timeSheetCache = new Map();          // "YYYY-MM-DD" → { data, fetchedAt }
let serviceNameCache = { map: null, fetchedAt: 0 };
let kilankaUserCache = { list: null, fetchedAt: 0 };

// "HH:MM" aus $datetime/$time/String. Format der Felder start/end ist nicht
// dokumentiert — deshalb wird jede Variante akzeptiert statt zu raten.
function kZeit(w) {
  if (!w) return "";
  const s = typeof w === "string" ? w : (w.$datetime || w.$time || w.$date || "");
  const m = /(\d{2}):(\d{2})/.exec(String(s));
  return m ? `${m[1]}:${m[2]}` : "";
}

// ISO-8601-Dauer ($interval, z. B. "PT1H30M") → Stunden.
function kStunden(w) {
  if (!w) return 0;
  const s = typeof w === "string" ? w : w.$interval || "";
  const m = /^P(?:(-?[\d.]+)D)?(?:T(?:(-?[\d.]+)H)?(?:(-?[\d.]+)M)?(?:(-?[\d.]+)S)?)?$/.exec(String(s));
  if (!m) return 0;
  const [, d, h, min, sec] = m.map((x) => (x == null ? 0 : Number(x)));
  return (d || 0) * 24 + (h || 0) + (min || 0) / 60 + (sec || 0) / 3600;
}

async function kilankaSeiten(env, model, graph, maxSeiten = 40) {
  const alle = [];
  const limit = graph.$limit || 1000;
  for (let seite = 0; seite < maxSeiten; seite++) {
    const page = await kilankaPost(env, model, { ...graph, $offset: seite * limit });
    if (!Array.isArray(page)) break;
    alle.push(...page);
    if (page.length < limit) break;
  }
  return alle;
}

// ═══════════════════════════════════════════════════════════════
// Fuhrpark — aktueller km-Stand je Fahrzeug aus dem Kilanka-Fahrtenbuch
//   Primär: driverslog/tours (seit Web-Update 20.10.2026, mit Kennzeichen)
//   Fallback: tour an clients/timeSheets + rosters/timeSheets (Stand 09/2026)
// Bewusst schmal: keine Adressen, kein Fahrtzweck, keine Klienten.
// ═══════════════════════════════════════════════════════════════
const FP_TAGE = 120;               // Fahrten der letzten 120 Tage reichen für den aktuellen Stand
const FP_CACHE_MIN = 10;
let fpCache = { data: null, fetchedAt: 0 };
// Kilanka-Fahrzeugnamen lauten z. B. "FS - NW 919 - FS - NW 919" oder "FS - NW 911 (neu) - FS - NW 911"
const fpKz = (n) => {
  const m = String(n || "").toUpperCase().match(/\b([A-ZÄÖÜ]{1,3})\s*-?\s*([A-Z]{1,2})\s*-?\s*(\d{1,4}\s*[EH]?)\b/);
  return m ? `${m[1]}-${m[2]} ${m[3].replace(/\s+/g, "")}` : null;
};
const fpBerlinTag = (z) => (/T/.test(z) ? new Date(z).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }) : z.slice(0, 10));
const fpZeit = (v) => (v && typeof v === "object" ? (v.$datetime ?? v.$date ?? null) : (v || null));

async function fpToursDriverslog(env, abIso) {
  const graph = {
    id: 1, begin: 1, end: 1, mileageStartKm: 1, mileageEndKm: 1, privateTour: 1, deletedAt: 1,
    car: { id: 1, recName: 1, licensePlate: 1, privateCar: 1, deletedAt: 1 },
    user: { recName: 1 },
    $limit: 1000,
  };
  let rows, gefiltert = true;
  try {
    rows = await kilankaSeiten(env, "driverslog/tours", { ...graph, $filter: { begin: { $gte: { $datetime: abIso + "T00:00:00Z" } } } }, 20);
  } catch (e) {
    if (/ 403 /.test(e.message)) throw e;   // Graph nicht freigegeben → Fallback beim Aufrufer
    rows = null;
  }
  if (!rows || !rows.length) {              // Filter nicht unterstützt/ignoriert → ungefiltert, lokal schneiden
    gefiltert = false;
    rows = await kilankaSeiten(env, "driverslog/tours", graph, 40);
  }
  return {
    quelle: "driverslog/tours", gefiltert,
    fahrten: rows.filter((t) => !t.deletedAt && t.car && t.car.id != null).map((t) => ({
      carId: String(t.car.id),
      name: t.car.licensePlate || t.car.recName || null,
      privatfahrzeug: t.car.privateCar === true,
      archiviert: !!t.car.deletedAt,
      zeit: String(fpZeit(t.end) || fpZeit(t.begin) || ""),
      start: decimalToNumber(t.mileageStartKm), ende: decimalToNumber(t.mileageEndKm),
      fahrer: t.user?.recName || null,
    })),
  };
}

async function fpToursTimeSheets(env, abIso) {
  const tour = { id: 1, begin: 1, end: 1, mileageStartKm: 1, mileageEndKm: 1, car: { id: 1, recName: 1 } };
  const filter = { date: { $gte: { $date: abIso } } };
  // Nacheinander, nicht parallel: Kilanka-Rate-Limit 10 Anfragen / 5 s (sonst 429)
  const kl = await kilankaSeiten(env, "clients/timeSheets", { id: 1, date: 1, user: { id: 1 }, tour, $filter: filter, $limit: 1000 }, 20);
  const ro = await kilankaSeiten(env, "rosters/timeSheets", { id: 1, date: 1, user: { id: 1 }, tour, $filter: filter, $limit: 1000 }, 20)
    .catch((e) => { console.warn("Fuhrpark: rosters/timeSheets nicht ladbar —", e.message); return []; });
  const namen = new Map(); // car.id → recName (nur rosters/timeSheets liefert den Namen)
  for (const t of [...ro, ...kl]) if (t.tour?.car?.id != null && t.tour.car.recName) namen.set(String(t.tour.car.id), t.tour.car.recName);
  const leute = new Map();
  try { for (const u of await kilankaUser(env)) leute.set(String(u.id), [u.name, u.firstName].filter(Boolean).join(", ")); }
  catch (e) { console.warn("Fuhrpark: Mitarbeiternamen nicht ladbar —", e.message); }
  const gesehen = new Set(), fahrten = [];
  for (const t of [...kl, ...ro]) {
    const tr = t.tour;
    if (!tr || tr.car?.id == null || gesehen.has(String(tr.id))) continue;
    gesehen.add(String(tr.id));
    const id = String(tr.car.id);
    fahrten.push({ carId: id, name: namen.get(id) || null, privatfahrzeug: false, archiviert: false,
      zeit: String(fpZeit(tr.end) || fpZeit(tr.begin) || fpZeit(t.date) || ""),
      start: decimalToNumber(tr.mileageStartKm), ende: decimalToNumber(tr.mileageEndKm),
      fahrer: leute.get(String(t.user?.id)) || t.user?.recName || null });
  }
  return { quelle: "timeSheets.tour", gefiltert: true, fahrten };
}

// Je Fahrzeug chronologisch durchlaufen; Tippfehler (Sprünge nach oben, die
// nicht zur Folgefahrt passen) und Rückschritte werden verworfen.
function fpKmStaende(fahrten, abIso) {
  const jeAuto = new Map();
  for (const f of fahrten) {
    if (!f.zeit || f.zeit.slice(0, 10) < abIso) continue;
    if (!(f.ende > 0)) continue;
    (jeAuto.get(f.carId) || jeAuto.set(f.carId, []).get(f.carId)).push(f);
  }
  const ergebnis = [];
  for (const [carId, liste] of jeAuto) {
    liste.sort((a, b) => a.zeit.localeCompare(b.zeit));
    let stand = null, letzte = null, verworfen = 0;
    for (let i = 0; i < liste.length; i++) {
      const f = liste[i];
      const naechste = liste[i + 1];
      // Sprung > 3.000 km über dem bisherigen Stand UND die Folgefahrt startet wieder darunter → Tippfehler
      const sprung = (f.start > 0 && f.ende - f.start > 1500) ||
        (stand != null && f.ende - stand > 3000 && naechste && naechste.start > 0 && naechste.start < f.ende - 1000);
      const rueckschritt = stand != null && f.ende < stand - 50;
      if (sprung || rueckschritt) { verworfen++; continue; }
      stand = Math.max(stand ?? 0, f.ende); letzte = f;
    }
    if (!letzte) continue;
    const name = liste.map((x) => x.name).filter(Boolean).pop() || null;
    const kennzeichen = fpKz(name);
    // Privat-PKW (km-Abrechnung) gehören nicht in den Fuhrpark — in Kilanka nach der Person benannt
    if (liste.some((x) => x.privatfahrzeug) || (name && !kennzeichen)) continue;
    ergebnis.push({
      carId, kennzeichen, kilankaName: name, kmStand: Math.round(stand), datum: fpBerlinTag(letzte.zeit),
      fahrer: letzte.fahrer, fahrten: liste.length, verworfen, archiviert: liste.some((x) => x.archiviert),
    });
  }
  // Mehrere Kilanka-Fahrzeuge mit demselben Kennzeichen (Doppelanlage/Altdatensatz):
  // nur das mit der jüngsten Fahrt zählt, die anderen gehen als Hinweis mit
  const jeKz = new Map();
  for (const e of ergebnis) {
    const v = e.kennzeichen && jeKz.get(e.kennzeichen);
    if (!v) { if (e.kennzeichen) jeKz.set(e.kennzeichen, e); continue; }
    const [neu, alt] = e.datum > v.datum ? [e, v] : [v, e];
    neu.doppelt = [...(v.doppelt || []), ...(e.doppelt || []), { carId: alt.carId, kmStand: alt.kmStand, datum: alt.datum }];
    delete alt.doppelt;
    jeKz.set(e.kennzeichen, neu);
  }
  return [...jeKz.values(), ...ergebnis.filter((e) => !e.kennzeichen)]
    .sort((a, b) => String(a.kennzeichen).localeCompare(String(b.kennzeichen), "de"));
}

async function buildFuhrparkKm(env, neu) {
  if (!neu && fpCache.data && Date.now() - fpCache.fetchedAt < FP_CACHE_MIN * 60 * 1000) return { ...fpCache.data, cache: true };
  const ab = new Date(Date.now() - FP_TAGE * 86400000).toISOString().slice(0, 10);
  let roh, hinweis = null;
  try { roh = await fpToursDriverslog(env, ab); }
  catch (e) {
    hinweis = `driverslog/tours nicht nutzbar (${e.message}) — Fallback auf Fahrten an den Zeitbuchungen. Für Kennzeichen direkt aus dem Fahrtenbuch das Modell „driverslog/tours“ im Schnittstellen-Graphen freigeben.`;
    roh = await fpToursTimeSheets(env, ab);
  }
  const data = { stand: new Date().toISOString(), ab, quelle: roh.quelle, gefiltert: roh.gefiltert, hinweis, fahrzeuge: fpKmStaende(roh.fahrten, ab) };
  fpCache = { data, fetchedAt: Date.now() };
  return data;
}

async function serviceNamen(env) {
  if (serviceNameCache.map && Date.now() - serviceNameCache.fetchedAt < 60 * 60 * 1000) {
    return serviceNameCache.map;
  }
  const map = new Map();
  try {
    const data = await kilankaSeiten(env, "accounting/services", { id: 1, recName: 1, $limit: 1000 }, 5);
    for (const s of data) map.set(String(s.id), s.recName || "");
  } catch (e) {
    console.warn("Leistungsnamen nicht ladbar:", e.message); // Fallback: leere Spalte
  }
  serviceNameCache = { map, fetchedAt: Date.now() };
  return map;
}

async function kilankaUser(env) {
  if (kilankaUserCache.list && Date.now() - kilankaUserCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return kilankaUserCache.list;
  }
  const list = await kilankaSeiten(env, "users", { id: 1, name: 1, firstName: 1, deletedAt: 1, $limit: 1000 }, 5);
  kilankaUserCache = { list, fetchedAt: Date.now() };
  return list;
}

// Offene Nachweise ab Stichtag. Serverseitiges Vorfiltern halbiert die
// Seitenzahl; ob signatureStatus filterbar ist, ist nicht dokumentiert —
// deshalb mit Fallback auf den reinen Datumsfilter.
async function offeneNachweise(env, von) {
  const cached = timeSheetCache.get(von);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MIN * 60 * 1000) return cached.data;

  const datumsFilter = { date: { $gte: { $date: von } } };
  const varianten = [
    { ...TIMESHEET_GRAPH, $filter: { ...datumsFilter, signatureStatus: { $neq: "unterschrieben" } } },
    { ...TIMESHEET_GRAPH, $filter: datumsFilter },
  ];
  let rows = null, fehler = null;
  for (const graph of varianten) {
    try { rows = await kilankaSeiten(env, "clients/timeSheets", graph); break; }
    catch (e) { fehler = e; }
  }
  if (!rows) throw fehler || new Error("clients/timeSheets nicht abrufbar");

  const offen = rows.filter((t) => {
    if (kDate(t.deletedAt)) return false; // in Kilanka gelöscht (Soft-Delete) → nie offen
    const st = String(t.signatureStatus || "").trim().toLowerCase();
    return st && !SIG_ERLEDIGT.has(st);
  });
  if (timeSheetCache.size > 8) timeSheetCache.clear();
  timeSheetCache.set(von, { data: offen, fetchedAt: Date.now() });
  return offen;
}

// Offene Nachweise, gruppiert je Mitarbeiter (mit UPN fuer die Rechtepruefung).
// bis = optionale obere Grenze (YYYY-MM-DD, einschliesslich). Kilanka wird
// weiterhin nur mit $gte angefragt und der Rest hier beschnitten: so bleibt
// der Monatsschnitt vom Cache des groesseren Zeitraums bedient.
async function unterschriftenGruppen(env, von, bis) {
  const [offen, clients, users, svc] = await Promise.all([
    offeneNachweise(env, von),
    fetchKilankaClients(env),
    kilankaUser(env),
    serviceNamen(env),
  ]);

  const kMap = new Map();
  for (const c of clients || []) kMap.set(String(c.id), c.recName || c.name || "");

  const uMap = new Map();
  for (const u of users || []) {
    const recName = userRecName(u);
    uMap.set(String(u.id), {
      name: recName || "",
      upn: upnForAttendant({ id: u.id, recName }),
      archiviert: !!kDate(u.deletedAt) || isArchived(recName),
    });
  }

  const gruppen = new Map();
  for (const t of offen) {
    if (bis && (t.date?.$date || "") > bis) continue;
    const uid = String(t.user?.id ?? "");
    const info = uMap.get(uid) || { name: "Unbekannt", upn: "", archiviert: false };
    if (!gruppen.has(uid)) {
      gruppen.set(uid, {
        kilankaId: uid, name: info.name, upn: info.upn,
        archiviert: info.archiviert, count: 0, stunden: 0, rows: [],
      });
    }
    const g = gruppen.get(uid);
    const std = kStunden(t.total);
    g.count++;
    g.stunden += std;
    g.rows.push({
      datum: t.date?.$date || "",
      von: kZeit(t.start),
      bis: kZeit(t.end),
      std: Math.round(std * 100) / 100,
      klient: kMap.get(String(t.client?.id ?? "")) || "",
      leistung: svc.get(String(t.service?.id ?? "")) || "",
      taetigkeit: t.activity?.recName || "",
      kommentar: t.comment || "",
      status: t.signatureStatus || "",
      abgerechnet: !!t.invoice,
    });
  }

  const liste = [...gruppen.values()];
  for (const g of liste) {
    g.stunden = Math.round(g.stunden * 100) / 100;
    g.rows.sort((a, b) => a.datum.localeCompare(b.datum));
  }
  return liste.sort((a, b) => b.count - a.count);
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}

// ═══════════════════════════════════════════════════════════════
// Orientierungsgespräch — erweiterte Kennzahlen (Teil 4 des Bogens)
//   1. Arbeitszeitkonto            ← rosters/accounts
//   2. Anteil Klientenzeit : Rest  ← clients/timeSheets (+ rosters/timeSheets ohne Klientbezug)
//   3. Fahrzeug privat/dienstlich  ← tour an clients/timeSheets
// Jeder Zweig ist fail-soft: ein Fehler liefert { fehler } statt die Antwort
// zu kippen — der Bogen zeigt dann das manuelle Feld der Leitung.
// Bewusst schmal: keine Adressen, keine GPS-Daten, keine Klienten.
// ═══════════════════════════════════════════════════════════════
const OG_TS_GRAPH = {
  id: 1, date: 1, total: 1, drivingTime: 1, kilometers: 1,
  user: { id: 1 }, service: { id: 1 },
  tour: { id: 1, begin: 1, end: 1, mileageStartKm: 1, mileageEndKm: 1, distanceKm: 1, privateTour: 1, car: { id: 1, recName: 1 } },
  $limit: 1000,
};
let ogAlleCache = new Map(); // "von" → { data, fetchedAt } — nur für den ungefilterten Fallback

function ogStundenSigniert(w) {
  const s = typeof w === "string" ? w : (w && w.$interval) || "";
  if (!s) return null;
  return /^-/.test(s) ? -kStunden(s.slice(1)) : kStunden(s);
}
const ogRund = (n, st = 1) => (n == null || !isFinite(n) ? null : Math.round(n * 10 ** st) / 10 ** st);
const ogTag = (w) => isoDate(kDate(w)) || "";

async function ogKilankaId(env, upn) {
  const users = await fetchCockpitUsers(env);
  const me = (users || []).find((u) => !kDate(u.deletedAt) &&
    ((UPN_OVERRIDES[String(u.id)] ?? deriveEmail(userRecName(u)) ?? "").toLowerCase()) === upn);
  return me ? String(me.id) : null;
}

// Ob (und wie) Kilanka nach user filtert, ist nicht dokumentiert. Ein unwirksamer
// Filter liefert still ALLE oder KEINE Zeilen — deshalb erst mit 50 Zeilen proben
// und nur eine nachweislich wirksame Variante verwenden.
async function ogUserFilter(env, model, kid, von) {
  // IDs sind UUID-Strings. Verifiziert 20.09.2026: { user: { id } } filtert serverseitig;
  // { user: id } und { "user.id": id } ergeben 400 "malformed $filter".
  const varianten = [{ user: { id: kid } }];
  for (const v of varianten) {
    try {
      const probe = await kilankaPost(env, model, { id: 1, user: { id: 1 }, $limit: 50, $filter: { date: { $gte: { $date: von } }, ...v } });
      if (Array.isArray(probe) && probe.every((r) => String(r.user?.id) === kid)) return v; // auch leer: Filter wirkt, es gibt nur keine Daten
    } catch (_) { /* nächste Variante */ }
  }
  return null;
}

async function ogTimeSheets(env, kid) {
  const voll = "2023-01-01";
  const uf = await ogUserFilter(env, "clients/timeSheets", kid, voll);
  if (uf) {
    const rows = await kilankaSeiten(env, "clients/timeSheets", { ...OG_TS_GRAPH, $filter: { date: { $gte: { $date: voll } }, ...uf } }, 20);
    return { rows, vollstaendig: true, alleFahrer: false, userFilter: uf, von: voll };
  }
  // Fallback: alle Mitarbeitenden, begrenzt auf 12 Monate (Volumen/Rate-Limit), 10 Min. gecacht
  const d = new Date(); d.setFullYear(d.getFullYear() - 1);
  const von = isoDate(d);
  let c = ogAlleCache.get(von);
  if (!c || Date.now() - c.fetchedAt > CACHE_TTL_MIN * 60 * 1000) {
    const data = await kilankaSeiten(env, "clients/timeSheets", { ...OG_TS_GRAPH, $filter: { date: { $gte: { $date: von } } } }, 30);
    c = { data, fetchedAt: Date.now() };
    ogAlleCache.clear(); ogAlleCache.set(von, c);
  }
  return { rows: c.data, vollstaendig: false, alleFahrer: true, userFilter: null, von };
}

// ── Fahrzeug: gefahren = letzter km-Stand − km-Stand bei Übernahme; alle Fahrtenbuch-
//    Einträge sind dienstlich; privat = gefahren − dienstlich. ──
function ogFahrzeug(rows, kid, alleFahrer) {
  const touren = new Map(); // tour.id → Tour (eine Tour kann an mehreren Nachweisen hängen)
  for (const t of rows) {
    const tr = t.tour;
    if (!tr || !tr.car?.id) continue;
    const key = String(tr.id ?? `${t.id}`);
    if (touren.has(key)) continue;
    const start = decimalToNumber(tr.mileageStartKm), ende = decimalToNumber(tr.mileageEndKm);
    let dist = decimalToNumber(tr.distanceKm);
    if (!dist && start && ende) dist = ende - start;
    touren.set(key, { car: String(tr.car.id), carName: tr.car.recName || null, user: String(t.user?.id ?? ""),
      tag: ogTag(tr.begin) || ogTag(t.date), zeit: String(tr.begin?.$datetime || t.date?.$date || ""), start, ende, dist, privat: tr.privateTour === true });
  }
  const eigene = [...touren.values()].filter((x) => x.user === kid && x.tag).sort((a, b) => a.zeit.localeCompare(b.zeit));
  if (!eigene.length) return { vorhanden: false, grund: "keine Fahrtenbuch-Einträge gefunden" };

  // Aktuelles Fahrzeug = Fahrzeug der jüngsten Fahrt; Übernahme = erste eigene Fahrt damit
  const car = eigene[eigene.length - 1].car;
  const mit = eigene.filter((x) => x.car === car);
  // Privat-PKW (Kilometerabrechnung) führen keine km-Stände → kein Dienstwagen
  if (!mit.some((x) => x.ende > 0)) return { vorhanden: false, grund: "kein Dienstwagen (Fahrten ohne km-Stand, z. B. Privat-PKW)" };
  const uebernahme = mit.find((x) => x.start > 0) || mit[0];
  const bisTag = mit[mit.length - 1].tag;

  // Letzter plausibler km-Stand: Tippfehler (z. B. 491.387) dürfen ihn nicht verfälschen
  let letzter = uebernahme.start || 0, verworfen = 0, unplausibel = 0;
  const imFenster = [...touren.values()].filter((x) => x.car === car && x.tag >= uebernahme.tag && x.tag <= bisTag)
    .sort((a, b) => a.zeit.localeCompare(b.zeit));
  for (const x of imFenster) {
    if (!x.ende) continue;
    // Nur echte Ausreißer zählen (Tippfehler wie 200.595 statt 20.595, falsches Fahrzeug gewählt);
    // leicht niedrigere Stände sind nur Nachträge in anderer Reihenfolge.
    if (x.ende > letzter + 3000 || x.ende < letzter - 1000) { verworfen++; continue; }
    letzter = Math.max(letzter, x.ende);
  }
  let dienstlich = 0, dienstlichAndere = 0, privatMarkiert = 0, anzahl = 0;
  for (const x of imFenster) {
    if (!(x.dist > 0) || x.dist > 1000) { if (x.dist) unplausibel++; continue; }
    if (x.privat) { privatMarkiert += x.dist; continue; }
    if (x.user === kid) { dienstlich += x.dist; anzahl++; } else if (alleFahrer) dienstlichAndere += x.dist;
  }
  const gefahren = letzter - (uebernahme.start || 0);
  const privat = gefahren - dienstlich - dienstlichAndere;
  const hinweise = [];
  if (!uebernahme.start) hinweise.push("km-Stand bei Übernahme fehlt in der ersten Fahrt");
  if (verworfen) hinweise.push(`${verworfen} unplausible km-Stände ignoriert`);
  if (unplausibel) hinweise.push(`${unplausibel} Fahrten mit unplausibler Strecke ignoriert`);
  if (!alleFahrer) hinweise.push("Fahrten anderer Personen mit diesem Fahrzeug sind nicht abgezogen");
  if (privat < 0) hinweise.push("dienstliche km übersteigen die gefahrenen km – km-Stände im Fahrtenbuch prüfen");
  return {
    vorhanden: true, carId: car, carName: mit.map((x) => x.carName).find(Boolean) || null,
    uebernahmeDatum: uebernahme.tag, uebernahmeKm: ogRund(uebernahme.start, 0),
    letzterKm: ogRund(letzter, 0), letzterDatum: bisTag,
    gefahrenKm: ogRund(gefahren, 0), dienstlichKm: ogRund(dienstlich, 0), dienstlichAndereKm: ogRund(dienstlichAndere, 0),
    privatKm: ogRund(privat, 0), privatAnteil: gefahren > 0 ? ogRund((privat / gefahren) * 100, 0) : null,
    fahrten: anzahl, hinweise,
  };
}

// ── Anteil Klientenzeit : Rest (letzte 3 volle Monate) ──
function ogKategorie(name) {
  const n = String(name || "").toLowerCase();
  if (/\bkm\b|kilometer|fahrzeit|fahrtzeit|fahrt/.test(n)) return "fahrt";
  if (/bericht|dokumentation|doku\b/.test(n)) return "doku";
  if (/medial|telefon|videocall|e-?mail/.test(n)) return "medial";
  if (/arbeitszeit|team|supervision|fortbildung|leitung|verwaltung|besprechung|fallberatung|intern/.test(n)) return "intern";
  return "klient";
}
function ogAnteil(rows, rosterIntern, namen, kid, von, bis) {
  const sum = { klient: 0, stationaer: 0, fahrt: 0, doku: 0, medial: 0, intern: 0 };
  const proLeistung = new Map();
  for (const t of rows) {
    if (String(t.user?.id) !== kid) continue;
    const tag = ogTag(t.date);
    if (!tag || tag < von || tag > bis) continue;
    const name = namen.get(String(t.service?.id)) || "(ohne Leistung)";
    const kat = ogKategorie(name), h = kStunden(t.total);
    sum[kat] += h;
    sum.fahrt += kStunden(t.drivingTime);
    const e = proLeistung.get(name) || { name, kat, std: 0 }; e.std += h; proLeistung.set(name, e);
  }
  sum.intern += rosterIntern?.intern || 0;
  sum.stationaer += rosterIntern?.stationaer || 0;
  const gesamt = Object.values(sum).reduce((a, b) => a + b, 0);
  if (!gesamt) return { vorhanden: false, grund: "keine Zeiterfassung im Zeitraum" };
  const pct = (x) => ogRund((x / gesamt) * 100, 0);
  return {
    vorhanden: true, von, bis, gesamtStd: ogRund(gesamt),
    klientStd: ogRund(sum.klient), stationaerStd: ogRund(sum.stationaer), stationaerPct: pct(sum.stationaer), fahrtStd: ogRund(sum.fahrt), dokuStd: ogRund(sum.doku), medialStd: ogRund(sum.medial), internStd: ogRund(sum.intern),
    klientPct: pct(sum.klient), fahrtPct: pct(sum.fahrt), dokuPct: pct(sum.doku), medialPct: pct(sum.medial), internPct: pct(sum.intern),
    dienstplanEinbezogen: rosterIntern != null,
    leistungen: [...proLeistung.values()].sort((a, b) => b.std - a.std).slice(0, 8).map((e) => ({ ...e, std: ogRund(e.std) })),
  };
}

async function ogRosterIntern(env, kid, von, bis, userFilter) {
  const graph = { id: 1, date: 1, total: 1, totalDecimal: 1, user: { id: 1 }, clientTimeSheet: { id: 1 }, costCenter: { id: 1, name: 1, recName: 1 }, $limit: 1000,
    $filter: { date: { $gte: { $date: von } }, ...(userFilter || {}) } };
  const rows = await kilankaSeiten(env, "rosters/timeSheets", graph, 8);
  // Verifiziert 20.09.2026: Buchungen ohne Klientbezug tragen die Kostenstelle, z. B.
  // "Nordstern  Erziehung und Betreuung" (Gruppendienst = Klientenarbeit), "Team", "Fachlicher Austausch".
  const out = { intern: 0, stationaer: 0 };
  for (const r of rows) {
    if (String(r.user?.id) !== kid || r.clientTimeSheet?.id) continue;
    const tag = ogTag(r.date);
    if (!tag || tag < von || tag > bis) continue;
    const kst = String(r.costCenter?.name || r.costCenter?.recName || "").toLowerCase();
    const h = decimalToNumber(r.totalDecimal) || kStunden(r.total);
    if (/nordstern|erziehung und betreuung|wohngruppe|jwg|twg/.test(kst)) out.stationaer += h; else out.intern += h;
  }
  return out;
}

let ogKontenCache = { rows: null, fetchedAt: 0 };
async function ogZeitkonten(env, kid) {
  if (!ogKontenCache.rows || Date.now() - ogKontenCache.fetchedAt > CACHE_TTL_MIN * 60 * 1000) {
    ogKontenCache = { fetchedAt: Date.now(), rows: await kilankaSeiten(env, "rosters/accounts",
      { id: 1, user: { id: 1 }, type: { id: 1, name: 1, recName: 1, salaryType: 1 }, totalHours: 1, totalQuantity: 1, totalEntitlement: 1, $limit: 1000 }, 5) };
  }
  const rows = ogKontenCache.rows;
  if (rows.length && !rows.some((r) => r.user?.id != null)) {
    return { vorhanden: false, grund: "Konten ohne Mitarbeiter-Zuordnung geliefert", felder: Object.keys(rows[0] || {}) };
  }
  // Verifiziert 20.09.2026: je Person ~11 Konten (Krank, Urlaub, Geburtstag …) — fürs Gespräch zählt nur
  // das Stundenkonto; dessen Saldo steht vorzeichenrichtig in totalQuantity (totalHours ist der Betrag).
  const konten = rows.filter((r) => String(r.user?.id) === kid)
    .map((r) => ({ typ: r.type?.name || r.type?.recName || "Konto",
      stunden: ogRund(r.totalQuantity != null ? decimalToNumber(r.totalQuantity) : ogStundenSigniert(r.totalHours), 2) }))
    // Nur der Gesamtsaldo des Stundenkontos — entspricht dem Feld „Saldo" im Kilanka-Panel STUNDENKONTO
    // (verifiziert 20.09.2026: API 20,9333 = Kilanka 20,93).
    .filter((k) => /stundenkonto/i.test(k.typ));
  if (!konten.length) return { vorhanden: false, grund: "kein Konto für diese Person" };
  return { vorhanden: true, konten };
}

async function buildOgKennzahlen(env, upn, now) {
  const kid = await ogKilankaId(env, upn);
  if (!kid) return { upn, personVerfuegbar: false, stand: now.toISOString() };
  const zweig = async (fn) => { try { return await fn(); } catch (e) { return { vorhanden: false, fehler: e.message }; } };

  const zeitkonto = await zweig(() => ogZeitkonten(env, kid));
  let ts = null, fahrzeug, anteil;
  try { ts = await ogTimeSheets(env, kid); } catch (e) { fahrzeug = anteil = { vorhanden: false, fehler: e.message }; }
  if (ts) {
    fahrzeug = await zweig(async () => {
      let f = ogFahrzeug(ts.rows, kid, ts.alleFahrer);
      if (f.vorhanden && !ts.alleFahrer) {
        try {
          const auto = await kilankaSeiten(env, "clients/timeSheets",
            { ...OG_TS_GRAPH, $filter: { date: { $gte: { $date: f.uebernahmeDatum } }, tour: { car: { id: f.carId } } } }, 15);
          const ids = new Set(ts.rows.map((r) => r.id));
          f = ogFahrzeug([...ts.rows, ...auto.filter((r) => !ids.has(r.id))], kid, true);
        } catch (e) { console.warn("Fahrten anderer Personen nicht ladbar —", e.message); }
      }
      return { ...f, zeitraumVollstaendig: ts.vollstaendig, datenAb: ts.von };
    });
    anteil = await zweig(async () => {
      const ende = new Date(now.getFullYear(), now.getMonth(), 0);           // letzter Tag des Vormonats
      const start = new Date(ende.getFullYear(), ende.getMonth() - 2, 1);    // drei volle Monate
      const von = isoDate(start), bis = isoDate(ende);
      let intern = null;
      try { intern = await ogRosterIntern(env, kid, von, bis, ts.userFilter); } catch (e) { console.warn("rosters/timeSheets optional —", e.message); }
      return ogAnteil(ts.rows, intern, await serviceNamen(env), kid, von, bis);
    });
  }
  return { upn, personVerfuegbar: true, zeitkonto, anteil, fahrzeug, stand: now.toISOString() };
}

// ═══════════════════════════════════════════════════════════════
// Sanity Check — Auffaelligkeiten in den erfassten Leistungen
//
// Findet vor der Rechnungsstellung Buchungen, die erfahrungsgemaess zu
// Rueckfragen/Korrekturen der Jugendaemter fuehren. Nur Geschaeftsfuehrung.
// Regeln (Stand 01.10.2026, Vorgabe Markus):
//   ausfall  Termin ausgefallen bei Kelheim/Regensburg mit mehr als 0,5 h
//   telefon  R10-Aemter (ND, IN, EI, PAF): Telefon-Stichwort im Kommentar
//   medial   R10-Aemter: medialer Kontakt laenger als 15 min (nicht abrechenbar)
//   kurz     Termin kuerzer als 1 h (ausser Ausfall, Uebergabe, Hilfeplangespraech)
//   zeit     Zeiterfassung ohne Klientbezug, die eindeutig einem Klienten zuzuordnen ist
// ═══════════════════════════════════════════════════════════════
const SANITY_AMT_AUSFALL = /kelheim|regensburg/i;
const SANITY_AMT_R10 = /neuburg|schrobenhausen|ingolstadt|eichst(ä|ae)tt|pfaffenhofen/i;
const SANITY_TELEFON = /telefon|telefonat|telefongespr/i; // "telefon" deckt alle Varianten ab
const SANITY_UEBERGABE = /(ü|ue)bergabe/i;
const SANITY_AUSFALL_MAX_H = 0.5;
const SANITY_MEDIAL_MAX_H = 0.25;
const SANITY_KURZ_MIN_H = 1;
const SANITY_EPS = 1e-6;

// Leistungsart grob einordnen — nur "termin" zaehlt als abrechenbarer Kontakt.
function sanityLeistungsArt(name) {
  const n = String(name || "").toLowerCase();
  // "KM und Arbeitszeit", "KM und Fahrzeit", "KM + Fahrzeit": Fahrt-/Wegebuchungen
  if (/\bkm\b|fahrzeit|fahrtzeit|km und arbeitszeit/.test(n)) return "fahrt";
  if (/medial/.test(n)) return "medial";
  if (/berichtszeit|dokumentation/.test(n)) return "doku";
  return "termin";
}

function sanityNorm(s) {
  return String(s || "").toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");
}

// Reine Auswertung (keine Abrufe) — damit lokal gegen Echtdaten pruefbar.
function sanityAuswerten({ ts, rts, svc, inv, clients, users, amtKurz }) {
  const svcName = new Map((svc || []).map((s) => [String(s.id), s.recName || ""]));
  const userName = new Map();
  const personalWoerter = new Set(); // Vor-/Nachnamen der Mitarbeiter: keine Klienten-Treffer
  for (const u of users || []) {
    const name = [u.name, u.firstName].filter(Boolean).join(", ").replace(/^\[archiviert\]\s*/i, "");
    userName.set(String(u.id), name);
    if (kDate(u.deletedAt)) continue;
    for (const w of sanityNorm(`${u.name || ""} ${u.firstName || ""}`).split(/[^a-z]+/)) {
      if (w.length >= 3) personalWoerter.add(w);
    }
  }

  // Massnahme → Amt, Abrechnungsprofil → Massnahme
  const klient = new Map();
  const actionAmt = new Map();
  for (const c of clients || []) {
    const name = String(c.recName || "").replace(/^\[archiviert\]\s*/i, "");
    const aemter = new Set();
    for (const a of c.actions || []) {
      const d = a.department;
      if (!d || !d.name) continue;
      const lang = String(d.name).replace(/\s*\n\s*/g, " · ").trim();
      const kurz = (amtKurz && amtKurz.get(String(d.id ?? ""))) || String(d.name).split("\n")[0].trim();
      actionAmt.set(String(a.id), { lang, kurz });
      if (!kDate(a.deletedAt)) aemter.add(kurz + "\u0000" + lang);
    }
    klient.set(String(c.id), {
      name, archiviert: !!kDate(c.deletedAt) || isArchived(c.recName),
      aemter: [...aemter].map((x) => { const [kurz, lang] = x.split("\u0000"); return { kurz, lang }; }),
    });
  }
  const invAction = new Map((inv || []).map((i) => [String(i.id), String(i.action?.id ?? "")]));

  const amtFuer = (t) => {
    const viaProfil = actionAmt.get(invAction.get(String(t.invoiceSet?.id ?? "")) || "");
    if (viaProfil) return viaProfil;
    // Rueckfall: Klient hat genau ein Amt ueber alle Massnahmen
    const k = klient.get(String(t.client?.id ?? ""));
    if (k && k.aemter.length === 1) return k.aemter[0];
    return { kurz: "", lang: "" };
  };

  const zeile = (regel, t, extra) => ({
    key: `${regel}|${t.id}`, regel, id: String(t.id),
    datum: t.date?.$date || "", von: kZeit(t.start), bis: kZeit(t.end),
    std: Math.round(kStunden(t.total) * 100) / 100,
    fachkraft: userName.get(String(t.user?.id ?? "")) || "Unbekannt",
    kommentar: t.comment || "",
    abgerechnet: !!t.invoice,
    ...extra,
  });

  const treffer = [];
  const klientenJeUser = new Map(); // user → Set(clientId), fuer die Zuordnung der Zeiterfassung
  let geprueft = 0;

  for (const t of ts || []) {
    if (kDate(t.deletedAt)) continue;
    geprueft++;
    const uid = String(t.user?.id ?? ""), cid = String(t.client?.id ?? "");
    if (!klientenJeUser.has(uid)) klientenJeUser.set(uid, new Set());
    klientenJeUser.get(uid).add(cid);

    const leistung = svcName.get(String(t.service?.id ?? "")) || "";
    const art = sanityLeistungsArt(leistung);
    // KM-/Fahrtbuchungen ("KM und Arbeitszeit" u. a.) sind generell ausgeklammert
    if (art === "fahrt") { geprueft--; continue; }
    const taetigkeit = t.activity?.recName || "";
    const amt = amtFuer(t);
    const h = kStunden(t.total);
    const basis = {
      klient: klient.get(cid)?.name || "", amt: amt.kurz, amtLang: amt.lang,
      leistung, taetigkeit,
    };
    const istAusfall = /ausgefallen|ausfall/i.test(taetigkeit);
    const istHpg = /hilfeplan/i.test(taetigkeit);
    const istUebergabe = SANITY_UEBERGABE.test(taetigkeit) || SANITY_UEBERGABE.test(t.comment || "");

    if (istAusfall && SANITY_AMT_AUSFALL.test(amt.lang) && h > SANITY_AUSFALL_MAX_H + SANITY_EPS) {
      treffer.push(zeile("ausfall", t, basis));
    }
    if (SANITY_AMT_R10.test(amt.lang)) {
      if (art === "medial" && h > SANITY_MEDIAL_MAX_H + SANITY_EPS) {
        treffer.push(zeile("medial", t, basis));
      } else if (art !== "medial" && art !== "fahrt" && SANITY_TELEFON.test(t.comment || "")) {
        treffer.push(zeile("telefon", t, basis));
      }
    }
    if (art === "termin" && h > 0 && h < SANITY_KURZ_MIN_H - SANITY_EPS && !istAusfall && !istHpg && !istUebergabe) {
      treffer.push(zeile("kurz", t, basis));
    }
  }

  // ── Zeiterfassung ohne Klientbezug: Nachname eines Klienten im Kommentar ──
  // Index: normalisierter Nachname → Klienten (nur aktive). Namen, die auch
  // ein Mitarbeiter traegt, bleiben aussen vor (sonst Treffer bei "Austausch mit …").
  const nachnamen = new Map();
  for (const [cid, k] of klient) {
    if (k.archiviert || !k.name) continue;
    const nn = sanityNorm(k.name.split(",")[0]).replace(/[^a-z -]/g, "").trim();
    if (nn.length < 4 || personalWoerter.has(nn)) continue;
    if (!nachnamen.has(nn)) nachnamen.set(nn, []);
    nachnamen.get(nn).push(cid);
  }
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const namenRe = [...nachnamen.keys()].map((nn) => ({ nn, re: new RegExp(`(^|[^a-z])${escapeRe(nn)}([^a-z]|$)`) }));
  let zeitGeprueft = 0;

  for (const r of rts || []) {
    if (r.clientTimeSheet?.id) continue;         // haengt bereits an einer Klientenleistung
    const kommentar = String(r.comment || "").trim();
    if (!kommentar) continue;
    zeitGeprueft++;
    const kn = sanityNorm(kommentar);
    const uid = String(r.user?.id ?? "");
    const eigene = klientenJeUser.get(uid) || new Set();
    let kandidaten = [];
    for (const { nn, re } of namenRe) if (re.test(kn)) kandidaten.push(...nachnamen.get(nn));
    if (!kandidaten.length) continue;
    // Eindeutigkeit: bevorzugt Klienten, fuer die diese Fachkraft im Monat gebucht hat
    const eigeneTreffer = kandidaten.filter((c) => eigene.has(c));
    if (eigeneTreffer.length >= 1) kandidaten = eigeneTreffer;
    kandidaten = [...new Set(kandidaten)];
    const familien = new Set(kandidaten.map((c) => sanityNorm(klient.get(c).name.split(",")[0])));
    // eindeutig = genau ein Klient; familie = mehrere Klienten gleichen Nachnamens;
    // pruefen = mehrere Familien im selben Kommentar
    const sicherheit = familien.size > 1 ? "pruefen" : kandidaten.length === 1 ? "eindeutig" : "familie";
    const aemter = new Map();
    for (const c of kandidaten) for (const a of klient.get(c).aemter) aemter.set(a.kurz, a.lang);
    const h = decimalToNumber(r.totalDecimal) || kStunden(r.total);
    treffer.push({
      key: `zeit|${r.id}`, regel: "zeit", id: String(r.id),
      datum: r.date?.$date || "", von: kZeit(r.start), bis: kZeit(r.end),
      std: Math.round(h * 100) / 100,
      fachkraft: userName.get(uid) || "Unbekannt",
      kommentar,
      abgerechnet: false,
      klient: kandidaten.map((c) => klient.get(c).name).join(" / "),
      amt: [...aemter.keys()].join(" / "), amtLang: [...aemter.values()].join(" / "),
      leistung: r.costCenter?.name || "", taetigkeit: "Zeiterfassung",
      sicherheit,
    });
  }

  treffer.sort((a, b) => a.datum.localeCompare(b.datum) || a.klient.localeCompare(b.klient, "de"));
  return { treffer, geprueft, zeitGeprueft };
}

// ID der Entra-Sicherheitsgruppe "PNW-App-Sanity" (Objekt-ID). Leer = nur die
// feste GF-Liste gilt. Sobald gesetzt, wird ZUSAETZLICH die Gruppenmitgliedschaft
// ueber Graph geprueft (checkMemberGroups, braucht nur User.Read).
const SANITY_GRUPPE_ID = "";

// Zugriff: GF-Liste (fail-closed) und — falls konfiguriert — Gruppe PNW-App-Sanity.
async function sanityZugriff(request, caller) {
  if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
    return { ok: false, status: 403, error: "Der Sanity Check ist der Geschäftsführung vorbehalten" };
  }
  const gate = await appZugriff(request, caller, ["PNW-App-Sanity"], "/api/sanity");
  if (!gate.ok) return { ok: false, status: gate.status, error: gate.error };
  if (!SANITY_GRUPPE_ID) return { ok: true };
  const graphToken = request.headers.get("X-Graph-Token");
  if (!graphToken) return { ok: false, status: 403, error: "Gruppenprüfung nicht möglich (Graph-Token fehlt)" };
  try {
    const r = await fetch("https://graph.microsoft.com/v1.0/me/checkMemberGroups", {
      method: "POST",
      headers: { Authorization: `Bearer ${graphToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ groupIds: [SANITY_GRUPPE_ID] }),
    });
    if (!r.ok) return { ok: false, status: 503, error: `Gruppenprüfung derzeit nicht möglich (Graph ${r.status})` };
    const d = await r.json();
    if ((d.value || []).includes(SANITY_GRUPPE_ID)) return { ok: true };
    return { ok: false, status: 403, error: "Kein Mitglied der Gruppe PNW-App-Sanity" };
  } catch (e) {
    return { ok: false, status: 503, error: `Gruppenprüfung derzeit nicht möglich: ${e.message}` };
  }
}

// Schmale Graphen: keine Adressen, keine GPS-Daten, keine Unterschriften.
const SANITY_TS_GRAPH = {
  id: 1, date: 1, start: 1, end: 1, total: 1, state: 1, comment: 1, deletedAt: 1,
  client: { id: 1 }, user: { id: 1 }, service: { id: 1 },
  activity: { recName: 1 }, invoice: { id: 1 }, invoiceSet: { id: 1 },
  $limit: 1000,
};
const SANITY_RTS_GRAPH = {
  id: 1, date: 1, start: 1, end: 1, total: 1, totalDecimal: 1, comment: 1,
  user: { id: 1 }, clientTimeSheet: { id: 1 }, costCenter: { id: 1, name: 1 },
  $limit: 1000,
};
// Eigener Klienten-Graph: CLIENT_GRAPH liefert keine Massnahmen-ID, die fuer die
// Zuordnung Leistung → Abrechnungsprofil → Massnahme → Amt noetig ist.
const SANITY_CLIENT_GRAPH = {
  id: 1, recName: 1, deletedAt: 1,
  actions: { id: 1, deletedAt: 1, department: { id: 1, name: 1 }, $limit: N_LIMIT.actions },
  $limit: 1000,
};

// Rate-Limit (10 Anfragen / 5 s): kilankaPost wartet bei 429 nur kurz. Der Sanity
// Check laedt viele Seiten am Stueck — deshalb hier ein laengeres Nachfassen.
async function sanitySeiten(env, model, graph, maxSeiten) {
  for (let versuch = 1; ; versuch++) {
    try { return await kilankaSeiten(env, model, graph, maxSeiten); }
    catch (e) {
      if (versuch >= 3 || !/ 429 /.test(e.message)) throw e;
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
}

let sanityCache = new Map();                       // "YYYY-MM" → { data, fetchedAt }
let sanityStammCache = { data: null, fetchedAt: 0 };
const SANITY_CACHE_MIN = 5;

async function sanityStamm(env) {
  if (sanityStammCache.data && Date.now() - sanityStammCache.fetchedAt < CACHE_TTL_MIN * 60 * 1000) {
    return sanityStammCache.data;
  }
  const hinweise = [];
  const clients = await sanitySeiten(env, "clients", SANITY_CLIENT_GRAPH, 5);
  let inv = [];
  try {
    inv = await sanitySeiten(env, "accounting/invoiceSets", { id: 1, action: { id: 1 }, $limit: 1000 }, 5);
  } catch (e) {
    // Ohne Abrechnungsprofile bleibt die Amt-Zuordnung auf Klienten mit genau einem Amt beschraenkt
    hinweise.push(`Abrechnungsprofile nicht abrufbar (${e.message}) — Amt wird nur bei Klienten mit genau einem Jugendamt erkannt.`);
  }
  const [svcMap, users, amtKurz] = await Promise.all([serviceNamen(env), kilankaUser(env), fetchAmtKurznamen(env)]);
  const svc = [...svcMap].map(([id, recName]) => ({ id, recName }));
  if (!svc.length) {
    // Ohne Leistungsnamen sind KM-/Fahrtbuchungen nicht erkennbar und landen faelschlich unter "Termin < 1 h"
    hinweise.push("Leistungsarten nicht abrufbar — KM-/Fahrtbuchungen können nicht ausgeklammert werden, die Liste „Termin kürzer als 1 h“ ist dadurch zu lang.");
  }
  const data = { clients, inv, svc, users, amtKurz, hinweise };
  sanityStammCache = { data, fetchedAt: Date.now() };
  return data;
}

async function buildSanity(env, monat, frisch) {
  const cached = sanityCache.get(monat);
  if (!frisch && cached && Date.now() - cached.fetchedAt < SANITY_CACHE_MIN * 60 * 1000) return cached.data;

  const [j, m] = monat.split("-").map(Number);
  const von = `${monat}-01`;
  const bis = `${monat}-${String(new Date(Date.UTC(j, m, 0)).getUTCDate()).padStart(2, "0")}`;
  const filter = { date: { $gte: { $date: von }, $lte: { $date: bis } } };

  // Nacheinander statt parallel: Rate-Limit 10 Anfragen / 5 s
  const stamm = await sanityStamm(env);
  const ts = await sanitySeiten(env, "clients/timeSheets", { ...SANITY_TS_GRAPH, $filter: filter }, 10);
  const hinweise = [...stamm.hinweise];
  let rts = [];
  try {
    rts = await sanitySeiten(env, "rosters/timeSheets", { ...SANITY_RTS_GRAPH, $filter: filter }, 10);
  } catch (e) {
    hinweise.push(`Zeiterfassung nicht abrufbar (${e.message}) — Regel „Zeiterfassung“ wurde übersprungen.`);
  }
  // Der Bereichsfilter wird clientseitig nachgezogen, falls Kilanka ihn ignoriert
  const imMonat = (r) => { const d = r.date?.$date || ""; return d >= von && d <= bis; };
  const erg = sanityAuswerten({ ...stamm, ts: ts.filter(imMonat), rts: rts.filter(imMonat) });
  const data = {
    monat, von, bis, stand: new Date().toISOString(),
    geprueft: erg.geprueft, zeitGeprueft: erg.zeitGeprueft,
    treffer: erg.treffer, hinweise,
  };
  if (sanityCache.size > 6) sanityCache.clear();
  sanityCache.set(monat, { data, fetchedAt: Date.now() });
  return data;
}

// Bearbeitungsstatus (erledigt / ignoriert) je Monat in Workers KV.
// Schluessel: sanity:status:<YYYY-MM> → { "<regel>|<id>": { s, von, am } }
async function sanityStatusLesen(env, monat) {
  if (!env.PNW_DATEN) return { status: {}, fehler: "KV-Speicher PNW_DATEN ist nicht gebunden" };
  try {
    return { status: (await env.PNW_DATEN.get(`sanity:status:${monat}`, "json")) || {}, fehler: null };
  } catch (e) {
    return { status: {}, fehler: e.message };
  }
}


// ═══════════════════════════════════════════════════════════════
// Zugriffssteuerung über Entra-Sicherheitsgruppen (Weg B)
//
// Je App eine Gruppe "PNW-App-<Name>"; darin verschachtelt die Rollengruppen
// Team / TL-Ambulant / GF. Geprüft wird die TRANSITIVE Mitgliedschaft über das
// Graph-Token des Aufrufers (X-Graph-Token): /me/transitiveMemberOf — nicht
// /me/memberOf, das verschachtelte Gruppen nicht auflöst.
//
// ZUGRIFF_MODUS:
//   "test"   → nichts wird gesperrt; jede Entscheidung wird nur protokolliert
//              (console.warn "[ZUGRIFF-TEST]" + KV-Bericht über /api/zugriff)
//   "scharf" → Nichtmitglieder erhalten 403; bei Graph-Ausfall 503 (fail-closed)
// Markus Peltz (ZUGRIFF_IMMER_UPNS) wird in BEIDEN Modi nie gesperrt — auch nicht
// bei Graph-Ausfall oder fehlender Gruppe.
// Umschalten = diese Konstante ändern und pushen (Freigabe durch Markus).
// ═══════════════════════════════════════════════════════════════
const ZUGRIFF_MODUS = "scharf";

// Gruppen je Worker-Endpunkt (any-of). Orientierungsgespräch nutzt
// /api/mitarbeiter-cockpit mit, daher ist dort die OG-Gruppe ebenfalls zulässig.
const ENDPUNKT_GRUPPEN = {
  "manager-cockpit":    ["PNW-App-ManagerCockpit"],
  "jugendamt-cockpit":  ["PNW-App-JugendamtCockpit"],
  "mitarbeiter-cockpit":["PNW-App-MitarbeiterCockpit", "PNW-App-Orientierungsgespraech"],
  "og-kennzahlen":      ["PNW-App-Orientierungsgespraech"],
  "scorecard":          ["PNW-App-BusinessScorecard"],
  "unterschriften":     ["PNW-App-Unterschriften"],
  "rueckmeldung":       ["PNW-App-Rueckmeldung"],
  "lernapp":            ["PNW-App-Lernapp"],
  "nordstern":          ["PNW-App-Nordstern"],
};

let gruppenCache = new Map(); // upn → { namen:Set, fetchedAt }
const GRUPPEN_CACHE_MIN = 5;

// Das Graph-Token muss zum Aufrufer gehören (Claims sind unverifiziert lesbar;
// Graph selbst lehnt gefälschte Token ab — hier geht es nur um Verwechslung).
function graphTokenGehoertZu(graphToken, caller) {
  try {
    const p = JSON.parse(new TextDecoder().decode(b64urlToBytes(graphToken.split(".")[1])));
    const u = String(p.upn || p.unique_name || p.preferred_username || "").toLowerCase();
    return !u || u === caller;
  } catch { return true; }
}

async function gruppenDesCallers(request, caller) {
  const hit = gruppenCache.get(caller);
  if (hit && Date.now() - hit.fetchedAt < GRUPPEN_CACHE_MIN * 60 * 1000) return { namen: hit.namen, fehler: null };
  const graphToken = request.headers.get("X-Graph-Token");
  if (!graphToken) return { namen: new Set(), fehler: "Graph-Token fehlt" };
  if (!graphTokenGehoertZu(graphToken, caller)) return { namen: new Set(), fehler: "Graph-Token gehört nicht zum angemeldeten Konto" };
  try {
    const liste = await graphAlleSeiten(
      "https://graph.microsoft.com/v1.0/me/transitiveMemberOf/microsoft.graph.group?$select=displayName&$top=999",
      graphToken, "me/transitiveMemberOf"
    );
    const namen = new Set(liste.map((g) => String(g.displayName || "").toLowerCase()).filter(Boolean));
    if (gruppenCache.size > 200) gruppenCache.clear();
    gruppenCache.set(caller, { namen, fetchedAt: Date.now() });
    return { namen, fehler: null };
  } catch (e) {
    return { namen: new Set(), fehler: e.message };
  }
}

// Nur diese Konten werden von der Gruppenprüfung NIE betroffen (nie ausgesperrt, immer alle Kacheln).
// Bewusst NICHT GF_UPNS: Sonja Peltz unterliegt der Gruppenprüfung wie alle anderen (Entscheidung 03.10.2026).
// GF_UPNS selbst steuert weiter nur die Rollenlogik der Endpunkte (z. B. Vollsicht im Cockpit).
const ZUGRIFF_IMMER_UPNS = ["markus.peltz@praxisneuewege.de"];
const istZugriffImmer = (caller) => ZUGRIFF_IMMER_UPNS.some((g) => g.trim().toLowerCase() === caller);

// Zugriffsentscheidung für eine Liste zulässiger Gruppen (any-of).
// Rückgabe: { ok, status, error, wuerdeSperren, grund }
async function appZugriff(request, caller, gruppen, kontext) {
  if (istZugriffImmer(caller)) return { ok: true, wuerdeSperren: false, grund: "immer" };
  const { namen, fehler } = await gruppenDesCallers(request, caller);
  if (fehler) {
    console.warn(`[ZUGRIFF-${ZUGRIFF_MODUS}] ${kontext} ${caller}: Gruppen nicht prüfbar (${fehler})`);
    if (ZUGRIFF_MODUS !== "scharf") return { ok: true, wuerdeSperren: false, grund: "graph-fehler" };
    return { ok: false, status: 503, error: "Berechtigung derzeit nicht prüfbar — Microsoft Graph antwortet nicht. Bitte in einer Minute erneut versuchen.", grund: "graph-fehler" };
  }
  if (gruppen.some((g) => namen.has(g.toLowerCase()))) return { ok: true, wuerdeSperren: false, grund: "mitglied" };
  console.warn(`[ZUGRIFF-${ZUGRIFF_MODUS}] ${kontext} ${caller}: kein Mitglied von ${gruppen.join(" | ")}`);
  if (ZUGRIFF_MODUS !== "scharf") return { ok: true, wuerdeSperren: true, grund: "kein-mitglied" };
  return { ok: false, status: 403, error: `Kein Zugriff auf diese App (Gruppe ${gruppen[0]})`, wuerdeSperren: true, grund: "kein-mitglied" };
}

// Kurzform für die Endpunkte: liefert eine Response (Sperre) oder null (weiter).
async function endpunktGate(request, caller, schluessel, origin) {
  const z = await appZugriff(request, caller, ENDPUNKT_GRUPPEN[schluessel], `/api/${schluessel}`);
  return z.ok ? null : json({ error: z.error }, z.status, origin);
}

// Portal: Ergebnis je Kachel-Gruppe (data-gruppe). Im Testmodus wird das
// Ergebnis je Konto in KV abgelegt (nur Anzeige — es sperrt nichts).
async function zugriffPortal(request, env, caller, name, angefragt) {
  const gf = istZugriffImmer(caller);
  let namen = new Set(), fehler = null;
  if (!gf) ({ namen, fehler } = await gruppenDesCallers(request, caller));
  const apps = {};
  for (const g of angefragt) apps[g] = gf || (!fehler && namen.has(g.toLowerCase()));
  const antwort = { modus: ZUGRIFF_MODUS, gf, fehler, apps };
  if (ZUGRIFF_MODUS === "test" && !fehler && env.PNW_DATEN) {
    try {
      const key = `zugriff:test:${caller}`;
      const alt = await env.PNW_DATEN.get(key, "json");
      const neu = { upn: caller, name: name || caller, gf, apps, am: new Date().toISOString() };
      const gleich = alt && JSON.stringify(alt.apps) === JSON.stringify(apps) && Date.now() - Date.parse(alt.am) < 6 * 3600 * 1000;
      if (!gleich) await env.PNW_DATEN.put(key, JSON.stringify(neu));
    } catch (e) { console.warn("Zugriffsbericht nicht speicherbar:", e.message); }
  }
  return antwort;
}

// ═══════════════════════════════════════════════════════════════
// Lernapp Soziale Arbeit (lernapp.html)
//
// Lernkarten aus den Studienunterlagen im OneDrive-Ordner „ISBA“ (Dateien
// und OneNote-Notizbuch). Das Frontend liest die Unterlagen mit der
// Anmeldung der Nutzerin über Graph, teilt sie in Abschnitte und schickt
// sie hierher; der Worker lässt Claude daraus Karten erzeugen und hält
// Karten und Lernstand in Workers KV.
//
//   GET  /api/lernapp/quellen            Liste aller verarbeiteten Quellen
//   GET  /api/lernapp/karten?ids=a,b     Karten mehrerer Quellen (max. 25)
//   POST /api/lernapp/quelle             Quelle mit Karten speichern
//   POST /api/lernapp/quelle/loeschen    Quelle samt Karten löschen
//   POST /api/lernapp/erzeugen           Karten aus einem Abschnitt erzeugen (Claude)
//   POST /api/lernapp/bewerten           freie Antwort bewerten (Claude)
//   GET  /api/lernapp/stand              eigener Lernstand
//   POST /api/lernapp/stand              eigenen Lernstand speichern
//   POST /api/lernapp/einreichen         Abschnitte einer Quelle für den Wochenlauf einreichen (Batch)
//   POST /api/lernapp/abholen            fertige Batches übernehmen (läuft auch per Cron)
//   GET  /api/lernapp/inhalt?item=…      Dateiinhalt aus dem Quell-Laufwerk
//                                        (Graph-Token des Aufrufers; pdf=1 → Umwandlung nach PDF)
//
// KV (PNW_DATEN):
//   lernapp:q:<quelleId>      { id, meta, karten[] } — Kurzangaben zusätzlich als KV-Metadaten
//   lernapp:stand:<upn>       Lernstand je Konto
//
// Secret ANTHROPIC_API_KEY (Cloudflare → Settings → Variables and Secrets).
// Optional als Variable: LERNAPP_MODELL, LERNAPP_MODELL_BEWERTUNG.
// ═══════════════════════════════════════════════════════════════
const LERNAPP_DRIVE = "b!f7uxF10jA0-RUH7Gt7e1aFVimAAkpLhGqO8Zs9_BmTfQT-izV-7wRJ4sWE1h7QJD"; // OneDrive Sonja Peltz
const LERNAPP_MODELL_KARTEN = "claude-sonnet-5-5";
const LERNAPP_MODELL_BEWERTUNG = "claude-haiku-5-5";
const LERNAPP_ID_RE = /^[A-Za-z0-9!_.\-]{5,200}$/;
const LERNAPP_ITEM_RE = /^[A-Za-z0-9!_\-]{5,120}$/;
const LERNAPP_TYPEN = ["frage", "luecke", "mc", "fall"];
const LERNAPP_MAX_ANFRAGE = 14 * 1024 * 1024; // Abschnitt inkl. Base64
const LERNAPP_MAX_QUELLE = 1500 * 1024;
const LERNAPP_MAX_STAND = 1500 * 1024;

const LERNAPP_SYSTEM_KARTEN = `Du erstellst Lernkarten für eine Studentin der Sozialen Arbeit (berufsbegleitendes Studium an der isba). Sie arbeitet seit Jahren in der Kinder- und Jugendhilfe und lernt mit den Karten für Prüfungen und Seminararbeiten.

Du erhältst einen Abschnitt ihrer Unterlagen (Vorlesungsfolien, Skripte, eigene Notizen). Erstelle daraus Lernkarten auf Deutsch.

Regeln:
- Nur fachlicher Inhalt. Keine Karten zu Organisatorischem: Begrüßung, Vorstellung der Lehrenden, Kennenlernrunden, Agenda, Terminen, Gruppeneinteilung, Literaturlisten, Bildnachweisen.
- Angaben zur Prüfungsleistung (Art, Umfang, Bearbeitungszeit, Bewertungskriterien, Abgabe) gehören NICHT auf Karten, sondern knapp zusammengefasst in das Feld "pruefung". Sonst bleibt "pruefung" leer.
- Stütze dich ausschließlich auf die Unterlage. Erfinde keine Fakten, Zahlen, Autoren oder Paragraphen. Was die Unterlage nur andeutet, darfst du im Feld "erklaerung" kurz einordnen; diese Einordnung muss fachlich gesichert sein.
- Eine Karte prüft genau einen Gedanken. Die Frage ist ohne die Folie verständlich (keine Verweise wie "auf dieser Folie" oder "laut Abbildung").
- Antworten sind präzise: ein bis vier Sätze oder eine kurze Aufzählung. Fachbegriffe, Namen und Paragraphen exakt übernehmen.
- Bevorzuge Verstehen vor Auswendiglernen: Definitionen, Abgrenzungen, Begründungen, Zusammenhänge, Anwendung auf die Praxis.
- Anzahl: Weniger ist mehr. Wähle nur die zentralen Inhalte, die in einer Prüfung oder Seminararbeit tatsächlich gebraucht werden – höchstens eine Karte je inhaltlich gehaltvoller Seite, insgesamt höchstens 12 je Abschnitt. Fasse Zusammengehöriges in einer Karte zusammen, statt jede Einzelheit einzeln abzufragen. Keine Karten zu Beispielen, Randbemerkungen, Formatierungs- und Formalvorgaben im Detail oder zu Inhalten, die sich wiederholen. Bei dünnem Inhalt wenige Karten, bei rein organisatorischem Inhalt keine.

Kartentypen (Feld "typ"):
- "frage": offene Frage, Antwort als Mustertext. Der häufigste Typ.
- "luecke": "frage" ist ein Satz mit genau einer Lücke, geschrieben als _____ ; "antwort" ist nur der fehlende Begriff.
- "mc": "frage" plus genau vier "optionen"; "richtig" ist der Index der richtigen Option (0 bis 3); "antwort" wiederholt die richtige Option. Falsche Optionen sind plausibel, aber eindeutig falsch.
- "fall": kurze Praxissituation aus der Sozialen Arbeit, zu der das Gelernte angewendet werden muss; "antwort" nennt die erwarteten Kernpunkte. Sparsam einsetzen, nur wo die Unterlage Anwendung hergibt.

Felder je Karte:
- "thema": kurzes Schlagwort (zwei bis fünf Wörter) zur Einordnung.
- "optionen": bei "mc" vier Einträge, sonst leere Liste. "richtig": bei "mc" der Index, sonst 0.
- "erklaerung": ein bis zwei Sätze Hintergrund oder Merkhilfe, darf leer sein.
- "seite": Seitenzahl innerhalb des übergebenen Abschnitts (erste Seite = 1); bei Notizen ohne Seiten 0.

"modulTitel": der Titel des Moduls oder der Lehrveranstaltung, falls er aus der Unterlage hervorgeht (ohne Modulnummer), sonst leer.

Wenn dir bestehende Karten mitgegeben werden, wurde die Unterlage geändert: Nimm die Kennungen aller bestehenden Karten, die weiterhin zutreffen, unverändert in "behalten" auf und erstelle unter "karten" nur Karten für neuen oder geänderten Inhalt. Ohne bestehende Karten bleibt "behalten" leer.`;

const LERNAPP_SCHEMA_KARTEN = {
  type: "object",
  additionalProperties: false,
  required: ["modulTitel", "pruefung", "behalten", "karten"],
  properties: {
    modulTitel: { type: "string" },
    pruefung: { type: "string" },
    behalten: { type: "array", items: { type: "string" } },
    karten: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["typ", "thema", "frage", "antwort", "optionen", "richtig", "erklaerung", "seite"],
        properties: {
          typ: { type: "string", enum: LERNAPP_TYPEN },
          thema: { type: "string" },
          frage: { type: "string" },
          antwort: { type: "string" },
          optionen: { type: "array", items: { type: "string" } },
          richtig: { type: "integer" },
          erklaerung: { type: "string" },
          seite: { type: "integer" },
        },
      },
    },
  },
};

const LERNAPP_SYSTEM_BEWERTUNG = `Du bewertest die frei formulierte Antwort einer Studentin der Sozialen Arbeit auf eine Lernkarte. Maßstab ist die Musterantwort; gleichwertige eigene Formulierungen und zutreffende Praxisbeispiele zählen voll. Rechtschreibung und Stil spielen keine Rolle.

"punkte":
0 = falsch, leer oder am Thema vorbei
1 = ein richtiger Ansatz, Wesentliches fehlt oder ist fehlerhaft
2 = im Kern richtig, einzelne Punkte fehlen oder sind ungenau
3 = vollständig und richtig

"feedback": zwei bis vier Sätze auf Deutsch in der Du-Form. Sag konkret, was stimmt und was fehlt oder falsch ist. Wiederhole die Musterantwort nicht wörtlich, sie wird ohnehin angezeigt. Kein Lob als Floskel, keine Anrede.`;

const LERNAPP_SCHEMA_BEWERTUNG = {
  type: "object",
  additionalProperties: false,
  required: ["punkte", "feedback"],
  properties: { punkte: { type: "integer" }, feedback: { type: "string" } },
};

const laText = (v, max) => String(v == null ? "" : v).slice(0, max);
const laZahl = (v, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min; };

// Kopf der Lernapp-Endpunkte: Token, Organisation, Gruppe. Liefert { caller } oder { antwort }.
async function lernappAuth(request, origin) {
  const auth = await validateEntraToken(request.headers.get("Authorization"));
  if (!auth.ok) return { antwort: json({ error: auth.error }, 401, origin) };
  const caller = (auth.upn || "").trim().toLowerCase();
  if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return { antwort: json({ error: "Konto gehört nicht zur Organisation" }, 403, origin) };
  const gate = await endpunktGate(request, caller, "lernapp", origin);
  if (gate) return { antwort: gate };
  return { caller };
}

// Karte auf erlaubte Felder und Längen bringen (für Speichern und für Claude-Ergebnisse).
function lernappKarte(k, mitId) {
  if (!k || typeof k !== "object") return null;
  const typ = LERNAPP_TYPEN.includes(String(k.typ || "").toLowerCase()) ? String(k.typ).toLowerCase() : "frage";
  const frage = laText(k.frage, 1500).trim();
  const antwort = laText(k.antwort, 3000).trim();
  if (!frage || !antwort) return null;
  const karte = {
    typ, thema: laText(k.thema, 120).trim(), frage, antwort,
    erklaerung: laText(k.erklaerung, 1500).trim(),
    seite: laZahl(k.seite, 0, 100000),
  };
  if (typ === "mc") {
    const optionen = (Array.isArray(k.optionen) ? k.optionen : []).map((o) => laText(o, 400).trim()).filter(Boolean).slice(0, 6);
    const richtig = laZahl(k.richtig, 0, 5);
    // Unbrauchbare Auswahlkarte wird zur offenen Frage — der Inhalt geht nicht verloren.
    if (optionen.length < 2 || richtig >= optionen.length) karte.typ = "frage";
    else { karte.optionen = optionen; karte.richtig = richtig; }
  }
  if (karte.typ === "luecke" && !/_{3,}/.test(karte.frage)) karte.typ = "frage";
  if (mitId) {
    const id = laText(k.id, 260);
    if (!/^[A-Za-z0-9!_.\-#]{3,260}$/.test(id)) return null;
    karte.id = id;
    karte.teil = laZahl(k.teil, 0, 10000);
  }
  return karte;
}

function lernappMeta(m) {
  const art = ["datei", "onenote", "anhang"].includes(m?.art) ? m.art : "datei";
  return {
    name: laText(m?.name, 200).trim() || "Ohne Namen",
    fach: laText(m?.fach, 80).trim() || "Allgemein",
    fachTitel: laText(m?.fachTitel, 140).trim(),
    art,
    pfad: laText(m?.pfad, 300),
    webUrl: /^https:\/\//.test(String(m?.webUrl || "")) ? laText(m.webUrl, 800) : "",
    version: laText(m?.version, 160),
    teileFertig: laZahl(m?.teileFertig, 0, 10000),
    teileGesamt: laZahl(m?.teileGesamt, 0, 10000),
    seiten: laZahl(m?.seiten, 0, 100000),
    pruefung: laText(m?.pruefung, 4000).trim(),
    fehler: laText(m?.fehler, 400),
  };
}

// KV-Metadaten sind auf 1024 Byte begrenzt → nur Kurzangaben, gekürzt.
function lernappKvMeta(meta, anzahl, stand) {
  return {
    n: meta.name.slice(0, 110), f: meta.fach.slice(0, 50), ft: meta.fachTitel.slice(0, 90),
    a: meta.art, v: meta.version.slice(0, 120), tf: meta.teileFertig, tg: meta.teileGesamt,
    k: anzahl, st: stand, e: meta.fehler ? 1 : 0, p: meta.pruefung ? 1 : 0,
  };
}

async function lernappQuellen(env) {
  const quellen = [];
  let cursor;
  for (let i = 0; i < 10; i++) {
    const l = await env.PNW_DATEN.list({ prefix: "lernapp:q:", cursor });
    for (const k of l.keys) {
      const m = k.metadata || {};
      quellen.push({
        id: k.name.slice("lernapp:q:".length), name: m.n || "", fach: m.f || "Allgemein", fachTitel: m.ft || "",
        art: m.a || "datei", version: m.v || "", teileFertig: m.tf || 0, teileGesamt: m.tg || 0,
        karten: m.k || 0, stand: m.st || null, fehler: !!m.e, pruefung: !!m.p, wartet: m.w || 0,
      });
    }
    if (l.list_complete) break;
    cursor = l.cursor;
  }
  return quellen;
}

// Inhaltsblöcke des Frontends prüfen und in das Format der Messages-API bringen.
function lernappInhalt(inhalt) {
  if (!Array.isArray(inhalt) || !inhalt.length) return { fehler: "Kein Inhalt übergeben" };
  if (inhalt.length > 14) return { fehler: "Zu viele Inhaltsblöcke (max. 14)" };
  const bloecke = [];
  for (const b of inhalt) {
    if (b?.typ === "pdf" && typeof b.daten === "string" && /^[A-Za-z0-9+/=]+$/.test(b.daten.slice(0, 200))) {
      bloecke.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b.daten } });
    } else if (b?.typ === "bild" && typeof b.daten === "string" && ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(b.mime)) {
      bloecke.push({ type: "image", source: { type: "base64", media_type: b.mime, data: b.daten } });
    } else if (b?.typ === "text" && typeof b.text === "string" && b.text.trim()) {
      bloecke.push({ type: "text", text: b.text.slice(0, 250000) });
    } else {
      return { fehler: "Unbekannter oder leerer Inhaltsblock" };
    }
  }
  return { bloecke };
}

// Die Effort-Angabe ist nicht bei jedem Modell zulässig: lehnt die API sie ab,
// wird dieselbe Anfrage einmal ohne sie wiederholt.
async function lernappClaudeFetch(env, body) {
  const senden = (b) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(b),
  });
  let r = await senden(body);
  if (r.status === 400 && body.output_config?.effort) {
    const text = await r.text();
    if (/effort/i.test(text)) {
      const { effort, ...rest } = body.output_config;
      r = await senden({ ...body, output_config: rest });
    } else {
      r = new Response(text, { status: 400, headers: { "content-type": "application/json" } });
    }
  }
  return r;
}

async function lernappClaudeFehler(r) {
  let detail = "";
  try { const j = await r.json(); detail = j?.error?.message || ""; } catch { /* kein JSON */ }
  if (r.status === 401) return { status: 502, error: "Der Claude-API-Schlüssel wird nicht akzeptiert (ANTHROPIC_API_KEY prüfen)." };
  if (r.status === 429 || r.status === 529 || r.status >= 500) return { status: 503, error: `Claude ist gerade ausgelastet (HTTP ${r.status}). Bitte gleich noch einmal versuchen.`, wiederholbar: true };
  if (r.status === 413) return { status: 413, error: "Der Abschnitt ist für Claude zu groß." };
  return { status: 502, error: `Claude lehnt die Anfrage ab (HTTP ${r.status})${detail ? ": " + detail.slice(0, 300) : ""}` };
}

// Antwortstrom der Messages-API (SSE) lesen und den Text des JSON-Ergebnisses sammeln.
// beiDaten() wird bei jedem eingehenden Stück aufgerufen (Lebenszeichen an den Browser).
async function lernappStromLesen(antwort, beiDaten) {
  const reader = antwort.body.getReader();
  const dec = new TextDecoder();
  let puffer = "", text = "", stop = null, fehler = null;
  const verbrauch = { eingabe: 0, ausgabe: 0 };
  const ereignis = (block) => {
    for (const zeile of block.split("\n")) {
      if (!zeile.startsWith("data:")) continue;
      let d;
      try { d = JSON.parse(zeile.slice(5).trim()); } catch { continue; }
      if (d.type === "content_block_delta" && d.delta?.type === "text_delta") text += d.delta.text || "";
      else if (d.type === "message_start") verbrauch.eingabe = d.message?.usage?.input_tokens || 0;
      else if (d.type === "message_delta") { stop = d.delta?.stop_reason || stop; verbrauch.ausgabe = d.usage?.output_tokens || verbrauch.ausgabe; }
      else if (d.type === "error") fehler = d.error?.message || "Fehler im Antwortstrom";
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (beiDaten) beiDaten();
    puffer += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = puffer.indexOf("\n\n")) >= 0) { ereignis(puffer.slice(0, i)); puffer = puffer.slice(i + 2); }
  }
  if (puffer.trim()) ereignis(puffer);
  return { text, stop, fehler, verbrauch };
}

// Bestehende Karten in die Kurzform für den Auftrag bringen.
function lernappBestehend(liste) {
  return (Array.isArray(liste) ? liste : []).slice(0, 80)
    .map((k) => ({ id: laText(k?.id, 260), frage: laText(k?.frage, 600), antwort: laText(k?.antwort, 900) }))
    .filter((k) => k.id && k.frage);
}

// Parameter der Messages-API für einen Abschnitt (ohne stream). q: { name, fach, art, teil, teile, seitenVon, seitenBis }
function lernappAnfrage(env, q, bloecke, bestehend, mitEffort) {
  let auftrag = `Unterlage: „${laText(q.name, 200)}“`;
  if (q.fach) auftrag += `\nFach/Modul: ${laText(q.fach, 80)}`;
  if (q.art === "onenote") auftrag += "\nArt: eigene Notizen der Studentin aus OneNote (Stichpunkte können unvollständig sein; Bilder sind Fotos, Scans oder Folienausdrucke).";
  if (laZahl(q.teile, 1, 10000) > 1) auftrag += `\nDies ist Abschnitt ${laZahl(q.teil, 1, 10000)} von ${laZahl(q.teile, 1, 10000)} (Seiten ${laZahl(q.seitenVon, 1, 100000)} bis ${laZahl(q.seitenBis, 1, 100000)} der Unterlage). Zähle die Seiten im Feld "seite" ab 1 für diesen Abschnitt.`;
  if (bestehend.length) auftrag += `\n\nBestehende Karten zu diesem Abschnitt (Kennung, Frage, Antwort):\n${JSON.stringify(bestehend)}`;
  auftrag += "\n\nErstelle die Lernkarten.";
  const format = { type: "json_schema", schema: LERNAPP_SCHEMA_KARTEN };
  return {
    model: env.LERNAPP_MODELL || LERNAPP_MODELL_KARTEN,
    max_tokens: 20000,
    system: LERNAPP_SYSTEM_KARTEN,
    messages: [{ role: "user", content: [...bloecke, { type: "text", text: auftrag }] }],
    output_config: mitEffort ? { effort: "low", format } : { format },
  };
}

// JSON-Ergebnis von Claude prüfen und kürzen.
function lernappErgebnis(erg, bestehend) {
  const bekannt = new Set(bestehend.map((k) => k.id));
  return {
    modulTitel: laText(erg?.modulTitel, 140).trim(),
    pruefung: laText(erg?.pruefung, 2000).trim(),
    behalten: (Array.isArray(erg?.behalten) ? erg.behalten : []).map(String).filter((id) => bekannt.has(id)),
    karten: (Array.isArray(erg?.karten) ? erg.karten : []).map((k) => lernappKarte(k, false)).filter(Boolean).slice(0, 16),
  };
}

// Karten für einen Abschnitt sofort erzeugen (Antwortstrom). Rückgabe { ok, … } bzw. { ok:false, status, error }.
// Wird von der App nicht mehr regulär genutzt (Wochenlauf über die Batch-Schnittstelle), bleibt für Tests und Notfälle.
async function lernappErzeugen(env, body, beiDaten) {
  const { bloecke, fehler } = lernappInhalt(body?.inhalt);
  if (fehler) return { ok: false, status: 400, error: fehler };
  const bestehend = lernappBestehend(body?.bestehend);
  const anfrage = { ...lernappAnfrage(env, body?.quelle || {}, bloecke, bestehend, true), stream: true };
  const r = await lernappClaudeFetch(env, anfrage);
  if (!r.ok) return { ok: false, ...(await lernappClaudeFehler(r)) };
  const strom = await lernappStromLesen(r, beiDaten);
  if (strom.fehler) return { ok: false, status: 503, error: `Claude hat abgebrochen: ${strom.fehler}`, wiederholbar: true };
  if (strom.stop === "max_tokens") return { ok: false, status: 502, error: "Die Antwort war zu lang für einen Abschnitt.", zuLang: true };
  if (strom.stop === "refusal") return { ok: false, status: 502, error: "Claude hat die Verarbeitung dieses Abschnitts abgelehnt." };
  let erg;
  try { erg = JSON.parse(strom.text); } catch { return { ok: false, status: 502, error: "Claude hat kein auswertbares Ergebnis geliefert.", wiederholbar: true }; }
  return { ok: true, ...lernappErgebnis(erg, bestehend), verbrauch: strom.verbrauch };
}

// ── Wochenlauf über die Batch-Schnittstelle ─────────────────────
// Die App reicht beim ersten Öffnen der Woche alle neuen oder geänderten Abschnitte
// gesammelt ein (POST /api/lernapp/einreichen). Anthropic verarbeitet sie mit
// niedriger Priorität zum halben Preis, in der Regel innerhalb einer Stunde,
// spätestens nach 24 Stunden. Der Cron-Trigger des Workers (alle 30 Minuten)
// und die App beim Öffnen (POST /api/lernapp/abholen) holen fertige Ergebnisse ab
// und schreiben die Karten in die Quelle.
//
// KV: lernapp:job:<batchId>  { batchId, quelleId, teileGesamt, neu, letzter, stuecke:[{cid, teil, von, bis}], erstellt }
//     lernapp:lauf           { letzte: ISO-Zeit der letzten Einreichung }
const LERNAPP_WOCHE_TAGE = 7;
const LERNAPP_BATCH_URL = "https://api.anthropic.com/v1/messages/batches";
const lernappApiKopf = (env) => ({ "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" });

async function lernappQuelleLesen(env, id) {
  return env.PNW_DATEN.get(`lernapp:q:${id}`, "json");
}
async function lernappQuelleSchreiben(env, rec) {
  const meta = lernappMeta(rec.meta);
  rec.meta = meta;
  rec.jobs = Array.isArray(rec.jobs) ? rec.jobs : [];
  rec.stand = new Date().toISOString();
  const md = { ...lernappKvMeta(meta, (rec.karten || []).length, rec.stand), w: rec.jobs.length };
  await env.PNW_DATEN.put(`lernapp:q:${rec.id}`, JSON.stringify(rec), { metadata: md });
}

async function lernappEinreichen(env, body, caller) {
  const q = body?.quelle || {};
  const id = String(q.id || "");
  if (!LERNAPP_ID_RE.test(id)) return { ok: false, status: 400, error: "Ungültige Quellen-Kennung" };
  const stuecke = Array.isArray(body?.stuecke) ? body.stuecke : [];
  if (!stuecke.length || stuecke.length > 200) return { ok: false, status: 400, error: "Keine oder zu viele Abschnitte" };
  const teileGesamt = laZahl(body?.teileGesamt, 1, 10000);
  const neu = !!body?.neu, letzter = body?.letzter !== false;
  const metaNeu = lernappMeta(q.meta);
  const rec = (await lernappQuelleLesen(env, id)) || { id, meta: { ...metaNeu, version: "" }, karten: [], jobs: [] };

  const requests = [], liste = [];
  for (let i = 0; i < stuecke.length; i++) {
    const st = stuecke[i];
    const { bloecke, fehler } = lernappInhalt(st?.inhalt);
    if (fehler) return { ok: false, status: 400, error: `Abschnitt ${i + 1}: ${fehler}` };
    const teil = laZahl(st?.teil, 1, 10000), von = laZahl(st?.von, 0, 100000), bis = laZahl(st?.bis, 0, 100000);
    const bestehend = neu ? [] : lernappBestehend((rec.karten || []).filter((k) => (k.teil || 1) === teil));
    const cid = `s${i}`;
    requests.push({ custom_id: cid, params: lernappAnfrage(env, { name: metaNeu.name, fach: metaNeu.fach, art: metaNeu.art, teil, teile: teileGesamt, seitenVon: von || 1, seitenBis: bis || 1 }, bloecke, bestehend, false) });
    liste.push({ cid, teil, von, bis, bestehend: bestehend.map((k) => k.id) });
  }
  const r = await fetch(LERNAPP_BATCH_URL, { method: "POST", headers: lernappApiKopf(env), body: JSON.stringify({ requests }) });
  if (!r.ok) return { ok: false, ...(await lernappClaudeFehler(r)) };
  const batch = await r.json();
  const jetzt = new Date().toISOString();
  await env.PNW_DATEN.put(`lernapp:job:${batch.id}`, JSON.stringify({
    batchId: batch.id, quelleId: id, teileGesamt, neu, letzter, stuecke: liste, erstellt: jetzt, von: caller,
  }));
  // Die neue Version gilt erst, wenn der letzte Teil eingereicht ist — bricht das Einreichen ab,
  // reicht die App die Unterlage beim nächsten Wochenlauf vollständig neu ein.
  rec.meta = { ...rec.meta, ...metaNeu, version: letzter ? metaNeu.version : (rec.meta?.version || ""), teileGesamt, fehler: "",
    fachTitel: rec.meta?.fachTitel || metaNeu.fachTitel, pruefung: rec.meta?.pruefung || "" };
  rec.jobs = [...(rec.jobs || []), batch.id];
  await lernappQuelleSchreiben(env, rec);
  await env.PNW_DATEN.put("lernapp:lauf", JSON.stringify({ letzte: jetzt, von: caller }));
  return { ok: true, batchId: batch.id, abschnitte: requests.length };
}

// Ergebnisse eines beendeten Batches in die Quelle übernehmen.
function lernappTextAus(message) {
  return (message?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
}
async function lernappJobAnwenden(env, job, zeilen) {
  const rec = await lernappQuelleLesen(env, job.quelleId);
  if (!rec) return { karten: 0, fehler: 0 };          // Quelle wurde inzwischen entfernt
  const nachCid = new Map(zeilen.map((z) => [z.custom_id, z]));
  const jeTeil = new Map();
  let fehlerTexte = [], neuGesamt = 0, eingabe = 0, ausgabe = 0;
  for (const st of job.stuecke) {
    const t = jeTeil.get(st.teil) || { behalten: new Set(), karten: [], fehler: false };
    jeTeil.set(st.teil, t);
    const z = nachCid.get(st.cid);
    if (!z || z.result?.type !== "succeeded") {
      t.fehler = true;
      const grund = z?.result?.type === "errored" ? (z.result.error?.error?.message || z.result.error?.message || "Fehler") : (z?.result?.type || "kein Ergebnis");
      fehlerTexte.push(`Abschnitt ${st.teil}: ${String(grund).slice(0, 160)}`);
      continue;
    }
    const msg = z.result.message || {};
    eingabe += msg.usage?.input_tokens || 0; ausgabe += msg.usage?.output_tokens || 0;
    if (msg.stop_reason === "max_tokens" || msg.stop_reason === "refusal") {
      t.fehler = true; fehlerTexte.push(`Abschnitt ${st.teil}: ${msg.stop_reason === "refusal" ? "abgelehnt" : "Antwort zu lang"}`); continue;
    }
    let erg;
    try { erg = JSON.parse(lernappTextAus(msg)); } catch { t.fehler = true; fehlerTexte.push(`Abschnitt ${st.teil}: kein auswertbares Ergebnis`); continue; }
    const e = lernappErgebnis(erg, st.bestehend.map((id) => ({ id })));
    e.behalten.forEach((id) => t.behalten.add(id));
    const breite = st.bis && st.von ? st.bis - st.von + 1 : 0;
    for (const k of e.karten) {
      const seite = (st.von && k.seite >= 1 && k.seite <= breite) ? st.von - 1 + k.seite : 0;
      t.karten.push({ ...k, seite, teil: st.teil, id: `${job.quelleId}#${st.teil}-${Math.random().toString(36).slice(2, 8)}` });
    }
    if (e.modulTitel && !rec.meta.fachTitel) rec.meta.fachTitel = e.modulTitel;
    if (e.pruefung) t.pruefung = (t.pruefung ? t.pruefung + "\n\n" : "") + e.pruefung;
  }
  let karten = rec.karten || [];
  let pruefungNeu = [];
  for (const [teil, t] of jeTeil) {
    if (t.fehler && !t.karten.length) continue;     // Abschnitt gescheitert → bisherige Karten bleiben
    karten = karten.filter((k) => (k.teil || 1) !== teil || (!job.neu && t.behalten.has(k.id))).concat(t.karten);
    neuGesamt += t.karten.length;
    if (t.pruefung) pruefungNeu.push(t.pruefung);
  }
  if (job.letzter) karten = karten.filter((k) => (k.teil || 1) <= job.teileGesamt);
  // Prüfungshinweise: bei vollständigem Neueinlesen ersetzen, sonst ergänzen (ohne Doppelte)
  const alt = job.neu ? [] : String(rec.meta.pruefung || "").split("\n\n").filter(Boolean);
  rec.meta.pruefung = [...new Set([...alt, ...pruefungNeu.join("\n\n").split("\n\n").filter(Boolean)])].join("\n\n").slice(0, 4000);
  rec.karten = karten.slice(0, 1500);
  rec.jobs = (rec.jobs || []).filter((b) => b !== job.batchId);
  rec.meta.teileGesamt = job.teileGesamt;
  rec.meta.teileFertig = fehlerTexte.length ? 0 : job.teileGesamt;
  rec.meta.fehler = fehlerTexte.join(" · ").slice(0, 400);
  await lernappQuelleSchreiben(env, rec);
  console.log(`[lernapp] ${job.quelleId}: ${neuGesamt} neue Karten, ${fehlerTexte.length} Fehler, ${eingabe} Eingabe-/${ausgabe} Ausgabe-Token (Batch)`);
  return { karten: neuGesamt, fehler: fehlerTexte.length };
}

// Alle offenen Batches prüfen; fertige übernehmen. Läuft per Cron und auf Anstoß der App.
async function lernappAbholen(env) {
  if (!env.PNW_DATEN || !env.ANTHROPIC_API_KEY) return { geprueft: 0, fertig: 0, karten: 0 };
  const l = await env.PNW_DATEN.list({ prefix: "lernapp:job:" });
  let fertig = 0, karten = 0, offen = 0;
  for (const k of l.keys.slice(0, 40)) {
    const job = await env.PNW_DATEN.get(k.name, "json");
    if (!job) continue;
    try {
      const r = await fetch(`${LERNAPP_BATCH_URL}/${encodeURIComponent(job.batchId)}`, { headers: lernappApiKopf(env) });
      if (r.status === 404) {                         // Batch existiert nicht (mehr) → Auftrag verwerfen
        const rec = await lernappQuelleLesen(env, job.quelleId);
        if (rec) { rec.jobs = (rec.jobs || []).filter((b) => b !== job.batchId); rec.meta.fehler = "Auftrag bei Claude nicht mehr vorhanden"; await lernappQuelleSchreiben(env, rec); }
        await env.PNW_DATEN.delete(k.name); continue;
      }
      if (!r.ok) { offen++; continue; }
      const b = await r.json();
      if (b.processing_status !== "ended" || !b.results_url) { offen++; continue; }
      const er = await fetch(b.results_url, { headers: lernappApiKopf(env) });
      if (!er.ok) { offen++; continue; }
      const zeilen = (await er.text()).split("\n").filter((z) => z.trim()).map((z) => { try { return JSON.parse(z); } catch { return null; } }).filter(Boolean);
      const erg = await lernappJobAnwenden(env, job, zeilen);
      await env.PNW_DATEN.delete(k.name);
      fertig++; karten += erg.karten;
    } catch (e) {
      console.warn(`[lernapp] Batch ${job.batchId} nicht abholbar: ${e.message}`);
      offen++;
    }
  }
  return { geprueft: l.keys.length, fertig, offen, karten };
}

async function lernappBewerten(env, body) {
  const frage = laText(body?.frage, 1500).trim();
  const muster = laText(body?.antwort, 3000).trim();
  const eingabe = laText(body?.eingabe, 4000).trim();
  if (!frage || !muster) return { ok: false, status: 400, error: "Frage und Musterantwort fehlen" };
  if (!eingabe) return { ok: true, punkte: 0, feedback: "Du hast keine Antwort eingegeben." };
  const text = `Thema: ${laText(body?.thema, 120)}\n\nFrage:\n${frage}\n\nMusterantwort:\n${muster}` +
    (body?.erklaerung ? `\n\nHintergrund:\n${laText(body.erklaerung, 1500)}` : "") +
    `\n\nAntwort der Studentin:\n${eingabe}`;
  const r = await lernappClaudeFetch(env, {
    model: env.LERNAPP_MODELL_BEWERTUNG || LERNAPP_MODELL_BEWERTUNG,
    max_tokens: 3000,
    system: LERNAPP_SYSTEM_BEWERTUNG,
    messages: [{ role: "user", content: text }],
    output_config: { effort: "low", format: { type: "json_schema", schema: LERNAPP_SCHEMA_BEWERTUNG } },
  });
  if (!r.ok) return { ok: false, ...(await lernappClaudeFehler(r)) };
  let erg;
  try {
    const j = await r.json();
    erg = JSON.parse((j.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
  } catch { return { ok: false, status: 502, error: "Claude hat keine auswertbare Bewertung geliefert." }; }
  return { ok: true, punkte: laZahl(erg.punkte, 0, 3), feedback: laText(erg.feedback, 1500).trim() };
}


// ═══════════════════════════════════════════════════════════════
// Nordstern Haus (nordstern.html) — Home Assistant im Nordstern
//
//   GET  /api/nordstern          Zustand der freigegebenen Entitäten
//   POST /api/nordstern/aktion   { entity_id, temperatur }  (nur wenn
//                                NORDSTERN_SCHALTEN = true, nur Thermostate)
//
// Weg: Worker → Workers-VPC-Binding HA_NORDSTERN (VPC-Service „nordstern-ha“,
// service_id 01a22120-…) → Cloudflare Tunnel „nordstern-ha“ (cloudflared-
// Container auf dem DietPi im Nordstern) → http://127.0.0.1:8123.
// Kein öffentlicher Hostname, keine Portfreigabe in der Fritzbox.
//
// Der HA-Token (Long-Lived, eigener HA-Benutzer) liegt NUR als Worker-Secret
// HA_TOKEN. Der Browser sieht HA nie direkt: nur die hier freigegebenen
// Entitäten und Felder verlassen den Worker.
// ═══════════════════════════════════════════════════════════════
const HA_BASIS = "http://127.0.0.1:8123";
const NORDSTERN_CACHE_SEK = 20;
// Schalten ist bewusst aus, bis Markus entscheidet, was das Team bedienen darf.
const NORDSTERN_SCHALTEN = true;  // freigegeben 28.11.2026: Team darf alle Räume verstellen
const NORDSTERN_TEMP_MIN = 16;
const NORDSTERN_TEMP_MAX = 22;
// Höchstwerte wie in der CCU: Bäder 24 °C, alles andere 22 °C
const NORDSTERN_TEMP_MAX_JE = { "climate.bad_teilnehmer_thermo_bad_og": 24 };
const nordsternMax = (id) => NORDSTERN_TEMP_MAX_JE[id] || NORDSTERN_TEMP_MAX;
// Manuelle Änderungen springen nach dieser Zeit aufs Wochenprogramm zurück (Cron alle 5 Minuten)
const NORDSTERN_RUECKSPRUNG_MIN = 60;
const NORDSTERN_PROTOKOLL_TAGE = 365;

// Freigabe: welche Entitäten die App überhaupt sieht
const NORDSTERN_BINAERE_KLASSEN = new Set(["smoke", "door", "window", "opening", "moisture", "lock"]);
const NORDSTERN_MUELL = /m(ue|ü)ll|abfall|tonne|papier|gelb|bio|restm/i;
// Entitäten, die nie ausgeliefert werden (Teilstring der entity_id)
const NORDSTERN_SPERRE = [];

// Thermostate wie im HA-Dashboard „Nordstern_Dashboard“ (Stand 28.11.2026): nur diese
// werden ausgeliefert – Einzelthermostate in CCU-Gruppen (Zimmer 1, Wohnen/Essen) bleiben
// damit außen vor. Reihenfolge = Anzeige.
const NORDSTERN_HEIZUNG = [
  ["climate.zimmer_1", "Zimmer 1", "Obergeschoss"],
  ["climate.thermo_zimmer_2_thermo_zimmer_2", "Zimmer 2", "Obergeschoss"],
  ["climate.thermo_zimmer_3", "Zimmer 3", "Obergeschoss"],
  ["climate.thermo_zimmer_4", "Zimmer 4", "Obergeschoss"],
  ["climate.thermo_zimmer_5", "Zimmer 5", "Obergeschoss"],
  ["climate.bad_teilnehmer_thermo_bad_og", "Bad OG", "Obergeschoss"],
  ["climate.thermo_flur_og_thermo_flur_og", "Flur OG", "Obergeschoss"],
  ["climate.wohnen_essen_int0000002", "Wohnen / Essen", "Erdgeschoss"],
  ["climate.thermo_kuche", "Küche", "Erdgeschoss"],
  ["climate.thermo_flur_hof", "Flur Hof", "Erdgeschoss"],
  ["climate.thermo_wc", "WC", "Erdgeschoss"],
  ["climate.thermo_buro", "Büro", "Erdgeschoss"],
  ["climate.thermo_dialog", "Dialog", "Erdgeschoss"],
  ["climate.buro_mitarbeiter_thermo_warte", "Warte", "Erdgeschoss"],
  ["climate.thermo_windfang", "Windfang", "Erdgeschoss"],
  ["climate.hobby_therm_ug_hobby_r4m_0039a26993f441_therm_ug_hobby_r4m_0039a26993f441", "Hobby", "Keller"],
  ["climate.keller_1_therm_ug_trockenraum_1_r4m_0039a26993ec5f_keller_1_r4m_0039a26993ec5f", "Trockenraum", "Keller"],
  ["climate.hmip_etrv_b_2_r4m_0039a0c98a8de9", "Waschen", "Keller"],
  ["climate.hm_cc_rt_dn_ltk0133022", "Raum unbekannt (LTK0133022)", "Keller"],
];
const NORDSTERN_HEIZUNG_MAP = new Map(NORDSTERN_HEIZUNG.map(([id, name, geschoss], i) => [id, { name, geschoss, pos: i }]));
// Batteriesensoren, die fest einem Gerät zugeordnet werden (zusätzlich zur Zuordnung über das HA-Gerät)
const NORDSTERN_BATTERIE_FEST = { "sensor.nordstern_batterie": "lock.nordstern" };
// Rauchmelder (X-Sense): Raum und Geschoss je Gerätename – wie in HA unter Geräte hinterlegt.
// Fest im Worker, weil die HA-Template-API (Bereiche) nur Administratoren offensteht
// und der Benutzer pnw-worker bewusst kein Admin ist.
const NORDSTERN_RAUCH_RAUM = {
  "Rauchmelder":   ["Windfang", "Erdgeschoss"],
  "Rauchmelder 2": ["Büro Mitarbeiter", "Erdgeschoss"],
  "Rauchmelder 3": ["Dialog", "Erdgeschoss"],
  "Rauchmelder 4": ["Wohnzimmer", "Erdgeschoss"],
  "Rauchmelder 5": ["Keller 1", "Keller"],
  "Rauchmelder 6": ["Flur OG", "Obergeschoss"],
  "Rauchmelder 7": ["Schlafen 1", "Obergeschoss"],
  "Rauchmelder 8": ["Schlafen 2", "Obergeschoss"],
  "Rauchmelder 9": ["Schlafen 3", "Obergeschoss"],
  "Rauchmelder 10": ["Schlafen 4", "Obergeschoss"],
  "Rauchmelder 11": ["Schlafen 5", "Obergeschoss"],
  "Rauchmelder 12": ["Hobby", "Keller"],
};
// Anzeigenamen für Schloss/Tür wie im Dashboard
const NORDSTERN_NAMEN = { "lock.nordstern": "Haustür", "binary_sensor.nordstern_tur": "Türsensor Haustür" };

let nordsternCache = { am: 0, daten: null };

function nordsternKategorie(s) {
  const id = s.entity_id;
  const dom = id.split(".")[0];
  const a = s.attributes || {};
  if (NORDSTERN_SPERRE.some((x) => id.includes(x))) return null;
  if (dom === "climate") return NORDSTERN_HEIZUNG_MAP.has(id) ? "heizung" : null;
  if (dom === "lock") return "tuer";
  if (dom === "binary_sensor") {
    if (a.device_class === "smoke") return "rauch";
    if (NORDSTERN_BINAERE_KLASSEN.has(a.device_class)) return "tuer";
    return null;
  }
  if (dom === "sensor" || dom === "calendar") {
    if (NORDSTERN_MUELL.test(id) || NORDSTERN_MUELL.test(String(a.friendly_name || ""))) return "muell";
  }
  return null;
}

async function haAnfrage(env, pfad, opt) {
  if (!env.HA_NORDSTERN) throw Object.assign(new Error("VPC-Binding HA_NORDSTERN fehlt (wrangler.toml)"), { status: 503 });
  if (!env.HA_TOKEN) throw Object.assign(new Error("Worker-Secret HA_TOKEN ist nicht hinterlegt"), { status: 503 });
  let r;
  try {
    r = await env.HA_NORDSTERN.fetch(HA_BASIS + pfad, {
      ...(opt || {}),
      headers: { Authorization: `Bearer ${env.HA_TOKEN}`, "Content-Type": "application/json" },
    });
  } catch (e) {
    throw Object.assign(new Error(`Home Assistant nicht erreichbar (Tunnel/DietPi prüfen): ${e.message}`), { status: 502 });
  }
  if (r.status === 401) throw Object.assign(new Error("Home Assistant lehnt den Token ab (HA_TOKEN prüfen)"), { status: 502 });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw Object.assign(new Error(`Home Assistant ${r.status}: ${t.slice(0, 200)}`), { status: 502 });
  }
  return r;
}

async function buildNordstern(env, neu) {
  if (!neu && nordsternCache.daten && Date.now() - nordsternCache.am < NORDSTERN_CACHE_SEK * 1000) return nordsternCache.daten;
  const states = await (await haAnfrage(env, "/api/states")).json();
  const liste = [];
  const batterien = []; // Kandidaten: Batteriesensoren, später auf Rauchmelder/Schloss eingeschränkt
  const zahl = (v) => { const n = Number(v); return isFinite(n) ? n : null; };
  for (const s of states) {
    const a = s.attributes || {};
    const dom = s.entity_id.split(".")[0];
    if (NORDSTERN_BATTERIE_FEST[s.entity_id] || ((dom === "sensor" || dom === "binary_sensor") && a.device_class === "battery")) {
      batterien.push({ id: s.entity_id, zustand: s.state, prozent: dom === "sensor" ? zahl(s.state) : null, niedrig: dom === "binary_sensor" ? s.state === "on" : null });
      continue;
    }
    const kat = nordsternKategorie(s);
    if (!kat) continue;
    const e = {
      id: s.entity_id,
      name: NORDSTERN_NAMEN[s.entity_id] || a.friendly_name || s.entity_id,
      kategorie: kat,
      zustand: s.state,
      geaendert: s.last_changed || null,
      bereich: "",
      geschoss: "",
    };
    if (kat === "heizung") {
      const fest = NORDSTERN_HEIZUNG_MAP.get(s.entity_id);
      e.name = fest.name;
      e.festGeschoss = fest.geschoss;
      e.pos = fest.pos;
      e.ist = typeof a.current_temperature === "number" ? a.current_temperature : null;
      e.soll = typeof a.temperature === "number" ? a.temperature : null;
      e.aktion = a.hvac_action || null;
      e.modus = a.preset_mode || null;
      e.feuchte = typeof a.current_humidity === "number" ? a.current_humidity : null;
      e.min = NORDSTERN_TEMP_MIN;
      e.max = nordsternMax(s.entity_id);
    } else if (kat === "rauch" || kat === "tuer") {
      if (kat === "rauch") {
        const geraet = String(a.friendly_name || "").replace(/\s+Alarm(status|zustand)?$/i, "").trim();
        const raum = NORDSTERN_RAUCH_RAUM[geraet];
        if (raum) { e.festBereich = raum[0]; e.festGeschoss = raum[1]; }
      }
      e.klasse = a.device_class || (s.entity_id.startsWith("lock.") ? "lock" : null);
      // manche Integrationen (Nuki) liefern die Batterie als Attribut
      if (zahl(a.battery_level) != null) e.batterie = zahl(a.battery_level);
      if (a.battery_critical === true) e.batterieKritisch = true;
    } else if (kat === "muell") {
      e.einheit = a.unit_of_measurement || null;
      e.termin = a.next_date || a.start_time || a.date || null;
    }
    liste.push(e);
  }
  // Bereich, Geschoss (HA-Floors) und Gerät je Entität über die Template-API — fail-soft
  const alleIds = [...liste.map((e) => e.id), ...batterien.map((b) => b.id)];
  let info = {}, vorlageFehler = null;
  if (alleIds.length) {
    try {
      const ids = JSON.stringify(alleIds);
      // Ausgabe als JSON { entity_id: [Bereich, Geschoss, Geräte-ID] }; äußere Klammern als
      // Ausdruck, damit Jinja „{{%“ nicht als Ausdrucksbeginn liest
      // Bereich: eigener Bereich der Entität, sonst der Bereich ihres Geräts (X-Sense, Nuki)
      const tpl = "{{ '{' }}{%- for i in " + ids + " -%}"
        + "{%- set d = device_id(i) -%}{%- set a = area_id(i) or (area_id(d) if d else none) -%}"
        + "{{ i | tojson }}:{{ [ (area_name(a) if a else '') or '', (floor_name(a) if a else '') or '', d or '' ] | tojson }}"
        + "{{ ',' if not loop.last }}{%- endfor -%}{{ '}' }}";
      const r = await haAnfrage(env, "/api/template", { method: "POST", body: JSON.stringify({ template: tpl }) });
      info = JSON.parse(await r.text());
    } catch (err) {
      console.warn(`[nordstern] Bereiche/Geschosse nicht ladbar: ${err.message}`);
      vorlageFehler = err.message;
    }
  }
  const geraetVon = new Map();
  for (const e of liste) {
    const [bereich, geschoss, geraet] = info[e.id] || [];
    e.bereich = e.festBereich || bereich || "";
    e.geschoss = e.festGeschoss || geschoss || "";
    delete e.festGeschoss; delete e.festBereich;
    if (geraet && (e.kategorie === "rauch" || e.kategorie === "tuer")) {
      if (!geraetVon.has(geraet)) geraetVon.set(geraet, []);
      geraetVon.get(geraet).push(e);
    }
  }
  // Batteriewerte den Rauchmeldern/Schlössern desselben Geräts zuordnen
  for (const b of batterien) {
    const geraet = (info[b.id] || [])[2];
    const ziele = NORDSTERN_BATTERIE_FEST[b.id] ? liste.filter((e) => e.id === NORDSTERN_BATTERIE_FEST[b.id]) : (geraetVon.get(geraet) || []);
    for (const e of ziele) {
      if (b.prozent != null) e.batterie = b.prozent;
      if (b.niedrig === true) e.batterieKritisch = true;
      if (b.niedrig === false && e.batterieKritisch == null) e.batterieKritisch = false;
    }
  }
  // laufende manuelle Änderungen (Rücksprung steht aus)
  if (env.PNW_DATEN) {
    try {
      const l = await env.PNW_DATEN.list({ prefix: "nordstern:ruecksprung:" });
      for (const k of l.keys) {
        const r = await env.PNW_DATEN.get(k.name, "json");
        const e = r && liste.find((x) => x.id === r.id);
        if (e) e.manuellBis = r.bis;
      }
    } catch (err) { console.warn(`[nordstern] Rücksprünge nicht lesbar: ${err.message}`); }
  }
  const daten = { stand: new Date().toISOString(), schalten: NORDSTERN_SCHALTEN, grenzen: { min: NORDSTERN_TEMP_MIN, max: NORDSTERN_TEMP_MAX }, rueckspringMin: NORDSTERN_RUECKSPRUNG_MIN, entitaeten: liste, vorlageFehler };
  nordsternCache = { am: Date.now(), daten };
  return daten;
}

async function nordsternAktion(env, body, caller, name) {
  if (!NORDSTERN_SCHALTEN) return { ok: false, status: 403, error: "Schalten ist in dieser App derzeit nicht freigegeben" };
  const id = String(body.entity_id || "");
  if (!NORDSTERN_HEIZUNG_MAP.has(id)) return { ok: false, status: 404, error: "Thermostat nicht freigegeben" };
  const t = Math.round(Number(body.temperatur) * 2) / 2;
  const max = nordsternMax(id);
  if (!isFinite(t) || t < NORDSTERN_TEMP_MIN || t > max) {
    return { ok: false, status: 400, error: `Temperatur nur zwischen ${NORDSTERN_TEMP_MIN} und ${max} °C` };
  }
  // Zustand vor der Änderung – für den Rücksprung und das Protokoll
  const vorher = await (await haAnfrage(env, `/api/states/${id}`)).json();
  const altSoll = typeof vorher.attributes?.temperature === "number" ? vorher.attributes.temperature : null;
  await haAnfrage(env, "/api/services/climate/set_temperature", { method: "POST", body: JSON.stringify({ entity_id: id, temperature: t }) });

  const jetzt = Date.now();
  const raum = NORDSTERN_HEIZUNG_MAP.get(id).name;
  if (env.PNW_DATEN) {
    // Rücksprung: die erste Änderung merkt sich den Ausgangszustand, weitere verlängern nur die Frist
    const key = `nordstern:ruecksprung:${id}`;
    const alt = await env.PNW_DATEN.get(key, "json").catch(() => null);
    const eintrag = {
      id, raum,
      bis: new Date(jetzt + NORDSTERN_RUECKSPRUNG_MIN * 60000).toISOString(),
      modus: alt ? alt.modus : vorher.state,
      soll: alt ? alt.soll : altSoll,
    };
    await env.PNW_DATEN.put(key, JSON.stringify(eintrag), { expirationTtl: 86400 });
    // Protokoll: wer hat wann was verstellt
    await env.PNW_DATEN.put(`nordstern:protokoll:${new Date(jetzt).toISOString()}:${id}`,
      JSON.stringify({ am: new Date(jetzt).toISOString(), upn: caller, name: name || caller, id, raum, von: altSoll, auf: t }),
      { expirationTtl: NORDSTERN_PROTOKOLL_TAGE * 86400 });
  }
  console.log(`[nordstern] ${caller}: ${raum} ${altSoll} → ${t} °C`);
  nordsternCache = { am: 0, daten: null };
  return { ok: true };
}

// Cron (alle 5 Min.): fällige manuelle Änderungen aufs Wochenprogramm zurücksetzen.
// War das Thermostat vorher im Automatikbetrieb, wird „auto“ neu gesetzt (die CCU lädt
// dann den Profilwert); sonst wird die alte Solltemperatur wiederhergestellt.
async function nordsternRuecksprung(env) {
  if (!env.PNW_DATEN) return 0;
  const l = await env.PNW_DATEN.list({ prefix: "nordstern:ruecksprung:" });
  let n = 0;
  for (const k of l.keys) {
    const r = await env.PNW_DATEN.get(k.name, "json");
    if (!r || Date.parse(r.bis) > Date.now()) continue;
    try {
      if (r.modus === "auto") {
        await haAnfrage(env, "/api/services/climate/set_hvac_mode", { method: "POST", body: JSON.stringify({ entity_id: r.id, hvac_mode: "auto" }) });
      } else if (typeof r.soll === "number") {
        await haAnfrage(env, "/api/services/climate/set_temperature", { method: "POST", body: JSON.stringify({ entity_id: r.id, temperature: r.soll }) });
      }
      await env.PNW_DATEN.delete(k.name);
      n++;
    } catch (e) {
      console.warn(`[nordstern] Rücksprung ${r.id} fehlgeschlagen: ${e.message}`);
    }
  }
  if (n) nordsternCache = { am: 0, daten: null };
  return n;
}

// Verlauf der letzten Stunden für ein Thermostat (HA-History), ausgedünnt auf ≤ 200 Punkte
async function nordsternVerlauf(env, id, stunden) {
  if (!NORDSTERN_HEIZUNG_MAP.has(id)) throw Object.assign(new Error("Thermostat nicht freigegeben"), { status: 404 });
  const start = new Date(Date.now() - stunden * 3600000).toISOString();
  const r = await haAnfrage(env, `/api/history/period/${encodeURIComponent(start)}?filter_entity_id=${encodeURIComponent(id)}`);
  const roh = ((await r.json()) || [])[0] || [];
  let punkte = roh.map((s) => ({
    t: s.last_updated || s.last_changed,
    ist: typeof s.attributes?.current_temperature === "number" ? s.attributes.current_temperature : null,
    soll: typeof s.attributes?.temperature === "number" ? s.attributes.temperature : null,
  })).filter((p) => p.t && (p.ist != null || p.soll != null));
  if (punkte.length > 200) {
    const schritt = Math.ceil(punkte.length / 200);
    punkte = punkte.filter((_, i) => i % schritt === 0 || i === punkte.length - 1);
  }
  return { id, raum: NORDSTERN_HEIZUNG_MAP.get(id).name, von: start, bis: new Date().toISOString(), punkte };
}

export default {
  // Cron-Trigger (wrangler.toml [triggers]): fertige Lernapp-Batches abholen
  async scheduled(event, env, ctx) {
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(nordsternRuecksprung(env).then((n) => { if (n) console.log(`[nordstern] Cron: ${n} Thermostat(e) aufs Programm zurückgesetzt`); })
        .catch((e) => console.warn(`[nordstern] Cron fehlgeschlagen: ${e.message}`)));
      return;
    }
    ctx.waitUntil(lernappAbholen(env).then((e) => { if (e.fertig) console.log(`[lernapp] Cron: ${e.fertig} Aufträge übernommen, ${e.karten} Karten`); })
      .catch((e) => console.warn(`[lernapp] Cron fehlgeschlagen: ${e.message}`)));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // ── Zugriffssteuerung: Portal fragt, welche Kacheln der Aufrufer sehen darf ──
    if (url.pathname === "/api/zugriff" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      const angefragt = (url.searchParams.get("apps") || "")
        .split(",").map((x) => x.trim()).filter((x) => /^PNW-App-[A-Za-z0-9-]{1,60}$/.test(x)).slice(0, 60);
      return json(await zugriffPortal(request, env, caller, auth.name, angefragt), 200, origin);
    }

    // Testbericht: wer HÄTTE Zugriff, wer nicht — nur GF, nur Anzeige
    if (url.pathname === "/api/zugriff/bericht" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!istZugriffImmer(caller)) return json({ error: "Nur für Markus Peltz" }, 403, origin);
      if (!env.PNW_DATEN) return json({ error: "KV-Speicher PNW_DATEN ist nicht gebunden" }, 503, origin);
      const eintraege = [];
      let cursor;
      do {
        const l = await env.PNW_DATEN.list({ prefix: "zugriff:test:", cursor });
        for (const k of l.keys) { const v = await env.PNW_DATEN.get(k.name, "json"); if (v) eintraege.push(v); }
        cursor = l.list_complete ? null : l.cursor;
      } while (cursor);
      eintraege.sort((a, b) => String(a.name).localeCompare(String(b.name), "de"));
      return json({ modus: ZUGRIFF_MODUS, anzahl: eintraege.length, eintraege }, 200, origin);
    }

    // ── Sanity Check: Auffaelligkeiten in den erfassten Leistungen — nur GF ──
    if (url.pathname === "/api/sanity" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      const zugriff = await sanityZugriff(request, caller);
      if (!zugriff.ok) return json({ error: zugriff.error }, zugriff.status, origin);
      let monat = (url.searchParams.get("monat") || "").trim();
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monat)) {
        const d = new Date();
        d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); // Standard: Vormonat
        monat = d.toISOString().slice(0, 7);
      }
      try {
        const data = await buildSanity(env, monat, url.searchParams.get("frisch") === "1");
        const st = await sanityStatusLesen(env, monat);
        return json({ ...data, nutzer: caller, status: st.status, statusFehler: st.fehler }, 200, origin);
      } catch (e) {
        return json({ error: `Kilanka-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/sanity/status" && request.method === "POST") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      const zugriff = await sanityZugriff(request, caller);
      if (!zugriff.ok) return json({ error: zugriff.error }, zugriff.status, origin);
      if (!env.PNW_DATEN) return json({ error: "KV-Speicher PNW_DATEN ist nicht gebunden" }, 500, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
      const monat = String(body?.monat || "");
      const key = String(body?.key || "");
      const neu = String(body?.status || "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monat) || !/^[a-z]+\|[\w-]{1,80}$/.test(key) ||
          !["offen", "erledigt", "ignoriert"].includes(neu)) {
        return json({ error: "Ungültige Angaben" }, 400, origin);
      }
      try {
        const kvKey = `sanity:status:${monat}`;
        const status = (await env.PNW_DATEN.get(kvKey, "json")) || {};
        if (neu === "offen") delete status[key];
        else status[key] = { s: neu, von: caller, am: new Date().toISOString() };
        await env.PNW_DATEN.put(kvKey, JSON.stringify(status));
        return json({ ok: true, monat, key, eintrag: status[key] || null }, 200, origin);
      } catch (e) {
        return json({ error: `Status konnte nicht gespeichert werden: ${e.message}` }, 500, origin);
      }
    }

    // Offene Unterschriften — ersetzt den XLSX-Upload der Unterschriften-App.
    // Sichtbarkeit: GF alle, Teamleitung ihr Team, Fachkraft nur sich selbst.
    if (url.pathname === "/api/unterschriften" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      { const gate = await endpunktGate(request, caller, "unterschriften", origin); if (gate) return gate; }
      try {
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        const dr = istGf
          ? { reports: [], fehler: null }
          : await fetchDirectReports(request.headers.get("X-Graph-Token"));
        const rolle = istGf ? "gf" : dr.reports.length ? "tl" : "fk";

        // Stichtag: Standard 3 volle Monate zurueck. Aeltere Zeitraeume kosten
        // Seiten (>1000 Nachweise je Seite) und sind fachlich selten relevant.
        let von = (url.searchParams.get("von") || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(von)) {
          const d = new Date();
          d.setMonth(d.getMonth() - 3, 1);
          von = d.toISOString().slice(0, 10);
        }

        const bisParam = (url.searchParams.get("bis") || "").trim();
        const bis = /^\d{4}-\d{2}-\d{2}$/.test(bisParam) ? bisParam : null;

        const alle = await unterschriftenGruppen(env, von, bis);
        const erlaubt = istGf
          ? null
          : new Set([caller, ...dr.reports.map((r) => r.upn)].filter(Boolean));
        const gruppen = erlaubt ? alle.filter((g) => erlaubt.has(g.upn)) : alle;

        return json(
          {
            nutzer: caller,
            rolle,
            // true = Rolle konnte wegen Graph-Ausfall nicht sicher bestimmt
            // werden; das Frontend weist dann darauf hin, statt eine
            // unvollstaendige Teamsicht als vollstaendig auszugeben.
            rolleUnsicher: !!dr.fehler,
            von,
            bis,
            stand: new Date().toISOString(),
            gesamt: gruppen.reduce((s, g) => s + g.count, 0),
            gruppen,
          },
          200, origin
        );
      } catch (e) {
        return json({ error: `Kilanka-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    // Diagnose: welche Kilanka-Modelle darf das hinterlegte Token lesen?
    // Nur GF — die Antwort verraet die Freigabestruktur des Zugangs.
    // ── Kontaktsuche im Kilanka-Adressbuch (Behörden, Ansprechpartner) — nur GF ──
    // Baustein für den Versand an das Jugendamt: liefert E-Mail/Telefon zu einem Namen.
    if (url.pathname === "/api/kontakt-suche" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
        return json({ error: "Nur für die Geschäftsführung" }, 403, origin);
      }
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      if (q.length < 3) return json({ error: "Suchbegriff (mind. 3 Zeichen) fehlt" }, 400, origin);
      try {
        const treffer = [];
        for (let offset = 0; offset < 20000; offset += 1000) {
          const page = await kilankaPost(env, "contacts", {
            id: 1, recName: 1, name: 1, firstName: 1, shortName: 1, email: 1, phone: 1, mobilePhone: 1, fax: 1,
            kind: 1, deletedAt: 1, contactType: { id: 1, name: 1 }, subType: { id: 1, name: 1 },
            $limit: 1000, $offset: offset,
          });
          if (!Array.isArray(page)) break;
          for (const k of page) {
            if (!k || kDate(k.deletedAt)) continue;
            const hay = [k.recName, k.name, k.firstName, k.shortName, k.email].map((v) => String(v || "").toLowerCase()).join(" ");
            if (hay.includes(q)) treffer.push({
              id: k.id, recName: k.recName, shortName: k.shortName || null, email: k.email || null,
              phone: k.phone || null, mobilePhone: k.mobilePhone || null, fax: k.fax || null,
              kind: k.kind ?? null, contactType: k.contactType?.name || null, subType: k.subType?.name || null,
            });
          }
          if (page.length < 1000) break;
        }
        return json({ anzahl: treffer.length, treffer: treffer.slice(0, 50) }, 200, origin);
      } catch (e) {
        return json({ error: e.message }, 502, origin);
      }
    }

    if (url.pathname === "/api/kilanka-check" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
        return json({ error: "Nur für die Geschäftsführung" }, 403, origin);
      }
      const modelle = [
        "users", "clients", "rosters", "contacts", "users/absences",
        "clients/reports", "clients/absences", "clients/timeSheets",
        "rosters/timeSheets", "rosters/accounts", "driverslog/tours",
        "accounting/invoices", "accounting/services", "accounting/invoiceSets",
      ];
      const ergebnis = [];
      for (const m of modelle) {
        try {
          const r = await kilankaPost(env, m, { id: 1, $limit: 1 });
          ergebnis.push({ modell: m, status: "ok", datensaetze: Array.isArray(r) ? r.length : 0 });
        } catch (e) {
          ergebnis.push({ modell: m, status: "fehler", meldung: e.message });
        }
      }
      return json({ stand: new Date().toISOString(), ergebnis }, 200, origin);
    }

    // ── Fuhrpark: aktuelle km-Stände aus dem Kilanka-Fahrtenbuch (GF) ──
    if (url.pathname === "/api/fuhrpark/km-staende" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
        return json({ error: "Der Fuhrpark ist der Geschäftsführung vorbehalten" }, 403, origin);
      }
      { const gate = await appZugriff(request, caller, ["PNW-App-Fuhrpark"], "/api/fuhrpark/km-staende"); if (!gate.ok) return json({ error: gate.error }, gate.status, origin); }
      try {
        return json(await buildFuhrparkKm(env, url.searchParams.get("neu") === "1"), 200, origin);
      } catch (e) {
        return json({ error: "km-Stände aus Kilanka nicht ladbar: " + e.message }, 502, origin);
      }
    }

    // ── Nordstern Haus: Home Assistant über Workers VPC ─────────────
    if (url.pathname === "/api/nordstern" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "nordstern", origin); if (gate) return gate; }
      try {
        return json(await buildNordstern(env, url.searchParams.get("neu") === "1"), 200, origin);
      } catch (e) {
        return json({ error: e.message }, e.status || 502, origin);
      }
    }
    if (url.pathname === "/api/nordstern/verlauf" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "nordstern", origin); if (gate) return gate; }
      try {
        const std = Math.min(168, Math.max(1, Number(url.searchParams.get("stunden")) || 48));
        return json(await nordsternVerlauf(env, url.searchParams.get("id") || "", std), 200, origin);
      } catch (e) {
        return json({ error: e.message }, e.status || 502, origin);
      }
    }
    // Protokoll der Temperaturänderungen – nur Markus Peltz
    if (url.pathname === "/api/nordstern/protokoll" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!istZugriffImmer(caller)) return json({ error: "Nur für die Geschäftsführung" }, 403, origin);
      const eintraege = [];
      let cursor;
      do {
        const l = await env.PNW_DATEN.list({ prefix: "nordstern:protokoll:", cursor });
        for (const k of l.keys) { const v = await env.PNW_DATEN.get(k.name, "json"); if (v) eintraege.push(v); }
        cursor = l.list_complete ? null : l.cursor;
      } while (cursor && eintraege.length < 1000);
      eintraege.sort((x, y) => String(y.am).localeCompare(String(x.am)));
      return json({ anzahl: eintraege.length, eintraege }, 200, origin);
    }
    if (url.pathname === "/api/nordstern/aktion" && request.method === "POST") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "nordstern", origin); if (gate) return gate; }
      try {
        const body = await request.json().catch(() => ({}));
        const r = await nordsternAktion(env, body, caller, auth.name);
        return json(r.ok ? { ok: true } : { error: r.error }, r.ok ? 200 : r.status, origin);
      } catch (e) {
        return json({ error: e.message }, e.status || 502, origin);
      }
    }

    // ── Berichtsablage über App-Berechtigung (Phase 2) ────────────────
    if (url.pathname === "/api/bericht-datei" && (request.method === "GET" || request.method === "POST")) {
      return berichtDatei(request, env, url, origin);
    }

    if (url.pathname === "/api/health") {
      return json({ ok: true, version: WORKER_VERSION, ts: new Date().toISOString() }, 200, origin);
    }

    // ── OP-Abgleich: Rechnungsliste mit Zahlstatus (nur GF) ──────────
    // Liefert alle nicht gelöschten Rechnungen inkl. Saldo/Zahlungen für
    // den Bank-Abgleich in op-abgleich-beta.html. Bankdaten selbst bleiben
    // im Browser — hier fließt nur Kilanka → Client.
    if (url.pathname === "/api/op-liste" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
        return json({ error: "Der OP-Abgleich ist der Geschäftsführung vorbehalten" }, 403, origin);
      }
      { const gate = await appZugriff(request, caller, ["PNW-App-OPAbgleich"], "/api/op-liste"); if (!gate.ok) return json({ error: gate.error }, gate.status, origin); }
      const unwrap = (v) => (v && typeof v === "object" ? (v.$date ?? v.$datetime ?? v.$decimal ?? null) : v);
      try {
        const graph = {
          number: 1, date: 1, dueDate: 1, deletedAt: 1,
          stateType: { name: 1 },
          client: { recName: 1 },
          recipient: { id: 1, recName: 1 },
          recipientName: 1,
          recipientResponsible: { id: 1, recName: 1 },
          fileReference: 1,
          invoiceSet: { id: 1 },
          totalWithTax: 1, depositsTotal: 1, balance: 1, paid: 1,
          $limit: 500,
        };
        // Mailadressen je Kontakt-ID (Adressbuch) für den Zahlungsstatus-Versand in der App
        let kontaktMails = new Map();
        try { const km = await fetchAmtKurznamen(env); if (km && km.mails) kontaktMails = km.mails; } catch (_) {}
        const alle = [];
        for (let offset = 0; offset < 30000; offset += 500) {
          const batch = await kilankaPost(env, "accounting/invoices", { ...graph, $offset: offset });
          const arr = Array.isArray(batch) ? batch : [];
          alle.push(...arr);
          if (arr.length < 500) break;
        }
        // Ansprechpartner/Aktenzeichen nachtragen (Vorgabe 21.11.2026): Steht beides bei
        // Rechnungsstellung noch nicht im Rechnungssatz, fehlt es auf der Rechnung. Ist es
        // inzwischen im Rechnungssatz nachgepflegt, kommt es von dort.
        const satzInfo = new Map(); // invoiceSet-ID -> { ap: Kontakt-ID, az }
        const kontaktNamen = new Map(); // Kontakt-ID -> "Nachname, Vorname"
        try {
          const braucht = alle.some((i) => !i.recipientResponsible || !i.fileReference);
          if (braucht) {
            for (let offset = 0; offset < 20000; offset += 1000) {
              const page = await kilankaPost(env, "accounting/invoiceSets", {
                id: 1, fileReference: 1, recipientResponsible: { id: 1 }, $limit: 1000, $offset: offset,
              });
              const arr = Array.isArray(page) ? page : [];
              for (const st of arr) {
                satzInfo.set(String(st.id), {
                  ap: st.recipientResponsible?.id != null ? String(st.recipientResponsible.id) : null,
                  az: String(st.fileReference || "").trim() || null,
                });
              }
              if (arr.length < 1000) break;
            }
            for (let offset = 0; offset < 20000; offset += 1000) {
              const page = await kilankaPost(env, "contacts", { id: 1, recName: 1, $limit: 1000, $offset: offset });
              const arr = Array.isArray(page) ? page : [];
              for (const k of arr) if (k?.recName) kontaktNamen.set(String(k.id), String(k.recName));
              if (arr.length < 1000) break;
            }
          }
        } catch (e) {
          // Nachtragen ist Komfort: bei Fehler mit den Rechnungsdaten weiterarbeiten
          console.warn("OP-Liste: Rechnungssätze/Kontakte nicht abrufbar:", e.message);
        }
        const rechnungen = [];
        for (const inv of alle) {
          if (unwrap(inv.deletedAt)) continue;
          // Altbestand nicht mitliefern: Rechnungen vor dem Stichtag (Einzelunternehmen,
          // in der Kilanka-GUI nicht als offen geführt, div. Nummernformate wie
          // RE2023/12/00003).
          const invDatum = String(unwrap(inv.date) || "").slice(0, 10);
          if (!invDatum || invDatum < OP_STICHTAG) continue;
          // Archivierte Klienten (Vorgabe 21.11.2026): keine eigene Hinweisliste mehr,
          // sondern ganz normal beim jeweiligen Rechnungsempfänger — aber nur mit offenem
          // Saldo (bezahlte Altfälle bleiben wie in der Kilanka-GUI draußen).
          const istArchiviert = String(inv.client?.recName || "").startsWith("[archiviert]");
          if (istArchiviert) {
            const saldo = Number(unwrap(inv.balance)) || 0;
            if (!(saldo > 0.005) || inv.stateType?.name === "Storniert") continue;
          }
          rechnungen.push({
            nummer: inv.number,
            datum: String(unwrap(inv.date) || "").slice(0, 10),
            faellig: String(unwrap(inv.dueDate) || "").slice(0, 10),
            status: inv.stateType?.name || null,
            klient: inv.client?.recName ? String(inv.client.recName).replace(/^\[archiviert\]\s*/i, "") : null,
            archiviert: istArchiviert,
            empfaenger: inv.recipient?.recName || inv.recipientName || null,
            empfaengerId: inv.recipient?.id != null ? String(inv.recipient.id) : null,
            empfaengerMail: (inv.recipient?.id != null && kontaktMails.get(String(inv.recipient.id))) || null,
            ...(() => {
              const satz = satzInfo.get(String(inv.invoiceSet?.id ?? "")) || {};
              const apId = inv.recipientResponsible?.id != null ? String(inv.recipientResponsible.id) : satz.ap;
              const apName = inv.recipientResponsible?.recName || (satz.ap && kontaktNamen.get(satz.ap)) || null;
              const az = inv.fileReference || satz.az || null;
              return {
                ansprechpartner: apName,
                ansprechpartnerMail: (apId && kontaktMails.get(apId)) || null,
                aktenzeichen: az,
                // true = nicht auf der Rechnung, aus dem aktuellen Rechnungssatz ergänzt
                nachgetragen: (!inv.recipientResponsible && !!apName) || (!inv.fileReference && !!az),
              };
            })(),
            summe: Number(unwrap(inv.totalWithTax)) || 0,
            gezahlt: Number(unwrap(inv.depositsTotal)) || 0,
            saldo: Number(unwrap(inv.balance)) || 0,
            bezahlt: !!inv.paid,
          });
        }
        return json({ ok: true, stand: new Date().toISOString(), anzahl: rechnungen.length, rechnungen, hinweise: [] }, 200, origin);
      } catch (e) {
        return json({ error: `Kilanka-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/meine-klienten" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      if (!auth.upn.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      // Kein Gruppen-Gate: Berichtsgenerator und Formulare rufen den Endpunkt mit einem API-Token (ohne Graph-Token) auf;
      // der Endpunkt liefert ohnehin nur die eigenen Klienten des Aufrufers (Need-to-know).
      try {
        const now = new Date();
        // Manuelles Neuladen: Cache verwerfen, aber höchstens einmal pro Minute
        // (Kilanka-Rate-Limit; ein Vollabruf besteht aus mehreren Seiten)
        if (url.searchParams.get("refresh") === "1" && Date.now() - clientCache.fetchedAt > 60 * 1000) {
          clientCache = { data: null, fetchedAt: 0 };
        }
        const [all, qualiMap, amtKurz] = await Promise.all([
          fetchKilankaClients(env),
          fetchQualiMap(env, now),
          fetchAmtKurznamen(env),
        ]);
        const apMap = ansprechpartnerJeAmt(all, amtKurz && amtKurz.mails, amtKurz && amtKurz.anreden);
        const klienten = clientsForUser(all, auth.upn, now, qualiMap, apMap, amtKurz);
        // Alle Ansprechpartner aller Jugendämter mit Mailadresse — unabhängig von der eigenen Klientenzuordnung,
        // damit auch eine prüfende Teamleitung die ASD-Adresse für den Versand bekommt
        const amtName = new Map();
        for (const c of all) for (const a of (c.actions || [])) { const d = a.department; if (d && d.id != null && !amtName.has(String(d.id))) amtName.set(String(d.id), d.shortName || (amtKurz && amtKurz.get(String(d.id))) || d.name || ""); }
        const ansprechpartner = [];
        for (const [amtId, obj] of apMap.mails) for (const [name, mail] of Object.entries(obj)) ansprechpartner.push({ amt: amtName.get(amtId) || "", name, mail: mail || "", anrede: (apMap.anreden.get(amtId) || {})[name] || "" });
        // Alle vergebenen Qualifikationen als Auswahlliste (ohne "NICHT verwenden"-Alteintraege)
        const qualifikationen = [...new Set(Object.values(qualiMap))]
          .filter((q) => !/^\s*nicht\s/i.test(q))
          .sort((a, b) => a.localeCompare(b, "de"));
        return json(
          {
            nutzer: auth.upn,
            stand: new Date(clientCache.fetchedAt).toISOString(),
            anzahl: klienten.length,
            qualifikationen,
            aemter: aemterListe(all, amtKurz),
            ansprechpartner,
            klienten,
          },
          200, origin
        );
      } catch (e) {
        return json({ error: `Kilanka-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/manager-cockpit" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      { const gate = await endpunktGate(request, caller, "manager-cockpit", origin); if (gate) return gate; }
      try {
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        // GF-Vorschau: ?als=<upn> zeigt der GF exakt die Sicht einer Teamleitung
        // (Rolle, Zeilen, Zielerreichung) — für alle anderen wirkungslos.
        const alsParam = (url.searchParams.get("als") || "").trim().toLowerCase();
        const vorschau = istGf && alsParam && alsParam !== caller && alsParam.endsWith(`@${MAIL_DOMAIN}`);
        const dr = istGf ? { reports: [], fehler: null } : await fetchDirectReports(request.headers.get("X-Graph-Token"));
        const reports = dr.reports;
        const rolle = istGf ? (vorschau ? "tl" : "gf") : reports.length ? "tl" : "fk";
        if (rolle === "fk") {
          const ausfall = graphAusfall(dr, origin);
          if (ausfall) return ausfall;
          return json({ error: "Manager-Cockpit ist Teamleitungen und GF vorbehalten" }, 403, origin);
        }
        const mgrMap = await fetchManagerMap(request.headers.get("X-Graph-Token"));
        let liste;
        if (vorschau) {
          // Team der simulierten Leitung über die Manager-Map aufbauen
          const alle = await alleAktivenMitarbeiter(env);
          const kopf = alle.find((m) => (m.upn || "").toLowerCase() === alsParam) || { upn: alsParam, name: alsParam };
          liste = [kopf];
          for (const m of alle) {
            const mu = (m.upn || "").toLowerCase();
            if (mu !== alsParam && ((mgrMap.get(m.upn)?.upn) || "").toLowerCase() === alsParam) liste.push(m);
          }
        } else if (istGf) {
          liste = await alleAktivenMitarbeiter(env);
        } else {
          const seen = new Set([caller]);
          liste = [{ upn: caller, name: auth.name || caller }];
          for (const r of reports) if (!seen.has(r.upn)) { seen.add(r.upn); liste.push(r); }
        }
        // Stichtag (?stichtag=YYYY-MM-DD): kompletter Rechenkern arbeitet
        // datumsbezogen → historische Quartals-Momentaufnahme. 12:00 UTC
        // vermeidet Zeitzonen-Kanten. Nachweise (UDFs) sind immer aktueller Stand.
        let now = new Date();
        const stichtagParam = url.searchParams.get("stichtag");
        if (stichtagParam && /^\d{4}-\d{2}-\d{2}$/.test(stichtagParam)) {
          const st = new Date(stichtagParam + "T12:00:00Z");
          if (!isNaN(st) && st.getUTCFullYear() >= 2024 && st <= new Date()) now = st;
        }
        let dpMap = null;
        try { dpMap = await dienstplanMap(env, now); } catch (e) { console.warn("Dienstplan optional —", e.message); }
        const rows = [];
        for (const m of liste) {
          const d = await buildCockpit(env, m.upn, now); // Kilanka-Caches → nur 1. Person kostet Netz
          // Vertretung ist erst ab einer Woche Abwesenheit (≥ 5 Werktage) nötig —
          // kürzere Abwesenheiten werden nur angezeigt, ohne Vertretungs-Analyse.
          const abwesenheiten = (d.abwesenheiten || []).map((x) => ({ ...x, wochenlang: x.wochenlang ?? (werktage(x.von, x.bis) >= 5) }));
          const lange = abwesenheiten.filter((x) => x.wochenlang);
          let vertretungsFaelle = null;
          if (lange.length && d.person.kilankaId) {
            const von = new Date(lange[0].von + "T00:00:00Z");
            const bis = new Date(lange.map((x) => x.bis).sort().pop() + "T23:59:59Z");
            try { vertretungsFaelle = await vertretungsLage(env, d.person.kilankaId, von, bis); } catch (e) { console.warn("Vertretungslage nicht ermittelbar —", e.message); }
          }
          rows.push({
            upn: m.upn,
            abwesenheiten,
            vertretungsFaelle,
            dienstplan: (dpMap && d.person.kilankaId && dpMap.get(d.person.kilankaId)) || null,
            leitung: mgrMap.get(m.upn) || null,
            name: d.person.name || m.name || m.upn,
            team: d.person.team,
            wochenstunden: d.person.wochenstundenVertrag,
            klienten: d.klienten,
            fls: d.fls,
            urlaub: d.urlaub,
            krankheit: d.krankheit,
            nachweise: d.nachweise,
            erhoehung: d.erhoehung, // Endpunkt ist TL/GF-exklusiv
          });
        }
        let amtFaelle = [];
        try { amtFaelle = await alleHbFaelle(env, now); } catch (e) { console.warn("Ziel-Basis optional —", e.message); }
        return json({ rolle, vorschauAls: vorschau ? alsParam : null, stand: new Date().toISOString(), stichtag: stichtagParam || null, rows, amtFaelle }, 200, origin);
      } catch (e) {
        return json({ error: `Manager-Cockpit fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/jugendamt-cockpit" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      { const gate = await endpunktGate(request, caller, "jugendamt-cockpit", origin); if (gate) return gate; }
      try {
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        const dr = istGf ? { reports: [], fehler: null } : await fetchDirectReports(request.headers.get("X-Graph-Token"));
        const reports = dr.reports;
        const rolle = istGf ? "gf" : reports.length ? "tl" : "fk";
        if (rolle === "fk") {
          const ausfall = graphAusfall(dr, origin);
          if (ausfall) return ausfall;
          return json({ error: "Jugendamt-Cockpit ist Teamleitungen und GF vorbehalten" }, 403, origin);
        }
        const now = new Date();
        const [clients, amtKurz] = await Promise.all([
          fetchKilankaClients(env),
          fetchAmtKurznamen(env),
        ]);
        const rows = jugendamtFaelle(clients, now, amtKurz);
        return json(
          { rolle, zeitraumVon: JA_ZEITRAUM_VON, stand: new Date(clientCache.fetchedAt).toISOString(), anzahl: rows.length, rows },
          200, origin
        );
      } catch (e) {
        return json({ error: `Jugendamt-Cockpit fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/mitarbeiter-cockpit" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      if (!auth.upn.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      try {
        const caller = (auth.upn || "").trim().toLowerCase();
      { const gate = await endpunktGate(request, caller, "mitarbeiter-cockpit", origin); if (gate) return gate; }
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        const dr = istGf ? { reports: [], fehler: null } : await fetchDirectReports(request.headers.get("X-Graph-Token"));
        // Hier ist "fk" ein regulaerer Zustand (eigene Daten). Nur bei echtem
        // Graph-Ausfall abbrechen, damit eine TL nicht stillschweigend auf die
        // Einzelsicht zurueckfaellt.
        const ausfallDr = graphAusfall(dr, origin);
        if (ausfallDr) return ausfallDr;
        const reports = dr.reports;
        const rolle = istGf ? "gf" : reports.length ? "tl" : "fk";

        // Sichtbare Mitarbeiter für das Dropdown
        let sichtbar;
        if (istGf) {
          sichtbar = await alleAktivenMitarbeiter(env);
          if (!sichtbar.some((m) => m.upn === caller)) {
            sichtbar.unshift({ upn: caller, name: auth.name || caller });
          }
        } else {
          const seen = new Set([caller]);
          sichtbar = [{ upn: caller, name: auth.name || caller }];
          for (const r of reports) {
            if (seen.has(r.upn)) continue;
            seen.add(r.upn);
            sichtbar.push(r);
          }
        }

        // Ziel: eigener Account oder berechtigte Fremd-Sicht
        const target = (url.searchParams.get("mitarbeiter") || "").toLowerCase() || caller;
        const erlaubt = target === caller || istGf || reports.some((r) => r.upn === target);
        if (!erlaubt) {
          return json({ error: "Keine Berechtigung für diese Mitarbeiter-Sicht" }, 403, origin);
        }

        const data = await buildCockpit(env, target, new Date());
        if (rolle === "fk") delete data.erhoehung; // Gehaltsdaten nur für TL/GF
        data.sicht = {
          rolle,
          mitarbeiter: sichtbar,
          debug: { caller, istGf, reports: reports.length, anzahlSichtbar: sichtbar.length },
        };
        return json(data, 200, origin);
      } catch (e) {
        return json({ error: `Cockpit-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/og-kennzahlen" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      if (!auth.upn.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      try {
        // Personalgespräch: nur die eigene Sicht oder die Geschäftsführung — bewusst KEINE Teamleitungs-Sicht
        const caller = (auth.upn || "").trim().toLowerCase();
      { const gate = await endpunktGate(request, caller, "og-kennzahlen", origin); if (gate) return gate; }
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        const target = (url.searchParams.get("mitarbeiter") || "").toLowerCase() || caller;
        if (target !== caller && !istGf) {
          return json({ error: "Keine Berechtigung für diese Mitarbeiter-Sicht" }, 403, origin);
        }
        return json(await buildOgKennzahlen(env, target, new Date()), 200, origin);
      } catch (e) {
        return json({ error: `Kennzahlen-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/relution/geraete" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      // Mobilfunk-Daten (Zuordnung Gerät ↔ Person) sind GF-exklusiv
      if (!GF_UPNS.some((g) => g.trim().toLowerCase() === caller)) {
        return json({ error: "Relution-Daten sind der Geschäftsführung vorbehalten" }, 403, origin);
      }
      { const gate = await appZugriff(request, caller, ["PNW-App-Mobilfunk"], "/api/relution/geraete"); if (!gate.ok) return json({ error: gate.error }, gate.status, origin); }
      if (!env.RELUTION_TOKEN) {
        return json({ error: "RELUTION_TOKEN ist nicht konfiguriert (Cloudflare → Settings → Variables and Secrets, Typ Secret)" }, 503, origin);
      }
      try {
        const geraete = await fetchRelutionGeraete(env);
        return json({ stand: new Date(relutionCache.fetchedAt).toISOString(), anzahl: geraete.length, geraete }, 200, origin);
      } catch (e) {
        return json({ error: `Relution-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/scorecard" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) {
        return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      }
      { const gate = await endpunktGate(request, caller, "scorecard", origin); if (gate) return gate; }
      try {
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        let liste, rolle;
        if (istGf) {
          liste = await alleAktivenMitarbeiter(env);
          rolle = "gf";
        } else {
          const dr = await fetchDirectReports(request.headers.get("X-Graph-Token"));
          const ausfall = graphAusfall(dr, origin);
          if (ausfall) return ausfall;
          if (!dr.reports.length) {
            return json({ error: "Die Business Scorecard ist Teamleitungen und der Geschäftsführung vorbehalten" }, 403, origin);
          }
          const seen = new Set([caller]);
          liste = [{ upn: caller, name: auth.name || caller }];
          for (const r of dr.reports) if (!seen.has(r.upn)) { seen.add(r.upn); liste.push(r); }
          rolle = "tl";
        }

        const monatParam = url.searchParams.get("monat");
        const heute = new Date();
        const monat = /^\d{4}-\d{2}$/.test(monatParam || "") ? monatParam : heute.toISOString().slice(0, 7);
        const [jy, jm] = monat.split("-").map(Number);
        const istAktuellerMonat = jy === heute.getUTCFullYear() && jm === heute.getUTCMonth() + 1;
        // Für einen abgeschlossenen Berichtsmonat: Stand zum 1. des Folgemonats
        // (damit buildCockpits FLS-„Vormonat" genau den Berichtsmonat trifft
        // und der Klientenstand den Monatsabschluss zeigt). Für den laufenden
        // Monat: Stand von heute.
        const bezugsDatum = istAktuellerMonat ? heute : new Date(Date.UTC(jy, jm, 1));
        const { start: mStart, ende: mEndeRoh } = monatsGrenzen(monat);
        const mEnde = mEndeRoh < heute ? mEndeRoh : heute;
        const qAnfang = quartalsanfang(bezugsDatum);

        const abs = await fetchCockpitAbsences(env);

        const zeilen = [];
        const hinweise = [];
        for (const m of liste) {
          let d;
          try { d = await buildCockpit(env, m.upn, bezugsDatum); }
          catch (e) { hinweise.push(`${m.name || m.upn}: ${e.message}`); continue; }
          if (!d.personVerfuegbar) continue; // kein Kilanka-Mitarbeiter zu diesem Konto (z. B. Verwaltung)
          let akq = { zugaenge: 0, abgaenge: 0 };
          try {
            const damals = await buildCockpit(env, m.upn, qAnfang);
            const jetztIds = new Set(d.klienten.hbIds);
            const damalsIds = new Set(damals.klienten.hbIds);
            akq = {
              zugaenge: [...jetztIds].filter((id) => !damalsIds.has(id)).length,
              abgaenge: [...damalsIds].filter((id) => !jetztIds.has(id)).length,
            };
          } catch (e) { /* Fallentwicklung optional — Zeile bleibt bei 0/0 */ }
          zeilen.push({ upn: m.upn, d, akq });
        }

        const gruppen = new Map(); // Kilanka-Team (orgUnit) → Zeilen
        for (const z of zeilen) {
          const team = z.d.person.team || "Ohne Team-Zuordnung";
          if (!gruppen.has(team)) gruppen.set(team, []);
          gruppen.get(team).push(z);
        }

        const jahresArbeitstage = arbeitstageBayern(new Date(Date.UTC(bezugsDatum.getUTCFullYear(), 0, 1)), bezugsDatum);
        const monatsArbeitstage = arbeitstageBayern(mStart, mEnde);

        const teams = [...gruppen.entries()].map(([name, mitglieder]) => {
          let vzae = 0, faelle = 0, istSumme = 0, sollSumme = 0, krankMonatTage = 0, krankYtdTage = 0, zug = 0, abg = 0;
          const maZeilen = [];
          for (const { d, akq } of mitglieder) {
            const v = d.person.wochenstundenVertrag ? d.person.wochenstundenVertrag / BETRIEBLICHE_VOLLZEIT : 0;
            vzae += v;
            faelle += d.klienten.hb;
            zug += akq.zugaenge; abg += akq.abgaenge;
            let flsQuotePerson = null;
            if (d.fls.istMonatsstunden != null && d.fls.nettoArbeitstage && d.person.wochenstundenVertrag) {
              const soll = d.fls.nettoArbeitstage * (d.person.wochenstundenVertrag / 5);
              if (soll > 0) { istSumme += d.fls.istMonatsstunden; sollSumme += soll; flsQuotePerson = Math.round((d.fls.istMonatsstunden / soll) * 1000) / 10; }
            }
            let krankMonatPerson = null;
            if (d.person.kilankaId) {
              krankMonatPerson = Math.round(krankTageImMonat(abs.data, d.person.kilankaId, mStart, mEnde) * 2) / 2;
              krankMonatTage += krankMonatPerson;
            }
            krankYtdTage += d.krankheit?.tage || 0;
            maZeilen.push({ name: d.person.name, vzae: Math.round(v * 100) / 100, faelle: d.klienten.hb, flsQuote: flsQuotePerson, krankTageMonat: krankMonatPerson });
          }
          return {
            name, tl: null, // Teamleitungs-Zuordnung folgt (kein verlässliches Kilanka-Feld bislang)
            vzae: Math.round(vzae * 100) / 100,
            faelle,
            flsQuote: sollSumme > 0 ? Math.round((istSumme / sollSumme) * 1000) / 10 : null,
            flsVormonat: null, // folgt in einer nächsten Version
            krankQuoteMonat: (vzae > 0 && monatsArbeitstage > 0) ? Math.round((krankMonatTage / (monatsArbeitstage * vzae)) * 1000) / 10 : null,
            krankQuoteYtd: (vzae > 0 && jahresArbeitstage > 0) ? Math.round((krankYtdTage / (jahresArbeitstage * vzae)) * 1000) / 10 : null,
            akquiseQuartal: { zugaenge: zug, abgaenge: abg },
            mitarbeiter: maZeilen.sort((a, b) => a.name.localeCompare(b.name, "de")),
          };
        }).sort((a, b) => a.name.localeCompare(b.name, "de"));

        const finanzen = rolle === "gf" ? await buildScorecardFinanzen(env, monat) : null;

        return json({
          monat, stand: new Date().toISOString(), stichtag: bezugsDatum.toISOString(), rolle,
          finanzen, teams,
          fallbestandVerlauf: [],
          akquiseSeit: qAnfang.toISOString(),
          hinweise: [
            "FLS-Δ zum Vormonat und der monatliche Fallbestandsverlauf sind in dieser Version noch nicht befüllt.",
            "Mahnstufe ist über die Fälligkeit angenähert (>30 Tage überfällig = Stufe ≥ 2), nicht aus einem verifizierten Kilanka-Mahnwesen-Feld.",
            ...hinweise,
          ],
        }, 200, origin);
      } catch (e) {
        return json({ error: `Scorecard-Abruf fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    // ── Zweimonatliche Rückmeldung ─────────────────────────────────
    if (url.pathname === "/api/rueckmeldung/liste" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "rueckmeldung", origin); if (gate) return gate; }
      const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
      if (!istGf) return json({ error: "Die Übersicht aller Teams ist der Geschäftsführung vorbehalten" }, 403, origin);
      try {
        const heute = new Date();
        const tls = await rmTeamleitungen(request, env);
        // die letzten vier Zeiträume
        const zeitraeume = [];
        let z = rmAktuellerZeitraum(heute);
        for (let i = 0; i < 4; i++) { zeitraeume.push(z); const [y, m] = z.split("-").map(Number); const pm = m - 2; z = pm < 1 ? `${y - 1}-${String(pm + 12).padStart(2, "0")}` : `${y}-${String(pm).padStart(2, "0")}`; }
        const rows = [];
        for (const tl of tls) {
          const stand = {};
          for (const zr of zeitraeume) {
            const g = await rmLesen(env, tl.upn, zr);
            stand[zr] = g ? { status: g.status || "entwurf", geaendert: g.geaendert || null, abgegeben: g.abgegeben || null } : null;
          }
          rows.push({ ...tl, stand });
        }
        return json({ zeitraeume, aktuell: zeitraeume[0], teamleitungen: rows, stand: heute.toISOString() }, 200, origin);
      } catch (e) {
        return json({ error: `Übersicht fehlgeschlagen: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/rueckmeldung" && request.method === "GET") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "rueckmeldung", origin); if (gate) return gate; }
      try {
        const heute = new Date();
        const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
        const alsParam = (url.searchParams.get("als") || "").trim().toLowerCase();
        let zeitraum = (url.searchParams.get("zeitraum") || "").trim();
        if (!RM_ZEITRAUM_RE.test(zeitraum)) zeitraum = rmAktuellerZeitraum(heute);
        const info = rmZeitraumInfo(zeitraum);
        if (info.start > heute) return json({ error: "Dieser Zeitraum hat noch nicht begonnen" }, 400, origin);

        const team = await rmTeamErmitteln(request, env, caller, istGf, alsParam && alsParam !== caller ? alsParam : "");
        if (team.fehler) return json({ error: "Berechtigung derzeit nicht prüfbar — Microsoft Graph antwortet nicht. Bitte in einer Minute erneut versuchen.", detail: team.fehler }, 503, origin);
        if (team.keineLeitung) return json({ error: "Die Rückmeldung ist Teamleitungen und der Geschäftsführung vorbehalten" }, 403, origin);
        if (istGf && !alsParam) {
          // GF ohne Teamwahl: nur die Liste der Teamleitungen liefern
          return json({ rolle: "gf", zeitraum, info: { monate: info.monate, vorperiode: info.vorperiode }, teamleitungen: await rmTeamleitungen(request, env), stand: heute.toISOString() }, 200, origin);
        }

        const abs = await fetchCockpitAbsences(env);
        const [aktuell, vorher] = await Promise.all([
          rmTeamKennzahlen(env, team.liste, info, abs, heute),
          rmTeamKennzahlen(env, team.liste, rmZeitraumInfo(info.vorperiode), abs, heute),
        ]);
        const teamUpns = new Set(team.liste.map((m) => m.upn));
        const auslaufend = await rmAuslaufendeHilfen(env, teamUpns, heute);
        const gespeichert = await rmLesen(env, team.tl, zeitraum);
        const vorherige = await rmLesen(env, team.tl, info.vorperiode);
        const tlName = team.tlName || aktuell.personen.find((p) => p.upn === team.tl)?.name || (auth.upn === team.tl ? auth.name : null) || team.tl;
        return json({
          rolle: team.rolle, zeitraum, vorperiode: info.vorperiode, monate: info.monate,
          abgabeBis: isoDate(rmAbgabefrist(info.ende)),
          team: { tl: team.tl, tlName, mitglieder: team.liste.length },
          kennzahlen: { aktuell, vorperiode: vorher },
          auslaufend,
          gespeichert,
          ziele: gespeichert?.daten?.ziele || vorherige?.daten?.ziele || null,
          stand: heute.toISOString(),
        }, 200, origin);
      } catch (e) {
        return json({ error: `Rückmeldung konnte nicht aufgebaut werden: ${e.message}` }, 502, origin);
      }
    }

    if (url.pathname === "/api/rueckmeldung" && request.method === "POST") {
      const auth = await validateEntraToken(request.headers.get("Authorization"));
      if (!auth.ok) return json({ error: auth.error }, 401, origin);
      const caller = (auth.upn || "").trim().toLowerCase();
      if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
      { const gate = await endpunktGate(request, caller, "rueckmeldung", origin); if (gate) return gate; }
      if (!env.PNW_DATEN) return json({ error: "KV-Speicher PNW_DATEN ist nicht gebunden" }, 500, origin);
      let body;
      try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
      const zeitraum = String(body?.zeitraum || "");
      if (!RM_ZEITRAUM_RE.test(zeitraum)) return json({ error: "Ungültiger Zeitraum" }, 400, origin);
      const istGf = GF_UPNS.some((g) => g.trim().toLowerCase() === caller);
      const tl = String(body?.team || caller).trim().toLowerCase();
      if (tl !== caller && !istGf) return json({ error: "Nur die eigene Rückmeldung darf gespeichert werden" }, 403, origin);
      const status = ["entwurf", "abgegeben"].includes(body?.status) ? body.status : "entwurf";
      const daten = body?.daten && typeof body.daten === "object" ? body.daten : {};
      if (JSON.stringify(daten).length > 60000) return json({ error: "Rückmeldung zu umfangreich (max. 60 kB)" }, 413, origin);
      try {
        const key = `rueckmeldung:${tl}:${zeitraum}`;
        const alt = (await env.PNW_DATEN.get(key, "json")) || {};
        if (alt.status === "abgegeben" && status !== "abgegeben" && !istGf) {
          return json({ error: "Diese Rückmeldung ist bereits abgegeben und kann nur von der Geschäftsführung wieder geöffnet werden" }, 409, origin);
        }
        const jetzt = new Date().toISOString();
        const neu = {
          team: tl, zeitraum, status, daten,
          angelegt: alt.angelegt || jetzt, geaendert: jetzt, geaendertVon: caller,
          abgegeben: status === "abgegeben" ? (alt.status === "abgegeben" ? alt.abgegeben : jetzt) : null,
          abgegebenVon: status === "abgegeben" ? (alt.abgegebenVon || caller) : null,
        };
        await env.PNW_DATEN.put(key, JSON.stringify(neu));
        return json({ ok: true, gespeichert: neu }, 200, origin);
      } catch (e) {
        return json({ error: `Speichern fehlgeschlagen: ${e.message}` }, 500, origin);
      }
    }

    // ── Lernapp Soziale Arbeit ─────────────────────────────────────
    if (url.pathname.startsWith("/api/lernapp/")) {
      const { caller, antwort } = await lernappAuth(request, origin);
      if (antwort) return antwort;
      const pfad = url.pathname.slice("/api/lernapp/".length);
      const get = request.method === "GET", post = request.method === "POST";
      const kiBereit = !!env.ANTHROPIC_API_KEY;

      // Dateiinhalt aus dem Quell-Laufwerk — läuft mit dem Graph-Token des Aufrufers,
      // der Worker gibt also nichts frei, was das Konto nicht ohnehin lesen darf.
      if (pfad === "inhalt" && get) {
        const item = url.searchParams.get("item") || "";
        if (!LERNAPP_ITEM_RE.test(item)) return json({ error: "Ungültige Datei-Kennung" }, 400, origin);
        const graphToken = request.headers.get("X-Graph-Token");
        if (!graphToken) return json({ error: "Graph-Token fehlt" }, 401, origin);
        const alsPdf = url.searchParams.get("pdf") === "1";
        try {
          const r = await fetch(
            `https://graph.microsoft.com/v1.0/drives/${LERNAPP_DRIVE}/items/${item}/content${alsPdf ? "?format=pdf" : ""}`,
            { headers: { Authorization: `Bearer ${graphToken}` } }
          );
          if (!r.ok) {
            const hinweis = r.status === 404 ? "Datei nicht gefunden oder nicht freigegeben"
              : r.status === 406 || r.status === 415 ? "Dieses Format lässt sich nicht in PDF umwandeln"
              : `Microsoft Graph meldet HTTP ${r.status}`;
            return json({ error: hinweis }, r.status === 404 ? 404 : 502, origin);
          }
          return new Response(r.body, {
            status: 200,
            headers: {
              "Content-Type": r.headers.get("Content-Type") || "application/octet-stream",
              "Cache-Control": "private, no-store",
              ...corsHeaders(origin),
            },
          });
        } catch (e) {
          return json({ error: `Datei nicht abrufbar: ${e.message}` }, 502, origin);
        }
      }

      if (!env.PNW_DATEN) return json({ error: "KV-Speicher PNW_DATEN ist nicht gebunden" }, 500, origin);

      if (pfad === "quellen" && get) {
        try {
          const lauf = (await env.PNW_DATEN.get("lernapp:lauf", "json")) || {};
          return json({ quellen: await lernappQuellen(env), kiBereit, lauf: { letzte: lauf.letzte || null, wocheTage: LERNAPP_WOCHE_TAGE }, stand: new Date().toISOString() }, 200, origin);
        } catch (e) {
          return json({ error: `Quellen nicht lesbar: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "karten" && get) {
        const ids = (url.searchParams.get("ids") || "").split(",").map((x) => x.trim()).filter((x) => LERNAPP_ID_RE.test(x)).slice(0, 25);
        if (!ids.length) return json({ error: "Keine gültigen Kennungen übergeben" }, 400, origin);
        try {
          const quellen = (await Promise.all(ids.map((id) => env.PNW_DATEN.get(`lernapp:q:${id}`, "json")))).filter(Boolean);
          return json({ quellen }, 200, origin);
        } catch (e) {
          return json({ error: `Karten nicht lesbar: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "quelle" && post) {
        if (Number(request.headers.get("Content-Length") || 0) > LERNAPP_MAX_QUELLE) return json({ error: "Quelle zu umfangreich" }, 413, origin);
        let body;
        try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
        const id = String(body?.id || "");
        if (!LERNAPP_ID_RE.test(id)) return json({ error: "Ungültige Quellen-Kennung" }, 400, origin);
        const meta = lernappMeta(body?.meta);
        const karten = (Array.isArray(body?.karten) ? body.karten : []).slice(0, 1500).map((k) => lernappKarte(k, true)).filter(Boolean);
        const jetzt = new Date().toISOString();
        const jobs = ((await env.PNW_DATEN.get(`lernapp:q:${id}`, "json")) || {}).jobs || [];
        const wert = JSON.stringify({ id, meta, karten, stand: jetzt, von: caller, jobs });
        if (wert.length > LERNAPP_MAX_QUELLE) return json({ error: "Quelle zu umfangreich (max. 1,5 MB)" }, 413, origin);
        try {
          await env.PNW_DATEN.put(`lernapp:q:${id}`, wert, { metadata: { ...lernappKvMeta(meta, karten.length, jetzt), w: jobs.length } });
          return json({ ok: true, id, karten: karten.length, stand: jetzt }, 200, origin);
        } catch (e) {
          return json({ error: `Speichern fehlgeschlagen: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "quelle/loeschen" && post) {
        let body;
        try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
        const id = String(body?.id || "");
        if (!LERNAPP_ID_RE.test(id)) return json({ error: "Ungültige Quellen-Kennung" }, 400, origin);
        try {
          const rec = await env.PNW_DATEN.get(`lernapp:q:${id}`, "json");
          for (const b of (rec?.jobs || [])) await env.PNW_DATEN.delete(`lernapp:job:${b}`);
          await env.PNW_DATEN.delete(`lernapp:q:${id}`);
          return json({ ok: true, id }, 200, origin);
        } catch (e) {
          return json({ error: `Löschen fehlgeschlagen: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "stand" && get) {
        try {
          return json({ stand: (await env.PNW_DATEN.get(`lernapp:stand:${caller}`, "json")) || null }, 200, origin);
        } catch (e) {
          return json({ error: `Lernstand nicht lesbar: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "stand" && post) {
        if (Number(request.headers.get("Content-Length") || 0) > LERNAPP_MAX_STAND) return json({ error: "Lernstand zu umfangreich" }, 413, origin);
        let body;
        try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
        const stand = body?.stand;
        if (!stand || typeof stand !== "object" || Array.isArray(stand) || typeof stand.karten !== "object") {
          return json({ error: "Ungültiger Lernstand" }, 400, origin);
        }
        const wert = JSON.stringify(stand);
        if (wert.length > LERNAPP_MAX_STAND) return json({ error: "Lernstand zu umfangreich (max. 1,5 MB)" }, 413, origin);
        try {
          await env.PNW_DATEN.put(`lernapp:stand:${caller}`, wert);
          return json({ ok: true }, 200, origin);
        } catch (e) {
          return json({ error: `Speichern fehlgeschlagen: ${e.message}` }, 500, origin);
        }
      }

      if (pfad === "abholen" && post) {
        try { return json({ ok: true, ...(await lernappAbholen(env)) }, 200, origin); }
        catch (e) { return json({ error: `Abholen fehlgeschlagen: ${e.message}` }, 502, origin); }
      }

      if (pfad === "einreichen" && post) {
        if (!kiBereit) return json({ error: "Der Claude-API-Schlüssel fehlt noch (Secret ANTHROPIC_API_KEY im Worker anlegen)." }, 503, origin);
        if (Number(request.headers.get("Content-Length") || 0) > LERNAPP_MAX_ANFRAGE) return json({ error: "Einreichung zu groß" }, 413, origin);
        let body;
        try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }
        try {
          const erg = await lernappEinreichen(env, body, caller);
          return erg.ok ? json(erg, 200, origin) : json({ error: erg.error, wiederholbar: !!erg.wiederholbar }, erg.status, origin);
        } catch (e) {
          return json({ error: `Einreichen fehlgeschlagen: ${e.message}` }, 502, origin);
        }
      }

      if ((pfad === "erzeugen" || pfad === "bewerten") && post) {
        if (!kiBereit) return json({ error: "Der Claude-API-Schlüssel fehlt noch (Secret ANTHROPIC_API_KEY im Worker anlegen)." }, 503, origin);
        if (Number(request.headers.get("Content-Length") || 0) > LERNAPP_MAX_ANFRAGE) return json({ error: "Abschnitt zu groß" }, 413, origin);
        let body;
        try { body = await request.json(); } catch { return json({ error: "Ungültiger Request-Body" }, 400, origin); }

        if (pfad === "bewerten") {
          try {
            const erg = await lernappBewerten(env, body);
            return erg.ok ? json(erg, 200, origin) : json({ error: erg.error, wiederholbar: !!erg.wiederholbar }, erg.status, origin);
          } catch (e) {
            return json({ error: `Bewertung fehlgeschlagen: ${e.message}` }, 502, origin);
          }
        }

        // Karten erzeugen dauert je Abschnitt bis über eine Minute. Damit die Verbindung
        // nicht als untätig getrennt wird, beginnt die Antwort sofort und füllt die Wartezeit
        // mit Leerzeichen; das eigentliche JSON folgt am Ende (führende Leerzeichen stören
        // JSON.parse nicht). Der HTTP-Status ist deshalb immer 200 — Fehler stehen im Feld "error".
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        let letztes = 0;
        const lebenszeichen = () => {
          const t = Date.now();
          if (t - letztes < 2000) return;
          letztes = t;
          writer.write(enc.encode(" ")).catch(() => {});
        };
        const takt = setInterval(lebenszeichen, 8000);
        (async () => {
          let erg;
          try { erg = await lernappErzeugen(env, body, lebenszeichen); }
          catch (e) { erg = { ok: false, status: 502, error: `Erzeugen fehlgeschlagen: ${e.message}`, wiederholbar: true }; }
          clearInterval(takt);
          try { await writer.write(enc.encode("\n" + JSON.stringify(erg))); } catch { /* Browser hat abgebrochen */ }
          try { await writer.close(); } catch { /* bereits geschlossen */ }
        })();
        return new Response(readable, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(origin) },
        });
      }

      return json({ error: "Nicht gefunden" }, 404, origin);
    }

    return json({ error: "Nicht gefunden" }, 404, origin);
  },
};
