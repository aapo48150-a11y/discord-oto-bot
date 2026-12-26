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
const QRCode = require("qrcode");
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const app = express();
app.use(express.json());
const port = process.env.PORT || 10000;

let sock = null;
let dbClient = null;
let sessionCol = null;
let ayarCol = null;

let baglantiDurumu = "BAŞLATILIYOR";
let mesajDurumu = "DURDURULDU";
let isimDurumu = "DURDURULDU";
let pairingCodeStr = "";
let qrResimUrl = "";

let mesajDongusu = null;
let isimDongusu = null;
let mesajSayaci = 0;
let isimSayaci = 0;
let grupListesi = [];
let logKayitlari = ["Sistem başlatıldı..."];

let kayitliAyarlar = {
  hedefler: "",
  etiket: "",
  hiz: 15,
  mod: "sirali",
  mesajlar: "",
  grupIsimleri: "",
  isimHiz: 45,
  mesajAktif: false,
  isimAktif: false
};

const bekle = (ms) => new Promise((res) => setTimeout(res, ms));

function logEkle(metin) {
  const saat = new Date().toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul" });
  logKayitlari.unshift(`[${saat}] ${metin}`);
  if (logKayitlari.length > 15) logKayitlari.pop();
}

function klasorTemizle() {
  if (!fs.existsSync("auth_info")) {
    fs.mkdirSync("auth_info", { recursive: true });
    return;
  }
  for (const dosya of fs.readdirSync("auth_info")) {
    try {
      fs.unlinkSync(path.join("auth_info", dosya));
    } catch (e) {}
  }
}

async function mongoBaglan() {
  if (dbClient) return;
  if (!process.env.MONGO_URI) {
    logEkle("BİLGİ: MONGO_URI yok, RAM ve Tarayıcı hafızası aktif.");
    return;
  }
  try {
    dbClient = new MongoClient(process.env.MONGO_URI);
    await dbClient.connect();
    const db = dbClient.db("sorunsuz_wa");
    sessionCol = db.collection("session");
    ayarCol = db.collection("ayarlar");

    const dbAyar = await ayarCol.findOne({ _id: "genel" });
    if (dbAyar && dbAyar.veri) {
      kayitliAyarlar = { ...kayitliAyarlar, ...dbAyar.veri };
    }
  } catch (e) {
    logEkle("MongoDB bağlantı uyarısı: " + e.message);
  }
}

async function ayarlariKaydet() {
  if (!ayarCol) return;
  try {
    await ayarCol.updateOne(
      { _id: "genel" },
      { $set: { veri: kayitliAyarlar } },
      { upsert: true }
    );
  } catch (e) {}
}

async function oturumuYukle() {
  if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info", { recursive: true });
  if (!sessionCol) return;
  const kayitlar = await sessionCol.find({}).toArray();
  for (const kayit of kayitlar) {
    if (!kayit._id.endsWith(".tmp")) {
      fs.writeFileSync(path.join("auth_info", kayit._id), kayit.data);
    }
  }
}

async function oturumuKaydet() {
  if (!fs.existsSync("auth_info") || !sessionCol) return;
  const dosyalar = fs.readdirSync("auth_info");
  for (const dosya of dosyalar) {
    if (dosya.endsWith(".tmp")) continue;
    const dosyaYolu = path.join("auth_info", dosya);
    try {
      if (fs.existsSync(dosyaYolu)) {
        const icerik = fs.readFileSync(dosyaYolu, "utf8");
        await sessionCol.updateOne(
          { _id: dosya },
          { $set: { data: icerik } },
          { upsert: true }
        );
      }
    } catch (e) {}
  }
}

