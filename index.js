const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadContentFromMessage,
    jidNormalizedUser,
    generateWAMessageFromContent,
    prepareWAMessageMedia,
    proto
} = require('@whiskeysockets/baileys');
const gate = require('./bot_settings');

const pino = require('pino');
const fs = require('fs');
const path = require('path');
const { exec, fork } = require('child_process');
const crypto = require('crypto');
const fetch = require('node-fetch');
const { htmlToWhatsApp } = require('./html_format');

// إظهار أي خطأ بدل ما يطفي البوت بصمت
process.on('unhandledRejection', err =>
    console.error('❌ unhandledRejection:', err));
process.on('uncaughtException', err =>
    console.error('❌ uncaughtException:', err));

let ffmpegPath = 'ffmpeg';
try {
    ffmpegPath = require('ffmpeg-static');
} catch {}

const CONFIG_FILE = path.join(__dirname, 'config.json');

let config = {
    BOT_NUMBER: '',
    PRIMARY_DEV: []
};

if (fs.existsSync(CONFIG_FILE)) {
    try {
        config = {
            ...config,
            ...require(CONFIG_FILE)
        };
    } catch (err) {
        console.error('❌ خطأ في قراءة config.json:', err.message);
    }
}

const BOT_NAME = '𝑩𝑳𝑨𝑪𝑲🩸𝑩𝑶𝑻';
const CHANNEL_JID = '120363412637134657@newsletter';
const CHANNEL_NAME = '𝐁𝐋⩔𝐂𝐊';
const CHANNEL_URL = 'https://whatsapp.com/channel/0029Vb8uqCoI7BeOMuvcot2o';
const DEFAULT_REACTION = '☕️';
const IS_SUBBOT = !!process.env.BLACK_SUBBOT_SESSION;
const SUBBOT_ID = process.env.BLACK_SUBBOT_SESSION || '';
const SUBBOT_ROOT = path.join(__dirname, 'subbots');
const SUBBOT_INDEX = path.join(__dirname, 'subbots.json');
const subbotProcesses = new Map();
let activeMainSocket = null;

function readSubbotIndex() {
    try { const data = JSON.parse(fs.readFileSync(SUBBOT_INDEX, 'utf8')); return Array.isArray(data) ? data : []; }
    catch { return []; }
}
function writeSubbotIndex(rows) {
    fs.writeFileSync(SUBBOT_INDEX, JSON.stringify(rows, null, 2), 'utf8');
}

const BOT_TZ = 'Africa/Casablanca';

// ==========================================
// 🖼️ صور القوائم (عشوائية، وتتكرر إذا القوائم أكثر من الصور)
// ==========================================
const MENU_IMAGES = [
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/4aa3c9e6f645d797cc0aed9550d3391a.webp.jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/3e609f50b3d53c0899c693028abcdbb2.jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/f5ad8027a185ecc844e623d06fff795d.jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/f232dba4c7fbb69459dbb43e53a9712e.webp%20(1).jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/c29e405555da811956c9f84343211a86.webp%20(1).jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/c1140302d510051deaa8ea8ad827e48c.jpg',
    'https://raw.githubusercontent.com/anasjapan2111-prog/Black-bot/refs/heads/main/4f26753050593ed873b9be73e5b709ab.webp.jpg'
];

const imageCache = new Map();   // url -> Buffer
let imageBag = [];              // "كيس" عشوائي: كل الصور تُستخدم قبل ما تتكرر

function nextImageUrl() {
    if (!imageBag.length) {
        imageBag = [...MENU_IMAGES].sort(() => Math.random() - 0.5);
    }
    return imageBag.pop();
}

async function getMenuImage() {
    for (let i = 0; i < MENU_IMAGES.length; i++) {
        const url = nextImageUrl();
        try {
            if (imageCache.has(url)) return imageCache.get(url);
            const res = await fetch(url, { timeout: 15000 });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const buf = Buffer.from(await res.arrayBuffer());
            imageCache.set(url, buf);
            return buf;
        } catch (err) {
            console.error('⚠️ تعذر تحميل صورة القائمة:', err.message);
        }
    }
    return null;
}

function formatUptime() {
    const t = process.uptime();
    const h = String(Math.floor(t / 3600)).padStart(2, '0');
    const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
    const sec = String(Math.floor(t % 60)).padStart(2, '0');
    return `${h}:${m}:${sec}`;
}


// ==========================================
// 🧹 تنظيف وتحويل JID
// ==========================================

function cleanJid(jid) {
    if (!jid) return '';

    const str = String(jid).trim();

    // رقم مجرد بدون @ (مثل 212677604963 في config.json):
    // jidNormalizedUser يرجع فاضي له، فنبنيه يدوياً
    if (!str.includes('@')) {
        const digits = str.replace(/\D/g, '');
        return digits ? `${digits}@s.whatsapp.net` : '';
    }

    try {
        const normalized = jidNormalizedUser(str);
        const isLid = normalized.includes('@lid');
        const user = normalized.split(':')[0].split('@')[0];

        if (!user) return '';

        // لو أصلاً LID يضل @lid ولا نحوله لرقم
        return isLid
            ? `${user}@lid`
            : `${user}@s.whatsapp.net`;

    } catch {
        const digits = str.replace(/\D/g, '');

        return digits
            ? `${digits}@s.whatsapp.net`
            : '';
    }
}


// ==========================================
// 👑 نظام المطورين
// ==========================================

const DEVELOPERS_FILE = path.join(__dirname, 'developers.json');

function loadDevelopers() {
    const developers = [];

    // المطورين الموجودين في config.json
    if (Array.isArray(config.PRIMARY_DEV)) {
        developers.push(...config.PRIMARY_DEV);
    } else if (config.PRIMARY_DEV) {
        developers.push(config.PRIMARY_DEV);
    }

    // قراءة developers.json
    if (fs.existsSync(DEVELOPERS_FILE)) {
        try {
            const data = JSON.parse(
                fs.readFileSync(DEVELOPERS_FILE, 'utf8')
            );

            if (Array.isArray(data)) {
                developers.push(...data);
            }

            else if (
                data &&
                Array.isArray(data.developers)
            ) {
                developers.push(...data.developers);
            }

            else if (
                data &&
                Array.isArray(data.DEVELOPERS)
            ) {
                developers.push(...data.DEVELOPERS);
            }

        } catch (err) {
            console.error(
                '❌ خطأ في قراءة developers.json:',
                err.message
            );
        }
    }

    // إضافة رقم البوت
    if (config.BOT_NUMBER) {
        developers.push(config.BOT_NUMBER);
    }

    return [
        ...new Set(
            developers
                .filter(Boolean)
                .map(cleanJid)
                .filter(Boolean)
        )
    ];
}

let DEVELOPERS = loadDevelopers();

console.log(
    '👑 المطورون:',
    DEVELOPERS
        .map(jid => jid.split('@')[0])
        .join(', ')
);


// ==========================================
// 👑 النخبة
// ==========================================

const ELITES_FILE = path.join(__dirname, 'elites.json');


// ==========================================
// 🔧 حالة البوت
// ==========================================

const state = {
    ELITES: [],
    IS_BOT_OFF: false,
    IS_PROTECTION_ON: true,
    DEV_REACTIONS: {},
    STICKER_TRACKER: {}
};


// ==========================================
// 💬 رسائل التحرش
// ==========================================

const FLIRT_MESSAGES = [
    'يا جميل انت، يمنع الجمال الفتاك هذا في القروب! 🌺🔥',
    'شنو الكاريزما هذه كاملة يا حلو؟ 😉✨',
    'جمالك زاد عن حده، أظن لازم نرفع عليك قضية حظر! 👁️‍🗨️❤️',
    'ليش زعلان والقمر طالع من الشاشة عندك؟ 🌙😍',
    'يا ريت كل المنسوجات في العالم بنعومة كلامك وطلتك! 🍷✨',
    'من وين جايب كل هاللطافة والجاذبية؟ 😉🔥'
];


// ==========================================
// 👥 المشاركين
// ==========================================

// خريطة LID -> رقم الهاتف (عشان المطور يتعرف عليه حتى لو واتساب أرسله كـ LID)
const LID_MAP = new Map();

const jidUser = j => String(j || '').split('@')[0].split(':')[0];

function expandIds(ids) {
    const out = new Set(ids);
    for (const id of ids) {
        const phone = LID_MAP.get(jidUser(id));
        if (phone) out.add(phone + '@s.whatsapp.net');
    }
    return [...out];
}

function getParticipantJids(participant) {
    if (!participant) return [];

    return expandIds([
        participant.id,
        participant.phoneNumber,
        participant.jid,
        participant.pn,
        participant.lid
    ]
        .filter(Boolean)
        .map(cleanJid));
}

