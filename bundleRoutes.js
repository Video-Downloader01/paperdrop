const path = require('path');
const fs = require('fs');
const { PDFDocument } = require('pdf-lib');

module.exports = function registerBundleRoutes(app, deps) {
  const { CACHE_DIR, loadMeta, slugify, callGemini, buildCleanPracticePdf, ensurePdfUnderLimit } = deps;

  app.get('/api/papers', (req, res) => {
    const meta = loadMeta();
    const papers = Object.values(meta)
      .filter((p) => p && p.slug && fs.existsSync(path.join(CACHE_DIR, `${p.slug}.pdf`)))
      .map((p) => {
        const stats = fs.statSync(path.join(CACHE_DIR, `${p.slug}.pdf`));
        return {
          slug: p.slug,
          title: p.title || p.exam,
          exam: p.exam || '',
          year: p.year || 'Official',
          sourceName: p.sourceName || '',
          pageCount: p.pageCount || null,
          sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
          hasCleanPdf: fs.existsSync(path.join(CACHE_DIR, `${p.slug}-clean.pdf`))
        };
      });
    res.json({ papers });
  });

  app.post('/api/bundle', async (req, res) => {
    const { slugs = [], topics = '', bundleTitle = 'PaperDrop Custom PYQ Bundle' } = req.body || {};

    if (!Array.isArray(slugs) || slugs.length === 0) {
      return res.status(400).json({ error: 'Kam se kam 1 paper select karo.' });
    }

    const safeTitle = String(bundleTitle).slice(0, 100);
    const safeTopics = String(topics).trim().slice(0, 150);

    const validPaths = slugs
      .slice(0, 10)
      .map((s) => slugify(s))
      .map((s) => ({ slug: s, file: path.join(CACHE_DIR, `${s}.pdf`) }))
      .filter((item) => fs.existsSync(item.file));

    if (validPaths.length === 0) {
      return res.status(404).json({ error: 'Selected PDFs cache me nahi mili.' });
    }

    const outSlug = slugify(`bundle-${safeTitle}-${Date.now()}`);
    const outPath = path.join(CACHE_DIR, `${outSlug}.pdf`);

    try {
      if (safeTopics.length > 0) {
        const rawPdf = fs.readFileSync(validPaths[0].file);
        const { buffer: readyPdf } = await ensurePdfUnderLimit(rawPdf);

        const prompt = `You are building a crystal-clear, spoiler-free chapter-wise exam practice sheet for an Indian student.
Requested Chapters / Topics: "${safeTopics}"
STRICT RULES:
1. TRANSLATE EVERY Hindi or regional-language question and option into clear, complete, natural English. NEVER leave out Hindi sentences or produce broken fragments.
2. STRICTLY SKIP any question that relies on a figure, mirror image, diagram, paper-folding picture, or image-only options. NEVER output placeholders like "Option 1" or empty options.
3. Extract ONLY text-based questions matching "${safeTopics}" (up to 30 complete questions).
4. Remove candidate info and answer highlights from questions; put the correct answer ONLY in the "answer" field.
5. Use plain ASCII math (x^2, sqrt(x), <=, >=).
6. Return ONLY valid JSON (no markdown fences):
{
  "examTitle": "${safeTitle.replace(/"/g, '')} (${safeTopics.replace(/"/g, '')})",
  "sections": [
    {
      "name": "Selected Topic Name",
      "questions": [
        { "number": 1, "question": "Complete readable English question...", "options": ["...", "...", "...", "..."], "answer": "A - ..." }
      ]
    }
  ]
}`;

        const data = await callGemini([
          { inline_data: { mime_type: 'application/pdf', data: readyPdf.toString('base64') } },
          { text: prompt }
        ], { temperature: 0.1 });

        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const jsonMatch = rawText.match(/\{[\s\S]*\}/);
        if (!jsonMatch) throw new Error('AI selected chapters extract nahi kar paya.');

        const extracted = JSON.parse(jsonMatch[0]);
        const pageCount = await buildCleanPracticePdf(extracted, outPath);
        const stats = fs.statSync(outPath);

        return res.json({
          mode: 'AI CHAPTER BUNDLE',
          previewUrl: `/api/pdf/${outSlug}`,
          downloadUrl: `/api/pdf/${outSlug}?download=1`,
          pageCount,
          sizeMB: (stats.size / (1024 * 1024)).toFixed(2)
        });
      }

      const mergedPdf = await PDFDocument.create();
      for (const item of validPaths) {
        const bytes = fs.readFileSync(item.file);
        const srcDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const copiedPages = await mergedPdf.copyPages(srcDoc, srcDoc.getPageIndices());
        copiedPages.forEach((p) => mergedPdf.addPage(p));
      }

      const mergedBytes = await mergedPdf.save({ useObjectStreams: true });
      fs.writeFileSync(outPath, Buffer.from(mergedBytes));
      const stats = fs.statSync(outPath);

      return res.json({
        mode: 'MULTI-PAPER MERGE',
        previewUrl: `/api/pdf/${outSlug}`,
        downloadUrl: `/api/pdf/${outSlug}?download=1`,
        pageCount: mergedPdf.getPageCount(),
        sizeMB: (stats.size / (1024 * 1024)).toFixed(2)
      });
    } catch (err) {
      console.error('Bundle error:', err.message);
      return res.status(500).json({ error: err.message });
    }
  });
};