import { createClient } from "npm:@supabase/supabase-js@2";

export const CORS = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") || "https://raulmvalbuena-alt.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  // El navegador recuerda el permiso 2 h y no repite la consulta previa en cada llamada
  "Access-Control-Max-Age": "7200",
};
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Solo usuarios invitados (dados de alta por Docencia) pueden usar la IA y la voz.
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

export async function invitedUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) { console.error("auth: sesión no válida", error?.message); return null; }
  // La fecha de invitación se lee con permisos de servicio (no siempre viene en la sesión del usuario)
  const { data: full, error: e2 } = await admin.auth.admin.getUserById(data.user.id);
  if (e2) { console.error("auth: getUserById", e2.message); return null; }
  if (!full?.user?.invited_at) { console.error("auth: usuario no invitado", data.user.id); return null; }
  return data.user;
}
// Comprobaciones de acceso en paralelo (antes iban una detrás de otra).
// El id del token se lee solo para adelantar las consultas; nada se da por bueno hasta que getUser lo confirma.
const invitedCache = new Map<string, number>();
function tokenSub(token: string): string | null {
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const sub = JSON.parse(atob(p + "=".repeat((4 - p.length % 4) % 4))).sub;
    return typeof sub === "string" && UUID.test(sub) ? sub : null;
  } catch { return null; }
}
async function isInvited(id: string) {
  const t = invitedCache.get(id);
  if (t && t > Date.now()) return true;
  const { data, error } = await admin.auth.admin.getUserById(id);
  if (error) { console.error("auth: getUserById", error.message); return false; }
  if (!data?.user?.invited_at) return false;
  invitedCache.set(id, Date.now() + 10 * 60 * 1000);
  return true;
}
export async function gate(req: Request, fn: string, withProfile = false) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const sub = token ? tokenSub(token) : null;
  if (!sub) return null;
  const [u, invited, prof, over] = await Promise.all([
    admin.auth.getUser(token),
    isInvited(sub),
    withProfile ? getProfile(sub) : Promise.resolve(null),
    overQuota(sub, fn),
  ]);
  if (u.error || !u.data?.user || u.data.user.id !== sub) { console.error("auth: sesión no válida", u.error?.message); return null; }
  if (!invited) { console.error("auth: usuario no invitado", sub); return null; }
  return { user: u.data.user, prof, over };
}

// Estamento y permisos del participante, leídos con permisos de servicio.
export async function getProfile(id: string) {
  const { data } = await admin.from("profiles").select("role_label, is_admin, role_set_at, pilot_access, beta_cases").eq("id", id).maybeSingle();
  return data;
}
// Ajuste general de la app (lo cambia Docencia en su panel). Se guarda 60 s en memoria.
const settingCache = new Map<string, { v: unknown; until: number }>();
export async function appSetting(key: string) {
  const c = settingCache.get(key);
  if (c && c.until > Date.now()) return c.v;
  const { data } = await admin.from("app_settings").select("value").eq("key", key).maybeSingle();
  settingCache.set(key, { v: data?.value ?? null, until: Date.now() + 60_000 });
  return data?.value ?? null;
}
// Cierre del piloto (Docencia lo programa en su panel): desde 20 minutos después de la hora de cierre,
// los participantes ya no pueden usar la IA, la voz ni el dictado (margen para terminar una sesión empezada).
// Docencia y las personas a las que Docencia da acceso siguen con todo.
export async function pilotClosedFor(userId: string, prof?: { is_admin?: boolean; pilot_access?: boolean } | null) {
  const v = await appSetting("pilot_closes_at");
  const t = Date.parse(String(v ?? ""));
  if (!v || !Number.isFinite(t) || Date.now() < t + 20 * 60_000) return false;
  const p = prof ?? await getProfile(userId);
  return !p?.is_admin && !p?.pilot_access;
}
// Sesión guardada, para evaluarla desde lo que quedó en la base de datos (sesiones que no se finalizaron)
export async function storedSession(sessionId: unknown) {
  if (typeof sessionId !== "string" || !UUID.test(sessionId)) return null;
  const { data } = await admin.from("sessions").select("id, user_id, case_id, level, lang, role_label, turns, total, ended_at, exited").eq("id", sessionId).maybeSingle();
  return data;
}
// Caso de una sesión del propio usuario (para elegir la voz cuando la app no lo envía)
export async function sessionCase(userId: string, sessionId: unknown) {
  if (typeof sessionId !== "string" || !sessionId) return "";
  const { data } = await admin.from("sessions").select("case_id").eq("id", sessionId).eq("user_id", userId).maybeSingle();
  return String(data?.case_id || "");
}
// Registra una llamada al proveedor (sin contenido). No bloquea la respuesta.
export function logCall(row: Record<string, unknown>) {
  if (row.session_id && !UUID.test(String(row.session_id))) row.session_id = null;
  const p = admin.from("api_calls").insert(row).then(({ error }) => { if (error) console.error("api_calls", error.message); });
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
}

