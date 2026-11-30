// ═══════════════════════════════════════════════════════════════
// pnw-sharepoint — SharePoint-Rechteverwaltung für die PNW-Apps
//
// Warum ein eigener Worker?
//   Ordner mit eigenen Rechten (Vererbung beenden, Rollen zuweisen) lassen sich
//   weder über Microsoft Graph noch vom Browser aus anlegen: Graph kennt kein
//   „Vererbung beenden“, und SharePoint-REST ist für fremde Webseiten per CORS
//   gesperrt. Dieser Worker meldet sich deshalb mit einer eigenen App-Registrierung
//   („PNW SharePoint Worker“, Zertifikat, SharePoint-Berechtigung Sites.Selected,
//   Vollzugriff NUR auf die Intranet-Site) an und erledigt genau diese Aufgaben.
//
// Endpunkte
//   GET  /api/health          ohne Anmeldung: Version, ob Secrets gesetzt sind
//   GET  /api/selbsttest      nur GF: SharePoint-Anmeldung und Zugriff prüfen
//   POST /api/spesen-ordner   persönlichen Spesenordner anlegen/absichern
//                              Body {}            → für die angemeldete Person
//                              Body {upn:"…"}     → für eine andere Person (nur GF,
//                                                   z. B. aus der Onboarding-App)
//
// Rechte eines Spesenordners /Spesenbelege/<vorname.nachname>:
//   Besitzergruppe der Site = Vollzugriff, Person = Mitwirken,
//   TL-Ambulant = Mitwirken, GF = Mitwirken  (wie im Skript sharepoint-rechte-v5.ps1)
//
// Secrets (Cloudflare → Settings → Variables and Secrets, Typ „Secret“):
//   SP_CLIENT_ID, SP_CERT_THUMBPRINT, SP_CERT_KEY
// ═══════════════════════════════════════════════════════════════

const WORKER_VERSION = "2026-11-30.2 (spesen-ordner, Prinzipale vor Anlage)";

const TENANT_ID = "1ac059d9-8d39-43ab-a8db-bd9197bde0f4";
const APP_CLIENT_ID = "f7e00950-2421-43b5-b48a-447bf8e7d4b3";   // Entra-App der PNW-Apps (Benutzeranmeldung)
const SP_HOST = "praxisneuewegesonjapeltz978.sharepoint.com";
const SP_BASE = `https://${SP_HOST}`;
const MAIL_DOMAIN = "praxisneuewege.de";
const BIBLIOTHEK = "/Freigegebene Dokumente";

// Entra-Sicherheitsgruppen (Objekt-IDs, wie im Rechteskript aufgelöst)
const GRUPPE_GF = "954d6306-7608-4e84-8a9f-8fad4c734862";
const GRUPPE_TL_AMBULANT = "8ba75316-8f7a-41b4-8bdd-9c28f3bb8a1d";
// Wer Ordner für ANDERE anlegen darf (Onboarding)
const GF_UPNS = ["markus.peltz@praxisneuewege.de", "sonja.peltz@praxisneuewege.de"];

const ALLOWED_ORIGINS = [
  "https://apps.praxisneuewege.de",
  "http://localhost:8000",
  "http://localhost:5173",
];

// SharePoint-Rollentypen (RoleTypeKind)
const ROLLE_MITWIRKEN = 3;   // Contributor
const ROLLE_VOLLZUGRIFF = 5; // Administrator

// ── Hilfen ────────────────────────────────────────────────────
function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function strToB64url(s) { return bytesToB64url(new TextEncoder().encode(s)); }

