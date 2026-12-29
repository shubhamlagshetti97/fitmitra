// Supabase Edge Function: "gemini"
// (The name is historical. It works with Gemini, OpenAI-style and Anthropic models. See README.)
// Holds the AI key as a secret, checks the logged-in user, enforces a daily limit, records every AI call,
// and runs: targets | analyse | plan_day. All data access uses the user's own login (RLS applies).

import { createClient } from "npm:@supabase/supabase-js@2";

// deno-lint-ignore-file no-explicit-any
declare const Deno: any;

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------- friendly errors ---------------- */

const MSG = {
  busy: "The AI service is very busy right now. Your data is saved. Please wait a minute and try again.",
  rate: "Too many AI requests at the moment. Please wait a minute and try again.",
  setup: "The AI service is not set up correctly. Please tell the admin.",
  model: "The AI model is not available right now. Please tell the admin.",
  reply: "The AI sent an answer we could not read. Please try again.",
  network: "We could not reach the AI service. Please try again in a moment.",
  unknown: "Something went wrong with the AI service. Please try again.",
};

class AppError extends Error {
  code: string; detail: string; retryable: boolean;
  constructor(code: string, message: string, detail = "", retryable = false) {
    super(message); this.name = "AppError"; this.code = code; this.detail = detail; this.retryable = retryable;
  }
}

function classify(status: number, text: string): AppError {
  const t = text.toLowerCase();
  const d = `${status} ${text.slice(0, 300)}`;
  if (status === 429 || t.includes("resource_exhausted") || t.includes("rate limit")) return new AppError("rate", MSG.rate, d, true);
  if ([500, 502, 503, 504, 529].includes(status) || t.includes("overloaded") || t.includes("high demand") || t.includes("unavailable"))
    return new AppError("busy", MSG.busy, d, true);
  if (status === 401 || status === 403 || (status === 400 && (t.includes("api key") || t.includes("api_key"))))
    return new AppError("setup", MSG.setup, d, false);
  if (status === 404) return new AppError("model", MSG.model, d, false);
  return new AppError("unknown", MSG.unknown, d, false);
}

/* ---------------- environment ---------------- */

// Supabase is replacing the old anon / service_role keys with publishable / secret keys.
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

interface Ctx { admin: any; uid: string; action: string; limit: number; quotaChecked?: boolean }

async function ensureQuota(ctx: Ctx) {
  if (ctx.quotaChecked) return;
  ctx.quotaChecked = true;
  const { data: allowed, error } = await ctx.admin.rpc("bump_usage", { p_user: ctx.uid, p_limit: ctx.limit });
  if (error) throw new Error(error.message);
  if (allowed === false) {
    throw new AppError("limit", `You have reached today's limit of ${ctx.limit} AI requests. Please try again tomorrow.`, "daily limit reached", false);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = envKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const service = envKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

    // Act as the logged-in user, so Row Level Security applies to every query
    const db: any = createClient(url, anon, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: userData, error: userErr } = await db.auth.getUser();
    if (userErr || !userData?.user) return json({ error: "Please log in again.", code: "auth" }, 401);
    const uid: string = userData.user.id;

    const body = await req.json().catch(() => ({}));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid JSON request body.", code: "bad_request" }, 400);
    }
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!["targets", "analyse", "plan_day"].includes(action)) {
      return json({ error: "Unknown action", code: "bad_request" }, 400);
    }

    const admin: any = createClient(url, service);
    const limit = Number(Deno.env.get("DAILY_LIMIT") ?? 80);
    const ctx: Ctx = { admin, uid, action, limit, quotaChecked: false };

    switch (action) {
      case "targets":
        return json(await doTargets(db, uid, ctx));
      case "analyse": {
        const logId = typeof body.log_id === "string" ? body.log_id.trim() : "";
        if (!logId) return json({ error: "Missing or invalid log_id.", code: "bad_request" }, 400);
        return json(await doAnalyse(db, uid, logId, ctx));
      }
      case "plan_day": {
        const dayIndex = Number(body.day_index);
        if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex > 6) {
          return json({ error: "Bad day index", code: "bad_request" }, 400);
        }
        return json(await doPlanDay(db, uid, dayIndex, ctx));
      }
      default:
        return json({ error: "Unknown action", code: "bad_request" }, 400);
    }
  } catch (e: any) {
    if (e instanceof AppError) return json({ error: e.message, code: e.code });
    const plain = e instanceof Error && e.name === "Error";
    return json({ error: plain ? e.message : MSG.unknown });
  }
});

/* ---------------- helpers ---------------- */

const num = (x: any) => { const n = Number(x); return isFinite(n) ? n : 0; };
const signed = (n: number) => (n > 0 ? "+" : "") + Math.round(n);

async function getProfile(db: any, uid: string) {
  const { data, error } = await db.from("profiles").select("*").eq("user_id", uid).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Please save your profile first.");
  return data;
}

function readProfile(row: any) {
  const d = row.data ?? {};
  const p = {
    name: d.name ?? "",
    age: num(d.age),
    gender: d.gender ?? "",
    height: num(d.height),
    weight: num(d.weight),
    targetWeight: num(d.target_weight),
    lifestyle: d.lifestyle ?? "",
    workoutDays: num(d.workout_days),
    workoutType: d.workout_type ?? "",
    workoutDurationMinutes: clamp(
      num(d.workout_duration_minutes) || 45,
      1,
      600,
    ),
    goal: d.goal ?? "",
    diet: d.diet ?? "",
    city: d.city ?? "",
    avoid: d.avoid ?? "",
    health: d.health ?? "",
  };
  const missing: string[] = [];
  if (!p.age) missing.push("Age");
  if (!p.gender) missing.push("Gender");
  if (!p.height) missing.push("Height");
  if (!p.weight) missing.push("Weight");
  if (!p.lifestyle) missing.push("Lifestyle");
  if (!p.goal) missing.push("Goal");
  if (!p.diet) missing.push("Diet type");
  if (missing.length) throw new Error("Please fill in your profile: " + missing.join(", "));
  return p;
}

/* ---------------- AI providers (change them with secrets only) ---------------- */
// Secrets:  LLM_PROVIDER = gemini (default) | openai | anthropic
//           LLM_API_KEY  (falls back to GEMINI_API_KEY)   LLM_MODEL (falls back to GEMINI_MODEL)
//           LLM_BASE_URL (only for OpenAI-compatible services such as OpenRouter or Groq)
//           LLM_JSON_MODE = off  (only if an OpenAI-compatible service rejects JSON mode)

