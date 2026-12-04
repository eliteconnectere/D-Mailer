import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type BackgroundWorkerEvent = {
  id: string;
  campaignId: string | null;
  eventType: string;
  message: string;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
};

export type BackgroundWorkerStatus = {
  /** Paid-plan / Company entitlement, resolved on the server. */
  allowed: boolean;
  /** Owner toggle; always false when not allowed. */
  enabled: boolean;
  plan: string;
  /** Last time the Railway worker recorded any event for this owner. */
  lastSeenAt: string | null;
  runningCampaigns: number;
  activeCampaign: { id: string; status: string; subject: string | null; recipientCount: number; sentCount: number; delaySeconds: number; updatedAt: string | null } | null;
  events: BackgroundWorkerEvent[];
};

function flatMetadata(value: unknown): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[key] = v;
  }
  return out;
}

function emailOf(context: { claims?: unknown }) {
  return (context.claims as { email?: string } | undefined)?.email;
}

export const getBackgroundWorkerStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { limit?: number } | undefined) => ({
    limit: Math.max(1, Math.min(100, Math.floor(Number(input?.limit ?? 40)) || 40)),
  }))
  .handler(async ({ data, context }): Promise<BackgroundWorkerStatus> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { loadWorkerAccess } = await import("@/server/workerAccess.server");
    const db = supabaseAdmin as any;
    const access = await loadWorkerAccess(context.userId, emailOf(context));
    const [{ data: events, error: eventsError }, { count, error: runningError }, { data: activeRows, error: activeError }] = await Promise.all([
      db.from("workspace_worker_events").select("id,campaign_id,event_type,message,metadata,created_at")
        .eq("user_id", context.userId).order("created_at", { ascending: false }).limit(data.limit),
      db.from("workspace_campaigns").select("id", { count: "exact", head: true })
        .eq("user_id", context.userId).eq("status", "running").not("started_at", "is", null),
      db.from("workspace_campaigns").select("id,status,subject,recipient_count,sent_count,delay_seconds,updated_at")
        .eq("user_id", context.userId).in("status", ["running", "paused"]).not("started_at", "is", null)
        .order("updated_at", { ascending: false }).limit(1),
    ]);
    if (eventsError) throw eventsError;
    if (runningError) throw runningError;
    if (activeError) throw activeError;
    const active = activeRows?.[0] ?? null;
    const list: BackgroundWorkerEvent[] = (events ?? []).map((row: any) => ({
      id: String(row.id),
      campaignId: row.campaign_id ?? null,
      eventType: String(row.event_type),
      message: String(row.message ?? ""),
      metadata: flatMetadata(row.metadata),
      createdAt: String(row.created_at),
    }));
    return {
      allowed: access.allowed,
      enabled: access.enabled,
      plan: access.ent.plan,
      lastSeenAt: list.find((e) => e.eventType !== "worker_enabled" && e.eventType !== "worker_disabled")?.createdAt ?? null,
      runningCampaigns: count ?? 0,
      activeCampaign: active ? {
        id: String(active.id), status: String(active.status), subject: active.subject ?? null,
        recipientCount: Number(active.recipient_count ?? 0), sentCount: Number(active.sent_count ?? 0),
        delaySeconds: Math.max(1, Number(active.delay_seconds ?? 5)), updatedAt: active.updated_at ?? null,
      } : null,
      events: list,
    };
  });

export const setBackgroundWorkerEnabled = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { enabled: boolean }) => {
    if (typeof input?.enabled !== "boolean") throw new Error("enabled must be true or false.");
    return { enabled: input.enabled };
  })
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { loadWorkerAccess, assertBackgroundWorkerAllowed } = await import("@/server/workerAccess.server");
    const db = supabaseAdmin as any;
    const access = await loadWorkerAccess(context.userId, emailOf(context));
    if (data.enabled) assertBackgroundWorkerAllowed(access.ent);
    const now = new Date().toISOString();
    const { error } = await db.from("workspace_worker_settings")
      .upsert({ user_id: context.userId, enabled: data.enabled, updated_at: now }, { onConflict: "user_id" });
    if (error) throw error;
    let paused = 0;
    if (!data.enabled) {
      // Safely stop worker-driven delivery: running worker campaigns become
      // paused. The worker re-checks status before every send and claim.
      const { data: rows, error: pauseError } = await db.from("workspace_campaigns")
        .update({ status: "paused", paused_at: now, last_error: "Background Worker was turned off.", updated_at: now })
        .eq("user_id", context.userId).eq("status", "running").not("started_at", "is", null).select("id");
      if (pauseError) throw pauseError;
      paused = (rows ?? []).length;
    }
    await db.from("workspace_worker_events").insert({
      user_id: context.userId,
      event_type: data.enabled ? "worker_enabled" : "worker_disabled",
      message: data.enabled
        ? "Background Worker turned on. Campaigns you start will keep sending when the app is closed."
        : paused ? `Background Worker turned off. ${paused} running campaign${paused === 1 ? " was" : "s were"} paused safely.` : "Background Worker turned off.",
      metadata: { paused },
    });
    return { ok: true as const, enabled: data.enabled, paused };
  });
