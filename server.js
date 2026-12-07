// ============================================================================
//   Mom Care Dashboard - Node.js Backend Server
//   DUAL MODE: Accepts data from ESP32 via WiFi POST *and* USB Serial
//   simultaneously — whichever sends data first wins, both work together.
//
//   MODE env var:
//     auto     (default) → tries Serial + also listens for WiFi POST
//     wifi     → WiFi POST only (no serial)
//     serial   → Serial only (no WiFi POST)
//     simulate → Realistic fake data
// ============================================================================

require('dotenv').config();

const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');
const Groq    = require('groq-sdk');

let groq = null; // Lazy-initialized when first /api/chat request arrives

const app    = express();
const server = http.createServer(app);
const allowedStaticOrigins = new Set([
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  'http://127.0.0.1',
  'https://127.0.0.1'
]);
const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true; // Same-origin, curl, or mobile native request without Origin
  if (allowedStaticOrigins.has(origin) || extraOrigins.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(origin)) {
    return true;
  }
  return false;
}

const io = new Server(server, {
  cors: {
    origin: (origin, cb) => cb(null, isOriginAllowed(origin))
  }
});

app.use(express.json());
app.use(express.text());
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/jspdf', express.static(path.join(__dirname, 'node_modules', 'jspdf', 'dist')));
app.use('/vendor/html2canvas', express.static(path.join(__dirname, 'node_modules', 'html2canvas', 'dist')));

app.get('/', (req, res) => {
  const fs = require('fs');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Configuration ──────────────────────────────────────────────────────────
const MODE        = (process.env.MODE || 'auto').toLowerCase();
const SERIAL_PORT = process.env.SERIAL_PORT || 'COM7';
const BAUD_RATE   = parseInt(process.env.BAUD_RATE  || '115200');
const SERVER_PORT = parseInt(process.env.PORT        || '3000');

// ── Fall Alert Threshold ───────────────────────────────────────────────────
const FALL_G_THRESHOLD = 3.5; // Matched to Arduino sketch threshold

// ── History Buffer ─────────────────────────────────────────────────────────
const MAX_HISTORY = 60;
const history = {
  ecg: [], bpm: [], piezo: [], kicks: [], motion: [], temp: [], timestamps: [],
};
let latestData = {
  ecg: 0, bpm: 0, piezo: 0, kicks: 0, motion: 0, temp: 0,
  fallAlert: false, timestamp: Date.now()
};

// Track connection state
let esp32Ip       = null;
let serialActive  = false;
let dataSource    = 'none';   // 'serial' | 'wifi' | 'simulate'

// ── Get local WiFi IP for display ─────────────────────────────────────────
function getLocalIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    if (!name.toLowerCase().includes('wi') && !name.toLowerCase().includes('wlan') && !name.toLowerCase().includes('wireless')) continue;
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  // Fallback: any non-internal IPv4
  for (const ifaces2 of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces2) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

// ── BPM noise rejection ────────────────────────────────────────────────────
// Maternal heart rate is physiologically 40–130 BPM.
// Values outside this range are treated as sensor glitches.
const BPM_VALID_MIN = 40;
const BPM_VALID_MAX = 130;

// ── Parse CSV line from Arduino ────────────────────────────────────────────
function parseLine(line) {
  try {
    const trimmed = line.trim();
    if (!trimmed.startsWith('ECG:')) return null;
    const parts = {};
    trimmed.split(',').forEach(segment => {
      const colonIdx = segment.indexOf(':');
      if (colonIdx > 0) {
        parts[segment.substring(0, colonIdx).trim()] = parseFloat(segment.substring(colonIdx + 1).trim());
      }
    });
    if (isNaN(parts['ECG'])) return null;

    // Clamp BPM: discard readings outside physiological range (noise filter)
    let rawBpm = parts['Maternal_BPM'] ?? 0;
    const cleanBpm = (rawBpm > BPM_VALID_MIN && rawBpm <= BPM_VALID_MAX) ? rawBpm : 0;

    return {
      ecg:        parts['ECG']            ?? 0,
      bpm:        cleanBpm,
      piezo:      parts['Piezo_Force']    ?? 0,
      kicks:      parts['Kicks_Total']    ?? 0,
      motion:     parts['Motion_Total_G'] ?? 0,
      temp:       (parts['Temp_C'] && parts['Temp_C'] >= 30) ? parts['Temp_C'] : 0,
      fallAlert:  parts['Fall_Alert'] === 1,
      sosCall:    parts['SOS_Call'] === 1,
      pressCount: parts['Press_Count']    ?? 0,
      mpuOK:      parts['MPU_OK'] !== 0,
      timestamp:  Date.now()
    };
  } catch { return null; }
}

function appendHistory(data) {
  ['ecg','bpm','piezo','kicks','motion','temp'].forEach(k => {
    history[k].push(data[k]);
    if (history[k].length > MAX_HISTORY) history[k].shift();
  });
  history.timestamps.push(data.timestamp);
  if (history.timestamps.length > MAX_HISTORY) history.timestamps.shift();
}

// ── Telegram Bot Dispatcher (Fall Alerts, Pain Alerts, Medicine Reminders) ─
function getTelegramConfig() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  return { token, chatId };
}
let lastServerTelegramTime = 0;
let lastPainTelegramTime   = 0;
const TELEGRAM_SERVER_COOLDOWN = 15000;
const PIEZO_PAIN_THRESHOLD = 24;
let piezoPainThreshold = PIEZO_PAIN_THRESHOLD;

async function sendTelegramMessage(text, label = 'alert', attempt = 1) {
  const { token, chatId } = getTelegramConfig();
  if (!token || !chatId) {
    console.warn(`⚠️ Telegram credentials not configured in .env (${label})`);
    return { ok: false, error: 'Telegram credentials not configured on server.' };
  }
  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
      signal: controller.signal
    });
    clearTimeout(timer);
    const result = await resp.json();
    if (result.ok) {
      console.log(`📱 Telegram ${label} delivered (status=${resp.status})`);
      return { ok: true };
    }
    console.warn(`⚠️ Telegram API error (${label}, status=${resp.status}):`, result.description || 'Unknown error');
    if (resp.status >= 500 && attempt < 2) {
      await new Promise(r => setTimeout(r, 1500));
      return sendTelegramMessage(text, label, attempt + 1);
    }
    return { ok: false, error: result.description || `Telegram API error (HTTP ${resp.status})` };
  } catch (err) {
    console.error(`❌ Failed to send Telegram ${label} (attempt ${attempt}):`, err.message);
    if (attempt < 2) {
      await new Promise(r => setTimeout(r, 1500));
      return sendTelegramMessage(text, label, attempt + 1);
    }
    return { ok: false, error: err.name === 'AbortError' ? 'Telegram API request timed out' : err.message };
  }
}

