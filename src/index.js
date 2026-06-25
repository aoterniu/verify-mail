/**
 * 验证码接收 Worker — 低 CPU 优化版
 * 翻译只用外部 Gemini API（不占 CF CPU 时间）
 */

function decodeBase64(str) {
  try { return atob(str.replace(/\s/g, '')); } catch { return ''; }
}
function decodeQP(str) {
  return str.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractText(mimeBody) {
  const parts = mimeBody.split(/\r?\n--[^\r\n]+/);
  let htmlFallback = '';
  for (const part of parts) {
    const isPlain = /text\/plain/i.test(part);
    const isHtml = /text\/html/i.test(part);
    if (!isPlain && !isHtml) continue;
    const idx = part.indexOf('\r\n\r\n');
    if (idx === -1) continue;
    const headers = part.substring(0, idx);
    let body = part.substring(idx + 4);
    if (/base64/i.test(headers)) body = decodeBase64(body);
    else if (/quoted-printable/i.test(headers)) body = decodeQP(body);
    if (isPlain) return body;
    if (!htmlFallback) htmlFallback = body.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&[a-z\d#]+;/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return htmlFallback;
}

function cleanBody(t) {
  return t.replace(/<[^>]+>/g, ' ').replace(/&[a-z\d#]+;/g, '').replace(/\s+/g, ' ').trim();
}

function extractCode(text) {
  const m = text.match(/(?:验证码|code|verification|otp|一次性密码)[\s：:：]*(?:is\s*)?[：:]*\s*(?:\*)?(\d{4,8})/i);
  if (m) return m[1];
  for (const kw of ['验证码','code','verification','otp','一次性密码','security code','pin']) {
    const pos = text.toLowerCase().indexOf(kw.toLowerCase());
    if (pos > -1) {
      const seg = text.substring(pos, pos + 80);
      const n = seg.match(/(?<![a-zA-Z\d])(\d{4,8})(?![a-zA-Z\d])/);
      if (n) return n[1];
    }
  }
  return '';
}

function extractLinks(text) {
  const urls = [];
  const r = /https?:\/\/[^\s<>"']+/g;
  let m;
  while ((m = r.exec(text)) !== null) {
    const u = m[0].replace(/[.,;:!?)+>]+$/, '').split('"')[0];
    if (!urls.includes(u) && u.length > 15) urls.push(u);
  }
  return urls;
}

function classifyEmail(subject, body) {
  const t = (subject + ' ' + body).substring(0, 500);
  if (/confirm.*email|verify.*email|请确认.*邮箱|验证.*邮箱/i.test(t)) return '📧 邮箱确认';
  if (/reset.*password|重置密码|找回密码/i.test(t)) return '🔐 密码重置';
  if (/two.?factor|2FA|二步验证/i.test(t)) return '🔑 二次验证';
  if (/welcome|注册|欢迎|account.*created/i.test(t)) return '🎉 注册成功';
  if (/login.*alert|新.*登录|异地登录/i.test(t)) return '🔔 登录提醒';
  if (/verification code|验证码|otp/i.test(t)) return '🔢 验证码';
  return '📨 新邮件';
}

const SPAM_KW = ['广告','促销','推广','优惠券','退款通知','unsubscribe','limited time offer','sale','discount','marketing','newsletter','weekly digest','sponsored','you may also like','推荐','热卖','特价','清仓'];
function isSpam(subject, body, from) {
  const t = (subject + ' ' + body).toLowerCase();
  let n = 0;
  for (const kw of SPAM_KW) { if (t.includes(kw)) n++; if (n >= 2) return true; }
  const dom = ['substack.com','mailchimp','sendgrid','convertkit','campaign','emarketing'];
  return dom.some(d => from.toLowerCase().includes(d));
}

// Gemini 翻译（外部 API，零 CF CPU 时间）
async function translateWithGemini(env, subject, body) {
  if (!env.GEMINI_API_KEY) return null;
  const clean = `${subject}\n${body}`
    .replace(/https?:\/\/[^\s<>"']+/g, '')
    .replace(/\s+/g, ' ').trim()
    .substring(0, 500);
  if (clean.length < 10 || /[\u4e00-\u9fff]/.test(clean)) return null;
  for (const m of ['gemini-2.0-flash', 'gemini-2.5-flash']) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1/models/${m}:generateContent?key=${env.GEMINI_API_KEY}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: `翻译为中文，提取关键信息（哪个网站、做什么操作）。保持链接不变。简洁输出。\n\n${clean}` }] }] })
      });
      if (r.ok) {
        const t = (await r.json())?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (t && t.length > 5 && !/(.)\1{15,}/.test(t)) return t;
      }
    } catch { /* skip */ }
  }
  return null;
}

