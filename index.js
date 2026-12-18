import * as Baileys from '@whiskeysockets/baileys';

const makeWASocket =
  Baileys.default || Baileys.makeWASocket;

const {
  DisconnectReason,
  useMultiFileAuthState
} = Baileys;

import pino from 'pino';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

// ==========================================
// MALACHOR CORE v1.1
// WHATSAPP CONNECTION ENGINE
// ==========================================

const APP_NAME = 'MALACHOR';
const PHONE_NUMBER = process.env.WHATSAPP_NUMBER;

const AUTH_DIR = process.env.AUTH_DIR ||
  path.join(process.cwd(), 'malachor-auth');

const PORT = Number(process.env.PORT || 10000);

const logger = pino({ level: 'silent' });

let socket = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;
let connecting = false;

// ==========================================
// SYSTEM LOGGER
// ==========================================

function log(message) {
  console.log(
    `[${APP_NAME}] ${new Date().toISOString()} | ${message}`
  );
}

// ==========================================
// HEALTH SERVER
// ==========================================

const server = http.createServer((req, res) => {

  if (req.url === '/health') {

    const connected = socket?.user != null;

    res.writeHead(connected ? 200 : 503, {
      'Content-Type': 'application/json'
    });

    res.end(JSON.stringify({
      application: APP_NAME,
      version: '1.1.0',
      status: connected ? 'connected' : 'disconnected',
      uptime: process.uptime()
    }));

    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/plain'
  });

  res.end('MALACHOR CORE ONLINE');
});

server.listen(PORT, '0.0.0.0', () => {
  log(`Health server listening on port ${PORT}`);
});

// ==========================================
// RECONNECTION SYSTEM
// ==========================================

function scheduleReconnect() {

  if (shuttingDown || reconnectTimer) return;

  reconnectAttempts++;

  const delay = Math.min(
    5000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  log(
    `Reconnect attempt ${reconnectAttempts} scheduled in ${delay / 1000}s.`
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
      defaultQueryTimeoutMs: 60000,

      browser: ['MALACHOR', 'Chrome', '1.0.0']

    });

    socket = sock;

    let pairingRequested = false;
    let pairCodeInProgress = false;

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

      // Pairing code for a new session.
      if (
        qr &&
        !state.creds.registered &&
        !pairingRequested &&
        !pairCodeInProgress
      ) {

        pairingRequested = true;
        pairCodeInProgress = true;

        try {

          log('New WhatsApp session detected.');
          log('Requesting pairing code...');

          const code = await sock.requestPairingCode(
            PHONE_NUMBER
          );

          log('================================');
          log(`PAIRING CODE: ${code}`);
          log('Enter this code in WhatsApp Linked Devices.');
          log('================================');

        } catch (error) {

          pairingRequested = false;

          log(`Pairing error: ${error.message}`);

        } finally {

          pairCodeInProgress = false;

        }
      }

      // Connection successful.
      if (connection === 'open') {

        reconnectAttempts = 0;

        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }

        log('================================');
        log('WHATSAPP CONNECTION SUCCESSFUL');
        log('MALACHOR IS ONLINE.');
        log('================================');

      }

      // Connection closed.
      if (connection === 'close') {

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        if (socket === sock) {
          socket = null;
        }

        if (statusCode === DisconnectReason.loggedOut) {

          log('WhatsApp session logged out.');
          log('Manual re-pairing required.');

          return;
        }

        if (
          statusCode === DisconnectReason.restartRequired
        ) {

          log('WhatsApp requested a connection restart.');

        } else {

          log('WhatsApp connection closed.');

        }

        scheduleReconnect();

      }

    });

  } catch (error) {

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
  log('MALACHOR CORE v1.1');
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

  log('Authentication directory: ' + AUTH_DIR);

  try {

    await fs.mkdir(AUTH_DIR, { recursive: true });

    log('Authentication storage ready.');

  } catch (error) {

    log(`Storage initialization failed: ${error.message}`);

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

    log('MALACHOR shutdown complete.');

    process.exit(0);

  });

  setTimeout(() => {

    process.exit(0);

  }, 5000).unref();

}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ==========================================
// ERROR HANDLING
// ==========================================

process.on('unhandledRejection', (error) => {

  log(`Unhandled promise rejection: ${String(error)}`);

});

process.on('uncaughtException', (error) => {

  log(`Critical exception: ${error.message}`);

  process.exit(1);

});

// ==========================================
// BOOT MALACHOR
// ==========================================

startMalachor().catch((error) => {

  log(`Startup failed: ${error.message}`);

  process.exit(1);

});
