let cachedActiveModels = null;

const PREFERRED_ORDER = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview'
];

// Auto-discover active text/PDF Flash models directly from Google for this API key
async function getActiveFlashModels(apiKey) {
  if (cachedActiveModels && cachedActiveModels.length > 0) {
    return cachedActiveModels;
  }

  try {
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
    if (resp.ok) {
      const data = await resp.json();
      const valid = (data.models || [])
        .filter((m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          /flash/i.test(m.name) &&
          !/tts|image|audio|live|robotics|computer/i.test(m.name)
        )
        .map((m) => m.name.replace(/^models\//, ''));

      if (valid.length > 0) {
        // Put preferred fast models first, then any other valid flash models
        const sorted = [
          ...PREFERRED_ORDER.filter((id) => valid.includes(id)),
          ...valid.filter((id) => !PREFERRED_ORDER.includes(id))
        ];
        cachedActiveModels = sorted;
        console.log('Auto-discovered active Gemini models:', cachedActiveModels.join(', '));
        return cachedActiveModels;
      }
    }
  } catch (err) {
    console.warn('Model discovery fallback:', err.message);
  }

  return PREFERRED_ORDER;
}

async function tryModels(apiKey, models, parts, temperature, useSearch) {
  const body = {
    contents: [{ parts }],
    generationConfig: { temperature }
  };
  if (useSearch) body.tools = [{ google_search: {} }];

  let lastError = 'No model responded';

  for (const model of models) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }
      );

      if (resp.ok) {
        console.log(`Gemini OK (${useSearch ? 'search' : 'direct'}): ${model}`);
        return await resp.json();
      }

      const errText = await resp.text();
      lastError = `${model} HTTP ${resp.status}: ${errText.slice(0, 120)}`;
      console.warn(`Skipped ${model} (${useSearch ? 'search' : 'direct'}) -> HTTP ${resp.status}`);
    } catch (netErr) {
      lastError = `${model} network error: ${netErr.message}`;
    }
  }

  throw new Error(lastError);
}

async function callGemini(parts, options = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'APNI_GEMINI_API_KEY_YAHAN_PASTE_KARO') {
    throw new Error('GEMINI_API_KEY missing in .env');
  }

  const temperature = options.temperature ?? 0.1;
  const models = await getActiveFlashModels(apiKey);

  // If search grounding was requested, try it first; if quota/tool fails, auto-fallback to direct mode!
  if (options.useSearch) {
    try {
      return await tryModels(apiKey, models, parts, temperature, true);
    } catch (searchErr) {
      console.warn('Search grounding unavailable, switching to direct Gemini mode...');
    }
  }

  return await tryModels(apiKey, models, parts, temperature, false);
}

module.exports = { callGemini, getActiveFlashModels };