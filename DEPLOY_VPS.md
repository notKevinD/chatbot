# 🚀 Deploy NexusChat ke VPS Ubuntu (Fresh)

Jalankan semua perintah ini via SSH ke VPS Anda.

---

## LANGKAH 1 — Update sistem & install dependencies

```bash
sudo apt update && sudo apt upgrade -y

# Install Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# Install Nginx & PM2 & git
sudo apt install -y nginx git
sudo npm install -g pm2

# Cek versi
node -v   # harus v20.x.x
npm -v
nginx -v
pm2 -v
```

---

## LANGKAH 2 — Buat struktur folder

```bash
sudo mkdir -p /var/www/nexuschat/frontend
sudo mkdir -p /var/www/nexuschat/backend
sudo chown -R $USER:$USER /var/www/nexuschat
```

---

## LANGKAH 3 — Upload file dari komputer Anda ke VPS

Jalankan perintah ini di **komputer lokal Anda** (bukan di VPS):

```bash
# Ganti YOUR_VPS_IP dengan IP VPS Anda
scp server.js          root@YOUR_VPS_IP:/var/www/nexuschat/backend/
scp backend-package.json root@YOUR_VPS_IP:/var/www/nexuschat/backend/package.json
scp "backend-.env"     root@YOUR_VPS_IP:/var/www/nexuschat/backend/.env
scp index.html         root@YOUR_VPS_IP:/var/www/nexuschat/frontend/
```

---

## LANGKAH 4 — Setup & jalankan backend

```bash
cd /var/www/nexuschat/backend

# Install dependencies
npm install

# Test dulu (pastikan muncul "MongoDB connected")
node server.js
# Tekan Ctrl+C setelah yakin koneksi berhasil

# Jalankan permanen dengan PM2
pm2 start server.js --name nexuschat-api

# Simpan agar auto-start saat VPS reboot
pm2 save
pm2 startup   # jalankan perintah yang muncul di layar
```

Cek status:
```bash
pm2 status
pm2 logs nexuschat-api
```

---

## LANGKAH 5 — Konfigurasi Nginx

```bash
sudo nano /etc/nginx/sites-available/nexuschat
```

Paste konfigurasi berikut (ganti `YOUR_VPS_IP` dengan IP VPS Anda, atau domain jika punya):

```nginx
server {
    listen 80;
    server_name YOUR_VPS_IP;

    # Frontend — serve file HTML statis
    root /var/www/nexuschat/frontend;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # Backend API — proxy ke Node.js port 3001
    location /api/ {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Connection '';
        proxy_cache_bypass $http_upgrade;
    }
}
```

Aktifkan konfigurasi:
```bash
sudo ln -s /etc/nginx/sites-available/nexuschat /etc/nginx/sites-enabled/
sudo nginx -t        # harus muncul "syntax is ok"
sudo systemctl restart nginx
sudo systemctl enable nginx
```

---

## LANGKAH 6 — Update CONFIG di frontend

Karena frontend dan backend sekarang satu server, edit `index.html`:

```bash
nano /var/www/nexuschat/frontend/index.html
```

Cari bagian `CONFIG` lalu ubah:

```js
const CONFIG = {
  apiBase:    '/api',                               // ← pakai path relatif via Nginx
  n8nWebhook: 'https://your-n8n.com/webhook/chat', // ← URL n8n Anda
};
```

---

## LANGKAH 7 — Update CORS di backend

Karena frontend sekarang diakses via IP/domain (bukan localhost), update `.env`:

```bash
nano /var/www/nexuschat/backend/.env
```

Ubah baris `ALLOWED_ORIGINS`:
```
# Ganti YOUR_VPS_IP dengan IP atau domain VPS Anda
ALLOWED_ORIGINS=http://YOUR_VPS_IP
```

Restart backend setelah edit:
```bash
pm2 restart nexuschat-api
```

---

## LANGKAH 8 — Buka firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status
```

---

## ✅ Cek hasil akhir

Buka browser: `http://YOUR_VPS_IP`

Cek backend hidup:
```bash
curl http://YOUR_VPS_IP/api/health
# harus balas: {"ok":true,"mongo":true}
```

---

## BONUS — Pasang domain + HTTPS (opsional)

Jika Anda punya domain yang sudah diarahkan ke VPS:

```bash
sudo apt install -y certbot python3-certbot-nginx

# Ganti yourdomain.com dengan domain Anda
sudo certbot --nginx -d yourdomain.com

# Auto-renew sudah otomatis, tapi bisa test dengan:
sudo certbot renew --dry-run
```

Setelah itu update `ALLOWED_ORIGINS` di `.env`:
```
ALLOWED_ORIGINS=https://yourdomain.com
```

Dan update `CONFIG` di `index.html`:
```js
apiBase: '/api',  // tetap sama, tidak perlu berubah
```

---

## Perintah berguna sehari-hari

```bash
pm2 status                    # cek status semua proses
pm2 logs nexuschat-api        # lihat log real-time
pm2 restart nexuschat-api     # restart backend
pm2 stop nexuschat-api        # stop backend

sudo systemctl status nginx   # cek nginx
sudo systemctl restart nginx  # restart nginx

sudo tail -f /var/log/nginx/error.log   # log error nginx
```

---

## Troubleshooting

| Masalah | Solusi |
|---------|--------|
| Site tidak bisa dibuka | Cek `sudo ufw status` dan `pm2 status` |
| `/api/health` error 502 | Backend mati, jalankan `pm2 restart nexuschat-api` |
| MongoDB tidak konek | Cek IP Whitelist di MongoDB Atlas (tambah IP VPS) |
| CORS error di browser | Pastikan `ALLOWED_ORIGINS` di `.env` sesuai URL yang diakses |
| PM2 tidak auto-start | Jalankan ulang `pm2 startup` dan ikuti instruksinya |
