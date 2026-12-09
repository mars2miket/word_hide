import { createClient } from "https://esm.sh";

const ALLOWED_ORIGINS = ["https://github.io"];

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const isLocal = /^http:\/\/localhost:\d+$/.test(origin) || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) || isLocal ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

function jsonResponse(body: Record<string, unknown>, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const cors = getCorsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, cors);
  }

  // 1. Validate Supabase JWT
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return jsonResponse({ error: "Unauthorized" }, 401, cors);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return jsonResponse({ error: "Unauthorized" }, 401, cors);
  }

  // 2. Parse & validate input guardrails
  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ available: false, reason: "invalid_json" }, 200, cors);
  }

  const totalQuestions = Number(body?.totalQuestions || 0);
  const rawMissed = Array.isArray(body?.missedItems) ? body.missedItems : [];
  const langMap: Record<string, string> = { EN: "EN", VI: "VI", FR: "FR" };
  const language = langMap[String(body?.language || "EN").toUpperCase()] || "EN";

  if (totalQuestions < 3 || rawMissed.length === 0) {
    return jsonResponse({ available: false, reason: "threshold_not_met" }, 200, cors);
  }

  // Cap to max 5 items & truncate strings to 120 chars
  const missedItems = rawMissed.slice(0, 5).map((item: any) => ({
    q: String(item?.q || "").slice(0, 120),
    correct: String(item?.correct || "").slice(0, 120),
    picked: String(item?.picked || "").slice(0, 120),
  }));

  // 3. Enforce 24-hour rate limit (max 10 calls/day)
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await supabase
    .from("ai_usage_logs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .gte("created_at", since);

  if (!countError && (count ?? 0) >= 10) {
    return jsonResponse({ available: false, reason: "daily_limit" }, 200, cors);
  }

  // 4. Call Gemini 3.5 Flash-Lite with 6-second timeout
const geminiKey = Deno.env.get("GEMINI_API_KEY");
console.log("KEY_DEBUG", geminiKey?.slice(0, 6), geminiKey?.length);
  if (!geminiKey) {
    return jsonResponse({ available: false, reason: "not_configured" }, 200, cors);
  }

  const systemPrompt =
    `You are a concise active-recall study tutor. Respond strictly in ${language}. ` +
    `Give 1 short overall study tip (max 15 words) and 1 concise sentence per missed item explaining ` +
    `the difference between the user's answer and the correct answer. ` +
    `Return valid JSON matching: { "tip": string, "explanations": [{ "q": string, "note": string }] }.`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const endpoint = `https://googleapis.com{geminiKey}`;
    const aiRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(missedItems) }] }],
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens: 250,
          temperature: 0.3,
        },
      }),
    });
    clearTimeout(timer);

    if (!aiRes.ok) {
        return jsonResponse({ available: false, reason: `upstream_${aiRes.status}`, detail: errText.slice(0, 500) }, 200, cors);
    }

    const aiData = await aiRes.json();
    const rawText = aiData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = JSON.parse(rawText);

    if (!parsed?.tip || !Array.isArray(parsed?.explanations)) {
      return jsonResponse({ available: false, reason: "parse_error" }, 200, cors);
    }

    // 5. Log usage row on success
    await supabase.from("ai_usage_logs").insert({ user_id: user.id });

    return jsonResponse(
      {
        available: true,
        tip: String(parsed.tip).slice(0, 200),
        explanations: parsed.explanations.slice(0, 5).map((e: any) => ({
          q: String(e?.q || "").slice(0, 120),
          note: String(e?.note || "").slice(0, 250),
        })),
      },
      200,
      cors
    );
  } catch {
    clearTimeout(timer);
    return jsonResponse({ available: false, reason: "timeout_or_error" }, 200, cors);
  }
});
