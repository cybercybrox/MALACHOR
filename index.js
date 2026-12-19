
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';

const require = createRequire(import.meta.url);

const Baileys = require('@whiskeysockets/baileys');
const pino = require('pino');

const makeWASocket = [
    Baileys.default,
    Baileys.makeWASocket,
    Baileys
].find(item => typeof item === 'function');

const {
    useMultiFileAuthState,
    DisconnectReason,
    Browsers
} = Baileys;

// ============================================
// MALACHOR V3 | CONFIGURATION
// ============================================

const CONFIG = {
    PORT: Number(process.env.PORT || 10000),

    WHATSAPP_NUMBER: (
        process.env.WHATSAPP_NUMBER || ''
    ).replace(/\D/g, ''),

    AUTH_DIR: process.env.AUTH_DIR ||
        path.join(process.cwd(), 'malachor-auth'),

    RECONNECT_BASE: 5000,
    RECONNECT_MAX: 60000,

    PAIRING_REFRESH: 50000,
    PAIRING_RETRY_BASE: 15000,
    PAIRING_RETRY_MAX: 60000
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

let pairingReady = false;
let pairingInFlight = false;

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
// WHATSAPP WEB VERSION DETECTOR
// ============================================

async function fetchWhatsAppWebVersion() {
    log('Checking current WhatsApp Web version...');

    const response = await fetch(
        'https://web.whatsapp.com/',
        {
            signal: AbortSignal.timeout(20000),

            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',

                'Accept':
                    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',

                'Accept-Language':
                    'en-US,en;q=0.9',

                'Cache-Control':
                    'no-cache',

                'Pragma':
                    'no-cache',

                'Sec-Fetch-Dest':
                    'document',

                'Sec-Fetch-Mode':
                    'navigate',

                'Sec-Fetch-Site':
                    'none',

                'Sec-Fetch-User':
                    '?1',

                'Upgrade-Insecure-Requests':
                    '1'
            }
        }
    );

    if (!response.ok) {
        throw new Error(
            `WhatsApp version request failed: HTTP ${response.status}`
        );
    }

    const html = await response.text();

    const match = html.match(
        /"client_revision"\s*:\s*(\d+)/
    );

    if (!match) {
        throw new Error(
            'Could not find WhatsApp client revision.'
        );
    }

    const revision = Number(match[1]);

    if (!Number.isSafeInteger(revision) || revision <= 0) {
        throw new Error('Invalid WhatsApp client revision.');
    }

    const version = [2, 3000, revision];

    log(`WhatsApp Web version detected: ${version.join('.')}`);

    return version;
}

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
// HEALTH SERVER
// ============================================

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        const status = {
            service: 'MALACHOR',
            status: isConnected ? 'connected' : 'disconnected',
            whatsappRegistered: isRegistered,
            pairingActive: !isRegistered && pairingReady,
            uptime: Math.floor(process.uptime())
        };

        // Return 200 even during reconnection.
        // Avoid unnecessary Render health-check restarts.

        res.writeHead(200, {
            'Content-Type': 'application/json'
        });

        res.end(JSON.stringify(status));
        return;
    }

    res.writeHead(200, {
        'Content-Type': 'text/plain'
    });

    res.end('MALACHOR CONNECTION ENGINE ONLINE');
});

server.listen(CONFIG.PORT, '0.0.0.0', () => {
    log(`Health server listening on port ${CONFIG.PORT}`);
});

// ============================================
// PAIRING CODE ENGINE
// ============================================

function schedulePairingRequest(delay) {
    clearPairingTimer();

    if (
        isStopping ||
        isRegistered ||
        !pairingReady
    ) {
        return;
    }

    pairingTimer = setTimeout(() => {
        pairingTimer = null;
        requestPairingCode();
    }, delay);
}

async function requestPairingCode() {
    if (
        isStopping ||
        isRegistered ||
        !pairingReady ||
        pairingInFlight ||
        !socket
    ) {
        return;
    }

    if (!CONFIG.WHATSAPP_NUMBER) {
        log('ERROR: WHATSAPP_NUMBER is missing in Render.');
        return;
    }

    const activeConnection = connectionId;

    pairingInFlight = true;

    try {
        log('Requesting a fresh WhatsApp pairing code...');

        const code = await socket.requestPairingCode(
            CONFIG.WHATSAPP_NUMBER
        );

        if (
            isStopping ||
            isRegistered ||
            activeConnection !== connectionId
        ) {
            return;
        }

        pairingAttempts = 0;

        log('========================================');
        log('FRESH WHATSAPP PAIRING CODE');
        log(code);
        log('========================================');

        log('Open WhatsApp > Linked Devices.');
        log('Choose Link with phone number instead.');
        log('Enter the code shown above.');
        log('Pairing renewal is scheduled automatically.');

        // Renew before the previous code is expected to expire.
        schedulePairingRequest(CONFIG.PAIRING_REFRESH);

    } catch (error) {
        log(`PAIRING ERROR: ${error.message}`);

        pairingAttempts++;

        const delay = Math.min(
            CONFIG.PAIRING_RETRY_BASE * pairingAttempts,
            CONFIG.PAIRING_RETRY_MAX
        );

        log(
            `Next pairing attempt in ${delay / 1000} seconds.`
        );

        schedulePairingRequest(delay);

    } finally {
        pairingInFlight = false;
    }
}

