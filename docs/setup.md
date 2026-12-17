# Going live: setup checklist

Everything here runs on free tiers and needs no domain. You do the steps that involve your accounts: sign-ups, cards, logins and tokens. Claude can run the commands with you, but never types passwords or card details.

What you end up with:

| Piece | Address | What it is |
|---|---|---|
| Public site | `https://jonathan-cohen.<your-subdomain>.workers.dev` | gallery, About, Contact |
| Admin | `https://jonathan-cohen-admin.<your-subdomain>.workers.dev` | Jonathan's dashboard, behind an email login code |
| Encoder | GitHub Actions in your public repo | turns uploads into web video and photos |

Keep a scratch note open while you work. Steps 1 and 2 produce some values that later steps need, and none of them belongs in git or in chat:
- the R2 account ID, access key ID and secret access key;
- a random **job token**.

## 0. On this computer

```bash
npm install --legacy-peer-deps     # the flag works around an npm 10 bug with peer dependencies
npx wrangler login                 # opens Cloudflare in your browser
```

## 1. Cloudflare: storage (R2)

1. Create a free Cloudflare account, then open **R2** in the dashboard and enable it.
   - Cloudflare may ask for a card. Storage is free up to 10 GB, and the admin refuses uploads above **9.5 GB**, so storage never reaches the paid tier.
   - Read operations: 10 million per month are free. Uploads and writes: 1 million per month are free.
2. Create a bucket named exactly `portfolio-media`.
3. In the bucket's **Settings → CORS policy**, paste the following. Replace `<your-subdomain>`; you'll know it after step 3, so you can come back to this.
   ```json
   [{ "AllowedOrigins": ["https://jonathan-cohen-admin.<your-subdomain>.workers.dev"],
      "AllowedMethods": ["PUT"], "AllowedHeaders": ["content-type"], "MaxAgeSeconds": 3600 }]
   ```
4. In the bucket's **Settings → Object lifecycle rules**, add a rule:
   - prefix `raw/`;
   - delete objects 1 day after upload.

   Uploaded originals are deleted after encoding anyway. This rule also removes leftovers from cancelled or interrupted uploads, so they can never quietly push storage past the free 10 GB.
5. Go to **R2 → Manage API tokens → Create API token**. Choose permission **Object Read & Write**, limited to the `portfolio-media` bucket. Save the **Access Key ID**, the **Secret Access Key** and your **Account ID** in your note.

## 2. Cloudflare: database (D1) and secrets

```bash
npx wrangler d1 create portfolio
```
Copy the `database_id` it prints into **both** `wrangler.site.jsonc` and `wrangler.admin.jsonc`, replacing the zeros. Then run:
```bash
npx wrangler d1 migrations apply portfolio --remote -c wrangler.site.jsonc

openssl rand -hex 32        # the job token: keep it in your note
npx wrangler secret put JOB_TOKEN -c wrangler.site.jsonc            # paste the job token

npx wrangler secret put R2_ACCOUNT_ID -c wrangler.admin.jsonc
npx wrangler secret put R2_ACCESS_KEY_ID -c wrangler.admin.jsonc
npx wrangler secret put R2_SECRET_ACCESS_KEY -c wrangler.admin.jsonc
```

## 3. Deploy

```bash
npx wrangler deploy -c wrangler.site.jsonc
npx wrangler deploy -c wrangler.admin.jsonc
```
Wrangler prints both `workers.dev` addresses; `<your-subdomain>` is in them. Go back and finish the CORS step in section 1.

Until step 4 is done, the admin shows `access_not_configured`. That is on purpose: it refuses to work without a login in front of it.

## 4. Login for the admin (Cloudflare Access, free for up to 50 people)

1. Open **Workers & Pages → jonathan-cohen-admin → Settings → Domains & Routes**. On the `workers.dev` row, choose **Enable Cloudflare Access**.
2. Open the Access application it created (**Zero Trust → Access → Applications**). Set the policy to **Allow** with the rule **Emails**, and add Jonathan's email and yours. Login is a one-time code sent by email; there are no passwords.
3. From that application, copy:
   - the **Application Audience (AUD) tag**;
   - your **team domain**, which looks like `<team>.cloudflareaccess.com` (**Zero Trust → Settings**).
