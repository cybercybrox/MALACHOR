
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
].find(candidate => typeof candidate === 'function');

const {
    useMultiFileAuthState,
    DisconnectReason,
    Browsers
} = Baileys;

// ============================================
// MALACHOR CONFIGURATION
// ============================================

const CONFIG = {
    PORT: Number(process.env.PORT || 10000),

    WHATSAPP_NUMBER: (
        process.env.WHATSAPP_NUMBER || ''
    ).replace(/\D/g, ''),

    AUTH_DIR: process.env.AUTH_DIR ||
        path.join(process.cwd(), 'malachor-auth'),

    RECONNECT_DELAY: 5000,
    MAX_RECONNECT_DELAY: 60000
};

const logger = pino({
    level: 'silent'
});

let socket = null;
let isConnected = false;
let isRegistered = false;
let isStarting = false;
let isStopping = false;

let reconnectTimer = null;
let reconnectAttempts = 0;

let pairingRequested = false;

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
// HEALTH SERVER
// ============================================

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        const status = {
            service: 'MALACHOR',
            status: isConnected ? 'connected' : 'disconnected',
            whatsappRegistered: isRegistered,
            uptime: Math.floor(process.uptime())
        };

        res.writeHead(
            isConnected ? 200 : 503,
            { 'Content-Type': 'application/json' }
        );

        res.end(JSON.stringify(status));
        return;
    }

    res.writeHead(200, {
        'Content-Type': 'text/plain'
    });

    res.end('MALACHOR is running.');
});

server.listen(CONFIG.PORT, '0.0.0.0', () => {
    log(`Health server listening on port ${CONFIG.PORT}`);
});

// ============================================
// PAIRING CODE
// ============================================

async function requestPairingCode() {
    if (pairingRequested || isRegistered || isStopping) {
        return;
    }

    if (!CONFIG.WHATSAPP_NUMBER) {
        log('WHATSAPP_NUMBER is missing. Pairing skipped.');
        return;
    }

    pairingRequested = true;

    try {
        log('Requesting WhatsApp pairing code...');

        const code = await socket.requestPairingCode(
            CONFIG.WHATSAPP_NUMBER
        );

        log('======================================');
        log('WHATSAPP PAIRING CODE: ' + code);
        log('======================================');

        log('Enter this code in WhatsApp Linked Devices.');
        log('Keep the code private. Never share it.');

    } catch (error) {
        pairingRequested = false;

        log(`PAIRING ERROR: ${error.message}`);
    }
}

// ============================================
// RECONNECT SYSTEM
// ============================================

function scheduleReconnect() {
    if (isStopping || reconnectTimer) {
        return;
    }

    reconnectAttempts++;

    const delay = Math.min(
        CONFIG.RECONNECT_DELAY * reconnectAttempts,
        CONFIG.MAX_RECONNECT_DELAY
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
// WHATSAPP CONNECTION
// ============================================

async function startWhatsApp() {
    if (isStarting || isStopping) {
        return;
    }

    isStarting = true;

    try {
        log('Initializing WhatsApp connection...');

        await fs.mkdir(CONFIG.AUTH_DIR, {
            recursive: true
        });

        const { state, saveCreds } =
            await useMultiFileAuthState(CONFIG.AUTH_DIR);

        isRegistered = Boolean(state.creds.registered);

        pairingRequested = false;

        const version = await fetchWhatsAppWebVersion();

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

        socket.ev.on('creds.update', saveCreds);

        socket.ev.on('connection.update', async (update) => {
            const {
                connection,
                lastDisconnect
            } = update;

            if (
                connection === 'connecting' &&
                !isRegistered &&
                !pairingRequested
            ) {
                setTimeout(() => {
                    if (
                        socket &&
                        !isConnected &&
                        !isStopping
                    ) {
                        requestPairingCode();
                    }
                }, 3000);
            }

            if (connection === 'open') {
                isConnected = true;
                isRegistered = true;

                reconnectAttempts = 0;
                pairingRequested = true;

                log('======================================');
                log('WHATSAPP CONNECTED SUCCESSFULLY');
                log('MALACHOR IS ONLINE');
                log('======================================');
            }

            if (connection === 'close') {
                isConnected = false;

                const error = lastDisconnect?.error;

                const statusCode =
                    error?.output?.statusCode ||
                    error?.statusCode ||
                    'UNKNOWN';

                const reason =
                    error?.message ||
                    'Unknown connection failure';

                log('======================================');
                log('WHATSAPP CONNECTION CLOSED');
                log(`DISCONNECT CODE: ${statusCode}`);
                log(`DISCONNECT REASON: ${reason}`);
                log('======================================');

                socket = null;

                if (
                    statusCode === DisconnectReason.loggedOut
                ) {
                    log('WhatsApp logged out. Automatic reconnect stopped.');
                    return;
                }

                scheduleReconnect();
            }
        });

    } catch (error) {
        isConnected = false;
        socket = null;

        log(`CONNECTION ERROR: ${error.message}`);

        scheduleReconnect();

    } finally {
        isStarting = false;
    }
}

// ============================================
// SHUTDOWN HANDLER
// ============================================

async function shutdown(signal) {
    if (isStopping) {
        return;
    }

    isStopping = true;

    log(`${signal} received. Shutting down MALACHOR...`);

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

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
// START MALACHOR
// ============================================

if (!makeWASocket) {
    throw new Error(
        'Could not load the Baileys WhatsApp socket function.'
    );
}

log('MALACHOR CORE INITIALIZED');

startWhatsApp();
