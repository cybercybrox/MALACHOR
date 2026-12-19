
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';

// ==========================================
// MALACHOR CORE v2.1
// WHATSAPP CONNECTION ENGINE
// ==========================================

process.umask(0o077);

const require = createRequire(import.meta.url);
const Baileys = require('@whiskeysockets/baileys');

const makeWASocket =
    Baileys.default ||
    Baileys.makeWASocket ||
    Baileys;

const {
    DisconnectReason,
    useMultiFileAuthState
} = Baileys;

// ==========================================
// CONFIGURATION
// ==========================================

const APP_NAME = 'MALACHOR';
const VERSION = '2.1.0';

const PHONE_NUMBER = String(
    process.env.WHATSAPP_NUMBER || ''
).replace(/\D/g, '');

const AUTH_DIR = path.resolve(
    process.env.AUTH_DIR || './malachor-auth'
);

const PORT = Number(process.env.PORT || 10000);

const SHOW_PAIRING_CODE =
    process.env.SHOW_PAIRING_CODE_IN_LOGS === 'true';

const logger = pino({
    level: 'silent'
});

// ==========================================
// VALIDATION
// ==========================================

if (typeof makeWASocket !== 'function') {
    throw new Error('Baileys socket function unavailable.');
}

if (typeof useMultiFileAuthState !== 'function') {
    throw new Error('Baileys authentication module unavailable.');
}

if (!PHONE_NUMBER || !/^\d{8,15}$/.test(PHONE_NUMBER)) {
    throw new Error('WHATSAPP_NUMBER is missing or invalid.');
}

// ==========================================
// SYSTEM STATE
// ==========================================

let socket = null;
let connectionStatus = 'starting';

let reconnectTimer = null;
let reconnectAttempts = 0;

let connecting = false;
let shuttingDown = false;

let pairingTimer = null;

// ==========================================
// LOGGER
// ==========================================

function log(message) {
    console.log(
        `[${APP_NAME}] ${new Date().toISOString()} | ${message}`
    );
}

// ==========================================
// WHATSAPP WEB VERSION DETECTOR
// ==========================================

async function fetchWhatsAppWebVersion() {

    log('Checking current WhatsApp Web version...');

    const response = await fetch(
        'https://web.whatsapp.com/sw.js',
        {
            signal: AbortSignal.timeout(15000),
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36'
            }
        }
    );

    if (!response.ok) {
        throw new Error(
            `WhatsApp version request failed: HTTP ${response.status}`
        );
    }

    const script = await response.text();

    const patterns = [
        /client_revision\s*:\s*(\d+)/i,
        /"client_revision"\s*:\s*(\d+)/i
    ];

    let revision = null;

    for (const pattern of patterns) {
        const match = script.match(pattern);

        if (match) {
            revision = Number(match[1]);
            break;
        }
    }

    if (
        !Number.isSafeInteger(revision) ||
        revision <= 0
    ) {
        throw new Error(
            'Could not identify the WhatsApp Web client revision.'
        );
    }

    const version = [2, 3000, revision];

    log(
        `WhatsApp Web version detected: ${version.join('.')}`
    );

    return version;
}

// ==========================================
// HEALTH SERVER
// ==========================================

const server = http.createServer((req, res) => {

    if (req.method !== 'GET' || req.url !== '/health') {

        res.writeHead(404);
        res.end('Not found');

        return;
    }

    res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
    });

    res.end(JSON.stringify({
        application: APP_NAME,
        version: VERSION,
        status: connectionStatus,
        uptime: Math.floor(process.uptime())
    }));
});

server.on('error', error => {
    log(`SERVER ERROR: ${error.message}`);
    process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
    log(`Health server listening on port ${PORT}`);
});

// ==========================================
// DISCONNECT DETAILS
// ==========================================

function getDisconnectInfo(error) {

    return {
        statusCode:
            error?.output?.statusCode ??
            error?.data?.statusCode ??
            error?.statusCode ??
            'UNKNOWN',

        message:
            error?.message ||
            'No disconnect reason supplied'
    };
}

// ==========================================
// PAIRING CODE ENGINE
// ==========================================

