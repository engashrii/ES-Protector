'use strict';

// Tiny ESPband telemetry receiver. Uses only Node's built-in modules.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const PROJECT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_DIR, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'latest.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ENV_FILE = path.join(PROJECT_DIR, '.env');
const PORT_ENV_FILE = path.join(__dirname, 'port.env');

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}
loadEnv(ENV_FILE);
loadEnv(PORT_ENV_FILE);

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const KEY_PATTERN = /^[A-Za-z0-9_.~+=-]{8,128}$/;
const MAX_BODY_BYTES = 16 * 1024;
const ONLINE_WINDOW_MS = 30 * 1000;

function readSavedData() {
  try {
    const value = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read saved telemetry:', error.message);
    return null;
  }
}

let latest = readSavedData();

// The ESPband API key can be set from the dashboard (saved in backend/data/config.json)
// or from ESPBAND_API_KEY in .env. A key saved from the dashboard takes priority.
function readConfig() {
  try {
    const value = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read config.json:', error.message);
    return {};
  }
}

function saveConfig(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporaryFile = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryFile, CONFIG_FILE);
}

const savedConfig = readConfig();
let apiKey = typeof savedConfig.apiKey === 'string' ? savedConfig.apiKey : (process.env.ESPBAND_API_KEY || process.env.SIM800_API_KEY || '');
let rejectedCount = 0;
let lastRejectedAt = null;

// True when the request comes from the computer that runs this server (including via its own LAN IP).
function isLocalRequest(req) {
  if (req.headers['x-forwarded-for'] || req.headers.forwarded) return false;
  const address = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (address === '127.0.0.1' || address === '::1') return true;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) if (item.address === address) return true;
  }
  return false;
}

function sendJson(res, statusCode, value) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(value));
}

function logRequest(req, status, note) {
  const ip = String(req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
  console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url} -> ${status} from ${ip}${note ? ' · ' + note : ''}`);
}

function isOnline(record) {
  if (!record || !record.receivedAt) return false;
  const received = Date.parse(record.receivedAt);
  return Number.isFinite(received) && Date.now() - received <= ONLINE_WINDOW_MS;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('Request body is too large.');
        error.statusCode = 413;
        reject(error);
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) throw new Error('Send a JSON request body.');
        resolve(JSON.parse(text));
      } catch (error) {
        error.statusCode = error.statusCode || 400;
        reject(error);
      }
    });
    req.on('error', error => {
      error.statusCode = error.statusCode || 400;
      reject(error);
    });
  });
}

function requireApiKey(req) {
  if (!apiKey) return true;
  const supplied = req.headers['x-api-key'];
  if (typeof supplied !== 'string') return false;
  const expectedBuffer = Buffer.from(apiKey);
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length !== suppliedBuffer.length) return false;
  return crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function firstValue(object, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(object, name)) return object[name];
  }
  return undefined;
}

function optionalNumber(object, names, label, min, max, allowedValues) {
  const raw = firstValue(object, names);
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  if (allowedValues && allowedValues.includes(value)) return value;
  if (value < min || value > max) throw new Error(`${label} must be between ${min} and ${max}.`);
  return value;
}

function sourceLabel(source) {
  const value = String(source || '').toLowerCase();
  if (value === 'manual') return 'Manual test';
  return 'ESPband';
}

function normalizeTelemetry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('The JSON body must be an object.');
  }

  const readings = {
    heartRate: optionalNumber(body, ['heartRate', 'heart_rate', 'hr'], 'heartRate', 20, 250),
    systolic: optionalNumber(body, ['systolic', 'sbp'], 'systolic', 40, 300),
    diastolic: optionalNumber(body, ['diastolic', 'dbp'], 'diastolic', 20, 200),
    respiratoryRate: optionalNumber(body, ['respiratoryRate', 'respiratory_rate', 'rr'], 'respiratoryRate', 1, 100),
    temperature: optionalNumber(body, ['temperature', 'temp'], 'temperature', 25, 45),
    // Signal strength 0..31 (99 = unknown).
    signalQuality: optionalNumber(body, ['signalQuality', 'signal_quality', 'csq'], 'signalQuality', 0, 31, [99]),
    latitude: optionalNumber(body, ['latitude', 'lat'], 'latitude', -90, 90),
    longitude: optionalNumber(body, ['longitude', 'lon', 'lng'], 'longitude', -180, 180)
  };

  const vitalNames = ['heartRate', 'systolic', 'diastolic', 'respiratoryRate', 'temperature'];
  if (vitalNames.every(name => readings[name] === null)) {
    throw new Error('Include at least one vital sign (heartRate, systolic, diastolic, respiratoryRate or temperature).');
  }

  const deviceId = String(body.deviceId || body.device_id || 'espband-01').trim().slice(0, 64);
  const patientName = String(body.patientName || body.patient_name || 'Unassigned').trim().slice(0, 80);
  if (!deviceId) throw new Error('deviceId cannot be empty.');

  return {
    deviceId,
    patientName: patientName || 'Unassigned',
    ...readings,
    source: sourceLabel(body.source),
    receivedAt: new Date().toISOString()
  };
}

function saveTelemetry(record) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporaryFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(record, null, 2) + '\n', 'utf8');
  fs.renameSync(temporaryFile, DATA_FILE);
  latest = record;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch (_) {
    sendJson(res, 400, { ok: false, error: 'Invalid URL path.' });
    return;
  }
  if (decodedPath === '/') decodedPath = '/index.html';

  const filePath = path.resolve(PUBLIC_DIR, `.${decodedPath}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden.' });
    return;
  }

  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      sendJson(res, 404, { ok: false, error: 'File not found.' });
      return;
    }
    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

