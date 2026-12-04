import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { allUsers, neverEntered, resendInfo, resendInvite } from "./invites.ts";

// Alta de participantes (solo administradores), listado de altas, reenvío de invitaciones y baja propia.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const authHeader = req.headers.get("Authorization") ?? "";
    const userClient = createClient(url, anon, { global: { headers: { Authorization: authHeader } } });
    const { data: { user } } = await userClient.auth.getUser(authHeader.replace("Bearer ", ""));
    if (!user) return json({ error: "Sesión no válida" }, 401);
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const { action, email, redirectTo } = await req.json();

    if (action === "delete_me") {
      const { error } = await admin.auth.admin.deleteUser(user.id);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    const { data: me } = await admin.from("profiles").select("is_admin").eq("id", user.id).single();
    if (!me?.is_admin) return json({ error: "Solo para administradores" }, 403);

    if (action === "invite") {
      const e = String(email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return json({ error: "Email no válido" }, 400);
      const { error } = await admin.auth.admin.inviteUserByEmail(e, redirectTo ? { redirectTo } : undefined);
      if (error) return json({ error: error.message }, 400);
      await admin.from("invite_resends").delete().eq("email", e);
      return json({ ok: true });
    }

    if (action === "resend") {
      const e = String(email || "").trim().toLowerCase();
      const u = (await allUsers(admin)).find(x => String(x.email || "").toLowerCase() === e);
      if (!u) return json({ error: "No existe ese participante" }, 404);
      const r = await resendInvite(admin, u, redirectTo || undefined);
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
    }

    if (action === "list") {
      const users = await allUsers(admin);
      const { data: profs } = await admin.from("profiles").select("id, pseudonym, role_label, consent_at, is_admin");
      const byId = new Map((profs || []).map((p) => [p.id, p]));
      const rs = await resendInfo(admin);
      return json({
        users: users.map((u) => {
          const r: any = rs.get(String(u.email || "").toLowerCase());
          return {
            email: u.email,
            invited_at: u.invited_at,
            last_sign_in_at: u.last_sign_in_at,
            confirmed: !!u.email_confirmed_at,
            pending: neverEntered(u),
            resends: r?.count || 0,
            resent_at: r?.last_at || null,
            resend_error: r?.last_error || null,
            ...(byId.get(u.id) || {}),
          };
        }),
      });
    }

    return json({ error: "Acción desconocida" }, 400);
  } catch (e) {
    return json({ error: "Error interno", detail: String(e) }, 500);
  }
});
