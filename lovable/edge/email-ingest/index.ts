// ============================================================================
// email-ingest — the only door into the inbox.
//
// Three jobs, chosen by the request body:
//   { messages: [...] }            store and classify new mail
//   { action: "pending_replies" }  hand the bridge whatever is cleared to send
//   { action: "reply_result" }     record that a reply went out, or did not
//
// Authenticated with a shared secret rather than a user session, because the
// caller is a script in the user's Google account, not a browser.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  classifyEmail, matchJob, isReplyable, replyPolicy, draftReply,
} from "../_shared/classify.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-bridge-secret, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const secret = Deno.env.get("BRIDGE_SECRET");
  if (!secret) return json({ error: "BRIDGE_SECRET is not set on this project" }, 500);
  if (req.headers.get("x-bridge-secret") !== secret) {
    return json({ error: "unauthorized" }, 401);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  let payload: any;
  try {
    payload = await req.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }

  try {
    if (payload.action === "pending_replies") return await pendingReplies(supabase);
    if (payload.action === "reply_result") return await replyResult(supabase, payload.result);
    return await ingest(supabase, payload.messages ?? []);
  } catch (e) {
    await supabase.from("email_sync").update({
      last_run_at: new Date().toISOString(),
      last_status: "error",
      last_error: String((e as Error).message).slice(0, 500),
    }).eq("id", 1);
    return json({ error: String((e as Error).message) }, 500);
  }
});

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

async function ingest(supabase: any, messages: any[]) {
  const stats = { received: messages.length, stored: 0, skipped: 0, drafted: 0, matched: 0 };

  if (messages.length) {
    const { data: profile } = await supabase.from("profile").select("*").limit(1).maybeSingle();

    // Candidate jobs for matching. Only applications — nothing else could be
    // receiving a reply — and newest first, because a company you applied to
    // twice should resolve to the recent one.
    const { data: jobs } = await supabase
      .from("jobs")
      .select("id, company, title, status")
      .in("status", ["applied", "interview", "offer", "rejected", "needs_help"])
      .order("applied_at", { ascending: false, nullsFirst: false })
      .limit(1000);

    const apiKey = Deno.env.get("GEMINI_API_KEY") ?? "";
    const autoReply = profile?.auto_reply === true;

    for (const m of messages) {
      if (!m?.message_id) continue;

      const verdict = classifyEmail(m.subject, m.body);
      const jobId = matchJob(m, jobs ?? []);

      // PRIVACY, and signal. The bridge reads the whole inbox because asking
      // you to hand-label mail defeats the point. But personal email has no
      // business in this database, so anything that neither matches an
      // application nor looks like recruiting mail is dropped here and never
      // stored. Your grocery receipts classify as "other" with no job match,
      // and stop at this line.
      if (!jobId && verdict.category === "other") {
        stats.skipped++;
        continue;
      }
      if (jobId) stats.matched++;

      const job = (jobs ?? []).find((j: any) => j.id === jobId) ?? null;

      let reply_draft: string | null = null;
      let reply_state = "none";
      const policy = replyPolicy(verdict.category);

      if (policy !== "none" && isReplyable(m.from_addr) && apiKey) {
        reply_draft = await draftReply({
          email: m, category: verdict.category, job,
          profile: profile ?? {}, apiKey,
        });
        if (reply_draft) {
          // "auto" only takes effect when you have turned auto-reply on.
          // Otherwise even an interview invitation waits to be read — which
          // is the safe default for something that mails a stranger in your
          // name.
          reply_state = policy === "auto" && autoReply ? "approved" : "draft";
          stats.drafted++;
        }
      }

      const { error } = await supabase.from("emails").upsert({
        message_id: m.message_id,
        thread_id: m.thread_id ?? null,
        from_addr: m.from_addr ?? null,
        to_addr: m.to_addr ?? null,
        subject: m.subject ?? null,
        snippet: (m.body ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
        body: m.body ?? null,
        received_at: m.received_at ?? new Date().toISOString(),
        category: verdict.category,
        confidence: verdict.confidence,
        classify_why: verdict.why,
        job_id: jobId,
        direction: "in",
        reply_draft,
        reply_state,
        // Deliberately not touching is_read: on a re-send of a message you
        // have already read, marking it unread again would be maddening.
      }, { onConflict: "message_id", ignoreDuplicates: false });

      if (!error) stats.stored++;
    }
  }

  const newest = messages
    .map((m) => m?.received_at)
    .filter(Boolean)
    .sort()
    .pop();

  await supabase.from("email_sync").update({
    last_run_at: new Date().toISOString(),
    last_status: "ok",
    last_error: null,
    ...(newest ? { last_seen_at: newest } : {}),
  }).eq("id", 1);

  return json({ ok: true, ...stats });
}

// ---------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------

async function pendingReplies(supabase: any) {
  const { data } = await supabase
    .from("emails")
    .select("id, message_id, reply_draft")
    .eq("reply_state", "approved")
    .not("reply_draft", "is", null)
    .not("message_id", "is", null)
    .order("received_at", { ascending: true })
    .limit(20);   // consumer Gmail allows 100 recipients a day; stay well under

  return json({ replies: data ?? [] });
}

async function replyResult(supabase: any, result: any) {
  if (!result?.id) return json({ error: "result.id required" }, 400);

  const sent = result.state === "sent";
  await supabase.from("emails").update({
    reply_state: sent ? "sent" : "failed",
    replied_at: sent ? new Date().toISOString() : null,
    reply_error: sent ? null : (result.error ?? "unknown error").slice(0, 500),
  }).eq("id", result.id);

  return json({ ok: true });
}
