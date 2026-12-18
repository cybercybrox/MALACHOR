
import { createRequire } from 'node:module';
import pino from 'pino';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

// ==========================================
// MALACHOR CORE v1.2
// WHATSAPP CONNECTION ENGINE
// ==========================================

const require = createRequire(import.meta.url);

const Baileys = require('@whiskeysockets/baileys');

const makeWASocket =
  typeof Baileys === 'function'
    ? Baileys
    : Baileys.default || Baileys.makeWASocket;

const {
  DisconnectReason,
  useMultiFileAuthState
} = Baileys;

// ==========================================
// CONFIGURATION
// ==========================================

const APP_NAME = 'MALACHOR';
const VERSION = '1.2.0';

const PHONE_NUMBER = process.env.WHATSAPP_NUMBER;

const AUTH_DIR =
  process.env.AUTH_DIR ||
  path.join(process.cwd(), 'malachor-auth');

const PORT = Number(process.env.PORT || 10000);

const logger = pino({ level: 'silent' });

// ==========================================
// SYSTEM STATE
// ==========================================

let socket = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;
let connecting = false;
let connectionStatus = 'starting';

// ==========================================
// VALIDATE BAILEYS
// ==========================================

if (typeof makeWASocket !== 'function') {
  throw new Error(
    'MALACHOR ERROR: Baileys socket function unavailable.'
  );
}

if (typeof useMultiFileAuthState !== 'function') {
  throw new Error(
    'MALACHOR ERROR: Authentication module unavailable.'
  );
}

// ==========================================
// LOGGER
// ==========================================

function log(message) {
  console.log(
    `[${APP_NAME}] ${new Date().toISOString()} | ${message}`
  );
}

// ==========================================
// RENDER HEALTH SERVER
// ==========================================

const server = http.createServer((req, res) => {

  if (req.url === '/health') {

    const connected =
      connectionStatus === 'connected';

    res.writeHead(connected ? 200 : 503, {
      'Content-Type': 'application/json'
    });

    res.end(JSON.stringify({
      application: APP_NAME,
      version: VERSION,
      status: connectionStatus,
      uptime: process.uptime()
    }));

    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/plain'
  });

  res.end(`${APP_NAME} CORE ONLINE`);
});

server.listen(PORT, '0.0.0.0', () => {
  log(`Health server listening on port ${PORT}`);
});

// ==========================================
// RECONNECTION ENGINE
// ==========================================

function scheduleReconnect() {

  if (shuttingDown || reconnectTimer) return;

  connectionStatus = 'reconnecting';

  reconnectAttempts++;

  const delay = Math.min(
    5000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  log(
    `Reconnect attempt ${reconnectAttempts} scheduled in ${delay / 1000}s`
  );

  reconnectTimer = setTimeout(async () => {

    reconnectTimer = null;

    await connectWhatsApp();

  }, delay);
}

// ==========================================
// WHATSAPP CONNECTION ENGINE
// ==========================================

async function connectWhatsApp() {

  if (shuttingDown || connecting) return;

  connecting = true;

  try {

    connectionStatus = 'starting';

    log('Initializing WhatsApp connection...');

    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({

      auth: state,

      logger,

      printQRInTerminal: false,

      markOnlineOnConnect: false,

      syncFullHistory: false,

      connectTimeoutMs: 60000,

      defaultQueryTimeoutMs: 60000

    });

    socket = sock;

    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    // ======================================
    // CONNECTION EVENTS
    // ======================================

    sock.ev.on('connection.update', async (update) => {

      const {
        connection,
        lastDisconnect,
        qr
      } = update;

      // ------------------------------------
      // PAIRING CODE
      // ------------------------------------

      if (
        qr &&
        !state.creds.registered &&
        !pairingRequested
      ) {

        pairingRequested = true;

        try {

          log('New WhatsApp session detected.');

          log('Requesting pairing code...');

          const code = await sock.requestPairingCode(
            PHONE_NUMBER
          );

          log('================================');
          log(`PAIRING CODE: ${code}`);
          log('Open WhatsApp Linked Devices to pair.');
          log('================================');

        } catch (error) {

          pairingRequested = false;

          log(`Pairing error: ${error.message}`);

        }

      }

      // ------------------------------------
      // CONNECTION OPEN
      // ------------------------------------

      if (connection === 'open') {

        connectionStatus = 'connected';

        reconnectAttempts = 0;

        if (reconnectTimer) {

          clearTimeout(reconnectTimer);

          reconnectTimer = null;

        }

        log('================================');
        log('WHATSAPP CONNECTION SUCCESSFUL');
        log(`${APP_NAME} IS ONLINE.`);
        log('================================');

      }

      // ------------------------------------
      // CONNECTION CLOSED
      // ------------------------------------

      if (connection === 'close') {

        connectionStatus = 'disconnected';

        if (socket === sock) {
          socket = null;
        }

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {

          connectionStatus = 'logged_out';

          log('WhatsApp session logged out.');

          log('Manual re-pairing required.');

          return;

        }

        log('WhatsApp connection closed.');

        scheduleReconnect();

      }

    });

  } catch (error) {

    connectionStatus = 'error';

    log(`Connection error: ${error.message}`);

    scheduleReconnect();

  } finally {

    connecting = false;

  }

}

// ==========================================
// STARTUP VALIDATION
// ==========================================

async function startMalachor() {

  log('================================');
  log(`${APP_NAME} CORE v${VERSION}`);
  log('SYSTEM INITIALIZATION');
  log('================================');

  if (
    !PHONE_NUMBER ||
    !/^\d{8,15}$/.test(PHONE_NUMBER)
  ) {

    log('ERROR: WHATSAPP_NUMBER is missing or invalid.');

    process.exit(1);

  }

  log('Configuration validated.');

  log(`Baileys module loaded successfully.`);

  try {

    await fs.mkdir(AUTH_DIR, { recursive: true });

    log('Authentication storage ready.');

  } catch (error) {

    log(`Storage error: ${error.message}`);

    process.exit(1);

  }

  await connectWhatsApp();

}

// ==========================================
// SAFE SHUTDOWN
// ==========================================

async function shutdown(signal) {

  if (shuttingDown) return;

  shuttingDown = true;

  connectionStatus = 'stopping';

  log(`Shutdown signal received: ${signal}`);

  if (reconnectTimer) {

    clearTimeout(reconnectTimer);

    reconnectTimer = null;

  }

  try {

    if (socket) {

      socket.end(undefined);

      socket = null;

    }

  } catch (error) {

    log(`Socket shutdown warning: ${error.message}`);

  }

  server.close(() => {

    log(`${APP_NAME} shutdown complete.`);

    process.exit(0);

  });

  setTimeout(() => {

    process.exit(0);

  }, 5000).unref();

}

// ==========================================
// PROCESS EVENTS
// ==========================================

process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {

  log(`Unhandled rejection: ${String(error)}`);

});

process.on('uncaughtException', (error) => {

  log(`Critical exception: ${error.message}`);

  process.exit(1);

});

// ==========================================
// START MALACHOR
// ==========================================

startMalachor().catch((error) => {

  log(`Startup failed: ${error.message}`);

  process.exit(1);

});
