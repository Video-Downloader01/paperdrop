const { callGemini } = require('./geminiClient');

module.exports = function registerCutoffRoutes(app, deps) {
  const { aiLimiter } = deps;

  app.post('/api/cutoff-predict', aiLimiter, async (req, res) => {
    try {
      const exam = String(req.body?.exam || '').trim().slice(0, 100);
      const rawMarks = Number(req.body?.rawMarks);
      const maxMarks = Number(req.body?.maxMarks);
      const category = String(req.body?.category || 'General (UR)').trim().slice(0, 40);
      const state = String(req.body?.state || 'All India').trim().slice(0, 60);
      const shift = String(req.body?.shift || 'Moderate Shift').trim().slice(0, 40);

      if (!exam || Number.isNaN(rawMarks) || Number.isNaN(maxMarks) || maxMarks <= 0) {
        return res.status(400).json({ error: 'Exam name, Raw Marks aur Max Marks sahi se enter karo.' });
      }

      const prompt = `You are a brutally honest Indian competitive exam cutoff & normalization analyst.
Analyze this student's real chances using actual historical Indian exam cutoffs and shift normalization rules:
- Exam: ${exam}
- Raw Score: ${rawMarks} out of ${maxMarks}
- Category: ${category}
- State / Quota: ${state}
- Shift Difficulty: ${shift}

Be realistic — NEVER give false hope. Factor in real shift normalization (tough shifts gain marks, easy shifts gain less or slightly drop) and real category + state cutoff differences.
Return ONLY valid JSON (no markdown fences):
{
  "examTitle": "${exam.replace(/"/g, '')}",
  "verdictLevel": "SAFE" | "BORDERLINE" | "RISKY",
  "verdictTitle": "e.g. Safe Zone for Tier-2 / PET" or "Borderline — Depends on Normalization",
  "normalizedRange": "e.g. 136 - 141 / ${maxMarks}",
  "expectedPercentileOrRank": "e.g. 94.5 - 96.2 Percentile (or Top 12,000 - 18,000 Rank)",
  "normalizationNote": "2 crisp lines explaining how ${shift} impacts their raw score.",
  "pastCutoffs": [
    { "year": "2025", "cutoff": "Approx official cutoff for ${category} (${state})", "remark": "Short context" },
    { "year": "2024", "cutoff": "...", "remark": "..." },
    { "year": "2023", "cutoff": "...", "remark": "..." }
  ],
  "nextActionSteps": [
    "Concrete step 1 (e.g. start Tier-2 / PET / counseling prep)",
    "Concrete step 2 (e.g. exact weak area or backup exam target)"
  ]
}`;

      const data = await callGemini([{ text: prompt }], { useSearch: true, temperature: 0.15 });
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Cutoff analysis generate nahi ho paya. Dubara try karo.');

      return res.json(JSON.parse(jsonMatch[0]));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};