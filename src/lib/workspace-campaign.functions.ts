import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { createHash } from "node:crypto";

// Canonical ledger ONLY: public.workspace_campaigns + public.workspace_campaign_recipients.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type WorkspaceRecipientInput =
  | string
  | { email: string; name?: string | null; company?: string | null; templateSlot?: string | null; subject?: string | null; body?: string | null };

type NormalizedRecipient = {
  email: string;
  key: string;
  name: string | null;
  company: string | null;
  templateSlot: string;
  subject: string | null;
  body: string | null;
};

export type CampaignRecipientStatus = { email: string; status: string };

function normalizeRecipients(input: unknown): NormalizedRecipient[] {
  if (!Array.isArray(input)) throw new Error("Recipients must be a list.");
  const unique = new Map<string, NormalizedRecipient>();
  for (const raw of input.slice(0, 20000)) {
    const obj = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
    const email = String(obj ? obj["email"] ?? "" : raw ?? "").trim();
    if (!EMAIL_RE.test(email)) continue;
    const key = email.toLowerCase();
    if (unique.has(key)) continue;
    const slot = obj ? String(obj["templateSlot"] ?? "A").toUpperCase() : "A";
    unique.set(key, {
      email,
      key,
      name: obj && obj["name"] != null ? String(obj["name"]).slice(0, 200) : null,
      company: obj && obj["company"] != null ? String(obj["company"]).slice(0, 200) : null,
      templateSlot: slot === "B" ? "B" : "A",
      subject: obj && obj["subject"] != null ? String(obj["subject"]).slice(0, 500) : null,
      body: obj && obj["body"] != null ? String(obj["body"]).slice(0, 20000) : null,
    });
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

function summarize(rows: Array<{ status: string; normalized_email: string }>) {
  const count = (status: string) => rows.filter((r) => r.status === status).length;
  return {
    total: rows.length,
    sent: count("sent"),
    skipped: count("skipped"),
    pending: count("pending"),
    inFlight: count("sending"),
    sending: count("sending"),
    uncertain: count("uncertain"),
    failed: count("failed"),
  };
}

async function ownedCampaign(db: any, userId: string, campaignId: string) {
  const { data, error } = await db.from("workspace_campaigns")
    .select("id,status,last_mode,started_at").eq("id", campaignId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Campaign not found.");
  return data as { id: string; status: string; last_mode: string; started_at: string | null };
}

async function requireWorker(userId: string, claims: unknown) {
  const { loadWorkerAccess, assertBackgroundWorkerAllowed } = await import("@/server/workerAccess.server");
  const access = await loadWorkerAccess(userId, (claims as { email?: string } | undefined)?.email);
  assertBackgroundWorkerAllowed(access.ent);
  if (!access.enabled) throw new Error("Turn on the Background Worker in Settings to send while the app is closed.");
}

/**
 * Creates one durable campaign identity for all Gmail sending modes and
 * persists per-recipient content + campaign settings. Rows that are already
 * sent, sending, skipped or uncertain are never overwritten.
 */
export const createOrResumeWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: {
    recipients: WorkspaceRecipientInput[];
    subject?: string;
    body: string;
    campaignInstanceKey?: string;
    campaignId?: string | null;
    mode?: "elite" | "group";
    delaySeconds?: number;
    groupVisibility?: "bcc" | "cc";
    permanentSendProtection?: boolean;
    preferredProfileId?: string | null;
  }) => {
    if (!Array.isArray(input?.recipients) || input.recipients.length > 20000) throw new Error("A workspace campaign may contain at most 20,000 recipients.");
    const recipients = normalizeRecipients(input.recipients);
    if (recipients.length === 0) throw new Error("No valid recipients were supplied.");
    const subject = String(input.subject ?? "").slice(0, 500);
    const body = String(input.body ?? "").slice(0, 20000);
    const instanceKey = String(input.campaignInstanceKey ?? "").trim() || "default";
    const mode = input.mode === "group" ? "group" as const : "elite" as const;
    const canonicalRecipients = recipients.map((r) => r.key).sort();
    const hash = createHash("sha256")
      .update(JSON.stringify({ instanceKey, subject, body, recipients: canonicalRecipients }))
      .digest("hex");
    const delay = Math.floor(Number(input.delaySeconds ?? 5));
    return {
      recipients, subject, body, campaignHash: hash, campaignId: input.campaignId ?? null, mode,
      delaySeconds: Number.isFinite(delay) ? Math.max(1, Math.min(3600, delay)) : 5,
      groupVisibility: input.groupVisibility === "cc" ? "cc" as const : "bcc" as const,
      permanentSendProtection: input.permanentSendProtection !== false,
      preferredProfileId: typeof input.preferredProfileId === "string" && input.preferredProfileId ? input.preferredProfileId : null,
    };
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

    // Only a profile owned by this account may be preferred.
    let preferredProfileId: string | null = null;
    if (data.preferredProfileId) {
      const { data: profile } = await db.from("gmail_profiles").select("id")
        .eq("id", data.preferredProfileId).eq("user_id", context.userId).maybeSingle();
      preferredProfileId = profile?.id ?? null;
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

    const toRow = (r: NormalizedRecipient) => ({
      campaign_id: campaignId,
      recipient_email: r.email,
      recipient_name: r.name,
      recipient_company: r.company,
      template_slot: r.templateSlot,
      message_subject: r.subject,
      message_body: r.body,
    });

    // 1) Insert brand-new recipients; existing rows are left untouched here.
    const rows = data.recipients.map(toRow);
    for (let offset = 0; offset < rows.length; offset += 500) {
      const { error } = await db.from("workspace_campaign_recipients")
        .upsert(rows.slice(offset, offset + 500), { onConflict: "campaign_id,normalized_email", ignoreDuplicates: true });
      if (error) throw error;
    }
    // 2) Refresh content only for rows that are still 'pending'. Sent, sending,
    //    skipped and uncertain rows keep their recorded content and status.
    const before = await fetchAllRecipientRows(db, String(campaignId));
    const pendingKeys = new Set(before.filter((r) => r.status === "pending").map((r) => r.normalized_email));
    const pendingRecipients = data.recipients.filter((r) => pendingKeys.has(r.key));
    const CONCURRENCY = 20;
    for (let i = 0; i < pendingRecipients.length; i += CONCURRENCY) {
      const results = await Promise.all(pendingRecipients.slice(i, i + CONCURRENCY).map((r) =>
        db.from("workspace_campaign_recipients")
          .update({
            recipient_name: r.name, recipient_company: r.company, template_slot: r.templateSlot,
            message_subject: r.subject, message_body: r.body, updated_at: new Date().toISOString(),
          })
          .eq("campaign_id", campaignId).eq("normalized_email", r.key).eq("status", "pending"),
      ));
      const failed = results.find((res: any) => res?.error);
      if (failed) throw failed.error;
    }

    const campaignPatch: Record<string, unknown> = {
      last_mode: data.mode,
      subject: data.subject,
      body: data.body,
      delay_seconds: data.delaySeconds,
      group_visibility: data.groupVisibility,
      permanent_send_protection: data.permanentSendProtection,
      preferred_profile_id: preferredProfileId,
      updated_at: new Date().toISOString(),
    };
    // A browser-driven start on a paused/cancelled campaign makes it claimable again.
    if (existing && (existing.status === "paused" || existing.status === "cancelled")) {
      campaignPatch["status"] = "ready";
      campaignPatch["last_error"] = null;
    }
    const { error: modeError } = await db.from("workspace_campaigns")
      .update(campaignPatch).eq("id", campaignId).eq("user_id", context.userId);
    if (modeError) throw modeError;
    await db.rpc("refresh_workspace_campaign_counts", { p_campaign_id: campaignId });

    const list = await fetchAllRecipientRows(db, String(campaignId));
    return {
      campaignId,
      ...summarize(list),
      sentRecipientEmails: list.filter((r) => r.status === "sent").map((r) => String(r.normalized_email).toLowerCase()),
      status: (campaignPatch["status"] as string | undefined) ?? existing?.status ?? "ready",
      resumed: Boolean(existing),
    };
  });

/** Update the existing campaign's pace while it is already running in Railway. */
export const updateWorkspaceCampaignDelay = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string; delaySeconds: number }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    const delaySeconds = Math.floor(Number(input.delaySeconds));
    if (!Number.isFinite(delaySeconds) || delaySeconds < 1 || delaySeconds > 3600) {
      throw new Error("The sending interval must be between 1 and 3600 seconds.");
    }
    return { campaignId: input.campaignId, delaySeconds };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    const campaign = await ownedCampaign(db, context.userId, data.campaignId);
    if (!["ready", "running", "paused"].includes(campaign.status)) {
      throw new Error("The sending interval can only be changed on an active campaign.");
    }
    const { data: updated, error } = await db.from("workspace_campaigns")
      .update({ delay_seconds: data.delaySeconds, updated_at: new Date().toISOString() })
      .eq("id", campaign.id).eq("user_id", context.userId)
      .in("status", ["ready", "running", "paused"])
      .select("id,delay_seconds,status").maybeSingle();
    if (error) throw error;
    if (!updated) throw new Error("The campaign changed state before its interval could be updated.");
    return { ok: true as const, campaignId: updated.id, delaySeconds: Number(updated.delay_seconds), status: updated.status };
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
      .select("id,status,recipient_count,sent_count,last_mode,delay_seconds,group_visibility,permanent_send_protection,preferred_profile_id,started_at,paused_at,completed_at,last_error,created_at,updated_at")
      .eq("id", data.campaignId).eq("user_id", context.userId).maybeSingle();
    if (error) throw error;
    if (!campaign) throw new Error("Campaign not found.");
    const statuses = await fetchAllRecipientRows(db, campaign.id);
    const recipients: CampaignRecipientStatus[] = statuses.map((r) => ({ email: String(r.normalized_email).toLowerCase(), status: r.status }));
    return { campaign, ...summarize(statuses), recipients };
  });

