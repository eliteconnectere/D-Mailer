# D'Mailer

**D'Mailer is an independent AI-powered outreach workspace. Its authentication, database, storage, Google OAuth credentials and deployment configuration must belong to D'Mailer—not to the previous previous application application.**

Production application: https://d-mailer.vercel.app

## Independent infrastructure

D'Mailer uses a dedicated Supabase project. Do not restore hard-coded Supabase project URLs, publishable keys, secret keys, or credentials from any earlier application.

Configure the variables in `.env.example` in Vercel. The browser receives only `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. Server-side functions use `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SECRET_KEY`. The secret key must never use a `VITE_` prefix or enter client bundles.

Google OAuth for connecting Gmail sending profiles uses `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as server-only Vercel environment variables. The same OAuth client may also be configured under Supabase Authentication → Providers → Google if Google sign-in is enabled. These are separate integration settings: Supabase's Google provider does not replace the server-side Gmail OAuth configuration.

Rex's Gemini credential, if Gemini is the configured provider, is `GEMINI_API_KEY` and must remain server-side.

## What must be configured manually

1. Create a new Supabase project for D'Mailer.
2. Copy its Project URL and publishable key into `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_URL`, and `SUPABASE_PUBLISHABLE_KEY`.
3. Create a Supabase secret API key and set `SUPABASE_SECRET_KEY` in Vercel. Keep it server-only.
4. Apply every SQL migration in `supabase/migrations` to the new project before using the app.
5. In Supabase Authentication → URL Configuration, set the Site URL to `https://d-mailer.vercel.app` and add the production and local callback/redirect URLs used by the app.
6. In Google Cloud, enable Gmail API and configure the OAuth consent screen and OAuth client. Add the exact Gmail OAuth callback URL used by D'Mailer to Authorized redirect URIs. Do not register the previous application's domain.
7. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to Vercel. Add `GEMINI_API_KEY` only if Gemini is the selected Rex provider.
8. Redeploy Vercel production after setting all required environment variables.

Never paste secret keys into source files, GitHub commits, browser environment variables, or chat messages.

## Development

```sh
npm install
npm run dev
npm run typecheck
npm run build
```