function mesajDongusunuCalistir() {
  const hedefListesi = kayitliAyarlar.hedefler
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => (h.includes("@") ? h : `${h.replace(/\D/g, "")}@s.whatsapp.net`));

  const mesajHavuzu = kayitliAyarlar.mesajlar
    .split(/\n/)
    .map((m) => m.trim())
    .filter(Boolean);

  if (hedefListesi.length === 0 || mesajHavuzu.length === 0) return false;

  if (mesajDongusu) clearInterval(mesajDongusu);
  mesajDurumu = "ÇALIŞIYOR";
  const hiz = Math.max(8, parseInt(kayitliAyarlar.hiz) || 15);

  mesajDongusu = setInterval(async () => {
    if (baglantiDurumu !== "BAĞLI" || !sock) return;
    try {
      const index =
        kayitliAyarlar.mod === "rastgele"
          ? Math.floor(Math.random() * mesajHavuzu.length)
          : mesajSayaci % mesajHavuzu.length;

      const secilenMesaj = mesajHavuzu[index];
      const tamMesaj = kayitliAyarlar.etiket
        ? `${kayitliAyarlar.etiket} ${secilenMesaj}`
        : secilenMesaj;

      for (const hedefJid of hedefListesi) {
        // Spam filtresine takılmamak için önce "yazıyor..." durumu gönderir
        await sock.sendPresenceUpdate("composing", hedefJid).catch(() => {});
        await bekle(1200);
        await sock.sendMessage(hedefJid, { text: tamMesaj });
        await sock.sendPresenceUpdate("paused", hedefJid).catch(() => {});
        if (hedefListesi.length > 1) await bekle(1500);
      }
      mesajSayaci++;
      logEkle(`Tur #${mesajSayaci} gönderildi.`);
    } catch (e) {
      logEkle("Gönderim uyarısı: " + e.message);
    }
  }, hiz * 1000);

  return true;
}

function isimDongusunuCalistir() {
  const hedefGruplar = kayitliAyarlar.hedefler
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.endsWith("@g.us"));

  const isimHavuzu = kayitliAyarlar.grupIsimleri
    .split(/\n/)
    .map((i) => i.trim())
    .filter(Boolean);

  if (hedefGruplar.length === 0 || isimHavuzu.length === 0) return false;

  if (isimDongusu) clearInterval(isimDongusu);
  isimDurumu = "ÇALIŞIYOR";
  const hiz = Math.max(20, parseInt(kayitliAyarlar.isimHiz) || 45);

  isimDongusu = setInterval(async () => {
    if (baglantiDurumu !== "BAĞLI" || !sock) return;
    try {
      const yeniAd = isimHavuzu[isimSayaci % isimHavuzu.length];
      for (const grupJid of hedefGruplar) {
        await sock.groupUpdateSubject(grupJid, yeniAd);
        if (hedefGruplar.length > 1) await bekle(2000);
      }
      isimSayaci++;
      logEkle(`Grup adı "${yeniAd}" yapıldı.`);
    } catch (e) {
      logEkle("İsim hatası: " + e.message);
    }
  }, hiz * 1000);

  return true;
}

async function botuBaslat() {
  try {
    await mongoBaglan();
    baglantiDurumu = "HAZIRLANIYOR";
    await oturumuYukle();

    const { state, saveCreds } = await useMultiFileAuthState("auth_info");
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger: pino({ level: "fatal" }),
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      getMessage: async () => undefined
    });

    baglantiDurumu = "QR / KOD BEKLİYOR";

    sock.ev.on("creds.update", async () => {
      try {
        if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info", { recursive: true });
        await saveCreds();
        await oturumuKaydet();
      } catch (e) {}
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !pairingCodeStr) {
        qrResimUrl = await QRCode.toDataURL(qr);
      }

      if (connection === "open") {
        baglantiDurumu = "BAĞLI";
        pairingCodeStr = "";
        qrResimUrl = "";
        await oturumuKaydet();
        logEkle("WhatsApp bağlandı (Korumalı Mod)!");

        // Bağlantı oturduktan 3 saniye sonra aktif döngüleri başlat
        setTimeout(() => {
          if (kayitliAyarlar.mesajAktif) {
            if (mesajDongusunuCalistir()) logEkle("Mesaj döngüsü devam ediyor.");
          }
          if (kayitliAyarlar.isimAktif) {
            if (isimDongusunuCalistir()) logEkle("İsim döngüsü devam ediyor.");
          }
        }, 3000);
      }

      if (connection === "close") {
        baglantiDurumu = "KAPALI";
        if (mesajDongusu) clearInterval(mesajDongusu);
        if (isimDongusu) clearInterval(isimDongusu);
        mesajDurumu = "DURDURULDU";
        isimDurumu = "DURDURULDU";

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const cikisYapildi = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        logEkle(`Bağlantı koptu (Kod: ${statusCode || "?"}), tekrar bağlanılıyor...`);

        // Sadece gerçekten hesaptan çıkış yapıldıysa (401) oturumu sil
        if (cikisYapildi) {
          logEkle("WhatsApp oturumu sonlandırdı (401). Yeni QR okutun.");
          klasorTemizle();
          if (sessionCol) await sessionCol.deleteMany({});
          pairingCodeStr = "";
          qrResimUrl = "";
        }

        setTimeout(botuBaslat, 5000);
      }
    });
  } catch (err) {
    baglantiDurumu = "HATA";
    logEkle("Başlatma hatası: " + err.message);
    setTimeout(botuBaslat, 5000);
  }
}

