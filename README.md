# Kamu İlan: Graduation-Filtered Job Listings

An Express and MongoDB job-listing application that serves a web frontend and provides endpoints for searching and viewing job listings, including graduation-related filters.

## Requirements

- Node.js and npm
- MongoDB (the Docker Compose configuration uses MongoDB 7)

## Setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` and configure `MONGODB_URI`, `PORT`, and, if needed, `PUBLIC_BASE_URL`.
3. Start the server with `npm start`.

Run the test suite with `npm test`.

## PDF extraction scripts

The scripts in `scripts/` load their configuration from `scripts/.env`. Set
`LLAMAINDEX_API_KEY` there along with the other settings required by the
selected script. The LlamaIndex requests use this value as a Bearer token.
Keep this file local; `.env` files are ignored by Git and must not be committed.

## API

- `GET /api/health` — health check
- `GET /api/jobs/mezuniyetler` — available graduation filters
- `GET /api/jobs` — search and list jobs
- `GET /api/jobs/:jobId` — retrieve a job

The OpenAPI 3.0 specification is available at [`/openapi.json`](./openapi.json) and is served at `GET /openapi.json`.

The public frontend is served by the Express application. The repository also includes a Dockerfile and a development Compose configuration.

## SEO

- `GET /` and `GET /api/jobs` list active job postings only; inactive postings remain available through their direct `/ilan/<job_id>` links.
- `GET /sitemap.xml` lists the homepage and active, indexable job postings with `lastmod`/`changefreq`.
- `GET /ilan/:jobId` emits `JobPosting` JSON-LD including `datePosted` (falling back to `created_at` or the document ObjectId time) and an `identifier` per posting.
- `/pdf-viewer` responses include `X-Robots-Tag: noindex, nofollow, noarchive`; keep this route crawlable in `robots.txt` so search engines can read the directive.

## Google Indexing API

Job documents are inserted into MongoDB by the ingestion scripts, outside the web server. After an ingestion or update pass, notify Google about new or changed job pages:

```sh
node scripts/notify-google-indexing.mjs --since 24h --dry-run   # preview
node scripts/notify-google-indexing.mjs --since 24h             # publish URL_UPDATED
node scripts/notify-google-indexing.mjs --job <mongoId|jobId>   # single job
node scripts/notify-google-indexing.mjs --job <id> --type URL_DELETED
node scripts/notify-google-indexing.mjs --inactive-only --type URL_DELETED --since all --dry-run
```

Use `--inactive-only` to send `URL_DELETED` notifications for jobs in `jobs` where `is_active` is `false`. This only notifies Google; it does not modify or delete MongoDB documents. Remove `--dry-run` to publish the notifications.

To notify Google about jobs that disappeared from the source site, run after an ingestion pass against the backup collection — `--only-missing` keeps only documents whose `_id` is no longer in `jobs`:

```sh
node scripts/notify-google-indexing.mjs \
  --collection jobs_backup027 --only-missing --type URL_DELETED --since all
```

Always `--dry-run` first to review the URL list.

Set `GOOGLE_INDEXING_CREDENTIALS` (or `GOOGLE_APPLICATION_CREDENTIALS`) to credentials as inline JSON or a file path. Two credential types are supported:

- **Service account** — the JSON key file. The service account's `client_email` must be added as an owner of the site in Search Console. Note: since ~April 2026 Google has a known bug where *newly created* service accounts can't be added ("email not found"); older service accounts still work.
- **Authorized user** — a Google account that owns the site in Search Console. Easiest via gcloud:

  ```sh
  gcloud auth application-default login \
    --scopes=https://www.googleapis.com/auth/indexing,https://www.googleapis.com/auth/cloud-platform
  ```

  then point `GOOGLE_INDEXING_CREDENTIALS` at `~/.config/gcloud/application_default_credentials.json` (or copy it somewhere safe — it contains a refresh token).

Note the Indexing API quota is limited (~200 publish requests/day by default), so prefer narrow `--since` windows.