require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const PDFKit = require('pdfkit');
const {
  fetchBufferWithLimit,
  ensurePdfUnderLimit,
  searchLimiter,
  aiLimiter,
  uploadLimiter
} = require('./security');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);

const CACHE_DIR = path.join(__dirname, 'cache');
const META_FILE = path.join(CACHE_DIR, 'index.json');
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3-flash-preview'
];

const JUNK_WORDS = [
  'result', 'merit', 'roll-no', 'roll_no', 'cutoff', 'cut-off',
  'admit', 'notice', 'notification', 'circular', 'datesheet',
  'date-sheet', 'timetable', 'vacancy', 'vacancies', 'brochure',
  'syllabus', 'prospectus', 'corrigendum', 'press-note', 'list-of-candidates'
];

app.use(helmet({
  contentSecurityPolicy: false,
  frameguard: { action: 'sameorigin' }
}));

const allowedOrigin = process.env.ALLOWED_ORIGIN || `http://localhost:${PORT}`;
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origin === allowedOrigin || origin.startsWith('http://localhost:')) {
      return cb(null, true);
    }
    return cb(new Error('Not allowed by CORS'));
  }
}));

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function loadMeta() {
  if (!fs.existsSync(META_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveMeta(meta) {
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/https?:\/\//g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'exam-paper';
}

function sanitizeAscii(str) {
  return String(str || '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/×/g, 'x')
    .replace(/÷/g, '/')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/√/g, 'sqrt')
    .replace(/[^\x20-\x7E\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyJunk(title, url, snippet, userQuery) {
  const qLower = userQuery.toLowerCase();
  const combined = `${title} ${url} ${snippet}`.toLowerCase();
  for (const word of JUNK_WORDS) {
    if (combined.includes(word) && !qLower.includes(word)) return true;
  }
  return false;
}

function isValidCleanQuestion(q) {
  const text = sanitizeAscii(q?.question || '');
  const alnumCount = (text.match(/[a-zA-Z0-9]/g) || []).length;
  if (alnumCount < 14) return false;
  if (/^[,\s?()."':;/-]+$/.test(text)) return false;

  if (Array.isArray(q.options) && q.options.length > 0) {
    const cleanedOpts = q.options.map((o) => sanitizeAscii(o));
    const hasEmpty = cleanedOpts.some((o) => o.length === 0 || o === '/');
    const hasPlaceholder = cleanedOpts.some((o) => /^(option|figure|image|fig)\s*[1-4a-d]$/i.test(o));
    if (hasEmpty || hasPlaceholder) return false;
  }
  return true;
}

async function callGemini(parts, options = {}) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey || geminiKey === 'APNI_GEMINI_API_KEY_YAHAN_PASTE_KARO') {
    throw new Error('GEMINI_API_KEY missing in .env');
  }

  const body = {
    contents: [{ parts }],
    generationConfig: { temperature: options.temperature ?? 0.1 }
  };
  if (options.useSearch) body.tools = [{ google_search: {} }];

  let lastError = 'All Gemini models failed';
  for (const model of GEMINI_MODELS) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }
      );

      if (resp.ok) {
        console.log(`Gemini success using: ${model}`);
        return await resp.json();
      }
      const errText = await resp.text();
      lastError = `${model} HTTP ${resp.status}: ${errText.slice(0, 140)}`;
      console.warn(`Switching model (${model} returned HTTP ${resp.status})...`);
    } catch (netErr) {
      lastError = `${model} network error: ${netErr.message}`;
    }
  }
  throw new Error(`All Gemini models busy/failed. Last error: ${lastError}`);
}

async function rankCandidatesWithGemini(userQuery, candidates) {
  if (!process.env.GEMINI_API_KEY || candidates.length === 0) return candidates;
  const listText = candidates
    .map((c, i) => `[${i}] Title: ${c.title} | URL: ${c.url} | Snippet: ${c.snippet || ''}`)
    .join('\n');

  const prompt = `You are a strict exam paper verifier for Indian students.
User asked for: "${userQuery}"
Candidate PDF links:
${listText}
Return ONLY a JSON array of index numbers (best match first) for GENUINE Previous Year Question Papers matching the exam and year.
EXCLUDE results, merit lists, roll numbers, admit cards, notifications, cutoffs, brochures, date sheets, syllabi.
Output ONLY valid JSON array like [2, 0].`;

  try {
    const data = await callGemini([{ text: prompt }], { temperature: 0 });
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const match = rawText.match(/\[[\s\d,]*\]/);
    if (!match) return candidates;
    const indices = JSON.parse(match[0]);
    return indices.filter((i) => Number.isInteger(i) && i >= 0 && i < candidates.length).map((i) => candidates[i]);
  } catch {
    return candidates;
  }
}

async function searchViaGeminiGrounding(userQuery) {
  if (!process.env.GEMINI_API_KEY) return [];
  const prompt = `Find direct downloadable .pdf URLs for the actual previous year QUESTION PAPER for: "${userQuery}".
Do NOT include result PDFs, merit lists, notifications, cutoffs, or syllabi. List only direct .pdf links.`;

  try {
    const data = await callGemini([{ text: prompt }], { useSearch: true, temperature: 0.2 });
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
    const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const results = [];
    const seen = new Set();

    for (const m of [...text.matchAll(/https?:\/\/[^\s)"'<>]+\.pdf(?:\?[^\s)"'<>]+)?/gi)]) {
      const link = m[0].replace(/[.,;]+$/, '');
      if (seen.has(link) || isLikelyJunk('', link, '', userQuery)) continue;
      seen.add(link);
      try { results.push({ title: userQuery, url: link, snippet: 'Found via Gemini Search', domain: new URL(link).hostname }); } catch {}
    }
    for (const ch of chunks) {
      const uri = ch?.web?.uri;
      const title = ch?.web?.title || userQuery;
      if (!uri || seen.has(uri) || isLikelyJunk(title, uri, '', userQuery)) continue;
      seen.add(uri);
      try { results.push({ title, url: uri, snippet: 'Gemini Grounding Source', domain: new URL(uri).hostname }); } catch {}
    }
    return results;
  } catch {
    return [];
  }
}

async function searchViaSerper(userQuery) {
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey || apiKey === 'APNI_KEY_YAHAN_PASTE_KARO' || apiKey === 'TUMHARI_PURANI_SERPER_KEY') return [];
  const cleanQuery = `${userQuery} "question paper" filetype:pdf -result -merit -notice -syllabus -admit -cutoff`;

  const resp = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: cleanQuery, gl: 'in', hl: 'en', num: 10 })
  });
  if (!resp.ok) return [];
  const data = await resp.json();
  const results = [];
  for (const item of data.organic || []) {
    if (!item.link || !item.link.toLowerCase().includes('.pdf')) continue;
    if (isLikelyJunk(item.title || '', item.link, item.snippet || '', userQuery)) continue;
    try {
      results.push({ title: item.title || userQuery, url: item.link, snippet: item.snippet || '', domain: new URL(item.link).hostname });
    } catch {}
  }
  return results;
}

