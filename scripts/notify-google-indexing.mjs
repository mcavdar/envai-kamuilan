#!/usr/bin/env node
// Publishes Google Indexing API notifications for /ilan/* job pages.
//
// Jobs are written to MongoDB directly by the ingestion shell scripts, so this
// script is meant to run after an ingestion/update pass:
//
//   node scripts/notify-google-indexing.mjs                 # jobs from last 24h
//   node scripts/notify-google-indexing.mjs --since 7d
//   node scripts/notify-google-indexing.mjs --job <mongoId|publicJobId>
//   node scripts/notify-google-indexing.mjs --job <id> --type URL_DELETED
//   node scripts/notify-google-indexing.mjs --inactive-only --type URL_DELETED --since all
//   node scripts/notify-google-indexing.mjs --collection jobs_backup027 \
//       --only-missing --type URL_DELETED --since all
//   node scripts/notify-google-indexing.mjs --collection jobs_backup027 \
//       --only-missing --type URL_DELETED --since all --max-urls 200 --skip 200
//   node scripts/notify-google-indexing.mjs --dry-run
//
// Required env (root .env or environment):
//   MONGODB_URI
//   GOOGLE_INDEXING_CREDENTIALS  — service account JSON, authorized_user JSON
//                                  (e.g. gcloud ADC), inline or file path.
//                                  Falls back to GOOGLE_APPLICATION_CREDENTIALS.
//   PUBLIC_BASE_URL              — optional, defaults to https://kamuilan.envai.tr

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { isIndexableJobPosting } from '../server.js';
import { publishUrlNotifications } from '../googleIndexing.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(rootDir, '.env') });

const DEFAULT_BASE_URL = 'https://kamuilan.envai.tr';
const PUBLIC_JOB_ID_PATTERN = /^([a-f\d]{24})-(\d+)$/;

function usage() {
  console.log(`Usage: node scripts/notify-google-indexing.mjs [options]

Options:
  --since <value>   Notify jobs inserted after this point. Accepts ISO date,
                    relative values like 24h, 7d, or "all" (default: 24h)
  --job <id>        Notify a single job document (Mongo ObjectId or public
                    job id like <objectId>-<index>)
  --collection <c>  Read documents from this collection instead of "jobs"
                    (e.g. a jobs_backup* collection)
  --only-missing    With --collection: only notify documents whose _id is no
                    longer present in the "jobs" collection
  --inactive-only   Only notify documents with is_active: false (requires
                    --type URL_DELETED)
  --type <type>     URL_UPDATED (default) or URL_DELETED
  --limit <n>       Maximum number of job documents to process
  --skip <n>        Skip the first n URLs (for batching large runs across days)
  --max-urls <n>    Publish at most n URLs (for batching large runs across days)
  --dry-run         Print the URLs without calling the Indexing API
  --help            Show this help`);
}

function parseArgs(argv) {
  const options = {
    since: '24h',
    type: 'URL_UPDATED',
    dryRun: false,
    limit: Number.POSITIVE_INFINITY,
    job: null,
    collection: 'jobs',
    onlyMissing: false,
    inactiveOnly: false,
    skip: 0,
    maxUrls: Number.POSITIVE_INFINITY
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };

    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--since') options.since = next();
    else if (arg === '--job') options.job = next();
    else if (arg === '--collection') options.collection = next();
    else if (arg === '--only-missing') options.onlyMissing = true;
    else if (arg === '--inactive-only') options.inactiveOnly = true;
    else if (arg === '--type') options.type = next().toUpperCase();
    else if (arg === '--limit') options.limit = Number(next());
    else if (arg === '--skip') options.skip = Number(next());
    else if (arg === '--max-urls') options.maxUrls = Number(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!['URL_UPDATED', 'URL_DELETED'].includes(options.type)) {
    throw new Error('--type must be URL_UPDATED or URL_DELETED');
  }

  if (!Number.isFinite(options.limit) && options.limit !== Number.POSITIVE_INFINITY) {
    throw new Error('--limit must be a positive number');
  }

  if (options.onlyMissing && options.collection === 'jobs') {
    throw new Error('--only-missing requires --collection to point at a different collection');
  }

  if (options.inactiveOnly && options.type !== 'URL_DELETED') {
    throw new Error('--inactive-only requires --type URL_DELETED');
  }

  for (const [name, value] of [['--skip', options.skip], ['--max-urls', options.maxUrls]]) {
    if (!Number.isFinite(value) && value !== Number.POSITIVE_INFINITY) {
      throw new Error(`${name} must be a non-negative number`);
    }
    if (value < 0) throw new Error(`${name} must be a non-negative number`);
  }

  return options;
}

