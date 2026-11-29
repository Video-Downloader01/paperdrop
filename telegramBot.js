const path = require('path');
const fs = require('fs');

module.exports = function registerTelegramBot(app, deps) {
  const { CACHE_DIR } = deps;
  const userMode = new Map();

  function getBaseUrl() {
    return (process.env.ALLOWED_ORIGIN || 'https://paperdrop-vkng.onrender.com').replace(/\/+$/, '');
  }

  const MAIN_KEYBOARD = {
    keyboard: [
      [{ text: '📄 Get Question Paper' }, { text: '🔍 Decode Paper Code' }],
      [{ text: '📝 Live CBT Mock Test' }, { text: '🔥 Most Repeated Topics' }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };

  const QUICK_EXAMS_INLINE = {
    inline_keyboard: [
      [
        { text: 'SSC GD 2025', callback_data: 'pyq:SSC GD 2025 paper' },
        { text: 'CBSE 12 Physics', callback_data: 'pyq:CBSE Class 12 Physics 2023' }
      ],
      [
        { text: 'JEE Advanced 2024', callback_data: 'pyq:JEE Advanced 2024 Paper 1' },
        { text: 'UPSC Prelims 2024', callback_data: 'pyq:UPSC Prelims 2024 GS Paper 1' }
      ]
    ]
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

  async function sendPdfToChat(chatId, filePath, filename, caption, inlineMarkup) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token || !fs.existsSync(filePath)) return;

    const buffer = fs.readFileSync(filePath);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
    if (inlineMarkup) form.append('reply_markup', JSON.stringify(inlineMarkup));
    form.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);

    await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST',
      body: form
    });
  }

  async function handlePdfFetch(chatId, query, localApi, base) {
    await tgCall('sendChatAction', { chat_id: chatId, action: 'upload_document' });
    await tgCall('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `Searching verified official archive for <b>${query}</b>...`
    });

    const resp = await fetch(`${localApi}/api/fetch-paper?q=${encodeURIComponent(query)}`);
    const data = await resp.json();
    if (!resp.ok) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: `<b>Paper Not Found</b>\n${data.error || 'Please include the board/exam name, subject, and year.'}\n\nTry searching on PaperDrop Web: ${base}`,
        reply_markup: MAIN_KEYBOARD
      });
      return;
    }

    const filePath = path.join(CACHE_DIR, `${data.slug}.pdf`);
    const caption =
      `<b>${data.title}</b>\n` +
      `Verified Official PDF · ${data.sizeMB} MB\n\n` +
      `Use the buttons below to practice without spoiled answers or take a timed CBT mock test.`;

    const inlineButtons = {
      inline_keyboard: [
        [{ text: '✨ Open Clean Practice Mode', url: `${base}/paper.html?q=${encodeURIComponent(query)}` }],
        [{ text: '📝 Attempt Live CBT Mock Test', url: `${base}/mock.html` }]
      ]
    };

    await sendPdfToChat(chatId, filePath, `${data.slug}.pdf`, caption, inlineButtons);
  }

  app.post('/api/telegram-webhook', async (req, res) => {
    res.sendStatus(200);

    try {
      const base = getBaseUrl();
      const port = process.env.PORT || 3000;
      const localApi = `http://127.0.0.1:${port}`;

      // Handle 1-Tap Inline Exam Quick-Picks
      if (req.body?.callback_query) {
        const cb = req.body.callback_query;
        const chatId = cb.message?.chat?.id;
        const cbData = cb.data || '';
        await tgCall('answerCallbackQuery', { callback_query_id: cb.id });
        if (chatId && cbData.startsWith('pyq:')) {
          await handlePdfFetch(chatId, cbData.slice(4), localApi, base);
        }
        return;
      }

      const msg = req.body?.message;
      const chatId = msg?.chat?.id;
      if (!chatId) return;

      const firstName = msg.from?.first_name || 'Student';
      const text = (msg.text || '').trim();

      // Handle Admit Card Photo Scan directly in Telegram!
      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        const bestPhoto = msg.photo[msg.photo.length - 1];
        await tgCall('sendMessage', { chat_id: chatId, text: 'Scanning subject code from your image (your photo is never saved)...' });

        const fileInfo = await tgCall('getFile', { file_id: bestPhoto.file_id });
        const filePathRemote = fileInfo?.result?.file_path;
        if (!filePathRemote) return;

        const imgResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePathRemote}`);
        const imgBuf = Buffer.from(await imgResp.arrayBuffer());

        const form = new FormData();
        form.append('admitImage', new Blob([imgBuf], { type: 'image/jpeg' }), 'admit.jpg');
        if (msg.caption) form.append('code', msg.caption);

        const decResp = await fetch(`${localApi}/api/decode-code`, { method: 'POST', body: form });
        const decData = await decResp.json();
        const first = (decData.detectedSubjects || [])[0];

        if (!decResp.ok || !first) {
          await tgCall('sendMessage', { chat_id: chatId, text: 'Could not read a clear subject code. Please type the board + code (e.g., CBSE 042).' });
          return;
        }

        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Subject Decoded</b>\n\n<b>Board/University:</b> ${decData.boardOrUniversity}\n<b>Code:</b> ${first.code}\n<b>Subject:</b> ${first.subject}`,
          reply_markup: {
            inline_keyboard: [
              [{ text: `📄 Download ${first.subject} PDF`, url: `${base}/paper.html?q=${encodeURIComponent(first.searchBase + ' 2024 question paper')}` }],
              [{ text: `🔥 Most Repeated Questions`, url: `${base}/trends.html?q=${encodeURIComponent(first.searchBase)}` }]
            ]
          }
        });
        return;
      }

      if (!text) return;

      // 1. Professional Welcome Message
      if (text === '/start' || text === '/help') {
        userMode.set(chatId, 'pdf');
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text:
            `<b>Welcome to PaperDrop, ${firstName}.</b>\n\n` +
            `Your instant exam-prep assistant for verified previous year question papers, subject code decoding, and live CBT mock tests.\n\n` +
            `<b>How to use:</b>\n` +
            `• Tap any menu option below, or\n` +
            `• Simply type an exam name (e.g., <code>SSC GD 2025 paper</code>), or\n` +
            `• Send a photo of your Admit Card subject code.`,
          reply_markup: MAIN_KEYBOARD
        });
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Quick Start — Popular Exams:</b>`,
          reply_markup: QUICK_EXAMS_INLINE
        });
        return;
      }

      // 2. Menu Buttons
      if (text === '📄 Get Question Paper') {
        userMode.set(chatId, 'pdf');
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Find a Question Paper</b>\nType the exam, subject, and year (for example: <code>CBSE Class 12 Physics 2023</code>), or tap a popular exam below:`,
          reply_markup: QUICK_EXAMS_INLINE
        });
        return;
      }

      if (text === '🔍 Decode Paper Code') {
        userMode.set(chatId, 'code');
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Admit Card & Paper Code Decoder</b>\nType your board/university and paper code (e.g., <code>CBSE 042</code> or <code>AKTU BCS-301</code>), or simply send a photo of the code section.`,
          reply_markup: MAIN_KEYBOARD
        });
        return;
      }

      if (text === '📝 Live CBT Mock Test' || text.toLowerCase().startsWith('/mock')) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>PaperDrop CBT Exam Center</b>\nAttempt full multi-section mock tests with official marking rules, bilingual English/Hindi switch, and detailed solutions:`,
          reply_markup: {
            inline_keyboard: [[{ text: '🚀 Launch Live CBT Mock Test', url: `${base}/mock.html` }]]
          }
        });
        return;
      }

      if (text === '🔥 Most Repeated Topics') {
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Repeat-Question & Topic Radar</b>\nDiscover high-weightage chapters and the exact years key questions were repeated:`,
          reply_markup: {
            inline_keyboard: [[{ text: '🔥 Open Repeat Question Radar', url: `${base}/trends.html` }]]
          }
        });
        return;
      }

      // 3. Paper Code Decode Flow
      if (text.toLowerCase().startsWith('/code') || userMode.get(chatId) === 'code') {
        const code = text.replace(/^\/code\s*/i, '').trim();
        userMode.set(chatId, 'pdf');
        if (!code) return;

        await tgCall('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: `Decoding paper code <b>${code}</b>...` });

        const resp = await fetch(`${localApi}/api/decode-code`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code })
        });
        const data = await resp.json();
        const first = (data.detectedSubjects || [])[0];

        if (!resp.ok || !first) {
          await tgCall('sendMessage', { chat_id: chatId, text: `Could not decode "${code}". Please include the board/university name (e.g., CBSE 042).` });
          return;
        }

        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: `<b>Subject Decoded</b>\n\n<b>Board/University:</b> ${data.boardOrUniversity}\n<b>Paper Code:</b> ${first.code}\n<b>Subject:</b> ${first.subject}`,
          reply_markup: {
            inline_keyboard: [
              [{ text: `📄 Download ${first.subject} PDF`, url: `${base}/paper.html?q=${encodeURIComponent(first.searchBase + ' 2024 question paper')}` }],
              [{ text: `🔥 Most Repeated Questions`, url: `${base}/trends.html?q=${encodeURIComponent(first.searchBase)}` }]
            ]
          }
        });
        return;
      }

      // 4. Default: Direct Exam Paper PDF Search
      const query = text.replace(/^\/pyq\s*/i, '').trim();
      if (query.length < 3) return;
      await handlePdfFetch(chatId, query, localApi, base);
    } catch (err) {
      console.error('Telegram webhook error:', err.message);
    }
  });
};