async function fetchAndStampPdf(pdfUrl, sourceDomain) {
  const { buffer: rawBuffer, finalUrl } = await fetchBufferWithLimit(pdfUrl, 35 * 1024 * 1024, 18000);
  const finalDomain = new URL(finalUrl).hostname || sourceDomain;

  if (rawBuffer.slice(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Link did not return a valid PDF');
  }

  try {
    const pdfDoc = await PDFDocument.load(rawBuffer, { ignoreEncryption: true });
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const pages = pdfDoc.getPages();
    const footerText = `Source: ${finalDomain}  |  Downloaded via PaperDrop`;
    for (const page of pages) {
      const { width } = page.getSize();
      const textWidth = font.widthOfTextAtSize(footerText, 8.5);
      page.drawText(footerText, {
        x: Math.max(24, (width - textWidth) / 2),
        y: 12,
        size: 8.5,
        font,
        color: rgb(0.35, 0.42, 0.52)
      });
    }
    const stampedBytes = await pdfDoc.save({ useObjectStreams: true });
    return { buffer: Buffer.from(stampedBytes), pageCount: pages.length, finalDomain };
  } catch {
    return { buffer: rawBuffer, pageCount: null, finalDomain };
  }
}

function buildCleanPracticePdf(extractedData, outputPath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFKit({ size: 'A4', margin: 48, bufferPages: true });
    const stream = fs.createWriteStream(outputPath);
    doc.pipe(stream);

    doc.font('Helvetica-Bold').fontSize(17).fillColor('#0F172A')
      .text(sanitizeAscii(extractedData.examTitle || 'Clean Practice Question Paper'), { align: 'center' });
    doc.moveDown(0.3);
    doc.font('Helvetica').fontSize(10).fillColor('#475569')
      .text('Spoiler-Free Practice Edition (Answers Moved to Last Page)  |  Generated by PaperDrop', { align: 'center' });
    doc.moveDown(0.6);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#CBD5E1').lineWidth(1).stroke();
    doc.moveDown(0.8);

    const sections = extractedData.sections || [];
    const answerKey = [];
    let qCounter = 0;

    for (const sec of sections) {
      const validQuestions = (sec.questions || []).filter(isValidCleanQuestion);
      if (validQuestions.length === 0) continue;

      if (doc.y > 700) doc.addPage();
      doc.font('Helvetica-Bold').fontSize(12.5).fillColor('#1E3A8A')
        .text(sanitizeAscii(sec.name || 'Practice Questions'));
      doc.moveDown(0.45);

      for (const q of validQuestions) {
        qCounter += 1;
        if (doc.y > 685) doc.addPage();
        const qText = sanitizeAscii(q.question);

        doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0F172A')
          .text(`Q${qCounter}. `, { continued: true })
          .font('Helvetica').text(qText);

        if (Array.isArray(q.options) && q.options.length > 0) {
          doc.moveDown(0.2);
          q.options.forEach((opt, idx) => {
            const label = ['A', 'B', 'C', 'D'][idx] || String(idx + 1);
            doc.font('Helvetica').fontSize(10).fillColor('#334155')
              .text(`    (${label}) ${sanitizeAscii(opt)}`);
          });
        }

        if (q.answer) {
          const cleanAns = sanitizeAscii(q.answer);
          if (cleanAns) answerKey.push({ number: qCounter, answer: cleanAns });
        }
        doc.moveDown(0.65);
      }
      doc.moveDown(0.35);
    }

    if (qCounter === 0) {
      doc.font('Helvetica').fontSize(11).fillColor('#475569')
        .text('No text-based questions could be cleanly extracted from this PDF. Please use Original Official PDF mode.');
    }

    if (answerKey.length > 0) {
      doc.addPage();
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#065F46')
        .text('ANSWER KEY (Self-Check Sheet)', { align: 'center' });
      doc.moveDown(0.8);

      answerKey.forEach((item) => {
        if (doc.y > 735) doc.addPage();
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0F172A')
          .text(`Q${item.number}: `, { continued: true })
          .font('Helvetica').fillColor('#065F46').text(item.answer);
      });
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const oldBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(8.5).fillColor('#64748B')
        .text(
          `PaperDrop Clean Practice Mode  |  Page ${i + 1} of ${range.count}`,
          48,
          doc.page.height - 28,
          { align: 'center', width: doc.page.width - 96, lineBreak: false }
        );
      doc.page.margins.bottom = oldBottom;
    }

    doc.end();
    stream.on('finish', () => resolve(range.count));
    stream.on('error', reject);
  });
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', security: 'hardened' });
});

