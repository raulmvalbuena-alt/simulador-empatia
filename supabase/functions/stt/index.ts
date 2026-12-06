import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { CORS, pilotClosedFor, gate, json, logCall, quotaReply } from "../llm/common.ts";

// Descarta transcripciones que no pueden ser lo que dijo el profesional: audio casi vacío, otro alfabeto
// (coreano, chino, cirílico…) cuando se habla en castellano/catalán/inglés, o las frases fantasma típicas.
const FANTASMAS = [/subt[ií]tulos? (realizados|por)/i, /amara\.org/i, /gracias por ver/i, /suscr[ií]bete/i, /thanks? for watching/i];
function cleanTranscript(t: string, lang: string, secs: number | null) {
  t = t.trim();
  if (!t) return "";
  if (secs !== null && secs < 0.8) return "";
  if (["es", "ca", "en"].includes(lang)) {
    const letters = t.match(/\p{L}/gu) || [];
    const latin = t.match(/\p{Script=Latin}/gu) || [];
    if (letters.length && latin.length / letters.length < 0.8) return "";
  }
  if (FANTASMAS.some(r => r.test(t))) return "";
  return t;
}
// Formato real del audio por sus primeros bytes: algunos móviles graban en un formato y lo etiquetan con otro,
// y el transcriptor lo rechaza (400) si la extensión no coincide con el contenido.
function sniff(b: Uint8Array): { ext: string; type: string } | null {
  const s = (i: number, n: number) => String.fromCharCode(...b.slice(i, i + n));
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { ext: "webm", type: "audio/webm" };
  if (s(4, 4) === "ftyp") return { ext: "mp4", type: "audio/mp4" };
  if (s(0, 4) === "OggS") return { ext: "ogg", type: "audio/ogg" };
  if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return { ext: "wav", type: "audio/wav" };
  if (s(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return { ext: "mp3", type: "audio/mpeg" };
  return null;
}
const PROMPTS: Record<string, string> = {
  es: "Conversación en castellano en un servicio de Urgencias de un hospital de España entre un profesional sanitario y un paciente o familiar",
  ca: "Conversa en català en un servei d'Urgències d'un hospital entre un professional sanitari i un pacient o familiar",
  en: "Conversation in an Emergency Department between a healthcare professional and a patient or relative",
};
// Transcribe lo que dice el profesional (OpenAI). El audio no se guarda. Registra segundos y latencia.
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const g = await gate(req, "stt");
    if (!g) return json({ error: "Usuario no autorizado" }, 403);
    if (await pilotClosedFor(g.user.id, null)) return json({ error: "El piloto ha terminado", code: "pilot_closed" }, 403);
    if (g.over) return quotaReply();
    const user = g.user;
    const key = Deno.env.get("OPENAI_API_KEY");
    if (!key) return json({ error: "Falta configurar OPENAI_API_KEY" }, 500);
    const form = await req.formData();
    const file = form.get("file");
    const lang = String(form.get("lang") || "es");
    const secs = Number(form.get("secs") || 0) || null;
    const session_id = String(form.get("session_id") || "") || null;
    if (!(file instanceof File) || file.size === 0) return json({ error: "Audio vacío" }, 400);
    if (file.size > 8 * 1024 * 1024) return json({ error: "Audio demasiado largo" }, 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const real = sniff(bytes);
    const name = real ? "voz." + real.ext : (file.name || "audio.webm");
    const type = real ? real.type : (file.type || "audio/webm");
    const hint = String(form.get("hint") || "").replace(/[^\p{L} ]/gu, "").slice(0, 40);
    const main = Deno.env.get("OPENAI_STT_MODEL") || "gpt-4o-transcribe";
    const attempt = async (model: string) => {
      const out = new FormData();
      out.append("file", new File([bytes], name, { type }));
      out.append("model", model);
      if (["es", "ca", "en"].includes(lang)) out.append("language", lang);
      // Contexto para el transcriptor: reduce las frases inventadas y ayuda con nombres propios
      if (PROMPTS[lang]) out.append("prompt", PROMPTS[lang] + (hint ? `. Nombre: ${hint}.` : "."));
      out.append("response_format", "json");
      const t0 = Date.now();
      const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: out });
      const d = await r.json().catch(() => ({}));
      const ms = Date.now() - t0;
      logCall({ user_id: user.id, session_id, fn: "stt", step: "stt", provider: "openai", model, status: r.ok ? "ok" : (r.status === 429 ? "rate_limited" : "provider_error"), http_status: r.status, latency_ms: ms, audio_seconds: secs });
      if (!r.ok) console.warn("stt", model, r.status, JSON.stringify({ msg: d?.error?.message, sent: file.type, name: file.name, size: file.size, real: real?.ext ?? "desconocido", head: Array.from(bytes.slice(0, 12)).map(x => x.toString(16).padStart(2, "0")).join("") }));
      return { r, d, ms };
    };
    let { r, d, ms } = await attempt(main);
    // Un audio que el modelo principal rechaza (400) se intenta una vez con el otro modelo, más tolerante con los formatos
    if (r.status === 400) ({ r, d, ms } = await attempt(main === "whisper-1" ? "gpt-4o-mini-transcribe" : "whisper-1"));
    if (!r.ok) return json({ error: "Error de transcripción", detail: d?.error?.message, status: r.status }, 502);
    return json({ text: cleanTranscript(String(d.text ?? ""), lang, secs), ms });
  } catch (e) {
    console.error(e);
    return json({ error: "Error interno" }, 500);
  }
});
