// Checks Firebase Firestore for newly expired CK products and sends
// personalized Telegram alerts to multiple subscribers (each by their own name).
const PROJECT_ID = 'ck-expiry-tracker';
const API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDpHOJxVqQLD7l-DQtUwOmwAPiEbcfyQhc';
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const TG_RECIPIENTS_ENV = (process.env.TELEGRAM_RECIPIENTS || '').trim();
const DRY_RUN = process.env.DRY_RUN === '1';

const OWNER_CHAT_ID = '1613521409';
const OWNER_NAME = 'محمود';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/ck_data`;

function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return val.booleanValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) return (val.arrayValue.values || []).map(fromFirestoreValue);
  if ('mapValue' in val) {
    const out = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function toFirestoreValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFirestoreValue) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) fields[k] = toFirestoreValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function getExpiryDate(item, type) {
  if (item && item.customExpiry) {
    const cd = new Date(item.customExpiry);
    if (!Number.isNaN(cd.getTime())) return cd;
  }
  const d = new Date(item.openedAt);
  const dur = parseInt(type?.days, 10) || 1;
  if (type?.unit === 'hours') d.setHours(d.getHours() + dur);
  else d.setDate(d.getDate() + dur);
  return d;
}

function formatDateAr(d) {
  return d.toLocaleDateString('ar-EG', {
    timeZone: 'Africa/Cairo',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function fetchDoc(docId) {
  const res = await fetch(`${BASE}/${docId}?key=${encodeURIComponent(API_KEY)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET ${docId} failed: HTTP ${res.status}`);
  const data = await res.json();
  const out = {};
  for (const [k, v] of Object.entries(data.fields || {})) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

async function saveDoc(docId, obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toFirestoreValue(v);
  }
  const res = await fetch(`${BASE}/${docId}?key=${encodeURIComponent(API_KEY)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`Firestore PATCH ${docId} failed: HTTP ${res.status}`);
}

async function sendTelegramMessage(chatId, text) {
  const tgRes = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: String(chatId),
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  const tgBody = await tgRes.text();
  if (!tgRes.ok) {
    throw new Error(`Telegram sendMessage (${chatId}) failed: HTTP ${tgRes.status} — ${tgBody}`);
  }
}

function parseEnvRecipients() {
  const list = [];
  if (TG_RECIPIENTS_ENV) {
    if (TG_RECIPIENTS_ENV.startsWith('[')) {
      try {
        const arr = JSON.parse(TG_RECIPIENTS_ENV);
        if (Array.isArray(arr)) {
          for (const entry of arr) {
            if (entry && entry.chatId) {
              list.push({ chatId: String(entry.chatId).trim(), name: String(entry.name || '').trim() });
            }
          }
        }
      } catch (err) {
        console.warn('Invalid JSON in TELEGRAM_RECIPIENTS:', err.message);
      }
    } else {
      for (const part of TG_RECIPIENTS_ENV.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf(':');
        if (idx === -1) {
          list.push({ chatId: trimmed, name: '' });
        } else {
          list.push({
            chatId: trimmed.slice(0, idx).trim(),
            name: trimmed.slice(idx + 1).trim(),
          });
        }
      }
    }
  }
  if (TG_CHAT_ID) {
    for (const rawId of TG_CHAT_ID.split(',')) {
      const chatId = rawId.trim();
      if (!chatId) continue;
      list.push({
        chatId,
        name: chatId === OWNER_CHAT_ID ? OWNER_NAME : '',
      });
    }
  }
  return list;
}

function mergeRecipients(...sources) {
  const map = new Map();
  for (const source of sources) {
    for (const entry of source || []) {
      if (!entry || !entry.chatId) continue;
      const chatId = String(entry.chatId).trim();
      if (!chatId) continue;
      const existing = map.get(chatId) || { chatId, name: '' };
      const name = String(entry.name || '').trim();
      map.set(chatId, {
        chatId,
        name: name || existing.name || (chatId === OWNER_CHAT_ID ? OWNER_NAME : ''),
      });
    }
  }
  return Array.from(map.values());
}

