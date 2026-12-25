const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason
} = require("@whiskeysockets/baileys");
const { MongoClient } = require("mongodb");
const pino = require("pino");
const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());
const port = process.env.PORT || 10000;

let sock = null;
let aktifCollection = null;
let baglantiDurumu = "BEKLİYOR"; // BAĞLI, BAĞLANIYOR, KAPALI
let calismaDurumu = "DURDURULDU"; // ÇALIŞIYOR, DURDURULDU
let pairingCodeStr = "";
let mesajDongusu = null;
let mesajSayaci = 0;
let grupListesi = [];

let botAyarlari = {
  etiket: "",
  hiz: 10,
  hedefler: "",
  mesajlar: ""
};

async function oturumuYukle(collection) {
  if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info");
  const kayitlar = await collection.find({}).toArray();
  for (const kayit of kayitlar) {
    if (!kayit._id.endsWith(".tmp")) {
      fs.writeFileSync(path.join("auth_info", kayit._id), kayit.data);
    }
  }
}

async function oturumuKaydet(collection) {
  if (!fs.existsSync("auth_info") || !collection) return;
  const dosyalar = fs.readdirSync("auth_info");
  for (const dosya of dosyalar) {
    if (dosya.endsWith(".tmp")) continue;
    const dosyaYolu = path.join("auth_info", dosya);
    try {
      if (fs.existsSync(dosyaYolu)) {
        const icerik = fs.readFileSync(dosyaYolu, "utf8");
        await collection.updateOne(
          { _id: dosya },
          { $set: { data: icerik } },
          { upsert: true }
        );
      }
    } catch (err) {}
  }
}

async function botuBaslat() {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI eksik!");
    return;
  }

  baglantiDurumu = "BAĞLANIYOR";
  const client = new MongoClient(process.env.MONGO_URI);
  await client.connect();
  const collection = client.db("whatsapp_bot").collection("session");
  aktifCollection = collection;

  await oturumuYukle(collection);

  const { state, saveCreds } = await useMultiFileAuthState("auth_info");
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu("Chrome"),
    syncFullHistory: false
  });

  sock.ev.on("creds.update", async () => {
    await saveCreds();
    await oturumuKaydet(collection);
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      baglantiDurumu = "BAĞLI";
      pairingCodeStr = "";
      await oturumuKaydet(collection);
      console.log("WhatsApp Bağlandı!");
    }

    if (connection === "close") {
      baglantiDurumu = "KAPALI";
      if (mesajDongusu) clearInterval(mesajDongusu);
      calismaDurumu = "DURDURULDU";

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const tekrarBaglan = statusCode !== DisconnectReason.loggedOut;

      if (!tekrarBaglan || statusCode === 401 || statusCode === 405) {
        fs.rmSync("auth_info", { recursive: true, force: true });
        await collection.deleteMany({});
      }

      await client.close().catch(() => {});
      setTimeout(botuBaslat, 5000);
    }
  });
}

// --- API UÇLARI ---

app.get("/api/durum", (req, res) => {
  res.json({
    baglantiDurumu,
    calismaDurumu,
    pairingCodeStr,
    mesajSayaci,
    grupListesi,
    botAyarlari
  });
});

app.post("/api/kod-al", async (req, res) => {
  try {
    const numara = (req.body.numara || "").replace(/\D/g, "");
    if (!numara || numara.length < 10) {
      return res.status(400).json({ hata: "Geçerli bir numara girin (905xxxxxxxxx)" });
    }
    if (!sock) return res.status(400).json({ hata: "Soket henüz hazır değil, bekleyin." });
    if (sock.authState.creds.registered) {
      return res.status(400).json({ hata: "Zaten bağlı bir oturum var. Önce Sil butonuna basın." });
    }
    const kod = await sock.requestPairingCode(numara);
    pairingCodeStr = kod?.match(/.{1,4}/g)?.join("-") || kod;
    res.json({ kod: pairingCodeStr });
  } catch (err) {
    res.status(500).json({ hata: "Kod alınamadı: " + err.message });
  }
});

