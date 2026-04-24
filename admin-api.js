require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');

const app  = express();
const PORT = process.env.PORT || 3002;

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

// POST /api/documents/sync-sheets — trigger n8n untuk batch embed Sheets
app.post('/api/documents/sync-sheets', async (req, res) => {
  try {
    const n8nRes = await fetch(process.env.N8N_WEBHOOK_SHEETS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sync-sheets', timestamp: new Date().toISOString() }),
    });

    if (!n8nRes.ok) {
      throw new Error(`n8n HTTP ${n8nRes.status} ${n8nRes.statusText}`);
    }

    const data = await n8nRes.json();
    res.json({ ok: true, message: 'Sync Sheets dimulai', data });
  } catch (e) {
    res.status(502).json({ error: 'Sync Sheets gagal: ' + e.message });
  }
});

app.use((_req, res) => res.status(404).json({ error: 'Route tidak ditemukan' }));
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

app.listen(PORT, () => {
  console.log(`\n🚀  Admin API berjalan di http://localhost:${PORT}`);
  console.log(`📦  Database: PostgreSQL\n`);
});
