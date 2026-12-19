
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    Browsers
} from '@whiskeysockets/baileys';

import pino from 'pino';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';

// ============================================
// MALACHOR V4 | CONFIGURATION
// ============================================

const CONFIG = {
    PORT: Number(process.env.PORT || 10000),

    WHATSAPP_NUMBER: (
        process.env.WHATSAPP_NUMBER || ''
    ).replace(/\D/g, ''),

    // Local authentication storage.
    // No AUTH_DIR environment variable required.
    AUTH_FOLDER: path.resolve(
        process.cwd(),
        'malachor-auth'
    ),

    RECONNECT_BASE: 5000,
    RECONNECT_MAX: 60000,

    PAIRING_RETRY_BASE: 30000,
    PAIRING_RETRY_MAX: 120000
};

const logger = pino({
    level: 'silent'
});

// ============================================
// MALACHOR STATE
// ============================================

let socket = null;

let isConnected = false;
let isRegistered = false;
let isStarting = false;
let isStopping = false;

let reconnectAttempts = 0;
let pairingAttempts = 0;

let reconnectTimer = null;
let pairingTimer = null;

let connectionId = 0;

// ============================================
// LOGGER
// ============================================

function log(message) {
    console.log(
        `[MALACHOR] ${new Date().toISOString()} | ${message}`
    );
}

// ============================================
// HEALTH SERVER
// ============================================

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        const status = {
            service: 'MALACHOR',
            version: '4.0.0',
            status: isConnected
                ? 'connected'
                : 'disconnected',
            authenticated: isRegistered,
            uptime: Math.floor(process.uptime())
        };

        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
        });

        res.end(JSON.stringify(status));
        return;
    }

    res.writeHead(200, {
        'Content-Type': 'text/plain'
    });

    res.end('MALACHOR V4 CONNECTION ENGINE ONLINE');
});

server.listen(CONFIG.PORT, '0.0.0.0', () => {
    log(`Health server listening on port ${CONFIG.PORT}`);
});

// ============================================
// TIMER MANAGEMENT
// ============================================

function clearPairingTimer() {
    if (pairingTimer) {
        clearTimeout(pairingTimer);
        pairingTimer = null;
    }
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

// ============================================
// PAIRING RETRY ENGINE
// ============================================

function schedulePairingRetry(
    activeSocket,
    activeConnection
) {
    clearPairingTimer();

    if (
        isStopping ||
        isRegistered ||
        socket !== activeSocket ||
        activeConnection !== connectionId
    ) {
        return;
    }

    pairingAttempts++;

    const delay = Math.min(
        CONFIG.PAIRING_RETRY_BASE *
            Math.pow(2, pairingAttempts - 1),
        CONFIG.PAIRING_RETRY_MAX
    );

    log(
        `Pairing request retry scheduled in ${Math.round(delay / 1000)} seconds.`
    );

    pairingTimer = setTimeout(() => {
        pairingTimer = null;

        requestPairingCode(
            activeSocket,
            activeConnection
        );
    }, delay);
}

// ============================================
// PAIRING CODE ENGINE
// ============================================

async function requestPairingCode(
    activeSocket,
    activeConnection
) {
    if (
        isStopping ||
        isRegistered ||
        socket !== activeSocket ||
        activeConnection !== connectionId
    ) {
        return;
    }

    if (!CONFIG.WHATSAPP_NUMBER) {
        log('ERROR: WHATSAPP_NUMBER is missing.');
        return;
    }

    if (activeSocket.authState.creds.registered) {
        isRegistered = true;
        clearPairingTimer();
        return;
    }

    try {
        log('Requesting WhatsApp pairing code...');

        const code = await activeSocket.requestPairingCode(
            CONFIG.WHATSAPP_NUMBER
        );

        if (
            isStopping ||
            isRegistered ||
            socket !== activeSocket ||
            activeConnection !== connectionId
        ) {
            return;
        }

        pairingAttempts = 0;
        clearPairingTimer();

        log('========================================');
        log('NEW WHATSAPP PAIRING CODE');
        log(code);
        log('========================================');

        log('Open WhatsApp on your phone.');
        log('Go to Settings > Linked Devices.');
        log('Choose Link a Device.');
        log('Select Link with phone number instead.');
        log('Enter the code shown in your private logs.');

        log('Waiting for WhatsApp authentication...');

    } catch (error) {
        log(`PAIRING REQUEST FAILED: ${error.message}`);

        schedulePairingRetry(
            activeSocket,
            activeConnection
        );
    }
}

// ============================================
// RECONNECT ENGINE
// ============================================

function scheduleReconnect(delayOverride = null) {
    if (
        isStopping ||
        reconnectTimer
    ) {
        return;
    }

    reconnectAttempts++;

    const baseDelay = Math.min(
        CONFIG.RECONNECT_BASE *
            Math.pow(2, reconnectAttempts - 1),
        CONFIG.RECONNECT_MAX
    );

    const jitter = Math.floor(
        Math.random() * 1500
    );

    const delay = delayOverride ??
        (baseDelay + jitter);

    log(
        `Reconnect attempt ${reconnectAttempts} scheduled in ${Math.ceil(delay / 1000)} seconds.`
    );

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startWhatsApp();
    }, delay);
}

