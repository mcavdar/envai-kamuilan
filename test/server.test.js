import test from 'node:test';
import assert from 'node:assert/strict';

import {
  app,
  buildSitemapXml,
  connectDatabase,
  createSearchRegex,
  isAllowedPdfUrl,
  normalizeEmploymentType,
  normalizePdfTarget,
  normalizeSchemaDate,
  isJobExpired,
  parsePositiveInteger,
  renderJobDetailPage,
} from '../server.js';

test('parsePositiveInteger accepts valid positive values within the max limit', () => {
  assert.equal(parsePositiveInteger('3', 1, 10), 3);
  assert.equal(parsePositiveInteger('10', 1, 10), 10);
  assert.equal(parsePositiveInteger(undefined, 1, 10), 1);
});

test('parsePositiveInteger rejects invalid or unsafe values', () => {
  assert.equal(parsePositiveInteger('0', 1, 10), null);
  assert.equal(parsePositiveInteger('abc', 1, 10), null);
  assert.equal(parsePositiveInteger('999999999999999999999', 1, 10), null);
  assert.equal(parsePositiveInteger('11', 1, 10), null);
});

test('normalizePdfTarget normalizes legacy sbb URL patterns', () => {
  const normalized = normalizePdfTarget('https:__kamuilan.sbb.gov.tr_/files/2024+report.pdf');
  assert.equal(normalized, 'https://kamuilan.sbb.gov.tr/files/2024%2Breport.pdf');
});

test('normalizePdfTarget accepts the legacy URL from the PDF viewer link', () => {
  const requestUrl = new URL(
    'https://kamuilan.envai.tr/pdf-viewer?targetUrl=https%3A__kamuilan.sbb.gov.tr_ilanDetay.aspx%3Fkod%3DJJjMBFt%252bBp2sZt%252bj3QoYdDBoqJvQ25RCXg%252ffAFgdQoxsboKxsT0d04qXytr8mnczOUZcUcVmKrJ9gsQrgR4TVlYbkc2eqbyKwmVYBeyPJ%252bfft41F7jOx0QrJFLKzRGRj'
  );
  const normalized = normalizePdfTarget(requestUrl.searchParams.get('targetUrl'));

  assert.equal(normalized.startsWith('https://kamuilan.sbb.gov.tr/ilanDetay.aspx?kod='), true);
  assert.equal(isAllowedPdfUrl(new URL(normalized)), true);
});

test('normalizeSchemaDate and normalizeEmploymentType format structured data correctly', () => {
  assert.equal(normalizeSchemaDate('31.12.2024'), '2024-12-31');
  assert.equal(normalizeSchemaDate('2025-01-05'), '2025-01-05');
  assert.equal(normalizeEmploymentType('Kadrolu / Tam Zamanlı'), 'FULL_TIME');
  assert.equal(normalizeEmploymentType('Sözleşmeli'), 'CONTRACTOR');
});

test('isJobExpired recognizes inactive records and passed end dates', () => {
  const now = new Date('2026-12-17T12:00:00.000Z');
  assert.equal(isJobExpired({ is_active: false }, now), true);
  assert.equal(isJobExpired({ is_active: true, application_end_date: '16.12.2026' }, now), false);
  assert.equal(isJobExpired({ application_end_date: '16.12.2026' }, now), true);
  assert.equal(isJobExpired({ application_end_date: '17.12.2026' }, now), false);
  assert.equal(isJobExpired({ application_end_date: '2026-12-18' }, now), false);
});

test('sitemap excludes inactive job details but includes active job details', () => {
  const xml = buildSitemapXml({
    homeUrl: 'https://kamuilan.envai.tr/',
    jobs: [
      {
        job_id: 'inactive-0',
        job_title: 'Archived role',
        job_description: 'Archived details',
        datePosted: '2026-09-29',
        is_active: false,
        loc: 'https://kamuilan.envai.tr/ilan/inactive-0'
      },
      {
        job_id: 'active-0',
        job_title: 'Current role',
        job_description: 'Current details',
        datePosted: '2026-09-29',
        is_active: true,
        loc: 'https://kamuilan.envai.tr/ilan/active-0'
      }
    ]
  });

  assert.doesNotMatch(xml, /\/ilan\/inactive-0/);
  assert.match(xml, /\/ilan\/active-0/);
});

test('createSearchRegex matches Turkish characters, case variants, and normalized whitespace', () => {
  const search = value => {
    const { $regex, $options } = createSearchRegex(value);
    return new RegExp($regex, $options).test('ÇAĞRI   ÖĞRETİM ÜYESİ');
  };

  assert.equal(search('cagri ogretim uyesi'), true);
  assert.equal(search('ÇAĞRI   ÖĞRETİM ÜYESİ'), true);
  assert.equal(search('cagri ogrenci'), false);
});