app.get('/api/fetch-paper', searchLimiter, async (req, res) => {
  const rawQuery = (req.query.q || '').trim().slice(0, 200);
  if (!rawQuery) return res.status(400).json({ error: 'Exam name ya direct PDF link likho.' });

  const slug = slugify(rawQuery);
  const cachedPath = path.join(CACHE_DIR, `${slug}.pdf`);
  const cleanPath = path.join(CACHE_DIR, `${slug}-clean.pdf`);
  const metaStore = loadMeta();

  if (fs.existsSync(cachedPath) && metaStore[slug]) {
    const stats = fs.statSync(cachedPath);
    return res.json({
      ...metaStore[slug],
      cacheStatus: 'CACHE HIT (0.05s)',
      sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
      previewUrl: `/api/pdf/${slug}`,
      downloadUrl: `/api/pdf/${slug}?download=1`,
      hasCleanPdf: fs.existsSync(cleanPath),
      cleanPreviewUrl: fs.existsSync(cleanPath) ? `/api/pdf/${slug}-clean` : null,
      cleanDownloadUrl: fs.existsSync(cleanPath) ? `/api/pdf/${slug}-clean?download=1` : null
    });
  }

  try {
    let candidates = [];
    if (/^https?:\/\/.+\.pdf(\?.*)?$/i.test(rawQuery)) {
      const domain = new URL(rawQuery).hostname;
      candidates = [{ title: rawQuery, url: rawQuery, snippet: '', domain }];
    } else {
      const [geminiCandidates, serperCandidates] = await Promise.all([
        searchViaGeminiGrounding(rawQuery),
        searchViaSerper(rawQuery)
      ]);
      const unique = [];
      const seen = new Set();
      for (const c of [...serperCandidates, ...geminiCandidates]) {
        if (!seen.has(c.url)) { seen.add(c.url); unique.push(c); }
      }
      candidates = await rankCandidatesWithGemini(rawQuery, unique);
    }

    if (candidates.length === 0) {
      return res.status(404).json({ error: `"${rawQuery}" ka genuine Question Paper PDF nahi mila.` });
    }

    for (const candidate of candidates.slice(0, 6)) {
      try {
        console.log(`Trying AI-verified PDF: ${candidate.url}`);
        const { buffer, pageCount, finalDomain } = await fetchAndStampPdf(candidate.url, candidate.domain);
        fs.writeFileSync(cachedPath, buffer);

        const record = {
          slug,
          title: candidate.title,
          exam: rawQuery,
          year: (rawQuery.match(/20\d{2}/) || ['Official'])[0],
          sourceName: finalDomain,
          url: candidate.url,
          pageCount,
          cachedAt: new Date().toISOString()
        };
        metaStore[slug] = record;
        saveMeta(metaStore);

        return res.json({
          ...record,
          cacheStatus: 'AI VERIFIED & AUTO-CACHED',
          sizeMB: (buffer.length / (1024 * 1024)).toFixed(2),
          previewUrl: `/api/pdf/${slug}`,
          downloadUrl: `/api/pdf/${slug}?download=1`,
          hasCleanPdf: false
        });
      } catch (innerErr) {
        console.warn(`Skipped ${candidate.url}: ${innerErr.message}`);
      }
    }
    return res.status(502).json({ error: 'Sites ne direct download block kar diya. Koi aur year/shift try karo.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/clean-pdf/:slug', aiLimiter, async (req, res) => {
  const safeSlug = slugify(req.params.slug);
  const origPath = path.join(CACHE_DIR, `${safeSlug}.pdf`);
  const cleanPath = path.join(CACHE_DIR, `${safeSlug}-clean.pdf`);

  if (!fs.existsSync(origPath)) return res.status(404).json({ error: 'Original PDF cache me nahi mili.' });

  try {
    const rawBuffer = fs.readFileSync(origPath);
    const { buffer: readyBuffer, trimmed, keptPages, totalPages } = await ensurePdfUnderLimit(rawBuffer);

    const prompt = `You are converting an Indian exam paper / response sheet PDF into a clean, complete, spoiler-free Practice Paper.
STRICT RULES:
1. TRANSLATE EVERY Hindi or regional-language question and option into clear, complete, natural English. NEVER leave out Hindi sentences or output partial fragments.
2. STRICTLY SKIP any question that depends on a visual figure, mirror image, paper-folding picture, diagram, or image-only options. NEVER output placeholders like "Option 1" or empty options.
3. Extract up to 35 clean, complete text-based questions. Remove candidate names, roll numbers, chosen options, and green ticks.
4. Put the correct answer ONLY in the "answer" field.
5. Use plain ASCII math (x^2, sqrt(x), <=, >=).
6. Return ONLY valid JSON (no markdown fences):
{
  "examTitle": "Clean Practice Question Paper",
  "sections": [
    {
      "name": "Section Name",
      "questions": [
        { "number": 1, "question": "Full readable English question...", "options": ["...", "...", "...", "..."], "answer": "A - ..." }
      ]
    }
  ]
}`;

    const data = await callGemini([
      { inline_data: { mime_type: 'application/pdf', data: readyBuffer.toString('base64') } },
      { text: prompt }
    ], { temperature: 0.1 });

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('AI questions extract nahi kar paya.');

    const extracted = JSON.parse(jsonMatch[0]);
    const pages = await buildCleanPracticePdf(extracted, cleanPath);
    const stats = fs.statSync(cleanPath);

    return res.json({
      cleanPreviewUrl: `/api/pdf/${safeSlug}-clean`,
      cleanDownloadUrl: `/api/pdf/${safeSlug}-clean?download=1`,
      sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
      pageCount: pages,
      autoTrimmedNote: trimmed ? `Large PDF auto-optimized (${keptPages}/${totalPages} pages processed under 12 MB)` : null
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/analyze/:slug', aiLimiter, async (req, res) => {
  const safeSlug = slugify(req.params.slug);
  const origPath = path.join(CACHE_DIR, `${safeSlug}.pdf`);
  const metaStore = loadMeta();
  if (!fs.existsSync(origPath)) return res.status(404).json({ error: 'PDF cache me nahi mili.' });
  if (metaStore[safeSlug]?.aiAnalysis) return res.json(metaStore[safeSlug].aiAnalysis);

  try {
    const rawBuffer = fs.readFileSync(origPath);
    const { buffer: readyBuffer } = await ensurePdfUnderLimit(rawBuffer);

    const prompt = `Analyze this Indian exam question paper PDF for a student.
Return ONLY valid JSON (no markdown fences) in simple English/Hinglish:
{
  "paperType": "Response Sheet with Answers OR Clean Question Paper",
  "difficulty": "Easy / Moderate / Tough",
  "topTopics": ["Topic 1", "Topic 2", "Topic 3", "Topic 4"],
  "studentTip": "2 crisp sentences of practical exam strategy."
}`;

    const data = await callGemini([
      { inline_data: { mime_type: 'application/pdf', data: readyBuffer.toString('base64') } },
      { text: prompt }
    ], { temperature: 0.2 });

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Analysis parse error');

    const analysis = JSON.parse(jsonMatch[0]);
    if (metaStore[safeSlug]) {
      metaStore[safeSlug].aiAnalysis = analysis;
      saveMeta(metaStore);
    }
    return res.json(analysis);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/pdf/:slug', (req, res) => {
  const safeSlug = slugify(req.params.slug);
  const filePath = path.join(CACHE_DIR, `${safeSlug}.pdf`);
  if (!fs.existsSync(filePath)) return res.status(404).send('PDF not found.');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    req.query.download === '1' ? `attachment; filename="${safeSlug}.pdf"` : `inline; filename="${safeSlug}.pdf"`
  );
  fs.createReadStream(filePath).pipe(res);
});

app.use('/api/bundle', aiLimiter);
app.use('/api/upload', uploadLimiter);

require('./bundleRoutes')(app, { CACHE_DIR, loadMeta, slugify, callGemini, buildCleanPracticePdf, ensurePdfUnderLimit });
require('./uploadRoutes')(app, { CACHE_DIR, loadMeta, saveMeta, slugify });

require('./smartRoutes')(app, { callGemini, aiLimiter });

require('./mockRoutes')(app, { CACHE_DIR, slugify, aiLimiter, ensurePdfUnderLimit });

require('./telegramBot')(app, { CACHE_DIR });

require('./studyRoutes')(app, { CACHE_DIR, slugify, aiLimiter, ensurePdfUnderLimit });

require('./updatesRoutes')(app, { CACHE_DIR, aiLimiter });

require('./cutoffRoutes')(app, { aiLimiter });

app.listen(PORT, () => {
  console.log(`PaperDrop Hardened Server running at: http://localhost:${PORT}`);
});







