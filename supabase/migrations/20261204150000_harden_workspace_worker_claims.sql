-- Keep expired/in-flight deliveries out of automatic retry.
-- A worker may only claim recipients that are explicitly pending, and only
-- while the browser-started campaign is running. Expired "sending" rows must
-- be reconciled to sent/uncertain/pending by a separate, evidence-based path.

CREATE OR REPLACE FUNCTION public.claim_workspace_campaign_recipient(
  p_campaign_id uuid,
  p_recipient_email text,
  p_lease_seconds integer DEFAULT 240
)
RETURNS TABLE(id uuid, recipient_email text, normalized_email text, claim_token uuid)
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.workspace_campaign_recipients AS r
  SET status = 'sending',
      attempts = r.attempts + 1,
      claim_token = gen_random_uuid(),
      claim_expires_at = clock_timestamp() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 240), 1800))),
      last_error = NULL,
      updated_at = clock_timestamp()
  WHERE r.campaign_id = p_campaign_id
    AND r.normalized_email = lower(btrim(p_recipient_email))
    AND r.status = 'pending'
    AND EXISTS (
      SELECT 1
      FROM public.workspace_campaigns c
      WHERE c.id = p_campaign_id
        AND c.status = 'running'
    )
  RETURNING r.id, r.recipient_email, r.normalized_email, r.claim_token;
$$;

CREATE OR REPLACE FUNCTION public.claim_workspace_campaign_recipient_batch(
  p_campaign_id uuid,
  p_recipient_emails text[],
  p_lease_seconds integer DEFAULT 300
)
RETURNS TABLE(id uuid, recipient_email text, normalized_email text, claim_token uuid)
LANGUAGE sql
SET search_path = public
AS $$
  WITH requested AS (
    SELECT DISTINCT lower(btrim(email)) AS email
    FROM unnest(coalesce(p_recipient_emails, ARRAY[]::text[])) AS requested_emails(email)
    WHERE nullif(btrim(email), '') IS NOT NULL
  ),
  candidates AS (
    SELECT r.id
    FROM public.workspace_campaign_recipients r
    JOIN requested q ON q.email = r.normalized_email
    JOIN public.workspace_campaigns c ON c.id = r.campaign_id
    WHERE r.campaign_id = p_campaign_id
      AND c.status = 'running'
      AND r.status = 'pending'
    ORDER BY r.created_at, r.id
    FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE public.workspace_campaign_recipients AS r
  SET status = 'sending',
      attempts = r.attempts + 1,
      claim_token = gen_random_uuid(),
      claim_expires_at = clock_timestamp() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 300), 1800))),
      last_error = NULL,
      updated_at = clock_timestamp()
  FROM candidates c
  WHERE r.id = c.id
  RETURNING r.id, r.recipient_email, r.normalized_email, r.claim_token;
$$;

REVOKE ALL ON FUNCTION public.claim_workspace_campaign_recipient(uuid,text,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_workspace_campaign_recipient_batch(uuid,text[],integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_workspace_campaign_recipient(uuid,text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_workspace_campaign_recipient_batch(uuid,text[],integer) TO service_role;
