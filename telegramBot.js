const path = require('path');
const fs = require('fs');

module.exports = function registerTelegramBot(app, deps) {
  const { CACHE_DIR } = deps;

  function getBaseUrl() {
    return (process.env.ALLOWED_ORIGIN || 'https://paperdrop-vkng.onrender.com').replace(/\/+$/, '');
  }

  async function tgCall(method, payload) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return null;
    const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return resp.json();
  }

  async function sendPdfToChat(chatId, filePath, filename, caption) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token || !fs.existsSync(filePath)) return;

    const buffer = fs.readFileSync(filePath);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);

    await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST',
      body: form
    });
  }

  // Webhook endpoint called automatically by Telegram when a student messages your bot
  app.post('/api/telegram-webhook', async (req, res) => {
    // Always respond 200 immediately so Telegram never retries
    res.sendStatus(200);

    try {
      const msg = req.body?.message;
      const chatId = msg?.chat?.id;
      const text = (msg?.text || '').trim();
      if (!chatId || !text) return;

      const base = getBaseUrl();
      const port = process.env.PORT || 3000;
      const localApi = `http://127.0.0.1:${port}`;

      // 1. /start or /help
      if (text === '/start' || text === '/help') {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text:
            `Welcome to PaperDrop Bot!\n\n` +
            `Use these commands:\n` +
            `• /pyq SSC GD 2025 paper — Direct verified PDF\n` +
            `• /code CBSE 042 — Decode Admit Card paper code\n` +
            `• /mock — Attempt Live Bilingual CBT Mock Test\n\n` +
            `Website: ${base}`
        });
        return;
      }

      // 2. /mock
      if (text.toLowerCase().startsWith('/mock')) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Start a Live Bilingual CBT Mock Test (SSC, JEE, NEET, RRB) with real exam timer & solutions:\n${base}/mock.html`
        });
        return;
      }

      // 3. /code <paper code>
      if (text.toLowerCase().startsWith('/code')) {
        const code = text.replace(/^\/code\s*/i, '').trim();
        if (!code) {
          await tgCall('sendMessage', { chat_id: chatId, text: 'Example: /code CBSE 042 ya /code AKTU BCS-301' });
          return;
        }
        await tgCall('sendMessage', { chat_id: chatId, text: `Decoding "${code}"...` });

        const resp = await fetch(`${localApi}/api/decode-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code })
        });
        const data = await resp.json();
        if (!resp.ok) {
          await tgCall('sendMessage', { chat_id: chatId, text: `Error: ${data.error || 'Could not decode code.'}` });
          return;
        }

        const first = (data.detectedSubjects || [])[0];
        const reply = first
          ? `Board/Uni: ${data.boardOrUniversity}\nCode: ${first.code}\nSubject: ${first.subject}\n\nGet PDF: ${base}/paper.html?q=${encodeURIComponent(first.searchBase + ' 2024 question paper')}\nMost Repeated: ${base}/trends.html?q=${encodeURIComponent(first.searchBase)}`
          : `Could not detect subject. Try: ${base}/code.html`;

        await tgCall('sendMessage', { chat_id: chatId, text: reply });
        return;
      }

      // 4. /pyq <exam query> (or direct plain exam message)
      const query = text.replace(/^\/pyq\s*/i, '').trim();
      if (query.length < 3) return;

      await tgCall('sendMessage', { chat_id: chatId, text: `Fetching verified PDF for "${query}"... (5–10 sec)` });

      const resp = await fetch(`${localApi}/api/fetch-paper?q=${encodeURIComponent(query)}`);
      const data = await resp.json();
      if (!resp.ok) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `${data.error || 'PDF nahi mila.'}\nTry on website: ${base}`
        });
        return;
      }

      const filePath = path.join(CACHE_DIR, `${data.slug}.pdf`);
      const caption =
        `${data.title}\n` +
        `Clean Practice Mode (No Answers): ${base}/paper.html?q=${encodeURIComponent(query)}\n` +
        `Live CBT Mock Test: ${base}/mock.html`;

      await sendPdfToChat(chatId, filePath, `${data.slug}.pdf`, caption);
    } catch (err) {
      console.error('Telegram webhook error:', err.message);
    }
  });
};