// Ordnername wie in der Spesen-App: UPN vor dem @, nur a-z0-9._-
function personenOrdner(upn) {
  return String(upn || "").toLowerCase().split("@")[0].replace(/[^a-z0-9._-]/g, "_") || "unbekannt";
}
// Pfad in SharePoint-REST-Funktionsaufrufen: einfache Anführungszeichen verdoppeln
function pfadParam(p) { return encodeURIComponent(p.replace(/'/g, "''")); }

// ── Anmeldung der Benutzer (Entra-Token der PNW-Apps) ─────────
let jwksCache = { keys: null, fetchedAt: 0 };
async function getJwks() {
  if (jwksCache.keys && Date.now() - jwksCache.fetchedAt < 6 * 3600 * 1000) return jwksCache.keys;
  const r = await fetch(`https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`);
  if (!r.ok) throw new Error(`JWKS-Abruf fehlgeschlagen: ${r.status}`);
  const { keys } = await r.json();
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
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
  } catch { return { ok: false, error: "Token nicht dekodierbar" }; }
  if (header.alg !== "RS256") return { ok: false, error: "Unerwarteter Algorithmus" };
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number") return { ok: false, error: "Token ohne Ablaufzeit" };
  if (payload.exp < now - 60) return { ok: false, error: "Token abgelaufen" };
  if (payload.nbf && payload.nbf > now + 60) return { ok: false, error: "Token noch nicht gültig" };
  const issOk = payload.iss === `https://login.microsoftonline.com/${TENANT_ID}/v2.0` ||
                payload.iss === `https://sts.windows.net/${TENANT_ID}/`;
  if (!issOk) return { ok: false, error: "Falscher Issuer" };
  if (payload.aud !== APP_CLIENT_ID && payload.aud !== `api://${APP_CLIENT_ID}`) return { ok: false, error: "Falsche Audience" };
  const keys = await getJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { jwksCache = { keys: null, fetchedAt: 0 }; return { ok: false, error: "Signaturschlüssel unbekannt" }; }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) return { ok: false, error: "Signatur ungültig" };
  const upn = (payload.preferred_username || payload.upn || payload.email || "").toLowerCase();
  if (!upn) return { ok: false, error: "Kein UPN im Token" };
  return { ok: true, upn };
}

// ── Anmeldung des Workers bei SharePoint (Zertifikat) ─────────
let spToken = { token: null, exp: 0 };
let spKey = null;

function konfiguriert(env) {
  return !!(env.SP_CLIENT_ID && env.SP_CERT_THUMBPRINT && env.SP_CERT_KEY);
}
async function privaterSchluessel(env) {
  if (spKey) return spKey;
  const pem = String(env.SP_CERT_KEY).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  spKey = await crypto.subtle.importKey("pkcs8", b64urlToBytes(pem.replace(/\+/g, "-").replace(/\//g, "_")),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  return spKey;
}
async function spTokenHolen(env) {
  if (spToken.token && Date.now() < spToken.exp - 120000) return spToken.token;
  const tokenUrl = `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`;
  const now = Math.floor(Date.now() / 1000);
  const kopf = strToB64url(JSON.stringify({ alg: "RS256", typ: "JWT", x5t: env.SP_CERT_THUMBPRINT }));
  const inhalt = strToB64url(JSON.stringify({
    aud: tokenUrl, iss: env.SP_CLIENT_ID, sub: env.SP_CLIENT_ID,
    jti: crypto.randomUUID(), nbf: now - 30, exp: now + 600,
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await privaterSchluessel(env),
    new TextEncoder().encode(`${kopf}.${inhalt}`));
  const body = new URLSearchParams({
    client_id: env.SP_CLIENT_ID,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: `${kopf}.${inhalt}.${bytesToB64url(sig)}`,
    scope: `${SP_BASE}/.default`,
    grant_type: "client_credentials",
  });
  const r = await fetch(tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error(`SharePoint-Anmeldung fehlgeschlagen: ${d.error_description || d.error || r.status}`);
  spToken = { token: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return spToken.token;
}

// SharePoint-REST-Aufruf; wirft bei Fehler mit lesbarer Meldung
async function sp(env, methode, pfad, body) {
  const token = await spTokenHolen(env);
  const r = await fetch(SP_BASE + pfad, {
    method: methode,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json;odata=nometadata",
      ...(body !== undefined ? { "Content-Type": "application/json;odata=nometadata" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    let m = `HTTP ${r.status}`;
    try { const e = await r.json(); m = e?.error?.message?.value || e?.["odata.error"]?.message?.value || e?.error_description || m; } catch {}
    const err = new Error(`${methode} ${pfad.split("?")[0]}: ${m}`);
    err.status = r.status;
    throw err;
  }
  const t = await r.text();
  return t ? JSON.parse(t) : {};
}

// Rollen-IDs und Besitzergruppe je Isolate zwischenspeichern
let spCache = null;
async function spGrunddaten(env) {
  if (spCache) return spCache;
  const [mit, voll, besitzer] = await Promise.all([
    sp(env, "GET", `/_api/web/roledefinitions/GetByType(${ROLLE_MITWIRKEN})?$select=Id`),
    sp(env, "GET", `/_api/web/roledefinitions/GetByType(${ROLLE_VOLLZUGRIFF})?$select=Id`),
    sp(env, "GET", `/_api/web/AssociatedOwnerGroup?$select=Id`),
  ]);
  spCache = { mitwirken: mit.Id, vollzugriff: voll.Id, besitzer: besitzer.Id };
  return spCache;
}
async function prinzipalId(env, loginName) {
  const u = await sp(env, "POST", "/_api/web/ensureuser", { logonName: loginName });
  return u.Id;
}

// Ordner anlegen (falls nötig) und eigene Rechte setzen (falls noch geerbt)
async function ordnerAbsichern(env, ordnerPfad, rechte) {
  const fp = `/_api/web/GetFolderByServerRelativePath(decodedurl='${pfadParam(ordnerPfad)}')`;
  let info = null;
  try {
    info = await sp(env, "GET", `${fp}?$select=Exists,ListItemAllFields/Id,ListItemAllFields/HasUniqueRoleAssignments&$expand=ListItemAllFields`);
  } catch (e) { if (e.status !== 404) throw e; }

  // Erst alle Prinzipale auflösen — schlägt etwas fehl (z. B. Konto noch nicht in SharePoint
  // repliziert), wird kein Ordner angelegt und nichts geändert. So entsteht nie ein Ordner,
  // der die offenen Rechte der Bibliothek erbt.
  const g = await spGrunddaten(env);
  const zuweisungen = [{ id: g.besitzer, rolle: g.vollzugriff }];
  const schonGesichert = info && info.Exists && info.ListItemAllFields && info.ListItemAllFields.HasUniqueRoleAssignments;
  if (!schonGesichert) {
    for (const r of rechte) zuweisungen.push({ id: await prinzipalId(env, r.login), rolle: g[r.rolle] });
  }

  let status = "vorhanden";
  if (!info || !info.Exists) {
    await sp(env, "POST", `/_api/web/folders/AddUsingPath(decodedurl='${pfadParam(ordnerPfad)}')`);
    status = "angelegt";
    info = await sp(env, "GET", `${fp}?$select=Exists,ListItemAllFields/Id,ListItemAllFields/HasUniqueRoleAssignments&$expand=ListItemAllFields`);
  }
  if (info.ListItemAllFields && info.ListItemAllFields.HasUniqueRoleAssignments) {
    return { status, rechte: "unverändert (bereits eigene Rechte)" };
  }

  await sp(env, "POST", `${fp}/ListItemAllFields/breakroleinheritance(copyRoleAssignments=false,clearSubscopes=true)`);
  for (const z of zuweisungen) {
    await sp(env, "POST", `${fp}/ListItemAllFields/roleassignments/addroleassignment(principalid=${z.id},roledefid=${z.rolle})`);
  }
  return { status, rechte: "gesetzt" };
}

// ── Endpunkte ─────────────────────────────────────────────────
async function spesenOrdner(request, env, origin) {
  const auth = await validateEntraToken(request.headers.get("Authorization"));
  if (!auth.ok) return json({ error: auth.error }, 401, origin);
  const caller = auth.upn;
  if (!caller.endsWith(`@${MAIL_DOMAIN}`)) return json({ error: "Konto gehört nicht zur Organisation" }, 403, origin);
  if (!konfiguriert(env)) return json({ error: "Worker noch nicht eingerichtet (Secrets fehlen)" }, 501, origin);

  let body = {};
  try { body = await request.json(); } catch {}
  let ziel = caller;
  if (body && body.upn) {
    const wunsch = String(body.upn).trim().toLowerCase();
    if (wunsch !== caller && !GF_UPNS.includes(caller)) {
      return json({ error: "Ordner für andere Personen darf nur die Geschäftsführung anlegen" }, 403, origin);
    }
    if (!/^[a-z0-9._-]+@praxisneuewege\.de$/.test(wunsch)) return json({ error: "Ungültige Adresse" }, 400, origin);
    ziel = wunsch;
  }

  const name = personenOrdner(ziel);
  const pfad = `${BIBLIOTHEK}/Spesenbelege/${name}`;
  try {
    const erg = await ordnerAbsichern(env, pfad, [
      { login: `i:0#.f|membership|${ziel}`, rolle: "mitwirken" },
      { login: `c:0t.c|tenant|${GRUPPE_TL_AMBULANT}`, rolle: "mitwirken" },
      { login: `c:0t.c|tenant|${GRUPPE_GF}`, rolle: "mitwirken" },
    ]);
    console.log(`[spesen-ordner] ${caller} → ${name}: ${erg.status}, Rechte ${erg.rechte}`);
    return json({ ok: true, ordner: name, ...erg }, 200, origin);
  } catch (e) {
    console.log(`[spesen-ordner] FEHLER ${caller} → ${name}: ${e.message}`);
    return json({ error: e.message }, 502, origin);
  }
}

async function selbsttest(request, env, origin) {
  const auth = await validateEntraToken(request.headers.get("Authorization"));
  if (!auth.ok) return json({ error: auth.error }, 401, origin);
  if (!GF_UPNS.includes(auth.upn)) return json({ error: "Nur Geschäftsführung" }, 403, origin);
  if (!konfiguriert(env)) return json({ ok: false, schritt: "Secrets", error: "SP_CLIENT_ID / SP_CERT_THUMBPRINT / SP_CERT_KEY fehlen" }, 200, origin);
  try { await spTokenHolen(env); }
  catch (e) { return json({ ok: false, schritt: "Anmeldung", error: e.message }, 200, origin); }
  try {
    const web = await sp(env, "GET", "/_api/web?$select=Title,Url");
    const g = await spGrunddaten(env);
    const f = await sp(env, "GET", `/_api/web/GetFolderByServerRelativePath(decodedurl='${pfadParam(BIBLIOTHEK + "/Spesenbelege")}')?$select=Exists,ItemCount`);
    return json({ ok: true, site: web.Title, url: web.Url, rollen: g, spesenbelege: f }, 200, origin);
  } catch (e) {
    return json({ ok: false, schritt: "Zugriff", error: e.message }, 200, origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });

    if (url.pathname === "/api/health") {
      return json({ ok: true, worker: "pnw-sharepoint", version: WORKER_VERSION, konfiguriert: konfiguriert(env) }, 200, origin);
    }
    if (url.pathname === "/api/selbsttest" && request.method === "GET") return selbsttest(request, env, origin);
    if (url.pathname === "/api/spesen-ordner" && request.method === "POST") return spesenOrdner(request, env, origin);
    return json({ error: "Nicht gefunden" }, 404, origin);
  },
};
