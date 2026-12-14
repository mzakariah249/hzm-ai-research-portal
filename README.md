# HZM AI Research Portal — Vercel + Neon edition

This project is an Express application prepared for Vercel Functions, with Neon PostgreSQL for persistent user, payment, invitation and session data.

## Important before going live

- Vercel's free Hobby plan is intended for personal, non-commercial use. Use it for private development/preview only; a portal collecting subscription payments is commercial use and requires a plan that permits it.
- OpenAI API calls are billed separately from a ChatGPT subscription. Image and audio features can cost more than text. Set an API budget and usage limits before inviting users.
- Paystack recurring USD billing and settlement eligibility must be confirmed on your merchant account. Create USD plans of $1 monthly and $10 annually only if Paystack enables this for your account.
- Paystack handles card entry on its hosted checkout. This portal must never ask for or store a card PIN, CVV or full card details.
- This is a starter application, not a fully audited commercial SaaS product. Email verification, password reset, admin tools, support workflows, monitoring, backups and automated payment reconciliation should be added before broad public launch.
- The invitation code is shared. Each account can redeem once for 90 days; the offer closes three calendar months after `LAUNCH_DATE`.
- Image uploads are supported; PDFs are not enabled. Uploads are memory-limited to 10 MB by default.

## 1. Create the Neon database

1. Open https://console.neon.tech/ and create a project.
2. Open **Dashboard → Connection Details**.
3. Choose the pooled connection option (the hostname commonly contains `-pooler`).
4. Copy the PostgreSQL connection string. Keep it private. This is the value for `DATABASE_URL`.
5. The application creates its tables automatically on first start, including a PostgreSQL session table.

## 2. Push the project to GitHub

Upload the contents of this project folder (not the outer ZIP) to a new private GitHub repository. Do not upload `.env`, passwords, API keys or database credentials.

## 3. Import into Vercel

1. In Vercel, select **Add New → Project**.
2. Import the GitHub repository.
3. Keep the project root as the repository root.
4. Vercel detects the Express entry point in `server.js`; no build command or output directory is required.
5. Add the environment variables listed below before deploying.

## 4. Environment variables

Set these in **Vercel → Project → Settings → Environment Variables**. Add the database, session and invitation variables first. The OpenAI and Paystack variables can be added after the first deployment; the matching features remain unavailable until configured. Add test Paystack credentials before testing checkout. Redeploy after changing variables.

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `BASE_URL` | Optional initially; after first deploy set your stable HTTPS site URL, e.g. `https://your-project.vercel.app` (the app can use Vercel's deployment URL for the first preview) |
| `SESSION_SECRET` | Unique random string, at least 32 characters |
| `DATABASE_URL` | Neon pooled PostgreSQL connection string |
| `PG_POOL_MAX` | `5` |
| `OPENAI_API_KEY` | Your server-side OpenAI API key |
| `OPENAI_TEXT_MODEL` | `gpt-6.2-sol` (or another model enabled for your API project) |
| `OPENAI_IMAGE_MODEL` | `gpt-image-2` |
| `OPENAI_TRANSCRIBE_MODEL` | `gpt-transcribe` |
| `OPENAI_TTS_MODEL` | `gpt-4o-mini-tts` |
| `PAYSTACK_SECRET_KEY` | Paystack **test** secret key for initial testing (required before checkout works) |
| `PAYSTACK_WEBHOOK_SECRET` | Paystack webhook signing secret (`whsec_...`) for the same mode |
| `PAYSTACK_MONTHLY_PLAN_CODE` | Plan code for USD $1 monthly |
| `PAYSTACK_ANNUAL_PLAN_CODE` | Plan code for USD $10 annually |
| `PAYSTACK_CURRENCY` | `USD` |
| `LAUNCH_DATE` | Actual launch date in `YYYY-MM-DD` format |
| `INVITE_CODE` | Private invitation code, at least 8 characters |
| `INVITE_DAYS` | `90` |
| `MAX_UPLOAD_MB` | `10` |

Generate a random session secret locally, for example with `openssl rand -hex 32`. Do not paste secrets into chat or commit them to GitHub.

## 5. Paystack setup

Create the monthly and annual plans in Paystack and copy their exact plan codes. The app checks plan amount, currency and interval before initializing checkout. Configure the webhook URL as:

`https://YOUR-VERCEL-DOMAIN/api/payments/webhook`

Subscribe to the payment/subscription/invoice events needed by the portal. Use the test secret and test webhook signing secret in Preview first. Paystack's current webhook documentation requires verifying `Paystack-Signature` against the raw body using HMAC-SHA512 with the timestamp and signing secret; the code also supports the legacy `X-Paystack-Signature` during transition. See https://paystack.com/docs/payments/webhooks/.

## 6. Test before production

- Register and sign in.
- Redeem the invitation code on a test account.
- Confirm a test card checkout completes and the backend verifies the payment.
- Confirm a subscription is created and the webhook updates the account.
- Test a failed invoice and cancellation.
- Test AI text, image, transcription and speech features with your own API key.
- Check Vercel Function logs and Neon tables.

Do not switch to live Paystack keys until every relevant test passes and USD recurring billing/settlement has been confirmed with Paystack.

## Local development

Requires Node.js 20+. Copy `.env.example` to `.env`, set `DATABASE_URL` and the provider keys, then run:

```bash
npm install
npm start
```

Open http://localhost:3000.
