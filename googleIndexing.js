import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const INDEXING_API_URL = 'https://indexing.googleapis.com/v3/urlNotifications:publish';
const INDEXING_SCOPE = 'https://www.googleapis.com/auth/indexing';
const MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 30_000;

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

// Loads either credential type:
//   - service account JSON (client_email + private_key)
//   - authorized_user JSON from `gcloud auth application-default login`
//     or any OAuth installed-app flow (client_id + client_secret + refresh_token)
// GOOGLE_INDEXING_CREDENTIALS accepts inline JSON or a file path;
// GOOGLE_APPLICATION_CREDENTIALS is used as a fallback path.
export async function loadIndexingCredentials(env = process.env) {
  const raw = env.GOOGLE_INDEXING_CREDENTIALS?.trim() || env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (!raw) {
    throw new Error('GOOGLE_INDEXING_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS is not set');
  }

  const json = raw.startsWith('{') ? raw : await readFile(raw, 'utf8');
  const credentials = JSON.parse(json);

  if (credentials.type === 'authorized_user' || credentials.refresh_token) {
    if (!credentials.client_id || !credentials.client_secret || !credentials.refresh_token) {
      throw new Error('Authorized-user credentials must include client_id, client_secret and refresh_token');
    }
    return { kind: 'authorized_user', ...credentials };
  }

  if (!credentials.client_email || !credentials.private_key) {
    throw new Error('Credentials must be a service account (client_email + private_key) or authorized_user JSON');
  }

  return { kind: 'service_account', ...credentials };
}

const tokenCache = new Map();

function tokenCacheKey(credentials) {
  return credentials.client_email
    || `${credentials.client_id}:${credentials.refresh_token?.slice(-12)}`;
}

async function requestToken(credentials, body, fetchImpl) {
  const response = await fetchImpl(credentials.token_uri || TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Google OAuth token request failed (${response.status}): ${text}`);
  }

  return response.json();
}

async function serviceAccountAssertion(credentials) {
  const now = Math.floor(Date.now() / 1000);
  const unsignedToken = [
    base64UrlJson({ alg: 'RS256', typ: 'JWT' }),
    base64UrlJson({
      iss: credentials.client_email,
      scope: INDEXING_SCOPE,
      aud: credentials.token_uri || TOKEN_URL,
      iat: now,
      exp: now + 3600
    })
  ].join('.');

  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(unsignedToken), credentials.private_key)
    .toString('base64url');

  return `${unsignedToken}.${signature}`;
}

async function fetchAccessToken(credentials, fetchImpl = fetch) {
  const cacheKey = tokenCacheKey(credentials);
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const payload = credentials.kind === 'authorized_user'
    ? await requestToken(credentials, {
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        refresh_token: credentials.refresh_token,
        grant_type: 'refresh_token'
      }, fetchImpl)
    : await requestToken(credentials, {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: await serviceAccountAssertion(credentials)
      }, fetchImpl);

  tokenCache.set(cacheKey, {
    token: payload.access_token,
    expiresAt: Date.now() + (payload.expires_in || 3600) * 1000
  });

  return payload.access_token;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function publishUrlNotification(url, type = 'URL_UPDATED', {
  credentials,
  fetchImpl = fetch
} = {}) {
  const account = credentials || await loadIndexingCredentials();
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const accessToken = await fetchAccessToken(account, fetchImpl);
      const headers = {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json'
      };
      const quotaProject = account.quota_project_id || process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
      if (quotaProject) {
        headers['x-goog-user-project'] = quotaProject;
      }

      const response = await fetchImpl(INDEXING_API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url, type }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });

      if (response.ok) {
        return { url, type, ok: true };
      }

      const body = await response.text();
      lastError = new Error(`Indexing API request failed (${response.status}): ${body}`);

      if (response.status !== 429 && response.status < 500) {
        break;
      }
    } catch (err) {
      lastError = err;
    }

    if (attempt < MAX_ATTEMPTS) {
      await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }

  return { url, type, ok: false, error: lastError?.message || 'Unknown error' };
}

export async function publishUrlNotifications(urls, options = {}) {
  const results = [];

  for (const [index, url] of urls.entries()) {
    const result = await publishUrlNotification(url, options.type, options);
    results.push(result);
    options.onResult?.(result, index + 1, urls.length);
  }

  return {
    published: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok),
    results
  };
}