async function sendTelegramEmergencyAlert(text) {
  const now = Date.now();
  if (now - lastServerTelegramTime < TELEGRAM_SERVER_COOLDOWN && lastServerTelegramTime !== 0) return { ok: true, throttled: true };
  lastServerTelegramTime = now;
  return sendTelegramMessage(text, 'fall alert');
}

async function sendTelegramPainAlert(force, threshold = piezoPainThreshold, motherName = 'Mother') {
  const now = Date.now();
  if (now - lastPainTelegramTime < TELEGRAM_SERVER_COOLDOWN && lastPainTelegramTime !== 0) return { ok: true, throttled: true };
  lastPainTelegramTime = now;

  const painMsg = `🤰 *MOMCARE 360 PREGNANCY PAIN ALERT* 🚨\n\n` +
    `⚠️ *High piezo contraction / abdominal impact detected.*\n\n` +
    `👩 *Patient:* ${motherName || 'Mother'}\n` +
    `📊 *Piezo Impact Force:* ${Number(force ?? 0).toFixed(0)} raw (Alert Threshold: ≥ ${threshold} raw)\n` +
    `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
    `🩺 Please check on the mother immediately for signs of labor pain, strong contractions, or discomfort.\n` +
    `— MOMCARE 360 Autonomous Safety Array`;
  return sendTelegramMessage(painMsg, 'pregnancy pain alert');
}

async function sendTelegramMedicineReminder(med) {
  const reminderMsg = `💊 *MOMCARE 360 MEDICINE REMINDER* ⏰\n\n` +
    `👩 *Patient:* ${med.motherName || 'Mother'}\n` +
    `💊 *Medicine:* ${med.name}\n` +
    `📋 *Dosage / Instructions:* ${med.dosage || 'As prescribed'}\n` +
    `🕒 *Scheduled Time:* ${med.time}\n` +
    `🩺 *Prescribed By:* ${med.doctorName || 'Family Doctor'}\n\n` +
    `Please remind the mother to take her prescribed medicine on time.\n` +
    `— MOMCARE 360 Care Schedule`;
  return sendTelegramMessage(reminderMsg, `medicine reminder (${med.name})`);
}

function broadcast(data, source) {
  latestData = data;
  dataSource = source;
  appendHistory(data);
  io.emit('sensorData', { latest: data, history });

  // Auto-dispatch Telegram fall alert when MPU6050 crosses test threshold >= 2.0G or fall is flagged
  if (data.fallAlert || (data.motion && data.motion >= 2.0)) {
    const alertMsg = `🚨 *MOMCARE 360 EMERGENCY ALERT* 🚨\n\n` +
      `⚠️ *A possible fall has been detected for the pregnant mother.*\n\n` +
      `📋 *Trigger:* MPU6050 Fall Detection (Acceleration Test Threshold: 2.0G / 19.62 m/s²)\n` +
      `📊 *Detected G-Force:* ${(data.motion ?? 2.0).toFixed(2)} G\n` +
      `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
      `🩺 Please check her immediately and provide required assistance.\n` +
      `— MOMCARE 360 Autonomous Safety Array`;
    sendTelegramEmergencyAlert(alertMsg);
  }

  // Auto-dispatch Telegram pregnancy pain alert when Piezo Impact crosses threshold
  if (data.piezo && data.piezo >= piezoPainThreshold) {
    sendTelegramPainAlert(data.piezo, piezoPainThreshold, 'Mother');
  }
}