// Integridad de la transcripción: el servidor apunta lo que recibe del profesional y lo que genera el personaje
// en cada turno. Al evaluar se comprueba que la transcripción coincide con lo apuntado (sin guardar audio).
const normT = (t: unknown) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// Texto del personaje: el modelo responde en JSON; se toman todos sus textos
function outStrings(raw: string): string {
  try {
    const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
    const acc: string[] = [];
    const walk = (v: unknown) => { if (typeof v === "string") acc.push(v); else if (v && typeof v === "object") Object.values(v as Record<string, unknown>).forEach(walk); };
    walk(JSON.parse(raw.slice(a, b + 1)));
    return acc.join(" ");
  } catch { return raw; }
}
// deno-lint-ignore no-explicit-any
export function logTurn(userId: string, sessionId: unknown, ctx: any, output: string) {
  try {
    if (typeof sessionId !== "string" || !UUID.test(sessionId)) return;
    const turns = Array.isArray(ctx?.turns) ? ctx.turns : [];
    const lastPro = [...turns].reverse().find((t: any) => t?.who === "pro");
    const rows: Record<string, unknown>[] = [];
    if (lastPro && String(lastPro.text ?? "").trim()) rows.push({ session_id: sessionId, user_id: userId, kind: "pro", text: String(lastPro.text).slice(0, 4000) });
    const out = outStrings(String(output || ""));
    if (out.trim()) rows.push({ session_id: sessionId, user_id: userId, kind: "out", text: out.slice(0, 8000) });
    if (!rows.length) return;
    const p = admin.from("turn_log").insert(rows).then(({ error }) => { if (error) console.error("turn_log", error.message); });
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(p);
  } catch (e) { console.error("turn_log", e); }
}
// true: todo coincide; false: hay turnos que el servidor no recibió ni generó; null: sesión sin registro (anterior al cambio)
// deno-lint-ignore no-explicit-any
export async function verifyTranscript(sessionId: unknown, turns: any[]): Promise<{ ok: boolean | null; pro_bad: number; pat_bad: number }> {
  if (typeof sessionId !== "string" || !UUID.test(sessionId)) return { ok: null, pro_bad: 0, pat_bad: 0 };
  const { data, error } = await admin.from("turn_log").select("kind, text").eq("session_id", sessionId).limit(2000);
  if (error || !data || !data.length) return { ok: null, pro_bad: 0, pat_bad: 0 };
  const pros = new Set(data.filter(r => r.kind === "pro").map(r => normT(r.text)));
  const outs = data.filter(r => r.kind === "out").map(r => normT(r.text));
  let pro_bad = 0, pat_bad = 0, firstPatient = true;
  for (const t of Array.isArray(turns) ? turns : []) {
    const n = normT(t?.text);
    if (!n) continue;
    if (t?.who === "pro") { if (!pros.has(n)) pro_bad++; }
    else {
      // La primera frase del personaje es la apertura fija del caso (no la genera la IA)
      if (firstPatient) { firstPatient = false; continue; }
      if (!outs.some(o => o.includes(n))) pat_bad++;
    }
  }
  return { ok: pro_bad === 0 && pat_bad === 0, pro_bad, pat_bad };
}

// Tope diario por usuario y función (la voz va por frases: más llamadas por turno) (configurable con secretos QUOTA_LLM, QUOTA_TTS, QUOTA_STT).
const DEFAULT_QUOTA: Record<string, number> = { llm: 400, tts: 1500, stt: 300 };
export async function overQuota(userId: string, fn: string) {
  const limit = Number(Deno.env.get("QUOTA_" + fn.toUpperCase())) || DEFAULT_QUOTA[fn] || 300;
  const since = new Date(); since.setUTCHours(0, 0, 0, 0);
  const { count, error } = await admin.from("api_calls").select("id", { count: "exact", head: true })
    .eq("user_id", userId).eq("fn", fn).gte("created_at", since.toISOString());
  if (error) { console.error("quota", error.message); return false; }
  return (count ?? 0) >= limit;
}
export const quotaReply = () => json({ error: "Has alcanzado el límite de uso de hoy. Vuelve a intentarlo mañana o avisa a Docencia.", code: "rate_limited" }, 429);

// Guarda la evaluación original de la IA y la nota calculada en el servidor, solo si la sesión es del usuario
// y del mismo caso. La web ya no puede escribir la nota (permisos de columna).
// deno-lint-ignore no-explicit-any
export async function saveEval(userId: string, sessionId: unknown, text: string, scored: any, caseId: string, extra: Record<string, unknown> = {}) {
  if (!sessionId || !UUID.test(String(sessionId))) return;
  let raw: unknown;
  try { const a = text.indexOf("{"), b = text.lastIndexOf("}"); raw = JSON.parse(text.slice(a, b + 1)); } catch { raw = { text: text.slice(0, 20000) }; }
  const row: Record<string, unknown> = { eval_raw: raw, eval_at: new Date().toISOString(), ...extra };
  if (scored) Object.assign(row, { report: scored.report, scores: scored.scores, total: scored.total, turns: scored.turns });
  const { error } = await admin.from("sessions").update(row).eq("id", String(sessionId)).eq("user_id", userId).eq("case_id", caseId);
  if (error) console.error("eval", error.message);
}