// --- API UÇLARI ---

app.get("/ping", (req, res) => {
  res.status(200).send("OK");
});

app.get("/api/durum", (req, res) => {
  res.json({
    baglantiDurumu,
    mesajDurumu,
    isimDurumu,
    pairingCodeStr,
    qrResimUrl,
    mesajSayaci,
    isimSayaci,
    logKayitlari,
    kayitliAyarlar
  });
});

app.post("/api/taslak-kaydet", async (req, res) => {
  kayitliAyarlar = {
    ...kayitliAyarlar,
    hedefler: req.body.hedefler ?? kayitliAyarlar.hedefler,
    etiket: req.body.etiket ?? kayitliAyarlar.etiket,
    hiz: req.body.hiz ?? kayitliAyarlar.hiz,
    mod: req.body.mod ?? kayitliAyarlar.mod,
    mesajlar: req.body.mesajlar ?? kayitliAyarlar.mesajlar,
    grupIsimleri: req.body.grupIsimleri ?? kayitliAyarlar.grupIsimleri,
    isimHiz: req.body.isimHiz ?? kayitliAyarlar.isimHiz
  };
  await ayarlariKaydet();
  res.json({ ok: true });
});

app.post("/api/kod-al", async (req, res) => {
  try {
    const numara = (req.body.numara || "").replace(/\D/g, "");
    if (!numara || numara.length < 10) {
      return res.status(400).json({ hata: "Geçerli bir numara girin (Ülke koduyla bitişik)" });
    }
    if (!sock) return res.status(400).json({ hata: "Soket hazır değil, bekleyin." });
    if (sock.authState.creds.registered) {
      return res.status(400).json({ hata: "Zaten bağlı oturum var. Önce Sıfırla butonuna basın." });
    }
    const kod = await sock.requestPairingCode(numara);
    pairingCodeStr = kod?.match(/.{1,4}/g)?.join("-") || kod;
    qrResimUrl = "";
    logEkle("Eşleştirme kodu üretildi: " + pairingCodeStr);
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
    logEkle(`${grupListesi.length} adet grup listelendi.`);
    res.json({ gruplar: grupListesi });
  } catch (err) {
    res.status(500).json({ hata: "Gruplar çekilemedi: " + err.message });
  }
});

app.post("/api/mesaj-baslat", async (req, res) => {
  if (baglantiDurumu !== "BAĞLI" || !sock) {
    return res.status(400).json({ hata: "WhatsApp bağlı değil!" });
  }

  kayitliAyarlar.etiket = (req.body.etiket || "").trim();
  kayitliAyarlar.hiz = Math.max(8, parseInt(req.body.hiz) || 15);
  kayitliAyarlar.mod = req.body.mod || "sirali";
  kayitliAyarlar.hedefler = (req.body.hedefler || "").trim();
  kayitliAyarlar.mesajlar = (req.body.mesajlar || "").trim();
  kayitliAyarlar.mesajAktif = true;

  if (!mesajDongusunuCalistir()) {
    kayitliAyarlar.mesajAktif = false;
    return res.status(400).json({ hata: "Hedef ve mesaj alanı boş bırakılamaz!" });
  }

  await ayarlariKaydet();
  logEkle(`Mesaj botu başlatıldı (${kayitliAyarlar.hiz}sn).`);
  res.json({ ok: true });
});

app.post("/api/mesaj-durdur", async (req, res) => {
  if (mesajDongusu) clearInterval(mesajDongusu);
  mesajDurumu = "DURDURULDU";
  kayitliAyarlar.mesajAktif = false;
  await ayarlariKaydet();
  logEkle("Mesaj gönderimi durduruldu.");
  res.json({ ok: true });
});