interface ProviderResult { text: string; inTok: number; outTok: number }

const PER_ATTEMPT_TIMEOUT_MS = 25000;
const TOTAL_RETRY_BUDGET_MS = 50000;
const MAX_LLM_ATTEMPTS = 3;

async function post(url: string, headers: Record<string, string>, body: any, timeoutMs = PER_ATTEMPT_TIMEOUT_MS): Promise<{ status: number; text: string }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, text: await r.text() };
  } catch (e: any) {
    throw new AppError("network", MSG.network, String(e?.message ?? e), true);
  }
}

async function callGeminiApi(key: string, model: string, prompt: string, timeoutMs: number): Promise<ProviderResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const r = await post(url, { "x-goog-api-key": key }, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: "application/json", maxOutputTokens: 8192 },
  }, timeoutMs);
  if (r.status !== 200) throw classify(r.status, r.text);
  let data: any;
  try { data = JSON.parse(r.text); } catch { throw new AppError("reply", MSG.reply, r.text.slice(0, 200), true); }
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!parts) throw new AppError("reply", MSG.reply, "No candidates: " + r.text.slice(0, 200), true);
  const u = data.usageMetadata ?? {};
  return { text: parts.map((x: any) => x.text || "").join(""), inTok: num(u.promptTokenCount), outTok: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount) };
}

async function callOpenAiApi(key: string, model: string, prompt: string, timeoutMs: number): Promise<ProviderResult> {
  const base = (Deno.env.get("LLM_BASE_URL") ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const body: any = { model, messages: [{ role: "user", content: prompt }] };
  if ((Deno.env.get("LLM_JSON_MODE") ?? "on").toLowerCase() !== "off") body.response_format = { type: "json_object" };
  const r = await post(`${base}/chat/completions`, { Authorization: `Bearer ${key}` }, body, timeoutMs);
  if (r.status !== 200) throw classify(r.status, r.text);
  let data: any;
  try { data = JSON.parse(r.text); } catch { throw new AppError("reply", MSG.reply, r.text.slice(0, 200), true); }
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new AppError("reply", MSG.reply, "No content: " + r.text.slice(0, 200), true);
  return { text, inTok: num(data.usage?.prompt_tokens), outTok: num(data.usage?.completion_tokens) };
}

async function callAnthropicApi(key: string, model: string, prompt: string, timeoutMs: number): Promise<ProviderResult> {
  const r = await post("https://api.anthropic.com/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01" },
    { model, max_tokens: 8192, messages: [{ role: "user", content: prompt }] }, timeoutMs);
  if (r.status !== 200) throw classify(r.status, r.text);
  let data: any;
  try { data = JSON.parse(r.text); } catch { throw new AppError("reply", MSG.reply, r.text.slice(0, 200), true); }
  const text = (data?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  if (!text) throw new AppError("reply", MSG.reply, "No text: " + r.text.slice(0, 200), true);
  return { text, inTok: num(data.usage?.input_tokens), outTok: num(data.usage?.output_tokens) };
}

function parseJson(text: string): any {
  const clean = text.replace(/```json|```/g, "").trim();
  try { return JSON.parse(clean); } catch { /* try to find the object inside */ }
  const a = clean.indexOf("{"), b = clean.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(clean.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new AppError("reply", MSG.reply, "Unparseable: " + clean.slice(0, 200), true);
}

async function logCall(ctx: Ctx | undefined, row: any) {
  if (!ctx) return;
  try { await ctx.admin.from("api_log").insert({ user_id: ctx.uid, action: ctx.action, ...row }); } catch (_) { /* logging must never break the app */ }
}

async function callLLM(prompt: string, ctx?: Ctx): Promise<any> {
  const provider = (Deno.env.get("LLM_PROVIDER") ?? "gemini").toLowerCase();
  const key = Deno.env.get("LLM_API_KEY") ?? Deno.env.get("GEMINI_API_KEY");
  const model = Deno.env.get("LLM_MODEL") ?? Deno.env.get("GEMINI_MODEL") ?? "gemini-3.5-flash-lite";
  const t0 = Date.now();
  let last: AppError;
  if (!key) {
    last = new AppError("setup", MSG.setup, "No API key secret set (LLM_API_KEY or GEMINI_API_KEY)");
    await logCall(ctx, { ok: false, model, ms: 0, error: `${last.code}: ${last.detail}` });
    throw last;
  }
  last = new AppError("unknown", MSG.unknown);
  let totalInTok = 0;
  let totalOutTok = 0;
  for (let i = 0; i < MAX_LLM_ATTEMPTS; i++) {
    const remaining = TOTAL_RETRY_BUDGET_MS - (Date.now() - t0);
    if (remaining <= 2000) {
      if (last.code === "unknown") last = new AppError("network", MSG.network, "Total retry budget exhausted", false);
      break;
    }
    const timeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remaining);
    let r: ProviderResult | null = null;
    try {
      r = provider === "openai" ? await callOpenAiApi(key, model, prompt, timeoutMs)
        : provider === "anthropic" ? await callAnthropicApi(key, model, prompt, timeoutMs)
        : await callGeminiApi(key, model, prompt, timeoutMs);
      totalInTok += r.inTok;
      totalOutTok += r.outTok;
      const parsed = parseJson(r.text);
      await logCall(ctx, { ok: true, model, input_tokens: totalInTok, output_tokens: totalOutTok, ms: Date.now() - t0 });
      return parsed;
    } catch (e: any) {
      last = e instanceof AppError ? e : new AppError("network", MSG.network, String(e?.message ?? e), true);
      if (!last.retryable || i === MAX_LLM_ATTEMPTS - 1) break;
      const delay = 1500 * (i + 1) + Math.random() * 500;
      if (delay + 4000 >= TOTAL_RETRY_BUDGET_MS - (Date.now() - t0)) break;
      await sleep(delay);
    }
  }
  await logCall(ctx, { ok: false, model, input_tokens: totalInTok, output_tokens: totalOutTok, ms: Date.now() - t0, error: `${last.code}: ${last.detail}`.slice(0, 500) });
  throw last;
}

/* ---------------- targets ---------------- */

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function workoutClass(category: string): string {
  const value = String(category || "")
    .trim()
    .toLowerCase();
  if (!value) return "unknown";
  if (value === "rest day") return "rest";
  if (
    value.includes("mixed") ||
    (value.includes("strength") && value.includes("cardio"))
  )
    return "mixed";
  if (
    value === "cardio" ||
    value.includes("running") ||
    value.includes("cycling")
  )
    return "cardio";
  if (
    [
      "chest + triceps",
      "back + biceps",
      "shoulders + legs",
      "full body",
      "core / abs",
    ].includes(value)
  )
    return "strength";
  return "other";
}

function linearWeightSlope(rows: any[]): number | null {
  const points = rows
    .filter((r) => r.weight_kg !== null && r.weight_kg !== undefined)
    .map((r) => ({
      x: Date.parse(r.measured_on + "T00:00:00Z") / 86400000,
      y: num(r.weight_kg),
    }))
    .sort((a, b) => a.x - b.x);
  if (points.length < 4 || points[points.length - 1].x - points[0].x < 21)
    return null;
  const mx = points.reduce((a, p) => a + p.x, 0) / points.length;
  const my = points.reduce((a, p) => a + p.y, 0) / points.length;
  const denom = points.reduce((a, p) => a + (p.x - mx) ** 2, 0);
  if (!denom) return null;
  return points.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / denom;
}

function buildActivityAssessment(
  p: any,
  logRows: any[],
  measurementRows: any[],
): any {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 27 * 86400000)
    .toISOString()
    .slice(0, 10);
  const recent = logRows.filter((r) => r.log_date >= cutoff);
  const sessions = recent.filter((r) => {
    const category = workoutClass(r.workout);
    const status = r.workout_status || (r.workout ? "completed" : ""); // legacy free-text entries remain usable
    return status === "completed" && category !== "rest" && !!r.workout;
  });
  const classCounts = sessions.reduce(
    (counts: any, r) => {
      const kind = workoutClass(r.workout);
      counts[kind] = (counts[kind] || 0) + 1;
      return counts;
    },
    { strength: 0, cardio: 0, mixed: 0, other: 0 },
  );
  const durations = sessions
    .map((r) => num(r.workout_duration_minutes))
    .filter((v) => v > 0);
  const rpes = sessions
    .map((r) => num(r.workout_rpe))
    .filter((v) => v >= 1 && v <= 10);
  const coverageDays = new Set(recent.map((r) => r.log_date)).size;
  const actualDaysPerWeek = sessions.length / 4;
  const plannedDays = clamp(num(p.workoutDays), 0, 7);
  const historyUsed = coverageDays >= 21;
  const effectiveWorkoutDays = historyUsed
    ? plannedDays * 0.5 + actualDaysPerWeek * 0.5
    : plannedDays;

  const analysed = recent.filter(
    (r) =>
      r.status === "done" &&
      r.analysis &&
      !r.analysis.error &&
      num(r.analysis.calories) > 0,
  );
  const intakeAverage = analysed.length
    ? analysed.reduce((sum, r) => sum + num(r.analysis.calories), 0) /
      analysed.length
    : null;
  const trendRows = measurementRows.filter((r) => r.measured_on >= cutoff);
  const weightSlope = linearWeightSlope(trendRows);
  const calibrationEligible =
    analysed.length >= 21 && weightSlope !== null && intakeAverage !== null;

  return {
    window_days: 28,
    logged_days: coverageDays,
    completed_workouts: sessions.length,
    workout_class_counts: classCounts,
    actual_workout_days_per_week: Math.round(actualDaysPerWeek * 10) / 10,
    average_workout_duration_minutes: durations.length
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : null,
    average_rpe: rpes.length
      ? Math.round((rpes.reduce((a, b) => a + b, 0) / rpes.length) * 10) / 10
      : null,
    workout_history_used: historyUsed,
    effective_workout_days_per_week: Math.round(effectiveWorkoutDays * 10) / 10,
    analysed_food_logs: analysed.length,
    average_logged_intake_kcal:
      intakeAverage === null ? null : Math.round(intakeAverage),
    weight_trend_kg_per_week:
      weightSlope === null ? null : Math.round(weightSlope * 7 * 100) / 100,
    calibration_eligible: calibrationEligible,
    calibration_applied: false,
    calibration_status: calibrationEligible ? "eligible" : "insufficient_data",
    calibration_method:
      "28-day logged-intake average plus linear weight trend; minimum 21 analysed food logs and 4 weight measurements spanning at least 21 days",
    data_quality_note:
      "Food intake values are AI estimates. Trend calibration is indicative and is not a medical or laboratory measurement.",
  };
}