async function learnLids(sock, key, participants = []) {
    try {
        for (const p of participants) {
            const lid = [p.id, p.lid].find(x => x && String(x).endsWith('@lid'));
            const pn = [p.phoneNumber, p.jid, p.pn, p.id]
                .find(x => x && String(x).endsWith('@s.whatsapp.net'));
            if (lid && pn) LID_MAP.set(jidUser(lid), jidUser(pn));
        }

        const raw = key?.participant;
        if (raw && String(raw).endsWith('@lid') && !LID_MAP.has(jidUser(raw))) {
            const alt = [key.participantAlt, key.participantPn, key.senderPn, key.remoteJidAlt]
                .find(x => x && String(x).endsWith('@s.whatsapp.net'));
            if (alt) {
                LID_MAP.set(jidUser(raw), jidUser(alt));
            } else {
                const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(raw);
                if (pn) LID_MAP.set(jidUser(raw), jidUser(pn));
            }
        }

        if (sock.user?.lid && sock.user?.id) {
            LID_MAP.set(jidUser(sock.user.lid), jidUser(sock.user.id));
        }
    } catch {}
}

function findParticipant(participants, jid) {
    if (!jid) return null;

    const normalized = cleanJid(jid);

    return participants.find(p =>
        getParticipantJids(p).includes(normalized)
    ) || null;
}

function getActionJid(participant, fallback = '') {
    if (!participant) return cleanJid(fallback);

    return cleanJid(
        participant.phoneNumber ||
        participant.id ||
        participant.lid ||
        fallback
    );
}

function getMentionJid(participant, fallback = '') {
    if (!participant) return cleanJid(fallback);

    return cleanJid(
        participant.phoneNumber ||
        participant.id ||
        participant.lid ||
        fallback
    );
}


// ==========================================
// 👑 التحقق من المطور
// ==========================================

// مقارنة بجزء الرقم فقط (تتجاهل @s.whatsapp.net / @lid / :device)
function matchesList(ids, list) {
    const users = new Set(
        list.map(jidUser).filter(Boolean)
    );
    return ids.some(id => users.has(jidUser(id)));
}

function isPrimaryDev(participant, jid, fromMe = false) {
    if (fromMe) return true;

    const ids = participant
        ? getParticipantJids(participant)
        : expandIds([cleanJid(jid)]);

    return matchesList(ids, DEVELOPERS);
}


// ==========================================
// 👑 المطور أو النخبة
// ==========================================

function isDevOrElite(participant, jid, fromMe = false) {
    if (fromMe) return true;

    const ids = participant
        ? getParticipantJids(participant)
        : expandIds([cleanJid(jid)]);

    return (
        matchesList(ids, DEVELOPERS) ||
        matchesList(ids, state.ELITES)
    );
}

function isDevOrEliteJid(jid) {
    if (!jid) return false;

    const ids = expandIds([cleanJid(jid)]);

    return (
        matchesList(ids, DEVELOPERS) ||
        matchesList(ids, state.ELITES)
    );
}


// ==========================================
// 🔤 تطبيع النص
// ==========================================

function normalizeText(str) {
    if (!str) return '';

    return str
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .toLowerCase()
        .trim();
}


// ==========================================
// 👑 تحميل النخبة
// ==========================================

function loadElites() {
    try {
        if (!fs.existsSync(ELITES_FILE)) {
            fs.writeFileSync(
                ELITES_FILE,
                '[]',
                'utf8'
            );

            return [];
        }

        const data = JSON.parse(
            fs.readFileSync(
                ELITES_FILE,
                'utf8'
            )
        );

        return Array.isArray(data)
            ? data.map(cleanJid).filter(Boolean)
            : [];

    } catch {
        return [];
    }
}


// ==========================================
// 💾 حفظ النخبة
// ==========================================

function saveElites() {
    try {
        fs.writeFileSync(
            ELITES_FILE,
            JSON.stringify(
                [...new Set(state.ELITES)],
                null,
                2
            ),
            'utf8'
        );

    } catch (e) {
        console.error(
            '❌ تعذر حفظ قائمة النخبة:',
            e.message
        );
    }
}


// ==========================================
// 🧩 تحميل Plugins
// ==========================================

function loadPlugins() {
    const dir = path.join(
        __dirname,
        'plugins'
    );

    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, {
            recursive: true
        });
    }

    const files = fs.readdirSync(dir)
        .filter(file =>
            file.endsWith('.js')
        )
        .sort();

    const plugins = [];

    for (const file of files) {
        try {
            delete require.cache[
                require.resolve(
                    path.join(dir, file)
                )
            ];

            const plugin = require(
                path.join(dir, file)
            );

            if (
                plugin &&
                (
                    typeof plugin.run === 'function' ||
                    typeof plugin.privateRun === 'function'
                )
            ) {
                plugins.push({
                    ...plugin,
                    file
                });
            }

        } catch (err) {
            console.error(
                `❌ تعذر تحميل Plugin ${file}:`,
                err.message
            );
        }
    }

    console.log(
        `🧩 تم تحميل ${plugins.length} Plugins.`
    );

    return plugins;
}

const PLUGINS = loadPlugins();


// ==========================================
// 💬 رسائل الخاص: أي Plugin فيه privateRun(pctx) يستقبلها
// (pctx: sock, msg, from, isDev, DEVELOPERS, BOT_NAME, config, state)
// ==========================================

async function runPrivatePlugins(sock, msg, from, callbacks = {}) {
    if (!PLUGINS.some(p => typeof p.privateRun === 'function')) return;

    try {
        // تعلّم الرقم الحقيقي لو المحادثة بصيغة LID
        await learnLids(sock, { ...msg.key, participant: from }, []);

        // 🔒 الخاص: البوت يرد على المطور الأساسي فقط (حتى النخبة يُتجاهلون بصمت)
        // لإعادة الرد للجميع: ضع "DM_ALL_USERS": true في config.json
        const isPrimaryDm =
            !!msg.key.fromMe ||
            [from, msg.key.remoteJidAlt, msg.key.senderPn]
                .filter(Boolean)
                .some(j => isPrimaryDev(null, j, false));
        if (!isPrimaryDm && config.DM_ALL_USERS !== true) return;

        const isDev =
            !!msg.key.fromMe ||
            isDevOrEliteJid(from) ||
            isDevOrEliteJid(msg.key.remoteJidAlt) ||
            isDevOrEliteJid(msg.key.senderPn);

        const pctx = {
            sock, msg, from, isDev,
            DEVELOPERS, BOT_NAME, config, state,
            cleanJid, isDevOrEliteJid, normalizeText,
            isPrimary: isPrimaryDev(null, from, !!msg.key.fromMe),
            startSubbot: callbacks.startSubbot,
            sendSubbotSelfMessage: callbacks.sendSubbotSelfMessage,
            sendSelfMessage: callbacks.sendSelfMessage,
            loadBroadcastGroups: callbacks.loadBroadcastGroups,
            saveBroadcastGroups: callbacks.saveBroadcastGroups,
            sendSubbotBroadcast: callbacks.sendSubbotBroadcast
        };

        for (const plugin of PLUGINS) {
            if (typeof plugin.privateRun !== 'function') continue;

            try {
                if (await plugin.privateRun(pctx)) return;
            } catch (err) {
                console.error(
                    `❌ خطأ في Plugin (خاص) ${plugin.name || plugin.file}:`,
                    err
                );
            }
        }
    } catch (err) {
        console.error('❌ خطأ في رسائل الخاص:', err);
    }
}


// ==========================================
// 🚀 تشغيل البوت
// ==========================================