test('job detail page shows its specific details and matches them in JobPosting JSON-LD', () => {
  const html = renderJobDetailPage({
    job_title: 'Profesör',
    organization_name: 'Marmara Üniversitesi Rektörlüğü',
    job_description: 'İlan detayları.',
    qualifications: ['İlgili alanda doktora yapmış olmak'],
    specific_requirements: ['Yabancı dil puanı en az 85 olmalıdır'],
    application_method: 'Başvurular çevrimiçi yapılacaktır.',
    application_end_date: '2026-10-13',
    is_active: false,
    location: 'Istanbul, NONE',
    datePosted: '2026-09-29',
  }, 'https://kamuilan.envai.tr/ilan/example');

  const scripts = [...html.matchAll(/<script type="application\/ld\+json">([^<]+)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.equal((html.match(/GTM-5ZGS3VKJ/g) || []).length, 1);
  assert.match(html, /function gtag\(\)\{dataLayer\.push\(arguments\);\}/);
  assert.match(html, /Bu ilanın süresi geçmiştir/);
  assert.equal((html.match(/"@type":"JobPosting"/g) || []).length, 1);
  assert.doesNotMatch(html, /itemscope|itemprop=|itemtype=/);
  assert.doesNotMatch(html, /type="`application\/ld\+json`"/);

  const structuredData = JSON.parse(scripts[0][1]);
  assert.equal(structuredData.validThrough, '2026-01-01');
  assert.match(structuredData.description, /İlgili alanda doktora yapmış olmak/);
  assert.match(structuredData.description, /Yabancı dil puanı en az 85 olmalıdır/);
  assert.match(structuredData.description, /2026-10-13/);
  assert.doesNotMatch(structuredData.description, /İlan detayları/);
  assert.ok(html.includes(`<section class="description" aria-label="İlan detayları">${structuredData.description}</section>`));
  assert.equal(structuredData.jobLocation.name, 'Istanbul');
  assert.equal(structuredData.jobLocation.address.addressLocality, 'Istanbul');
});

test('job detail page omits JobPosting markup when only the generic placeholder is available', () => {
  const html = renderJobDetailPage({
    job_title: 'Uzman',
    organization_name: 'Kamu Kurumu',
    job_description: 'İlan detayları.',
  }, 'https://kamuilan.envai.tr/ilan/example');

  assert.doesNotMatch(html, /application\/ld\+json/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /ayrıntılı bilgi henüz çıkarılmadı/);
  assert.doesNotMatch(html, /İlan detayları\.<\/p>/);
});

test('static, gone, and not-found pages include one Google tag each', async () => {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const homeResponse = await fetch(baseUrl);
    const premiumResponse = await fetch(`${baseUrl}/premium.html`);
    const notFoundResponse = await fetch(`${baseUrl}/not-a-real-page`);
    const goneResponse = await fetch(`${baseUrl}/ilan/not-a-real-job`);
    const homeHtml = await homeResponse.text();
    const premiumHtml = await premiumResponse.text();
    const notFoundHtml = await notFoundResponse.text();
    const goneHtml = await goneResponse.text();

    assert.equal(homeResponse.status, 200);
    assert.equal(premiumResponse.status, 200);
    assert.equal(notFoundResponse.status, 404);
    assert.equal(goneResponse.status, 410);
    assert.match(goneHtml, /410 · İlan artık mevcut değil/);
    assert.match(homeHtml, /href="https:\/\/chatgpt\.com\/plugins"/);
    assert.match(homeHtml, /href="https:\/\/support\.claude\.com\/en\/articles\/11175166-get-started-with-custom-connectors-using-remote-mcp"/);
    assert.match(homeHtml, /href="https:\/\/google-gemini\.github\.io\/gemini-cli\/docs\/tools\/mcp-server\.html"/);
    assert.match(homeHtml, /href="https:\/\/code\.visualstudio\.com\/docs\/agent-customization\/mcp-servers"/);
    assert.match(homeHtml, /href="\/premium\.html">Premium üyelik<\/a>/);
    assert.match(premiumHtml, /Takip ettiğiniz kelimelerle eşleşen yeni bir ilan yayınlandığında e-posta ile haberdar olun/);
    assert.match(premiumHtml, /mailto:mc@envai\.tr\?subject=Premium%20/);
    assert.match(premiumHtml, /Takip%20etmek%20istedi%C4%9Fim%20anahtar%20kelimeler/);
    assert.doesNotMatch(premiumHtml, /(?:₺|TL|TRY|\bFiyat\b|\bÜcret\b)/i);
    for (const html of [homeHtml, premiumHtml, notFoundHtml, goneHtml]) {
      assert.equal((html.match(/GTM-5ZGS3VKJ/g) || []).length, 1);
      assert.match(html, /function gtag\(\)\{dataLayer\.push\(arguments\);\}/);
    }
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});

test('PDF viewer responses tell crawlers not to index them', async () => {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/pdf-viewer`);

    assert.equal(response.status, 400);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});

test('isAllowedPdfUrl only allows HTTPS sbb.gov.tr URLs', () => {
  assert.equal(isAllowedPdfUrl(new URL('https://kamuilan.sbb.gov.tr/ilan/1.pdf')), true);
  assert.equal(isAllowedPdfUrl(new URL('https://example.com/file.pdf')), false);
  assert.equal(isAllowedPdfUrl(new URL('http://kamuilan.sbb.gov.tr/file.pdf')), false);
  assert.equal(isAllowedPdfUrl(new URL('https://kamuilan.sbb.gov.tr:8443/file.pdf')), false);
});

test('connectDatabase rejects missing database configuration', async () => {
  await assert.rejects(() => connectDatabase(undefined), /MONGODB_URI/);
});

test('OpenAPI document is served from /openapi.json', async () => {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/openapi.json`);
    const document = await response.json();

    assert.equal(response.status, 200);
    assert.equal(document.openapi, '3.0.3');
    assert.ok(document.paths['/api/jobs']);
    assert.ok(document.paths['/api/jobs/{jobId}']);
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});