app.post('/api/send-telegram', async (req, res) => {
  const { message, reason, forceG, motherName } = req.body || {};
  const patientLabel = (motherName && String(motherName).trim()) ? String(motherName).trim() : 'Mother';
  const alertText = message || (`🚨 *MOMCARE 360 EMERGENCY ALERT* 🚨\n\n` +
    `⚠️ *A possible fall has been detected for the pregnant mother.*\n\n` +
    `👩 *Patient:* ${patientLabel}\n` +
    `📋 *Trigger:* MPU6050 Acceleration Test Threshold (≥ 2.0G / 19.62 m/s²)\n` +
    `📊 *Impact Force:* ${(Number(forceG) || 2.0).toFixed(2)} G\n` +
    `ℹ️ *Cause:* ${reason || 'MPU6050 High-G Motion'}\n` +
    `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
    `🩺 Please check her immediately and provide required assistance.\n` +
    `— MOMCARE 360 Autonomous Safety Array`);
  const result = await sendTelegramEmergencyAlert(alertText);
  res.status(result.ok ? 200 : 502).json(result);
});

app.post('/api/send-telegram-pain', async (req, res) => {
  const { force, threshold, motherName } = req.body || {};
  const usedThreshold = Number(threshold) > 0 ? Number(threshold) : piezoPainThreshold;
  const result = await sendTelegramPainAlert(force ?? usedThreshold, usedThreshold, motherName || 'Mother');
  res.status(result.ok ? 200 : 502).json(result);
});

// ── Doctor Medicine Prescriptions & Telegram Reminder Scheduler ────────────
const MEDICINES_FILE = path.join(__dirname, 'medicines.json');

function loadMedicinesStore() {
  try {
    if (!fs.existsSync(MEDICINES_FILE)) return { medicines: [], piezoPainThreshold: PIEZO_PAIN_THRESHOLD };
    const parsed = JSON.parse(fs.readFileSync(MEDICINES_FILE, 'utf8'));
    if (Array.isArray(parsed)) return { medicines: parsed, piezoPainThreshold: PIEZO_PAIN_THRESHOLD };
    return {
      medicines: Array.isArray(parsed.medicines) ? parsed.medicines : [],
      piezoPainThreshold: PIEZO_PAIN_THRESHOLD
    };
  } catch {
    return { medicines: [], piezoPainThreshold: PIEZO_PAIN_THRESHOLD };
  }
}

let medStore = loadMedicinesStore();
let medicinesList = medStore.medicines;
piezoPainThreshold = PIEZO_PAIN_THRESHOLD;

function saveMedicinesStore() {
  try {
    fs.writeFileSync(MEDICINES_FILE, JSON.stringify({ piezoPainThreshold, medicines: medicinesList }, null, 2), 'utf8');
  } catch (err) {
    console.error('❌ Failed to save medicines.json:', err.message);
  }
}

app.get('/api/medicines', (req, res) => {
  res.json({ ok: true, medicines: medicinesList, piezoPainThreshold });
});

app.post('/api/medicines', (req, res) => {
  const { name, dosage, time, doctorName, motherName } = req.body || {};
  if (!name || !time || !/^\d{2}:\d{2}$/.test(String(time).trim())) {
    return res.status(400).json({ ok: false, error: 'Medicine name and valid HH:MM time are required.' });
  }
  const med = {
    id: `med_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: String(name).trim(),
    dosage: String(dosage || '1 dose as prescribed').trim(),
    time: String(time).trim(),
    doctorName: String(doctorName || 'Family Doctor').trim(),
    motherName: String(motherName || 'Mother').trim(),
    active: true,
    lastSentKey: null,
    createdAt: Date.now()
  };
  medicinesList.push(med);
  saveMedicinesStore();
  res.json({ ok: true, medicine: med, medicines: medicinesList });
});