// ============================================
// RECONNECT ENGINE
// ============================================

function scheduleReconnect() {
    if (
        isStopping ||
        reconnectTimer
    ) {
        return;
    }

    reconnectAttempts++;

    const delay = Math.min(
        CONFIG.RECONNECT_BASE * reconnectAttempts,
        CONFIG.RECONNECT_MAX
    );

    log(
        `Reconnect attempt ${reconnectAttempts} scheduled in ${delay / 1000}s`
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
    if (isStarting || isStopping) {
        return;
    }

    isStarting = true;

    const thisConnection = ++connectionId;

    try {
        log('Initializing MALACHOR connection engine...');

        await fs.mkdir(CONFIG.AUTH_DIR, {
            recursive: true
        });

        const {
            state,
            saveCreds
        } = await useMultiFileAuthState(CONFIG.AUTH_DIR);

        isRegistered = Boolean(state.creds.registered);

        pairingReady = false;
        pairingInFlight = false;

        clearPairingTimer();

        log(
            isRegistered
                ? 'Saved WhatsApp credentials detected.'
                : 'No registered WhatsApp session detected.'
        );

        const version = await fetchWhatsAppWebVersion();

        if (isStopping || thisConnection !== connectionId) {
            return;
        }

        socket = makeWASocket({
            version,

            auth: state,

            logger,

            browser: Browsers?.macOS
                ? Browsers.macOS('Google Chrome')
                : ['Mac OS', 'Chrome', '120.0.0'],

            printQRInTerminal: false,

            markOnlineOnConnect: false,

            syncFullHistory: false,

            connectTimeoutMs: 60000,

            defaultQueryTimeoutMs: 60000
        });

        const currentSocket = socket;

        // Save authentication updates.
        currentSocket.ev.on(
            'creds.update',
            async () => {
                try {
                    await saveCreds();

                    isRegistered = Boolean(
                        state.creds.registered
                    );

                    if (isRegistered) {
                        clearPairingTimer();
                        pairingReady = false;

                        log('WhatsApp registration confirmed.');
                        log('Pairing requests permanently stopped.');
                    }

                } catch (error) {
                    log(`CREDENTIAL SAVE ERROR: ${error.message}`);
                }
            }
        );

        // Monitor connection events.
        currentSocket.ev.on(
            'connection.update',
            async (update) => {
                if (
                    isStopping ||
                    thisConnection !== connectionId
                ) {
                    return;
                }

                const {
                    connection,
                    qr,
                    lastDisconnect
                } = update;

                // WhatsApp is ready for pairing.
                if (qr && !isRegistered) {
                    pairingReady = true;

                    log('WhatsApp pairing interface is ready.');

                    if (!pairingTimer && !pairingInFlight) {
                        requestPairingCode();
                    }
                }

                // Successful login.
                if (connection === 'open') {
                    isConnected = true;
                    isRegistered = true;

                    pairingReady = false;
                    pairingInFlight = false;

                    pairingAttempts = 0;
                    reconnectAttempts = 0;

                    clearPairingTimer();
                    clearReconnectTimer();

                    log('========================================');
                    log('WHATSAPP CONNECTED SUCCESSFULLY');
                    log('MALACHOR IS ONLINE');
                    log('========================================');

                    log('Authentication saved.');
                    log('Pairing engine disabled.');
                    log('Connection monitoring active.');
                }

                // Connection closed.
                if (connection === 'close') {
                    isConnected = false;

                    pairingReady = false;
                    pairingInFlight = false;

                    clearPairingTimer();

                    const error = lastDisconnect?.error;

                    const statusCode =
                        error?.output?.statusCode ||
                        error?.statusCode ||
                        'UNKNOWN';

                    const reason =
                        error?.message ||
                        'Unknown connection failure';

                    log('========================================');
                    log('WHATSAPP CONNECTION CLOSED');
                    log(`DISCONNECT CODE: ${statusCode}`);
                    log(`DISCONNECT REASON: ${reason}`);
                    log('========================================');

                    if (socket === currentSocket) {
                        socket = null;
                    }

                    // Logged out means saved credentials are no longer valid.
                    if (
                        statusCode === DisconnectReason.loggedOut
                    ) {
                        isRegistered = false;

                        log('WhatsApp logged out.');
                        log('Manual relinking is required.');

                        return;
                    }

                    // Reconnect using saved credentials.
                    // If not registered, pairing can start again
                    // when the new socket becomes ready.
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

    log(`${signal} received. Shutting down MALACHOR...`);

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
            process.exit(0);
        });

        setTimeout(() => {
            process.exit(0);
        }, 5000).unref();

    } catch (error) {
        log(`SHUTDOWN ERROR: ${error.message}`);
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ============================================
// MALACHOR BOOT SEQUENCE
// ============================================

if (!makeWASocket) {
    throw new Error(
        'Baileys socket function could not be loaded.'
    );
}

if (!useMultiFileAuthState) {
    throw new Error(
        'Baileys authentication function could not be loaded.'
    );
}

log('========================================');
log('MALACHOR V3');
log('CONNECTION ENGINE INITIALIZED');
log('========================================');

startWhatsApp();