app.post("/api/isim-baslat", async (req, res) => {
  if (baglantiDurumu !== "BAĞLI" || !sock) {
    return res.status(400).json({ hata: "WhatsApp bağlı değil!" });
  }

  kayitliAyarlar.hedefler = (req.body.hedefler || "").trim();
  kayitliAyarlar.grupIsimleri = (req.body.grupIsimleri || "").trim();
  kayitliAyarlar.isimHiz = Math.max(20, parseInt(req.body.isimHiz) || 45);
  kayitliAyarlar.isimAktif = true;

  if (!isimDongusunuCalistir()) {
    kayitliAyarlar.isimAktif = false;
    return res.status(400).json({ hata: "En az bir @g.us grup ID'si ve grup ismi girin!" });
  }

  await ayarlariKaydet();
  logEkle(`Grup adı değiştirici başlatıldı (${kayitliAyarlar.isimHiz}sn).`);
  res.json({ ok: true });
});

app.post("/api/isim-durdur", async (req, res) => {
  if (isimDongusu) clearInterval(isimDongusu);
  isimDurumu = "DURDURULDU";
  kayitliAyarlar.isimAktif = false;
  await ayarlariKaydet();
  logEkle("Grup adı değiştirici durduruldu.");
  res.json({ ok: true });
});

app.post("/api/sil", async (req, res) => {
  try {
    if (mesajDongusu) clearInterval(mesajDongusu);
    if (isimDongusu) clearInterval(isimDongusu);
    mesajDurumu = "DURDURULDU";
    isimDurumu = "DURDURULDU";
    kayitliAyarlar.mesajAktif = false;
    kayitliAyarlar.isimAktif = false;
    await ayarlariKaydet();

    if (sock) {
      try { sock.end(undefined); } catch (e) {}
    }
    klasorTemizle();
    if (sessionCol) await sessionCol.deleteMany({});
    pairingCodeStr = "";
    qrResimUrl = "";
    grupListesi = [];
    mesajSayaci = 0;
    isimSayaci = 0;
    logEkle("Oturum sıfırlandı, yeniden başlatılıyor...");
    setTimeout(botuBaslat, 1500);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ hata: err.message });
  }
});