/** Hand a persisted campaign to the Railway Background Worker. ProMaxx only. */
export const startWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    return { campaignId: input.campaignId };
  })
  .handler(async ({ data, context }) => {
    await requireWorker(context.userId, context.claims);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    const campaign = await ownedCampaign(db, context.userId, data.campaignId);
    if (campaign.status === "running") return { ok: true as const, status: "running" };
    if (campaign.status === "completed") throw new Error("This campaign has already completed.");
    const now = new Date().toISOString();
    const { data: updated, error } = await db.from("workspace_campaigns")
      .update({ status: "running", started_at: campaign.started_at ?? now, paused_at: null, completed_at: null, last_error: null, updated_at: now })
      .eq("id", campaign.id).eq("user_id", context.userId)
      .in("status", ["ready", "paused", "needs_review", "failed", "cancelled"]).select("status").maybeSingle();
    if (error) throw error;
    return { ok: true as const, status: String(updated?.status ?? "running") };
  });

export const pauseWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    return { campaignId: input.campaignId };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    await ownedCampaign(db, context.userId, data.campaignId);
    const now = new Date().toISOString();
    const { error } = await db.from("workspace_campaigns")
      .update({ status: "paused", paused_at: now, updated_at: now })
      .eq("id", data.campaignId).eq("user_id", context.userId).in("status", ["ready", "running"]);
    if (error) throw error;
    return { ok: true as const, status: "paused" };
  });