app.post("/api/gruplari-cek", async (req, res) => {
  try {
    if (baglantiDurumu !== "BAĞLI" || !sock) {
      return res.status(400).json({ hata: "Önce WhatsApp bağlantısı kurun." });
    }
    const gruplar = await sock.groupFetchAllParticipating();
    grupListesi = Object.values(gruplar).map((g) => ({
      id: g.id,
      ad: g.subject,
      kisiSayisi: g.participants ? g.participants.length : 0
    }));
    res.json({ gruplar: grupListesi });
  } catch (err) {
    res.status(500).json({ hata: "Gruplar çekilemedi: " + err.message });
  }
});

app.post("/api/baslat", (req, res) => {
  if (baglantiDurumu !== "BAĞLI" || !sock) {
    return res.status(400).json({ hata: "WhatsApp bağlı değil!" });
  }

  botAyarlari = {
    etiket: (req.body.etiket || "").trim(),
    hiz: Math.max(3, parseInt(req.body.hiz) || 10),
    hedefler: (req.body.hedefler || "").trim(),
    mesajlar: (req.body.mesajlar || "").trim()
  };

  const hedefListesi = botAyarlari.hedefler
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => (h.includes("@") ? h : `${h.replace(/\D/g, "")}@s.whatsapp.net`));

  const mesajHavuzu = botAyarlari.mesajlar
    .split(/\n|,/)
    .map((m) => m.trim())
    .filter(Boolean);

  if (hedefListesi.length === 0 || mesajHavuzu.length === 0) {
    return res.status(400).json({ hata: "Hedef ve mesaj alanı boş bırakılamaz!" });
  }

  if (mesajDongusu) clearInterval(mesajDongusu);
  calismaDurumu = "ÇALIŞIYOR";

  mesajDongusu = setInterval(async () => {
    try {
      const secilenMesaj = mesajHavuzu[mesajSayaci % mesajHavuzu.length];
      const tamMesaj = botAyarlari.etiket
        ? `${botAyarlari.etiket} ${secilenMesaj}`
        : secilenMesaj;

      for (const hedefJid of hedefListesi) {
        await sock.sendMessage(hedefJid, { text: tamMesaj });
      }
      mesajSayaci++;
    } catch (e) {
      console.error("Gönderim hatası:", e.message);
    }
  }, botAyarlari.hiz * 1000);

  res.json({ durum: "ÇALIŞIYOR" });
});

app.post("/api/durdur", (req, res) => {
  if (mesajDongusu) clearInterval(mesajDongusu);
  calismaDurumu = "DURDURULDU";
  res.json({ durum: "DURDURULDU" });
});

app.post("/api/sil", async (req, res) => {
  try {
    if (mesajDongusu) clearInterval(mesajDongusu);
    calismaDurumu = "DURDURULDU";
    if (sock) {
      try { sock.end(undefined); } catch (e) {}
    }
    fs.rmSync("auth_info", { recursive: true, force: true });
    if (aktifCollection) await aktifCollection.deleteMany({});
    pairingCodeStr = "";
    grupListesi = [];
    mesajSayaci = 0;
    setTimeout(botuBaslat, 2000);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ hata: err.message });
  }
});