// ============================================
// WHATSAPP CONNECTION ENGINE
// ============================================

async function startWhatsApp() {
    if (
        isStarting ||
        isStopping
    ) {
        return;
    }

    isStarting = true;

    const activeConnection = ++connectionId;

    try {
        log('========================================');
        log('INITIALIZING MALACHOR V4');
        log('========================================');

        await fs.mkdir(CONFIG.AUTH_FOLDER, {
            recursive: true
        });

        const {
            state,
            saveCreds
        } = await useMultiFileAuthState(
            CONFIG.AUTH_FOLDER
        );

        isRegistered = Boolean(
            state.creds.registered
        );

        log(
            isRegistered
                ? 'Saved WhatsApp credentials detected.'
                : 'Waiting for initial WhatsApp pairing.'
        );

        // Use Baileys' bundled version defaults.
        // Avoid manually overriding the WhatsApp version.
        const newSocket = makeWASocket({
            auth: state,

            logger,

            browser: Browsers.macOS('Google Chrome'),

            markOnlineOnConnect: false,

            syncFullHistory: false,

            connectTimeoutMs: 60000,

            defaultQueryTimeoutMs: 60000
        });

        socket = newSocket;

        // ========================================
        // SAVE AUTHENTICATION
        // ========================================

        newSocket.ev.on(
            'creds.update',
            async () => {
                try {
                    await saveCreds();

                    isRegistered = Boolean(
                        state.creds.registered
                    );

                    if (isRegistered) {
                        clearPairingTimer();

                        log('WhatsApp credentials saved.');
                        log('Pairing engine disabled.');
                    }

                } catch (error) {
                    log(
                        `CREDENTIAL SAVE ERROR: ${error.message}`
                    );
                }
            }
        );

        // ========================================
        // CONNECTION EVENTS
        // ========================================

        newSocket.ev.on(
            'connection.update',
            async (update) => {
                if (
                    isStopping ||
                    activeConnection !== connectionId ||
                    socket !== newSocket
                ) {
                    return;
                }

                const {
                    connection,
                    qr,
                    lastDisconnect
                } = update;

                // --------------------------------
                // PAIRING INTERFACE READY
                // --------------------------------

                if (qr && !isRegistered) {
                    log('WhatsApp pairing interface ready.');

                    await requestPairingCode(
                        newSocket,
                        activeConnection
                    );
                }

                // --------------------------------
                // SUCCESSFUL CONNECTION
                // --------------------------------

                if (connection === 'open') {
                    isConnected = true;
                    isRegistered = true;

                    reconnectAttempts = 0;
                    pairingAttempts = 0;

                    clearPairingTimer();
                    clearReconnectTimer();

                    log('========================================');
                    log('WHATSAPP CONNECTED SUCCESSFULLY');
                    log('MALACHOR V4 IS ONLINE');
                    log('========================================');

                    log('Authentication confirmed.');
                    log('Credentials saved locally.');
                    log('Pairing requests stopped.');
                    log('Connection monitoring active.');
                }

                // --------------------------------
                // CONNECTION CLOSED
                // --------------------------------

                if (connection === 'close') {
                    isConnected = false;

                    clearPairingTimer();

                    const error = lastDisconnect?.error;

                    const statusCode =
                        error?.output?.statusCode ??
                        error?.statusCode ??
                        'UNKNOWN';

                    const reason =
                        error?.message ??
                        'Unknown connection failure';

                    log('========================================');
                    log('WHATSAPP CONNECTION CLOSED');
                    log(`DISCONNECT CODE: ${statusCode}`);
                    log(`DISCONNECT REASON: ${reason}`);
                    log('========================================');

                    if (socket === newSocket) {
                        socket = null;
                    }

                    // Logged out: remove invalid local credentials.
                    if (
                        statusCode === DisconnectReason.loggedOut
                    ) {
                        isRegistered = false;

                        log('WhatsApp session logged out.');
                        log('Removing invalid local credentials.');

                        try {
                            await fs.rm(
                                CONFIG.AUTH_FOLDER,
                                {
                                    recursive: true,
                                    force: true
                                }
                            );
                        } catch (removeError) {
                            log(
                                `AUTH CLEANUP ERROR: ${removeError.message}`
                            );
                        }

                        scheduleReconnect(5000);
                        return;
                    }

                    // Restart required after pairing or login.
                    if (
                        statusCode === DisconnectReason.restartRequired
                    ) {
                        log('WhatsApp requested a socket restart.');

                        scheduleReconnect(1500);
                        return;
                    }

                    scheduleReconnect();
                }
            }
        );

    } catch (error) {
        isConnected = false;

        log(`CONNECTION ERROR: ${error.message}`);

        scheduleReconnect();

    } finally {
        isStarting = false;
    }
}

