<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->
- Google review mode: a single flag in src/lib/reviewMode.ts temporarily unlocks every account and hides payment/upgrade UI; flip it off to restore, never delete the gated code. Why: OAuth verification reviewers must not hit paywalls.
- Review-mode routes render an isolated customer CRM instead of mounting the legacy workspace; reuse existing Gmail helpers and keep consent session-only and bound to the current contacts and draft. Why: inactive outreach controls and automation must not run in the review view.

- Campaign execution remains browser-driven; Auto Resume only continues an existing unfinished workspace campaign and never creates a campaign. Why: the existing workspace campaign ledger is the source of truth and Execute Campaign remains the only start action.
- Google access tokens are cached per worker isolate for 55 min to avoid token-endpoint rate limits.