4. Put both values into `wrangler.admin.jsonc`, under `"vars"`, in `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. They aren't secret. Then redeploy:
   ```bash
   npx wrangler deploy -c wrangler.admin.jsonc
   ```
5. Open the admin address in a private window. Expect the Cloudflare login page, then the dashboard after you enter the code.

If Zero Trust insists on a card and you'd rather not add one, stop here and tell Claude. The fallback is "Sign in with Google" built into the admin Worker, which is a separate small task.

## 5. GitHub: encoder

1. Create a new **public** repository on your account. Public repos get GitHub Actions minutes for free.
2. Point this project at it and push:
   ```bash
   git remote set-url origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
3. In the repo, go to **Settings → Secrets and variables → Actions** and add:
   - `SITE_URL`: `https://jonathan-cohen.<your-subdomain>.workers.dev`
   - `JOB_TOKEN`: the job token from your note
4. Create a **fine-grained personal access token** (GitHub → Settings → Developer settings):
   - repository access: only this repo;
   - permission: **Contents: Read and write** (needed to start the workflow);
   - pick an expiry date and set a reminder to renew it.

   Then give the admin the token and the repo name:
   ```bash
   npx wrangler secret put GITHUB_TOKEN -c wrangler.admin.jsonc     # paste the token
   npx wrangler secret put GITHUB_REPO -c wrangler.admin.jsonc      # <you>/<repo>
   ```

## 6. Put the existing 11 items online

```bash
JOB_TOKEN=<job token> python3 tools/encode_job.py \
  --api https://jonathan-cohen.<your-subdomain>.workers.dev --import data/photos/* data/videos/*
```
This takes about 15–20 minutes on this Mac, because the videos are re-encoded. Then open the admin and set titles, locations and order, plus About and Contact.

## 7. First real upload (checks the GitHub encoder)

Upload one photo in the admin. Within a few minutes, the run in the repo's **Actions** tab should finish green and the card should turn **Live**.

> **Not yet verified:** that Ubuntu 24.04's packages write AVIF, and whether they can read DNG raw files. It wasn't checked locally because Docker wasn't running. If the run fails on `.avif`, tell Claude; the fix is a small change to the workflow's install step.

If a card stays on **Processing** for more than 30 minutes, it shows a **Retry** button for Jonathan. If retrying doesn't help, the GitHub token has probably expired. Make a new one (section 5) and `wrangler secret put GITHUB_TOKEN` again. You can also open the Actions tab and choose **Run workflow** with an empty item id to process everything that is waiting.

## Limits worth knowing

All of these are free-tier limits. Going past them causes errors, never charges, except for R2 storage, which the 9.5 GB guard keeps in check.

- **Worker requests: 100,000 per day.** Pages are free static files, but every photo, video chunk and API call goes through the Worker. One gallery visit is roughly 50–150 requests, so this is around 1,000 visits a day. If the site outgrows that, Workers Paid costs $5 a month.
- **R2 storage: 9.5 GB enforced.** That is about 25–30 minutes of 4K drone video at the current quality. Delete old items in the admin to free space.
- **R2 reads: 10 million per month.**
- **GitHub Actions:** free on public repos.
- **Cloudflare Access:** free for up to 50 users.

## Local development

```bash
npm run db:migrate:local
cp .dev.vars.example .dev.vars        # then set a JOB_TOKEN; REQUIRE_ACCESS=0 is local-only
npm run dev                           # site http://localhost:8787 · admin http://admin.localhost:8787
npx vitest run                        # Worker tests
python3 -m unittest discover -s tests/python
node tests/browser/admin.check.mjs    # these three need `npm run dev`
node tests/browser/site.check.mjs
node tests/browser/gallery.check.mjs  # needs imported items with videos
```