// ============================================
// SHUTDOWN ENGINE
// ============================================

async function shutdown(signal) {
    if (isStopping) {
        return;
    }

    isStopping = true;

    log(`${signal} received. Shutting down MALACHOR V4.`);

    clearPairingTimer();
    clearReconnectTimer();

    try {
        if (socket) {
            socket.end(undefined);
            socket = null;
        }

        isConnected = false;

        server.close(() => {
            log('Health server closed.');
        });

        setTimeout(() => {
            process.exit(0);
        }, 3000).unref();

    } catch (error) {
        log(`SHUTDOWN ERROR: ${error.message}`);
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ============================================
// ERROR MONITORING
// ============================================

process.on('unhandledRejection', (error) => {
    log(
        `UNHANDLED PROMISE REJECTION: ${error?.message || error}`
    );
});

process.on('uncaughtException', (error) => {
    log(`UNCAUGHT EXCEPTION: ${error.message}`);

    process.exit(1);
});

// ============================================
// MALACHOR BOOT SEQUENCE
// ============================================

if (!CONFIG.WHATSAPP_NUMBER) {
    throw new Error(
        'Set WHATSAPP_NUMBER in Render Environment Variables.'
    );
}

if (!/^[0-9]{8,15}$/.test(CONFIG.WHATSAPP_NUMBER)) {
    throw new Error(
        'WHATSAPP_NUMBER must contain 8 to 15 digits, including country code.'
    );
}

log('============================================');
log('MALACHOR V4');
log('ADVANCED WHATSAPP CONNECTION ENGINE');
log('============================================');

startWhatsApp();
