const path = require('path');
const fs = require('fs');
const { callGemini } = require('./geminiClient');

const EXAM_PRESETS = {
  ssc_gd: {
    name: 'SSC GD Constable (CBT)',
    pos: 2,
    neg: -0.25,
    durationMinutes: 25,
    sections: ['General Intelligence & Reasoning', 'General Knowledge & Awareness', 'Elementary Mathematics', 'English']
  },
  ssc_cgl: {
    name: 'SSC CGL Tier-1 (CBT)',
    pos: 2,
    neg: -0.5,
    durationMinutes: 25,
    sections: ['General Intelligence & Reasoning', 'General Awareness', 'Quantitative Aptitude', 'English Comprehension']
  },
  jee_main: {
    name: 'JEE Main (NTA CBT)',
    pos: 4,
    neg: -1,
    durationMinutes: 35,
    sections: ['Physics', 'Chemistry', 'Mathematics']
  },
  neet_ug: {
    name: 'NEET UG (NTA Pattern)',
    pos: 4,
    neg: -1,
    durationMinutes: 30,
    sections: ['Physics', 'Chemistry', 'Biology']
  },
  rrb_ntpc: {
    name: 'RRB NTPC (CBT-1)',
    pos: 1,
    neg: -0.33,
    durationMinutes: 25,
    sections: ['General Awareness', 'Mathematics', 'General Intelligence & Reasoning']
  }
};

module.exports = function registerMockRoutes(app, deps) {
  const { CACHE_DIR, slugify, aiLimiter, ensurePdfUnderLimit } = deps;

  app.post('/api/mock/generate', aiLimiter, async (req, res) => {
    try {
      const presetKey = String(req.body?.preset || '').trim();
      const slug = req.body?.slug ? slugify(req.body.slug) : '';
      const customTopic = String(req.body?.topic || '').trim().slice(0, 120);
      const qPerSection = Math.min(6, Math.max(4, Number(req.body?.qPerSection) || 5));

      const preset = EXAM_PRESETS[presetKey] || null;
      if (!preset && !slug && !customTopic) {
        return res.status(400).json({ error: 'Koi Exam Preset, Library PDF, ya Subject select karo.' });
      }

      const parts = [];
      let examTitle = '';
      let pos = 1;
      let neg = 0;
      let durationMinutes = 20;

      const bilingualSchema = `{
  "title": "Exam Title",
  "sections": [
    {
      "name": "Section Name",
      "questions": [
        {
          "question": "Clear English question...",
          "questionHi": "स्पष्ट हिंदी प्रश्न...",
          "options": ["Option A", "Option B", "Option C", "Option D"],
          "optionsHi": ["विकल्प A", "विकल्प B", "विकल्प C", "विकल्प D"],
          "correctIndex": 0,
          "topic": "Chapter Name",
          "explanation": "Crisp 1-2 line English solution.",
          "explanationHi": "सरल हिंदी में समाधान।"
        }
      ]
    }
  ]
}`;

      if (slug) {
        const mockCachePath = path.join(CACHE_DIR, `${slug}-cbt-bi.json`);
        if (fs.existsSync(mockCachePath)) {
          return res.json(JSON.parse(fs.readFileSync(mockCachePath, 'utf8')));
        }

        const pdfPath = path.join(CACHE_DIR, `${slug}.pdf`);
        if (!fs.existsSync(pdfPath)) {
          return res.status(404).json({ error: 'Selected PDF cache me nahi mili.' });
        }

        const rawBuf = fs.readFileSync(pdfPath);
        const { buffer: readyBuf } = await ensurePdfUnderLimit(rawBuf);
        parts.push({ inline_data: { mime_type: 'application/pdf', data: readyBuf.toString('base64') } });

        examTitle = slug.replace(/-/g, ' ').toUpperCase();
        pos = preset ? preset.pos : 2;
        neg = preset ? preset.neg : -0.5;
        durationMinutes = 25;

        parts.push({
          text: `Extract 15 to 18 genuine text-based MCQ questions from this exam PDF grouped by real subject sections.
STRICT RULES:
1. Provide BOTH clear English (question, options, explanation) AND clear Hindi Devanagari (questionHi, optionsHi, explanationHi) for every question (for English language section, keep questionHi/optionsHi in English).
2. STRICTLY SKIP diagram/figure/image-only questions. Every question must have 4 real options.
3. Return ONLY valid JSON (no markdown fences) matching this exact schema:
${bilingualSchema}`
        });
      } else if (preset) {
        examTitle = preset.name;
        pos = preset.pos;
        neg = preset.neg;
        durationMinutes = preset.durationMinutes;

        parts.push({
          text: `Generate a highly authentic Previous Year Pattern CBT Mock Test for: "${preset.name}".
Create EXACTLY these ${preset.sections.length} sections with EXACTLY ${qPerSection} exam-level questions in EACH section:
${preset.sections.map((s, i) => `${i + 1}. ${s}`).join('\n')}

STRICT RULES:
1. Provide BOTH clear English (question, options, explanation) AND clear Hindi Devanagari (questionHi, optionsHi, explanationHi) for every question (for English Comprehension/Grammar section, keep questionHi/optionsHi in English).
2. Self-contained text questions only (no missing diagrams), 4 realistic options, exact 0-based correctIndex (0-3), specific topic, and crisp solution.
3. Return ONLY valid JSON (no markdown fences) matching this exact schema:
${bilingualSchema}`
        });
      } else {
        examTitle = `${customTopic} (Subject-Wise CBT)`;
        pos = 2;
        neg = -0.5;
        durationMinutes = 15;

        parts.push({
          text: `Generate a realistic 12-question Subject-Wise CBT Mock Test for Indian students preparing for: "${customTopic}".
Group into 2 or 3 sub-topic sections. Provide BOTH clear English AND Hindi Devanagari (questionHi, optionsHi, explanationHi) for every question.
Return ONLY valid JSON (no markdown fences) matching this exact schema:
${bilingualSchema}`
        });
      }

      const data = await callGemini(parts, { temperature: 0.2 });
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return res.status(500).json({ error: 'Mock test generate nahi ho paya. Dubara try karo.' });
      }

      const parsed = JSON.parse(jsonMatch[0]);
      const cleanSections = (parsed.sections || [])
        .map((sec) => ({
          name: String(sec.name || 'Section').trim(),
          questions: (sec.questions || [])
            .filter(
              (q) =>
                q &&
                typeof q.question === 'string' &&
                q.question.trim().length > 8 &&
                Array.isArray(q.options) &&
                q.options.length === 4 &&
                Number.isInteger(q.correctIndex) &&
                q.correctIndex >= 0 &&
                q.correctIndex <= 3
            )
            .map((q) => ({
              question: q.question,
              questionHi: q.questionHi || q.question,
              options: q.options,
              optionsHi: Array.isArray(q.optionsHi) && q.optionsHi.length === 4 ? q.optionsHi : q.options,
              correctIndex: q.correctIndex,
              topic: q.topic || 'General',
              explanation: q.explanation || '',
              explanationHi: q.explanationHi || q.explanation || ''
            }))
        }))
        .filter((sec) => sec.questions.length > 0);

      if (cleanSections.length === 0) {
        return res.status(500).json({ error: 'Valid MCQ questions nahi mile. Dubara try karo.' });
      }

      const payload = {
        title: parsed.title || examTitle,
        marking: { pos, neg },
        durationMinutes,
        sections: cleanSections
      };

      if (slug) {
        fs.writeFileSync(path.join(CACHE_DIR, `${slug}-cbt-bi.json`), JSON.stringify(payload, null, 2), 'utf8');
      }

      return res.json(payload);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};