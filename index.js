
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

import pino from 'pino';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';

// ==========================================
// MALACHOR CORE v1.0
// WhatsApp Connection Engine
// ==========================================

const APP_NAME = 'MALACHOR';
const PHONE_NUMBER = process.env.WHATSAPP_NUMBER;

const AUTH_DIR = process.env.AUTH_DIR ||
  (process.env.RENDER
    ? '/var/data/malachor-auth'
    : './malachor-auth');

const PORT = Number(process.env.PORT || 10000);

const logger = pino({ level: 'silent' });

let socket = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;

// ==========================================
// SYSTEM LOGGING
// ==========================================

function log(message) {
  console.log(
    `[${APP_NAME}] ${new Date().toISOString()} | ${message}`
  );
}

// ==========================================
// BASIC HEALTH SERVER FOR RENDER
// ==========================================

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, {
      'Content-Type': 'application/json'
    });

    res.end(JSON.stringify({
      name: APP_NAME,
      status: socket ? 'running' : 'starting',
      whatsapp: 'connection-managed-separately'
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
// WHATSAPP CONNECTION
// ==========================================

async function connectWhatsApp() {
  if (shuttingDown) return;

  try {
    log('Initializing connection engine...');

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

    // Save authentication updates automatically.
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

      // Generate pairing code only for a new login.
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
          log('WHATSAPP PAIRING CODE: ' + code);
          log('Enter this code in WhatsApp Linked Devices.');
          log('================================');

        } catch (error) {
          pairingRequested = false;
          log('Pairing request failed: ' + error.message);
        }
      }

      // Successfully connected.
      if (connection === 'open') {
        reconnectAttempts = 0;

        log('================================');
        log('WHATSAPP CONNECTION SUCCESSFUL');
        log('MALACHOR IS ONLINE.');
        log('================================');
      }

      // Connection closed.
      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        socket = null;

        if (statusCode === DisconnectReason.loggedOut) {
          log('WhatsApp session logged out.');
          log('Manual re-pairing is required.');
          return;
        }

        log('WhatsApp connection closed.');

        scheduleReconnect();
      }
    });

  } catch (error) {
    log('Connection engine error: ' + error.message);

    scheduleReconnect();
  }
}

// ==========================================
// AUTOMATIC RECONNECTION
// ==========================================

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;

  reconnectAttempts++;

  const delay = Math.min(
    5000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  log(
    `Reconnecting in ${Math.round(delay / 1000)} seconds.`
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await connectWhatsApp();
  }, delay);
}

// ==========================================
// STARTUP VALIDATION
// ==========================================

async function startMalachor() {
  log('================================');
  log('MALACHOR CORE v1.0');
  log('SYSTEM INITIALIZATION');
  log('================================');

  if (!PHONE_NUMBER || !/^\d{8,15}$/.test(PHONE_NUMBER)) {
    log('ERROR: WHATSAPP_NUMBER is missing or invalid.');
    process.exit(1);
  }

  log('Configuration validated.');
  log('Authentication storage initialized.');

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
  }

  try {
    if (socket) {
      socket.end(undefined);
      socket = null;
    }
  } catch (error) {
    log('Socket shutdown warning: ' + error.message);
  }

  server.close(() => {
    log('MALACHOR shutdown complete.');
    process.exit(0);
  });

  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {
  log('Unhandled promise rejection: ' + String(error));
});

process.on('uncaughtException', (error) => {
  log('Critical exception: ' + error.message);
  process.exit(1);
});

// ==========================================
// BOOT MALACHOR
// ==========================================

startMalachor().catch((error) => {
  log('Startup failed: ' + error.message);
  process.exit(1);
});