function plannedDaysForAssumptions(p: any): number {
  return clamp(num(p.workoutDays), 0, 7);
}

function computeTargets(p: any, activity: any) {
  let bmr = 10 * p.weight + 6.25 * p.height - 5 * p.age;
  bmr += p.gender === "Male" ? 5 : p.gender === "Female" ? -161 : -78;

  const ls = String(p.lifestyle);
  const base = ls.startsWith("Sedentary")
    ? 1.2
    : ls.startsWith("Lightly")
      ? 1.3
      : ls.startsWith("Moderately")
        ? 1.4
        : 1.5;
  const workoutDays = clamp(
    num(activity?.effective_workout_days_per_week ?? p.workoutDays),
    0,
    7,
  );
  const plannedDuration = num(p.workoutDurationMinutes) || 45;
  const useActualDuration =
    !!activity?.workout_history_used &&
    num(activity?.average_workout_duration_minutes) > 0;
  const durationUsed = useActualDuration
    ? num(activity.average_workout_duration_minutes)
    : plannedDuration;
  const durationFactor = clamp(durationUsed / 45, 0.5, 1.5);
  const factor = Math.min(base + workoutDays * 0.04 * durationFactor, 1.9);
  const formulaTdee = bmr * factor;
  let tdee = formulaTdee;
  if (
    activity?.calibration_eligible &&
    Number.isFinite(activity.average_logged_intake_kcal) &&
    Number.isFinite(activity.weight_trend_kg_per_week)
  ) {
    const observedTdee =
      activity.average_logged_intake_kcal -
      activity.weight_trend_kg_per_week * (7700 / 7);
    const boundedObserved = clamp(
      observedTdee,
      formulaTdee * 0.8,
      formulaTdee * 1.2,
    );
    tdee = formulaTdee * 0.75 + boundedObserved * 0.25;
    activity.calibration_applied = true;
    activity.calibration_status = "applied_with_25_percent_blend";
    activity.formula_tdee_kcal = Math.round(formulaTdee);
    activity.observed_trend_tdee_kcal = Math.round(boundedObserved);
  } else {
    activity.formula_tdee_kcal = Math.round(formulaTdee);
  }
  activity.activity_multiplier = Math.round(factor * 1000) / 1000;
  activity.base_lifestyle_multiplier = base;
  activity.planned_workout_days_per_week = plannedDaysForAssumptions(p);
  activity.effective_workout_days_per_week = Math.round(workoutDays * 10) / 10;
  activity.planned_workout_type = String(p.workoutType || "not specified");
  activity.planned_workout_duration_minutes = plannedDuration;
  activity.duration_used_minutes = durationUsed;
  activity.duration_basis = useActualDuration
    ? "actual_history"
    : "planned_assumption";
  activity.duration_factor = Math.round(durationFactor * 100) / 100;

  let adj = 1,
    gPerKg = 1.4;
  const goal = String(p.goal);
  if (goal.startsWith("Fat")) {
    adj = 0.8;
    gPerKg = 1.8;
  } else if (goal.startsWith("Muscle")) {
    adj = 1.1;
    gPerKg = 1.8;
  } else if (goal.startsWith("Body")) {
    adj = 0.95;
    gPerKg = 1.8;
  }

  // Reference weight for protein: target weight if lower, else adjusted weight when BMI >= 25
  const h = p.height / 100;
  const bmi = p.weight / (h * h);
  const ibw = 25 * h * h;
  let ref = p.weight;
  if (p.targetWeight > 0 && p.targetWeight < p.weight) ref = p.targetWeight;
  else if (bmi >= 25) ref = ibw + 0.25 * (p.weight - ibw);
  ref = Math.round(ref);

  const floor = p.gender === "Female" ? 1200 : 1500;
  const calories = Math.max(Math.round((tdee * adj) / 10) * 10, floor);
  const protein = Math.min(
    Math.round(ref * gPerKg),
    Math.round((calories * 0.35) / 4),
  );
  const fat = Math.round((calories * 0.25) / 9);
  const carbs = Math.max(Math.round((calories - protein * 4 - fat * 9) / 4), 0);
  const fibre = Math.round((calories / 1000) * 14);
  const water =
    Math.round(Math.min(Math.max(p.weight * 0.033, 2), 3.5) * 10) / 10;
  return {
    bmr: Math.round(bmr),
    tdee: Math.round(tdee),
    calories,
    protein,
    carbs,
    fat,
    fibre,
    water,
    ref,
  };
}

