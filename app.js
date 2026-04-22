const { createApp, ref, computed, nextTick, onMounted } = Vue;

// ── CLIENT ID ────────────────────────────────────────────────────────────────
const CLIENT_ID = (() => {
  let id = localStorage.getItem('nexuschat_client_id');
  if (!id) {
    id = 'client_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
    localStorage.setItem('nexuschat_client_id', id);
  }
  return id;
})();

// ── API BASE ─────────────────────────────────────────────────────────────────
const API_BASE = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  ? 'http://localhost:3001/api' : '/api';

async function api(path, opts = {}) {
  const res = await fetch(API_BASE + path, {
    headers: { 'Content-Type': 'application/json', 'x-client-id': CLIENT_ID },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ── UTILS ────────────────────────────────────────────────────────────────────
const formatDate = d => d ? new Date(d).toLocaleDateString('id-ID', { day:'2-digit', month:'short' }) : '-';
const formatTime = d => d ? new Date(d).toLocaleTimeString('id-ID', { hour:'2-digit', minute:'2-digit' }) : '';
const escHtml = s => String(s||'')
  .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;').replace(/\n/g,'<br>');

// ── APP ───────────────────────────────────────────────────────────────────────
createApp({
  setup() {
    // State
    const sessions         = ref([]);
    const currentSessionId = ref(null);
    const messages         = ref([]);
    const loading          = ref(false);
    const inputText        = ref('');
    const sidebarOpen      = ref(false);
    const dbStatus         = ref('');
    const dbStatusText     = ref('Menghubungkan…');
    const ratingModal      = ref(false);
    const ratingDraft      = ref({ sentiment: null, score: null, note: '' });
    const toastMsg         = ref('');
    const toastType        = ref('ok');
    const messagesEl       = ref(null);
    const inputEl          = ref(null);

    // Computed
    const currentTitle = computed(() => {
      if (!currentSessionId.value) return 'NexusChat';
      return sessions.value.find(s => s.sessionId === currentSessionId.value)?.title || 'NexusChat';
    });
    const currentSub = computed(() =>
      currentSessionId.value ? 'sessionId: ' + currentSessionId.value : 'Pilih atau mulai percakapan baru'
    );

    // Toast
    let toastTimer;
    function toast(msg, type = 'ok') {
      toastMsg.value = msg; toastType.value = type;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastMsg.value = '', 3000);
    }

    // Health check
    async function checkHealth() {
      try {
        const h = await api('/health');
        dbStatus.value    = h.ok ? 'ok' : 'error';
        dbStatusText.value = h.ok
          ? 'Terhubung ke ' + (h.db === 'postgresql' ? 'PostgreSQL' : 'Database')
          : 'Database tidak siap';
      } catch {
        dbStatus.value     = 'error';
        dbStatusText.value = 'Backend offline';
      }
    }

    // Sessions
    async function loadSessions() {
      try { sessions.value = await api('/sessions'); }
      catch (e) { toast('Gagal memuat riwayat: ' + e.message, 'err'); }
    }

    async function createSession() {
      const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      try {
        await api('/sessions', { method: 'POST', body: { sessionId, title: 'Percakapan Baru' } });
        await loadSessions();
        await openSession(sessionId);
        if (window.innerWidth < 768) sidebarOpen.value = false;
      } catch (e) { toast('Gagal membuat sesi: ' + e.message, 'err'); }
    }

    async function openSession(sid) {
      try {
        const s = await api(`/sessions/${sid}`);
        currentSessionId.value = sid;
        messages.value = s.messages || [];
        if (window.innerWidth < 768) sidebarOpen.value = false;
        await nextTick();
        scrollToBottom();
      } catch (e) { toast('Gagal memuat sesi: ' + e.message, 'err'); }
    }

    async function deleteSession(sid) {
      if (!confirm('Hapus percakapan ini?')) return;
      try {
        await api(`/sessions/${sid}`, { method: 'DELETE' });
        if (currentSessionId.value === sid) {
          currentSessionId.value = null;
          messages.value = [];
        }
        await loadSessions();
        toast('Percakapan dihapus', 'ok');
      } catch (e) { toast('Gagal hapus: ' + e.message, 'err'); }
    }

    // Send message
    async function sendMessage() {
      const text = inputText.value.trim();
      if (!text || loading.value) return;
      if (!currentSessionId.value) await createSession();

      messages.value.push({ role: 'user', content: text, createdAt: new Date().toISOString() });
      inputText.value = '';
      if (inputEl.value) { inputEl.value.style.height = 'auto'; }
      loading.value = true;
      await nextTick(); scrollToBottom();

      // Simpan pesan user
      api(`/sessions/${currentSessionId.value}/messages`, { method:'POST', body:{ role:'user', content:text } }).catch(()=>{});

      // Update judul jika masih default
      const cur = sessions.value.find(s => s.sessionId === currentSessionId.value);
      if (cur?.title === 'Percakapan Baru') {
        const title = text.slice(0, 60);
        api(`/sessions/${currentSessionId.value}/title`, { method:'PATCH', body:{ title } })
          .then(() => { cur.title = title; }).catch(()=>{});
      }

      try {
        // Kirim ke backend — webhook n8n tersembunyi
        const data = await api('/chat', {
          method: 'POST',
          body: { sessionId: currentSessionId.value, message: text, history: messages.value.slice(0,-1).slice(-20) },
        });
        const botText = data.response || data.text || data.message || '(tidak ada respons)';
        messages.value.push({ role: 'assistant', content: botText, createdAt: new Date().toISOString() });
        api(`/sessions/${currentSessionId.value}/messages`, { method:'POST', body:{ role:'assistant', content:botText } }).catch(()=>{});
      } catch (e) {
        messages.value.push({ role:'assistant', content:'Maaf, terjadi kesalahan: ' + e.message, createdAt: new Date().toISOString() });
        toast(e.message, 'err');
      } finally {
        loading.value = false;
        await nextTick(); scrollToBottom();
      }
    }

    // Rating
    function openRatingModal() {
      if (!currentSessionId.value) return;
      const existing = sessions.value.find(s => s.sessionId === currentSessionId.value)?.rating;
      ratingDraft.value = { sentiment: existing?.sentiment ?? null, score: existing?.score ?? null, note: existing?.note ?? '' };
      ratingModal.value = true;
    }

    function toggleSentiment(val) {
      ratingDraft.value.sentiment = ratingDraft.value.sentiment === val ? null : val;
    }

    function toggleScore(n) {
      ratingDraft.value.score = ratingDraft.value.score === n ? null : n;
    }

    async function saveRating() {
      try {
        const result = await api(`/sessions/${currentSessionId.value}/rating`, {
          method: 'PATCH', body: ratingDraft.value,
        });
        const sess = sessions.value.find(s => s.sessionId === currentSessionId.value);
        if (sess) sess.rating = result.rating;
        ratingModal.value = false;
        toast('Rating tersimpan ✓', 'ok');
      } catch (e) { toast('Gagal simpan rating: ' + e.message, 'err'); }
    }

    // Helpers
    function scrollToBottom() {
      if (messagesEl.value) messagesEl.value.scrollTop = messagesEl.value.scrollHeight;
    }

    function autoResize(e) {
      e.target.style.height = 'auto';
      e.target.style.height = Math.min(e.target.scrollHeight, 140) + 'px';
    }

    // Init
    onMounted(async () => {
      await checkHealth();
      await loadSessions();
      if (sessions.value.length) await openSession(sessions.value[0].sessionId);
      setInterval(checkHealth, 30_000);
    });

    return {
      sessions, currentSessionId, messages, loading,
      inputText, sidebarOpen, dbStatus, dbStatusText,
      ratingModal, ratingDraft, toastMsg, toastType,
      messagesEl, inputEl, currentTitle, currentSub,
      createSession, openSession, deleteSession, sendMessage,
      openRatingModal, toggleSentiment, toggleScore, saveRating,
      autoResize, formatDate, formatTime, escHtml,
    };
  }
}).mount('#app');