async function startBot() {

    state.ELITES = loadElites();

    if (
        !fs.existsSync(
            path.join(__dirname, 'sessions')
        )
    ) {
        fs.mkdirSync(
            path.join(__dirname, 'sessions'),
            { recursive: true }
        );
    }

    const authDir = IS_SUBBOT
        ? path.join(SUBBOT_ROOT, SUBBOT_ID, 'sessions')
        : path.join(__dirname, 'sessions');
    fs.mkdirSync(authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);

    const { version } =
        await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: authState,
        printQRInTerminal: false,
        syncFullHistory: false,
        logger: pino({
            level: 'silent'
        }),
        browser: [
            'Mac OS',
            'Safari',
            '17.0.0'
        ]
    });

    if (!IS_SUBBOT) activeMainSocket = sock;

    // 🧾 دعم HTML: أي نص يرسله البوت تُحوَّل وسومه (<b> <i> <code> <a> ...) إلى تنسيق واتساب
    const rawSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = (jid, content, options) => {
        if (content && typeof content === 'object') {
            if (typeof content.text === 'string') content = { ...content, text: htmlToWhatsApp(content.text) };
            if (typeof content.caption === 'string') content = { ...content, caption: htmlToWhatsApp(content.caption) };
        }
        return rawSendMessage(jid, content, options);
    };

    // Sub-bot worker: request a real WhatsApp pairing code only after Baileys is ready.
    if (IS_SUBBOT) {
        let pairingRequested = false;
        const phone = String(process.env.BLACK_SUBBOT_PHONE || '').replace(/\D/g, '');
        sock.ev.on('connection.update', async update => {
            if (update.qr && phone && !authState.creds.registered && !pairingRequested) {
                pairingRequested = true;
                try {
                    // رمز ربط ثابت (افتراضي BLACKBOT) — يجب أن يكون 8 أحرف/أرقام
                    const custom = String(config.PAIRING_CODE || 'BLACKBOT').toUpperCase().replace(/[^A-Z0-9]/g, '');
                    let code;
                    try {
                        code = custom.length === 8
                            ? await sock.requestPairingCode(phone, custom)
                            : await sock.requestPairingCode(phone);
                    } catch (customErr) {
                        console.error('Custom pairing code failed, using random code:', customErr.message);
                        code = await sock.requestPairingCode(phone);   // احتياطي: رمز عشوائي حقيقي
                    }
                    if (process.send) process.send({ type: 'pairing-code', code, phone, sessionId: SUBBOT_ID });
                } catch (err) {
                    if (process.send) process.send({ type: 'pairing-error', error: err.message, sessionId: SUBBOT_ID });
                    console.error('Pairing code error:', err.message);
                }
            }
        });
        process.removeAllListeners('message');
        process.on('message', async payload => {
            if (!payload || typeof payload !== 'object') return;
            if (payload.type === 'self-message') {
                const selfJid = cleanJid(sock.user?.id || sock.user?.jid);
                if (selfJid && typeof payload.text === 'string') {
                    await sock.sendMessage(selfJid, { text: payload.text.slice(0, 3000) }).catch(err => console.error('Subbot self-message:', err.message));
                }
            }
            if (payload.type === 'broadcast') {
                const text = String(payload.text || '').slice(0, 1000);
                if (!text) return;
                const allowed = loadBroadcastGroups();
                const groups = await sock.groupFetchAllParticipating().catch(() => ({}));
                for (const jid of Object.keys(groups || {})) {
                    if (!allowed.has(jid)) continue;
                    await sock.sendMessage(jid, { text }).catch(() => {});
                    await new Promise(resolve => setTimeout(resolve, 1800));
                }
            }
        });
    }

    function loadBroadcastGroups() {
        const file = IS_SUBBOT
            ? path.join(SUBBOT_ROOT, SUBBOT_ID, 'broadcast_groups.json')
            : path.join(__dirname, 'broadcast_groups.json');
        try { return new Set(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return new Set(); }
    }
    function saveBroadcastGroups(groups) {
        const file = IS_SUBBOT
            ? path.join(SUBBOT_ROOT, SUBBOT_ID, 'broadcast_groups.json')
            : path.join(__dirname, 'broadcast_groups.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify([...groups], null, 2), 'utf8');
    }

    function spawnSubbot(phone, requesterJid, opts = {}) {
        if (IS_SUBBOT) throw new Error('لا يمكن إنشاء Sub-Bot من نسخة فرعية.');
        const digits = String(phone || '').replace(/\D/g, '');
        const requesterNumber = jidUser(cleanJid(requesterJid));
        if (!opts.trustedNumber && requesterNumber && requesterNumber !== digits) throw new Error('لأمان الحساب، يجب أن يكون الرقم هو نفس رقم واتساب الذي طلب التنصيب.');
        if (digits.length < 8 || digits.length > 15) throw new Error('رقم الهاتف غير صحيح. أرسله مع مفتاح الدولة، أرقام فقط.');
        const rows = readSubbotIndex();
        if (rows.some(row => row.phone === digits)) throw new Error('هذا الرقم لديه نسخة Sub-Bot مسجلة بالفعل.');
        const maxSubbots = Math.max(1, Math.min(50, Number(config.MAX_SUBBOTS || 25)));
        if (rows.length >= maxSubbots) throw new Error(`وصل النظام إلى الحد الحالي (${maxSubbots} نسخة)، ويمكن للمطور رفعه من config.json حسب قدرة السيرفر.`);
        const id = crypto.randomUUID();
        fs.mkdirSync(path.join(SUBBOT_ROOT, id), { recursive: true });
        rows.push({ id, phone: digits, requestedBy: cleanJid(requesterJid), createdAt: new Date().toISOString() });
        writeSubbotIndex(rows);
        const child = fork(__filename, [], {
            env: { ...process.env, BLACK_SUBBOT_SESSION: id, BLACK_SUBBOT_PHONE: digits },
            stdio: ['ignore', 'ignore', 'ignore', 'ipc']
        });
        subbotProcesses.set(id, child);
        child.on('message', async data => {
            if (data?.type === 'pairing-code') {
                const target = opts.replyJid || requesterJid;
                const mention = opts.mentionJid ? [opts.mentionJid] : [];
                const code = String(data.code || '');
                const text =
                    `🔐 *رمز ربط BLACK BOT*\n\n` +
                    `${mention.length ? '👤 @' + mention[0].split('@')[0].split(':')[0] + '\n' : ''}` +
                    `الرمز: *${code}*\n\n` +
                    `1️⃣ اضغط زر *نسخ الكود* بالأسفل\n` +
                    `2️⃣ واتساب ← الأجهزة المرتبطة ← ربط جهاز ← *الربط برقم الهاتف*\n` +
                    `3️⃣ الصق الرمز\n\n` +
                    `⏳ الرمز ينتهي بسرعة، لازم تكون على رقمك نفسه.`;
                const s2 = activeMainSocket || sock;
                try {
                    const interactiveMessage = proto.Message.InteractiveMessage.fromObject({
                        body: { text },
                        footer: { text: '꧁ 👑 𝑩𝒍𝒂𝒄𝒌🩸 ꧂' },
                        nativeFlowMessage: {
                            buttons: [{
                                name: 'cta_copy',
                                buttonParamsJson: JSON.stringify({ display_text: '📋 نسخ الكود', id: 'copy_pair_code', copy_code: code })
                            }],
                            messageParamsJson: ''
                        },
                        contextInfo: mention.length ? { mentionedJid: mention } : {}
                    });
                    const generated = generateWAMessageFromContent(
                        target,
                        { viewOnceMessage: { message: { interactiveMessage } } },
                        { userJid: s2.user?.id, quoted: opts.quoted || undefined }
                    );
                    await s2.relayMessage(target, generated.message, { messageId: generated.key.id });
                } catch (btnErr) {
                    // لو فشل الزر نرسل الرمز كنص عادي
                    await s2.sendMessage(target, { text, mentions: mention }, opts.quoted ? { quoted: opts.quoted } : undefined).catch(() => {});
                }
            } else if (data?.type === 'pairing-error') {
                await (activeMainSocket || sock).sendMessage(opts.replyJid || requesterJid, { text: `❌ تعذر إنشاء رمز الاقتران: ${data.error}` }, opts.quoted ? { quoted: opts.quoted } : undefined).catch(() => {});
            }
        });
        child.on('exit', () => subbotProcesses.delete(id));
        return id;
    }

    // فك تنصيب: يوقف نسخة الرقم ويحذف ملفاتها من الفهرس
    function removeSubbot(phone) {
        if (IS_SUBBOT) throw new Error('لا يمكن من نسخة فرعية.');
        const digits = String(phone || '').replace(/\D/g, '');
        const rows = readSubbotIndex();
        const row = rows.find(r => r.phone === digits);
        if (!row) return null;
        const child = subbotProcesses.get(row.id);
        if (child) {
            try { child.kill('SIGTERM'); } catch (_) {}
            subbotProcesses.delete(row.id);
        }
        writeSubbotIndex(rows.filter(r => r.id !== row.id));
        try { fs.rmSync(path.join(SUBBOT_ROOT, row.id), { recursive: true, force: true }); } catch (_) {}
        return row;
    }

    function sendSubbotSelfMessage(text) {
        for (const child of subbotProcesses.values()) child.send({ type: 'self-message', text });
    }
    function sendSubbotBroadcast(text) {
        for (const child of subbotProcesses.values()) child.send({ type: 'broadcast', text });
    }

    // Start saved Sub-Bots again after the main process restarts.
    if (!IS_SUBBOT) {
        for (const row of readSubbotIndex()) {
            if (subbotProcesses.has(row.id)) continue;
            const child = fork(__filename, [], {
                env: { ...process.env, BLACK_SUBBOT_SESSION: row.id },
                stdio: ['ignore', 'ignore', 'ignore', 'ipc']
            });
            subbotProcesses.set(row.id, child);
            child.on('exit', () => subbotProcesses.delete(row.id));
        }
    }


    // ==========================================
    // 📢 إرسال رسالة بشكل القناة
    // ==========================================

    async function sendChannelText(
        jid,
        text,
        quoted = null
    ) {
        const contextInfo = {
            isForwarded: true,
            forwardingScore: 999,
            forwardedNewsletterMessageInfo: {
                newsletterJid: CHANNEL_JID,
                newsletterName: CHANNEL_NAME,
                serverMessageId: '0'
            }
        };

        return sock.sendMessage(
            jid,
            {
                text,
                contextInfo
            },
            quoted
                ? { quoted }
                : {}
        );
    }


    // ==========================================
    // 🎥 إرسال فيديو دائري
    // ==========================================

    async function sendCircularVideo(
        jid,
        filename,
        quoted = null
    ) {
        const videoPath = path.join(
            __dirname,
            filename
        );

        if (!fs.existsSync(videoPath)) {

            await sock.sendMessage(
                jid,
                {
                    text:
                        `⚠️ ملف ${filename} غير موجود داخل مجلد البوت.`
                },
                quoted
                    ? { quoted }
                    : {}
            );

            return false;
        }

        try {

            await sock.sendMessage(
                jid,
                {
                    video: fs.readFileSync(
                        videoPath
                    ),
                    ptv: true,
                    mimetype: 'video/mp4'
                },
                quoted
                    ? { quoted }
                    : {}
            );

            return true;

        } catch (error) {

            console.error(
                `❌ خطأ في إرسال ${filename}:`,
                error
            );

            await sock.sendMessage(
                jid,
                {
                    text:
                        `❌ حدث خطأ أثناء إرسال ${filename} كفيديو دائري.`
                },
                quoted
                    ? { quoted }
                    : {}
            ).catch(() => {});

            return false;
        }
    }


    // ==========================================
    // 📜 القائمة التفاعلية
    // ==========================================

    async function sendNativeFlowMenu(
        jid,
        title,
        body,
        sections,
        quoted = null,
        extraButtons = []
    ) {

        const contextInfo = {
            isForwarded: true,
            forwardingScore: 999,
            forwardedNewsletterMessageInfo: {
                newsletterJid: CHANNEL_JID,
                newsletterName: CHANNEL_NAME,
                serverMessageId: '0'
            }
        };

        const buttons = [
            {
                name: 'single_select',

                buttonParamsJson:
                    JSON.stringify({
                        title,
                        sections
                    })
            },

            ...extraButtons
        ];

        try {

            // 🖼️ صورة عشوائية فوق القائمة
            let header;
            try {
                const img = await getMenuImage();
                if (img) {
                    const media = await prepareWAMessageMedia(
                        { image: img },
                        { upload: sock.waUploadToServer }
                    );
                    header = {
                        hasMediaAttachment: true,
                        imageMessage: media.imageMessage
                    };
                }
            } catch (imgErr) {
                console.error('⚠️ تعذر تجهيز صورة القائمة:', imgErr.message);
            }

            const interactiveMessage =
                proto.Message.InteractiveMessage.fromObject({

                    ...(header ? { header } : {}),

                    body: {
                        text: body
                    },

                    footer: {
                        text:
                            `꧁ 👑 𝑩𝒍𝒂𝒄𝒌🩸 ꧂`
                    },

                    nativeFlowMessage: {
                        buttons,

                        messageParamsJson:
                            JSON.stringify({
                                bottom_sheet: {
                                    in_thread_buttons_limit: 1,
                                    list_title: title,
                                    button_title:
                                        '▻ الخيارات ⚡'
                                }
                            })
                    },

                    contextInfo
                });

            const generated =
                generateWAMessageFromContent(
                    jid,
                    {
                        viewOnceMessage: {
                            message: {
                                interactiveMessage
                            }
                        }
                    },
                    {
                        userJid: sock.user?.id,
                        quoted: quoted || undefined
                    }
                );

            await sock.relayMessage(
                jid,
                generated.message,
                {
                    messageId:
                        generated.key.id
                }
            );

            return true;

        } catch (error) {

            console.error(
                '❌ خطأ في القائمة التفاعلية:',
                error
            );

            await sock.sendMessage(
                jid,
                {
                    text:
                        `${body}\n\n⚠️ تعذر إرسال القائمة التفاعلية.`
                },
                quoted
                    ? { quoted }
                    : {}
            ).catch(() => {});

            return false;
        }
    }


    // ==========================================
    // 📃 قائمة أوامر مكتوبة (صورة + الأوامر نصاً بدون قائمة اختيار)
    // ==========================================

    async function sendCommandsList(
        jid,
        { icon, title, items, note = '' },
        quoted = null
    ) {

        const lines = items.map(i =>
            `> ${i.icon} *.${i.cmd}*${i.desc ? ` ⟵ ${i.desc}` : ''}`
        );

        const text =
`╭━━━〔 ${icon} ${title} 〕━━━╮
│  ꧁ ${BOT_NAME} ꧂
╰━━━━━━━━━━━━━━━━━━╯

${lines.join('\n')}
${note ? `\n${note}\n` : ''}
🔙 للرجوع للقائمة الرئيسية اكتب *.اوامر*

*꧁ 👑 𝑩𝒍𝒂𝒄𝒌🩸 ꧂*`;

        const contextInfo = {
            isForwarded: true,
            forwardingScore: 999,
            forwardedNewsletterMessageInfo: {
                newsletterJid: CHANNEL_JID,
                newsletterName: CHANNEL_NAME,
                serverMessageId: '0'
            }
        };

        const opts = quoted ? { quoted } : {};

        try {
            const img = await getMenuImage();

            if (img) {
                return await sock.sendMessage(
                    jid,
                    { image: img, caption: text, contextInfo },
                    opts
                );
            }
        } catch (err) {
            console.error('⚠️ تعذر إرسال القائمة بالصورة:', err.message);
        }

        return sock.sendMessage(
            jid,
            { text, contextInfo },
            opts
        );
    }


    // ==========================================
    // 📜 القائمة الرئيسية
    // ==========================================

    async function sendMainInteractiveMenu(
        jid,
        quoted = null
    ) {

        const rawSender =
            quoted?.key?.participant ||
            quoted?.participant ||
            '';

        const senderUser = jidUser(rawSender);
        const senderNumber =
            LID_MAP.get(senderUser) || senderUser || '-';

        const userName =
            quoted?.pushName || senderNumber;

        const ts = Number(quoted?.messageTimestamp || 0);
        const ping = ts
            ? Math.max(0, Date.now() - ts * 1000)
            : 0;

        const now = new Date();
        const dateStr = now.toLocaleDateString('ar-SA', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            timeZone: BOT_TZ
        });
        const timeStr = now.toLocaleTimeString('ar-SA', {
            timeZone: BOT_TZ
        });

        const devNumber = jidUser(
            DEVELOPERS.find(d => !d.endsWith('@lid')) ||
            (Array.isArray(config.PRIMARY_DEV)
                ? config.PRIMARY_DEV[0]
                : config.PRIMARY_DEV) ||
            ''
        );

        const body =
`> ꒦꒷𓆩☠️𓆪꒷꒦ ✧ 🜲 𖤐 🜲 ✧ ꒦꒷𓆩☠️𓆪꒷꒦
>
> 🜲⃝☠️ *أهـلاً بـك يـا:* ${userName}
> 𖤐⃝🩸 *الـرقـم:* ${senderNumber}
>
> 👁️⃝🩸 *الـبـيـنـق:* ${ping}ms
> ☣️⃝🩸 *الـتـشـغـيـل:* ${formatUptime()}
> 𖤐⃝🩸 *الـتـاريـخ:* ${dateStr}
> 👁️⃝☠️ *الـوقـت:* ${timeStr}
> ☠️⃝🩸 *الـمـطـور:* ${devNumber ? '+' + devNumber : '-'}
>
> ✅⃝🩸 *⧼ ${BOT_NAME} ⧽*
> ꒦꒷𓆩☣️𓆪꒷꒦ ✧ 🩸 🜲 🩸 ✧ ꒦꒷𓆩☣️𓆪꒷꒦`;

        const extraButtons = [
            { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '🤖 تنصيب نسخة', id: 'black_install' }) },
            {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: '📢 قناة BLACK BOT',
                    url: CHANNEL_URL,
                    merchant_url: CHANNEL_URL
                })
            }
        ];

        if (devNumber) {
            const devLink = `https://wa.me/${devNumber}`;
            extraButtons.push({
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: '👑 مراسلة المطور',
                    url: devLink,
                    merchant_url: devLink
                })
            });
        }

        return sendNativeFlowMenu(
            jid,

            '📜 اختر القسم',

            body,

            [
                {
                    title: '🩸 BLACK MENU',

                    rows: [
                        {
                            title: '🎮 قسم الألعاب',
                            description: 'جميع الألعاب المتوفرة في البوت',
                            id: 'black_games'
                        },
                        {
                            title: '🧰 الذكاء والأدوات',
                            description: 'ذكاء اصطناعي، ترجمة، طقس، صلاة...',
                            id: 'black_tools'
                        },
                        {
                            title: '🛡️ قسم المشرفين',
                            description: 'أوامر إدارة المجموعة',
                            id: 'black_admin'
                        },
                        {
                            title: '🤖 الأوامر العامة',
                            description: 'أوامر BLACK BOT العامة',
                            id: 'black_general'
                        },
                        {
                            title: '👑 قسم المطور',
                            description: 'أوامر المطور والنخبة',
                            id: 'black_dev'
                        }
                    ]
                }
            ],

            quoted,

            extraButtons
        );
    }


    // ==========================================
    // 🎮 قائمة الألعاب
    // ==========================================

    async function sendGamesMenu(
        jid,
        quoted = null
    ) {
        return sendCommandsList(jid, {
            icon: '🎮',
            title: 'قـسـم الألـعـاب',
            items: [
                { icon: '🎯', cmd: 'تخمين', desc: 'خمن الشخصية من الصورة' },
                { icon: '👁️', cmd: 'عين', desc: 'خمن الشخصية من العين' },
                { icon: '🏳️', cmd: 'اعلام', desc: 'خمن الدولة من العلم' },
                { icon: '🔤', cmd: 'فكك', desc: 'رتب الحروف وكوّن الكلمة' },
                { icon: '❌', cmd: 'اكس او', desc: 'لعبة جماعية للاعبين' },
                { icon: '📜', cmd: 'تاريخ', desc: 'أسئلة تاريخية' },
                { icon: '🧠', cmd: 'اختبار', desc: 'أسئلة ومعلومات' },
                { icon: '🌍', cmd: 'عاصمة', desc: 'خمن عاصمة الدولة' },
                { icon: '✊', cmd: 'حجر / ورقة / مقص', desc: 'العب ضد البوت' },
                { icon: '🔢', cmd: 'رقم', desc: 'خمّن الرقم من 1 إلى 100' },
                { icon: '➕', cmd: 'حساب', desc: 'سباق الحساب السريع' },
                { icon: '🪢', cmd: 'مشنقة', desc: 'خمّن الكلمة حرف حرف' },
                { icon: '⌨️', cmd: 'اسرع', desc: 'أسرع واحد يكتب الجملة' },
                { icon: '🧠', cmd: 'ذاكرة', desc: 'احفظ الرقم قبل ما يختفي' },
                { icon: '🎯', cmd: 'صراحة', desc: 'سؤال صراحة عشوائي' },
                { icon: '🔥', cmd: 'تحدي', desc: 'تحدي عشوائي' },
                { icon: '🤔', cmd: 'خيروك', desc: 'لو خيروك' },
                { icon: '😂', cmd: 'نكتة', desc: 'نكتة عشوائية' },
                { icon: '🎲', cmd: 'نرد / عملة', desc: 'ارمِ النرد أو العملة' },
                { icon: '📊', cmd: 'نسبة <شي> @شخص', desc: 'نسبة عشوائية' },
                { icon: '🎯', cmd: 'اختار شاورما او بيتزا', desc: 'البوت يختار لك' },
                { icon: '♟️', cmd: 'شطرنج', desc: 'شطرنج حقيقي ضد البوت (سحب القطع)' },
                { icon: '🎰', cmd: 'سلوت', desc: 'ماكينة الحظ' },
                { icon: '😎', cmd: 'ايموجي', desc: 'خمّن الكلمة من الإيموجي' },
                { icon: '💡', cmd: 'معلومة', desc: 'معلومة عشوائية' },
                { icon: '💻', cmd: 'هكرو @عضو', desc: 'تهكير وهمي (مزحة)' },
                { icon: '🚪', cmd: 'انسحب', desc: 'تنسحب من السؤال وتظهر الإجابة' }
            ],
            note: '💡 اضغط زر الإجابة الصحيحة (أو اكتبها مباشرة).'
        }, quoted);
    }


    // ==========================================
    // 🧰 قائمة الذكاء والأدوات
    // ==========================================

    async function sendToolsMenu(
        jid,
        quoted = null
    ) {
        return sendCommandsList(jid, {
            icon: '🧰',
            title: 'الـذكـاء والأدوات',
            items: [
                { icon: '🤖', cmd: 'سؤال <نص>', desc: 'اسأل الذكاء الاصطناعي (له ذاكرة)' },
                { icon: '🧹', cmd: 'ذكاء نسيان', desc: 'مسح ذاكرة المحادثة' },
                { icon: '🎨', cmd: 'ارسم <وصف>', desc: 'توليد صورة بالذكاء الاصطناعي' },
                { icon: '📝', cmd: 'لخص', desc: 'تلخيص نص (بالرد عليه)' },
                { icon: '🌐', cmd: 'ترجم <نص>', desc: 'ترجمة (ترجم en <نص> للغة محددة)' },
                { icon: '🌤️', cmd: 'طقس <مدينة>', desc: 'حالة الطقس' },
                { icon: '🕌', cmd: 'صلاة <مدينة>', desc: 'أوقات الصلاة' },
                { icon: '🧮', cmd: 'احسب 5*(3+2)', desc: 'حاسبة' },
                { icon: '📊', cmd: 'تفاعل', desc: 'أكثر الأعضاء تفاعلاً' },
                { icon: '💬', cmd: 'رسائلي', desc: 'عدد رسائلك في القروب' }
            ]
        }, quoted);
    }


    // ==========================================
    // 🛡️ قائمة المشرفين
    // ==========================================

    async function sendAdminMenu(
        jid,
        quoted = null
    ) {
        return sendCommandsList(jid, {
            icon: '🛡️',
            title: 'قـسـم الـمـشـرفـيـن',
            items: [
                { icon: '🔒', cmd: 'قفل', desc: 'قفل المجموعة' },
                { icon: '🔓', cmd: 'فتح', desc: 'فتح المجموعة' },
                { icon: '⬆️', cmd: 'رفع', desc: 'رفع عضو لمشرف (منشن/رد)' },
                { icon: '⬇️', cmd: 'ازل', desc: 'إزالة إشراف (منشن/رد)' },
                { icon: '👤', cmd: 'طرد', desc: 'طرد عضو (منشن/رد)' },
                { icon: '📢', cmd: 'منشن', desc: 'منشن كل الأعضاء' },
                { icon: '👑', cmd: 'منشن مشرف', desc: 'منشن المشرفين' },
                { icon: '📝', cmd: 'غير اسم <الاسم>', desc: 'تغيير اسم المجموعة' },
                { icon: '🌄', cmd: 'تغيير الصورة', desc: 'تغيير صورة القروب (مع صورة/بالرد)' },
                { icon: '👋', cmd: 'ترحيب تشغيل', desc: 'ترحيب بالأعضاء الجدد (ترحيب رسالة <نص>)' },
                { icon: '🚪', cmd: 'توديع تشغيل', desc: 'رسالة عند مغادرة عضو' },
                { icon: '🗑️', cmd: 'حذف', desc: 'حذف رسالة (بالرد عليها)' }
            ]
        }, quoted);
    }


    // ==========================================
    // 👑 قائمة المطور
    // ==========================================

    async function sendDevMenu(
        jid,
        quoted = null
    ) {
        return sendCommandsList(jid, {
            icon: '👑',
            title: 'قـسـم الـمـطـور',
            items: [
                { icon: '🛡️', cmd: 'حمايه تشغيل', desc: 'تشغيل الحماية' },
                { icon: '🔓', cmd: 'حمايه ايقاف', desc: 'إيقاف الحماية' },
                { icon: '⛔', cmd: 'ايقاف البوت', desc: 'البوت يرد على المطورين فقط' },
                { icon: '▶️', cmd: 'تشغيل البوت', desc: 'إعادة تشغيل الردود' },
                { icon: '⬆️', cmd: 'ارفعني', desc: 'رفعك مشرف' },
                { icon: '➕', cmd: 'اضف نخبه', desc: 'إضافة للنخبة (منشن/رد)' },
                { icon: '➖', cmd: 'ازل نخبه', desc: 'إزالة من النخبة (منشن/رد)' },
                { icon: '🎭', cmd: 'تحويل <ايموجي>', desc: 'تغيير تفاعلك التلقائي' },
                { icon: '📢', cmd: 'نشر <رسالة>', desc: 'إرسال للمجموعات التي وافقت' },
                { icon: '📬', cmd: 'ارسل <رسالة>', desc: 'إرسال إلى محادثة الذات لكل نسخة' }
            ]
        }, quoted);
    }


    // ==========================================
    // 🤖 القائمة العامة
    // ==========================================

    async function sendGeneralMenu(
        jid,
        quoted = null
    ) {
        return sendCommandsList(jid, {
            icon: '🤖',
            title: 'الأوامـر الـعـامـة',
            items: [
                { icon: '🤖', cmd: 'بوت', desc: 'معلومات البوت' },
                { icon: '⚡', cmd: 'تست', desc: 'اختبار البوت' },
                { icon: '🔄', cmd: 'دائري', desc: 'فيديو إلى دائري (بالرد)' },
                { icon: '🔎', cmd: 'كشف', desc: 'كشف وسائط عرض مرة (بالرد)' },
                { icon: '💬', cmd: 'تحرش', desc: 'أمر التفاعل' },
                { icon: '🤖', cmd: 'تنصيب', desc: 'ربط نسخة مستقلة برقمك' }
            ]
        }, quoted);
    }


    // ==========================================
    // 🔑 Pairing Code (يُطلب لما يجهز الاتصال، مع إعادة المحاولة وإظهار الخطأ)
    // ==========================================

    let pairingInProgress = false;

    async function requestPairing() {
        if (IS_SUBBOT || pairingInProgress || authState.creds.registered) return;
        pairingInProgress = true;

        const phone = String(config.BOT_NUMBER || '').replace(/\D/g, '');

        if (!phone) {
            console.error('❌ حط رقم البوت في config.json (BOT_NUMBER) عشان يطلع رمز الإقران.');
            pairingInProgress = false;
            return;
        }

        for (let i = 1; i <= 5; i++) {
            try {
                const code = await sock.requestPairingCode(phone);
                console.log(`\n🔑 رمز الإقران الخاص بك هو: ${code}\n`);
                console.log('📱 واتساب > الأجهزة المرتبطة > ربط جهاز > الربط برقم الهاتف، وأدخل الرمز.');
                return;
            } catch (err) {
                console.error(`❌ فشل طلب رمز الإقران (محاولة ${i}/5):`, err?.message || err);
                await new Promise(r => setTimeout(r, 4000));
            }
        }

        pairingInProgress = false;
    }


    // ==========================================
    // 💾 حفظ الجلسة
    // ==========================================

    sock.ev.on(
        'creds.update',
        saveCreds
    );


    // ==========================================
    // 🔌 الاتصال
    // ==========================================

    sock.ev.on(
        'connection.update',
        update => {

            const {
                connection,
                lastDisconnect,
                qr
            } = update;

            // وصول qr معناه أن الاتصال جاهز وغير مسجّل، نطلب رمز الإقران
            if (qr && !authState.creds.registered) {
                requestPairing();
            }

            if (connection === 'connecting') {
                console.log('🔄 جاري الاتصال بواتساب...');
            }

            if (connection === 'close') {

                const statusCode =
                    lastDisconnect
                        ?.error
                        ?.output
                        ?.statusCode;

                console.log(
                    `⚠️ انقطع الاتصال (الكود: ${statusCode ?? 'غير معروف'}):`,
                    lastDisconnect?.error?.message || ''
                );

                const shouldReconnect =
                    statusCode !==
                    DisconnectReason.loggedOut;

                if (shouldReconnect) {
                    console.log('🔁 إعادة الاتصال بعد 3 ثواني...');
                    setTimeout(
                        () => startBot().catch(err =>
                            console.error('❌ فشل إعادة التشغيل:', err)),
                        3000
                    );
                } else {
                    console.log('🚫 تم تسجيل الخروج من الجلسة. احذف مجلد sessions وشغّل البوت من جديد لربط جديد.');
                }

            }

            else if (connection === 'open') {

                const botId =
                    cleanJid(
                        sock.user?.id ||
                        sock.user?.jid
                    );

                if (
                    botId &&
                    !DEVELOPERS.includes(botId)
                ) {
                    DEVELOPERS.push(botId);
                }

                console.log(
                    `⚡ [ ${BOT_NAME} ] تم الاتصال بنجاح وهو جاهز للعمل!`
                );

                console.log(
                    '👑 المطورون الحاليون:',
                    DEVELOPERS
                        .map(jid =>
                            jid.split('@')[0]
                        )
                        .join(', ')
                );
            }
        }
    );


    // ==========================================
    // ⚡ حماية جهات الاتصال السريعة (كل رسائل الدفعة)
    // ==========================================

    const groupCache = new Map();   // groupId -> { meta, ts }
    const inflight = new Map();     // groupId -> Promise
    const lockedGroups = new Set();

    async function getMeta(groupId, force = false) {
        const c = groupCache.get(groupId);
        if (!force && c && Date.now() - c.ts < 60000) return c.meta;
        if (inflight.has(groupId)) return inflight.get(groupId);
        const pr = sock.groupMetadata(groupId)
            .then(meta => {
                groupCache.set(groupId, { meta, ts: Date.now() });
                return meta;
            })
            .catch(() => (c ? c.meta : null))
            .finally(() => inflight.delete(groupId));
        inflight.set(groupId, pr);
        return pr;
    }

    sock.ev.on('group-participants.update', (upd) => {
        groupCache.delete(upd.id);
        for (const plugin of PLUGINS) {
            if (typeof plugin.onGroupUpdate !== 'function') continue;
            Promise.resolve(plugin.onGroupUpdate({ sock, ...upd, BOT_NAME, state, config }))
                .catch(err => console.error(`❌ خطأ في onGroupUpdate (${plugin.name || plugin.file}):`, err?.message || err));
        }
    });
    sock.ev.on('groups.update', updates => {
        for (const u of updates) if (u.id) groupCache.delete(u.id);
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            (async () => {
                try {
                    if (!msg?.message || msg.key.fromMe) return;
                    const groupId = msg.key.remoteJid;
                    if (!groupId?.endsWith('@g.us')) return;
                    if (!state.IS_PROTECTION_ON) return;

                    const ts = Number(msg.messageTimestamp || 0);
                    if (ts && Math.floor(Date.now() / 1000) - ts > 60) return;

                    const content =
                        msg.message?.ephemeralMessage?.message ||
                        msg.message?.viewOnceMessage?.message ||
                        msg.message;
                    const isContact =
                        !!content?.contactMessage ||
                        !!content?.contactsArrayMessage ||
                        JSON.stringify(content).includes('"vcard"');
                    if (!isContact) return;

                    const senderRaw = msg.key.participant || msg.participant;
                    let meta = await getMeta(groupId);
                    if (!meta) return;
                    await learnLids(sock, msg.key, meta.participants);

                    const find = m => {
                        const bIds = [sock.user?.id, sock.user?.jid, sock.user?.lid]
                            .filter(Boolean).map(cleanJid);
                        return m.participants.find(p =>
                            getParticipantJids(p).some(i => bIds.includes(i)));
                    };
                    let me = find(meta);
                    if (!me?.admin) {
                        // الكاش ممكن يكون قديم، جلب جديد مرة وحدة
                        meta = await getMeta(groupId, true);
                        me = meta && find(meta);
                    }
                    if (!me?.admin) return; // فعلاً مو أدمن

                    const sp = findParticipant(meta.participants, senderRaw);
                    if (isDevOrElite(sp, senderRaw, false)) return;
                    const senderJid = getActionJid(sp, senderRaw);

                    // 1) قفل فوري
                    if (!lockedGroups.has(groupId)) {
                        lockedGroups.add(groupId);
                        sock.groupSettingUpdate(groupId, 'announcement').catch(() => {});
                        sock.sendMessage(groupId, {
                            text: `🛡️ *[ ${BOT_NAME} - S𝑯𝑰𝑬𝑳𝑫 ]*\n\n⚠️ *@${senderJid.split('@')[0]} يمنع إرسال جهات الاتصال! تم قفل المجموعة وحذف الرسائل.* 🔒`,
                            mentions: [senderJid]
                        }).catch(() => {});
                        setTimeout(() => lockedGroups.delete(groupId), 60000);
                    }

                    // 2) حذف الرسالة (مع إعادة محاولة)
                    for (let i = 0; i < 3; i++) {
                        try {
                            await sock.sendMessage(groupId, { delete: msg.key });
                            break;
                        } catch {
                            await new Promise(r => setTimeout(r, 250 * (i + 1)));
                        }
                    }

                    // 3) سحب الإشراف من المرسل إذا كان أدمن
                    if (sp?.admin) {
                        sock.groupParticipantsUpdate(groupId, [senderJid], 'demote')
                            .catch(() => {});
                    }
                } catch (e) {
                    console.error('⚠️ خطأ في حماية جهات الاتصال:', e.message);
                }
            })();
        }
    });


    // ==========================================
    // 📨 استقبال الرسائل
    // ==========================================

    sock.ev.on(
        'messages.upsert',
        async ({ messages, type }) => {

            try {

                if (type !== 'notify') return;

                const msg = messages[0];

                if (!msg?.message) return;

                const ts =
                    msg.messageTimestamp;

                if (
                    ts &&
                    Math.floor(
                        Date.now() / 1000
                    ) - Number(ts) > 25
                ) {
                    return;
                }

                const from =
                    msg.key.remoteJid;

                if (
                    !from ||
                    !from.endsWith('@g.us')
                ) {
                    // رسائل الخاص: تُمرَّر للـ Plugins اللي فيها privateRun
                    if (
                        from &&
                        !from.endsWith('@broadcast') &&
                        !from.endsWith('@newsletter')
                    ) {
                        await runPrivatePlugins(sock, msg, from, {
                            startSubbot: spawnSubbot,
                            removeSubbot,
                            sendSubbotSelfMessage,
                            sendSelfMessage: async text => { const self = cleanJid(sock.user?.id || sock.user?.jid); if (self) await sock.sendMessage(self, { text: String(text).slice(0, 3000) }); },
                            loadBroadcastGroups,
                            saveBroadcastGroups,
                            sendSubbotBroadcast
                        });
                    }
                    return;
                }

                const senderRaw =
                    msg.key.participant ||
                    msg.participant ||
                    msg.key.remoteJid;


                // ==========================================
                // 👥 بيانات المجموعة
                // ==========================================

                const groupMetadata =
                    await sock.groupMetadata(from)
                        .catch(() => null);

                if (!groupMetadata) return;

                const participants =
                    groupMetadata.participants ||
                    [];

                await learnLids(sock, msg.key, participants);


                // ==========================================
                // 🤖 بيانات البوت
                // ==========================================

                const botIds = [
                    sock.user?.id,
                    sock.user?.jid,
                    sock.user?.lid
                ]
                    .filter(Boolean)
                    .map(cleanJid);

                const botParticipant =
                    participants.find(p =>
                        getParticipantJids(p)
                            .some(id =>
                                botIds.includes(id)
                            )
                    ) ||
                    // احتياط: مقارنة بجزء الرقم فقط
                    participants.find(p =>
                        getParticipantJids(p)
                            .some(id =>
                                botIds.some(b =>
                                    jidUser(b) === jidUser(id)
                                )
                            )
                    );

                const isBotAdmin =
                    !!botParticipant?.admin;


                // ==========================================
                // 👤 بيانات المرسل
                // ==========================================

                const senderParticipant =
                    findParticipant(
                        participants,
                        senderRaw
                    );

                const sender =
                    getMentionJid(
                        senderParticipant,
                        senderRaw
                    );

                const senderActionJid =
                    getActionJid(
                        senderParticipant,
                        senderRaw
                    );

                const isAdmin =
                    !!senderParticipant?.admin;

                const isPrimary =
                    isPrimaryDev(
                        senderParticipant,
                        senderRaw,
                        msg.key.fromMe
                    );

                const isDev =
                    isDevOrElite(
                        senderParticipant,
                        senderRaw,
                        msg.key.fromMe
                    );

                // 🔐 أدوار التحكم: المطور + النخبة + اللي عندهم نسخة (subbot)
                const senderIdList = senderParticipant
                    ? getParticipantJids(senderParticipant)
                    : expandIds([cleanJid(senderRaw)]);
                const isRoleUser = isDev;
                // المحظورون فقط. أصحاب النسخ (subbots) البوت الأساسي يردّ عليهم عادي
                const isBannedUser = !isRoleUser && gate.isBannedIds(senderIdList);


                // ==========================================
                // 📦 محتوى الرسالة
                // ==========================================

                const unwrapMessage = m => {
                    let cur = m;
                    for (let i = 0; i < 5 && cur; i++) {
                        const next =
                            cur.ephemeralMessage?.message ||
                            cur.viewOnceMessage?.message ||
                            cur.viewOnceMessageV2?.message ||
                            cur.viewOnceMessageV2Extension?.message ||
                            cur.documentWithCaptionMessage?.message ||
                            cur.deviceSentMessage?.message;
                        if (!next) break;
                        cur = next;
                    }
                    return cur;
                };

                const msgContent = unwrapMessage(msg.message);

                const fullMsgString =
                    JSON.stringify(msgContent);


                // ==========================================
                // 🛡️ حماية جهات الاتصال
                // ==========================================

                const isContact =
                    !!msgContent?.contactMessage ||
                    !!msgContent?.contactsArrayMessage ||
                    fullMsgString.includes(
                        '"vcard"'
                    );

                if (
                    isContact &&
                    !isDev &&
                    state.IS_PROTECTION_ON
                ) {
                    return; // تتعامل معها الحماية السريعة
                }


                // ==========================================
                // ⛔ إيقاف البوت
                // ==========================================

                if (
                    state.IS_BOT_OFF &&
                    !isDev
                ) {
                    return;
                }


                // ==========================================
                // 🩸 تفاعل المطور والنخبة
                // ==========================================

                const userReaction =
                    state.DEV_REACTIONS[
                        senderActionJid
                    ] !== undefined
                        ? state.DEV_REACTIONS[
                            senderActionJid
                        ]
                        : DEFAULT_REACTION;

                if (
                    isDev &&
                    !msg.key.fromMe &&
                    userReaction !== '0' &&
                    userReaction !== ''
                ) {

                    await sock.sendMessage(
                        from,
                        {
                            react: {
                                text:
                                    userReaction,

                                key:
                                    msg.key
                            }
                        }
                    ).catch(() => {});
                }


                // ==========================================
                // 🚨 عقوبة السبام
                // ==========================================

                const punishUser =
                    async reasonText => {

                        if (
                            !state.IS_PROTECTION_ON ||
                            !isBotAdmin ||
                            isDev
                        ) {
                            return;
                        }

                        await sock
                            .sendMessage(
                                from,
                                {
                                    delete:
                                        msg.key
                                }
                            )
                            .catch(() => {});

                        await sock
                            .groupSettingUpdate(
                                from,
                                'announcement'
                            )
                            .catch(() => {});

                        if (isAdmin) {

                            await sock
                                .groupParticipantsUpdate(
                                    from,
                                    [senderActionJid],
                                    'demote'
                                )
                                .catch(() => {});

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        `🛡️ *[ ${BOT_NAME} - S𝑯𝑰𝑬𝑳𝑫 ]*\n\n⚠️ *@${sender.split('@')[0]} تم سحب إشرافك وقفل المجموعة بسبب: ${reasonText}* 🔒`,

                                    mentions: [
                                        sender
                                    ]
                                }
                            ).catch(() => {});

                        } else {

                            await sock.sendMessage(
                                from,
                                {
                                    text:
                                        `🛡️ *[ ${BOT_NAME} - S𝑯𝑰𝑬𝑳𝑫 ]*\n\n⚠️ *@${sender.split('@')[0]} ممنوع ${reasonText}! تم حذف الرسالة وقفل الشات تلقائياً.* 🔒`,

                                    mentions: [
                                        sender
                                    ]
                                }
                            ).catch(() => {});
                        }
                    };


                // ==========================================
                // 📝 استخراج النص
                // ==========================================

                const rawText = (
                    msgContent?.conversation ||
                    msgContent?.extendedTextMessage?.text ||
                    msgContent?.imageMessage?.caption ||
                    msgContent?.videoMessage?.caption ||
                    ''
                ).trim();


                // ==========================================
                // 🔘 التفاعل مع الأزرار والقوائم
                // ==========================================

                let interactiveId = '';
                let interactiveDisplay = '';

                try {

                    const irm = msgContent?.interactiveResponseMessage;

                    if (irm) {

                        const params =
                            JSON.parse(
                                irm.nativeFlowResponseMessage
                                    ?.paramsJson ||
                                '{}'
                            );

                        interactiveId =
                            String(
                                params.id ||
                                params.selectedId ||
                                params.row_id ||
                                ''
                            ).trim();

                        interactiveDisplay =
                            String(
                                params.display_text ||
                                params.title ||
                                irm.body?.text ||
                                ''
                            ).trim();

                    } else if (msgContent?.buttonsResponseMessage) {

                        interactiveId = String(
                            msgContent.buttonsResponseMessage
                                .selectedButtonId || ''
                        ).trim();

                        interactiveDisplay = String(
                            msgContent.buttonsResponseMessage
                                .selectedDisplayText || ''
                        ).trim();

                    } else if (msgContent?.templateButtonReplyMessage) {

                        interactiveId = String(
                            msgContent.templateButtonReplyMessage
                                .selectedId || ''
                        ).trim();

                        interactiveDisplay = String(
                            msgContent.templateButtonReplyMessage
                                .selectedDisplayText || ''
                        ).trim();

                    } else if (msgContent?.listResponseMessage) {

                        interactiveId = String(
                            msgContent.listResponseMessage
                                .singleSelectReply?.selectedRowId || ''
                        ).trim();

                        interactiveDisplay = String(
                            msgContent.listResponseMessage.title || ''
                        ).trim();
                    }

                } catch {}

                if (interactiveId || interactiveDisplay) {
                    console.log(
                        `🔘 ضغط زر: id=${interactiveId || '-'} | النص=${interactiveDisplay || '-'}`
                    );
                }


                const text =
                    normalizeText(rawText);

                // All typed commands require a leading dot. Interactive menu IDs remain valid button actions.
                // Non-prefixed chat text is still passed to game-answer handlers, but is never parsed as a command.
                const hasPrefix = rawText.startsWith('.');
                let cmdText = hasPrefix ? text.slice(1).trim() : interactiveId;
                const cmdRawText = hasPrefix ? rawText.slice(1).trim() : rawText;


                // ==========================================
                // 🔗 حماية الروابط
                // ==========================================

                const linkRegex =
                    /(https?:\/\/|www\.|chat\.whatsapp\.com|wa\.me|[a-zA-Z0-9-]+\.(com|net|org|io|me|co|app|xyz|site|online|tech))/i;

                if (
                    linkRegex.test(rawText) &&
                    !isDev &&
                    !isAdmin &&
                    state.IS_PROTECTION_ON
                ) {

                    if (isBotAdmin) {

                        await sock
                            .sendMessage(
                                from,
                                {
                                    delete:
                                        msg.key
                                }
                            )
                            .catch(() => {});
                    }

                    return;
                }


                // ==========================================
                // 🧩 حماية الملصقات
                // ==========================================

                const isSticker =
                    !!msgContent?.stickerMessage;

                const trackerKey =
                    `${from}_${cleanJid(senderRaw)}`;

                if (
                    isSticker &&
                    !isDev &&
                    state.IS_PROTECTION_ON
                ) {

                    if (
                        !state.STICKER_TRACKER[
                            trackerKey
                        ]
                    ) {

                        state.STICKER_TRACKER[
                            trackerKey
                        ] = {
                            count: 0,
                            timer: null
                        };
                    }

                    state.STICKER_TRACKER[
                        trackerKey
                    ].count++;

                    if (
                        state.STICKER_TRACKER[
                            trackerKey
                        ].timer
                    ) {

                        clearTimeout(
                            state.STICKER_TRACKER[
                                trackerKey
                            ].timer
                        );
                    }

                    state.STICKER_TRACKER[
                        trackerKey
                    ].timer = setTimeout(
                        () => {
                            delete state.STICKER_TRACKER[
                                trackerKey
                            ];
                        },
                        8000
                    );

                    if (
                        state.STICKER_TRACKER[
                            trackerKey
                        ].count >= 4
                    ) {

                        await punishUser(
                            'سبام الملصقات'
                        );

                        delete state.STICKER_TRACKER[
                            trackerKey
                        ];

                        return;
                    }

                } else if (!isSticker) {

                    delete state.STICKER_TRACKER[
                        trackerKey
                    ];
                }


                // ==========================================
                // 🎯 الهدف / المنشن
                // ==========================================

                const contextInfo =
                    msgContent
                        ?.extendedTextMessage
                        ?.contextInfo;

                const mentionedJid =
                    contextInfo
                        ?.mentionedJid ||
                    [];

                const quotedParticipant =
                    contextInfo?.participant;

                const targetUserRaw =
                    mentionedJid[0] ||
                    quotedParticipant;

                const targetParticipant =
                    targetUserRaw
                        ? findParticipant(
                            participants,
                            targetUserRaw
                        )
                        : null;

                const targetUser =
                    targetUserRaw
                        ? getMentionJid(
                            targetParticipant,
                            targetUserRaw
                        )
                        : null;

                const targetActionJid =
                    targetUserRaw
                        ? getActionJid(
                            targetParticipant,
                            targetUserRaw
                        )
                        : null;

                const targetIsDev =
                    targetParticipant
                        ? isDevOrElite(
                            targetParticipant,
                            targetUserRaw
                        )
                        : isDevOrEliteJid(
                            targetUserRaw
                        );


                // ==========================================
                // 🔘 أوامر القوائم
                // ==========================================

                const interactiveCommandMap = {

                    black_commands:
                        'اوامر',

                    black_games:
                        'العاب',

                    black_admin:
                        'اوامر الادمن',

                    black_general:
                        'اوامر عامة',

                    black_tools:
                        'اوامر الادوات',

                    black_bot:
                        'بوت',

                    black_test:
                        'تست',

                    black_dev:
                        'اوامر المطور',

                    black_install:
                        'تنصيب'
                };


                if (
                    interactiveCommandMap[
                        cmdText
                    ]
                ) {

                    cmdText =
                        interactiveCommandMap[
                            cmdText
                        ];
                }


                // ==========================================
                // 📦 Context للـ Plugins
                // ==========================================

                const ctx = {

                    sock,
                    msg,
                    from,

                    senderRaw,
                    sender,
                    senderActionJid,

                    participants,
                    groupMetadata,

                    botIds,
                    isBotAdmin,
                    isAdmin,
                    isPrimary,
                    isDev,
                    isRole: isRoleUser,

                    targetUserRaw,
                    targetParticipant,
                    targetUser,
                    targetActionJid,
                    targetIsDev,

                    contextInfo,
                    msgContent,

                    rawText,
                    cmdRawText,
                    cmdText,
                    hasPrefix,
                    isInteractive: !!interactiveId,
                    interactiveDisplay,

                    state,
                    config,

                    DEVELOPERS,

                    BOT_NAME,

                    CHANNEL_JID,
                    CHANNEL_NAME,
                    CHANNEL_URL,

                    DEFAULT_REACTION,

                    FLIRT_MESSAGES,

                    cleanJid,
                    getParticipantJids,
                    findParticipant,

                    getActionJid,
                    getMentionJid,

                    isDevOrElite,
                    isDevOrEliteJid,

                    saveElites,

                    sendChannelText,
                    sendCircularVideo,
                    getMenuImage,
                    formatUptime,
                    PLUGINS_COUNT: PLUGINS.length,

                    sendMainInteractiveMenu,
                    sendGamesMenu,
                    sendAdminMenu,
                    sendGeneralMenu,
                    sendToolsMenu,
                    sendDevMenu,

                    downloadContentFromMessage,

                    ffmpegPath,

                    exec,
                    fs,
                    path,

                    normalizeText,
                    startSubbot: spawnSubbot,
                    removeSubbot,
                    sendSubbotSelfMessage,
                    sendSubbotBroadcast,
                    saveBroadcastGroups,
                    loadBroadcastGroups,
                    isSubBot: IS_SUBBOT
                };


                // ==========================================
                // 🧩 تشغيل Plugins
                // ==========================================

                for (
                    const plugin of PLUGINS
                ) {

                    try {

                        // 🔐 فلتر الخاص/الحظر/القروبات (أوامر التحكم تمرّ دايماً)
                        if (!plugin.controlPlugin) {
                            if (isBannedUser) continue;
                            if (!gate.isGroupAllowed(from)) continue;
                            if (gate.get().mode === 'private' && !isRoleUser) {
                                const groupProtect =
                                    from.endsWith('@g.us') &&
                                    isAdmin &&
                                    gate.PROTECT_FILES.includes(plugin.file);
                                if (!groupProtect) continue;
                            }
                        }

                        if (
                            plugin.fromMeOnly &&
                            !msg.key.fromMe
                        ) {
                            continue;
                        }

                        if (
                            plugin.primaryOnly &&
                            !isPrimary
                        ) {
                            continue;
                        }

                        if (
                            plugin.devOnly &&
                            !isDev
                        ) {
                            continue;
                        }

                        if (
                            plugin.adminOnly &&
                            !isAdmin &&
                            !isDev
                        ) {
                            continue;
                        }

                        if (
                            plugin.botAdminRequired &&
                            !isBotAdmin
                        ) {

                            if (
                                plugin.allowNoBotAdmin !== true
                            ) {
                                // يسمح للـ Plugin بإرسال رسالته بنفسه
                            }
                        }

                        if (typeof plugin.run !== 'function') {
                            continue;
                        }

                        if (
                            plugin.groupOnly === false ||
                            from.endsWith('@g.us')
                        ) {

                            const handled =
                                await plugin.run(ctx);

                            if (handled) return;
                        }

                    } catch (err) {

                        console.error(
                            `❌ خطأ في Plugin ${plugin.name || plugin.file}:`,
                            err
                        );

                        await sock.sendMessage(
                            from,
                            {
                                text:
                                    '❌ حدث خطأ أثناء تنفيذ الأمر.'
                            },
                            {
                                quoted: msg
                            }
                        ).catch(() => {});

                        return;
                    }
                }

            } catch (err) {

                console.error(
                    '❌ خطأ عام:',
                    err
                );
            }
        }
    );
}


// ==========================================
// 🚀 بدء البوت
// ==========================================

startBot().catch(
    err =>
        console.error(
            '❌ فشل تشغيل البوت:',
            err
        )
);