export const resumeWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string; target?: "worker" | "browser" }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    return { campaignId: input.campaignId, target: input.target === "browser" ? "browser" as const : "worker" as const };
  })
  .handler(async ({ data, context }) => {
    if (data.target === "worker") await requireWorker(context.userId, context.claims);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    const campaign = await ownedCampaign(db, context.userId, data.campaignId);
    const now = new Date().toISOString();
    const next = data.target === "worker" ? "running" : "ready";
    const { error } = await db.from("workspace_campaigns")
      .update({ status: next, ...(next === "running" ? { started_at: campaign.started_at ?? now } : {}), paused_at: null, last_error: null, updated_at: now })
      .eq("id", data.campaignId).eq("user_id", context.userId).in("status", ["paused", "ready", "needs_review"]);
    if (error) throw error;
    return { ok: true as const, status: next };
  });

export const cancelWorkspaceCampaign = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { campaignId: string }) => {
    if (!input?.campaignId) throw new Error("Campaign ID is required.");
    return { campaignId: input.campaignId };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const db = supabaseAdmin as any;
    await ownedCampaign(db, context.userId, data.campaignId);
    const now = new Date().toISOString();
    // Pending rows stay pending (never sent); history and sent rows are preserved.
    const { error } = await db.from("workspace_campaigns")
      .update({ status: "cancelled", paused_at: now, updated_at: now })
      .eq("id", data.campaignId).eq("user_id", context.userId).in("status", ["ready", "running", "paused", "needs_review"]);
    if (error) throw error;
    return { ok: true as const, status: "cancelled" };
  });