async function doTargets(db: any, uid: string, ctx: Ctx) {
  const row = await getProfile(db, uid);
  const p = readProfile(row);
  const since = new Date(Date.now() - 41 * 86400000).toISOString().slice(0, 10);
  const [logsResult, measuresResult] = await Promise.all([
    db
      .from("logs")
      .select(
        "log_date,workout,workout_status,workout_duration_minutes,workout_rpe,status,analysis",
      )
      .eq("user_id", uid)
      .gte("log_date", since)
      .order("log_date", { ascending: true })
      .limit(500),
    db
      .from("measurements")
      .select("measured_on,weight_kg")
      .eq("user_id", uid)
      .gte("measured_on", since)
      .order("measured_on", { ascending: true })
      .limit(100),
  ]);
  if (logsResult.error) throw new Error(logsResult.error.message);
  if (measuresResult.error) throw new Error(measuresResult.error.message);
  const activity = buildActivityAssessment(
    p,
    logsResult.data ?? [],
    measuresResult.data ?? [],
  );
  const t = { ...computeTargets(p, activity), activity_assessment: activity };

  const prompt = `You are a nutritionist for Indian users. Give daily micronutrient targets for this person using ICMR-NIN / RDA values, adjusted for age, sex, goal and health notes.
Person: ${JSON.stringify(p)}
Daily calorie target: ${t.calories} kcal.
Include at least: Iron, Calcium, Vitamin B12, Vitamin D, Vitamin C, Vitamin A, Folate, Magnesium, Potassium, Zinc, Sodium (upper limit), Omega-3.
For "sources" list 3-4 foods easily available in ${p.city || "India"} that fit a ${p.diet} diet and avoid: ${p.avoid || "none"}.
Reply ONLY with JSON: {"micros":[{"name":"","target":0,"unit":"","sources":""}],"note":""}`;

  await ensureQuota(ctx);
  const res = await callLLM(prompt, ctx);
  const targets = { ...t, micros: res.micros ?? [], note: res.note ?? "", micros_data_status: "ai_estimated_not_database_verified", generated_at: new Date().toISOString() };
  const { error } = await db.from("profiles")
    .update({ targets, updated_at: new Date().toISOString() }).eq("user_id", uid);
  if (error) throw new Error(error.message);
  return { targets };
}

function microsText(targets: any): string {
  return (targets?.micros ?? []).filter((m: any) => m.name).map((m: any) => `${m.name}: ${m.target} ${m.unit}`).join("; ");
}

/* ---------------- weekly pattern ---------------- */

function readPattern(row: any) {
  const stored = Array.isArray(row.pattern) ? row.pattern : [];
  return DAYS.map((name, i) => {
    const s = stored[i] ?? {};
    const m = s.modes ?? {};
    return {
      name,
      type: s.type || "Flexible",
      modes: { Breakfast: m.Breakfast || "Normal", Lunch: m.Lunch || "Normal", Dinner: m.Dinner || "Normal" } as any,
      notes: s.notes || "",
    };
  });
}

function distributeTargets(pattern: any[], t: any, p: any) {
  // Preserve the weekly calorie budget while assigning 85% of the baseline
  // to fasting days and distributing the balance across non-fasting days.
  const floor = p.gender === "Female" ? 1200 : 1500;
  const fastCount = pattern.filter((d) => d.type === "Fasting").length;
  const fastFactor = fastCount > 0 && fastCount < 7 ? 0.85 : 1;
  const normalFactor = fastCount > 0 && fastCount < 7
    ? (7 - fastCount * fastFactor) / (7 - fastCount) : 1;
  const weeklyBudget = Math.round(num(t.calories) * 7);
  const raw = pattern.map((d) => num(t.calories) * (d.type === "Fasting" ? fastFactor : normalFactor));
  let kcal = raw.map((v) => Math.max(Math.round(v / 10) * 10, floor));

  // Correct rounding drift in 10-kcal units. If the safety floors make the
  // original weekly budget mathematically impossible, keep the floors and
  // expose that constraint instead of silently hiding it.
  let delta = weeklyBudget - kcal.reduce((a, b) => a + b, 0);
  const eligible = pattern.map((d, i) => d.type === "Fasting" ? -1 : i).filter((i) => i >= 0);
  const recipients = eligible.length ? eligible : pattern.map((_, i) => i);
  let cursor = 0;
  while (Math.abs(delta) >= 10 && recipients.length && cursor < 10000) {
    const i = recipients[cursor % recipients.length];
    if (delta > 0) { kcal[i] += 10; delta -= 10; }
    else if (kcal[i] - 10 >= floor) { kcal[i] -= 10; delta += 10; }
    else if (recipients.every((j) => kcal[j] - 10 < floor)) break;
    cursor++;
  }

  const proteinFast = 0.8;
  const proteinNormal = fastCount > 0 && fastCount < 7
    ? (7 - fastCount * proteinFast) / (7 - fastCount) : 1;
  return pattern.map((d, i) => {
    const proteinFactor = d.type === "Fasting" ? proteinFast : proteinNormal;
    const protein = Math.max(0, Math.round(num(t.protein) * proteinFactor));
    const fat = Math.round((kcal[i] * 0.25) / 9);
    const carbs = Math.max(0, Math.round((kcal[i] - protein * 4 - fat * 9) / 4));
    return {
      kcal: kcal[i], protein, carbs, fat,
      fibre: Math.round((kcal[i] / 1000) * 14),
      weekly_budget_kcal: weeklyBudget,
      weekly_assigned_kcal: kcal.reduce((a, b) => a + b, 0),
      weekly_budget_limited: kcal.reduce((a, b) => a + b, 0) > weeklyBudget,
    };
  });
}

