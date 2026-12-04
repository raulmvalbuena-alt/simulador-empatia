import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { allUsers, EXPIRED_AFTER_MS, MAX_AUTO, neverEntered, resendInfo, resendInvite } from "../admin/invites.ts";

// Tarea diaria (la lanza la base de datos con pg_cron): reenvía la invitación a quien no ha entrado
// 24 h después de la última, como máximo 2 veces. Pocas por pasada para no chocar con el límite de correos.
const PER_RUN = 5;
Deno.serve(async (req: Request) => {
  const secret = Deno.env.get("INVITE_CRON_SECRET") || "";
  if (!secret || req.headers.get("x-cron-secret") !== secret) return new Response("no", { status: 404 });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const [users, rs, { data: profs }] = await Promise.all([allUsers(admin), resendInfo(admin), admin.from("profiles").select("id, is_admin")]);
  const isAdmin = new Set((profs || []).filter((p: any) => p.is_admin).map((p: any) => p.id));
  const now = Date.now();
  const due = users.filter(u => {
    if (!neverEntered(u) || isAdmin.has(u.id) || !u.email) return false;
    const r: any = rs.get(String(u.email).toLowerCase());
    if ((r?.count || 0) >= MAX_AUTO) return false;
    const last = Math.max(Date.parse(u.invited_at || u.created_at || 0) || 0, Date.parse(r?.last_at || 0) || 0);
    return now - last > EXPIRED_AFTER_MS;
  }).slice(0, PER_RUN);
  const done: string[] = [], failed: string[] = [];
  for (const u of due) {
    const r = await resendInvite(admin, u);
    (r.ok ? done : failed).push(r.ok ? "ok" : String(r.error));
    await new Promise(res => setTimeout(res, 1500));
  }
  console.log("invite-maint", JSON.stringify({ due: due.length, ok: done.length, failed }));
  return new Response(JSON.stringify({ due: due.length, ok: done.length, failed: failed.length }), { headers: { "Content-Type": "application/json" } });
});
