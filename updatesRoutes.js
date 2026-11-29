const path = require('path');
const fs = require('fs');
const { callGemini } = require('./geminiClient');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

module.exports = function registerUpdatesRoutes(app, deps) {
  const { CACHE_DIR, aiLimiter } = deps;
  const UPDATES_FILE = path.join(CACHE_DIR, 'live-updates.json');

  const FALLBACK_DATA = {
    updatedAt: new Date().toISOString(),
    upcomingExams: [
      { name: 'JEE Main 2027 (S1)', dateISO: '2027-01-22T09:00:00+05:30', displayDate: '22 Jan 2027', href: '/mock.html' },
      { name: 'CBSE Boards 2027', dateISO: '2027-02-16T10:30:00+05:30', displayDate: '16 Feb 2027', href: '/trends.html?q=CBSE+Class+12+Physics' },
      { name: 'NEET UG 2027', dateISO: '2027-05-02T14:00:00+05:30', displayDate: '2 May 2027', href: '/mock.html' },
      { name: 'UPSC Prelims 2027', dateISO: '2027-05-23T09:30:00+05:30', displayDate: '23 May 2027', href: '/paper.html?q=UPSC+Prelims+2024+GS+Paper+1' }
    ],
    latestForms: [
      { title: 'JEE Main 2027 Session 1 Online Form', org: 'NTA', lastDate: 'Check Official Portal', eligibility: 'Class 12 PCM', officialUrl: 'https://jeemain.nta.nic.in/', pyqQuery: 'JEE Main 2024 question paper' }
    ],
    admitCards: [
      { title: 'CBSE Class 10 & 12 Board Date Sheet 2027', org: 'CBSE', examDate: '16 Feb 2027', status: 'Date Sheet Out', officialUrl: 'https://www.cbse.gov.in/', pyqQuery: 'CBSE Class 12 Physics 2023' }
    ],
    latestResults: [
      { title: 'SSC Latest Examination Results', org: 'SSC', declaredDate: 'Live Portal', status: 'Official Link', officialUrl: 'https://ssc.gov.in/' }
    ]
  };

  async function fetchLiveFromGemini() {
    const today = new Date().toISOString().slice(0, 10);

    const prompt = `Today's date is ${today}. Search live official Indian exam portals (NTA, SSC, UPSC, CBSE, RRB, IBPS, State Boards) and provide REAL, CURRENT Indian exam updates.
Return ONLY valid JSON (no markdown fences) with real verified official URLs (.gov.in / .nic.in / .ac.in):
{
  "upcomingExams": [
    { "name": "JEE Main 2027 (S1)", "dateISO": "2027-01-22T09:00:00+05:30", "displayDate": "22 Jan 2027", "href": "/mock.html" }
  ],
  "latestForms": [
    { "title": "Exam Name & Form", "org": "NTA / SSC / UPSC / RRB", "lastDate": "Exact Date or Status", "eligibility": "Short eligibility", "officialUrl": "https://...", "pyqQuery": "Exam Name 2024 question paper" }
  ],
  "admitCards": [
    { "title": "Admit Card / Exam Schedule", "org": "Board/Agency", "examDate": "Exact Date", "status": "Active / Released / Upcoming", "officialUrl": "https://...", "pyqQuery": "Exam Name 2024 question paper" }
  ],
  "latestResults": [
    { "title": "Result Name", "org": "Board/Agency", "declaredDate": "Date", "status": "Declared / Live", "officialUrl": "https://..." }
  ]
}
Include 4 upcomingExams (future dates after ${today}), 5 latestForms, 5 admitCards, and 5 latestResults.`;

    const data = await callGemini([{ text: prompt }], { useSearch: true, temperature: 0.1 });
    const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Could not parse live updates JSON');

    const parsed = JSON.parse(jsonMatch[0]);
    const safePayload = {
      updatedAt: new Date().toISOString(),
      upcomingExams: Array.isArray(parsed.upcomingExams) && parsed.upcomingExams.length > 0 ? parsed.upcomingExams : FALLBACK_DATA.upcomingExams,
      latestForms: Array.isArray(parsed.latestForms) ? parsed.latestForms : [],
      admitCards: Array.isArray(parsed.admitCards) ? parsed.admitCards : [],
      latestResults: Array.isArray(parsed.latestResults) ? parsed.latestResults : []
    };

    fs.writeFileSync(UPDATES_FILE, JSON.stringify(safePayload, null, 2), 'utf8');
    return safePayload;
  }

  app.get('/api/live-updates', async (req, res) => {
    try {
      const force = req.query.refresh === '1';
      if (!force && fs.existsSync(UPDATES_FILE)) {
        const cached = JSON.parse(fs.readFileSync(UPDATES_FILE, 'utf8'));
        const ageMs = Date.now() - new Date(cached.updatedAt || 0).getTime();
        if (ageMs < SIX_HOURS_MS) return res.json(cached);
      }
      const fresh = await fetchLiveFromGemini();
      return res.json(fresh);
    } catch {
      if (fs.existsSync(UPDATES_FILE)) return res.json(JSON.parse(fs.readFileSync(UPDATES_FILE, 'utf8')));
      return res.json(FALLBACK_DATA);
    }
  });

  // NEW: Full SarkariResult-Style Detail + Step-by-Step Official Guide (for ANY clicked item OR Live Search!)
  const detailMiddlewares = aiLimiter ? [aiLimiter] : [];
  app.post('/api/update-detail', ...detailMiddlewares, async (req, res) => {
    try {
      const query = String(req.body?.query || '').trim().slice(0, 160);
      const category = String(req.body?.category || 'general').trim();
      if (!query) return res.status(400).json({ error: 'Exam, Form, Admit Card ya Result ka naam likho.' });

      const today = new Date().toISOString().slice(0, 10);
      const prompt = `Today's date is ${today}. A student is checking live official details for: "${query}" (category: ${category}) in India.
Search live official government/board portals (NTA, SSC, UPSC, CBSE, RRB, State Boards, Universities) and return accurate, structured details.
If this specific result, admit card, or form has NOT been officially released yet, set "isReleased": false and clearly explain the expected timeline and advise the student to check back soon on PaperDrop.

Return ONLY valid JSON (no markdown fences):
{
  "title": "Official Exam / Post / Result Title",
  "organization": "Conducting Body (e.g. SSC / NTA / CBSE / UPSC)",
  "isReleased": true,
  "statusBadge": "Active / Released / Upcoming / Not Yet Declared",
  "statusMessage": "Clear 1-2 line real-time status (if not released yet, politely tell student expected window & to revisit PaperDrop).",
  "importantDates": [
    { "label": "Application / Notification Date", "value": "..." },
    { "label": "Last Date / Exam Date", "value": "..." }
  ],
  "fees": "Gen/OBC: ₹... | SC/ST/Female: ₹... (or N/A for results)",
  "ageLimit": "Min - Max years (with relaxation note if applicable, or N/A)",
  "eligibility": "Clear educational qualification / who can apply or check",
  "vacanciesOrScope": "Total posts / exam scope",
  "stepByStepGuide": [
    "Step 1: Visit the official website ...",
    "Step 2: Click on the '...' link on the homepage.",
    "Step 3: Enter your Registration Number / Roll Number and Date of Birth.",
    "Step 4: Verify details, submit, and download/print the PDF copy."
  ],
  "officialUrl": "https://...",
  "pyqQuery": "Exam Name 2024 question paper"
}`;

      const data = await callGemini([{ text: prompt }], { useSearch: true, temperature: 0.1 });
      const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Live details fetch nahi ho payin. Dubara try karo.');

      return res.json(JSON.parse(jsonMatch[0]));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
};