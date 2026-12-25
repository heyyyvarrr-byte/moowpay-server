'use strict';

/*
 * MOOWPAY Gateway — backend tipis untuk halaman demo deposit/penarikan.
 * Jalankan: node moowpay-server.js
 * Kunci API TIDAK ditulis di halaman HTML; dibaca dari environment/.env server.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.MOOWPAY_API_KEY || '').trim();
const BASE_URL = (process.env.MOOWPAY_BASE_URL || 'https://api.moowpay.web.id').replace(/\/+$/, '');
const DEFAULT_PLATFORM = (process.env.MOOWPAY_PLATFORM || 'qris').toLowerCase();
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || API_KEY).trim();
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const HTML_FILE = path.join(__dirname, 'demo-markets4you-deposit-penarikan.html');

// Idempotensi sederhana untuk demo. Produksi: ganti dengan database (unique transaction_id).
const processedHooks = new Map();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Signature,X-Timestamp'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Body terlalu besar'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('JSON body tidak valid')); }
    });
    req.on('error', reject);
  });
}

async function moowFetch(endpoint, body) {
  if (!API_KEY) throw new Error('MOOWPAY_API_KEY belum diisi di environment server.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let data;
  try {
    const res = await fetch(BASE_URL + '/api' + endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      throw new Error(data.message || `MOOWPAY HTTP ${res.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
  return data;
}

function verifySignature(dataObj, signatureHex) {
  if (!WEBHOOK_SECRET || !dataObj || !signatureHex) return false;
  const expected = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(JSON.stringify(dataObj))
    .digest('hex');
  const a = Buffer.from(String(signatureHex).trim().toLowerCase());
  const b = Buffer.from(expected.toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Signature,X-Timestamp'
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, provider: 'moowpay', configured: Boolean(API_KEY) });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(HTML_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN
      });
      return res.end(html);
    }

    if (req.method === 'POST' && url.pathname === '/api/checkout') {
      const body = await readBody(req);
      const amount = parseInt(body.amount, 10);
      const platform = ['qris', 'gopay', 'shopee'].includes(String(body.platform || '').toLowerCase())
        ? String(body.platform).toLowerCase()
        : DEFAULT_PLATFORM;
      if (!Number.isInteger(amount) || amount <= 0) {
        return sendJson(res, 400, { success: false, message: 'amount harus bilangan rupiah positif.' });
      }
      const result = await moowFetch('/create-qris', { amount, platform });
      return sendJson(res, 200, { success: true, data: result.data || result });
    }

    if (req.method === 'POST' && url.pathname === '/api/payment-status') {
      const body = await readBody(req);
      if (!body.transaction_id) return sendJson(res, 400, { success: false, message: 'transaction_id wajib diisi.' });
      const result = await moowFetch('/status', { transaction_id: String(body.transaction_id) });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/cancel') {
      const body = await readBody(req);
      if (!body.transaction_id) return sendJson(res, 400, { success: false, message: 'transaction_id wajib diisi.' });
      const result = await moowFetch('/cancel-qris', { transaction_id: String(body.transaction_id) });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/balance') {
      const result = await moowFetch('/balance', {});
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/webhooks/moowpay') {
      const body = await readBody(req);
      const data = body.data || {};
      const signature = req.headers['x-signature'] || '';
      const ts = Number(req.headers['x-timestamp'] || 0);

      if (ts && Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
        return sendJson(res, 401, { success: false, message: 'Stempel waktu webhook kedaluwarsa.' });
      }
      if (!verifySignature(data, signature)) {
        return sendJson(res, 401, { success: false, message: 'Signature webhook tidak valid.' });
      }
      if (data.status !== 'sukses') return sendJson(res, 200, { received: true, processed: false });

      const id = String(data.transaction_id || '');
      const duplicate = processedHooks.has(id);
      if (!duplicate) {
        processedHooks.set(id, { at: Date.now(), status: data.status, total: data.total });
        // Produksi: simpan ke database, ubah order menjadi lunas, lalu kirim notifikasi asinkron.
      }
      return sendJson(res, 200, { received: true, processed: !duplicate, duplicate });
    }

    return sendJson(res, 404, { success: false, message: 'Endpoint tidak ditemukan.' });
  } catch (err) {
    return sendJson(res, 502, { success: false, message: err.message || 'Kesalahan server internal.' });
  }
});

server.listen(PORT, () => {
  console.log(`MOOWPAY demo server berjalan di http://localhost:${PORT}`);
  console.log(API_KEY ? 'MOOWPAY_API_KEY terbaca dari environment.' : 'PERINGATAN: MOOWPAY_API_KEY belum diisi; mode tidak dapat membuat charge produksi.');
});
