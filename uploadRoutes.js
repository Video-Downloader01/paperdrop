const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 } // 20 MB max
});

module.exports = function registerUploadRoutes(app, deps) {
  const { CACHE_DIR, loadMeta, saveMeta, slugify } = deps;

  app.post('/api/upload', upload.single('paperPdf'), async (req, res) => {
    try {
      const { examName = '', subject = '', year = '2025', contributor = 'Student Community' } = req.body || {};

      if (!req.file) {
        return res.status(400).json({ error: 'Please select a PDF file to upload.' });
      }
      if (!examName.trim() || !subject.trim()) {
        return res.status(400).json({ error: 'Exam Name aur Subject dono bharna zaruri hai.' });
      }

      const rawBuffer = req.file.buffer;
      if (rawBuffer.slice(0, 5).toString('ascii') !== '%PDF-') {
        return res.status(400).json({ error: 'Invalid file! Sirf genuine .pdf file upload karo.' });
      }

      const fullTitle = `${examName.trim()} ${subject.trim()} ${year.trim()}`.trim();
      const slug = slugify(fullTitle);
      const outPath = path.join(CACHE_DIR, `${slug}.pdf`);

      let finalBuffer = rawBuffer;
      let pageCount = null;

      try {
        const pdfDoc = await PDFDocument.load(rawBuffer, { ignoreEncryption: true });
        const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
        const pages = pdfDoc.getPages();
        pageCount = pages.length;
        const footerText = `Community Upload (${contributor.trim() || 'Student'})  |  Via PaperDrop`;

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

        finalBuffer = Buffer.from(await pdfDoc.save());
      } catch {
        // Protected PDF: keep original buffer cleanly
      }

      fs.writeFileSync(outPath, finalBuffer);

      const meta = loadMeta();
      meta[slug] = {
        slug,
        title: fullTitle,
        exam: examName.trim(),
        year: year.trim() || 'Official',
        sourceName: `Uploaded by ${contributor.trim() || 'Student Community'}`,
        url: `/api/pdf/${slug}`,
        pageCount,
        cachedAt: new Date().toISOString()
      };
      saveMeta(meta);

      return res.json({
        success: true,
        slug,
        title: fullTitle,
        paperUrl: `/paper.html?q=${encodeURIComponent(fullTitle)}`,
        sizeMB: (finalBuffer.length / (1024 * 1024)).toFixed(2)
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};