function parseSince(value) {
  if (value.trim().toLowerCase() === 'all') {
    return new Date(0);
  }

  const relative = /^(\d+)\s*([hd])$/i.exec(value.trim());
  if (relative) {
    const amount = Number(relative[1]);
    const unitMs = relative[2].toLowerCase() === 'd' ? 86_400_000 : 3_600_000;
    return new Date(Date.now() - amount * unitMs);
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --since value: ${value}`);
  }
  return date;
}

function parseJobObjectId(value) {
  const publicMatch = PUBLIC_JOB_ID_PATTERN.exec(value);
  const objectIdHex = publicMatch ? publicMatch[1] : value;

  if (!/^[a-f\d]{24}$/i.test(objectIdHex)) {
    throw new Error(`Invalid job id: ${value}`);
  }

  return new mongoose.Types.ObjectId(objectIdHex);
}

function projectPosting(doc, index) {
  const extract = doc.extract_result || {};
  const posting = (extract.job_postings || [])[index] || {};

  return {
    job_id: `${doc._id}-${index}`,
    announcement_title: extract.announcement_title,
    organization_name: extract.organization_name,
    datePosted: extract.datePosted,
    application_start_date: extract.application_start_date,
    created_at: doc.created_at,
    job_title: posting.job_title,
    job_description: posting.job_description,
    qualifications: posting.qualifications,
    specific_requirements: posting.specific_requirements,
    general_requirements: extract.general_requirements,
    special_requirements: extract.special_requirements
  };
}

function collectUrls(docs, { baseUrl, type }) {
  const urls = [];

  for (const doc of docs) {
    const postingCount = doc.extract_result?.job_postings?.length || 0;

    for (let index = 0; index < postingCount; index++) {
      if (type === 'URL_UPDATED' && !isIndexableJobPosting(projectPosting(doc, index))) {
        continue;
      }

      urls.push(`${baseUrl}/ilan/${doc._id}-${index}`);
    }
  }

  return urls;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error('MONGODB_URI is not set');
  }

  const baseUrl = (process.env.PUBLIC_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');

  await mongoose.connect(mongoUri);
  const jobs = mongoose.connection.collection('jobs');
  const source = mongoose.connection.collection(options.collection);

  let docs;
  const filter = options.inactiveOnly ? { is_active: false } : {};
  if (options.job) {
    const doc = await source.findOne({ _id: parseJobObjectId(options.job), ...filter });
    docs = doc ? [doc] : [];
    if (!docs.length) {
      console.log(`No job document found for ${options.job} in ${options.collection}`);
      return;
    }
  } else {
    const sinceDate = parseSince(options.since);
    const sinceObjectId = mongoose.Types.ObjectId.createFromTime(Math.floor(sinceDate.getTime() / 1000));
    docs = await source
      .find({ _id: { $gte: sinceObjectId }, ...filter })
      .sort({ _id: 1 })
      .limit(Number.isFinite(options.limit) ? options.limit : 0)
      .toArray();
    console.log(`Found ${docs.length} job document(s) in ${options.collection} since ${sinceDate.toISOString()}`);
  }

  if (options.onlyMissing) {
    const CHUNK_SIZE = 1000;
    const existingIds = new Set();
    for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
      const chunk = docs.slice(i, i + CHUNK_SIZE).map(doc => doc._id);
      const stillPresent = await jobs
        .find({ _id: { $in: chunk } }, { projection: { _id: 1 } })
        .toArray();
      for (const doc of stillPresent) existingIds.add(doc._id.toString());
    }

    const before = docs.length;
    docs = docs.filter(doc => !existingIds.has(doc._id.toString()));
    console.log(`${before - docs.length} document(s) still exist in "jobs"; ${docs.length} are missing.`);
  }

  let urls = collectUrls(docs, { baseUrl, type: options.type });

  if (options.skip || Number.isFinite(options.maxUrls)) {
    const total = urls.length;
    urls = urls.slice(options.skip, options.skip + options.maxUrls);
    console.log(`Batch: ${urls.length} of ${total} URL(s) (skip=${options.skip}, max=${options.maxUrls}).`);
  }

  if (!urls.length) {
    console.log('No notification URLs to publish.');
    return;
  }

  if (options.dryRun) {
    for (const url of urls) console.log(`[dry-run] ${options.type} ${url}`);
    console.log(`${urls.length} URL(s) would be published.`);
    return;
  }

  const { published, failed } = await publishUrlNotifications(urls, {
    type: options.type,
    onResult: (result, index, total) => {
      const status = result.ok ? 'OK' : `FAILED (${result.error})`;
      console.log(`[${index}/${total}] ${result.type} ${result.url} — ${status}`);
    }
  });

  console.log(`Published ${published}/${urls.length} URL(s) as ${options.type}.`);
  if (failed.length) process.exitCode = 1;
}

main()
  .catch(err => {
    console.error(err.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState) {
      await mongoose.connection.close();
    }
  });