// --- ARAYÜZ (HTML / CSS / JS) ---
app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>WhatsApp Kontrol Paneli</title>
  <style>
    * { box-sizing: border-box; font-family: 'Segoe UI', sans-serif; }
    body {
      margin: 0; padding: 16px;
      background: radial-gradient(circle at top, #1f0a14, #0a0608);
      color: #f1f1f1; min-height: 100vh;
    }
    .container {
      max-width: 480px; margin: 0 auto;
      background: rgba(20, 14, 18, 0.92);
      border: 1px solid #3a1c28; border-radius: 16px;
      padding: 18px; box-shadow: 0 0 25px rgba(255, 0, 85, 0.15);
    }
    .header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
    .title { font-size: 20px; font-weight: 800; color: #ff2e63; letter-spacing: 1px; margin-right: auto; }
    .badge {
      padding: 4px 10px; border-radius: 20px; font-size: 11px; font-weight: bold;
      border: 1px solid #444; background: #1a1a1a;
    }
    .badge.green { border-color: #00e676; color: #00e676; background: rgba(0,230,118,0.1); }
    .badge.red { border-color: #ff1744; color: #ff5252; background: rgba(255,23,68,0.1); }
    .btn-row { display: flex; gap: 10px; margin-bottom: 12px; }
    button {
      border: none; border-radius: 10px; padding: 12px 16px;
      font-size: 14px; font-weight: bold; cursor: pointer; transition: 0.2s;
    }
    button:active { transform: scale(0.97); }
    .btn-purple { background: linear-gradient(135deg, #4a148c, #311b92); color: #fff; flex: 1; border: 1px solid #7c4dff; }
    .btn-pink { background: linear-gradient(135deg, #ad1457, #880e4f); color: #fff; flex: 1; border: 1px solid #ff4081; }
    .btn-dark { background: #1e161a; color: #ccc; border: 1px solid #3d2832; }
    .btn-green { background: #1b5e20; color: #fff; width: 100%; border: 1px solid #00e676; margin-top: 8px; }
    label { display: block; font-size: 13px; color: #bbb; margin: 14px 0 6px; }
    input, textarea {
      width: 100%; background: #120c0f; border: 1px solid #3a1c28;
      border-radius: 10px; padding: 12px; color: #fff; font-size: 14px; outline: none;
    }
    input:focus, textarea:focus { border-color: #ff2e63; }
    .kod-kutu {
      margin-top: 10px; padding: 12px; background: #1b2e20; border: 1px dashed #00e676;
      border-radius: 10px; text-align: center; font-size: 22px; font-weight: bold;
      letter-spacing: 3px; color: #00e676; display: none;
    }
    .grup-listesi {
      margin-top: 12px; background: #120c0f; border: 1px solid #2d1620;
      border-radius: 12px; padding: 10px; max-height: 220px; overflow-y: auto; display: none;
    }
    .grup-item {
      display: flex; justify-content: space-between; align-items: center;
      padding: 10px 6px; border-bottom: 1px solid #24121a;
    }
    .grup-item:last-child { border-bottom: none; }
    .grup-ad { font-size: 14px; font-weight: bold; color: #fff; }
    .grup-id { font-size: 11px; color: #888; margin-top: 2px; }
    .btn-ekle {
      background: #2b141e; color: #ff5c8a; border: 1px solid #69233c;
      padding: 6px 12px; border-radius: 8px; font-size: 12px;
    }
    .sayac { text-align: right; font-size: 12px; color: #888; margin-top: 10px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title">WHATSAPP</div>
      <span id="durumCalisma" class="badge red">DURDURULDU</span>
      <span id="durumBaglanti" class="badge red">BAĞLI DEĞİL</span>
    </div>

    <div class="btn-row">
      <button class="btn-purple" onclick="gruplariCek()">📋 Grupları Çek</button>
      <button class="btn-pink" onclick="baslat()">▶ Başlat</button>
    </div>

    <div class="btn-row">
      <button class="btn-dark" onclick="durdur()">⛔ Durdur</button>
      <button class="btn-dark" onclick="sil()">Sil</button>
    </div>

    <label>Kod ile bağlan: 905xxxxxxxxxx</label>
    <input type="text" id="telefonInput" placeholder="905551112233">
    <button class="btn-green" onclick="kodAl()">🔢 Kod Al</button>
    <div id="kodKutusu" class="kod-kutu"></div>

    <div id="grupListesiKutusu" class="grup-listesi"></div>

    <label>Etiket / İsim (opsiyonel)</label>
    <input type="text" id="etiketInput" placeholder="Örn: duyuru">

    <label>Hız / Delay (sn)</label>
    <input type="number" id="hizInput" value="10" min="3">

    <label>Hedef Numaralar / Grup JID'ler (virgül ile ayır: 905551112233, 120363...@g.us)</label>
    <input type="text" id="hedefInput" placeholder="120363...@g.us">

    <label>Mesaj Havuzu (virgül veya satır sonu ile ayır)</label>
    <textarea id="mesajInput" rows="4" placeholder="Mesaj 1&#10;Mesaj 2"></textarea>

    <div class="sayac">Gönderilen Tur: <b id="sayacText">0</b></div>
  </div>

  <script>
    async function durumGuncelle() {
      try {
        const res = await fetch('/api/durum');
        const data = await res.json();

        const bCalisma = document.getElementById('durumCalisma');
        bCalisma.textContent = data.calismaDurumu;
        bCalisma.className = 'badge ' + (data.calismaDurumu === 'ÇALIŞIYOR' ? 'green' : 'red');

        const bBaglanti = document.getElementById('durumBaglanti');
        bBaglanti.textContent = data.baglantiDurumu;
        bBaglanti.className = 'badge ' + (data.baglantiDurumu === 'BAĞLI' ? 'green' : 'red');

        document.getElementById('sayacText').textContent = data.mesajSayaci;

        const kodKutusu = document.getElementById('kodKutusu');
        if (data.pairingCodeStr) {
          kodKutusu.style.display = 'block';
          kodKutusu.textContent = data.pairingCodeStr;
        } else {
          kodKutusu.style.display = 'none';
        }
      } catch (e) {}
    }

    async function kodAl() {
      const numara = document.getElementById('telefonInput').value;
      const res = await fetch('/api/kod-al', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numara })
      });
      const data = await res.json();
      if (data.hata) alert(data.hata);
      else durumGuncelle();
    }

    async function gruplariCek() {
      const res = await fetch('/api/gruplari-cek', { method: 'POST' });
      const data = await res.json();
      if (data.hata) return alert(data.hata);

      const kutu = document.getElementById('grupListesiKutusu');
      kutu.style.display = 'block';
      kutu.innerHTML = data.gruplar.map(g => \`
        <div class="grup-item">
          <div>
            <div class="grup-ad">\${g.ad} (\${g.kisiSayisi} kişi)</div>
            <div class="grup-id">\${g.id}</div>
          </div>
          <button class="btn-ekle" onclick="hedefEkle('\${g.id}')">+ Ekle</button>
        </div>
      \`).join('');
    }

    function hedefEkle(jid) {
      const input = document.getElementById('hedefInput');
      const mevcut = input.value.split(',').map(x => x.trim()).filter(Boolean);
      if (!mevcut.includes(jid)) {
        mevcut.push(jid);
        input.value = mevcut.join(', ');
      }
    }

    async function baslat() {
      const payload = {
        etiket: document.getElementById('etiketInput').value,
        hiz: document.getElementById('hizInput').value,
        hedefler: document.getElementById('hedefInput').value,
        mesajlar: document.getElementById('mesajInput').value
      };
      const res = await fetch('/api/baslat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.hata) alert(data.hata);
      else durumGuncelle();
    }

    async function durdur() {
      await fetch('/api/durdur', { method: 'POST' });
      durumGuncelle();
    }

    async function sil() {
      if (!confirm('Oturum tamamen silinecek, emin misiniz?')) return;
      await fetch('/api/sil', { method: 'POST' });
      document.getElementById('grupListesiKutusu').style.display = 'none';
      durumGuncelle();
    }

    setInterval(durumGuncelle, 3000);
    durumGuncelle();
  </script>
</body>
</html>
  `);
});

app.listen(port, () => console.log("Panel aktif: " + port));
botuBaslat();
