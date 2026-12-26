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
let baslatiliyorMu = false;
let dbClient = null;
let sessionCol = null;
let ayarCol = null;
let ilkMongoYuklendi = false;
let yedekTimer = null;

let baglantiDurumu = "BAŞLATILIYOR";
let mesajDurumu = "DURDURULDU";
let isimDurumu = "DURDURULDU";
let pairingCodeStr = "";
let qrResimUrl = "";
let mesajDongusu = null;
let isimDongusu = null;
let mesajSayaci = 0;
let isimSayaci = 0;
let logKayitlari = ["Sistem başlatıldı..."];

let kayitliAyarlar = {
  hedefler: "",
  etiket: "",
  hiz: 12,
  mod: "sirali",
  mesajlar: "",
  grupIsimleri: "",
  isimHiz: 30,
  mesajAktif: false,
  isimAktif: false
};

function logEkle(m) {
  const s = new Date().toLocaleTimeString("tr-TR", { timeZone: "Europe/Istanbul" });
  logKayitlari.unshift(`[${s}] ${m}`);
  if (logKayitlari.length > 15) logKayitlari.pop();
}

function klasorTemizle() {
  if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info", { recursive: true });
  for (const f of fs.readdirSync("auth_info")) {
    try { fs.unlinkSync(path.join("auth_info", f)); } catch (e) {}
  }
}

async function mongoHazirla() {
  if (dbClient || !process.env.MONGO_URI) return;
  try {
    dbClient = new MongoClient(process.env.MONGO_URI);
    await dbClient.connect();
    const db = dbClient.db("sorunsuz_wa_kalici");
    sessionCol = db.collection("session");
    ayarCol = db.collection("ayarlar");

    const dbAyar = await ayarCol.findOne({ _id: "genel" });
    if (dbAyar && dbAyar.veri) {
      kayitliAyarlar = { ...kayitliAyarlar, ...dbAyar.veri };
    }
    logEkle("MongoDB kalıcı hafıza bağlandı.");
  } catch (e) {
    logEkle("MongoDB hatası: " + e.message);
  }
}

async function ayarlariKaydet() {
  if (!ayarCol) return;
  try {
    await ayarCol.updateOne({ _id: "genel" }, { $set: { veri: kayitliAyarlar } }, { upsert: true });
  } catch (e) {}
}

async function oturumuIlkYukle() {
  if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info", { recursive: true });
  if (!sessionCol || ilkMongoYuklendi) return;
  ilkMongoYuklendi = true;
  try {
    const kayitlar = await sessionCol.find({}).toArray();
    for (const k of kayitlar) {
      if (k._id && !k._id.endsWith(".tmp") && k.data) {
        fs.writeFileSync(path.join("auth_info", k._id), k.data);
      }
    }
    if (kayitlar.length > 0) logEkle(`Kayıtlı oturum yüklendi (${kayitlar.length} dosya).`);
  } catch (e) {}
}

function oturumuGuvenliYedekle() {
  if (!sessionCol) return;
  clearTimeout(yedekTimer);
  yedekTimer = setTimeout(async () => {
    if (!fs.existsSync("auth_info")) return;
    for (const dosya of fs.readdirSync("auth_info")) {
      if (dosya.endsWith(".tmp")) continue;
      try {
        const icerik = fs.readFileSync(path.join("auth_info", dosya), "utf8");
        if (icerik && icerik.length > 2) {
          await sessionCol.updateOne({ _id: dosya }, { $set: { data: icerik } }, { upsert: true });
        }
      } catch (e) {}
    }
  }, 3000);
}

function mesajDongusunuCalistir() {
  const hedefler = kayitliAyarlar.hedefler.split(",").map(x => x.trim()).filter(Boolean)
    .map(x => x.includes("@") ? x : `${x.replace(/\D/g, "")}@s.whatsapp.net`);
  const havuz = kayitliAyarlar.mesajlar.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (!hedefler.length || !havuz.length) return false;

  if (mesajDongusu) clearInterval(mesajDongusu);
  mesajDurumu = "ÇALIŞIYOR";
  const hiz = Math.max(5, parseInt(kayitliAyarlar.hiz) || 12);

  const gonder = async () => {
    if (baglantiDurumu !== "BAĞLI" || !sock) return;
    try {
      const idx = kayitliAyarlar.mod === "rastgele"
        ? Math.floor(Math.random() * havuz.length)
        : mesajSayaci % havuz.length;
      const txt = kayitliAyarlar.etiket ? `${kayitliAyarlar.etiket} ${havuz[idx]}` : havuz[idx];
      for (const jid of hedefler) {
        await sock.sendMessage(jid, { text: txt });
      }
      mesajSayaci++;
      logEkle(`Tur #${mesajSayaci} gönderildi.`);
    } catch (e) {
      logEkle("Gönderim Hatası: " + e.message);
    }
  };

  gonder();
  mesajDongusu = setInterval(gonder, hiz * 1000);
  return true;
}

