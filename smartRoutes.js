const multer = require('multer');

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // 5 MB max for admit card photo (never saved to disk)
});

module.exports = function registerSmartRoutes(app, deps) {
  const { aiLimiter } = deps;
  const { callGemini } = require('./geminiClient');

  // 1. Admit Card / Paper Code Decoder (Text code OR Admit Card Photo)
  app.post('/api/decode-code', aiLimiter, imageUpload.single('admitImage'), async (req, res) => {
    try {
      const codeInput = String(req.body?.code || '').trim().slice(0, 120);
      const hasImage = Boolean(req.file && req.file.buffer);

      if (!codeInput && !hasImage) {
        return res.status(400).json({ error: 'Paper code likho ya admit card ki photo upload karo.' });
      }

      const parts = [];
      let useSearch = true;

      if (hasImage) {
        const mime = req.file.mimetype || 'image/jpeg';
        if (!mime.startsWith('image/')) {
          return res.status(400).json({ error: 'Sirf image file (JPG/PNG) upload karo.' });
        }
        parts.push({
          inline_data: {
            mime_type: mime,
            data: req.file.buffer.toString('base64')
          }
        });
        useSearch = false; // Vision decode directly from image
      }

      const prompt = hasImage
        ? `You are an Indian exam Admit Card & Paper Code Decoder.
Read ONLY the exam/board/university name and subject paper codes visible in this image (IGNORE and NEVER output any student name, roll number, or personal details for privacy).
Additional hint from student: "${codeInput}"
Return ONLY valid JSON (no markdown fences):
{
  "boardOrUniversity": "e.g. CBSE Class 12 / AKTU / Jammu University",
  "detectedSubjects": [
    { "code": "042", "subject": "Physics", "searchBase": "CBSE Class 12 Physics" }
  ],
  "note": "Short 1-line helpful note for the student."
}`
        : `You are an Indian exam Paper Code Decoder (CBSE, ICSE, State Boards, AKTU, DU, IGNOU, VTU, Jammu University, etc.).
Student entered this paper code: "${codeInput}"
Identify the exact Board/University and Subject Name for this code.
Return ONLY valid JSON (no markdown fences):
{
  "boardOrUniversity": "e.g. CBSE Class 12",
  "detectedSubjects": [
    { "code": "${codeInput.replace(/"/g, '')}", "subject": "Exact Subject Name", "searchBase": "Board Class Subject" }
  ],
  "note": "Short 1-line confirmation of what this code stands for."
}`;

      parts.push({ text: prompt });

      const data = await callGemini(parts, { useSearch, temperature: 0.1 });
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);

      if (!jsonMatch) {
        return res.status(500).json({ error: 'Code decode nahi ho paya. Board ka naam + code saath likho (jaise "CBSE 042").' });
      }

      const decoded = JSON.parse(jsonMatch[0]);
      return res.json(decoded);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 2. Most Repeated Questions & High-Weightage Topic Radar
  app.post('/api/trends', aiLimiter, async (req, res) => {
    try {
      const query = String(req.body?.q || '').trim().slice(0, 140);
      if (!query) {
        return res.status(400).json({ error: 'Exam aur subject likho (jaise CBSE Class 12 Physics).' });
      }

      const prompt = `You are an expert Indian exam analyst helping a student prepare smartly for: "${query}".
Using real previous year exam trends for "${query}", identify:
1. Top 5 highest-weightage chapters/topics with approximate frequency percentage (e.g. 85).
2. Top 6 most frequently repeated questions/concepts with the exact past years they appeared in (e.g. ["2024", "2022", "2020"]).
3. A 1-line exam-night priority tip.

Return ONLY valid JSON (no markdown fences):
{
  "examTitle": "${query.replace(/"/g, '')}",
  "yearsAnalyzed": "Last 6-8 Years PYQ Trend",
  "examTip": "Short practical strategy...",
  "topTopics": [
    { "topic": "Topic Name", "frequencyPercent": 90, "weightage": "High (8-12 marks)", "focus": "Key subtopic to revise" }
  ],
  "mostRepeatedQuestions": [
    { "question": "Clear question or concept repeatedly asked...", "topic": "Chapter Name", "repeatCount": "4 times", "yearsAsked": ["2024", "2023", "2021", "2019"] }
  ]
}`;

      const data = await callGemini([{ text: prompt }], { useSearch: true, temperature: 0.2 });
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);

      if (!jsonMatch) {
        return res.status(500).json({ error: 'Trend analysis load nahi ho paya. Dubara try karo.' });
      }

      return res.json(JSON.parse(jsonMatch[0]));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};
