import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { CORS, pilotClosedFor, appSetting, gate, json, logCall, quotaReply, sessionCase } from "../llm/common.ts";

// Convierte la frase del personaje en voz y registra caracteres, duración estimada y latencia.
// Por defecto OpenAI. ElevenLabs para Docencia, o para todos si Docencia lo activa en su panel (default_voice), con una voz de España por personaje y la emoción
// marcada en cada frase. Si ElevenLabs falla, se usa OpenAI para que el personaje no se quede mudo.
const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
// Voces de la biblioteca de ElevenLabs (castellano peninsular), elegidas por edad y sexo del personaje
const EL_VOICES: Record<string, { id: string; kind: "angry" | "distressed" | "neutral" }> = {
  box: { id: "y61xxgIMVdoS4fQJ9kHP", kind: "angry" },              // Javier, 52 · Ernesto
  masa: { id: "qRUYV3qHrzHVxeSBlbb5", kind: "distressed" },        // Rosa, 62 · Gloria
  via: { id: "3nShTcrliYQyNpVzUwha", kind: "distressed" },         // Lucía, 34 · Olivia
  admision: { id: "j1FA2WmkBpQd2hSw1caE", kind: "angry" },         // Manuel, 47 · Martín
  pcr: { id: "GhR7VKlpqCgZ2eIm6cvV", kind: "distressed" },         // Pilar, 68 · Sofía
  torax: { id: "SabfaM2og6ifuyTIULce", kind: "distressed" },       // Sergio, 45 · Daniel
  antibiotico: { id: "uShnBlXHAqA27srS28g2", kind: "angry" },      // Elena, 39 · Mari
  identificacion: { id: "CcaM0Ks6lmSkmopauVPn", kind: "neutral" }, // Daniel, 26 · Javi
  consulta: { id: "SabfaM2og6ifuyTIULce", kind: "distressed" },    // Antonio, 58 · Daniel (misma voz que Sergio)
  consulta_m: { id: "qRUYV3qHrzHVxeSBlbb5", kind: "distressed" },  // Mercedes, 56 · Gloria (misma voz que Rosa)
};
// Emoción 0–10 → etiqueta de interpretación de ElevenLabs al inicio de la frase
function elTag(kind: string, e: number) {
  if (e >= 7) return kind === "distressed" ? "[nervous] " : "[angrily] ";
  if (e >= 4) return "[sighs] ";
  return "";
}

async function elevenlabs(key: string, voiceId: string, text: string, pcm: boolean) {
  const model = Deno.env.get("ELEVENLABS_TTS_MODEL") || "eleven_v4_turbo";
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=${pcm ? "pcm_24000" : "mp3_44100_128"}`;
  // Límite de peticiones simultáneas del plan: si está lleno, se reintenta un momento después
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { method: "POST", headers: { "xi-api-key": key, "Content-Type": "application/json" }, body: JSON.stringify({ text, model_id: model, language_code: "es" }) });
    if (r.status !== 429 || i === 3) return { r, model };
    await r.body?.cancel().catch(() => {});
    await new Promise(res => setTimeout(res, 350 * (i + 1)));
  }
  throw new Error("unreachable");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json();
    const { text, voice = "ash", instructions = "", session_id = null, format = "mp3", provider, emotion = 5 } = body || {};
    let { case_id = "" } = body || {};
    let wantEL = provider === "elevenlabs" && Object.hasOwn(EL_VOICES, String(case_id));
    const g = await gate(req, "tts", wantEL);
    if (!g) return json({ error: "Usuario no autorizado" }, 403);
    if (await pilotClosedFor(g.user.id, g.prof)) return json({ error: "El piloto ha terminado", code: "pilot_closed" }, 403);
    if (g.over) return quotaReply();
    const user = g.user;
    // Versiones antiguas de la app no dicen qué voz quieren: si Docencia ha puesto ElevenLabs para todos,
    // se usa igualmente, con el caso de su sesión. (La app actual envía provider "openai" cuando no la quiere.)
    if (provider === undefined && (await appSetting("default_voice")) === "elevenlabs") {
      const cid = case_id || await sessionCase(user.id, session_id);
      if (Object.hasOwn(EL_VOICES, cid)) { case_id = cid; wantEL = true; }
    }
    // pcm: audio sin comprimir (24 kHz) que la web reproduce mientras llega (empieza a sonar antes)
    const pcm = format === "pcm";
    if (typeof text !== "string" || !text.trim()) return json({ error: "Texto vacío" }, 400);
    const input = text.slice(0, 800);
    const headers = (ms: number, prov: string) => ({ ...CORS, "Content-Type": pcm ? "audio/pcm" : "audio/mpeg", "Cache-Control": "no-store", "X-Provider-Ms": String(ms), "X-Provider": prov, "Access-Control-Expose-Headers": "X-Provider-Ms, X-Provider" });

    const elKey = (Deno.env.get("ELEVENLABS_API_KEY") || "").replace(/[^\x21-\x7E]/g, "");
    if (wantEL && elKey && (g.prof?.is_admin || (await appSetting("default_voice")) === "elevenlabs")) {
      const v = EL_VOICES[String(case_id)];
      const e = Math.max(0, Math.min(10, Math.round(Number(emotion) || 0)));
      const t0 = Date.now();
      try {
        const { r, model } = await elevenlabs(elKey, v.id, elTag(v.kind, e) + input, pcm);
        const ms = Date.now() - t0;
        logCall({ user_id: user.id, session_id, fn: "tts", step: "tts", provider: "elevenlabs", model, status: r.ok ? "ok" : (r.status === 429 ? "rate_limited" : "provider_error"), http_status: r.status, latency_ms: ms, chars: input.length, audio_seconds: r.ok ? Math.round(input.length / 14 * 10) / 10 : null });
        if (r.ok && r.body) return new Response(r.body, { headers: headers(ms, "elevenlabs") });
        console.warn("elevenlabs", r.status, (await r.text().catch(() => "")).slice(0, 300));
      } catch (err) { console.warn("elevenlabs", err); }
      // Si ElevenLabs falla, sigue con OpenAI
    }

    const key = Deno.env.get("OPENAI_API_KEY");
    if (!key) return json({ error: "Falta configurar OPENAI_API_KEY" }, 500);
    const model = Deno.env.get("OPENAI_TTS_MODEL") || "gpt-4o-mini-tts";
    const t0 = Date.now();
    const r = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, voice: VOICES.includes(voice) ? voice : "ash", input, instructions: String(instructions).slice(0, 1000), response_format: pcm ? "pcm" : "mp3" }),
    });
    const ms = Date.now() - t0;
    // Duración estimada del audio: ~14 caracteres por segundo de habla
    logCall({ user_id: user.id, session_id, fn: "tts", step: "tts", provider: "openai", model, status: r.ok ? "ok" : (r.status === 429 ? "rate_limited" : "provider_error"), http_status: r.status, latency_ms: ms, chars: input.length, audio_seconds: r.ok ? Math.round(input.length / 14 * 10) / 10 : null });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      return json({ error: `Error de voz (${r.status}): ${d?.error?.message ?? ""}` }, r.status === 429 ? 429 : 502);
    }
    return new Response(r.body, { headers: headers(ms, "openai") });
  } catch (e) {
    console.error(e);
    return json({ error: "Error interno" }, 500);
  }
});