app.patch('/api/medicines/:id', (req, res) => {
  const med = medicinesList.find(m => m.id === req.params.id);
  if (!med) return res.status(404).json({ ok: false, error: 'Medicine not found.' });
  if (typeof req.body?.active === 'boolean') med.active = req.body.active;
  if (req.body?.time && /^\d{2}:\d{2}$/.test(String(req.body.time).trim())) {
    med.time = String(req.body.time).trim();
    med.lastSentKey = null;
  }
  saveMedicinesStore();
  res.json({ ok: true, medicine: med, medicines: medicinesList });
});

app.delete('/api/medicines/:id', (req, res) => {
  const before = medicinesList.length;
  medicinesList = medicinesList.filter(m => m.id !== req.params.id);
  if (medicinesList.length === before) return res.status(404).json({ ok: false, error: 'Medicine not found.' });
  saveMedicinesStore();
  res.json({ ok: true, medicines: medicinesList });
});

app.post('/api/medicines/:id/remind', async (req, res) => {
  const med = medicinesList.find(m => m.id === req.params.id);
  if (!med) return res.status(404).json({ ok: false, error: 'Medicine not found.' });
  const result = await sendTelegramMedicineReminder(med);
  res.status(result.ok ? 200 : 502).json({ ...result, medicine: med });
});

app.post('/api/pain-threshold', (req, res) => {
  res.json({ ok: true, piezoPainThreshold: PIEZO_PAIN_THRESHOLD });
});

function getIstDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hh = map.hour === '24' ? '00' : map.hour;
  const mm = map.minute;
  const currentHHMM = `${hh}:${mm}`;
  const todayKey = `${map.year}-${map.month}-${map.day}_${currentHHMM}`;
  return { currentHHMM, todayKey };
}

app.get('/api/health', (req, res) => {
  const { token, chatId } = getTelegramConfig();
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  const { currentHHMM, todayKey } = getIstDateParts();
  res.json({
    ok: true,
    groqConfigured: Boolean(groqKey && groqKey !== 'your_groq_api_key_here'),
    telegramConfigured: Boolean(token && chatId),
    timezone: 'Asia/Kolkata',
    currentIstTime: currentHHMM,
    istKey: todayKey,
    activeMedicinesCount: medicinesList.filter(m => m.active).length
  });
});

// Check scheduled medicine times every 15 seconds in Asia/Kolkata (IST)
setInterval(async () => {
  if (!medicinesList.length) return;
  const { currentHHMM, todayKey } = getIstDateParts();

  let changed = false;
  for (const med of medicinesList) {
    if (med.active && med.time === currentHHMM && med.lastSentKey !== todayKey) {
      med.lastSentKey = todayKey;
      changed = true;
      console.log(`⏰ Due medicine reminder (${currentHHMM} IST): ${med.name}`);
      const result = await sendTelegramMedicineReminder(med);
      if (result.ok) {
        io.emit('medicineReminderSent', med);
      } else {
        console.warn(`⚠️ Scheduled reminder failed for ${med.name}:`, result.error);
      }
    }
  }
  if (changed) saveMedicinesStore();
}, 15000);

// ============================================================================
//   WIFI ENDPOINT — ESP32 POSTs here
// ============================================================================
app.post('/api/data', (req, res) => {
  const senderIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').replace('::ffff:', '');

  if (senderIp && senderIp !== esp32Ip) {
    esp32Ip = senderIp;
    console.log(`✅ ESP32 connected via WiFi from ${esp32Ip}`);
    io.emit('portStatus', { status: 'wifi_connected', esp32Ip, message: `ESP32 connected via WiFi (${esp32Ip})` });
  }

  const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  const data = parseLine(body);
  if (data) {
    broadcast(data, 'wifi');
    res.json({ ok: true });
  } else {
    res.status(400).json({ ok: false, error: 'Could not parse sensor line' });
  }
});

