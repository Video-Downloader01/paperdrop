const dns = require('dns').promises;
const net = require('net');
const rateLimit = require('express-rate-limit');
const { PDFDocument } = require('pdf-lib');

// Block private, loopback, link-local, multicast, and reserved IPv4/IPv6 ranges
function isPrivateIp(rawIp) {
  if (!rawIp) return true;
  const ip = String(rawIp).replace(/^\[|\]$/g, '').trim();

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;            // 0/8, 10/8, loopback
    if (a === 169 && b === 254) return true;                      // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;             // Private 172.16/12
    if (a === 192 && b === 168) return true;                      // Private 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true;            // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true;         // Benchmark private
    if (a >= 224) return true;                                    // Multicast & reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::' || lower === '0:0:0:0:0:0:0:1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // Unique local
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // Link-local
    if (lower.startsWith('ff')) return true;                           // Multicast
    if (lower.startsWith('::ffff:')) {
      return isPrivateIp(lower.replace('::ffff:', ''));
    }
    return false;
  }

  return true;
}

// Validate external URL + DNS resolution BEFORE any network request
async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http/https URLs are allowed.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URL are not allowed.');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked private hostname.');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked private IP address.');
    return parsed.href;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Could not resolve hostname.');
  }

  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('Blocked private network destination.');
    }
  }

  return parsed.href;
}

// Safe PDF downloader: validates EVERY redirect hop before following + enforces 35 MB hard RAM cap
async function fetchBufferWithLimit(initialUrl, maxBytes = 35 * 1024 * 1024, timeoutMs = 18000) {
  let currentUrl = await assertSafePublicUrl(initialUrl);
  const maxRedirects = 5;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let resp = null;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      resp = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) throw new Error('Broken redirect without Location header.');
        if (hop === maxRedirects) throw new Error('Too many redirects.');
        const nextUrl = new URL(location, currentUrl).href;
        currentUrl = await assertSafePublicUrl(nextUrl);
        continue;
      }
      break;
    }

    if (!resp || !resp.ok) {
      throw new Error(`HTTP ${resp ? resp.status : 'unknown'}`);
    }

    const contentLength = Number(resp.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error(`Remote PDF exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB safety limit.`);
    }

    if (!resp.body) {
      throw new Error('Empty response body from remote server.');
    }

    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Remote PDF exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB safety limit.`);
      }
      chunks.push(value);
    }

    return {
      buffer: Buffer.concat(chunks, total),
      finalUrl: currentUrl
    };
  } finally {
    clearTimeout(timer);
  }
}

// Auto Under-Size PDF Extractor: Lossless compression + valid page slicing (never corrupts bytes)
async function ensurePdfUnderLimit(pdfBuffer, maxBytes = 12 * 1024 * 1024) {
  if (pdfBuffer.length <= maxBytes) {
    return { buffer: pdfBuffer, trimmed: false, keptPages: null, totalPages: null };
  }

  console.log(`Large PDF (${(pdfBuffer.length / (1024 * 1024)).toFixed(2)} MB) -> auto-optimizing under 12 MB...`);
  const srcDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const totalPages = srcDoc.getPageCount();

  // Step 1: Try lossless object-stream compression first
  const compressedBytes = await srcDoc.save({ useObjectStreams: true });
  if (compressedBytes.length <= maxBytes) {
    return {
      buffer: Buffer.from(compressedBytes),
      trimmed: true,
      keptPages: totalPages,
      totalPages
    };
  }

  // Step 2: Proportionally extract clean pages until under maxBytes
  let keepCount = Math.max(1, Math.floor(totalPages * ((maxBytes * 0.8) / compressedBytes.length)));

  while (keepCount >= 1) {
    const subDoc = await PDFDocument.create();
    const indices = Array.from({ length: keepCount }, (_, i) => i);
    const copied = await subDoc.copyPages(srcDoc, indices);
    copied.forEach((p) => subDoc.addPage(p));
    const subBytes = await subDoc.save({ useObjectStreams: true });

    if (subBytes.length <= maxBytes) {
      console.log(`Auto-extracted ${keepCount}/${totalPages} pages (${(subBytes.length / (1024 * 1024)).toFixed(2)} MB).`);
      return {
        buffer: Buffer.from(subBytes),
        trimmed: true,
        keptPages: keepCount,
        totalPages
      };
    }

    if (keepCount === 1) {
      throw new Error('Single PDF page exceeds 12 MB AI processing limit.');
    }
    keepCount = Math.max(1, Math.floor(keepCount * 0.7));
  }

  throw new Error('Could not optimize PDF under 12 MB limit.');
}

// Per-IP Rate Limiters
const searchLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many searches. Please wait 1 minute and try again.' }
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'AI generation limit reached for now. Please try again in a few minutes.' }
});

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many uploads. Please wait 15 minutes.' }
});

module.exports = {
  isPrivateIp,
  assertSafePublicUrl,
  fetchBufferWithLimit,
  ensurePdfUnderLimit,
  searchLimiter,
  aiLimiter,
  uploadLimiter
};