const path = require('path');
const fs = require('fs');
const { callGemini } = require('./geminiClient');

module.exports = function registerStudyRoutes(app, deps) {
  const { CACHE_DIR, slugify, aiLimiter, ensurePdfUnderLimit } = deps;

  async function getReadyPdfBase64(slug) {
    const safeSlug = slugify(slug);
    const pdfPath = path.join(CACHE_DIR, `${safeSlug}.pdf`);
    if (!fs.existsSync(pdfPath)) return null;
    const rawBuf = fs.readFileSync(pdfPath);
    const { buffer } = await ensurePdfUnderLimit(rawBuf);
    return { safeSlug, base64: buffer.toString('base64') };
  }

  // 1. Socratic 1-Click Doubt Solver (Hint-First OR Full Hinglish/English Solution)
  app.post('/api/study/doubt/:slug', aiLimiter, async (req, res) => {
    try {
      const pdf = await getReadyPdfBase64(req.params.slug);
      if (!pdf) return res.status(404).json({ error: 'PDF cache me nahi mili.' });

      const questionRef = String(req.body?.questionRef || '').trim().slice(0, 300);
      const mode = req.body?.mode === 'hint' ? 'hint' : 'full';
      const lang = req.body?.lang === 'english' ? 'Clear simple English' : 'Simple Hinglish (Roman Hindi + English terms)';

      if (!questionRef) {
        return res.status(400).json({ error: 'Question number (e.g. Q14) ya question text likho.' });
      }

      const prompt = mode === 'hint'
        ? `You are a Socratic Indian exam tutor. The student is asking for a HINT (NOT the final answer yet) for: "${questionRef}" from the attached exam PDF.
Give ONLY:
1. Which concept/formula applies (1 line)
2. The exact first step to start solving (1-2 lines)
Do NOT reveal the final answer. Write in ${lang}.`
        : `You are an expert Indian exam tutor. Solve "${questionRef}" from the attached exam PDF step-by-step in ${lang}.
Format cleanly with:
- Concept / Formula Used
- Step-by-Step Solution (clear numbered steps)
- Final Answer
Keep it concise, accurate, and easy to revise.`;

      const data = await callGemini([
        { inline_data: { mime_type: 'application/pdf', data: pdf.base64 } },
        { text: prompt }
      ], { temperature: 0.2 });

      const answer = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
      if (!answer) throw new Error('Solution generate nahi ho paya.');
      return res.json({ mode, answer });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 2. Active-Recall PYQ Flip Flashcards (10 High-Yield Cards, Auto-Cached)
  app.post('/api/study/flashcards/:slug', aiLimiter, async (req, res) => {
    try {
      const safeSlug = slugify(req.params.slug);
      const cachePath = path.join(CACHE_DIR, `${safeSlug}-flashcards.json`);
      if (fs.existsSync(cachePath)) {
        return res.json(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
      }

      const pdf = await getReadyPdfBase64(safeSlug);
      if (!pdf) return res.status(404).json({ error: 'PDF cache me nahi mili.' });

      const prompt = `Create 10 high-yield Active-Recall Study Flashcards from the attached Indian exam PDF (covering key formulas, facts, concepts, or repeated tricky questions).
If the PDF is in Hindi, write clear English with helpful Hinglish memory tricks.
Return ONLY valid JSON (no markdown fences):
{
  "cards": [
    {
      "topic": "Chapter/Topic",
      "front": "Crisp question or formula prompt (1-2 lines)",
      "back": "Clear direct answer / formula",
      "trick": "1-line memory trick or exam trap warning"
    }
  ]
}`;

      const data = await callGemini([
        { inline_data: { mime_type: 'application/pdf', data: pdf.base64 } },
        { text: prompt }
      ], { temperature: 0.2 });

      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Flashcards parse nahi ho paye.');

      const parsed = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(parsed.cards) || parsed.cards.length === 0) {
        throw new Error('Flashcards generate nahi ho paye.');
      }

      fs.writeFileSync(cachePath, JSON.stringify(parsed, null, 2), 'utf8');
      return res.json(parsed);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 3. 2-Minute Audio Revision Brief Script (Zero-Cost Browser Voice Playback, Auto-Cached)
  app.post('/api/study/audio-brief/:slug', aiLimiter, async (req, res) => {
    try {
      const safeSlug = slugify(req.params.slug);
      const cachePath = path.join(CACHE_DIR, `${safeSlug}-audio.json`);
      if (fs.existsSync(cachePath)) {
        return res.json(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
      }

      const pdf = await getReadyPdfBase64(safeSlug);
      if (!pdf) return res.status(404).json({ error: 'PDF cache me nahi mili.' });

      const prompt = `Write a crisp, energetic 2-minute spoken audio revision script (approx 220-260 words) for an Indian student revising the attached exam paper right before the exam.
Cover:
1. Exam difficulty & overall pattern
2. Top 4 high-scoring concepts/formulas tested in this paper
3. Two common exam traps to avoid
Write in clean, natural spoken English (no markdown symbols like ** or #, no bullet symbols, smooth sentences ready for text-to-speech).
Return ONLY valid JSON:
{
  "headline": "2-Min Exam Audio Brief",
  "script": "Smooth spoken revision paragraph..."
}`;

      const data = await callGemini([
        { inline_data: { mime_type: 'application/pdf', data: pdf.base64 } },
        { text: prompt }
      ], { temperature: 0.3 });

      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Audio brief generate nahi ho paya.');

      const parsed = JSON.parse(jsonMatch[0]);
      fs.writeFileSync(cachePath, JSON.stringify(parsed, null, 2), 'utf8');
      return res.json(parsed);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // 4. Board Examiner Marking-Scheme Answer Grader
  app.post('/api/study/grade-answer/:slug', aiLimiter, async (req, res) => {
    try {
      const pdf = await getReadyPdfBase64(req.params.slug);
      if (!pdf) return res.status(404).json({ error: 'PDF cache me nahi mili.' });

      const questionRef = String(req.body?.questionRef || '').trim().slice(0, 200);
      const studentAnswer = String(req.body?.studentAnswer || '').trim().slice(0, 2500);
      const maxMarks = Math.min(20, Math.max(1, Number(req.body?.maxMarks) || 5));

      if (!questionRef || studentAnswer.length < 10) {
        return res.status(400).json({ error: 'Question number aur apna written answer dono enter karo.' });
      }

      const prompt = `You are a strict Indian Board / University Exam Evaluator grading a student's written answer for "${questionRef}" from the attached exam PDF.
Maximum Marks: ${maxMarks}
Student's Answer:
"${studentAnswer}"

Evaluate strictly based on official marking schemes (keywords, steps, formula, clarity).
Return ONLY valid JSON (no markdown fences):
{
  "marksAwarded": 3.5,
  "maxMarks": ${maxMarks},
  "verdict": "Good attempt — missing 2 key marking-scheme terms.",
  "strengths": ["Point 1", "Point 2"],
  "missingKeywords": ["Missing term 1", "Missing formula/diagram step"],
  "improvementTip": "2 lines showing how to get full ${maxMarks}/${maxMarks} marks."
}`;

      const data = await callGemini([
        { inline_data: { mime_type: 'application/pdf', data: pdf.base64 } },
        { text: prompt }
      ], { temperature: 0.2 });

      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Answer grading parse nahi ho payi.');

      return res.json(JSON.parse(jsonMatch[0]));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};