// ============================================================================
//   SERIAL MODE — USB cable from ESP32
// ============================================================================
function trySerial() {
  if (MODE === 'wifi' || MODE === 'simulate') return;

  let SerialPort, ReadlineParser;
  try {
    ({ SerialPort }     = require('serialport'));
    ({ ReadlineParser } = require('@serialport/parser-readline'));
  } catch {
    console.log('ℹ️  serialport not available — skipping serial mode');
    return;
  }

  let retryTimer = null;

  function connectSerial() {
    if (serialActive) return;
    console.log(`🔌 Trying Serial port ${SERIAL_PORT} at ${BAUD_RATE} baud...`);
    io.emit('portStatus', { status: 'connecting', port: SERIAL_PORT });

    let port;
    try {
      port = new SerialPort({ path: SERIAL_PORT, baudRate: BAUD_RATE, autoOpen: false });
    } catch (err) {
      scheduleRetry();
      return;
    }

    port.open(err => {
      if (err) {
        console.log(`⚠️  Serial ${SERIAL_PORT} unavailable: ${err.message}`);
        io.emit('portStatus', { status: 'error', message: `Serial not available: ${err.message}` });
        scheduleRetry();
        return;
      }
      serialActive = true;
      console.log(`✅ Serial ${SERIAL_PORT} open — live USB data streaming`);
      io.emit('portStatus', { status: 'connected', port: SERIAL_PORT });

      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
      parser.on('data', line => {
        // ── RAW DEBUG: print every line from ESP32 ──
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          console.log('[RAW]', trimmed.substring(0, 120));
        }
        const data = parseLine(line);
        if (data) broadcast(data, 'serial');
      });

      port.on('close', () => {
        serialActive = false;
        console.log('⚠️  Serial port closed. Retrying in 3s...');
        io.emit('portStatus', { status: 'disconnected' });
        scheduleRetry();
      });

      port.on('error', () => {
        serialActive = false;
        scheduleRetry();
      });
    });
  }

  function scheduleRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(connectSerial, 3000);
  }

  connectSerial();
}

// ============================================================================
//   SIMULATION MODE
// ============================================================================
let simTime = 0, simKicks = 0, simBpm = 72;

function simulateData() {
  simTime += 0.05;
  simBpm = 72 + Math.sin(simTime * 0.1) * 8 + (Math.random() - 0.5) * 2;
  const phase = (simTime % (60 / simBpm)) / (60 / simBpm);
  let ecg = 2048;
  if (phase > 0.45 && phase < 0.55) ecg += Math.sin((phase - 0.45) / 0.1 * Math.PI) * 700;
  const doKick = Math.random() < 0.005;
  if (doKick) simKicks++;
  const piezo  = doKick ? 200 + Math.random() * 300 : Math.random() * 30;
  const doBump = Math.random() < 0.002;
  const motion = doBump ? 2.6 + Math.random() * 0.5 : 0.95 + (Math.random() - 0.5) * 0.1;
  const temp   = 35.0;
  return {
    ecg: Math.round(ecg), bpm: parseFloat(simBpm.toFixed(1)),
    piezo: parseFloat(piezo.toFixed(1)), kicks: simKicks,
    motion: parseFloat(motion.toFixed(3)), temp: parseFloat(temp.toFixed(2)),
    fallAlert: motion > FALL_G_THRESHOLD, mpuOK: true, timestamp: Date.now()
  };
}

// ── REST endpoints ─────────────────────────────────────────────────────────
app.get('/api/ports', async (req, res) => {
  try {
    const { SerialPort } = require('serialport');
    res.json(await SerialPort.list());
  } catch { res.json([]); }
});

app.get('/api/history', (req, res) => res.json({ latest: latestData, history }));

app.get('/api/status', (req, res) => {
  res.json({ mode: MODE, dataSource, serialActive, esp32Ip, serverIp: getLocalIp() });
});