// --- ARAYÜZ ---
app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>SORUNSUZ TEAM • Kontrol Merkezi</title>
  <style>
    * { box-sizing: border-box; font-family: 'Inter', 'Segoe UI', sans-serif; }
    body {
      margin: 0; padding: 14px;
      background: linear-gradient(160deg, #060b19 0%, #0d152b 50%, #130b24 100%);
      color: #e2e8f0; min-height: 100vh;
    }
    .container {
      max-width: 500px; margin: 0 auto;
      background: rgba(15, 23, 42, 0.85);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 20px; padding: 18px;
      box-shadow: 0 10px 35px rgba(0, 245, 212, 0.12);
    }
    .header {
      display: flex; align-items: center; justify-content: space-between;
      border-bottom: 1px solid rgba(148, 163, 184, 0.15);
      padding-bottom: 14px; margin-bottom: 16px;
    }
    .brand {
      font-size: 20px; font-weight: 900; letter-spacing: 1.5px;
      background: linear-gradient(90deg, #00f5d4, #9b5de5);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent;
    }
    .badges { display: flex; gap: 6px; }
    .badge {
      padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700;
      background: rgba(30, 41, 59, 0.9); border: 1px solid #334155;
    }
    .badge.on { border-color: #00f5d4; color: #00f5d4; background: rgba(0, 245, 212, 0.12); }
    .badge.off { border-color: #f43f5e; color: #fb7185; background: rgba(244, 63, 94, 0.12); }

    .card {
      background: rgba(9, 14, 28, 0.65);
      border: 1px solid rgba(148, 163, 184, 0.12);
      border-radius: 14px; padding: 14px; margin-bottom: 14px;
    }
    .card-title {
      font-size: 12px; font-weight: 800; text-transform: uppercase;
      letter-spacing: 1px; color: #38bdf8; margin-bottom: 10px;
      display: flex; justify-content: space-between; align-items: center;
    }
    .row { display: flex; gap: 8px; margin-bottom: 10px; }
    .col { flex: 1; }
    label { display: block; font-size: 12px; color: #94a3b8; margin-bottom: 5px; }
    input, textarea, select {
      width: 100%; background: #070c18; border: 1px solid #1e293b;
      border-radius: 10px; padding: 11px; color: #f8fafc; font-size: 13px; outline: none;
    }
    input:focus, textarea:focus, select:focus { border-color: #00f5d4; }

    button {
      border: none; border-radius: 10px; padding: 11px 14px;
      font-size: 13px; font-weight: 700; cursor: pointer; transition: 0.2s;
    }
    button:active { transform: scale(0.97); }
    .btn-cyan { background: linear-gradient(135deg, #00f5d4, #0ea5e9); color: #041014; flex: 1; }
    .btn-violet { background: linear-gradient(135deg, #8b5cf6, #6366f1); color: #fff; flex: 1; }
    .btn-stop { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; }
    .btn-danger { background: rgba(244, 63, 94, 0.15); color: #fb7185; border: 1px solid rgba(244, 63, 94, 0.4); }

    .qr-box {
      display: none; text-align: center; margin: 12px auto 4px;
      background: #fff; padding: 10px; border-radius: 12px; width: 210px;
    }
    .qr-box img { width: 100%; display: block; }
    .code-box {
      display: none; margin-top: 10px; padding: 12px; text-align: center;
      background: rgba(0, 245, 212, 0.1); border: 1px dashed #00f5d4;
      border-radius: 10px; font-size: 20px; font-weight: 900; letter-spacing: 3px; color: #00f5d4;
    }

    .grup-list {
      display: none; max-height: 200px; overflow-y: auto;
      margin-top: 10px; border-top: 1px solid #1e293b; padding-top: 8px;
    }
    .grup-item {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 4px; border-bottom: 1px solid rgba(30, 41, 59, 0.6);
    }
    .grup-name { font-size: 13px; font-weight: 700; color: #f1f5f9; }
    .grup-jid { font-size: 11px; color: #64748b; }
    .btn-add {
      background: rgba(56, 189, 248, 0.15); color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.35); padding: 5px 10px; font-size: 12px;
    }

    .console {
      background: #04070f; border: 1px solid #1e293b; border-radius: 10px;
      padding: 10px; font-family: monospace; font-size: 11px; color: #38bdf8;
      max-height: 120px; overflow-y: auto; line-height: 1.5;
    }
    .stats { display: flex; justify-content: space-between; font-size: 12px; color: #94a3b8; margin-top: 8px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand">SORUNSUZ TEAM</div>
      <div class="badges">
        <span id="bBaglanti" class="badge off">BEKLİYOR</span>
        <button class="btn-danger" style="padding: 4px 10px; font-size: 11px;" onclick="sil()">Sıfırla</button>
      </div>
    </div>

    <div id="baglantiKarti" class="card">
      <div class="card-title"><span>⚡ Cihaz Bağlantısı</span></div>
      <div id="qrBox" class="qr-box"><img id="qrImg" src="" /></div>
      <div class="row" style="margin-top: 10px; margin-bottom: 0;">
        <input type="text" id="telInput" placeholder="Numara: 905xxxxxxxxx">
        <button class="btn-cyan" style="flex: 0 0 auto;" onclick="kodAl()">Kod Al</button>
      </div>
      <div id="codeBox" class="code-box"></div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>🎯 Hedef Gruplar / Kişiler</span>
        <button class="btn-violet" style="padding: 5px 10px; font-size: 11px; flex: 0;" onclick="gruplariCek()">Grupları Çek</button>
      </div>
      <input type="text" id="hedefInput" oninput="anlikKaydet()" placeholder="120363...@g.us (virgülle ayırın)">
      <div id="grupList" class="grup-list"></div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>💬 Otomatik Mesaj</span>
        <span id="bMesaj" class="badge off">DURDURULDU</span>
      </div>
      <div class="row">
        <div class="col">
          <label>Etiket (Opsiyonel)</label>
          <input type="text" id="etiketInput" oninput="anlikKaydet()" placeholder="Örn: duyuru">
        </div>
        <div class="col">
          <label>Hız (Saniye)</label>
          <input type="number" id="hizInput" oninput="anlikKaydet()" value="15" min="8">
        </div>
        <div class="col">
          <label>Gönderim Modu</label>
          <select id="modInput" onchange="anlikKaydet()">
            <option value="sirali">Sıralı</option>
            <option value="rastgele">Rastgele</option>
          </select>
        </div>
      </div>
      <label>Mesaj Havuzu (Her satıra bir mesaj)</label>
      <textarea id="mesajInput" oninput="anlikKaydet()" rows="3" placeholder="Mesaj 1&#10;Mesaj 2"></textarea>
      <div class="row" style="margin-top: 10px; margin-bottom: 0;">
        <button class="btn-cyan" onclick="mesajBaslat()">▶ Mesajı Başlat</button>
        <button class="btn-stop" onclick="mesajDurdur()">Durdur</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>✏️ Otomatik Grup Adı</span>
        <span id="bIsim" class="badge off">DURDURULDU</span>
      </div>
      <div class="row">
        <div class="col" style="flex: 2;">
          <label>Grup İsimleri (Her satıra bir isim)</label>
          <textarea id="isimInput" oninput="anlikKaydet()" rows="2" placeholder="Yeni İsim 1&#10;Yeni İsim 2"></textarea>
        </div>
        <div class="col">
          <label>Süre (Sn)</label>
          <input type="number" id="isimHizInput" oninput="anlikKaydet()" value="45" min="20">
        </div>
      </div>
      <div class="row" style="margin-bottom: 0;">
        <button class="btn-violet" onclick="isimBaslat()">▶ İsim Değişimi Başlat</button>
        <button class="btn-stop" onclick="isimDurdur()">Durdur</button>
      </div>
    </div>

    <div class="console" id="consoleBox">Sistem hazır...</div>
    <div class="stats">
      <span>Atılan Mesaj Turu: <b id="sMesaj" style="color:#00f5d4;">0</b></span>
      <span>İsim Değişimi: <b id="sIsim" style="color:#9b5de5;">0</b></span>
    </div>
  </div>

  <script>
    let kutularDoldu = false;
    let kayitZamanlayici = null;

    (function ilkAcilisYukle() {
      try {
        const yerel = JSON.parse(localStorage.getItem('wa_sorunsuz_ayar')) || {};
        if (yerel.hedefler) document.getElementById('hedefInput').value = yerel.hedefler;
        if (yerel.etiket) document.getElementById('etiketInput').value = yerel.etiket;
        if (yerel.hiz) document.getElementById('hizInput').value = yerel.hiz;
        if (yerel.mod) document.getElementById('modInput').value = yerel.mod;
        if (yerel.mesajlar) document.getElementById('mesajInput').value = yerel.mesajlar;
        if (yerel.grupIsimleri) document.getElementById('isimInput').value = yerel.grupIsimleri;
        if (yerel.isimHiz) document.getElementById('isimHizInput').value = yerel.isimHiz;
      } catch (e) {}
    })();

    function anlikKaydet() {
      const veri = {
        hedefler: document.getElementById('hedefInput').value,
        etiket: document.getElementById('etiketInput').value,
        hiz: document.getElementById('hizInput').value,
        mod: document.getElementById('modInput').value,
        mesajlar: document.getElementById('mesajInput').value,
        grupIsimleri: document.getElementById('isimInput').value,
        isimHiz: document.getElementById('isimHizInput').value
      };
      localStorage.setItem('wa_sorunsuz_ayar', JSON.stringify(veri));

      clearTimeout(kayitZamanlayici);
      kayitZamanlayici = setTimeout(() => {
        fetch('/api/taslak-kaydet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(veri)
        }).catch(() => {});
      }, 1000);
    }

    async function guncelle() {
      try {
        const res = await fetch('/api/durum');
        const d = await res.json();

        if (d.kayitliAyarlar && !kutularDoldu) {
          kutularDoldu = true;
          const yerel = JSON.parse(localStorage.getItem('wa_sorunsuz_ayar') || '{}');
          document.getElementById('hedefInput').value = d.kayitliAyarlar.hedefler || yerel.hedefler || '';
          document.getElementById('etiketInput').value = d.kayitliAyarlar.etiket || yerel.etiket || '';
          document.getElementById('hizInput').value = d.kayitliAyarlar.hiz || yerel.hiz || 15;
          document.getElementById('modInput').value = d.kayitliAyarlar.mod || yerel.mod || 'sirali';
          document.getElementById('mesajInput').value = d.kayitliAyarlar.mesajlar || yerel.mesajlar || '';
          document.getElementById('isimInput').value = d.kayitliAyarlar.grupIsimleri || yerel.grupIsimleri || '';
          document.getElementById('isimHizInput').value = d.kayitliAyarlar.isimHiz || yerel.isimHiz || 45;
        }

        const bBag = document.getElementById('bBaglanti');
        bBag.textContent = d.baglantiDurumu;
        bBag.className = 'badge ' + (d.baglantiDurumu === 'BAĞLI' ? 'on' : 'off');

        document.getElementById('baglantiKarti').style.display = d.baglantiDurumu === 'BAĞLI' ? 'none' : 'block';

        const bMes = document.getElementById('bMesaj');
        bMes.textContent = d.mesajDurumu;
        bMes.className = 'badge ' + (d.mesajDurumu === 'ÇALIŞIYOR' ? 'on' : 'off');

        const bIsm = document.getElementById('bIsim');
        bIsm.textContent = d.isimDurumu;
        bIsm.className = 'badge ' + (d.isimDurumu === 'ÇALIŞIYOR' ? 'on' : 'off');

        document.getElementById('sMesaj').textContent = d.mesajSayaci;
        document.getElementById('sIsim').textContent = d.isimSayaci;

        const qrBox = document.getElementById('qrBox');
        if (d.qrResimUrl && !d.pairingCodeStr) {
          qrBox.style.display = 'block';
          document.getElementById('qrImg').src = d.qrResimUrl;
        } else {
          qrBox.style.display = 'none';
        }

        const codeBox = document.getElementById('codeBox');
        if (d.pairingCodeStr) {
          codeBox.style.display = 'block';
          codeBox.textContent = d.pairingCodeStr;
        } else {
          codeBox.style.display = 'none';
        }

        if (d.logKayitlari) {
          document.getElementById('consoleBox').innerHTML = d.logKayitlari.join('<br>');
        }
      } catch (e) {}
    }

    async function kodAl() {
      const numara = document.getElementById('telInput').value;
      const res = await fetch('/api/kod-al', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numara })
      });
      const d = await res.json();
      if (d.hata) alert(d.hata);
      else guncelle();
    }

    async function gruplariCek() {
      const res = await fetch('/api/gruplari-cek', { method: 'POST' });
      const d = await res.json();
      if (d.hata) return alert(d.hata);

      const list = document.getElementById('grupList');
      list.style.display = 'block';
      list.innerHTML = d.gruplar.map(g => \`
        <div class="grup-item">
          <div>
            <div class="grup-name">\${g.ad} (\${g.kisiSayisi})</div>
            <div class="grup-jid">\${g.id}</div>
          </div>
          <button class="btn-add" onclick="ekle('\${g.id}')">+ Ekle</button>
        </div>
      \`).join('');
    }

    function ekle(jid) {
      const inp = document.getElementById('hedefInput');
      const arr = inp.value.split(',').map(x => x.trim()).filter(Boolean);
      if (!arr.includes(jid)) {
        arr.push(jid);
        inp.value = arr.join(', ');
        anlikKaydet();
      }
    }

    async function mesajBaslat() {
      anlikKaydet();
      const res = await fetch('/api/mesaj-baslat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          etiket: document.getElementById('etiketInput').value,
          hiz: document.getElementById('hizInput').value,
          mod: document.getElementById('modInput').value,
          hedefler: document.getElementById('hedefInput').value,
          mesajlar: document.getElementById('mesajInput').value
        })
      });
      const d = await res.json();
      if (d.hata) alert(d.hata);
      else guncelle();
    }

    async function mesajDurdur() {
      await fetch('/api/mesaj-durdur', { method: 'POST' });
      guncelle();
    }

    async function isimBaslat() {
      anlikKaydet();
      const res = await fetch('/api/isim-baslat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hedefler: document.getElementById('hedefInput').value,
          grupIsimleri: document.getElementById('isimInput').value,
          isimHiz: document.getElementById('isimHizInput').value
        })
      });
      const d = await res.json();
      if (d.hata) alert(d.hata);
      else guncelle();
    }

    async function isimDurdur() {
      await fetch('/api/isim-durdur', { method: 'POST' });
      guncelle();
    }

    async function sil() {
      if (!confirm('Oturum sıfırlanacak, emin misiniz?')) return;
      await fetch('/api/sil', { method: 'POST' });
      document.getElementById('grupList').style.display = 'none';
      guncelle();
    }

    setInterval(guncelle, 2000);
    guncelle();
  </script>
</body>
</html>
  `);
});

app.listen(port, () => {
  console.log("SORUNSUZ TEAM aktif: " + port);

  const renderUrl = process.env.RENDER_EXTERNAL_URL;
  if (renderUrl) {
    setInterval(() => {
      const mod = renderUrl.startsWith("https") ? https : http;
      mod.get(`${renderUrl}/ping`, () => {}).on("error", () => {});
    }, 4 * 60 * 1000);
  }
});

botuBaslat();
