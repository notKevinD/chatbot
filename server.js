require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');

const app  = express();
const PORT = process.env.PORT || 3001;

// ─── CORS ─────────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:8080')
  .split(',').map(o => o.trim());

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['GET','POST','PATCH','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization','x-client-id'],
  credentials: true,
}));

app.use(express.json({ limit: '1mb' }));

// ─── CLIENT ID ────────────────────────────────────────────────────────────────
app.use((req, _res, next) => {
  req.clientId = req.headers['x-client-id'] || 'anonymous';
  next();
});

// ─── POSTGRESQL ───────────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true'
    ? { rejectUnauthorized: false }
    : false,
});

pool.connect()
  .then(() => console.log('✅  PostgreSQL connected'))
  .catch(err => { console.error('❌  PostgreSQL error:', err.message); process.exit(1); });

// ─── RATE LIMITER ────────────────────────────────────────────────────────────
const rateMap = new Map();
function rateLimit(ip, max = 15, windowMs = 60_000) {
  const now  = Date.now();
  const data = rateMap.get(ip) || { count: 0, start: now };
  if (now - data.start > windowMs) { data.count = 0; data.start = now; }
  data.count++;
  rateMap.set(ip, data);
  return data.count <= max;
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'postgresql' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/sessions — semua sesi milik clientId ini
app.get('/api/sessions', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT session_id, client_id, title, created_at, updated_at,
              (SELECT row_to_json(r) FROM ratings r WHERE r.session_id = s.session_id) as rating
       FROM sessions s
       WHERE client_id = $1
       ORDER BY updated_at DESC`,
      [req.clientId]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/sessions/:sessionId — satu sesi + semua pesan
app.get('/api/sessions/:sessionId', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.session_id, s.client_id, s.title, s.created_at, s.updated_at,
              (SELECT row_to_json(r) FROM ratings r WHERE r.session_id = s.session_id) as rating,
              COALESCE(
                json_agg(
                  json_build_object('role', m.role, 'content', m.content, 'createdAt', m.created_at)
                  ORDER BY m.created_at
                ) FILTER (WHERE m.id IS NOT NULL),
                '[]'
              ) as messages
       FROM sessions s
       LEFT JOIN messages m ON m.session_id = s.session_id
       WHERE s.session_id = $1 AND s.client_id = $2
       GROUP BY s.session_id, s.client_id, s.title, s.created_at, s.updated_at`,
      [req.params.sessionId, req.clientId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Session tidak ditemukan' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/sessions — buat sesi baru
app.post('/api/sessions', async (req, res) => {
  try {
    const { sessionId, title } = req.body;
    if (!sessionId) return res.status(400).json({ error: 'sessionId wajib diisi' });

    const { rows } = await pool.query(
      `INSERT INTO sessions (session_id, client_id, title)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO NOTHING
       RETURNING *`,
      [sessionId, req.clientId, title || 'Percakapan Baru']
    );
    res.status(201).json(rows[0] || { sessionId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/sessions/:sessionId/title
app.patch('/api/sessions/:sessionId/title', async (req, res) => {
  try {
    const { title } = req.body;
    if (!title) return res.status(400).json({ error: 'title wajib diisi' });

    const { rows } = await pool.query(
      `UPDATE sessions SET title = $1, updated_at = NOW()
       WHERE session_id = $2 AND client_id = $3
       RETURNING title`,
      [title, req.params.sessionId, req.clientId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Session tidak ditemukan' });
    res.json({ ok: true, title: rows[0].title });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/sessions/:sessionId/messages — tambah pesan
app.post('/api/sessions/:sessionId/messages', async (req, res) => {
  try {
    const incoming = Array.isArray(req.body.messages)
      ? req.body.messages
      : [{ role: req.body.role, content: req.body.content }];

    if (!incoming.length) return res.status(400).json({ error: 'Tidak ada pesan' });

    for (const m of incoming) {
      if (!m.role || !m.content)
        return res.status(400).json({ error: 'Setiap pesan harus punya role & content' });
      await pool.query(
        `INSERT INTO messages (session_id, role, content) VALUES ($1, $2, $3)`,
        [req.params.sessionId, m.role, m.content]
      );
    }

    // Update updated_at di sessions
    await pool.query(
      `UPDATE sessions SET updated_at = NOW() WHERE session_id = $1`,
      [req.params.sessionId]
    );

    res.json({ ok: true, count: incoming.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/sessions/:sessionId/rating — simpan rating langsung ke PostgreSQL
app.patch('/api/sessions/:sessionId/rating', async (req, res) => {
  try {
    const { sentiment, score, note } = req.body;

    if (sentiment && !['like','dislike'].includes(sentiment))
      return res.status(400).json({ error: 'sentiment harus "like" atau "dislike"' });
    if (score !== undefined && (score < 1 || score > 5))
      return res.status(400).json({ error: 'score harus antara 1–5' });

    // Upsert rating
    const { rows } = await pool.query(
      `INSERT INTO ratings (session_id, sentiment, score, note)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id)
       DO UPDATE SET sentiment = $2, score = $3, note = $4, rated_at = NOW()
       RETURNING *`,
      [req.params.sessionId, sentiment || null, score || null, note || '']
    );

    // Update updated_at di sessions
    await pool.query(
      `UPDATE sessions SET updated_at = NOW() WHERE session_id = $1`,
      [req.params.sessionId]
    );

    res.json({ ok: true, rating: rows[0] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/sessions/:sessionId
app.delete('/api/sessions/:sessionId', async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM sessions WHERE session_id = $1 AND client_id = $2`,
      [req.params.sessionId, req.clientId]
    );
    if (!rowCount) return res.status(404).json({ error: 'Session tidak ditemukan' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});



// POST /api/chat — proxy ke n8n (webhook tersembunyi) + rate limiting
app.post('/api/chat', async (req, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';

  if (!rateLimit(ip)) {
    return res.status(429).json({ error: 'Terlalu banyak pesan. Tunggu sebentar.' });
  }

  const { sessionId, message, history } = req.body;

  if (!message || typeof message !== 'string')
    return res.status(400).json({ error: 'message wajib diisi' });
  if (message.length > 2000)
    return res.status(400).json({ error: 'Pesan terlalu panjang (max 2000 karakter)' });

  try {
    const n8nRes = await fetch(process.env.N8N_WEBHOOK_URL, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ sessionId, message, history: history || [] }),
    });

    if (!n8nRes.ok) throw new Error(`n8n HTTP ${n8nRes.status}`);
    const data = await n8nRes.json();
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'AI tidak tersedia saat ini: ' + e.message });
  }
});

// ─── DOCUMENTS (RAG) ──────────────────────────────────────────────────────────

// GET /api/documents/stats
app.get('/api/documents/stats', async (_req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)::int                                          AS total,
        COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int    AS embedded,
        COUNT(DISTINCT metadata->>'source')::int              AS sources
      FROM documents
    `);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/documents?page=1&limit=15&search=
app.get('/api/documents', async (req, res) => {
  try {
    const page   = Math.max(1, parseInt(req.query.page)  || 1);
    const limit  = Math.min(100, parseInt(req.query.limit) || 15);
    const offset = (page - 1) * limit;
    const search = req.query.search || '';

    let rowsQuery, params;

    if (search) {
      rowsQuery = `
        SELECT id, text, metadata, (embedding IS NOT NULL) AS has_embedding, created_at
        FROM documents
        WHERE text ILIKE $1
        ORDER BY created_at DESC
        LIMIT $2 OFFSET $3
      `;
      params = [`%${search}%`, limit, offset];
    } else {
      rowsQuery = `
        SELECT id, text, metadata, (embedding IS NOT NULL) AS has_embedding, created_at
        FROM documents
        ORDER BY created_at DESC
        LIMIT $1 OFFSET $2
      `;
      params = [limit, offset];
    }

    const { rows } = await pool.query(rowsQuery, params);

    const countRes = await pool.query(
      search
        ? `SELECT COUNT(*)::int AS total FROM documents WHERE text ILIKE $1`
        : `SELECT COUNT(*)::int AS total FROM documents`,
      search ? [`%${search}%`] : []
    );

    res.json({ rows, total: countRes.rows[0].total, page, limit });

  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/documents/:id
app.get('/api/documents/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, text, metadata, (embedding IS NOT NULL) AS has_embedding, created_at
       FROM documents WHERE id = $1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Dokumen tidak ditemukan' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/documents — tambah chunk baru
app.post('/api/documents', async (req, res) => {
  try {
    const { text, metadata } = req.body;
    if (!text) return res.status(400).json({ error: 'text wajib diisi' });

    const { rows } = await pool.query(
      `INSERT INTO documents (text, metadata) VALUES ($1, $2) RETURNING id, text, metadata, created_at`,
      [text, JSON.stringify(metadata || {})]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/documents/:id — update chunk
app.patch('/api/documents/:id', async (req, res) => {
  try {
    const { text, metadata } = req.body;
    if (!text) return res.status(400).json({ error: 'text wajib diisi' });

    // Reset embedding karena konten berubah
    const { rows } = await pool.query(
      `UPDATE documents SET text = $1, metadata = $2, embedding = NULL
       WHERE id = $3 RETURNING id, text, metadata, created_at`,
      [text, JSON.stringify(metadata || {}), req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Dokumen tidak ditemukan' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/documents/:id
app.delete('/api/documents/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM documents WHERE id = $1`, [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Dokumen tidak ditemukan' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/documents/bulk-delete
app.post('/api/documents/bulk-delete', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids wajib diisi' });
    const { rowCount } = await pool.query(`DELETE FROM documents WHERE id = ANY($1)`, [ids]);
    res.json({ ok: true, deleted: rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/documents/scrape — scrape URL & simpan sebagai chunks
app.post('/api/documents/scrape', async (req, res) => {
  try {
    const { url, chunkSize = 500, chunkOverlap = 50 } = req.body;
    if (!url) return res.status(400).json({ error: 'url wajib diisi' });

    // Fetch halaman
    const https    = require('https');
    const http     = require('http');
    const protocol = url.startsWith('https') ? https : http;

    const html = await new Promise((resolve, reject) => {
      protocol.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
        let data = '';
        r.on('data', d => data += d);
        r.on('end', () => resolve(data));
      }).on('error', reject);
    });

    // Strip HTML tags → ambil teks bersih
    const text = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!text) return res.status(400).json({ error: 'Tidak ada teks yang bisa di-scrape' });

    // Pecah jadi chunks
    const chunks = [];
    let i = 0;
    while (i < text.length) {
      chunks.push(text.slice(i, i + chunkSize));
      i += chunkSize - chunkOverlap;
    }

    // Simpan semua chunks ke DB
    let count = 0;
    for (const chunk of chunks) {
      if (chunk.trim().length < 30) continue; // skip chunk terlalu pendek
      await pool.query(
        `INSERT INTO documents (text, metadata) VALUES ($1, $2)`,
        [chunk.trim(), JSON.stringify({ source: url, scraped_at: new Date().toISOString() })]
      );
      count++;
    }

    res.json({ ok: true, count, url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.use((_req, res) => res.status(404).json({ error: 'Route tidak ditemukan' }));
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

app.listen(PORT, () => {
  console.log(`\n🚀  API berjalan di http://localhost:${PORT}`);
  console.log(`📦  Database: PostgreSQL\n`);
});