// ── GROQ AI CHAT ENDPOINT ─────────────────────────────────────────────────
app.post('/api/chat', async (req, res) => {
  // Re-read .env so updating GROQ_API_KEY works without restarting the server
  require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });
  const apiKey = (process.env.GROQ_API_KEY || '').trim();

  if (!apiKey) {
    return res.status(503).json({ error: 'Groq API key not configured. Add GROQ_API_KEY to your .env file.' });
  }

  // Lazy-initialize or refresh Groq client on request
  groq = new Groq({ apiKey });

  const { message, vitals, language, history: chatHistory } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'No message provided.' });

  const langNames = {
    'en': 'English',
    'ta': 'Tamil (தமிழ்)',
    'hi': 'Hindi (हिन्दी)',
    'te': 'Telugu (తెలుగు)',
    'ml': 'Malayalam (മലയാളം)',
    'kn': 'Kannada (ಕನ್ನಡ)'
  };
  const targetLang = langNames[language] || 'English';

  const hasLiveReading = vitals && vitals.hasValidData && vitals.bpm > 0;

  let vitalsContext = '';
  if (hasLiveReading) {
    vitalsContext = `
CURRENT LIVE SENSOR TELEMETRY (Hardware Stream Active):
- Maternal Heart Rate: ${vitals.bpm.toFixed(1)} BPM
- Blood Oxygen (SpO2): ${vitals.spo2}%
- Body Temperature: ${vitals.temp.toFixed(1)} °C
- Blood Pressure: ${vitals.bp} mmHg
- Anemia Risk Screening: ${vitals.anemia}
- Motion (G-Force): ${vitals.motion !== undefined ? vitals.motion.toFixed(3) + ' G' : '0.98 G'}
- Fetal Kick Count: ${vitals.kicks ?? 0} kicks logged
- Fall Detection Alert: ${vitals.fallAlert ? 'YES — POSSIBLE FALL DETECTED' : 'No Fall Detected (Normal)'}
- Medication Status: ${vitals.meds || 'Taken'}
- Prototype Patient Location: Sri Shakthi College of Engineering and Technology, L&T Bypass, Chinniyampalayam, Coimbatore, Tamil Nadu, India
`;
  } else {
    vitalsContext = `
HARDWARE SENSOR STATUS: WAITING FOR SENSOR DATA (Hardware sensor stream not connected or waiting for data).
- Live Heart Rate: UNAVAILABLE / WAITING FOR SENSOR DATA
- Blood Oxygen (SpO2): UNAVAILABLE / WAITING FOR SENSOR DATA
- Body Temperature: UNAVAILABLE / WAITING FOR SENSOR DATA
- Blood Pressure: UNAVAILABLE / WAITING FOR SENSOR DATA
- Fall Status: Standby / Waiting for sensor data
- Medication Status: ${vitals?.meds || 'Taken'}
- Prototype Patient Location: Sri Shakthi College of Engineering and Technology, L&T Bypass, Chinniyampalayam, Coimbatore, Tamil Nadu, India

CRITICAL SAFETY & MEDICAL INSTRUCTION:
Because no sensor data has been received from the hardware, you MUST NOT say that the patient's heart rate, blood pressure, temperature, or vitals are "Normal", "Healthy", or "Fine".
DO NOT invent or fabricate fake numbers (such as 72 BPM, 98% SpO2, 36.8°C, or 120/80).
If the user asks: "How is my health?", "What is my heart rate?", "Is my SpO2 normal?", or "What is her blood pressure?":
Explicitly inform them that live sensor readings are currently unavailable because the hardware sensors are not transmitting data (Waiting for sensor data / Sensor not connected), and advise them to ensure the ESP32 sensor device is powered on.
`;
  }

  const systemPrompt = `You are MomCare Clinical AI, an expert, compassionate obstetric & maternal health medical assistant integrated into the MOMCARE 360 real-time IoT maternal monitoring system.

${vitalsContext}

Your clinical guidance principles:
1. Provide professional, evidence-based, compassionate, and accurate answers regarding maternal health, pregnancy stages, fetal development, nutrition, hydration, and vitals.
2. If live sensor data IS available, directly refer to the patient's live IoT sensor readings above when answering questions about current physical status, heart rate, temperature, kicks, blood pressure, or emergency status.
3. If live sensor data IS NOT available, explicitly tell the user that sensor data is currently unavailable / waiting for sensor connection. NEVER assume or state that the mother's health is normal without valid sensor data.
4. If the user asks about the patient's location or emergency, mention the prototype location: Sri Shakthi College of Engineering and Technology, L&T Bypass, Chinniyampalayam, Coimbatore, Tamil Nadu.
5. If vitals show abnormalities (e.g., Heart Rate > 120 BPM, Fever > 37.5°C, or Sudden Fall Alert), gently warn the user and recommend notifying their healthcare provider, calling 108, or contacting nearby hospitals (e.g., Pukra Super Speciality Hospital Irugur, Royal Care Super Speciality Hospital Neelambur, KMCH Avinashi Road, PSG Hospitals Peelamedu).
6. Maintain a reassuring, supportive, and respectful tone at all times.
7. Write in short, simple, everyday sentences suitable for mothers and family caregivers.
8. CRITICAL LANGUAGE REQUIREMENT: The user has selected the language: ${targetLang}.
   You MUST write your entire response fluently in ${targetLang}.
   For example, if Tamil is selected, reply strictly in Tamil script (தமிழ்).
   If Hindi is selected, reply strictly in Hindi script (हिन्दी).
   If Telugu is selected, reply strictly in Telugu script (తెలుగు).
   If Malayalam is selected, reply strictly in Malayalam script (മലയാളം).
   If Kannada is selected, reply strictly in Kannada script (ಕನ್ನಡ).
   If English is selected, reply in English.
9. CRITICAL FORMATTING RULE: Output plain text only. NEVER use asterisks (* or **), Markdown tables (| ... | or |---|), hash headings (#), or backticks. Write simple, short sentences in plain paragraphs or simple numbered points (1., 2., 3.).`;

  const isAuthError = (err) =>
    err?.status === 401 ||
    err?.error?.code === 'invalid_api_key' ||
    (typeof err?.message === 'string' && err.message.includes('Invalid API Key'));

  try {
    let completion;
    const models = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile'];
    let lastErr = null;

    const recentHistory = Array.isArray(chatHistory)
      ? chatHistory
          .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
          .slice(-8)
          .map(m => ({ role: m.role, content: m.content.trim().slice(0, 1000) }))
      : [];

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      try {
        completion = await groq.chat.completions.create({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            ...recentHistory,
            { role: 'user',   content: String(message).trim() }
          ],
          max_tokens: i === 0 ? 800 : 600,
          temperature: 0.6,
        });
        break;
      } catch (modelErr) {
        lastErr = modelErr;
        if (isAuthError(modelErr)) {
          throw modelErr;
        }
        if (i + 1 < models.length) {
          console.warn(`Fallback to ${models[i + 1]}:`, modelErr.message);
        }
      }
    }

    if (!completion) throw lastErr || new Error('No response from AI model.');

    const rawReply = completion.choices[0]?.message?.content?.trim() || 'Sorry, I could not generate a response.';
    const reply = rawReply
      .replace(/^[ \t]*\|?[ \t:-]+\|[ \t|:-]*\r?\n?/gm, '')
      .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row) => row.split('|').map(c => c.trim()).filter(Boolean).join(' - '))
      .replace(/\*{1,3}([^*]*)\*{1,3}/g, '$1')
      .replace(/\*/g, '')
      .replace(/^\s*#{1,6}\s*/gm, '')
      .replace(/`/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    res.json({ reply });
  } catch (err) {
    console.error('Groq API error:', err.message);
    if (isAuthError(err)) {
      return res.status(401).json({
        error: 'Invalid or expired Groq API key. Update GROQ_API_KEY in your .env file with a valid key from https://console.groq.com/keys'
      });
    }
    if (err?.status === 429) {
      return res.status(429).json({
        error: 'Groq AI rate limit reached. Please wait a few seconds and try again.'
      });
    }
    res.status(500).json({ error: 'AI service error: ' + err.message });
  }
});

// ── WHATSAPP ALERT ENDPOINT ───────────────────────────────────────────────
const sentAlerts = new Set();

app.post('/api/alert', async (req, res) => {
  const { alertMessage, timestamp, motherName, recipientNumber } = req.body;
  
  if (!alertMessage) return res.status(400).json({ error: 'No alertMessage provided.' });
  
  // Deduplication check
  const alertId = `${alertMessage}_${timestamp}`;
  if (sentAlerts.has(alertId)) {
    return res.json({ success: true, duplicate: true, status: 'Already notified' });
  }
  sentAlerts.add(alertId);
  
  // Prevent memory leak
  if (sentAlerts.size > 1000) {
    const firstItem = sentAlerts.values().next().value;
    sentAlerts.delete(firstItem);
  }

  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const finalRecipient = recipientNumber || process.env.WHATSAPP_RECIPIENT_NUMBER;
  const finalMotherName = motherName || 'Mom';
  
  const timeString = timestamp ? new Date(timestamp).toLocaleTimeString('en-IN') : new Date().toLocaleTimeString('en-IN');
  
  const textBody = `🚨 MOMCARE 360 ALERT\n\nMother: ${finalMotherName}\n\nAlert:\n${alertMessage}\n\nTime:\n${timeString}\n\nPlease check the mother and take appropriate action if required.\n\nThis is an AI-assisted monitoring alert and not a medical diagnosis.`;

  if (token && phoneId && finalRecipient) {
    // Real API call
    try {
      const response = await fetch(`https://graph.facebook.com/v17.0/${phoneId}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: finalRecipient,
          type: 'text',
          text: { body: textBody }
        })
      });
      
      const result = await response.json();
      if (response.ok) {
        return res.json({ success: true, status: 'SENT', recipient: finalRecipient });
      } else {
        console.error('WhatsApp API Error:', result);
        return res.status(500).json({ success: false, error: result.error?.message || 'API Error' });
      }
    } catch (err) {
      console.error('WhatsApp API Request Failed:', err);
      return res.status(500).json({ success: false, error: 'Network Error' });
    }
  } else {
    // No credentials, silently ignore instead of mock logging
    return res.json({ success: true, status: 'SKIPPED_NO_CREDENTIALS', recipient: finalRecipient });
  }
});

