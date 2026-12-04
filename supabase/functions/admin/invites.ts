// Reenvío de invitaciones a quien nunca ha entrado (lo usan el Panel de Docencia y la tarea diaria).
// deno-lint-ignore-file no-explicit-any
export const APP_URL = "https://raulmvalbuena-alt.github.io/simulador-empatia/";
export const MAX_AUTO = 2;               // reenvíos automáticos como máximo por persona
export const EXPIRED_AFTER_MS = 24 * 3600 * 1000; // a partir de aquí la invitación se considera caducada

export async function allUsers(admin: any) {
  const out: any[] = [];
  for (let page = 1; page < 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    out.push(...data.users);
    if (data.users.length < 200) break;
  }
  return out;
}
export const neverEntered = (u: any) => !u.last_sign_in_at && !u.email_confirmed_at;

export async function resendInfo(admin: any) {
  const { data } = await admin.from("invite_resends").select("email, count, last_at, last_error");
  return new Map((data || []).map((r: any) => [r.email, r]));
}

// Vuelve a mandar la invitación. Si el sistema no deja reinvitar a un usuario que ya existe, lo borra y lo invita
// de nuevo (nunca ha entrado: no hay nada suyo que perder) y conserva el estamento que le hubiera puesto Docencia.
export async function resendInvite(admin: any, u: any, redirectTo = APP_URL) {
  const email = String(u.email || "").toLowerCase();
  if (!email) return { ok: false, error: "Sin email" };
  if (!neverEntered(u)) return { ok: false, error: "Ya ha entrado: puede pedir un enlace desde la pantalla de entrada" };
  let { error } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo });
  if (error) {
    const { data: prof } = await admin.from("profiles").select("role_label, role_set_at").eq("id", u.id).maybeSingle();
    const del = await admin.auth.admin.deleteUser(u.id);
    if (del.error) return { ok: false, error: del.error.message };
    const re = await admin.auth.admin.inviteUserByEmail(email, { redirectTo });
    error = re.error;
    if (!error && prof?.role_label && re.data?.user?.id) {
      await admin.from("profiles").update({ role_label: prof.role_label, role_set_at: prof.role_set_at }).eq("id", re.data.user.id);
    }
  }
  const { data: prev } = await admin.from("invite_resends").select("count").eq("email", email).maybeSingle();
  await admin.from("invite_resends").upsert({ email, count: (prev?.count || 0) + (error ? 0 : 1), last_at: new Date().toISOString(), last_error: error ? error.message : null });
  return error ? { ok: false, error: error.message } : { ok: true };
}
