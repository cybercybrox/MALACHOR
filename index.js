
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';

// Restrict permissions on newly created files.
process.umask(0o077);

const require = createRequire(import.meta.url);
const Baileys = require('@whiskeysockets/baileys');

// Handle different CommonJS export shapes safely.
const makeWASocket = [
    Baileys.default,
    Baileys.default?.default,
    Baileys.makeWASocket,
    Baileys
].find(candidate => typeof candidate === 'function');

const {
    DisconnectReason,
    useMultiFileAuthState
} = Baileys;

// ==========================================
// CONFIGURATION
// ==========================================

const APP_NAME = 'MALACHOR';
const VERSION = '2.0.0';

const PHONE_NUMBER = String(
    process.env.WHATSAPP_NUMBER || ''
).replace(/\D/g, '');

const AUTH_DIR = path.resolve(
    process.env.AUTH_DIR || './malachor-auth'
);

const PORT = Number(process.env.PORT || 10000);

// Set this to true temporarily while pairing.
// Keep Render dashboard access private.
const SHOW_PAIRING_CODE =
    process.env.SHOW_PAIRING_CODE_IN_LOGS === 'true';

const logger = pino({
    level: 'silent'
});

// ==========================================
// VALIDATION
// ==========================================

if (typeof makeWASocket !== 'function') {
    throw new Error(
        'MALACHOR: Could not load the Baileys socket function.'
    );
}

if (typeof useMultiFileAuthState !== 'function') {
    throw new Error(
        'MALACHOR: Could not load the authentication module.'
    );
}

if (!PHONE_NUMBER || !/^\d{8,15}$/.test(PHONE_NUMBER)) {
    throw new Error(
        'MALACHOR: WHATSAPP_NUMBER is missing or invalid.'
    );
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
// HEALTH SERVER
// ==========================================

// This checks whether the Node process is alive.
// It does not expose authentication or pairing data.

const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/health') {
        res.writeHead(404, {
            'Content-Type': 'text/plain'
        });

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
        process: 'running',
        uptime: Math.floor(process.uptime())
    }));
});

server.on('error', error => {
    log(`HTTP SERVER ERROR: ${error.message}`);
    process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
    log(`Health server listening on port ${PORT}`);
});

// ==========================================
// DISCONNECT INFORMATION
// ==========================================

function getDisconnectInfo(error) {
    const statusCode =
        error?.output?.statusCode ??
        error?.data?.statusCode ??
        error?.statusCode ??
        'UNKNOWN';

    const message =
        error?.message ??
        'No disconnect message supplied';

    return {
        statusCode,
        message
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
            log('Enter it in WhatsApp Linked Devices.');
            log('Do not share this code with anyone.');
            log('================================');
        } else {
            log(
                'Pairing code generated but hidden. ' +
                'Temporarily set SHOW_PAIRING_CODE_IN_LOGS=true ' +
                'in Render to display it.'
            );
        }

    } catch (error) {
        log(
            `PAIRING REQUEST FAILED: ${error.message}`
        );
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

function scheduleReconnect(reason = 'connection lost') {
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
    if (shuttingDown || connecting) return;

    connecting = true;

    let newSocket = null;

    try {
        connectionStatus = 'connecting';

        log('Initializing WhatsApp connection...');

        await fs.mkdir(AUTH_DIR, {
            recursive: true,
            mode: 0o700
        });

        await fs.chmod(AUTH_DIR, 0o700);

        const {
            state,
            saveCreds
        } = await useMultiFileAuthState(AUTH_DIR);

        newSocket = makeWASocket({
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

        socket = newSocket;

        let pairingStarted = false;
        let closeHandled = false;

        // Save updated credentials.
        newSocket.ev.on('creds.update', async () => {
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

        newSocket.ev.on(
            'connection.update',
            async update => {
                if (socket !== newSocket || shuttingDown) {
                    return;
                }

                const {
                    connection,
                    lastDisconnect,
                    qr
                } = update;

                // ------------------------------
                // CONNECTING
                // ------------------------------

                if (connection === 'connecting') {
                    connectionStatus = 'connecting';

                    log('WhatsApp transport connecting...');

                    // Pairing-code login starts during
                    // the connecting stage, not only on QR.

                    if (
                        !state.creds.registered &&
                        !pairingStarted
                    ) {
                        pairingStarted = true;

                        pairingTimer = setTimeout(async () => {
                            pairingTimer = null;

                            if (socket !== newSocket) return;

                            await requestPairingCode(
                                newSocket,
                                state
                            );
                        }, 1500);

                        pairingTimer.unref?.();
                    }
                }

                // QR is deliberately not printed.
                // We are using phone-number pairing.

                if (qr && !state.creds.registered) {
                    log(
                        'WhatsApp offered a QR event; ' +
                        'MALACHOR is using pairing-code login.'
                    );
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
                    log(`${APP_NAME} IS ONLINE`);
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

                    if (socket === newSocket) {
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
                    // PERMANENT / MANUAL ACTION
                    // --------------------------

                    if (
                        statusCode === DisconnectReason.loggedOut
                    ) {
                        connectionStatus = 'logged_out';

                        log(
                            'WhatsApp logged out. ' +
                            'Manual re-pairing is required.'
                        );

                        return;
                    }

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
                        log(
                            'WhatsApp requested a socket restart.'
                        );

                        reconnectAttempts = 0;

                        scheduleReconnect('restart required');

                        return;
                    }

                    // --------------------------
                    // OTHER DISCONNECTIONS
                    // --------------------------

                    connectionStatus = 'disconnected';

                    scheduleReconnect(
                        `disconnect code ${statusCode}`
                    );
                }
            }
        );

    } catch (error) {
        connectionStatus = 'error';

        log(
            `CONNECTION INITIALIZATION ERROR: ${error.message}`
        );

        if (socket === newSocket) {
            socket = null;
        }

        scheduleReconnect('initialization error');

    } finally {
        connecting = false;
    }
}

// ==========================================
// STARTUP
// ==========================================

async function startMalachor() {
    log('================================');
    log(`${APP_NAME} CORE v${VERSION}`);
    log('SYSTEM INITIALIZATION');
    log('================================');

    log('Configuration validated.');

    log('Baileys module loaded.');

    try {
        await fs.mkdir(AUTH_DIR, {
            recursive: true,
            mode: 0o700
        });

        await fs.chmod(AUTH_DIR, 0o700);

        log('Authentication storage is ready.');

    } catch (error) {
        throw new Error(
            `Authentication storage unavailable: ${error.message}`
        );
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
// BOOT MALACHOR
// ==========================================

startMalachor().catch(error => {
    log(`STARTUP FAILED: ${error.message}`);
    process.exit(1);
});