// 腾讯云机器翻译（500万字符/月永久免费，零 CF CPU）
async function translateWithTencent(env, text) {
  if (!env.TENCENT_SECRET_ID || !env.TENCENT_SECRET_KEY) return null;
  // 只翻译有意义的文本：去掉 URL、截断 500 字符
  const clean = text
    .replace(/https?:\/\/[^\s<>"']+/g, '')
    .replace(/\s+/g, ' ').trim()
    .substring(0, 500);
  if (clean.length < 10 || /[\u4e00-\u9fff]/.test(clean)) return null;

  const host = 'tmt.tencentcloudapi.com';
  const service = 'tmt';
  const action = 'TextTranslate';
  const version = '2018-03-21';
  const region = 'ap-guangzhou';
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const payload = JSON.stringify({ SourceText: clean, Source: 'auto', Target: 'zh', ProjectId: 0 });

  const utf8 = (s) => new TextEncoder().encode(s);
  const hmac = async (key, msg) => {
    const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? utf8(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(msg)));
  };
  const hex = (buf) => [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
  const sha256hex = async (s) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))));

  const canonical = `POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:${host}\n\ncontent-type;host\n${await sha256hex(payload)}`;
  const strToSign = `TC3-HMAC-SHA256\n${timestamp}\n${date}/${service}/tc3_request\n${await sha256hex(canonical)}`;
  const kDate = await hmac(`TC3${env.TENCENT_SECRET_KEY}`, date);
  const kService = await hmac(kDate, service);
  const kSigning = await hmac(kService, 'tc3_request');
  const signature = hex(await hmac(kSigning, strToSign));

  try {
    const resp = await fetch(`https://${host}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Host': host,
        'X-TC-Action': action,
        'X-TC-Version': version,
        'X-TC-Region': region,
        'X-TC-Timestamp': String(timestamp),
        'Authorization': `TC3-HMAC-SHA256 Credential=${env.TENCENT_SECRET_ID}/${date}/${service}/tc3_request, SignedHeaders=content-type;host, Signature=${signature}`
      },
      body: payload
    });
    const data = await resp.json();
    const t = data?.Response?.TargetText;
    return (t && t.length > 3) ? t : null;
  } catch (e) { console.error('腾讯翻译:', e.message); return null; }
}

function decodeSubject(s) {
  try {
    return s.replace(/=\?([^?]+)\?[Bb]\?([^?]+)\?=/g, (_, cs, enc) => {
      try { return new TextDecoder(cs.toLowerCase()).decode(new Uint8Array([...atob(enc.replace(/[^A-Za-z0-9+/=]/g, ''))].map(c => c.charCodeAt(0) & 0xFF))); }
      catch { return enc; }
    });
  } catch { return s; }
}

// HTML 转义（Telegram HTML 模式必需）
function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export default {
  async email(message, env, ctx) {
    const from = message.from;
    const to = message.to;
    const subject = message.headers.get('subject') || '';

    // 读取原始邮件（限制大小防止 CPU 超时）
    let raw = '';
    try {
      const reader = message.raw.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }
    } catch (e) { console.error('read err:', e.message); }

    console.log(`邮件: ${subject} | ${from} → ${to} | ${raw.length}B`);

    const bodyStart = raw.indexOf('\r\n\r\n');
    const mimeBody = bodyStart > -1 ? raw.substring(bodyStart + 4) : raw;
    const plain = extractText(mimeBody);
    const clean = cleanBody(plain);

    const code = extractCode(clean);
    const links = extractLinks(clean);
    const spam = isSpam(subject, clean, from);

    // D1
    if (env.DB) try {
      await env.DB.prepare(`INSERT INTO emails(to_addr,from_addr,subject,code,body_preview,received_at) VALUES(?,?,?,?,?,datetime('now'))`)
        .bind(to, from, subject, code, clean.substring(0, 200)).run();
      console.log(`D1: ${code || '—'}`);
    } catch (e) { console.error('D1 err:', e.message); }

    // Telegram（非广告）
    if (!spam && env.TG_BOT_TOKEN && env.TG_CHAT_ID) {
      try {
        const decoded = decodeSubject(subject);
        const label = classifyEmail(decoded, clean);
        let msg = `${label}\n━━━━━━━━━━━━━━\n📧 发件人: ${esc(from)}\n📬 收件人: ${esc(to)}\n📋 主题: ${esc(decoded)}`;

        // 翻译（外部 API，零 CF CPU）
        const translation = await translateWithTencent(env, `${decoded}\n${clean}`)
          || await translateWithGemini(env, decoded, clean);
        if (translation) msg += `\n\n🌐 翻译:\n${esc(translation)}`;

        if (code) msg += `\n\n🔑 验证码: <b>${esc(code)}</b>`;

        const cl = links.filter(l => /confirm|verify|activate|validate/i.test(l));
        const dl = cl.length > 0 ? cl : links;
        if (dl.length > 0) msg += `\n\n🔗 链接:\n${dl.slice(0, 2).map(u => esc(u.substring(0, 100))).join('\n')}`;

        const tgResp = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: env.TG_CHAT_ID,
            text: msg.substring(0, 4000),
            parse_mode: 'HTML',
            disable_web_page_preview: true
          })
        });
        const tgData = await tgResp.json();
        console.log('TG', tgData.ok ? 'OK' : `FAIL: ${tgData.description}`);
      } catch (e) { console.error('TG err:', e.message); }
    }

    // Gmail 转发
    try { await message.forward('qi25730@gmail.com'); console.log('Gmail OK'); }
    catch (e) { console.error('Gmail err:', e.message); }
  }
};