const requestHandler = async (req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (_) {
    sendJson(res, 400, { ok: false, error: 'Invalid request URL.' });
    return;
  }

  // Lets the page read /api/health and /api/data from another address (read-only, no key data).
  if (pathname === '/api/health' || pathname === '/api/data') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      service: 'ESPband telemetry backend',
      online: isOnline(latest),
      keyEnabled: Boolean(apiKey),
      lastUpdate: latest ? latest.receivedAt : null
    });
    return;
  }

  if (pathname === '/api/data' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      data: latest,
      online: isOnline(latest)
    });
    return;
  }

  if (pathname === '/api/config' && req.method === 'GET') {
    const local = isLocalRequest(req);
    const info = { ok: true, keyEnabled: Boolean(apiKey), canManage: local, rejectedCount, lastRejectedAt };
    if (local) info.apiKey = apiKey;   // the key is only ever shown on the server computer
    sendJson(res, 200, info);
    return;
  }

  if (pathname === '/api/config' && req.method === 'POST') {
    // Allowed from the server computer, or from anywhere with the current key.
    const allowed = isLocalRequest(req) || (apiKey && requireApiKey(req));
    if (!allowed) {
      req.resume();
      logRequest(req, 403, 'key change refused');
      sendJson(res, 403, { ok: false, error: 'Change the key from the server computer, or send the current key in x-api-key.' });
      return;
    }
    try {
      const body = await readBody(req);
      let next;
      if (body && body.generate === true) {
        next = crypto.randomBytes(18).toString('base64url');
      } else if (body && typeof body.apiKey === 'string') {
        next = body.apiKey.trim();
        if (next && !KEY_PATTERN.test(next)) {
          throw new Error('Key must be 8-128 characters: letters, numbers and _ . ~ + = - only.');
        }
      } else {
        throw new Error('Send {"apiKey":"..."} (empty string disables the key) or {"generate":true}.');
      }
      saveConfig({ apiKey: next });
      apiKey = next;
      logRequest(req, 200, next ? 'API key updated' : 'API key disabled');
      sendJson(res, 200, { ok: true, keyEnabled: Boolean(next), apiKey: next });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message || 'Could not save the key.' });
      }
    }
    return;
  }

  if (pathname === '/api/data' && req.method === 'POST') {
    if (!requireApiKey(req)) {
      req.resume();
      rejectedCount += 1;
      lastRejectedAt = new Date().toISOString();
      logRequest(req, 401, 'wrong or missing x-api-key');
      sendJson(res, 401, { ok: false, error: 'Missing or incorrect x-api-key.' });
      return;
    }
    try {
      const body = await readBody(req);
      const record = normalizeTelemetry(body);
      saveTelemetry(record);
      logRequest(req, 201, `${record.deviceId} (${record.source})`);
      sendJson(res, 201, { ok: true, data: record, online: true });
    } catch (error) {
      logRequest(req, error.statusCode || 400, error.message);
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, error.statusCode || 400, { ok: false, error: error.message || 'Invalid telemetry data.' });
      }
    }
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: 'API route not found.' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method not allowed.');
    return;
  }
  serveStatic(req, res, pathname);
};

if (require.main === module) {
  const server = http.createServer(requestHandler);

  server.listen(PORT, HOST, () => {
    console.log(`ES PROTECTOR + ESPband backend listening at http://${HOST}:${PORT}`);
    console.log(`API key: ${apiKey ? 'enabled (set it in the dashboard > ESP32 API key)' : 'disabled (local demo mode) - set one in the dashboard > ESP32 API key'}`);
    console.log('ESP32 endpoint (use one of these addresses in the sketch):');
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const item of addresses || []) {
        if (item.family === 'IPv4' && !item.internal) {
          console.log(`  POST http://${item.address}:${PORT}/api/data`);
        }
      }
    }
  });

  server.on('error', error => {
    if (error.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Close the other program or set PORT in .env.`);
    else console.error('Server error:', error.message);
    process.exitCode = 1;
  });

  function shutdown() {
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = requestHandler;