function mealBudgets(planned: any[], target: any) {
  const weights = planned.map((m) => m.mode === "Light" || m.mode === "Light fasting food" ? 0.5 : 1);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  return planned.map((m, i) => ({
    meal: m.meal, mode: m.mode,
    kcal: Math.round(target.kcal * weights[i] / totalWeight),
    protein_g: Math.round(target.protein * weights[i] / totalWeight),
  }));
}

function normaliseMealResult(result: any, mealList: any[]) {
  const byName: any = {};
  (Array.isArray(result?.meals) ? result.meals : []).forEach((m: any) => { byName[String(m.meal ?? "").trim().toLowerCase()] = m; });
  const total = { kcal: 0, p: 0, c: 0, f: 0, fi: 0 };
  let incomplete = false;
  const meals = mealList.map((m) => {
    if (m.mode === "Skip") return { meal: m.meal, mode: m.mode, skipped: true, items: [], totals: null, note: "" };
    const r = byName[m.meal.toLowerCase()];
    if (!r || !Array.isArray(r.items) || !r.items.length) {
      incomplete = true;
      return { meal: m.meal, mode: m.mode, skipped: false, items: [], totals: null, note: "Meal details were not returned" };
    }
    const items = r.items.map((i: any) => ({
      name: String(i.name ?? "").trim(), portion: String(i.portion ?? "").trim(),
      food_state: ["raw", "cooked", "dry", "as_sold", "as_served", "unknown"].includes(String(i.food_state ?? "").toLowerCase()) ? String(i.food_state).toLowerCase() : "unknown",
      quantity_g: Number.isFinite(Number(i.quantity_g)) && Number(i.quantity_g) > 0 ? Number(i.quantity_g) : null,
      kcal: num(i.kcal), protein_g: num(i.protein_g), carbs_g: num(i.carbs_g), fat_g: num(i.fat_g), fibre_g: num(i.fibre_g),
    }));
    if (items.some((i: any) => !i.name || !i.portion || [i.kcal, i.protein_g, i.carbs_g, i.fat_g, i.fibre_g].some((v: any) => !Number.isFinite(v) || v < 0))) incomplete = true;
    const sum = { kcal: 0, p: 0, c: 0, f: 0, fi: 0 };
    items.forEach((i: any) => { sum.kcal += i.kcal; sum.p += i.protein_g; sum.c += i.carbs_g; sum.f += i.fat_g; sum.fi += i.fibre_g; });
    (Object.keys(total) as (keyof typeof total)[]).forEach((k) => { total[k] += sum[k]; });
    return { meal: m.meal, mode: m.mode, skipped: false, items,
      totals: { kcal: Math.round(sum.kcal), p: Math.round(sum.p), c: Math.round(sum.c), f: Math.round(sum.f), fi: Math.round(sum.fi) },
      note: String(r.note ?? "") };
  });
  return { meals, total: { kcal: Math.round(total.kcal), p: Math.round(total.p), c: Math.round(total.c), f: Math.round(total.f), fi: Math.round(total.fi) }, incomplete };
}

function mealCorrectionPrompt(p: any, target: any, planned: any[], result: any, totals: any) {
  return `Correct this one-day Indian meal plan. Keep the same diet rules, foods where possible, meal slots and user preferences. Adjust portions and food quantities only as needed.

Daily target: ${target.kcal} kcal, protein ${target.protein} g, carbs ${target.carbs} g, fat ${target.fat} g, fibre ${target.fibre} g.
Current calculated total: ${totals.kcal} kcal, protein ${totals.p} g, carbs ${totals.c} g, fat ${totals.f} g.
Allowed meal slots: ${JSON.stringify(planned)}
Current plan: ${JSON.stringify(result.meals ?? [])}

Rules: return every requested meal slot exactly once; every food item needs a specific portion, non-negative numeric nutrition values, food_state (raw, cooked, dry, as_sold or as_served) and quantity_g when a reliable gram weight is known. Do not invent gram conversions. Keep daily calories within ${Math.round(target.kcal * 0.95)}-${Math.round(target.kcal * 1.05)} kcal when the meal pattern permits. Do not add food to skipped meals, do not violate dietary restrictions, and do not create unrealistic portions. Keep protein reasonably close to target. Ensure each item's calorie value is reasonably consistent with its macros (approximately 4 kcal/g protein, 4 kcal/g carbohydrate and 9 kcal/g fat; differences can occur due to fibre, food-specific energy factors and rounding). Mark nutrient numbers as estimates, not database-verified values. If the meal pattern makes the target impractical, return a realistic plan and explain why in day_note. Reply ONLY with JSON in the same structure: {"meals":[{"meal":"Lunch","items":[{"name":"","portion":"","food_state":"raw|cooked|dry|as_sold|as_served|unknown","quantity_g":0,"kcal":0,"protein_g":0,"carbs_g":0,"fat_g":0,"fibre_g":0}],"note":""}],"micros_text":"","day_note":""}`;
}

/* ---------------- meal plan (one day per call) ---------------- */

function buildMealList(day: any, snacks: number) {
  const list: any[] = [{ meal: "Breakfast", mode: day.modes.Breakfast }, { meal: "Lunch", mode: day.modes.Lunch }];
  for (let i = 1; i <= snacks; i++) list.push({ meal: "Snack " + i, mode: "Light" });
  list.push({ meal: "Dinner", mode: day.modes.Dinner });
  return list;
}

