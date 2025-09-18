const express = require('express');
const axios = require('axios');
const bodyParser = require('body-parser');
const fs = require('fs');
require('dotenv').config();

const app = express();
app.use(bodyParser.json());

const VERIFY_TOKEN = process.env.WH_VERIFY_TOKEN || 'mavro_verify_123';
const ACCESS_TOKEN = process.env.WH_ACCESS_TOKEN;
const PHONE_NUMBER_ID = process.env.WH_PHONE_NUMBER_ID; // e.g. 827945037060030
const OPAL_URL = process.env.OPAL_URL || ''; // optional - if you have Opal endpoint

// load catalog (fallback if Opal endpoint not provided)
let catalog = [];
function loadCatalog() {
  try {
    const raw = fs.readFileSync('./catalog.json', 'utf8');
    catalog = JSON.parse(raw);
    console.log('Catalog loaded,', catalog.length, 'items');
  } catch (e) {
    catalog = [];
    console.warn('No catalog.json found or invalid JSON.');
  }
}
loadCatalog();

// tokenization + simple similarity (Jaccard)
function tokenize(s) {
  if (!s) return [];
  return s
    .toLowerCase()
    .replace(/[^\w\u0600-\u06FF\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}
function jaccard(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  const inter = new Set([...a].filter(x => b.has(x)));
  const union = new Set([...a, ...b]);
  if (union.size === 0) return 0;
  return inter.size / union.size;
}

function findExactOrBest(query) {
  const q = query.toLowerCase().trim();
  // 1) exact substring match by name or id
  for (const p of catalog) {
    if (p.id && q.includes(p.id.toLowerCase())) return { type: 'exact', product: p };
    if (p.name && p.name.toLowerCase().includes(q)) return { type: 'exact', product: p };
  }
  // 2) similarity scoring
  const qTokens = tokenize(query);
  const scored = catalog.map(p => {
    const text = `${p.name || ''} ${p.description || ''}`.trim();
    return { product: p, score: jaccard(qTokens, tokenize(text)) };
  }).sort((a,b) => b.score - a.score);
  return { type: 'candidates', products: scored };
}

async function generateReplyUsingOpal(from, message) {
  if (!OPAL_URL) throw new Error('No OPAL_URL set');
  try {
    const resp = await axios.post(OPAL_URL, { from, message }, { timeout: 8000 });
    // expect { reply: "..." } or plain text
    if (resp.data) {
      if (typeof resp.data === 'string') return resp.data;
      if (resp.data.reply) return resp.data.reply;
      if (resp.data.output) return resp.data.output;
      return JSON.stringify(resp.data);
    }
    return null;
  } catch (e) {
    console.error('OPAL call failed:', e.message);
    return null;
  }
}

function buildLocalReply(message) {
  const res = findExactOrBest(message);
  if (res.type === 'exact') {
    const p = res.product;
    const sizes = Array.isArray(p.sizes) ? p.sizes.join(', ') : (p.sizes || '');
    return `${p.name} سعره ${p.price} جنيه\nالمقاسات: ${sizes}\nلو حابب تطلب اكتب: اطلب ${p.id}`;
  } else {
    const top = res.products.slice(0,3).filter(x => x.score > 0);
    if (top.length > 0) {
      const list = top.map(t => `${t.product.name} (${t.product.price} جنيه)`).join('، ');
      return `أهلاً بك! لا أرى «${message}» ضمن منتجاتنا حالياً. هل تقصد أحد المنتجات التالية: ${list}؟`;
    } else {
      return `ممكن توضّح أكتر طلبك؟ أو اكتب "المنتجات" لعرض الكاتالوج.`;
    }
  }
}

async function sendWhatsAppMessage(to, text) {
  if (!ACCESS_TOKEN || !PHONE_NUMBER_ID) {
    console.error('Missing ACCESS_TOKEN or PHONE_NUMBER_ID');
    return;
  }
  const url = `https://graph.facebook.com/v16.0/${PHONE_NUMBER_ID}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    to,
    text: { body: text }
  };
  await axios.post(url, payload, {
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    }
  });
}

// webhook verification (Meta)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// receive messages
app.post('/webhook', async (req, res) => {
  res.sendStatus(200); // quick response to Meta
  try {
    const body = req.body;
    if (!body.object) return;
    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value || {};
        const messages = value.messages || [];
        for (const message of messages) {
          const from = message.from; // sender phone
          const text = message.text?.body || message?.interactive?.list_reply?.title || '';
          console.log('Incoming:', from, text);

          // Decide reply: call Opal (if configured) else local catalog
          let reply = null;
          if (OPAL_URL) {
            reply = await generateReplyUsingOpal(from, text);
          }
          if (!reply) {
            // special commands
            if (/^(المنتجات|كتالوج|menu)$/i.test(text)) {
              const list = catalog.map(p => `${p.name} - ${p.price}ج`).join('\n');
              reply = `قائمة منتجاتنا:\n${list}`;
            } else {
              reply = buildLocalReply(text);
            }
          }

          // send back
          try {
            await sendWhatsAppMessage(from, reply);
            console.log('Replied to', from);
          } catch (e) {
            console.error('Send message error:', e.response?.data || e.message);
          }
        }
      }
    }
  } catch (e) {
    console.error('Webhook processing error:', e.message);
  }
});

// health & reload catalog
app.get('/health', (req, res) => res.send('ok'));
app.post('/reload-catalog', (req, res) => {
  loadCatalog();
  res.send({ ok: true, count: catalog.length });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
