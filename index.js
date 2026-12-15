const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const express = require('express');
const cron = require('node-cron');
const pino = require('pino');
const path = require('path');
const {
  initDb, pool,
  addReminder, getReminders, markReminderSent,
  getFinances, addFinance,
  getVencimientos, addVencimiento
} = require('./db');

const OWNER_NUMBER = process.env.OWNER_NUMBER; // ej: 5212345678901 (con código país, sin +)
const CURRENCY = process.env.CURRENCY || 'MXN';
const logger = pino({ level: 'silent' });
let sock;
let myNumber = null;
let currentQrDataUrl = null; // QR generado al conectar, para servirlo en /qr

// Registro de mensajes enviados por el bot para evitar bucles infinitos
const botSentMessageIds = new Set();
const botSentTexts = new Set();

// ---------- Web server (para que el hosting gratuito detecte el puerto) ----------
const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (_req, res) => res.send('Bot de WhatsApp activo ✅'));
app.get('/qr', async (_req, res) => {
  if (sock?.user) {
    return res.send(`
      <h2>🤖 Tu bot de WhatsApp</h2>
      <p>✅ Ya estás conectado, no necesitas escanear nada.</p>
      <p>Probá en WhatsApp escribiendo <strong>menu</strong> en tu chat de Notas personales.</p>
      <hr>
      <p><strong>Comandos:</strong> menu, recordar HH:MM, gasto, ingreso, resumen, vencimientos</p>
    `);
  }
  if (currentQrDataUrl) {
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>QR WhatsApp</title>
        <style>
          body { font-family: sans-serif; text-align: center; padding: 20px; }
          img { border: 4px solid #000; padding: 10px; background: #fff; max-width: 100%; height: auto; }
          .status { color: #666; margin-top: 12px; }
        </style>
        <script>
          setTimeout(() => location.reload(), 20000);
        </script>
      </head>
      <body>
        <h2>🤖 Escanea este QR en WhatsApp</h2>
        <img src="${currentQrDataUrl}" alt="QR de WhatsApp">
        <p class="status">WhatsApp → Dispositivos vinculados → Vincular dispositivo</p>
        <p class="status">Esta página se actualiza cada 20 segundos con un QR nuevo.</p>
      </body>
      </html>
    `);
  }
  const connected = sock?.user ? true : false;
  res.send(`
    <h2>🤖 Tu bot de WhatsApp</h2>
    <p>${connected ? '✅ Ya estás conectado, no necesitas escanear nada.' : '⏳ Esperando QR... Esta página se actualiza sola cada 20 segundos.'}</p>
    <hr>
    <p><strong>Comandos:</strong> menu, recordar HH:MM, gasto, ingreso, resumen, vencimientos</p>
  `);
});
app.listen(PORT, () => console.log(`Servidor web en puerto ${PORT}`));

// ---------- Conexión a WhatsApp ----------
async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth'));
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['Asistente', 'Chrome', '1.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      currentQrDataUrl = await qrcode.toDataURL(qr);
      console.log('\n=== QR GENERADO (escanealo en /qr) ===');
    }
    if (connection === 'open') {
      console.log('✅ WhatsApp conectado exitosamente!');
      if (sock?.user?.id) {
        const detected = sock.user.id.split(':')[0].split('@')[0].replace(/\D/g, '');
        if (!process.env.OWNER_NUMBER) {
          process.env.OWNER_NUMBER = detected;
        }
        console.log(`📱 Conectado con la cuenta: ${detected}`);
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log(`Conexión cerrada (${code}). ${shouldReconnect ? 'Reconectando...' : 'Escanea el QR de nuevo en /qr.'}`);
      if (shouldReconnect) setTimeout(connect, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      try { await handleMessage(msg); } catch (e) { console.error('Error procesando mensaje:', e); }
    }
  });
}

// ---------- Utilidades ----------
function getMyNumber() {
  return process.env.OWNER_NUMBER || null;
}

function extractText(msg) {
  if (!msg.message) return '';
  const m = msg.message;
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.ephemeralMessage?.message?.conversation ||
    m.ephemeralMessage?.message?.extendedTextMessage?.text ||
    m.viewOnceMessage?.message?.extendedTextMessage?.text ||
    m.viewOnceMessageV2?.message?.extendedTextMessage?.text ||
    ''
  ).trim();
}

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const DAY_MAP = Object.fromEntries(DAY_NAMES.map((n, i) => [n, i]));

function todayStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function fmtMoney(n) {
  return new Intl.NumberFormat('es-MX', { style: 'currency', currency: CURRENCY, maximumFractionDigits: 2 }).format(n);
}

async function send(to, text) {
  if (!sock?.user) {
    console.log('⚠ Intentando enviar mensaje pero el socket no está conectado.');
    return;
  }
  try {
    console.log(`📤 Enviando respuesta a ${to}...`);
    botSentTexts.add(text);
    if (botSentTexts.size > 200) {
      const first = botSentTexts.values().next().value;
      botSentTexts.delete(first);
    }

    const sent = await sock.sendMessage(to, { text });
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 500) {
        const first = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(first);
      }
    }
    return sent;
  } catch (err) {
    console.error(`❌ Error al enviar mensaje a ${to}:`, err.message);
  }
}

function isBotMessage(msg, text) {
  if (msg?.key?.id && botSentMessageIds.has(msg.key.id)) return true;
  if (text && botSentTexts.has(text)) return true;
  if (text && (text.startsWith('🤖 *Tu Asistente Personal*') || text.startsWith('No entendí 🤔'))) return true;
  return false;
}

function isOwnerChat(from) {
  if (!from) return false;

  const ownerNum = (getMyNumber() || '').replace(/\D/g, '');
  const botNum = sock?.user?.id ? sock.user.id.split(':')[0].split('@')[0].replace(/\D/g, '') : '';
  const remoteClean = from.split('@')[0].split(':')[0].replace(/\D/g, '');

  if (sock?.user?.id && from.startsWith(sock.user.id.split(':')[0])) return true;
  if (sock?.user?.lid && from.startsWith(sock.user.lid.split('@')[0])) return true;

  if (remoteClean && ownerNum) {
    if (remoteClean === ownerNum) return true;
    if (remoteClean.length >= 8 && ownerNum.length >= 8 && (remoteClean.endsWith(ownerNum.slice(-8)) || ownerNum.endsWith(remoteClean.slice(-8)))) {
      return true;
    }
  }

  if (remoteClean && botNum) {
    if (remoteClean === botNum) return true;
    if (remoteClean.length >= 8 && botNum.length >= 8 && (remoteClean.endsWith(botNum.slice(-8)) || botNum.endsWith(remoteClean.slice(-8)))) {
      return true;
    }
  }

  return false;
}

async function sendMessageToOwner(text) {
  const num = getMyNumber();
  if (!num) {
    console.log('⚠ No hay OWNER_NUMBER configurado para notificar:', text);
    return;
  }
  const cleanNum = num.replace(/\D/g, '');
  await send(`${cleanNum}@s.whatsapp.net`, text);
}

// ---------- Menú ----------
const MENU = `🤖 *Tu Asistente Personal*

*Recordatorios* ⏰
• recordar HH:MM texto → crea recordatorio
  (ej: _recordar 19:00 pagar la luz_)
• recordar lunes 07:30 texto → un día específico
• recordatorios → ver tu lista

*Finanzas* 💰
• gasto 250 café con Ana
• ingreso 15000 sueldo
• resumen → balance del mes

*Vencimientos* 📅
• vence 2026-12-20 internet 550
  (te aviso 3 días, 1 día y el mismo día)
• vencimientos → ver la lista

*Otros*
• menu → este menú`;

// ---------- Manejo de mensajes ----------
async function handleMessage(msg) {
  if (!msg.message) return;

  const from = msg.key.remoteJid;
  if (!from || from === 'status@broadcast' || from.endsWith('@g.us')) return; // ignora estados y grupos

  const text = extractText(msg);
  if (!text) return;

  // Auto-detectar OWNER_NUMBER si aún no está en process.env
  if (!process.env.OWNER_NUMBER && sock?.user?.id) {
    process.env.OWNER_NUMBER = sock.user.id.split(':')[0].split('@')[0].replace(/\D/g, '');
    console.log(`💡 OWNER_NUMBER auto-detectado: ${process.env.OWNER_NUMBER}`);
  }

  // 1. Ignorar respuestas/mensajes generados por el propio bot
  if (isBotMessage(msg, text)) {
    console.log(`🤖 Mensaje saliente del bot ignorado: "${text.slice(0, 30)}..."`);
    return;
  }

  // 2. Ignorar mensajes de otros contactos (el bot responde ÚNICAMENTE al dueño en su propio chat)
  if (!isOwnerChat(from)) {
    console.log(`⛔ Mensaje ignorado de ${from} (no es el chat del dueño)`);
    return;
  }

  console.log(`📩 Comando recibido en Notas personales: "${text}"`);

  const lower = text.toLowerCase();

  try {
    if (lower === 'menu' || lower === 'hola' || lower === 'inicio' || lower === 'ayuda') {
      return await send(from, MENU);
    }

    // recordar [dia] HH:MM texto
    if (lower.startsWith('recordar ')) {
      const rest = text.slice(9).trim();
      let dayOfWeek = null;
      const firstWord = rest.trim().split(/\s+/)[0].toLowerCase();
      if (DAY_MAP[firstWord] !== undefined) {
        dayOfWeek = DAY_MAP[firstWord];
        rest = rest.replace(/^\S+\s+/, '').trim();
      }
      const m = rest.match(/^(\d{1,2}):(\d{2})\s+(.+)$/);
      if (!m) return send(from, 'Formato: *recordar [día] HH:MM texto*\nEj: _recordar 19:00 pagar la luz_ o _recordar lunes 07:30 gym_');
      const [, h, min, message] = m;
      if (+h > 23 || +min > 59) return send(from, 'La hora debe ser válida (00:00 a 23:59)');
      const time = `${String(h).padStart(2, '0')}:${min}`;
      await addReminder(message, time, dayOfWeek);
      const when = dayOfWeek !== null ? `los ${firstWord}s` : 'todos los días';
      return send(from, `⏰ Listo. Te recuerdo "${message}" a las ${time} ${when}.`);
    }

    if (lower === 'recordatorios') {
      const list = await getReminders();
      if (!list.length) return send(from, 'No tenés recordatorios. Creá uno con *recordar HH:MM texto*');
      const lines = list.map(r =>
        `${r.id}. ${r.day_of_week !== null ? DAY_NAMES[r.day_of_week] + ' ' : ''}${r.time} — ${r.message}`
      );
      return send(from, '⏰ *Tus recordatorios:*\n' + lines.join('\n'));
    }

    // gasto / ingreso: "gasto 250 texto"
    const finMatch = text.match(/^(gasto|ingreso)\s+([\d.,]+)\s+(.+)$/i);
    if (finMatch) {
      const tipo = finMatch[1].toLowerCase();
      const monto = parseFloat(finMatch[2].replace(',', '.'));
      if (isNaN(monto) || monto <= 0) return send(from, 'El monto no es válido.');
      await addFinance(tipo, Math.round(monto * 100) / 100, finMatch[3], todayStr());
      const emoji = tipo === 'gasto' ? '💸' : '💵';
      return send(from, `${emoji} ${tipo === 'gasto' ? 'Gasto' : 'Ingreso'} de ${fmtMoney(monto)} registrado: _${finMatch[3]}_`);
    }

    if (lower === 'resumen') {
      const month = todayStr().slice(0, 7);
      const rows = (await getFinances()).filter(f => f.fecha.startsWith(month));
      if (!rows.length) return send(from, 'Este mes no registraste movimientos.');
      const ingresos = rows.filter(f => f.tipo === 'ingreso').reduce((s, f) => s + Number(f.monto), 0);
      const gastos = rows.filter(f => f.tipo === 'gasto').reduce((s, f) => s + Number(f.monto), 0);
      const ult = rows.slice(0, 10).map(f =>
        `${f.tipo === 'gasto' ? '💸' : '💵'} ${fmtMoney(Number(f.monto))} — ${f.descripcion} (${f.fecha.slice(8)}/${f.fecha.slice(5, 7)})`
      );
      return send(from,
        `📊 *Resumen del mes ${month}*\n\n💵 Ingresos: ${fmtMoney(ingresos)}\n💸 Gastos: ${fmtMoney(gastos)}\n💰 Balance: ${fmtMoney(ingresos - gastos)}\n\n*Últimos movimientos:*\n${ult.join('\n')}`
      );
    }

    // vencimiento: "vence 2026-12-20 texto 550" o "vence 20/12/2026 texto 550"
    const vencMatch = text.match(/^vence\s+(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})\s+(.+?)\s+([\d.,]+)$/i)
      || text.match(/^vence\s+(\d{1,2}\/\d{1,2})\s+(.+?)\s+([\d.,]+)$/i);
    if (vencMatch) {
      let fechaRaw = vencMatch[1];
      let fecha;
      if (/^\d{4}-\d{2}-\d{2}$/.test(fechaRaw)) {
        fecha = fechaRaw;
      } else {
        const parts = fechaRaw.split('/');
        const year = parts.length === 3 ? parts[2] : String(new Date().getFullYear());
        fecha = `${year}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
      }
      const monto = parseFloat(vencMatch[3].replace(',', '.'));
      if (isNaN(monto)) return send(from, 'El monto no es válido.');
      await addVencimiento(vencMatch[2], Math.round(monto * 100) / 100, fecha);
      return send(from, `📅 Vencimiento registrado: *${vencMatch[2]}* por ${fmtMoney(monto)} el ${fecha}. Te aviso antes.`);
    }

    if (lower === 'vencimientos') {
      const list = await getVencimientos();
      if (!list.length) return send(from, 'No tenés vencimientos registrados. Usá *vence AAAA-MM-DD descripción monto*');
      const lines = list.map(v => `${v.fecha} — ${v.descripcion}: ${fmtMoney(Number(v.monto))}`);
      return send(from, '📅 *Tus vencimientos:*\n' + lines.join('\n'));
    }

    return send(from, 'No entendí 🤔. Escribí *menu* para ver todo lo que puedo hacer.');

  } catch (e) {
    console.error('Error:', e);
    return send(from, 'Ups, hubo un error. Intentá de nuevo.');
  }
}

// ---------- Tareas programadas (cada minuto) ----------
const notifiedVenc = new Set();

cron.schedule('* * * * *', async () => {
  if (!sock?.user) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const today = todayStr();
  const dow = now.getDay();

  for (const r of await getReminders()) {
    if (r.time !== hhmm) continue;
    if (r.day_of_week !== null && r.day_of_week !== dow) continue;
    if (r.last_sent === today) continue;
    try {
      await sendMessageToOwner(`⏰ *Recordatorio:* ${r.message}`);
      await markReminderSent(r.id, today);
    } catch (e) { console.error('Error mandando recordatorio:', e.message); }
  }

  for (const v of await getVencimientos()) {
    const daysLeft = Math.round((new Date(v.fecha) - new Date(today)) / 86400000);
    if (![3, 1, 0].includes(daysLeft)) continue;
    const key = `${v.id}-${today}-${daysLeft}`;
    if (notifiedVenc.has(key)) continue;
    notifiedVenc.add(key);
    const msg =
      daysLeft === 0
        ? `🔴 *VENCE HOY:* ${v.descripcion} por ${fmtMoney(Number(v.monto))}`
        : daysLeft === 1
          ? `🟠 *Vence mañana:* ${v.descripcion} por ${fmtMoney(Number(v.monto))}`
          : `🟡 *Vence en ${daysLeft} días:* ${v.descripcion} por ${fmtMoney(Number(v.monto))}`;
    try { await sendMessageToOwner(msg); } catch (e) { console.error('Error vencimiento:', e.message); }
  }
});

initDb().then(() => connect()).catch(console.error);