function buildDayPrompt(p: any, day: any, planned: any[], target: any, prefs: any, micros: string) {
  return `You are a nutritionist for Indian users. Plan ONE day of meals.

Person: ${p.gender}, ${p.age} y, ${p.height} cm, ${p.weight} kg, goal: ${p.goal}, diet type: ${p.diet}, location: ${p.city}.
Avoids / allergies: ${p.avoid || "none"}. Dislikes: ${prefs.dislike || "none"}. Health: ${p.health || "none"}.
Foods the person usually eats or can get easily: ${prefs.usual || "not specified, use common local foods"}.
Fasting foods the person eats: ${prefs.fasting || "not specified, use common Indian fasting foods"}.
Daily budget (INR): ${prefs.budget || "not specified"}.

Day: ${day.name}. Day type: ${day.type}. Notes from the person: ${day.notes || "none"}.
Targets for this day: ${target.kcal} kcal, protein ${target.protein} g, carbs ${target.carbs} g, fat ${target.fat} g, fibre ${target.fibre} g.
Daily micronutrient targets: ${micros}

Meals to plan, in order (skipped meals are not listed), including their calorie and protein budgets:
${JSON.stringify(mealBudgets(planned, target))}

Rules:
- Day type rules: Veg = no meat, fish or eggs. Egg day = eggs allowed, no meat or fish. Non-veg = any food allowed by the diet type. Fasting = follow the meal modes below. Flexible = anything allowed by the diet type.
- The person's diet type always wins: never include foods their diet type excludes, even if the day type would allow them. The diet type "Both veg and non-veg" means the person eats everything, so the day type alone decides what is allowed.
- Meal modes: Normal = a full regular meal. Light = about half a normal meal. Light fasting food = a small meal made ONLY from the fasting foods list.
- Prefer foods from the usual list. You may add other common foods available in ${p.city || "India"}. Never use disliked or avoided foods.
- If some meals are light or skipped, put most of the protein in the biggest meal.
- Every item needs an exact portion and its own nutrition numbers. Include food_state for every item: raw, cooked, dry, as_sold, or as_served. Include quantity_g when a gram weight is known; do not invent a gram conversion for vague household portions.
- Treat the daily calorie target as a firm planning constraint, not a vague aim. Keep the daily total within 95–105% of target whenever the selected meal pattern permits. Follow the per-meal calorie and protein budgets supplied above (within about 10%). Do not exceed the daily target merely to increase protein. Keep portions realistic and no single meal above about 1000 kcal. If skipped/light meals or dietary restrictions make the target impractical, stay realistic and explain the limitation in day_note. Make item calories and macros internally consistent (approximately 4 kcal/g protein, 4 kcal/g carbs and 9 kcal/g fat, allowing small differences for fibre and rounding).
- Give a rough AI-generated estimate of key micronutrients for the whole day, as percent of the provided targets. Do not imply these estimates are verified food-database values.

Reply ONLY with JSON:
{"meals":[{"meal":"Lunch","items":[{"name":"","portion":"","food_state":"raw|cooked|dry|as_sold|as_served|unknown","quantity_g":0,"kcal":0,"protein_g":0,"carbs_g":0,"fat_g":0,"fibre_g":0}],"note":""}],"micros_text":"Iron 8 mg (42%), Calcium 700 mg (70%)...","day_note":""}`;
}

// A non-empty string is not sufficient: require several recognisable nutrient/value pairs.
// This is a completeness check for AI output, not a clinical validation of the values.
function hasUsableMicronutrientText(value: any): boolean {
  const text = String(value ?? "").trim();
  if (text.length < 20) return false;
  const nutrientPattern = /(?:iron|calcium|magnesium|potassium|zinc|sodium|folate|fibre|fiber|vitamin\s*[abcdekb][0-9]*|omega[- ]?3)\s*[:：-]?\s*\d+(?:\.\d+)?\s*(?:mg|mcg|µg|μg|g|iu)\b/gi;
  const matches = text.match(nutrientPattern) ?? [];
  return matches.length >= 3;
}

async function ensureMicronutrientText(result: any, targetsText: string, ctx: Ctx): Promise<{ text: string; status: string }> {
  const initial = String(result?.micros_text ?? "").trim();
  if (hasUsableMicronutrientText(initial)) return { text: initial, status: "ai_estimated_returned" };

  // One focused repair call. Failure must not discard an otherwise usable meal plan.
  try {
    const repaired = await callLLM(`Return micronutrient estimates ONLY for this already-generated day's meals. Do not change or invent meals. Use the supplied daily reference targets and estimate plausible totals from the foods and portions. If a value cannot be estimated responsibly, omit it rather than fabricate it. Return ONLY JSON in this exact shape: {"micros_text":"Iron 8 mg (42%), Calcium 700 mg (70%), ..."}. Include at least 6 relevant nutrients when reasonably estimable, with amount, unit and percentage only when a reference target is supplied. Label these as AI estimates, not database-verified values.\nDaily reference targets: ${targetsText}\nMeals: ${JSON.stringify(result?.meals ?? [])}`, ctx);
    const repairedText = String(repaired?.micros_text ?? "").trim();
    if (hasUsableMicronutrientText(repairedText)) return { text: repairedText, status: "ai_estimated_repaired" };
  } catch (error) {
    // Keep meal generation successful; the UI will clearly show that micronutrients are unavailable.
  }
  return { text: "", status: "unavailable" };
}

