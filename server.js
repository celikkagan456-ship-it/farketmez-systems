const express = require("express");
const bodyParser = require("body-parser");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const baileys = require("@whiskeysockets/baileys");
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");

const makeWASocket = baileys.default || baileys.makeWASocket;
const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} = baileys;

const app = express();
app.use(bodyParser.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const DATA_DIR = path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const AUTH_DB_FILE = path.join(DATA_DIR, "auth-db.json");
const WA_AUTH_DIR = path.join(DATA_DIR, "wa-auth");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });

const workers = new Map();
const waSessions = new Map();
let logs = [];

function log(msg) {
    const time = new Date().toLocaleTimeString("tr-TR");
    const line = `[${time}] ${msg}`;
    console.log(line);
    logs.push(line);
    if (logs.length > 200) logs.shift();
}

function generateKey(prefix = "FKZ") {
    return `${prefix}-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
}

function readAuthDb() {
    const rootAdminKey = process.env.ADMIN_SECRET || "FARKETMEZ-ADMIN";
    const defaultDb = {
        admins: [
            {
                id: "admin-root",
                name: "Ana Admin",
                key: rootAdminKey,
                createdAt: new Date().toISOString()
            }
        ],
        members: []
    };

    try {
        if (fs.existsSync(AUTH_DB_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(AUTH_DB_FILE, "utf8"));
            const admins = Array.isArray(parsed.admins) && parsed.admins.length > 0
                ? parsed.admins
                : defaultDb.admins;
            const hasRoot = admins.some((a) => a.key === rootAdminKey);
            if (!hasRoot) {
                admins.unshift(defaultDb.admins[0]);
            }
            return {
                admins,
                members: Array.isArray(parsed.members) ? parsed.members : []
            };
        }
    } catch (e) {}

    fs.writeFileSync(AUTH_DB_FILE, JSON.stringify(defaultDb, null, 2), "utf8");
    return defaultDb;
}

function writeAuthDb(db) {
    fs.writeFileSync(AUTH_DB_FILE, JSON.stringify(db, null, 2), "utf8");
}

function readSavedConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        }
    } catch (e) {}
    return {
        brand: "Farketmez Systems",
        theme: "gray",
        apiId: "",
        apiHash: "",
        bots: [],
        userbots: [],
        whatsapps: []
    };
}

function writeSavedConfig(data) {
    const current = readSavedConfig();
    const merged = {
        ...current,
        ...data,
        brand: "Farketmez Systems",
        theme: "gray"
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), "utf8");
    return merged;
}

function findAdminByKey(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return null;
    const db = readAuthDb();
    return db.admins.find((a) => a.key === cleanKey) || null;
}

function findMemberByKey(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return null;
    const db = readAuthDb();
    return db.members.find((m) => m.key === cleanKey) || null;
}

function requireAdmin(req, res, next) {
    const adminKey = req.headers["x-admin-key"] || req.body?.adminKey || req.query?.adminKey;
    const admin = findAdminByKey(adminKey);
    if (!admin) {
        return res.status(403).json({ status: "error", message: "Geçersiz veya yetkisiz admin key." });
    }
    req.admin = admin;
    next();
}

function requireMember(req, res, next) {
    const memberKey = req.headers["x-member-key"] || req.body?.memberKey || req.query?.memberKey;
    const member = findMemberByKey(memberKey);
    if (!member) {
        return res.status(401).json({ status: "error", message: "Geçersiz üye key." });
    }
    if (member.blocked) {
        return res.status(403).json({ status: "error", message: "Bu key admin tarafından engellendi." });
    }
    req.member = member;
    next();
}

function upsertMemberCardInConfig(member) {
    const cfg = readSavedConfig();
    cfg.userbots = Array.isArray(cfg.userbots) ? cfg.userbots : [];
    const cardId = member.cardId;
    const existingIdx = cfg.userbots.findIndex((u) => String(u.id) === String(cardId));
    const cardData = {
        id: cardId,
        mode: "userbot",
        name: member.name || member.id,
        sessionString: member.sessionString || "",
        chatId: member.chatId || "",
        messages: member.messages || "",
        delay: Number(member.delay) || 3,
        ownerKey: member.key
    };

    if (existingIdx >= 0) {
        cfg.userbots[existingIdx] = { ...cfg.userbots[existingIdx], ...cardData };
    } else {
        cfg.userbots.push(cardData);
    }
    writeSavedConfig(cfg);
    return cardData;
}

function normalizeList(input, splitLines = false) {
    if (!input) return [];
    const regex = splitLines ? /\r?\n|,/ : /,/;
    if (typeof input === "string") {
        return input.split(regex).map((i) => i.trim()).filter(Boolean);
    }
    if (Array.isArray(input)) {
        return input.map((i) => String(i).trim()).filter(Boolean);
    }
    return [];
}

function parsePeer(rawPeer) {
    const val = String(rawPeer).trim();
    if (/^-?\d+$/.test(val)) {
        try {
            return BigInt(val);
        } catch {
            return Number(val);
        }
    }
    return val;
}

function formatWaJid(raw) {
    const val = String(raw).trim();
    if (val.includes("@")) return val;
    const digits = val.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
}

function cleanPhoneForPairing(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.length === 11 && digits.startsWith("0")) {
        digits = "9" + digits;
    } else if (digits.length === 10 && digits.startsWith("5")) {
        digits = "90" + digits;
    }
    return digits;
}

function getWaAuthPath(id) {
    return path.join(WA_AUTH_DIR, id.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

function clearWaAuthFolder(id) {
    const authPath = getWaAuthPath(id);
    if (fs.existsSync(authPath)) {
        fs.rmSync(authPath, { recursive: true, force: true });
    }
    fs.mkdirSync(authPath, { recursive: true });
}

async function resolveWaSocketConfig(id) {
    const config = {
        logger: pino({ level: "silent" }),
        browser: Browsers && typeof Browsers.ubuntu === "function"
            ? Browsers.ubuntu("Chrome")
            : ["Ubuntu", "Chrome", "20.0.04"],
        printQRInTerminal: false
    };

    if (typeof fetchLatestBaileysVersion === "function") {
        try {
            const { version, isLatest } = await fetchLatestBaileysVersion();
            if (Array.isArray(version) && version.length === 3) {
                config.version = version;
                log(`[Farketmez Systems | WA ${id}] WA sürümü: ${version.join(".")} (isLatest: ${Boolean(isLatest)})`);
            }
        } catch (err) {
            log(`[Farketmez Systems | WA ${id}] Sürüm bilgisi alınamadı: ${err.message}`);
        }
    }

    return config;
}

async function createPairingSocket(id, pairingPhone, sessionInfo) {
    clearWaAuthFolder(id);
    const { state, saveCreds } = await useMultiFileAuthState(getWaAuthPath(id));
    const socketConfig = await resolveWaSocketConfig(id);

    const sock = makeWASocket({
        auth: state,
        ...socketConfig
    });

    sessionInfo.sock = sock;
    sessionInfo.connected = false;
    sessionInfo.qr = null;
    sessionInfo.errorMsg = null;

    let codeRequested = false;

    const requestCode = async () => {
        if (codeRequested || !pairingPhone || sessionInfo.connected) return;
        codeRequested = true;
        sessionInfo.status = "PAIRING_LOADING";
        log(`[Farketmez Systems | WA ${id}] ${pairingPhone} için eşleştirme kodu isteniyor...`);

        try {
            const rawCode = await sock.requestPairingCode(pairingPhone);
            const code = String(rawCode || "").trim();
            if (!code) throw new Error("Boş eşleştirme kodu döndü.");
            sessionInfo.pairingCode = code;
            sessionInfo.status = "PAIRING_READY";
            sessionInfo.errorMsg = null;
            log(`[Farketmez Systems | WA ${id}] Eşleştirme kodu hazır: ${code}`);
        } catch (err) {
            codeRequested = false;
            sessionInfo.status = "ERROR";
            sessionInfo.errorMsg = err.message || "Kod alınamadı.";
            log(`[Farketmez Systems | WA ${id}] Eşleştirme kodu hatası: ${sessionInfo.errorMsg}`);
        }
    };

    setTimeout(requestCode, 1500);
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        log(`[Farketmez Systems | WA ${id}] Durum: ${connection || "?"} | Kod: ${sessionInfo.pairingCode || "-"}`);

        if (connection === "connecting" && !codeRequested && pairingPhone) {
            setTimeout(requestCode, 800);
        }

        if (connection === "open") {
            sessionInfo.connected = true;
            sessionInfo.pairingCode = null;
            sessionInfo.qr = null;
            sessionInfo.errorMsg = null;
            sessionInfo.status = "CONNECTED";
            log(`[Farketmez Systems | WA ${id}] WhatsApp hesabı bağlandı.`);
        }

        if (connection === "close") {
            sessionInfo.connected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errMsg = lastDisconnect?.error?.message || "bilinmiyor";
            const loggedOut = statusCode === DisconnectReason.loggedOut;
            const restartRequired =
                statusCode === 515 ||
                (DisconnectReason.restartRequired && statusCode === DisconnectReason.restartRequired);

            log(`[Farketmez Systems | WA ${id}] Soket kapandı (statusCode: ${statusCode || "?"}, reason: ${errMsg}, loggedOut: ${loggedOut}, restartRequired: ${restartRequired})`);

            if (loggedOut) {
                sessionInfo.status = "LOGGED_OUT";
                sessionInfo.pairingCode = null;
                sessionInfo.errorMsg = "Oturum kapatıldı, tekrar Kod Al ile bağlan.";
                await stopWorker(id);
            } else if (restartRequired) {
                sessionInfo.status = "RECONNECTING";
                sessionInfo.pairingCode = null;
                sessionInfo.errorMsg = null;
                log(`[Farketmez Systems | WA ${id}] 515 yeniden başlatma istendi, oturum korunarak yeniden bağlanılıyor...`);
                setTimeout(() => {
                    if (waSessions.has(id) && !waSessions.get(id).connected) {
                        ensureWaConnection(id, { useQr: false });
                    }
                }, 1500);
            } else if (sessionInfo.pairingCode && sessionInfo.status === "PAIRING_READY") {
                sessionInfo.status = "ERROR";
                sessionInfo.errorMsg = `Eşleştirme reddedildi veya zaman aşımına uğradı (kod: ${statusCode || "?"}).`;
            } else {
                sessionInfo.status = "ERROR";
                if (!sessionInfo.errorMsg) {
                    sessionInfo.errorMsg = `Bağlantı kapandı (${statusCode || "hata"}). Tekrar Kod Al dene.`;
                }
            }
        }
    });

    return sessionInfo;
}

async function ensureWaConnection(id, options = {}) {
    const { pairingPhone = "", useQr = false } = options;

    const old = waSessions.get(id);
    if (old && old.sock) {
        try {
            old.sock.end(new Error("Reconnect"));
        } catch (e) {}
    }

    const sessionInfo = {
        id,
        sock: null,
        qr: null,
        pairingCode: null,
        errorMsg: null,
        connected: false,
        status: "CONNECTING"
    };
    waSessions.set(id, sessionInfo);

    if (pairingPhone) {
        return createPairingSocket(id, pairingPhone, sessionInfo);
    }

    if (useQr) {
        clearWaAuthFolder(id);
    }

    const authPath = getWaAuthPath(id);
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const socketConfig = await resolveWaSocketConfig(id);

    const sock = makeWASocket({
        auth: state,
        ...socketConfig
    });

    sessionInfo.sock = sock;
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && useQr) {
            try {
                sessionInfo.qr = await QRCode.toDataURL(qr);
                sessionInfo.status = "QR_READY";
                log(`[Farketmez Systems | WA ${id}] QR kod hazır.`);
            } catch (err) {
                sessionInfo.status = "ERROR";
                sessionInfo.errorMsg = err.message;
            }
        }

        if (connection === "open") {
            sessionInfo.connected = true;
            sessionInfo.qr = null;
            sessionInfo.pairingCode = null;
            sessionInfo.errorMsg = null;
            sessionInfo.status = "CONNECTED";
            log(`[Farketmez Systems | WA ${id}] WhatsApp hesabı bağlandı.`);
        }

        if (connection === "close") {
            sessionInfo.connected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errMsg = lastDisconnect?.error?.message || "bilinmiyor";
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            log(`[Farketmez Systems | WA ${id}] Soket kapandı (statusCode: ${statusCode || "?"}, reason: ${errMsg}, loggedOut: ${loggedOut})`);

            if (loggedOut) {
                sessionInfo.status = "LOGGED_OUT";
                sessionInfo.qr = null;
                sessionInfo.pairingCode = null;
                log(`[Farketmez Systems | WA ${id}] Oturum kapatıldı.`);
                await stopWorker(id);
            } else if (!useQr) {
                sessionInfo.status = "RECONNECTING";
                log(`[Farketmez Systems | WA ${id}] Bağlantı koptu (${statusCode || "?"}), yeniden bağlanılıyor...`);
                setTimeout(() => {
                    if (waSessions.has(id) && !waSessions.get(id).connected) {
                        ensureWaConnection(id, { useQr: false });
                    }
                }, 3000);
            }
        }
    });

    return sessionInfo;
}

async function stopWorker(id) {
    const w = workers.get(id);
    if (!w) return false;

    w.running = false;
    if (w.timer) {
        clearTimeout(w.timer);
        w.timer = null;
    }
    if (w.type === "userbot" && w.client) {
        try {
            await w.client.disconnect();
        } catch (e) {}
    }
    workers.delete(id);
    log(`[Farketmez Systems] Durduruldu: ${w.label}`);
    return true;
}

async function startSingleWorker(item, apiId, apiHash) {
    const id = String(item.id || "").trim();
    const mode = item.mode === "userbot" ? "userbot" : (item.mode === "whatsapp" ? "whatsapp" : "bot");
    const chatList = normalizeList(item.chatId, false);
    const messageList = normalizeList(item.messages, true);
    const waitSeconds = Math.max(1, Number(item.delay) || 3);

    if (!id) throw new Error("Geçersiz kart ID.");
    if (chatList.length === 0 || messageList.length === 0) {
        throw new Error("Hedef (Chat ID / Numara) veya mesaj havuzu boş.");
    }

    if (workers.has(id)) {
        await stopWorker(id);
    }

    const worker = {
        id,
        type: mode,
        label: item.name ? `[${mode.toUpperCase()}] ${item.name}` : `[${mode.toUpperCase()}] ${id}`,
        chatList,
        rawChatList: chatList,
        messageList,
        messageIndex: 0,
        waitSeconds,
        running: true,
        timer: null,
        bot: null,
        client: null,
        waId: null
    };

    if (mode === "bot") {
        const token = String(item.token || "").trim();
        if (!token) throw new Error("Bot token boş.");

        const bot = new TelegramBot(token, { polling: false });
        const me = await bot.getMe();
        worker.bot = bot;
        worker.label = `[BOT] @${me.username}`;
    } else if (mode === "userbot") {
        const sessionString = String(item.sessionString || "").trim();
        const finalApiId = Number(apiId || process.env.TG_API_ID);
        const finalApiHash = String(apiHash || process.env.TG_API_HASH || "").trim();

        if (!sessionString) throw new Error("Session string boş.");
        if (!finalApiId || !finalApiHash) throw new Error("API ID ve API Hash girilmeli.");

        const client = new TelegramClient(new StringSession(sessionString), finalApiId, finalApiHash, {
            connectionRetries: 5
        });
        await client.connect();
        const authorized = await client.isUserAuthorized();
        if (!authorized) {
            await client.disconnect();
            throw new Error("Session yetkili değil.");
        }
        const me = await client.getMe();
        const tag = me?.username ? `@${me.username}` : (me?.firstName || id);
        worker.client = client;
        worker.label = `[USER] ${tag}`;
        worker.chatList = chatList.map(parsePeer);
    } else if (mode === "whatsapp") {
        const waInfo = waSessions.get(id);
        if (!waInfo || !waInfo.connected || !waInfo.sock) {
            throw new Error("Önce numara kodu ile WhatsApp hesabına giriş yap.");
        }
        const jids = chatList.map(formatWaJid).filter(Boolean);
        if (jids.length === 0) throw new Error("Geçerli telefon numarası veya grup JID gir.");
        worker.waId = id;
        worker.chatList = jids;
    }

    workers.set(id, worker);
    log(`[Farketmez Systems] Başlatıldı: ${worker.label} (${worker.chatList.length} hedef, ${messageList.length} mesaj, ${waitSeconds} sn)`);

    async function cycle() {
        if (!worker.running) return;
        const msg = worker.messageList[worker.messageIndex];

        for (let i = 0; i < worker.chatList.length; i++) {
            if (!worker.running) break;
            const target = worker.chatList[i];
            const rawTarget = worker.rawChatList[i];

            try {
                if (worker.type === "bot") {
                    await worker.bot.sendMessage(target, msg);
                } else if (worker.type === "userbot") {
                    await worker.client.sendMessage(target, { message: msg });
                } else if (worker.type === "whatsapp") {
                    const waInfo = waSessions.get(worker.waId);
                    if (!waInfo || !waInfo.connected || !waInfo.sock) {
                        throw new Error("WhatsApp bağlantısı aktif değil.");
                    }
                    await waInfo.sock.sendMessage(target, { text: msg });
                }
                log(`${worker.label} -> ${rawTarget}: ${msg}`);
            } catch (err) {
                log(`Hata [${worker.label} -> ${rawTarget}]: ${err.message}`);
            }
        }

        worker.messageIndex = (worker.messageIndex + 1) % worker.messageList.length;
        if (worker.running) {
            worker.timer = setTimeout(cycle, worker.waitSeconds * 1000);
        }
    }

    worker.timer = setTimeout(cycle, waitSeconds * 1000);
    return { id, label: worker.label };
}

/* ================= ADMIN & ÜYELİK ROTALARI ================= */

app.post("/auth/login", (req, res) => {
    const key = String(req.body?.key || "").trim();
    const admin = findAdminByKey(key);
    if (admin) {
        return res.json({
            status: "ok",
            role: "admin",
            admin: { id: admin.id, name: admin.name }
        });
    }

    const member = findMemberByKey(key);
    if (member) {
        if (member.blocked) {
            return res.json({
                status: "error",
                blocked: true,
                message: "Bu üye key'i admin tarafından engellenmiş."
            });
        }
        return res.json({
            status: "ok",
            role: "member",
            member: {
                id: member.id,
                cardId: member.cardId,
                name: member.name,
                key: member.key,
                sessionString: member.sessionString || "",
                chatId: member.chatId || "",
                messages: member.messages || "",
                delay: member.delay || 3,
                blocked: false
            }
        });
    }

    return res.json({ status: "error", message: "Key bulunamadı." });
});

app.post("/admin/add", requireAdmin, (req, res) => {
    const name = String(req.body?.name || "Yeni Admin").trim();
    const customKey = String(req.body?.key || "").trim();
    const db = readAuthDb();

    const newKey = customKey || generateKey("ADM");
    if (db.admins.some((a) => a.key === newKey) || db.members.some((m) => m.key === newKey)) {
        return res.json({ status: "error", message: "Bu key zaten kullanımda." });
    }

    const newAdmin = {
        id: `admin-${Date.now()}`,
        name,
        key: newKey,
        addedBy: req.admin.id,
        createdAt: new Date().toISOString()
    };
    db.admins.push(newAdmin);
    writeAuthDb(db);
    log(`[Farketmez Systems | ADMIN] Yeni admin eklendi: ${newAdmin.name} (${newAdmin.id})`);
    res.json({ status: "ok", admin: newAdmin });
});

app.post("/admin/keys/create", requireAdmin, (req, res) => {
    const name = String(req.body?.name || "Üye").trim();
    const customKey = String(req.body?.key || "").trim();
    const sessionString = String(req.body?.sessionString || "").trim();
    const chatId = String(req.body?.chatId || "").trim();
    const messages = String(req.body?.messages || "").trim();
    const delay = Math.max(1, Number(req.body?.delay) || 3);

    const db = readAuthDb();
    const key = customKey || generateKey("FKZ");

    if (db.admins.some((a) => a.key === key) || db.members.some((m) => m.key === key)) {
        return res.json({ status: "error", message: "Bu key zaten mevcut." });
    }

    const memberId = `member-${Date.now()}`;
    const cardId = `userbot-${memberId}`;

    const member = {
        id: memberId,
        cardId,
        name,
        key,
        sessionString,
        chatId,
        messages,
        delay,
        blocked: false,
        createdBy: req.admin.id,
        createdAt: new Date().toISOString()
    };

    db.members.push(member);
    writeAuthDb(db);
    upsertMemberCardInConfig(member);
    log(`[Farketmez Systems | ADMIN] Üye key oluşturuldu: ${name} -> ${key}`);

    res.json({ status: "ok", member });
});

app.post("/admin/keys/update", requireAdmin, (req, res) => {
    const targetKey = String(req.body?.key || "").trim();
    const db = readAuthDb();
    const member = db.members.find((m) => m.key === targetKey || m.id === targetKey);
    if (!member) {
        return res.json({ status: "error", message: "Üye bulunamadı." });
    }

    if (req.body.name !== undefined) member.name = String(req.body.name || "").trim() || member.name;
    if (req.body.sessionString !== undefined) member.sessionString = String(req.body.sessionString || "").trim();
    if (req.body.chatId !== undefined) member.chatId = String(req.body.chatId || "").trim();
    if (req.body.messages !== undefined) member.messages = String(req.body.messages || "").trim();
    if (req.body.delay !== undefined) member.delay = Math.max(1, Number(req.body.delay) || 3);

    writeAuthDb(db);
    upsertMemberCardInConfig(member);
    log(`[Farketmez Systems | ADMIN] Üye verileri güncellendi: ${member.name} (${member.key})`);
    res.json({ status: "ok", member });
});

app.post("/admin/keys/block", requireAdmin, (req, res) => {
    const key = String(req.body?.key || "").trim();
    const blocked = req.body?.blocked !== undefined ? Boolean(req.body.blocked) : true;

    const db = readAuthDb();
    const member = db.members.find((m) => m.key === key || m.id === key);
    if (!member) {
        return res.json({ status: "error", message: "Üye key bulunamadı." });
    }

    member.blocked = blocked;
    writeAuthDb(db);

    if (blocked) {
        stopWorker(member.cardId);
    }

    log(`[Farketmez Systems | ADMIN] ${member.name} (${member.key}) durumu: ${blocked ? "ENGELLENDİ" : "ENGEL KALDIRILDI"}`);
    res.json({ status: "ok", member });
});

app.get("/admin/overview", requireAdmin, (req, res) => {
    const db = readAuthDb();
    res.json({
        status: "ok",
        admins: db.admins.map((a) => ({ id: a.id, name: a.name, key: a.key, createdAt: a.createdAt })),
        members: db.members
    });
});

app.get("/member/me", requireMember, (req, res) => {
    res.json({ status: "ok", member: req.member });
});

app.post("/member/update", requireMember, (req, res) => {
    const db = readAuthDb();
    const target = db.members.find((m) => m.key === req.member.key);
    if (!target) {
        return res.json({ status: "error", message: "Üye bulunamadı." });
    }
    if (target.blocked) {
        return res.status(403).json({ status: "error", message: "Engellenmiş key güncellenemez." });
    }

    if (req.body.name !== undefined) target.name = String(req.body.name || "").trim() || target.name;
    if (req.body.sessionString !== undefined) target.sessionString = String(req.body.sessionString || "").trim();
    if (req.body.chatId !== undefined) target.chatId = String(req.body.chatId || "").trim();
    if (req.body.messages !== undefined) target.messages = String(req.body.messages || "").trim();
    if (req.body.delay !== undefined) target.delay = Math.max(1, Number(req.body.delay) || 3);

    writeAuthDb(db);
    const card = upsertMemberCardInConfig(target);
    log(`[Farketmez Systems | ÜYE] ${target.name} ayarlarını güncelledi.`);

    res.json({ status: "ok", member: target, card });
});

app.post("/member/start", requireMember, async (req, res) => {
    try {
        const cfg = readSavedConfig();
        const item = {
            id: req.member.cardId,
            mode: "userbot",
            name: req.member.name,
            sessionString: req.body?.sessionString !== undefined ? req.body.sessionString : req.member.sessionString,
            chatId: req.body?.chatId !== undefined ? req.body.chatId : req.member.chatId,
            messages: req.body?.messages !== undefined ? req.body.messages : req.member.messages,
            delay: req.body?.delay !== undefined ? req.body.delay : req.member.delay
        };
        const info = await startSingleWorker(item, cfg.apiId, cfg.apiHash);
        res.json({ status: "started", ...info });
    } catch (err) {
        log(`Üye başlatma hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

app.post("/member/stop", requireMember, async (req, res) => {
    await stopWorker(req.member.cardId);
    res.json({ status: "stopped", id: req.member.cardId });
});

/* ================= GENEL & WHATSAPP ROTALARI ================= */

app.get("/config", (req, res) => {
    res.json(readSavedConfig());
});

app.post("/config", (req, res) => {
    try {
        const saved = writeSavedConfig(req.body || {});
        res.json({ status: "saved", config: saved });
    } catch (err) {
        res.status(500).json({ status: "error", message: err.message });
    }
});

app.post("/wa/connect", async (req, res) => {
    try {
        const id = String(req.body.id || "").trim();
        const rawPhone = String(req.body.phone || "").trim();
        const useQr = Boolean(req.body.useQr);

        if (!id) return res.json({ status: "error", message: "Geçersiz kart ID." });

        if (!useQr) {
            const pairingPhone = cleanPhoneForPairing(rawPhone);
            if (pairingPhone.length < 10) {
                const msg = "Geçerli numara gir (örn: 905551234567).";
                waSessions.set(id, {
                    id,
                    sock: null,
                    qr: null,
                    pairingCode: null,
                    errorMsg: msg,
                    connected: false,
                    status: "ERROR"
                });
                log(`[Farketmez Systems | WA ${id}] ${msg}`);
                return res.json({ status: "error", message: msg });
            }

            await ensureWaConnection(id, { pairingPhone, useQr: false });
            return res.json({ status: "pairing_started", id });
        }

        await ensureWaConnection(id, { pairingPhone: "", useQr: true });
        return res.json({ status: "qr_started", id });
    } catch (err) {
        log(`WhatsApp bağlanma hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

app.post("/wa/groups", async (req, res) => {
    try {
        const id = String(req.body.id || "").trim();
        const waInfo = waSessions.get(id);

        if (!waInfo || !waInfo.connected || !waInfo.sock) {
            return res.json({
                status: "error",
                message: "Önce WhatsApp hesabına giriş yapmalısın."
            });
        }

        const groupsObj = await waInfo.sock.groupFetchAllParticipating();
        const groups = Object.values(groupsObj || {})
            .map((g) => ({
                jid: g.id,
                subject: g.subject || "İsimsiz Grup",
                size: g.participants ? g.participants.length : 0
            }))
            .sort((a, b) => a.subject.localeCompare(b.subject, "tr"));

        log(`[Farketmez Systems | WA ${id}] ${groups.length} grup listelendi.`);
        res.json({ status: "ok", groups });
    } catch (err) {
        log(`WhatsApp grup listeleme hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

app.post("/start-one", async (req, res) => {
    try {
        const { item, apiId, apiHash } = req.body;
        const info = await startSingleWorker(item, apiId, apiHash);
        res.json({ status: "started", ...info });
    } catch (err) {
        log(`Başlatma hatası: ${err.message}`);
        res.json({ status: "error", message: err.message });
    }
});

app.post("/stop-one", async (req, res) => {
    const { id } = req.body;
    await stopWorker(String(id || ""));
    res.json({ status: "stopped", id });
});

app.post("/stop-all", async (req, res) => {
    const ids = Array.from(workers.keys());
    for (const id of ids) {
        await stopWorker(id);
    }
    log("[Farketmez Systems] Tüm aktif birimler durduruldu.");
    res.json({ status: "stopped_all" });
});

app.get("/logs", (req, res) => {
    const activeIds = Array.from(workers.keys());
    const waStates = {};
    for (const [id, info] of waSessions.entries()) {
        waStates[id] = {
            status: info.status,
            connected: info.connected,
            qr: info.qr,
            pairingCode: info.pairingCode,
            errorMsg: info.errorMsg
        };
    }
    res.json({ brand: "Farketmez Systems", theme: "gray", logs, activeIds, waStates });
});

app.get("/", (req, res) => {
    const htmlPath = path.join(__dirname, "public", "index.html");
    if (fs.existsSync(htmlPath)) {
        return res.sendFile(htmlPath);
    }
    res.status(404).send("public/index.html bulunamadı.");
});

process.on("uncaughtException", (err) => {
    log(`[Farketmez Systems | CRASH KORUMASI] uncaughtException: ${err.message}`);
});

process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    log(`[Farketmez Systems | CRASH KORUMASI] unhandledRejection: ${msg}`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
    log(`Farketmez Systems server çalışıyor: ${PORT}`);
});
