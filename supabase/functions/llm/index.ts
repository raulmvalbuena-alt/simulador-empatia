import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { CORS, pilotClosedFor, gate, json, logCall, logTurn, quotaReply, saveEval, storedSession, verifyTranscript } from "./common.ts";
import { buildPrompt, roleAllows, scoreEval } from "./prompts.ts";

// Llama al modelo de IA (Claude o GPT) y registra tokens y latencia.
// La web no envía instrucciones: solo el paso (paciente, coach o evaluación), el caso y la conversación.
// Las claves pegadas a mano a veces llevan espacios o caracteres invisibles: se eliminan
const cleanKey = (n: string) => (Deno.env.get(n) || "").replace(/[^\x21-\x7E]/g, "");
const ADMIN_ONLY = new Set(["consulta"]);
const TIER: Record<string, string> = { patient: "quick", coach: "quick", eval: "complex" };
const MAX_TOKENS: Record<string, number> = { patient: 1500, coach: 800, eval: 8000 };
// Evaluación: la nota se calcula aquí (con citas comprobadas) y se guarda desde el servidor.
// La web recibe el informe ya depurado, así que muestra exactamente la misma nota que queda guardada.
// deno-lint-ignore no-explicit-any
async function finishEval(userId: string, sessionId: unknown, ctx: any, text: string, extra: Record<string, unknown> = {}) {
  let scored = null;
  try { scored = scoreEval(ctx, text); } catch (e) { console.error("scoreEval", e); }
  // Integridad: la transcripción evaluada debe ser la que pasó por el servidor
  try {
    const v = await verifyTranscript(sessionId, ctx?.turns);
    extra = { ...extra, transcript_ok: v.ok };
    if (v.ok === false) console.warn("transcripcion no verificada", sessionId, v.pro_bad, v.pat_bad);
  } catch (e) { console.error("verifyTranscript", e); }
  await saveEval(userId, sessionId, text, scored, String(ctx?.case_id || ""), extra);
  return scored ? JSON.stringify(scored.report) : text;
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const g = await gate(req, "llm", true);
    if (!g) return json({ error: "Usuario no autorizado" }, 403);
    const user = g.user;
    const body = await req.json();
    const { step, session_id = null } = body;
    let { ctx } = body;
    const provider = body.provider === "openai" ? "openai" : "anthropic";
    if (typeof step !== "string" || !Object.hasOwn(TIER, step)) return json({ error: "Petición no válida" }, 400);
    // Evaluar una sesión que se quedó sin finalizar, con lo que quedó guardado (la pide su dueño o Docencia).
    // La nota se guarda a nombre del dueño y marcada como «no finalizada» si no se pulsó Finalizar.
    let owner = user.id, extra: Record<string, unknown> = {};
    if (body.from_db === true) {
      const s = await storedSession(session_id);
      if (step !== "eval" || !s) return json({ error: "Sesión no encontrada" }, 404);
      if (s.user_id !== user.id && !g.prof?.is_admin) return json({ error: "Usuario no autorizado" }, 403);
      if (s.total != null) return json({ error: "Esta sesión ya tiene informe", code: "already" }, 409);
      const turns = (Array.isArray(s.turns) ? s.turns : []).map((x: any) => ({ who: x?.who, text: String(x?.text ?? "") }));
      if (turns.filter((x: any) => x.who === "pro").length < 5) return json({ error: "Conversación demasiado corta para evaluarla", code: "too_short" }, 400);
      ctx = { case_id: s.case_id, level: s.level, lang: s.lang, role: s.role_label, turns };
      owner = s.user_id;
      extra = { incomplete: !(s.ended_at && !s.exited) };
    }
    let prompt: string;
    try { prompt = buildPrompt(step, ctx); } catch (e) { return json({ error: "Petición no válida", detail: String((e as Error).message) }, 400); }
    if (prompt.length > 60000) return json({ error: "Conversación demasiado larga" }, 400);
    // Cada participante solo practica con su estamento y con los casos que le corresponden (Docencia, sin límite)
    const prof = g.prof;
    // Piloto cerrado: los participantes ya no conversan (sí se termina de evaluar lo que estaba en marcha)
    if (step !== "eval" && await pilotClosedFor(user.id, prof)) return json({ error: "El piloto ha terminado", code: "pilot_closed" }, 403);
    // Casos en prueba: solo Docencia y quien tenga acceso a ellos
    if (!prof?.is_admin && !prof?.beta_cases && ADMIN_ONLY.has(String(ctx?.case_id))) return json({ error: "Este caso aún no está disponible", code: "case_not_allowed" }, 403);
    if (!prof?.is_admin && body.from_db !== true) {
      if (!prof?.role_set_at || ctx?.role !== prof.role_label) return json({ error: "Tu estamento no coincide con el de tu perfil", code: "role_mismatch" }, 403);
      if (!roleAllows(prof.role_label, ctx.case_id)) return json({ error: "Este caso no corresponde a tu estamento", code: "case_not_allowed" }, 403);
    }
    if (g.over) return quotaReply();
    const tier = TIER[step];
    const base = { user_id: user.id, session_id, fn: "llm", step, provider };

    if (provider === "openai") {
      const key = cleanKey("OPENAI_API_KEY");
      if (!key) return json({ error: "Falta configurar OPENAI_API_KEY" }, 500);
      // Igual que en Claude: modelo rápido y barato para personaje y coach; el potente solo para evaluar
      const evalModel = Deno.env.get("OPENAI_MODEL_EVAL") || Deno.env.get("OPENAI_CHAT_MODEL") || "gpt-5.5";
      const quickModel = Deno.env.get("OPENAI_MODEL_QUICK") || "gpt-5.4-mini";
      const callOpenAI = (model: string, effort: string | null) => fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, max_completion_tokens: MAX_TOKENS[step] * 2, ...(effort ? { reasoning_effort: effort } : {}), messages: [{ role: "user", content: prompt }] }),
      });
      let model = tier === "quick" ? quickModel : evalModel;
      let effort: string | null = tier === "quick" ? (Deno.env.get("OPENAI_EFFORT_QUICK") || "low") : null;
      const t0 = Date.now();
      let r = await callOpenAI(model, effort);
      let d = await r.json();
      // Si el modelo no admite el nivel de razonamiento, se repite sin él; si el modelo rápido no existe, se usa el de evaluación
      if (!r.ok && r.status === 400 && effort && /reasoning/i.test(d?.error?.message || "")) { effort = null; r = await callOpenAI(model, null); d = await r.json(); }
      if (!r.ok && (r.status === 404 || r.status === 400) && model !== evalModel && /model/i.test(d?.error?.message || "")) {
        console.error("openai: modelo rápido no disponible", model, d?.error?.message);
        model = evalModel; r = await callOpenAI(model, null); d = await r.json();
      }
      const ms = Date.now() - t0;
      const code = r.status === 429 ? "rate_limited" : "provider_error";
      logCall({ ...base, model, status: r.ok ? (d?.choices?.[0]?.finish_reason === "length" ? "truncated" : "ok") : code, http_status: r.status, latency_ms: ms, input_tokens: d?.usage?.prompt_tokens ?? null, output_tokens: d?.usage?.completion_tokens ?? null });
      if (!r.ok) return json({ error: "Error del proveedor (OpenAI)", code, detail: d?.error?.message, status: r.status }, 502);
      const text = d.choices?.[0]?.message?.content ?? "";
      if (step === "patient") logTurn(user.id, session_id, ctx, text);
      if (step === "eval") return json({ text: await finishEval(owner, session_id, ctx, text, extra), model, ms, incomplete: extra.incomplete === true });
      return json({ text, model, ms });
    }

    const key = cleanKey("ANTHROPIC_API_KEY");
    if (!key) return json({ error: "Falta configurar ANTHROPIC_API_KEY" }, 500);
    const model = tier === "quick"
      ? (Deno.env.get("ANTHROPIC_MODEL_QUICK") || "claude-haiku-5-5")
      : tier === "complex"
        ? (Deno.env.get("ANTHROPIC_MODEL_EVAL") || "claude-sonnet-5-5")
        : (Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5");
    // Respuesta directa: solo el JSON pedido, sin razonamiento previo ni texto alrededor
    const SYSTEM = "Responde únicamente con el objeto JSON que se pide: sin texto antes ni después, sin bloques de código y sin explicaciones.";
    const callClaude = (noThinking: boolean) => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: MAX_TOKENS[step], system: SYSTEM, ...(noThinking ? { thinking: { type: "disabled" } } : {}), messages: [{ role: "user", content: prompt }] }),
    });
    const t0 = Date.now();
    // Personaje en directo: se reenvía el texto según lo escribe el modelo, para que la voz empiece antes
    if (step === "patient" && body.stream === true) {
      const callStream = (noThinking: boolean) => fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: MAX_TOKENS[step], stream: true, system: SYSTEM, ...(noThinking ? { thinking: { type: "disabled" } } : {}), messages: [{ role: "user", content: prompt }] }),
      });
      let rs = await callStream(true);
      if (!rs.ok && rs.status === 400) {
        const e = await rs.json().catch(() => ({}));
        if (/thinking/i.test(e?.error?.message || "")) rs = await callStream(false);
        else { logCall({ ...base, model, status: "provider_error", http_status: 400, latency_ms: Date.now() - t0 }); return json({ error: "Error del proveedor (Anthropic)", code: "provider_error", detail: e?.error?.message, status: 400 }, 502); }
      }
      if (!rs.ok || !rs.body) {
        const e = await rs.json().catch(() => ({}));
        const code = rs.status === 429 || rs.status === 529 ? "rate_limited" : "provider_error";
        logCall({ ...base, model, status: code, http_status: rs.status, latency_ms: Date.now() - t0 });
        return json({ error: "Error del proveedor (Anthropic)", code, detail: e?.error?.message, status: rs.status }, 502);
      }
      const enc = new TextEncoder(), dec = new TextDecoder();
      let inTok: number | null = null, outTok: number | null = null, stop = "", firstMs: number | null = null, full = "";
      const reader = rs.body.getReader();
      const out = new ReadableStream({
        async start(ctl) {
          let buf = "";
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let i;
              while ((i = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                if (!line.startsWith("data:")) continue;
                let ev: any; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
                if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
                  if (firstMs === null) firstMs = Date.now() - t0;
                  full += ev.delta.text;
                  ctl.enqueue(enc.encode(ev.delta.text));
                } else if (ev.type === "message_start") inTok = ev.message?.usage?.input_tokens ?? null;
                else if (ev.type === "message_delta") { outTok = ev.usage?.output_tokens ?? outTok; stop = ev.delta?.stop_reason || stop; }
              }
            }
            ctl.close();
          } catch (e) { console.error("stream", e); try { ctl.error(e); } catch { /* cerrado */ } }
          finally {
            logCall({ ...base, model, status: stop === "max_tokens" ? "truncated" : "ok", http_status: 200, latency_ms: Date.now() - t0, input_tokens: inTok, output_tokens: outTok });
            logTurn(user.id, session_id, ctx, full);
            if (firstMs !== null) console.log("claude stream", model, "primer texto", firstMs, "ms");
          }
        },
        cancel() { reader.cancel().catch(() => {}); },
      });
      return new Response(out, { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Model": model, "Access-Control-Expose-Headers": "X-Model" } });
    }
    let r = await callClaude(true);
    let d = await r.json();
    if (!r.ok && r.status === 400 && /thinking/i.test(d?.error?.message || "")) { r = await callClaude(false); d = await r.json(); }
    // Diagnóstico: tipos de bloque y longitud del texto (sin contenido)
    if (r.ok) console.log("claude", step, model, JSON.stringify((d.content || []).map((b: { type: string; text?: string }) => [b.type, b.text?.length ?? 0])), d?.usage?.output_tokens);
    const ms = Date.now() - t0;
    const code = r.status === 429 || r.status === 529 ? "rate_limited" : "provider_error";
    logCall({ ...base, model, status: r.ok ? (d?.stop_reason === "max_tokens" ? "truncated" : "ok") : code, http_status: r.status, latency_ms: ms, input_tokens: d?.usage?.input_tokens ?? null, output_tokens: d?.usage?.output_tokens ?? null });
    if (!r.ok) return json({ error: "Error del proveedor (Anthropic)", code, detail: d?.error?.message, status: r.status }, 502);
    const text = (d.content || []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("");
    if (step === "patient") logTurn(user.id, session_id, ctx, text);
    if (step === "eval") return json({ text: await finishEval(owner, session_id, ctx, text, extra), model, ms, incomplete: extra.incomplete === true });
    return json({ text, model, ms });
  } catch (e) {
    console.error(e);
    return json({ error: "Error interno" }, 500);
  }
});
