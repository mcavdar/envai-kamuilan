import express from 'express';
import mongoose from 'mongoose';
import compression from 'compression';
import dotenv from 'dotenv';
import path from 'path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import axios from 'axios';
import { SocksProxyAgent } from 'socks-proxy-agent';

dotenv.config();

const configuredPublicBaseUrl = process.env.PUBLIC_BASE_URL?.trim();
let publicBaseUrl = '';

if (configuredPublicBaseUrl) {
  try {
    const parsedPublicBaseUrl = new URL(configuredPublicBaseUrl);
    if (!['http:', 'https:'].includes(parsedPublicBaseUrl.protocol)) {
      throw new Error('PUBLIC_BASE_URL must use HTTP or HTTPS');
    }
    publicBaseUrl = parsedPublicBaseUrl.origin;
  } catch (err) {
    console.error(`Invalid PUBLIC_BASE_URL: ${err.message}`);
    process.exit(1);
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(compression());

// Statik frontend — index.html is rendered by GET / so crawlers see job links
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// --- Job Schema & Model ---
const jobSchema = new mongoose.Schema({}, {
    strict: false
});

const Job = mongoose.model('Job', jobSchema);
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_FILTER_LENGTH = 200;
const MAX_PAGE_NUMBER = 1_000_000;
const HOME_PAGE_SIZE = 12;
const EXPIRED_JOB_VALID_THROUGH = '2026-01-01';
const publicJobListingMatch = { is_active: { $ne: false } };
const homepageTemplatePath = path.join(__dirname, 'public', 'index.html');
const pdfProxyUrl = process.env.PDF_PROXY_URL || 'socks5h://127.0.0.1:1080';
const pdfProxyAgent = new SocksProxyAgent(pdfProxyUrl, {
  rejectUnauthorized: false
});

export function parsePositiveInteger(value, fallback, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;

  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

// Utility to escape regex control characters safely
function escapeRegex(text) {
    return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

const turkishSearchCharacterGroups = {
  c: 'cCçÇ',
  ç: 'cCçÇ',
  g: 'gGğĞ',
  ğ: 'gGğĞ',
  i: 'iIİı',
  ı: 'iIİı',
  o: 'oOöÖ',
  ö: 'oOöÖ',
  s: 'sSşŞ',
  ş: 'sSşŞ',
  u: 'uUüÜ',
  ü: 'uUüÜ'
};

export function createSearchRegex(value) {
  const normalized = value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('tr-TR');
  const pattern = Array.from(normalized, character => {
    if (character === ' ') return '\\s+';

    const turkishGroup = turkishSearchCharacterGroups[character];
    return turkishGroup ? `[${turkishGroup}]` : escapeRegex(character);
  }).join('');

  return { $regex: pattern, $options: 'i' };
}

const jobProjection = {
  _id: 0,
  job_id: {
    $concat: [
      { $toString: "$_id" },
      "-",
      { $toString: "$__postingIndex" }
    ]
  },
  announcement_title: "$extract_result.announcement_title",
  organization_name: "$extract_result.organization_name",
  datePosted: "$extract_result.datePosted",
  application_start_date: "$extract_result.application_start_date",
  application_end_date: "$extract_result.application_end_date",
  application_period: "$extract_result.application_period",
  application_deadline: "$extract_result.application_deadline",
  application_details: "$extract_result.application_details",
  application_process: "$extract_result.application_process",
  required_documents: "$extract_result.required_documents",
  general_requirements: "$extract_result.general_requirements",
  special_requirements: "$extract_result.special_requirements",
  evaluation_process: "$extract_result.evaluation_process",
  exam_details: "$extract_result.exam_details",
  application_url: "$extract_result.application_url",
  application_method: "$extract_result.application_method",
  file_url: "$file_url",
  job_title: "$extract_result.job_postings.job_title",
  department: "$extract_result.job_postings.department",
  job_description: "$extract_result.job_postings.job_description",
  qualifications: "$extract_result.job_postings.qualifications",
  specific_requirements: "$extract_result.job_postings.specific_requirements",
  number_of_positions: "$extract_result.job_postings.number_of_positions",
  location: "$extract_result.job_postings.location",
  jobLocation: "$extract_result.job_postings.jobLocation",
  employment_type: "$extract_result.job_postings.employment_type",
  employmentType: "$extract_result.job_postings.employmentType",
  salary_information: "$extract_result.job_postings.salary_information",
  baseSalary: "$extract_result.job_postings.baseSalary",
  mezuniyet: "$extract_result.job_postings.mezuniyet",
  created_at: "$created_at",
  is_active: { $ifNull: ["$is_active", true] }
};

function parsePublicJobId(value) {
  if (typeof value !== 'string') return null;

  const match = /^([a-f\d]{24})-(\d+)$/.exec(value);
  if (!match) return null;

  const postingIndex = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(postingIndex) || postingIndex < 0) return null;

  return {
    sourceId: new mongoose.Types.ObjectId(match[1]),
    postingIndex
  };
}

export function datePostedFromJobId(jobId) {
  const parsed = parsePublicJobId(jobId);
  if (!parsed) return null;

  const timestamp = parsed.sourceId.getTimestamp();
  return Number.isNaN(timestamp.getTime()) ? null : timestamp.toISOString().slice(0, 10);
}

function publicJobLookupPipeline(publicJobId) {
  const parsedId = parsePublicJobId(publicJobId);
  if (!parsedId) return null;

  return [
    { $match: { _id: parsedId.sourceId } },
    {
      $unwind: {
        path: "$extract_result.job_postings",
        includeArrayIndex: "__postingIndex"
      }
    },
    { $match: { __postingIndex: parsedId.postingIndex } },
    { $project: jobProjection }
  ];
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function contentItems(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    const placeholder = text.toLocaleLowerCase('tr-TR').replace(/\s+/gu, ' ').replace(/[.!?]+$/u, '');
    if (!text || placeholder === 'ilan detayları' || placeholder === 'job details') return [];
    return [text];
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return [String(value)];
  }

  if (Array.isArray(value)) {
    return value.flatMap(contentItems);
  }

  return [];
}

export function jobHasStructuredDetails(job = {}) {
  return [
    job.job_description,
    job.qualifications,
    job.specific_requirements,
    job.general_requirements,
    job.special_requirements
  ].some(value => contentItems(value).length > 0);
}

function renderJobDescription(job) {
  const sections = [];
  const rawLocation = typeof job.jobLocation === 'string' ? job.jobLocation : job.location;
  const addSection = (heading, value) => {
    const items = contentItems(value);
    if (!items.length) return;

    const content = items.length > 1
      ? `<ul>${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
      : `<p>${escapeHtml(items[0])}</p>`;
    sections.push(`<h2>${escapeHtml(heading)}</h2>${content}`);
  };

  addSection('Görev ve sorumluluklar', job.job_description);
  addSection('Birim', job.department);
  addSection('Çalışma yeri', rawLocation);
  addSection('Kadro sayısı', job.number_of_positions);
  addSection('Çalışma türü', job.employment_type || job.employmentType);
  addSection('Ücret bilgisi', job.salary_information);
  addSection('Mezuniyet ve nitelikler', job.qualifications);
  addSection('Pozisyona özel şartlar', job.specific_requirements);
  addSection('Genel başvuru şartları', job.general_requirements);
  addSection('İlana özel şartlar', job.special_requirements);
  addSection('Başvuru yöntemi', job.application_method);
  addSection('Başvuru dönemi', job.application_period);
  addSection('Başvuru tarihleri', [
    job.application_start_date ? `Başlangıç: ${job.application_start_date}` : '',
    job.application_end_date ? `Son başvuru tarihi: ${job.application_end_date}` : '',
    job.application_deadline ? `Son başvuru saati: ${job.application_deadline}` : ''
  ].filter(Boolean));
  addSection('Başvuru detayları', job.application_details);
  addSection('Başvuru adımları', job.application_process);
  addSection('Gerekli belgeler', job.required_documents);
  addSection('Değerlendirme süreci', job.evaluation_process);

  if (job.exam_details && typeof job.exam_details === 'object' && !Array.isArray(job.exam_details)) {
    const examDetails = [
      ['Sınav türü', job.exam_details.exam_type],
      ['Sınav tarihi', job.exam_details.exam_date],
      ['Sınav saati', job.exam_details.exam_time],
      ['Sınav yeri', job.exam_details.exam_location],
      ['Sınav konuları', job.exam_details.exam_content],
      ['Sınav notları', job.exam_details.exam_notes]
    ];
    const details = examDetails.flatMap(([label, value]) => {
      const items = contentItems(value);
      return items.map(item => `${label}: ${item}`);
    });
    addSection('Sınav bilgileri', details);
  }

  return sections.join('');
}

export function normalizeSchemaDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  const isoMatch = /^\d{4}-\d{2}-\d{2}$/.exec(trimmed);
  if (isoMatch) return trimmed;

  const dmyMatch = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(trimmed);
  if (dmyMatch) {
    const [, day, month, year] = dmyMatch;
    const date = new Date(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString().slice(0, 10);
    }
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }

  return null;
}

export function resolveDatePosted(job = {}) {
  return normalizeSchemaDate(job.datePosted)
    || normalizeSchemaDate(job.application_start_date)
    || normalizeSchemaDate(job.created_at)
    || datePostedFromJobId(job.job_id);
}

export function isJobExpired(job = {}, now = new Date()) {
  if (typeof job.is_active === 'boolean') return !job.is_active;

  const endDate = normalizeSchemaDate(job.application_end_date);
  if (!endDate) return false;

  const today = now.toISOString().slice(0, 10);
  return today > endDate;
}

export function isIndexableJobPosting(job) {
  return jobHasStructuredDetails(job) && Boolean(resolveDatePosted(job));
}

export function normalizeEmploymentType(value) {
  if (typeof value !== 'string') return 'FULL_TIME';

  const lowered = value.toLowerCase();
  if (lowered.includes('tam') || lowered.includes('kadrolu') || lowered.includes('full')) return 'FULL_TIME';
  if (lowered.includes('yarı') || lowered.includes('part')) return 'PART_TIME';
  if (lowered.includes('sözleşme') || lowered.includes('contract') || lowered.includes('temporary')) return 'CONTRACTOR';
  if (lowered.includes('geçici') || lowered.includes('dönem') || lowered.includes('temporary')) return 'TEMPORARY';
  if (lowered.includes('sağlık') || lowered.includes('intörn') || lowered.includes('staj')) return 'OTHER';

  return 'FULL_TIME';
}

function normalizeBaseSalary(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const amountMatch = /\d+(?:[.,]\d{1,3})*/.exec(trimmed);
  if (!amountMatch) return undefined;

  const numericValue = Number(amountMatch[0].replace('.', '').replace(',', '.'));
  if (!Number.isFinite(numericValue)) return undefined;

  return {
    '@type': 'MonetaryAmount',
    currency: 'TRY',
    value: {
      '@type': 'QuantitativeValue',
      value: numericValue,
      unitText: 'TRY'
    }
  };
}

function normalizeJobLocation(value) {
  if (typeof value !== 'string') return null;

  const parts = value
    .split(',')
    .map(part => part.trim())
    .filter(part => part && !['none', 'null', 'unknown', 'belirsiz'].includes(part.toLocaleLowerCase('tr-TR')));

  return parts.length ? parts.join(', ') : null;
}

const googleAnalyticsTag = `<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-5ZGS3VKJ"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
</script>`;

function renderNotFoundPage() {
  return `<!doctype html>
<html lang="tr">
<head>
  ${googleAnalyticsTag}
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Sayfa bulunamadı | Kamu İlanları</title>
  <style>
    :root { --ink: #17202a; --muted: #53606b; --blue: #145da0; --blue-dark: #0e4679; --paper: #fff; --wash: #f4f6f8; --line: #d9e0e6; --accent: #d96b3f; }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--wash); font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    a { color: var(--blue); }
    .site-header { border-bottom: 1px solid var(--line); background: var(--paper); }
    .header-inner, main, .site-footer-inner { width: min(calc(100% - 48px), 1180px); margin: 0 auto; }
    .header-inner { display: flex; min-height: 78px; align-items: center; }
    .brand { display: inline-flex; align-items: center; gap: 13px; color: var(--ink); text-decoration: none; }
    .brand-mark { display: grid; width: 38px; height: 38px; place-items: center; border: 2px solid var(--blue); color: var(--blue); font: 700 20px/1 Georgia, serif; }
    .brand-name { font: 700 22px/1 Georgia, "Times New Roman", serif; }
    main { display: grid; min-height: calc(100vh - 203px); align-content: center; padding: 64px 0; }
    .content { max-width: 680px; }
    .eyebrow, .footer-eyebrow { margin: 0 0 12px; color: var(--accent); font-size: 12px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
    h1 { max-width: 640px; margin: 0 0 16px; font: 400 clamp(2.7rem, 7vw, 5rem)/1.02 Georgia, "Times New Roman", serif; letter-spacing: -.045em; }
    .description { max-width: 560px; margin: 0 0 28px; color: var(--muted); font-size: 17px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    .button { display: inline-flex; align-items: center; padding: 10px 14px; border: 1px solid var(--blue); color: var(--paper); background: var(--blue); font-weight: 700; text-decoration: none; }
    .button:hover { background: var(--blue-dark); }
    .button.secondary { color: var(--blue); background: var(--paper); }
    .button.secondary:hover { color: var(--blue-dark); background: #f8fbfd; }
    .help { max-width: 440px; margin-top: 42px; padding: 16px 18px; border-left: 3px solid var(--accent); color: var(--muted); background: var(--paper); }
    .help strong { display: block; margin-bottom: 3px; color: var(--ink); font: 400 20px/1.2 Georgia, serif; }
    .site-footer { border-top: 1px solid var(--line); background: var(--paper); }
    .site-footer-inner { display: flex; min-height: 124px; align-items: center; justify-content: space-between; gap: 24px; padding: 26px 0; }
    .footer-eyebrow { margin-bottom: 4px; font-size: 11px; }
    .footer-copy { margin: 0; color: var(--muted); font-size: 14px; }
    .contact-link { color: var(--blue); font-weight: 700; text-decoration: none; }
    .contact-link:hover { text-decoration: underline; }
    @media (max-width: 600px) {
      .header-inner, main, .site-footer-inner { width: min(calc(100% - 28px), 1180px); }
      .header-inner { min-height: 68px; }
      .brand-name { font-size: 20px; }
      main { min-height: calc(100vh - 185px); padding: 48px 0; }
      .site-footer-inner { align-items: flex-start; flex-direction: column; }
    }
  </style>
</head>
<body>
  <header class="site-header">
    <div class="header-inner">
      <a class="brand" href="/" aria-label="Kamu İlanları ana sayfa">
        <span class="brand-mark" aria-hidden="true">K</span>
        <span class="brand-name">Kamu İlanları</span>
      </a>
    </div>
  </header>
  <main>
    <div class="content">
      <p class="eyebrow">410 · İlan artık mevcut değil</p>
      <h1>Bu ilan artık burada değil.</h1>
      <p class="description">Bağlantı yanlış olabilir veya ilan yayından kaldırılmış olabilir. Güncel ilanlara dönerek yeni bir arama yapabilirsiniz.</p>
      <div class="actions">
        <a class="button" href="/">İlanlara dön <span aria-hidden="true">↗</span></a>
        <a class="button secondary" href="/">Yeni arama yap</a>
      </div>
      <div class="help">
        <strong>Bir sorun mu var?</strong>
        Bağlantının hatalı olduğunu düşünüyorsanız <a href="mailto:mc@envai.tr">mc@envai.tr</a> adresinden bize ulaşabilirsiniz.
      </div>
    </div>
  </main>
  <footer class="site-footer">
    <div class="site-footer-inner">
      <div>
        <p class="footer-eyebrow">Yardıma mı ihtiyacınız var?</p>
        <p class="footer-copy">Kamu ve akademik ilanları tek yerde takip edin.</p>
      </div>
      <a class="contact-link" href="mailto:mc@envai.tr">mc@envai.tr ↗</a>
    </div>
  </footer>
</body>
</html>`;
}

export function renderJobDetailPage(job, pageUrl) {
  const title = job.job_title || 'İlan detayı';
  const organization = job.organization_name || 'Kamu İlanları';
  const isExpired = isJobExpired(job);
  const expiredBanner = isExpired
    ? '<div class="expired-banner" role="status"><strong>Bu ilanın süresi geçmiştir.</strong><span>İlan bilgileri arşiv amacıyla görüntülenmektedir.</span></div>'
    : '';
  const description = renderJobDescription(job);
  const hasJobDetails = jobHasStructuredDetails(job);
  const hasExtractedContent = description.length > 0;
  const imageUrl = new URL('/kamuilan.webp', pageUrl).toString();
  const safeApplicationUrl = typeof job.application_url === 'string' && /^https?:\/\//i.test(job.application_url)
    ? job.application_url
    : null;
  const fileTarget = typeof job.file_url === 'string'
    ? job.file_url.replace(/\.json$/i, '')
    : '';
  const documentUrl = fileTarget
    ? `/pdf-viewer?targetUrl=${encodeURIComponent(fileTarget)}`
    : '';
  const shareHtml = '<p><button class="button secondary" id="shareJob" type="button">Paylaş</button> <span id="shareStatus" role="status" aria-live="polite"></span></p>';
  const normalizedLocation = normalizeJobLocation(
    typeof job.jobLocation === 'string' ? job.jobLocation : job.location
  );
  const normalizedDatePosted = resolveDatePosted(job);
  const normalizedValidThrough = isExpired
    ? EXPIRED_JOB_VALID_THROUGH
    : normalizeSchemaDate(job.application_end_date || job.validThrough);
  const normalizedEmploymentType = normalizeEmploymentType(job.employment_type || job.employmentType);
  const normalizedBaseSalary = normalizeBaseSalary(job.salary_information || job.baseSalary);
  const includeJobPosting = hasJobDetails && Boolean(normalizedDatePosted);

  const structuredData = includeJobPosting ? JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title,
    description,
    hiringOrganization: {
      '@type': 'Organization',
      name: organization
    },
    ...(job.job_id ? {
      identifier: {
        '@type': 'PropertyValue',
        name: organization,
        value: job.job_id
      }
    } : {}),
    url: pageUrl,
    datePosted: normalizedDatePosted,
    validThrough: normalizedValidThrough || undefined,
    employmentType: normalizedEmploymentType,
    jobLocation: {
      '@type': 'Place',
      ...(normalizedLocation ? { name: normalizedLocation } : {}),
      address: {
        '@type': 'PostalAddress',
        addressCountry: 'TR',
        ...(normalizedLocation ? { addressLocality: normalizedLocation } : {})
      }
    },
    baseSalary: normalizedBaseSalary || undefined
  }).replaceAll('<', '\\u003c') : '';
  const applicationHtml = safeApplicationUrl
    ? `<p><a class="button" href="${escapeHtml(safeApplicationUrl)}" target="_blank" rel="noopener">Başvuru sayfasını aç</a></p>`
    : '';
  const documentHtml = documentUrl
    ? `<p><a class="button secondary" href="${escapeHtml(documentUrl)}" target="_blank" rel="noopener">İlan belgesini aç</a></p>`
    : '';

  return `<!doctype html>
<html lang="tr">
<head>
  ${googleAnalyticsTag}
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | ${escapeHtml(organization)}</title>
  ${hasJobDetails ? '' : '<meta name="robots" content="noindex">'}
  <meta name="description" content="${escapeHtml(`${title} - ${organization}`)}">
  <link rel="canonical" href="${escapeHtml(pageUrl)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(`${title} - ${organization}`)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(pageUrl)}">
  <meta property="og:image" content="${escapeHtml(imageUrl)}">
  <meta property="og:image:alt" content="Kamu İlanları">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(`${title} - ${organization}`)}">
  <meta name="twitter:image" content="${escapeHtml(imageUrl)}">
  ${includeJobPosting ? `<script type="application/ld+json">${structuredData}</script>` : ''}
  <style>
    :root { color-scheme: light; --ink: #17202a; --muted: #53606b; --blue: #145da0; --line: #d9e0e6; --wash: #f4f6f8; }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--ink); background: var(--wash); font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { width: min(calc(100% - 32px), 820px); margin: 0 auto; padding: 34px 0 64px; }
    a { color: var(--blue); }
    .back { display: inline-block; margin-bottom: 24px; font-size: 14px; }
    article { padding: 30px; border: 1px solid var(--line); background: #fff; }
    h1 { margin: 0 0 8px; font: 400 clamp(2rem, 5vw, 3.2rem)/1.1 Georgia, "Times New Roman", serif; }
    h2 { margin: 28px 0 8px; font: 400 1.35rem/1.2 Georgia, "Times New Roman", serif; }
    .organization, .meta { color: var(--muted); }
    .description { white-space: pre-line; }
    .button { display: inline-block; margin: 8px 8px 0 0; padding: 9px 13px; border: 0; color: #fff; background: var(--blue); font: inherit; text-decoration: none; cursor: pointer; }
    .button.secondary { color: var(--blue); background: #fff; border: 1px solid var(--blue); }
    .expired-banner { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 16px; margin: 0 0 18px; padding: 14px 18px; border: 1px solid #a72d2d; color: #fff; background: #b93232; font-weight: 700; }
    .expired-banner span { font-weight: 400; }
    @media (max-width: 600px) { article { padding: 22px; } }
  </style>
</head>
<body>
  <main>
    <a class="back" href="/">← Tüm ilanlara dön</a>
    <article>
      ${expiredBanner}
      <h1>${escapeHtml(title)}</h1>
      <p class="organization">${escapeHtml(organization)}</p>
      ${job.announcement_title ? `<p class="meta">${escapeHtml(job.announcement_title)}</p>` : ''}
      ${job.number_of_positions ? `<p class="meta"><strong>Kadro:</strong> ${escapeHtml(job.number_of_positions)}</p>` : ''}
      ${job.application_end_date ? `<p class="meta"><strong>Son tarih:</strong> ${escapeHtml(job.application_end_date)}</p>` : ''}
      ${hasExtractedContent
    ? `<section class="description" aria-label="İlan detayları">${description}</section>`
    : '<p class="description">Bu ilan için ayrıntılı bilgi henüz çıkarılmadı. İlan belgesini inceleyerek görev, nitelik ve başvuru koşullarını öğrenebilirsiniz.</p>'}
      ${job.application_start_date ? `<p class="meta"><strong>Başvuru başlangıcı:</strong> ${escapeHtml(job.application_start_date)}</p>` : ''}
      ${job.application_deadline ? `<p class="meta"><strong>Başvuru son tarihi:</strong> ${escapeHtml(job.application_deadline)}</p>` : ''}
      ${shareHtml}
      ${applicationHtml}
      ${documentHtml}
    </article>
  </main>
  <script>
    const shareButton = document.getElementById('shareJob');
    const shareStatus = document.getElementById('shareStatus');

    async function copyShareUrl(url) {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
        return;
      }

      const textarea = document.createElement('textarea');
      textarea.value = url;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();

      if (!copied) throw new Error('Unable to copy URL');
    }

    shareButton.addEventListener('click', async () => {
      const url = window.location.href;
      shareButton.disabled = true;
      shareStatus.textContent = '';

      try {
        if (typeof navigator.share === 'function') {
          await navigator.share({ title: document.title, url });
          shareStatus.textContent = 'Paylaşım hazır.';
        } else {
          await copyShareUrl(url);
          shareStatus.textContent = 'Bağlantı kopyalandı.';
        }
      } catch (error) {
        if (error.name !== 'AbortError') shareStatus.textContent = 'Bağlantı kopyalanamadı.';
      } finally {
        shareButton.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function getPublicUrl(req, pathname) {
  const baseUrl = publicBaseUrl || `${req.protocol}://${req.get('host')}`;
  return new URL(pathname, `${baseUrl}/`).toString();
}

function unwindJobPostingsStage() {
  return {
    $unwind: {
      path: '$extract_result.job_postings',
      includeArrayIndex: '__postingIndex'
    }
  };
}

function jobSearchMatch({ unvanFilter, mezuniyetFilter, keywordFilter }) {
  const match = {};

  if (unvanFilter) {
    match['extract_result.job_postings.job_title'] = createSearchRegex(unvanFilter);
  }

  if (mezuniyetFilter) {
    match.$or = match.$or || [];
    match.$or.push(
      { 'extract_result.job_postings.mezuniyet': createSearchRegex(mezuniyetFilter) },
      { 'extract_result.job_postings.qualifications': createSearchRegex(mezuniyetFilter) }
    );
  }

  if (keywordFilter) {
    const regex = createSearchRegex(keywordFilter);
    const keywordConditions = [
      { 'extract_result.announcement_title': regex },
      { 'extract_result.organization_name': regex },
      { 'extract_result.job_postings.job_title': regex },
      { 'extract_result.job_postings.location': regex },
      { 'extract_result.job_postings.job_description': regex },
      { 'extract_result.job_postings.qualifications': regex },
      { 'extract_result.job_postings.specific_requirements': regex }
    ];

    if (match.$or) {
      match.$and = [
        { $or: match.$or },
        { $or: keywordConditions }
      ];
      delete match.$or;
    } else {
      match.$or = keywordConditions;
    }
  }

  return match;
}

async function queryJobs({
  keywordFilter,
  unvanFilter,
  mezuniyetFilter,
  pageNumber,
  pageSize
}) {
  const skip = (pageNumber - 1) * pageSize;
  const pipeline = [
    unwindJobPostingsStage(),
    { $match: publicJobListingMatch }
  ];
  const match = jobSearchMatch({ unvanFilter, mezuniyetFilter, keywordFilter });

  if (Object.keys(match).length) {
    pipeline.push({ $match: match });
  }

  const countPipeline = [...pipeline, { $count: 'total' }];

  pipeline.push(
    { $sort: { created_at: -1, _id: 1, __postingIndex: 1 } },
    { $skip: skip },
    { $limit: pageSize },
    { $project: jobProjection }
  );

  const [jobs, count] = await Promise.all([
    Job.aggregate(pipeline),
    Job.aggregate(countPipeline)
  ]);

  const total = count[0]?.total || 0;

  return {
    jobs,
    total,
    page: pageNumber,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize)
  };
}

export function lastmodFromJob(job) {
  return normalizeSchemaDate(job.created_at)
    || datePostedFromJobId(job.job_id)
    || resolveDatePosted(job);
}

export function buildSitemapXml({ homeUrl, jobs }) {
  const homepageLastmod = jobs
    .map(lastmodFromJob)
    .filter(Boolean)
    .sort()
    .at(-1);

  const urlEntries = [
    `  <url><loc>${escapeHtml(homeUrl)}</loc>${homepageLastmod ? `<lastmod>${homepageLastmod}</lastmod>` : ''}<changefreq>hourly</changefreq></url>`
  ];

  for (const job of jobs) {
    if (isJobExpired(job) || !isIndexableJobPosting(job) || !job.job_id) continue;

    const lastmod = lastmodFromJob(job);
    urlEntries.push(
      `  <url><loc>${escapeHtml(job.loc)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<changefreq>daily</changefreq></url>`
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urlEntries.join('\n'),
    '</urlset>'
  ].join('\n');
}

export function renderJobListCard(job) {
  const jobTitle = escapeHtml(job.job_title || 'Unvan belirtilmemiş');
  const expiredBanner = isJobExpired(job)
    ? '<div class="expired-banner">Bu ilan’ın süresi geçmiştir</div>'
    : '';
  const titleMarkup = job.job_id
    ? `<a class="card-title card-title-link" href="/ilan/${encodeURIComponent(job.job_id)}">${jobTitle}</a>`
    : `<div class="card-title">${jobTitle}</div>`;

  return `<article class="card">
          ${expiredBanner}
          ${titleMarkup}
          <div class="card-subtitle">${escapeHtml(job.organization_name || '')}</div>
          ${job.announcement_title ? `<div class="card-subtitle">${escapeHtml(job.announcement_title)}</div>` : ''}
          ${job.application_end_date ? `<div class="card-meta"><span class="meta-item"><span class="meta-label">Son tarih</span> ${escapeHtml(job.application_end_date)}</span></div>` : ''}
        </article>`;
}

function homePageQueryString({ unvan, keyword, page }) {
  const params = new URLSearchParams();
  if (unvan) params.set('unvan', unvan);
  if (keyword) params.set('keyword', keyword);
  if (page > 1) params.set('page', String(page));
  const query = params.toString();
  return query ? `/?${query}` : '/';
}

export function renderHomePageHtml(template, {
  jobs = [],
  total = 0,
  page = 1,
  totalPages = 1,
  unvan = '',
  keyword = ''
} = {}) {
  const cards = jobs.map(renderJobListCard).join('');
  const countText = jobs.length
    ? `${total} ilan bulundu`
    : 'İlanlar yükleniyor…';
  const prevHref = homePageQueryString({ unvan, keyword, page: Math.max(1, page - 1) });
  const nextHref = homePageQueryString({
    unvan,
    keyword,
    page: Math.min(Math.max(1, totalPages), page + 1)
  });
  const noscriptLinks = jobs
    .filter(job => job.job_id)
    .map(job => `<li><a href="/ilan/${encodeURIComponent(job.job_id)}">${escapeHtml(job.job_title || 'İlan')}</a></li>`)
    .join('');

  return template
    .replace(
      '<div class="list" id="liste"></div>',
      `<div class="list" id="liste">${cards}</div>${noscriptLinks ? `<noscript><ul class="ssr-job-links">${noscriptLinks}</ul></noscript>` : ''}`
    )
    .replace('İlanlar yükleniyor…', escapeHtml(countText))
    .replace('id="prevPage" href="./?page=1"', `id="prevPage" href="${escapeHtml(prevHref)}"`)
    .replace('id="nextPage" href="./?page=2"', `id="nextPage" href="${escapeHtml(nextHref)}"`)
    .replace(
      '<input id="unvan" type="text" placeholder="Örn. profesör, araştırma görevlisi" />',
      `<input id="unvan" type="text" value="${escapeHtml(unvan)}" placeholder="Örn. profesör, araştırma görevlisi" />`
    )
    .replace(
      '<input id="keyword" type="text" placeholder="Örn. yapay zeka, hukuk, Ankara" />',
      `<input id="keyword" type="text" value="${escapeHtml(keyword)}" placeholder="Örn. yapay zeka, hukuk, Ankara" />`
    );
}

app.get(['/', '/index.html'], async (req, res) => {
  let template;
  try {
    template = await readFile(homepageTemplatePath, 'utf8');
  } catch (err) {
    console.error(err);
    return res.status(500).send('Unable to load the homepage');
  }

  const unvan = typeof req.query.unvan === 'string' ? req.query.unvan.trim() : '';
  const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : '';
  const pageNumber = parsePositiveInteger(req.query.page, 1, MAX_PAGE_NUMBER) || 1;

  let listing = { jobs: [], total: 0, page: pageNumber, totalPages: 1 };

  if (mongoose.connection.readyState === 1) {
    try {
      listing = await queryJobs({
        unvanFilter: unvan || undefined,
        keywordFilter: keyword || undefined,
        pageNumber,
        pageSize: HOME_PAGE_SIZE
      });
    } catch (err) {
      console.error(err);
    }
  }

  res.type('html').send(renderHomePageHtml(template, {
    ...listing,
    unvan,
    keyword
  }));
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    const jobs = await Job.aggregate([
      unwindJobPostingsStage(),
      { $match: publicJobListingMatch },
      { $project: jobProjection }
    ]);

    const sitemap = buildSitemapXml({
      homeUrl: getPublicUrl(req, '/'),
      jobs: jobs.map(job => ({
        ...job,
        loc: getPublicUrl(req, `/ilan/${job.job_id}`)
      }))
    });

    res.type('application/xml').send(sitemap);
  } catch (err) {
    console.error(err);
    res.status(500).type('text/plain').send('Unable to generate sitemap');
  }
});

app.get('/robots.txt', (req, res) => {
  const sitemapUrl = getPublicUrl(req, '/sitemap.xml');
  res.type('text/plain').send([
    'User-agent: *',
    'Allow: /',
    `Sitemap: ${sitemapUrl}`
  ].join('\n'));
});

app.get('/openapi.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'openapi.json'));
});

// --- Distinct Mezuniyetler API ---
app.get('/api/jobs/mezuniyetler', async (req, res) => {
  try {
    const rawList = await Job.distinct('extract_result.job_postings.mezuniyet');
    const set = new Set();
    for (const item of rawList) {
      if (Array.isArray(item)) {
        item.forEach(m => m && typeof m === 'string' && set.add(m.trim()));
      } else if (typeof item === 'string' && item.trim()) {
        set.add(item.trim());
      }
    }
    res.json({ mezuniyetler: Array.from(set).sort() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load graduation options' });
  }
});

// --- Jobs API ---
app.get('/api/jobs', async (req, res) => {
  try {
    const {
      keyword,
      unvan,
      mezuniyet,
      page,
      limit
    } = req.query;

    const normalizedFilters = {};
    for (const [name, value] of Object.entries({ keyword, unvan, mezuniyet })) {
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        return res.status(400).json({ error: 'Invalid query parameters' });
      }

      const normalizedValue = value.trim();
      if (normalizedValue.length > MAX_FILTER_LENGTH) {
        return res.status(400).json({ error: 'Invalid query parameters' });
      }

      normalizedFilters[name] = normalizedValue;
    }

    const pageNumber = parsePositiveInteger(page, 1, MAX_PAGE_NUMBER);
    const pageSize = parsePositiveInteger(limit, 10, 100);
    if (pageNumber === null || pageSize === null) {
      return res.status(400).json({ error: 'Invalid query parameters' });
    }

    res.json(await queryJobs({
      keywordFilter: normalizedFilters.keyword,
      unvanFilter: normalizedFilters.unvan,
      mezuniyetFilter: normalizedFilters.mezuniyet,
      pageNumber,
      pageSize
    }));

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load jobs' });
  }
});

app.get('/api/jobs/:jobId', async (req, res) => {
  const pipeline = publicJobLookupPipeline(req.params.jobId);
  if (!pipeline) {
    return res.status(400).json({ error: 'Invalid job identifier' });
  }

  try {
    const [job] = await Job.aggregate(pipeline);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    res.json({ job });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load job' });
  }
});

app.get('/ilan/:jobId', async (req, res) => {
  const pipeline = publicJobLookupPipeline(req.params.jobId);
  if (!pipeline) {
    return res.status(410).type('html').send(renderNotFoundPage());
  }

  try {
    const [job] = await Job.aggregate(pipeline);
    if (!job) {
      return res.status(410).type('html').send(renderNotFoundPage());
    }

    const pageUrl = getPublicUrl(req, req.originalUrl);
    res.type('html').send(renderJobDetailPage(job, pageUrl));
  } catch (err) {
    console.error(err);
    res.status(500).send('Unable to load the job');
  }
});

export function normalizePdfTarget(rawTargetUrl) {
  let normalized = rawTargetUrl.trim();

  normalized = normalized.replace(
    /^https:__kamuilan\.sbb\.gov\.tr_\/?/i,
    'https://kamuilan.sbb.gov.tr/'
  );

  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    return null;
  }

  return normalized.replaceAll('+', '%2B');
}

export function isAllowedPdfUrl(url) {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const isAllowedHost = hostname === 'kamuilan.sbb.gov.tr' || hostname.endsWith('.sbb.gov.tr');

  return url.protocol === 'https:' &&
    isAllowedHost &&
    !url.username &&
    !url.password &&
    (!url.port || url.port === '443');
}

// Safe PDF proxy endpoint
app.get('/pdf-viewer', async (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    const rawTargetUrl = req.query.targetUrl;

    if (typeof rawTargetUrl !== 'string' || !rawTargetUrl.trim()) {
        return res.status(400).send('Target URL is required');
    }

    const fullUrl = normalizePdfTarget(rawTargetUrl);
    if (!fullUrl) {
        return res.status(400).send('Invalid target URL');
    }

    try {
        const parsedUrl = new URL(fullUrl);
        if (!isAllowedPdfUrl(parsedUrl)) {
            return res.status(403).send('Access denied: Target domain is not permitted');
        }

        const response = await axios.get(parsedUrl.toString(), {
            httpsAgent: pdfProxyAgent,
            proxy: false,
            headers: {
                'Referer': 'https://kamuilan.sbb.gov.tr/arsiv.aspx',
            },
            responseType: 'arraybuffer',
            timeout: 10000,
            maxContentLength: MAX_PDF_BYTES,
            maxBodyLength: MAX_PDF_BYTES,
            maxRedirects: 0,
            validateStatus: status => status >= 200 && status < 300
        });

        if (response.data.byteLength > MAX_PDF_BYTES) {
            return res.status(413).send('PDF is too large');
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="proxy-file.pdf"');
        res.setHeader('Content-Length', response.data.byteLength);
        res.send(response.data);
    } catch (error) {
        console.error('PDF proxy error:', error.message);
        res.status(502).send('Unable to fetch the PDF');
    }
});

// Healthcheck
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }

  res.status(404).type('html').send(renderNotFoundPage());
});

export const PORT = process.env.PORT || 3003;
export const MONGODB_URI = process.env.MONGODB_URI;

export async function connectDatabase(databaseUri = MONGODB_URI) {
  if (!databaseUri) {
    throw new Error('MONGODB_URI tanımlı değil (.env dosyanızı kontrol edin)');
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  await mongoose.connect(databaseUri);
  console.log('✅ Connected to MongoDB');
  return mongoose.connection;
}

export async function startServer({ port = PORT, databaseUri = MONGODB_URI } = {}) {
  await connectDatabase(databaseUri);

  const server = app.listen(port, () => {
    console.log(`✅ Server running on port ${port}`);
  });

  const shutdown = () => {
    console.log('⏳ Shutting down gracefully...');
    server.close(async () => {
      if (mongoose.connection.readyState) {
        await mongoose.connection.close(false);
        console.log('✅ MongoDB connection closed');
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((err) => {
    console.error('❌ MongoDB connection error:', err);
    process.exit(1);
  });
}