async function syncSubscribersFromTelegram(subDoc) {
  const stored = Array.isArray(subDoc?.subscribers) ? subDoc.subscribers : [];
  let lastUpdateId = Number(subDoc?.lastUpdateId) || 0;
  const subMap = new Map();
  for (const s of stored) {
    if (s && s.chatId) {
      subMap.set(String(s.chatId), {
        chatId: String(s.chatId),
        name: String(s.name || '').trim(),
      });
    }
  }

  let changed = false;
  if (TG_TOKEN && !DRY_RUN) {
    const offsetParam = lastUpdateId > 0 ? `?offset=${lastUpdateId + 1}` : '';
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates${offsetParam}`);
    if (res.ok) {
      const payload = await res.json();
      const updates = Array.isArray(payload.result) ? payload.result : [];
      for (const upd of updates) {
        if (upd.update_id > lastUpdateId) {
          lastUpdateId = upd.update_id;
          changed = true;
        }
        const msg = upd.message;
        if (!msg || !msg.chat || msg.chat.id == null) continue;
        const chatId = String(msg.chat.id);
        const text = String(msg.text || '').trim();
        const fallbackName = String(msg.from?.first_name || msg.chat.first_name || '').trim();

        const startMatch = text.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i);
        const nameMatch = text.match(/^\/name(?:@\w+)?\s+(.+)$/i);
        const stopMatch = text.match(/^\/stop(?:@\w+)?$/i);

        if (stopMatch) {
          if (subMap.has(chatId)) {
            subMap.delete(chatId);
            changed = true;
          }
          await sendTelegramMessage(chatId, 'تم إيقاف تنبيهات الصلاحية ❌\nلو حبيت ترجعها تاني ابعت: <code>/start اسمك</code>').catch(() => {});
        } else if (nameMatch) {
          const newName = nameMatch[1].trim().slice(0, 40);
          subMap.set(chatId, { chatId, name: newName });
          changed = true;
          await sendTelegramMessage(chatId, `تم تحديث اسمك إلى: <b>${escapeHtml(newName)}</b> ✅`).catch(() => {});
        } else if (startMatch) {
          const customName = (startMatch[1] || '').trim().slice(0, 40);
          const existing = subMap.get(chatId);
          const finalName = customName || existing?.name || (chatId === OWNER_CHAT_ID ? OWNER_NAME : fallbackName);
          subMap.set(chatId, { chatId, name: finalName });
          changed = true;
          await sendTelegramMessage(
            chatId,
            `أهلاً يا <b>${escapeHtml(finalName || 'بطل')}</b>! ✅\nتم تفعيل تنبيهات صلاحية CK ليك.\n\nلتغيير اسمك ابعت:\n<code>/name اسمك</code>\n\nلإيقاف التنبيهات ابعت:\n<code>/stop</code>`
          ).catch(() => {});
        } else if (!subMap.has(chatId) && msg.chat.type === 'private') {
          const finalName = chatId === OWNER_CHAT_ID ? OWNER_NAME : fallbackName;
          subMap.set(chatId, { chatId, name: finalName });
          changed = true;
        }
      }
    } else {
      console.warn(`Telegram getUpdates failed: HTTP ${res.status}`);
    }
  }

  const finalList = mergeRecipients(parseEnvRecipients(), Array.from(subMap.values()));

  if (changed && !DRY_RUN) {
    await saveDoc('tg_subscribers', {
      subscribers: finalList,
      lastUpdateId,
      updatedAt: new Date().toISOString(),
    });
    console.log(`Updated tg_subscribers (${finalList.length} recipients).`);
  }

  return finalList;
}

function buildPersonalizedMessages(name, newlyExpired) {
  const cleanName = String(name || '').trim();
  const greeting = cleanName
    ? `عامل اى يا <b>${escapeHtml(cleanName)}</b>، لو موجود فى الفرع متنساش تغير الاكسباير دة الى انتهى 👇`
    : 'عامل اى، لو موجود فى الفرع متنساش تغير الاكسباير دة الى انتهى 👇';

  const header = `${greeting}\n\n📋 <b>عدد المنتجات المنتهية: ${newlyExpired.length}</b>\n\n`;
  const footer = '\n\n🔗 <a href="https://mahmoudreda2020outlooc-droid.github.io/expiry-tracker/">افتح تطبيق CK</a>';
  const MAX_LEN = 3900;

  const chunks = [];
  let current = header;
  for (let i = 0; i < newlyExpired.length; i++) {
    const e = newlyExpired[i];
    const block = `${i + 1}. <b>${escapeHtml(e.name)}</b>\n    ⏰ انتهى: ${escapeHtml(formatDateAr(e.exp))}`;
    const sep = current === header ? '' : '\n\n';
    if (current.length + sep.length + block.length + footer.length > MAX_LEN && current !== header) {
      chunks.push(current);
      current = `📋 <b>تابع المنتجات المنتهية:</b>\n\n${block}`;
    } else {
      current += sep + block;
    }
  }
  chunks.push(current + footer);
  return chunks;
}

async function main() {
  const subDoc = await fetchDoc('tg_subscribers');
  const recipients = await syncSubscribersFromTelegram(subDoc);

  const itemsDoc = await fetchDoc('items');
  if (!itemsDoc) {
    console.log('No items document found in Firestore yet.');
    return;
  }

  const items = Array.isArray(itemsDoc.opened_items) ? itemsDoc.opened_items : [];
  const types = Array.isArray(itemsDoc.product_types) ? itemsDoc.product_types : [];
  const typeMap = {};
  for (const t of types) {
    if (t && t.id) typeMap[t.id] = t;
  }

  const alertDoc = (await fetchDoc('tg_alerts')) || {};
  const notifiedKeys = new Set(Array.isArray(alertDoc.notified) ? alertDoc.notified : []);

  const nowMs = Date.now();
  const activeExpiredKeys = new Set();
  const newlyExpired = [];

  for (const item of items) {
    if (!item || !item.id || !item.openedAt) continue;
    const type = typeMap[item.typeId] || { name: item.name || 'منتج', icon: '📦', days: 3, unit: 'days' };
    const exp = getExpiryDate(item, type);
    if (Number.isNaN(exp.getTime())) continue;
    if (exp.getTime() <= nowMs) {
      const key = `${item.id}_${exp.getTime()}`;
      activeExpiredKeys.add(key);
      if (!notifiedKeys.has(key)) {
        newlyExpired.push({
          key,
          name: item.name || type.name || 'منتج',
          exp,
        });
      }
    }
  }

  console.log(`Checked ${items.length} items. Active expired: ${activeExpiredKeys.size}. Newly expired: ${newlyExpired.length}. Recipients: ${recipients.length}.`);

  if (newlyExpired.length === 0) {
    return;
  }

  newlyExpired.sort((a, b) => a.exp - b.exp);

  if (DRY_RUN) {
    const previewRecipients = recipients.length > 0
      ? recipients
      : [
          { chatId: 'preview-1', name: 'محمود' },
          { chatId: 'preview-2', name: 'محمد' },
          { chatId: 'preview-3', name: 'علي' },
        ];
    for (const r of previewRecipients) {
      const msgs = buildPersonalizedMessages(r.name, newlyExpired);
      msgs.forEach((m, idx) => {
        console.log(`--- DRY RUN (${r.name || r.chatId}) [${idx + 1}/${msgs.length}] ---\n` + m);
      });
    }
    return;
  }

  if (!TG_TOKEN || recipients.length === 0) {
    console.error('Missing TELEGRAM_BOT_TOKEN or no recipients configured.');
    process.exitCode = 1;
    return;
  }

  let sentCount = 0;
  for (const r of recipients) {
    const msgs = buildPersonalizedMessages(r.name, newlyExpired);
    try {
      for (const msg of msgs) {
        await sendTelegramMessage(r.chatId, msg);
      }
      sentCount += 1;
      console.log(`Sent alert to ${r.name || r.chatId} (${r.chatId}).`);
    } catch (err) {
      console.error(`Failed to send alert to ${r.name || r.chatId}:`, err.message);
    }
  }

  if (sentCount > 0) {
    await saveDoc('tg_alerts', {
      notified: Array.from(activeExpiredKeys),
      lastSentAt: new Date().toISOString(),
    });
  } else {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
