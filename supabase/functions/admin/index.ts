// Supabase Edge Function: "admin"
// Powers admin.html. Only emails listed in the ADMIN_EMAILS secret are allowed.
// Actions: whoami | overview | create_user | reset_password | delete_user

import { createClient } from "npm:@supabase/supabase-js@2";

// deno-lint-ignore-file no-explicit-any
declare const Deno: any;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function envKey(newVar: string, legacyVar: string): string {
  try {
    const raw = Deno.env.get(newVar);
    if (raw) {
      const o = JSON.parse(raw);
      const v = o.default ?? Object.values(o)[0];
      if (v) return String(v);
    }
  } catch (_) { /* fall through to legacy */ }
  return Deno.env.get(legacyVar)!;
}

async function listAllUsers(admin: any): Promise<any[]> {
  const all: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(error.message);
    const users = data?.users ?? [];
    all.push(...users);
    if (users.length < 200) break;
  }
  return all;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = envKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const service = envKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

    const db: any = createClient(url, anon, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
    const { data: ud, error: ue } = await db.auth.getUser();
    if (ue || !ud?.user) return json({ error: "Please log in again." }, 401);
    const me = ud.user;

    const admins = (Deno.env.get("ADMIN_EMAILS") ?? "").split(",").map((s: string) => s.trim().toLowerCase()).filter(Boolean);
    const isAdmin = admins.includes(String(me.email ?? "").toLowerCase());

    const body = await req.json().catch(() => ({}));
    if (body.action === "whoami") return json({ admin: isAdmin });
    if (!isAdmin) return json({ error: "Admins only." }, 403);

    const admin: any = createClient(url, service);
    const tz = Deno.env.get("ADMIN_TZ") ?? "Asia/Kolkata";

    switch (body.action) {
      case "overview": {
        const [stats, series, users, errs] = await Promise.all([
          admin.rpc("admin_user_stats", { p_tz: tz }),
          admin.rpc("admin_daily_series", { p_days: 30, p_tz: tz }),
          listAllUsers(admin),
          admin.from("api_log").select("created_at,user_id,action,model,error").eq("ok", false).order("created_at", { ascending: false }).limit(15),
        ]);
        if (stats.error) throw new Error("admin_user_stats: " + stats.error.message);
        if (series.error) throw new Error("admin_daily_series: " + series.error.message);
        if (errs.error) throw new Error("api_log: " + errs.error.message);
        const byId: any = {};
        (stats.data ?? []).forEach((s: any) => { byId[s.user_id] = s; });
        const emailById: any = {};
        users.forEach((u: any) => { emailById[u.id] = u.email; });
        const rows = users.map((u: any) => ({
          id: u.id, email: u.email, created_at: u.created_at, last_sign_in_at: u.last_sign_in_at,
          is_admin: admins.includes(String(u.email ?? "").toLowerCase()),
          ...(byId[u.id] ?? {}),
        }));
        const recentErrors = (errs.data ?? []).map((e: any) => ({ ...e, email: emailById[e.user_id] ?? "(deleted user)" }));
        return json({
          users: rows, series: series.data ?? [], recent_errors: recentErrors,
          config: {
            provider: (Deno.env.get("LLM_PROVIDER") ?? "gemini").toLowerCase(),
            model: Deno.env.get("LLM_MODEL") ?? Deno.env.get("GEMINI_MODEL") ?? "gemini-3.5-flash-lite",
            key_set: !!(Deno.env.get("LLM_API_KEY") ?? Deno.env.get("GEMINI_API_KEY")),
            daily_limit: Number(Deno.env.get("DAILY_LIMIT") ?? 80),
            price_in_per_m: Number(Deno.env.get("PRICE_IN_PER_M") ?? 0.30),
            price_out_per_m: Number(Deno.env.get("PRICE_OUT_PER_M") ?? 2.50),
            timezone: tz,
          },
        });
      }
      case "create_user": {
        const email = String(body.email ?? "").trim().toLowerCase();
        const password = String(body.password ?? "");
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Enter a valid email address." });
        if (password.length < 8) return json({ error: "The password must be at least 8 characters." });
        const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
        if (error) return json({ error: error.message });
        return json({ ok: true, id: data.user?.id });
      }
      case "reset_password": {
        const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
        if (!userId) return json({ error: "Missing or invalid user_id." }, 400);
        const password = String(body.password ?? "");
        if (password.length < 8) return json({ error: "The password must be at least 8 characters." });
        const { error } = await admin.auth.admin.updateUserById(userId, { password });
        if (error) return json({ error: error.message });
        return json({ ok: true });
      }
      case "delete_user": {
        const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
        if (!userId) return json({ error: "Missing or invalid user_id." }, 400);
        if (userId === me.id) return json({ error: "You cannot delete your own account here." });
        const { error } = await admin.auth.admin.deleteUser(userId);
        if (error) return json({ error: error.message });
        return json({ ok: true });
      }
      default: return json({ error: "Unknown action" }, 400);
    }
  } catch (e: any) {
    return json({ error: e?.message ?? String(e) });
  }
});