function isimDongusunuCalistir() {
  const gruplar = kayitliAyarlar.hedefler.split(",").map(x => x.trim()).filter(x => x.endsWith("@g.us"));
  const isimler = kayitliAyarlar.grupIsimleri.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (!gruplar.length || !isimler.length) return false;

  if (isimDongusu) clearInterval(isimDongusu);
  isimDurumu = "ÇALIŞIYOR";
  const hiz = Math.max(15, parseInt(kayitliAyarlar.isimHiz) || 30);

  const degistir = async () => {
    if (baglantiDurumu !== "BAĞLI" || !sock) return;
    try {
      const ad = isimler[isimSayaci % isimler.length];
      for (const jid of gruplar) {
        await sock.groupUpdateSubject(jid, ad);
      }
      isimSayaci++;
      logEkle(`Grup adı "${ad}" yapıldı.`);
    } catch (e) {
      logEkle("İsim hatası: " + e.message);
    }
  };

  degistir();
  isimDongusu = setInterval(degistir, hiz * 1000);
  return true;
}

async function botuBaslat() {
  if (baslatiliyorMu) return;
  baslatiliyorMu = true;

  try {
    await mongoHazirla();
    await oturumuIlkYukle();

    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (e) {}
      sock = null;
    }

    if (!fs.existsSync("auth_info")) fs.mkdirSync("auth_info", { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState("auth_info");
    const { version } = await fetchLatestBaileysVersion();

    const yeniSock = makeWASocket({
      version,
      logger: pino({ level: "fatal" }),
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      keepAliveIntervalMs: 25000,
      getMessage: async () => undefined
    });

    sock = yeniSock;
    baglantiDurumu = "QR / KOD BEKLİYOR";

    yeniSock.ev.on("creds.update", async () => {
      try {
        await saveCreds();
        oturumuGuvenliYedekle();
      } catch (e) {}
    });

    yeniSock.ev.on("connection.update", async (u) => {
      if (sock !== yeniSock) return;
      const { connection, lastDisconnect, qr } = u;

      if (qr && !pairingCodeStr) {
        qrResimUrl = await QRCode.toDataURL(qr);
      }

      if (connection === "open") {
        baslatiliyorMu = false;
        baglantiDurumu = "BAĞLI";
        pairingCodeStr = "";
        qrResimUrl = "";
        oturumuGuvenliYedekle();
        logEkle("WhatsApp bağlandı! (Kalıcı & Stabil)");

        setTimeout(() => {
          if (kayitliAyarlar.mesajAktif) mesajDongusunuCalistir();
          if (kayitliAyarlar.isimAktif) isimDongusunuCalistir();
        }, 2000);
      }

      if (connection === "close") {
        baslatiliyorMu = false;
        baglantiDurumu = "KAPALI";
        if (mesajDongusu) clearInterval(mesajDongusu);
        if (isimDongusu) clearInterval(isimDongusu);
        mesajDurumu = "DURDURULDU";
        isimDurumu = "DURDURULDU";

        const code = lastDisconnect?.error?.output?.statusCode;
        logEkle(`Bağlantı kesildi (Kod: ${code || "?"})`);

        if (code === DisconnectReason.loggedOut || code === 401) {
          logEkle("Oturum kapatıldı. Yeni QR okutun.");
          klasorTemizle();
          if (sessionCol) await sessionCol.deleteMany({});
          pairingCodeStr = "";
          qrResimUrl = "";
          setTimeout(botuBaslat, 3000);
        } else if (code === 440) {
          logEkle("Çakışma (440), 10 sn bekleniyor...");
          setTimeout(botuBaslat, 10000);
        } else {
          setTimeout(botuBaslat, 5000);
        }
      }
    });
  } catch (err) {
    baslatiliyorMu = false;
    baglantiDurumu = "HATA";
    logEkle("Hata: " + err.message);
    setTimeout(botuBaslat, 5000);
  }
}

app.get("/ping", (req, res) => res.send("OK"));

app.get("/api/durum", (req, res) => {
  res.json({
    baglantiDurumu, mesajDurumu, isimDurumu, pairingCodeStr,
    qrResimUrl, mesajSayaci, isimSayaci, logKayitlari, kayitliAyarlar
  });
});

app.post("/api/taslak-kaydet", async (req, res) => {
  kayitliAyarlar = { ...kayitliAyarlar, ...req.body };
  await ayarlariKaydet();
  res.json({ ok: true });
});

app.post("/api/kod-al", async (req, res) => {
  try {
    const num = (req.body.numara || "").replace(/\D/g, "");
    if (num.length < 10) return res.status(400).json({ hata: "Geçerli numara girin" });
    if (!sock) return res.status(400).json({ hata: "Soket hazır değil" });
    const kod = await sock.requestPairingCode(num);
    pairingCodeStr = kod?.match(/.{1,4}/g)?.join("-") || kod;
    qrResimUrl = "";
    res.json({ kod: pairingCodeStr });
  } catch (e) { res.status(500).json({ hata: e.message }); }
});

app.post("/api/gruplari-cek", async (req, res) => {
  try {
    if (baglantiDurumu !== "BAĞLI") return res.status(400).json({ hata: "Önce bağlanın" });
    const g = await sock.groupFetchAllParticipating();
    const list = Object.values(g).map(x => ({ id: x.id, ad: x.subject, kisiSayisi: x.participants?.length || 0 }));
    res.json({ gruplar: list });
  } catch (e) { res.status(500).json({ hata: e.message }); }
});

app.post("/api/mesaj-baslat", async (req, res) => {
  if (baglantiDurumu !== "BAĞLI") return res.status(400).json({ hata: "Bağlı değil" });
  Object.assign(kayitliAyarlar, req.body, { mesajAktif: true });
  if (!mesajDongusunuCalistir()) return res.status(400).json({ hata: "Hedef ve mesaj girin" });
  await ayarlariKaydet();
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
  if (baglantiDurumu !== "BAĞLI") return res.status(400).json({ hata: "Bağlı değil" });
  Object.assign(kayitliAyarlar, req.body, { isimAktif: true });
  if (!isimDongusunuCalistir()) return res.status(400).json({ hata: "Grup ID ve isim girin" });
  await ayarlariKaydet();
  res.json({ ok: true });
});

app.post("/api/isim-durdur", async (req, res) => {
  if (isimDongusu) clearInterval(isimDongusu);
  isimDurumu = "DURDURULDU";
  kayitliAyarlar.isimAktif = false;
  await ayarlariKaydet();
  logEkle("İsim değişimi durduruldu.");
  res.json({ ok: true });
});

app.post("/api/sil", async (req, res) => {
  if (mesajDongusu) clearInterval(mesajDongusu);
  if (isimDongusu) clearInterval(isimDongusu);
  mesajDurumu = "DURDURULDU";
  isimDurumu = "DURDURULDU";
  kayitliAyarlar.mesajAktif = false;
  kayitliAyarlar.isimAktif = false;
  await ayarlariKaydet();
  baslatiliyorMu = false;
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (e) {}
    sock = null;
  }
  klasorTemizle();
  if (sessionCol) await sessionCol.deleteMany({});
  pairingCodeStr = "";
  qrResimUrl = "";
  mesajSayaci = 0;
  isimSayaci = 0;
  logEkle("Oturum sıfırlandı...");
  setTimeout(botuBaslat, 2000);
  res.json({ ok: true });
});