async function doPlanDay(db: any, uid: string, dayIndex: number, ctx: Ctx) {
  if (!(dayIndex >= 0 && dayIndex <= 6)) throw new Error("Bad day index");
  const row = await getProfile(db, uid);
  const p = readProfile(row);
  if (!row.targets) throw new Error("Generate your targets in the Targets tab first.");
  const pattern = readPattern(row);
  const prefsRaw = row.prefs ?? {};
  const prefs = {
    usual: String(prefsRaw.usual ?? ""), fasting: String(prefsRaw.fasting ?? ""),
    dislike: String(prefsRaw.dislike ?? ""), snacks: Math.min(Math.max(num(prefsRaw.snacks), 0), 3),
    budget: prefsRaw.budget ?? "",
  };
  const dayTargets = distributeTargets(pattern, row.targets, p);
  const day = pattern[dayIndex];
  const target = dayTargets[dayIndex];

  const mealList = buildMealList(day, prefs.snacks);
  const planned = mealList.filter((m) => m.mode !== "Skip");
  if (planned.length) await ensureQuota(ctx);
  let result: any = planned.length
    ? await callLLM(buildDayPrompt(p, day, planned, target, prefs, microsText(row.targets)), ctx)
    : { meals: [], micros_text: "", day_note: "All meals skipped" };
  let calculated = normaliseMealResult(result, mealList);
  const upper = target.kcal * 1.05;
  const lower = target.kcal * 0.95;
  let correctionAttempted = false;
  if (planned.length && (calculated.total.kcal > upper || calculated.incomplete)) {
    correctionAttempted = true;
    const corrected = await callLLM(mealCorrectionPrompt(p, target, planned, result, calculated.total), ctx);
    const candidate = normaliseMealResult(corrected, mealList);
    // Prefer the corrected result only when it is complete and closer to the target.
    const oldScore = Math.abs(calculated.total.kcal - target.kcal) + (calculated.incomplete ? target.kcal : 0);
    const newScore = Math.abs(candidate.total.kcal - target.kcal) + (candidate.incomplete ? target.kcal : 0);
    if (newScore < oldScore) { result = corrected; calculated = candidate; }
  }
  const micronutrients = planned.length
    ? await ensureMicronutrientText(result, microsText(row.targets), ctx)
    : { text: "", status: "not_applicable" };
  const withinTolerance = calculated.total.kcal >= lower && calculated.total.kcal <= upper;
  const itemEnergyChecks = calculated.meals.flatMap((m: any) => (m.items ?? []).map((i: any) => {
    const macroKcal = i.protein_g * 4 + i.carbs_g * 4 + i.fat_g * 9;
    const deltaPct = i.kcal > 0 ? Math.abs(macroKcal - i.kcal) / i.kcal * 100 : (macroKcal > 0 ? 100 : 0);
    return {
      meal: m.meal,
      food: i.name,
      portion: i.portion,
      food_state: i.food_state,
      quantity_g: i.quantity_g,
      declared_kcal: i.kcal,
      macro_kcal: Math.round(macroKcal),
      protein_g: i.protein_g,
      carbs_g: i.carbs_g,
      fat_g: i.fat_g,
      delta_pct: Math.round(deltaPct * 10) / 10,
      mismatch: deltaPct > 15,
    };
  }));
  const macroEnergy = calculated.total.p * 4 + calculated.total.c * 4 + calculated.total.f * 9;
  const macroEnergyMismatch = calculated.total.kcal > 0 && Math.abs(macroEnergy - calculated.total.kcal) / calculated.total.kcal > 0.15;
  const itemEnergyMismatches = itemEnergyChecks.filter((x: any) => x.mismatch);
  const validation = {
    status: calculated.incomplete ? "incomplete" : withinTolerance ? "within_tolerance" : calculated.total.kcal > upper ? "over_target" : "under_target",
    target_kcal: target.kcal, actual_kcal: calculated.total.kcal,
    difference_kcal: calculated.total.kcal - target.kcal,
    tolerance_percent: 5, correction_attempted: correctionAttempted,
    macro_energy_mismatch: macroEnergyMismatch,
    item_energy_checks: itemEnergyChecks,
    item_energy_mismatch_count: itemEnergyMismatches.length,
    food_state_unknown_count: calculated.meals.reduce((n: number, m: any) => n + (m.items ?? []).filter((i: any) => i.food_state === "unknown").length, 0),
    nutrition_data_status: "ai_estimated_not_database_verified",
  };
  const notes: string[] = [];
  if (calculated.incomplete) notes.push("Some meal details are missing. Review this plan before following it.");
  if (calculated.total.kcal > upper) notes.push(`This plan is ${Math.round(calculated.total.kcal - target.kcal)} kcal above the daily target even after a correction attempt. Review portions before following it.`);
  else if (calculated.total.kcal < lower && planned.length) notes.push(`This plan is ${Math.round(target.kcal - calculated.total.kcal)} kcal below the daily target. This may be intentional for the selected meal pattern; review the portions and day note.`);
  if (macroEnergyMismatch) notes.push("The daily calorie total and macro-derived energy differ materially. Nutrition values are estimates and need review.");
  if (itemEnergyMismatches.length) notes.push(`${itemEnergyMismatches.length} food item(s) have calorie values differing from their macro-derived energy by more than 15%. Review these ingredients and portions.`);
  if (validation.food_state_unknown_count > 0) notes.push(`${validation.food_state_unknown_count} food item(s) do not clearly specify whether the quantity is raw, cooked, dry or as served.`);
  notes.push("Food nutrient values and micronutrient estimates are AI-generated and have not been verified against a licensed food-composition database.");
  if (target.weekly_budget_limited) notes.push("Daily minimum calorie floors make the original weekly calorie budget impossible to preserve for this pattern.");
  if (result.day_note) notes.push(String(result.day_note));

  const dayObj = {
    name: day.name, type: day.type, notes: day.notes, target,
    meals: calculated.meals,
    total: calculated.total,
    validation,
    micros_text: micronutrients.text,
    micros_status: micronutrients.status,
    day_note: notes.join(" "),
    gap: `calories ${signed(calculated.total.kcal - target.kcal)}, protein ${signed(calculated.total.p - target.protein)} g`,
  };

  // Merge into the user's plan: only this day is replaced, other days stay as they are
  let days: any[] = Array(7).fill(null);
  const { data: existing } = await db.from("meal_plans").select("plan").eq("user_id", uid).maybeSingle();
  if (Array.isArray(existing?.plan?.days)) days = existing.plan.days;
  days[dayIndex] = dayObj;
  const { error } = await db.from("meal_plans").upsert({
    user_id: uid, plan: { days, generated_at: new Date().toISOString() }, updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
  return { day: dayObj };
}

/* ---------------- daily analysis ---------------- */

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);
}

// rows: newest first
function measurementsText(rows: any[]): string {
  if (!rows.length) return "No body measurements logged.";
  const lines = rows.slice(0, 10).map((r) =>
    `${r.measured_on}: weight ${r.weight_kg ?? "not logged"} kg, waist ${r.waist_cm ?? "not logged"} cm`);
  const trend = (key: string, unit: string, label: string) => {
    const v = rows.filter((r) => r[key] !== null && r[key] !== undefined);
    if (v.length < 2) return "";
    const newest = v[0], oldest = v[v.length - 1];
    const days = daysBetween(newest.measured_on, oldest.measured_on);
    if (days < 5) return "";
    const delta = num(newest[key]) - num(oldest[key]);
    return `${label} changed by ${delta.toFixed(1)} ${unit} over ${days} days (about ${(delta / days * 7).toFixed(2)} ${unit} per week).`;
  };
  return ["Recent body measurements, newest first:", ...lines, trend("weight_kg", "kg", "Weight"), trend("waist_cm", "cm", "Waist")]
    .filter(Boolean).join("\n");
}

