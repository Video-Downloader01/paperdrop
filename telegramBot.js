const path = require('path');
const fs = require('fs');

module.exports = function registerTelegramBot(app, deps) {
  const { CACHE_DIR } = deps;

  // Remembers if a student tapped "Decode Paper Code" button
  const userMode = new Map();

  function getBaseUrl() {
    return (process.env.ALLOWED_ORIGIN || 'https://paperdrop-vkng.onrender.com').replace(/\/+$/, '');
  }

  const MAIN_KEYBOARD = {
    keyboard: [
      [{ text: '📄 Get Exam PDF' }, { text: '🔍 Decode Paper Code' }],
      [{ text: '📝 Live CBT Mock Test' }, { text: '🔥 Most Repeated Topics' }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };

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

  app.post('/api/telegram-webhook', async (req, res) => {
    res.sendStatus(200);

    try {
      const msg = req.body?.message;
      const chatId = msg?.chat?.id;
      const text = (msg?.text || '').trim();
      if (!chatId || !text) return;

      const base = getBaseUrl();
      const port = process.env.PORT || 3000;
      const localApi = `http://127.0.0.1:${port}`;

      // 1. Welcome with easy tap buttons
      if (text === '/start' || text === '/help') {
        userMode.set(chatId, 'pdf');
        await tgCall('sendMessage', {
          chat_id: chatId,
          text:
            `Namaste! PaperDrop Bot me swagat hai.\n\n` +
            `Koi command yaad rakhne ki zarurat nahi — bas niche diye buttons dabao, ya seedha exam ka naam likh kar bhej do (jaise "SSC GD 2025 paper").`,
          reply_markup: MAIN_KEYBOARD
        });
        return;
      }

      // 2. Button: Get Exam PDF
      if (text === '📄 Get Exam PDF') {
        userMode.set(chatId, 'pdf');
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Kis exam ka paper chahiye?\nBas seedha naam likh kar bhej do:\n\nExamples:\n• SSC GD 2025 paper\n• CBSE Class 12 Physics 2023\n• JEE Advanced 2024 Paper 1`,
          reply_markup: MAIN_KEYBOARD
        });
        return;
      }

      // 3. Button: Decode Paper Code
      if (text === '🔍 Decode Paper Code') {
        userMode.set(chatId, 'code');
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Apne Admit Card ka Paper Code bhejo (Board/University ke naam ke saath):\n\nExamples:\n• CBSE 042\n• AKTU BCS-301\n• IGNOU BEVAE-181`,
          reply_markup: MAIN_KEYBOARD
        });
        return;
      }

      // 4. Button: Live CBT Mock Test
      if (text === '📝 Live CBT Mock Test' || text.toLowerCase().startsWith('/mock')) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Real NTA / TCS iON pattern Bilingual (English + Hindi) Live CBT Mock Test yahan se start karo:`,
          reply_markup: {
            inline_keyboard: [[{ text: '🚀 Open Live CBT Mock Test', url: `${base}/mock.html` }]]
          }
        });
        return;
      }

      // 5. Button: Most Repeated Topics
      if (text === '🔥 Most Repeated Topics') {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `Dekho pichle saalon me kaunse questions aur chapters sabse zyada repeat hue hain:`,
          reply_markup: {
            inline_keyboard: [[{ text: '🔥 Open Repeat Question Radar', url: `${base}/trends.html` }]]
          }
        });
        return;
      }

      // 6. Decode Code Mode (if user tapped button OR used /code)
      if (text.toLowerCase().startsWith('/code') || userMode.get(chatId) === 'code') {
        const code = text.replace(/^\/code\s*/i, '').trim();
        userMode.set(chatId, 'pdf'); // reset to default after decode
        if (!code) return;

        await tgCall('sendMessage', { chat_id: chatId, text: `Paper code "${code}" decode ho raha hai...` });

        const resp = await fetch(`${localApi}/api/decode-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code })
        });
        const data = await resp.json();
        if (!resp.ok) {
          await tgCall('sendMessage', { chat_id: chatId, text: `Error: ${data.error || 'Code decode nahi hua.'}` });
          return;
        }

        const first = (data.detectedSubjects || [])[0];
        if (!first) {
          await tgCall('sendMessage', { chat_id: chatId, text: `Code samajh nahi aaya. Board + Code likh kar dubara try karo.` });
          return;
        }

        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `✅ Decoded!\n\nBoard/Uni: ${data.boardOrUniversity}\nCode: ${first.code}\nSubject: ${first.subject}\n\nNiche button dabakar direct PDF ya Most Repeated questions kholo:`,
          reply_markup: {
            inline_keyboard: [
              [{ text: `📄 Download ${first.subject} PDF`, url: `${base}/paper.html?q=${encodeURIComponent(first.searchBase + ' 2024 question paper')}` }],
              [{ text: `🔥 ${first.subject} Repeated Questions`, url: `${base}/trends.html?q=${encodeURIComponent(first.searchBase)}` }]
            ]
          }
        });
        return;
      }

      // 7. Default Mode: Direct Exam Paper PDF Search (NO /pyq command needed!)
      const query = text.replace(/^\/pyq\s*/i, '').trim();
      if (query.length < 3) return;

      await tgCall('sendMessage', { chat_id: chatId, text: `🔍 "${query}" ka verified PDF dhoondh rahe hain (5–10 sec)...` });

      const resp = await fetch(`${localApi}/api/fetch-paper?q=${encodeURIComponent(query)}`);
      const data = await resp.json();
      if (!resp.ok) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `${data.error || 'PDF nahi mila.'}\nWebsite par try karo: ${base}`,
          reply_markup: MAIN_KEYBOARD
        });
        return;
      }

      const filePath = path.join(CACHE_DIR, `${data.slug}.pdf`);
      const caption =
        `📄 ${data.title}\n\n` +
        `✨ Spoiler-Free Clean Practice PDF: ${base}/paper.html?q=${encodeURIComponent(query)}\n` +
        `📝 Attempt Live CBT Mock: ${base}/mock.html`;

      await sendPdfToChat(chatId, filePath, `${data.slug}.pdf`, caption);
    } catch (err) {
      console.error('Telegram webhook error:', err.message);
    }
  });
};