const htmlSayfa = `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>SORUNSUZ TEAM • Kontrol Merkezi</title>
  <style>
    * { box-sizing: border-box; font-family: sans-serif; }
    body { margin: 0; padding: 14px; background: #060b19; color: #e2e8f0; }
    .container { max-width: 500px; margin: 0 auto; background: #0f172a; border: 1px solid #1e293b; border-radius: 18px; padding: 16px; }
    .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #1e293b; padding-bottom: 12px; margin-bottom: 14px; }
    .brand { font-size: 20px; font-weight: 900; color: #00f5d4; }
    .badge { padding: 4px 10px; border-radius: 20px; font-size: 11px; font-weight: bold; }
    .on { background: rgba(0,245,212,0.15); color: #00f5d4; border: 1px solid #00f5d4; }
    .off { background: rgba(244,63,94,0.15); color: #fb7185; border: 1px solid #f43f5e; }
    .card { background: #090e1c; border: 1px solid #1e293b; border-radius: 12px; padding: 12px; margin-bottom: 12px; }
    .title { font-size: 12px; font-weight: bold; color: #38bdf8; margin-bottom: 8px; display: flex; justify-content: space-between; }
    .row { display: flex; gap: 8px; margin-bottom: 8px; }
    .col { flex: 1; }
    label { display: block; font-size: 11px; color: #94a3b8; margin-bottom: 4px; }
    input, textarea, select { width: 100%; background: #070c18; border: 1px solid #1e293b; border-radius: 8px; padding: 10px; color: #fff; font-size: 13px; }
    button { border: none; border-radius: 8px; padding: 10px 12px; font-size: 13px; font-weight: bold; cursor: pointer; }
    .btn-cyan { background: #00f5d4; color: #041014; flex: 1; }
    .btn-violet { background: #8b5cf6; color: #fff; flex: 1; }
    .btn-stop { background: #1e293b; color: #cbd5e1; }
    .btn-danger { background: #4c0519; color: #fb7185; }
    .qr-box { display: none; text-align: center; margin: 10px auto; background: #fff; padding: 8px; border-radius: 10px; width: 200px; }
    .qr-box img { width: 100%; }
    .code-box { display: none; margin-top: 8px; padding: 10px; text-align: center; border: 1px dashed #00f5d4; color: #00f5d4; font-size: 18px; font-weight: bold; }
    .grup-list { display: none; max-height: 180px; overflow-y: auto; margin-top: 8px; }
    .grup-item { display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px solid #1e293b; }
    .console { background: #04070f; border: 1px solid #1e293b; border-radius: 8px; padding: 8px; font-family: monospace; font-size: 11px; color: #38bdf8; max-height: 120px; overflow-y: auto; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand">SORUNSUZ TEAM</div>
      <div>
        <span id="bBag" class="badge off">BEKLİYOR</span>
        <button class="btn-danger" style="padding:4px 8px; font-size:11px;" onclick="sil()">Sıfırla</button>
      </div>
    </div>

    <div id="bagKart" class="card">
      <div class="title"><span>⚡ Cihaz Bağlantısı</span></div>
      <div id="qrBox" class="qr-box"><img id="qrImg" src="" /></div>
      <div class="row">
        <input type="text" id="telInput" placeholder="Numara: 905xxxxxxxxx">
        <button class="btn-cyan" style="flex:0 0 auto;" onclick="kodAl()">Kod Al</button>
      </div>
      <div id="codeBox" class="code-box"></div>
    </div>

    <div class="card">
      <div class="title">
        <span>🎯 Hedef Gruplar / Kişiler</span>
        <button class="btn-violet" style="padding:4px 8px; font-size:11px; flex:0;" onclick="gruplariCek()">Grupları Çek</button>
      </div>
      <input type="text" id="hedefInput" oninput="anlikKaydet()" placeholder="120363...@g.us">
      <div id="grupList" class="grup-list"></div>
    </div>

    <div class="card">
      <div class="title"><span>💬 Otomatik Mesaj</span><span id="bMes" class="badge off">DURDURULDU</span></div>
      <div class="row">
        <div class="col"><label>Etiket</label><input type="text" id="etiketInput" oninput="anlikKaydet()"></div>
        <div class="col"><label>Hız (Sn)</label><input type="number" id="hizInput" oninput="anlikKaydet()" value="12" min="5"></div>
        <div class="col"><label>Mod</label><select id="modInput" onchange="anlikKaydet()"><option value="sirali">Sıralı</option><option value="rastgele">Rastgele</option></select></div>
      </div>
      <label>Mesaj Havuzu (Her satıra bir mesaj)</label>
      <textarea id="mesajInput" oninput="anlikKaydet()" rows="3"></textarea>
      <div class="row" style="margin-top:8px;">
        <button class="btn-cyan" onclick="mesajBaslat()">▶ Başlat</button>
        <button class="btn-stop" onclick="mesajDurdur()">Durdur</button>
      </div>
    </div>

    <div class="card">
      <div class="title"><span>✏️ Otomatik Grup Adı</span><span id="bIsm" class="badge off">DURDURULDU</span></div>
      <div class="row">
        <div class="col" style="flex:2;"><label>Grup İsimleri</label><textarea id="isimInput" oninput="anlikKaydet()" rows="2"></textarea></div>
        <div class="col"><label>Süre (Sn)</label><input type="number" id="isimHizInput" oninput="anlikKaydet()" value="30" min="15"></div>
      </div>
      <div class="row">
        <button class="btn-violet" onclick="isimBaslat()">▶ Başlat</button>
        <button class="btn-stop" onclick="isimDurdur()">Durdur</button>
      </div>
    </div>

    <div class="console" id="consoleBox">Sistem hazır...</div>
    <div style="display:flex; justify-content:space-between; font-size:12px; color:#94a3b8; margin-top:6px;">
      <span>Mesaj Turu: <b id="sMes">0</b></span>
      <span>İsim Değişimi: <b id="sIsm">0</b></span>
    </div>
  </div>

  <script>
    let doldu = false;
    let timer = null;

    try {
      const y = JSON.parse(localStorage.getItem("wa_sorunsuz")) || {};
      if (y.hedefler) document.getElementById("hedefInput").value = y.hedefler;
      if (y.etiket) document.getElementById("etiketInput").value = y.etiket;
      if (y.hiz) document.getElementById("hizInput").value = y.hiz;
      if (y.mod) document.getElementById("modInput").value = y.mod;
      if (y.mesajlar) document.getElementById("mesajInput").value = y.mesajlar;
      if (y.grupIsimleri) document.getElementById("isimInput").value = y.grupIsimleri;
      if (y.isimHiz) document.getElementById("isimHizInput").value = y.isimHiz;
    } catch (e) {}

    function anlikKaydet() {
      const v = {
        hedefler: document.getElementById("hedefInput").value,
        etiket: document.getElementById("etiketInput").value,
        hiz: document.getElementById("hizInput").value,
        mod: document.getElementById("modInput").value,
        mesajlar: document.getElementById("mesajInput").value,
        grupIsimleri: document.getElementById("isimInput").value,
        isimHiz: document.getElementById("isimHizInput").value
      };
      localStorage.setItem("wa_sorunsuz", JSON.stringify(v));
      clearTimeout(timer);
      timer = setTimeout(function() {
        fetch("/api/taslak-kaydet", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify(v) }).catch(function(){});
      }, 800);
    }

    async function guncelle() {
      try {
        const res = await fetch("/api/durum");
        const d = await res.json();
        if (d.kayitliAyarlar && !doldu) {
          doldu = true;
          const y = JSON.parse(localStorage.getItem("wa_sorunsuz") || "{}");
          document.getElementById("hedefInput").value = d.kayitliAyarlar.hedefler || y.hedefler || "";
          document.getElementById("etiketInput").value = d.kayitliAyarlar.etiket || y.etiket || "";
          document.getElementById("hizInput").value = d.kayitliAyarlar.hiz || y.hiz || 12;
          document.getElementById("modInput").value = d.kayitliAyarlar.mod || y.mod || "sirali";
          document.getElementById("mesajInput").value = d.kayitliAyarlar.mesajlar || y.mesajlar || "";
          document.getElementById("isimInput").value = d.kayitliAyarlar.grupIsimleri || y.grupIsimleri || "";
          document.getElementById("isimHizInput").value = d.kayitliAyarlar.isimHiz || y.isimHiz || 30;
        }
        const bBag = document.getElementById("bBag");
        bBag.textContent = d.baglantiDurumu;
        bBag.className = "badge " + (d.baglantiDurumu === "BAĞLI" ? "on" : "off");
        document.getElementById("bagKart").style.display = d.baglantiDurumu === "BAĞLI" ? "none" : "block";

        const bMes = document.getElementById("bMes");
        bMes.textContent = d.mesajDurumu;
        bMes.className = "badge " + (d.mesajDurumu === "ÇALIŞIYOR" ? "on" : "off");

        const bIsm = document.getElementById("bIsm");
        bIsm.textContent = d.isimDurumu;
        bIsm.className = "badge " + (d.isimDurumu === "ÇALIŞIYOR" ? "on" : "off");

        document.getElementById("sMes").textContent = d.mesajSayaci;
        document.getElementById("sIsm").textContent = d.isimSayaci;

        const qrBox = document.getElementById("qrBox");
        if (d.qrResimUrl && !d.pairingCodeStr) {
          qrBox.style.display = "block";
          document.getElementById("qrImg").src = d.qrResimUrl;
        } else {
          qrBox.style.display = "none";
        }

        const codeBox = document.getElementById("codeBox");
        if (d.pairingCodeStr) {
          codeBox.style.display = "block";
          codeBox.textContent = d.pairingCodeStr;
        } else {
          codeBox.style.display = "none";
        }

        if (d.logKayitlari) document.getElementById("consoleBox").innerHTML = d.logKayitlari.join("<br>");
      } catch (e) {}
    }

    async function kodAl() {
      const res = await fetch("/api/kod-al", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ numara: document.getElementById("telInput").value }) });
      const d = await res.json();
      if (d.hata) alert(d.hata); else guncelle();
    }

    async function gruplariCek() {
      const res = await fetch("/api/gruplari-cek", { method: "POST" });
      const d = await res.json();
      if (d.hata) return alert(d.hata);
      const list = document.getElementById("grupList");
      list.style.display = "block";
      list.innerHTML = "";
      d.gruplar.forEach(function(g) {
        const div = document.createElement("div");
        div.className = "grup-item";
        div.innerHTML = "<div><b>" + g.ad + "</b><br><small>" + g.id + "</small></div>";
        const btn = document.createElement("button");
        btn.className = "btn-cyan";
        btn.style.cssText = "flex:0;padding:4px 8px;";
        btn.textContent = "+ Ekle";
        btn.onclick = function() { ekle(g.id); };
        div.appendChild(btn);
        list.appendChild(div);
      });
    }

    function ekle(jid) {
      const inp = document.getElementById("hedefInput");
      const arr = inp.value.split(",").map(function(x) { return x.trim(); }).filter(Boolean);
      if (!arr.includes(jid)) {
        arr.push(jid);
        inp.value = arr.join(", ");
        anlikKaydet();
      }
    }

    async function mesajBaslat() {
      anlikKaydet();
      const res = await fetch("/api/mesaj-baslat", {
        method: "POST", headers: {"Content-Type":"application/json"},
        body: JSON.stringify({
          etiket: document.getElementById("etiketInput").value,
          hiz: document.getElementById("hizInput").value,
          mod: document.getElementById("modInput").value,
          hedefler: document.getElementById("hedefInput").value,
          mesajlar: document.getElementById("mesajInput").value
        })
      });
      const d = await res.json();
      if (d.hata) alert(d.hata); else guncelle();
    }

    async function mesajDurdur() { await fetch("/api/mesaj-durdur", { method: "POST" }); guncelle(); }

    async function isimBaslat() {
      anlikKaydet();
      const res = await fetch("/api/isim-baslat", {
        method: "POST", headers: {"Content-Type":"application/json"},
        body: JSON.stringify({
          hedefler: document.getElementById("hedefInput").value,
          grupIsimleri: document.getElementById("isimInput").value,
          isimHiz: document.getElementById("isimHizInput").value
        })
      });
      const d = await res.json();
      if (d.hata) alert(d.hata); else guncelle();
    }

    async function isimDurdur() { await fetch("/api/isim-durdur", { method: "POST" }); guncelle(); }

    async function sil() {
      if (!confirm("Oturum sıfırlanacak?")) return;
      await fetch("/api/sil", { method: "POST" });
      document.getElementById("grupList").style.display = "none";
      guncelle();
    }

    setInterval(guncelle, 2000);
    guncelle();
  </script>
</body>
</html>`;

app.get("/", (req, res) => {
  res.send(htmlSayfa);
});

app.listen(port, () => {
  console.log("SORUNSUZ TEAM aktif: " + port);
  const u = process.env.RENDER_EXTERNAL_URL;
  if (u) setInterval(() => { (u.startsWith("https") ? https : http).get(`${u}/ping`, ()=>{}).on("error", ()=>{}); }, 240000);
});

botuBaslat();