async function doAnalyse(db: any, uid: string, logId: string, ctx: Ctx) {
  const { data: log, error: logErr } = await db.from("logs").select("*").eq("id", logId).eq("user_id", uid).maybeSingle();
  if (logErr) throw new Error(logErr.message);
  if (!log) throw new Error("Log entry not found.");

  try {
    const meals = [log.breakfast, log.lunch, log.dinner, log.snacks];
    if (!meals.some((m: string) => String(m ?? "").trim())) throw new Error("Add at least one meal to this entry.");

    const row = await getProfile(db, uid);
    const p = readProfile(row);
    if (!row.targets) throw new Error("Generate your targets in the Targets tab first.");
    const t = row.targets;

    // Daily Log compares against the canonical targets shown on the Targets screen.
    // Weekly fasting-day redistribution is reserved for meal planning; it must not
    // silently change the baseline used to evaluate a food log.
    const dow = (new Date(log.log_date + "T00:00:00Z").getUTCDay() + 6) % 7;
    const pattern = readPattern(row);
    const day = pattern[dow];
    const target = {
      kcal: num(t.calories),
      protein: num(t.protein),
      carbs: num(t.carbs),
      fat: num(t.fat),
      fibre: num(t.fibre),
    };
    if (!target.kcal || !target.protein || !target.carbs || !target.fat || !target.fibre) {
      throw new Error("Your saved nutrition targets are incomplete. Please recalculate your targets first.");
    }

    await ensureQuota(ctx);
    await db.from("logs").update({ status: "working" }).eq("id", logId);

    // Body measurements up to this date
    const { data: mrows } = await db.from("measurements").select("measured_on,weight_kg,waist_cm")
      .eq("user_id", uid).lte("measured_on", log.log_date).order("measured_on", { ascending: false }).limit(21);
    const measures = (mrows ?? []).map((r: any) => ({ ...r, weight_kg: r.weight_kg === null ? null : Number(r.weight_kg), waist_cm: r.waist_cm === null ? null : Number(r.waist_cm) }));
    const hasM = measures.length > 0;

    const prompt = `You are a sports nutritionist for Indian users. Analyse one day.
Person: ${p.gender}, ${p.age} y, ${p.height} cm, ${p.weight} kg at profile setup, goal: ${p.goal}${p.targetWeight ? ` (target weight ${p.targetWeight} kg)` : ""}, diet: ${p.diet}, location: ${p.city}, avoids: ${p.avoid || "none"}, health: ${p.health || "none"}.
Targets for this day: Calories ${target.kcal} kcal, Protein ${target.protein} g, Carbs ${target.carbs} g, Fat ${target.fat} g, Fibre ${target.fibre} g. Micros: ${microsText(t)}
Planned eating pattern for this weekday (${day.name}): day type ${day.type}; Breakfast ${day.modes.Breakfast}, Lunch ${day.modes.Lunch}, Dinner ${day.modes.Dinner}. ${day.notes || ""}
Compare this log against the standard daily targets saved on the Targets screen. Do not apply weekly fasting-day redistribution to this Daily Log comparison.

${measurementsText(measures)}

Day log:
Date: ${log.log_date}
Workout category: ${log.workout}
Workout completion: ${log.workout_status || (log.workout ? "legacy entry (assume completed)" : "not recorded")}
Workout summary: ${log.workout_summary || "not recorded"}
Workout duration: ${log.workout_duration_minutes ?? "not recorded"} minutes
Workout intensity (RPE 1–10): ${log.workout_rpe ?? "not recorded"}
Exercises: ${log.exercises}
Treadmill: ${log.treadmill}
Breakfast: ${log.breakfast}
Lunch: ${log.lunch}
Dinner: ${log.dinner}
Snacks: ${log.snacks}
Post-meal walks: ${log.walks}

Tasks:
1. Estimate calories, protein, carbs, fat, fibre eaten, using typical Indian portion sizes when quantities are missing.
2. Estimate key micronutrients eaten, matching the micronutrients in the targets, with amounts and units.
3. Estimate calories burned from completed exercise only, treadmill (use speed and incline) and walks, for the person's current body weight. If workout completion is "not_completed" or the category is Rest day, do not estimate calories for the planned workout category or exercises. Report exercise calories separately; this is informational and must not be added to the daily calorie target or TDEE because planned activity is already represented in the activity assumptions.
4. Compare to targets. List what is short or excess, with numbers.
5. Suggest specific fixes using foods common in ${p.city || "India"} that fit the ${p.diet} diet, each with an exact portion (grams / katori / count) and what gap it closes. Keep within the calorie target and respect the planned meal pattern (do not suggest food in a skipped meal).
6. ${
      hasM
        ? "Write 'progress_note': 1 to 3 short sentences on whether the weight and waist trend fits the goal (a healthy fat-loss pace is roughly 0.25 to 1 percent of body weight per week) and one practical tip. Do not diagnose."
        : "Set 'progress_note' to an empty string."
    }
Reply ONLY with JSON:
{"calories":0,"protein_g":0,"carbs_g":0,"fat_g":0,"fibre_g":0,
"micros_text":"Iron 8 mg (44%), Calcium 400 mg (40%)...",
"calories_burned":0,
"target_vs_actual":"short text with numbers",
"missing":"short text",
"suggestions":"numbered list with portions",
"progress_note":""}`;

    const r = await callLLM(prompt, ctx);
    const analysis = {
      calories: num(r.calories), protein_g: num(r.protein_g), carbs_g: num(r.carbs_g), fat_g: num(r.fat_g), fibre_g: num(r.fibre_g),
      micros_text: String(r.micros_text ?? ""), calories_burned: num(r.calories_burned),
      target_vs_actual: String(r.target_vs_actual ?? ""), missing: String(r.missing ?? ""),
      suggestions: String(r.suggestions ?? ""), progress_note: String(r.progress_note ?? ""),
      day_target: target, day_type: day.type,
    };
    const { error } = await db.from("logs")
      .update({ status: "done", analysis, analysed_at: new Date().toISOString() }).eq("id", logId);
    if (error) throw new Error(error.message);
    return { analysis };
  } catch (e: any) {
    const shown = e instanceof AppError ? e.message : (e instanceof Error && e.name === "Error" ? e.message : MSG.unknown);
    await db.from("logs").update({ status: "error", analysis: { error: shown } }).eq("id", logId);
    throw e;
  }
}
