// Checks Firebase Firestore for newly expired CK products and sends a WhatsApp alert via CallMeBot.
const PROJECT_ID = 'ck-expiry-tracker';
const API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDpHOJxVqQLD7l-DQtUwOmwAPiEbcfyQhc';
const WA_PHONE = process.env.CALLMEBOT_PHONE || '201004897420';
const WA_APIKEY = (process.env.CALLMEBOT_APIKEY || '').trim();
const DRY_RUN = process.env.DRY_RUN === '1';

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

async function main() {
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

  const alertDoc = (await fetchDoc('wa_alerts')) || {};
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

  console.log(`Checked ${items.length} items. Active expired: ${activeExpiredKeys.size}. Newly expired: ${newlyExpired.length}.`);

  if (newlyExpired.length === 0) {
    return;
  }

  const lines = newlyExpired.map(e => `• ${e.name} — انتهى ${formatDateAr(e.exp)}`);
  const message = [
    '⚠️ *تنبيه صلاحية - CK*',
    '',
    `المنتجات دي انتهت صلاحيتها (${newlyExpired.length}):`,
    ...lines,
    '',
    'https://mahmoudreda2020outlooc-droid.github.io/expiry-tracker/',
  ].join('\n');

  if (DRY_RUN) {
    console.log('--- DRY RUN MESSAGE ---\n' + message);
    return;
  }

  if (!WA_APIKEY) {
    console.error('Missing CALLMEBOT_APIKEY secret. Set it in GitHub repository secrets to send WhatsApp alerts.');
    process.exitCode = 1;
    return;
  }

  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(WA_PHONE)}&apikey=${encodeURIComponent(WA_APIKEY)}&text=${encodeURIComponent(message)}`;
  const waRes = await fetch(url);
  const waBody = await waRes.text();
  if (!waRes.ok) {
    throw new Error(`CallMeBot failed: HTTP ${waRes.status} — ${waBody}`);
  }
  console.log('WhatsApp alert sent via CallMeBot:', waBody.slice(0, 200));

  // Keep only currently active expired keys + newly notified keys so edited/deleted items reset cleanly
  const updatedNotified = Array.from(activeExpiredKeys);
  await saveDoc('wa_alerts', {
    notified: updatedNotified,
    lastSentAt: new Date().toISOString(),
  });
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