// ── WebSocket ──────────────────────────────────────────────────────────────
io.on('connection', socket => {
  const clientIp = socket.handshake.address.replace('::ffff:', '');
  console.log(`🖥️  Browser connected: ${clientIp} (${socket.id})`);
  socket.emit('sensorData', { latest: latestData, history });

  // Send current connection state to new browser client
  if (MODE === 'simulate') {
    socket.emit('portStatus', { status: 'simulating', message: 'Running in simulation mode' });
  } else if (esp32Ip) {
    socket.emit('portStatus', { status: 'wifi_connected', esp32Ip, message: `ESP32 connected via WiFi (${esp32Ip})` });
  } else if (serialActive) {
    socket.emit('portStatus', { status: 'connected', port: SERIAL_PORT });
  } else {
    socket.emit('portStatus', {
      status: 'wifi_waiting',
      message: `Waiting for ESP32... (flash sketch & connect to WiFi, or plug USB to ${SERIAL_PORT})`
    });
  }

  socket.on('disconnect', () => console.log(`❌ Browser disconnected: ${socket.id}`));
});

// ── Start server ───────────────────────────────────────────────────────────
const localIp = getLocalIp();

server.listen(SERVER_PORT, '0.0.0.0', () => {
  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log(`║  🌐 MomCare Dashboard                                    ║`);
  console.log(`║     Local:   http://localhost:${SERVER_PORT}                     ║`);
  console.log(`║     Network: http://${localIp}:${SERVER_PORT}                ║`);
  console.log(`║  📡 Mode: ${MODE.toUpperCase().padEnd(47)}║`);
  console.log('╠══════════════════════════════════════════════════════════╣');

  if (MODE === 'simulate') {
    console.log('║  🔄 Simulation mode — generating fake sensor data        ║');
    console.log('╚══════════════════════════════════════════════════════════╝\n');
    io.emit('portStatus', { status: 'simulating', message: 'Running in simulation mode' });
    setInterval(() => broadcast(simulateData(), 'simulate'), 50);
  } else if (MODE === 'wifi') {
    console.log(`║  📡 WiFi only — ESP32 POST to:                           ║`);
    console.log(`║     http://${localIp}:${SERVER_PORT}/api/data             ║`);
    console.log('╚══════════════════════════════════════════════════════════╝\n');
    io.emit('portStatus', { status: 'wifi_waiting', message: 'WiFi mode — waiting for ESP32...' });
  } else {
    // AUTO or SERIAL: try serial and ALSO accept WiFi POSTs
    console.log(`║  🔌 Serial: ${SERIAL_PORT} at ${BAUD_RATE} baud                     ║`);
    console.log(`║  📡 WiFi POST: http://${localIp}:${SERVER_PORT}/api/data  ║`);
    console.log('║  (whichever connects first will stream live data)        ║');
    console.log('╚══════════════════════════════════════════════════════════╝\n');
    trySerial();
  }
});
