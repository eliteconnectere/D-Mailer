import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { createHash } from "node:crypto";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeRecipients(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("Recipients must be a list.");
  const unique = new Map<string, string>();
  for (const raw of input.slice(0, 20000)) {
    const value = String(raw ?? "").trim();
    if (!EMAIL_RE.test(value)) continue;
    const key = value.toLowerCase();
    if (!unique.has(key)) unique.set(key, value);
  }
  return [...unique.values()];
}

/**
 * PostgREST commonly caps a response at 1,000 rows. Campaigns can contain
 * 20,000 recipients, so never derive totals or sent-recipient exclusions from
 * one unpaginated select.
 */
async function fetchAllRecipientRows(db: any, campaignId: string) {
  const pageSize = 500;
  const rows: Array<{ status: string; normalized_email: string }> = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db
      .from("workspace_campaign_recipients")
      .select("status,normalized_email")
      .eq("campaign_id", campaignId)
      .order("normalized_email", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    const page = (data ?? []) as Array<{ status: string; normalized_email: string }>;
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

/**
 * Creates one durable campaign identity for all Gmail sending modes.
 * The caller persists the returned ID in its workspace snapshot and passes
 * that same ID when switching between Elite Engine and CC/BCC Group mode.
 */
export const createOrResumeWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: {
    recipients: string[];
    subject?: string;
    body: string;
    campaignInstanceKey?: string;
    campaignId?: string | null;
    mode?: "elite" | "group";
  }) => {
    if (!Array.isArray(input?.recipients) || input.recipients.length > 20000) throw new Error("A workspace campaign may contain at most 20,000 recipients.");
    const recipients = normalizeRecipients(input.recipients);
    if (recipients.length === 0) throw new Error("No valid recipients were supplied.");
    const subject = String(input.subject ?? "").slice(0, 500);
    const body = String(input.body ?? "").slice(0, 20000);
    const instanceKey = String(input.campaignInstanceKey ?? "").trim() || "default";
    const mode = input.mode === "group" ? "group" : "elite";
    const canonicalRecipients = recipients.map((email) => email.toLowerCase()).sort();
    const hash = createHash("sha256")
      .update(JSON.stringify({ instanceKey, subject, body, recipients: canonicalRecipients }))
      .digest("hex");
    return { recipients, subject, body, campaignHash: hash, campaignId: input.campaignId ?? null, mode };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    let existing: { id: string; status: string; recipient_count: number; sent_count: number } | null = null;
    if (data.campaignId) {
      const { data: byId, error: byIdError } = await db.from("workspace_campaigns")
        .select("id,status,recipient_count,sent_count").eq("id", data.campaignId)
        .eq("user_id", context.userId).maybeSingle();
      if (byIdError) throw byIdError;
      if (!byId) throw new Error("The saved workspace campaign is no longer available to this account.");
      existing = byId;
    } else {
      const { data: byHash, error: findError } = await db.from("workspace_campaigns")
        .select("id,status,recipient_count,sent_count").eq("user_id", context.userId)
        .eq("campaign_hash", data.campaignHash).maybeSingle();
      if (findError) throw findError;
      existing = byHash;
    }

    let campaignId = existing?.id as string | undefined;
    if (!campaignId) {
      const { data: created, error: createError } = await db
        .from("workspace_campaigns")
        .insert({
          user_id: context.userId,
          campaign_hash: data.campaignHash,
          subject: data.subject,
          body: data.body,
          last_mode: data.mode,
          recipient_count: data.recipients.length,
        })
        .select("id")
        .single();
      if (createError?.code === "23505") {
        const { data: raced, error: raceError } = await db
          .from("workspace_campaigns")
          .select("id")
          .eq("user_id", context.userId)
          .eq("campaign_hash", data.campaignHash)
          .single();
        if (raceError) throw raceError;
        campaignId = raced.id;
      } else {
        if (createError) throw createError;
        campaignId = created.id;
      }
    }

    const rows = data.recipients.map((recipient_email) => ({
      campaign_id: campaignId,
      recipient_email,
    }));
    for (let offset = 0; offset < rows.length; offset += 500) {
      const { error } = await db.from("workspace_campaign_recipients")
        .upsert(rows.slice(offset, offset + 500), {
          onConflict: "campaign_id,normalized_email",
          ignoreDuplicates: true,
        });
      if (error) throw error;
    }

    const { error: modeError } = await db.from("workspace_campaigns")
      .update({ last_mode: data.mode, subject: data.subject, body: data.body, updated_at: new Date().toISOString() })
      .eq("id", campaignId)
      .eq("user_id", context.userId);
    if (modeError) throw modeError;

    const list = await fetchAllRecipientRows(db, String(campaignId));
    return {
      campaignId,
      total: list.length,
      sent: list.filter((r) => r.status === "sent").length,
      skipped: list.filter((r) => r.status === "skipped").length,
      pending: list.filter((r) => r.status === "pending").length,
      inFlight: list.filter((r) => r.status === "sending").length,
      uncertain: list.filter((r) => r.status === "uncertain").length,
      sentRecipientEmails: list.filter((r: any) => r.status === "sent").map((r: any) => String(r.normalized_email).toLowerCase()),
      status: existing?.status ?? "ready",
      resumed: Boolean(existing),
    };
  });

export const getWorkspaceCampaignState = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    return { campaignId: input.campaignId };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    const { data: campaign, error } = await db.from("workspace_campaigns")
      .select("id,status,recipient_count,sent_count,last_mode,created_at,updated_at")
      .eq("id", data.campaignId).eq("user_id", context.userId).maybeSingle();
    if (error) throw error;
    if (!campaign) throw new Error("Campaign not found.");
    const statuses = await fetchAllRecipientRows(db, campaign.id);
    return {
      campaign,
      total: statuses.length,
      sent: statuses.filter((r) => r.status === "sent").length,
      skipped: statuses.filter((r) => r.status === "skipped").length,
      pending: statuses.filter((r) => r.status === "pending").length,
      inFlight: statuses.filter((r) => r.status === "sending").length,
      uncertain: statuses.filter((r) => r.status === "uncertain").length,
      failed: statuses.filter((r) => r.status === "failed").length,
    };
  });