async function requestPairingCode(sock, state) {

    if (state.creds.registered) return;
    if (socket !== sock) return;
    if (shuttingDown) return;

    try {

        log('Requesting WhatsApp pairing code...');

        const code = await sock.requestPairingCode(
            PHONE_NUMBER
        );

        if (socket !== sock || shuttingDown) return;

        if (SHOW_PAIRING_CODE) {

            log('================================');
            log(`PRIVATE PAIRING CODE: ${code}`);
            log('Do not share this code.');
            log('================================');

        } else {

            log(
                'Pairing code generated but hidden. ' +
                'Enable private pairing logs temporarily.'
            );
        }

    } catch (error) {

        log(`PAIRING ERROR: ${error.message}`);

    }
}

// ==========================================
// RECONNECTION ENGINE
// ==========================================

function clearReconnectTimer() {

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(reason) {

    if (shuttingDown || reconnectTimer) return;

    connectionStatus = 'reconnecting';

    reconnectAttempts++;

    const delay = Math.min(
        5000 * Math.pow(2, reconnectAttempts - 1),
        60000
    );

    log(
        `Reconnect ${reconnectAttempts} scheduled in ` +
        `${delay / 1000}s. Reason: ${reason}`
    );

    reconnectTimer = setTimeout(async () => {

        reconnectTimer = null;

        await connectWhatsApp();

    }, delay);

    reconnectTimer.unref?.();
}

// ==========================================
// WHATSAPP CONNECTION ENGINE
// ==========================================

async function connectWhatsApp() {

    if (shuttingDown || connecting || socket) return;

    connecting = true;

    let sock = null;

    try {

        connectionStatus = 'connecting';

        log('Initializing WhatsApp connection...');

        // ------------------------------
        // AUTHENTICATION STORAGE
        // ------------------------------

        await fs.mkdir(AUTH_DIR, {
            recursive: true,
            mode: 0o700
        });

        await fs.chmod(AUTH_DIR, 0o700);

        const {
            state,
            saveCreds
        } = await useMultiFileAuthState(AUTH_DIR);

        // ------------------------------
        // FETCH LIVE WHATSAPP VERSION
        // ------------------------------

        const waVersion =
            await fetchWhatsAppWebVersion();

        // ------------------------------
        // CREATE SOCKET
        // ------------------------------

        sock = makeWASocket({

            version: waVersion,

            auth: state,

            logger,

            browser: [
                'MALACHOR',
                'Chrome',
                '1.0.0'
            ],

            markOnlineOnConnect: false,

            syncFullHistory: false,

            connectTimeoutMs: 60000,

            defaultQueryTimeoutMs: 60000

        });

        socket = sock;

        let pairingRequested = false;
        let closeHandled = false;

        // ------------------------------
        // SAVE CREDENTIALS
        // ------------------------------

        sock.ev.on('creds.update', async () => {

            try {

                await saveCreds();

            } catch (error) {

                log(
                    `CREDENTIAL SAVE ERROR: ${error.message}`
                );

            }

        });

        // ==================================
        // CONNECTION EVENTS
        // ==================================

        sock.ev.on('connection.update', async update => {

            if (socket !== sock || shuttingDown) return;

            const {
                connection,
                qr,
                lastDisconnect
            } = update;

            // ------------------------------
            // PAIRING CODE
            // ------------------------------

            // Baileys emits the QR event even when
            // using phone-number pairing.
            // We use the event as the trigger but
            // never print the QR contents.

            if (
                qr &&
                !state.creds.registered &&
                !pairingRequested
            ) {

                pairingRequested = true;

                if (pairingTimer) {
                    clearTimeout(pairingTimer);
                }

                pairingTimer = setTimeout(async () => {

                    pairingTimer = null;

                    if (socket !== sock) return;

                    await requestPairingCode(
                        sock,
                        state
                    );

                }, 1000);

            }

            // ------------------------------
            // CONNECTING
            // ------------------------------

            if (connection === 'connecting') {

                connectionStatus = 'connecting';

                log('WhatsApp transport connecting...');

            }

            // ------------------------------
            // CONNECTION OPEN
            // ------------------------------

            if (connection === 'open') {

                connectionStatus = 'connected';

                reconnectAttempts = 0;

                clearReconnectTimer();

                if (pairingTimer) {
                    clearTimeout(pairingTimer);
                    pairingTimer = null;
                }

                log('================================');
                log('WHATSAPP CONNECTION SUCCESSFUL');
                log('MALACHOR IS ONLINE');
                log('================================');

            }

            // ------------------------------
            // CONNECTION CLOSED
            // ------------------------------

            if (
                connection === 'close' &&
                !closeHandled
            ) {

                closeHandled = true;

                if (pairingTimer) {
                    clearTimeout(pairingTimer);
                    pairingTimer = null;
                }

                if (socket === sock) {
                    socket = null;
                }

                const {
                    statusCode,
                    message
                } = getDisconnectInfo(
                    lastDisconnect?.error
                );

                log('================================');
                log('WHATSAPP CONNECTION CLOSED');
                log(`DISCONNECT CODE: ${statusCode}`);
                log(`DISCONNECT REASON: ${message}`);
                log('================================');

                // --------------------------
                // LOGGED OUT
                // --------------------------

                if (
                    statusCode === DisconnectReason.loggedOut
                ) {

                    connectionStatus = 'logged_out';

                    log(
                        'Session logged out. Manual pairing required.'
                    );

                    return;
                }

                // --------------------------
                // CONNECTION REPLACED
                // --------------------------

                if (
                    statusCode ===
                    DisconnectReason.connectionReplaced
                ) {

                    connectionStatus = 'connection_replaced';

                    log(
                        'Another connection replaced this session. ' +
                        'Automatic reconnect stopped.'
                    );

                    return;
                }

                // --------------------------
                // RESTART REQUIRED
                // --------------------------

                if (
                    statusCode ===
                    DisconnectReason.restartRequired
                ) {

                    reconnectAttempts = 0;

                    scheduleReconnect('restart required');

                    return;
                }

                // --------------------------
                // OTHER ERRORS
                // --------------------------

                connectionStatus = 'disconnected';

                scheduleReconnect(
                    `disconnect code ${statusCode}`
                );

            }

        });

    } catch (error) {

        connectionStatus = 'error';

        log(
            `CONNECTION ERROR: ${error.message}`
        );

        if (socket === sock) {
            socket = null;
        }

        scheduleReconnect('connection initialization failed');

    } finally {

        connecting = false;

    }

}

// ==========================================
// START MALACHOR
// ==========================================

async function startMalachor() {

    log('================================');
    log(`${APP_NAME} CORE v${VERSION}`);
    log('SYSTEM INITIALIZATION');
    log('================================');

    log('Configuration validated.');

    log('Baileys module loaded.');

    await fs.mkdir(AUTH_DIR, {
        recursive: true,
        mode: 0o700
    });

    await fs.chmod(AUTH_DIR, 0o700);

    log('Authentication storage ready.');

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

    clearReconnectTimer();

    if (pairingTimer) {
        clearTimeout(pairingTimer);
        pairingTimer = null;
    }

    try {

        if (socket) {

            const oldSocket = socket;

            socket = null;

            oldSocket.end(undefined);

        }

    } catch (error) {

        log(
            `Socket shutdown warning: ${error.message}`
        );

    }

    server.close(() => {

        log('MALACHOR shutdown complete.');

        process.exit(0);

    });

    setTimeout(() => {

        process.exit(0);

    }, 5000).unref();

}

// ==========================================
// PROCESS EVENTS
// ==========================================

process.on('SIGTERM', () => {
    shutdown('SIGTERM');
});

process.on('SIGINT', () => {
    shutdown('SIGINT');
});

process.on('unhandledRejection', error => {

    log(
        `UNHANDLED REJECTION: ${
            error?.message || String(error)
        }`
    );

});

process.on('uncaughtException', error => {

    log(
        `CRITICAL EXCEPTION: ${error.message}`
    );

    process.exit(1);

});

// ==========================================
// BOOT
// ==========================================

startMalachor().catch(error => {

    log(`STARTUP FAILED: ${error.message}`);

    process.exit(1);

});
