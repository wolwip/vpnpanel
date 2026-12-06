import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import net from "node:net";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT      = Number(process.env.PORT || 3000);
const DATA_DIR  = process.env.DATA_DIR  || path.join(__dirname, "data");
const DB_FILE   = path.join(DATA_DIR, "vpnpanel.sqlite");
const TG_TOKEN  = process.env.TG_TOKEN  || "";
const TG_CHAT   = process.env.TG_CHAT   || "";
const MONITOR_INTERVAL = Number(process.env.MONITOR_INTERVAL || 5) * 60 * 1000;
const MONITOR_TIMEOUT  = Number(process.env.MONITOR_TIMEOUT  || 3000);
const PASS_FILE = path.join(DATA_DIR, "password.txt");
const PANEL_KEY_FILE = path.join(DATA_DIR, ".panel-key");
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_BODY_BYTES = 64 * 1024;
const MIN_PASSWORD_LENGTH = 15;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// ─── Пароль ────────────────────────────────────────────────────────────────────
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  try {
    const [salt, hash] = stored.split(":");
    return crypto.timingSafeEqual(
      Buffer.from(crypto.scryptSync(password, salt, 64).toString("hex")),
      Buffer.from(hash)
    );
  } catch { return false; }
}
function getPasswordHash() {
  return readFileSync(PASS_FILE, "utf8").trim();
}
function validNewPassword(password) {
  return typeof password === "string" && password.length >= MIN_PASSWORD_LENGTH &&
    Buffer.byteLength(password) <= 1024;
}
function savePassword(hash, beforeReplace = () => {}) {
  const tmp = PASS_FILE + "." + crypto.randomUUID();
  try {
    writeFileSync(tmp, hash, { flag: "wx", mode: 0o600 });
    beforeReplace();
    renameSync(tmp, PASS_FILE);
  } finally {
    rmSync(tmp, { force: true });
  }
}
const initializePassword = process.argv[2] === "--init-password";
if (initializePassword || !existsSync(PASS_FILE)) {
  if (existsSync(PASS_FILE)) throw new Error("Пароль уже установлен");
  const initialPassword = initializePassword ? readFileSync(0, "utf8") : process.env.ADMIN_PASSWORD;
  if (!validNewPassword(initialPassword)) {
    throw new Error("Для первого запуска задайте пароль от 15 символов и до 1024 байт");
  }
  savePassword(hashPassword(initialPassword));
  console.log("[init] Создан файл хэша пароля");
  if (initializePassword) process.exit(0);
}

// ─── БД ────────────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    url        TEXT NOT NULL DEFAULT '',
    login_url  TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assets (
    id               TEXT PRIMARY KEY,
    type             TEXT NOT NULL,
    name             TEXT NOT NULL,
    provider_id      TEXT NOT NULL DEFAULT '',
    ip               TEXT NOT NULL DEFAULT '',
    domain           TEXT NOT NULL DEFAULT '',
    country          TEXT NOT NULL DEFAULT '',
    expires_at       TEXT NOT NULL DEFAULT '',
    note             TEXT NOT NULL DEFAULT '',
    monitor_port     INTEGER NOT NULL DEFAULT 22,
    monitor_enabled  INTEGER NOT NULL DEFAULT 1,
    sort_order       INTEGER NOT NULL DEFAULT 0,
    inactive         INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payments (
    id         TEXT PRIMARY KEY,
    asset_id   TEXT NOT NULL,
    amount     REAL NOT NULL DEFAULT 0,
    currency   TEXT NOT NULL DEFAULT 'USDT',
    paid_at    TEXT NOT NULL DEFAULT '',
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS monitor_results (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id   TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    status     TEXT NOT NULL,
    latency_ms INTEGER,
    FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_monitor ON monitor_results(asset_id, checked_at DESC);
`);

// Миграции — новые поля для VPN-сервисов
const migrations = [
  ["assets", "panel_url", "TEXT NOT NULL DEFAULT ''"],
  ["assets", "panel_login", "TEXT NOT NULL DEFAULT ''"],
  ["assets", "panel_pass", "TEXT NOT NULL DEFAULT ''"],
  ["assets", "panel_pass_cipher", "TEXT NOT NULL DEFAULT ''"],
  ["assets", "linked_server_id", "TEXT NOT NULL DEFAULT ''"],
];
const assetColumns = new Set(db.prepare("PRAGMA table_info(assets)").all().map(row => row.name));
for (const [table, col, def] of migrations) {
  if (!assetColumns.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS expiry_notifications (
    asset_id   TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    days_before INTEGER NOT NULL,
    PRIMARY KEY (asset_id, expires_at, days_before)
  );
  DELETE FROM sessions
    WHERE length(token) != 64 OR token GLOB '*[^0-9a-f]*';
`);

function loadPanelKey() {
  if (existsSync(PANEL_KEY_FILE)) {
    const key = readFileSync(PANEL_KEY_FILE);
    if (key.length !== 32) throw new Error("Файл ключа паролей VPN повреждён");
    return key;
  }
  if (db.prepare("SELECT 1 FROM assets WHERE panel_pass_cipher != '' LIMIT 1").get()) {
    throw new Error("Для чтения сохранённых паролей VPN нужен ключ из резервной копии");
  }
  const key = crypto.randomBytes(32);
  writeFileSync(PANEL_KEY_FILE, key, { flag: "wx", mode: 0o600 });
  return key;
}

const panelKey = loadPanelKey();
function encryptPanelPassword(id, password) {
  if (typeof password !== "string") throw new RequestError(400, "Пароль VPN должен быть строкой");
  if (!password) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", panelKey, iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decryptPanelPassword(id, encrypted) {
  if (!encrypted) return "";
  const data = Buffer.from(encrypted, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", panelKey, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

const legacyPanelPasswords = db.prepare("SELECT id, panel_pass FROM assets WHERE panel_pass != ''").all();
if (legacyPanelPasswords.length) {
  db.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
  try {
    const migrate = db.prepare("UPDATE assets SET panel_pass='', panel_pass_cipher=? WHERE id=?");
    for (const { id, panel_pass } of legacyPanelPasswords) {
      migrate.run(encryptPanelPassword(id, panel_pass), id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function publicAsset({ panel_pass, panel_pass_cipher, ...asset }) {
  return { ...asset, has_panel_pass: Boolean(panel_pass_cipher) };
}

// ─── Утилиты ───────────────────────────────────────────────────────────────────
const uuid = () => crypto.randomUUID();
const now  = () => new Date().toISOString();

function sessionToken(req) {
  const cookie = req.headers.cookie || "";
  const token  = cookie.split(";").map(s => s.trim()).find(s => s.startsWith("token="))?.slice(6);
  return /^[a-f0-9]{64}$/.test(token || "") ? token : null;
}
function sessionCutoff() {
  return new Date(Date.now() - SESSION_TTL_SECONDS * 1000).toISOString();
}
function isAuth(req) {
  const token = sessionToken(req);
  return token !== null && !!db.prepare(
    "SELECT 1 FROM sessions WHERE token=? AND created_at>?"
  ).get(token, sessionCutoff());
}
function sessionCookie(req, token, age) {
  const secure = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
  return `token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", chunk => {
      bytes += chunk.length;
      if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
      else if (chunks.length || bytes === chunk.length) {
        chunks.length = 0;
        reject(new RequestError(413, "Слишком большой запрос"));
      }
    });
    req.on("end", () => {
      if (bytes > MAX_BODY_BYTES) return;
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("Expected an object");
        }
        resolve(data);
      } catch {
        reject(new RequestError(400, "Ожидается объект JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

// ─── Мониторинг ────────────────────────────────────────────────────────────────
function tcpCheck(host, port, timeout) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock  = new net.Socket();
    sock.setTimeout(timeout);
    sock.on("connect", () => { sock.destroy(); resolve({ status: "up",      latency: Date.now() - start }); });
    sock.on("timeout", () => { sock.destroy(); resolve({ status: "timeout", latency: null }); });
    sock.on("error",   () => {                resolve({ status: "down",    latency: null }); });
    sock.connect(port, host);
  });
}

async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TG_CHAT, text, parse_mode: "HTML" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok && (await response.json()).ok === true) return true;
    console.warn("[telegram] API отклонил сообщение");
  } catch { console.warn("[telegram] Ошибка отправки"); }
  return false;
}

const escapeHtml = value => String(value).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

async function runMonitor() {
  const servers = db.prepare(`
    SELECT id, name, ip, monitor_port AS port
    FROM assets
    WHERE type='server' AND inactive=0 AND monitor_enabled=1 AND ip!='' AND ip IS NOT NULL
  `).all();

  for (const srv of servers) {
    let result;
    try { result = await tcpCheck(srv.ip, srv.port || 22, MONITOR_TIMEOUT); }
    catch { result = { status: "down", latency: null }; }

    const prev = db.prepare(
      "SELECT status FROM monitor_results WHERE asset_id=? ORDER BY checked_at DESC LIMIT 1"
    ).get(srv.id);

    db.prepare(
      "INSERT INTO monitor_results (asset_id, checked_at, status, latency_ms) VALUES (?,?,?,?)"
    ).run(srv.id, now(), result.status, result.latency);

    // Чистим историю старше 48 ч
    db.prepare(
      "DELETE FROM monitor_results WHERE asset_id=? AND checked_at < ?"
    ).run(srv.id, new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString());

    // Telegram только при смене статуса
    if (prev && prev.status !== result.status) {
      const emoji = result.status === "up" ? "✅" : "🔴";
      const latStr = result.latency ? `\nЗадержка: ${result.latency} мс` : "";
      sendTelegram(
        `${emoji} <b>${escapeHtml(srv.name)}</b> (${escapeHtml(srv.ip)}:${srv.port})\n` +
        `Статус: <b>${result.status.toUpperCase()}</b>${latStr}`
      );
    }
  }
}

let monitorRun;
function checkServers() {
  monitorRun ??= runMonitor().finally(() => { monitorRun = undefined; });
  return monitorRun;
}
function scheduleMonitor() {
  checkServers().catch(e => console.warn("[monitor]", e.message))
    .finally(() => setTimeout(scheduleMonitor, MONITOR_INTERVAL));
}
setTimeout(scheduleMonitor, 10_000);

// ─── Уведомления об истечении ──────────────────────────────────────────────────
async function runExpiryNotifications() {
  if (!TG_TOKEN || !TG_CHAT) return;
  const items = db.prepare(`
    SELECT id, name, type, expires_at FROM assets
    WHERE inactive=0 AND expires_at!='' AND expires_at IS NOT NULL
    AND datetime(expires_at) <= datetime('now', '+30 days')
    AND datetime(expires_at) > datetime('now')
    ORDER BY expires_at ASC
  `).all();

  for (const item of items) {
    const diff = Math.ceil((new Date(item.expires_at) - new Date()) / 86400000);
    if (![30, 7, 3].includes(diff)) continue;
    const already = db.prepare(`
      SELECT 1 FROM expiry_notifications WHERE asset_id=? AND expires_at=? AND days_before=?
    `).get(item.id, item.expires_at, diff);
    if (already) continue;

    const types = { server:"Сервер", domain:"Домен", cert:"Сертификат", vpn:"VPN", other:"Прочее" };
    const emoji = diff <= 3 ? "🔴" : diff <= 7 ? "🟠" : "🟡";
    const sent = await sendTelegram(
      `${emoji} <b>Истекает через ${diff} дн.</b>
` +
      `${escapeHtml(types[item.type] || item.type)}: <b>${escapeHtml(item.name)}</b>
` +
      `Дата: ${new Date(item.expires_at).toLocaleDateString("ru")}`
    );
    if (sent) {
      db.prepare(`
        INSERT OR IGNORE INTO expiry_notifications (asset_id, expires_at, days_before)
        SELECT id, expires_at, ? FROM assets WHERE id=? AND expires_at=? AND inactive=0
      `).run(diff, item.id, item.expires_at);
    }
  }
}
// Проверка истечений раз в 12 часов
function scheduleExpiryNotifications() {
  runExpiryNotifications().catch(e => console.warn("[expiry]", e.message))
    .finally(() => setTimeout(scheduleExpiryNotifications, 12 * 60 * 60 * 1000));
}
setTimeout(scheduleExpiryNotifications, 15_000);

// ─── HTTP сервер ───────────────────────────────────────────────────────────────
import { handleRecon } from "./recon-routes.js";
async function handleRequest(req, res) {
  const url    = new URL(req.url, "http://localhost");
  const method = req.method;
  const p      = url.pathname;

  if (method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // ── recon ──
  if (p === "/recon" && method === "GET") {
    try {
      const html = readFileSync(path.join(__dirname, "recon-dashboard.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": html.length });
      res.end(html);
    } catch { res.writeHead(404); res.end("Not found"); }
    return;
  }
  if (p.startsWith("/api/recon")) {
    await handleRecon({ req, res, p, method, db, isAuth, send, sendTelegram });
    return;
  }

  // Статика
  if (p === "/" || p === "/index.html") {
    try {
      const html = readFileSync(path.join(__dirname, "index.html"));
      const len = html.length;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": len });
      res.end(html);
    } catch { res.writeHead(404); res.end("Not found"); }
    return;
  }

  // ── Публичные API ──────────────────────────────────────────────────────────
  if (p === "/api/auth/check" && method === "GET") {
    send(res, 200, { ok: isAuth(req) }); return;
  }

  if (p === "/api/login" && method === "POST") {
    const { password } = await readBody(req);
    const hash = getPasswordHash();
    if (hash && verifyPassword(password, hash)) {
      const token = crypto.randomBytes(32).toString("hex");
      db.prepare("DELETE FROM sessions WHERE created_at<=?").run(sessionCutoff());
      db.prepare("INSERT INTO sessions (token, created_at) VALUES (?,?)").run(token, now());
      res.writeHead(200, {
        "Set-Cookie":   sessionCookie(req, token, SESSION_TTL_SECONDS),
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify({ ok: true }));
    } else {
      send(res, 401, { error: "Неверный пароль" });
    }
    return;
  }

  if (p === "/api/logout" && method === "POST") {
    const token  = sessionToken(req);
    if (token) db.prepare("DELETE FROM sessions WHERE token=?").run(token);
    res.writeHead(200, { "Set-Cookie": sessionCookie(req, "", 0), "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── Защищённые API ─────────────────────────────────────────────────────────
  if (!isAuth(req)) { send(res, 401, { error: "Не авторизован" }); return; }

  // Смена пароля
  if (p === "/api/password" && method === "POST") {
    const { current, newPassword } = await readBody(req);
    if (!verifyPassword(current, getPasswordHash())) {
      send(res, 400, { error: "Неверный текущий пароль" }); return;
    }
    if (!validNewPassword(newPassword)) {
      send(res, 400, { error: "Пароль должен содержать от 15 символов и занимать до 1024 байт" }); return;
    }
    savePassword(hashPassword(newPassword), () => db.exec("DELETE FROM sessions"));
    res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
    send(res, 200, { ok: true }); return;
  }

  // ── Провайдеры ─────────────────────────────────────────────────────────────
  if (p === "/api/providers") {
    if (method === "GET") {
      send(res, 200, db.prepare("SELECT * FROM providers ORDER BY name ASC").all()); return;
    }
    if (method === "POST") {
      const b = await readBody(req);
      if (!b.name) { send(res, 400, { error: "name required" }); return; }
      const id = uuid();
      db.prepare("INSERT INTO providers (id,name,url,login_url,note,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, b.name.trim(), b.url||"", b.login_url||"", b.note||"", now());
      send(res, 201, db.prepare("SELECT * FROM providers WHERE id=?").get(id)); return;
    }
  }

  const provM = p.match(/^\/api\/providers\/([^/]+)$/);
  if (provM) {
    const id = provM[1];
    if (method === "PUT") {
      const b = await readBody(req);
      db.prepare("UPDATE providers SET name=?,url=?,login_url=?,note=? WHERE id=?")
        .run(b.name||"", b.url||"", b.login_url||"", b.note||"", id);
      send(res, 200, db.prepare("SELECT * FROM providers WHERE id=?").get(id)); return;
    }
    if (method === "DELETE") {
      db.prepare("DELETE FROM providers WHERE id=?").run(id);
      send(res, 200, { ok: true }); return;
    }
  }

  // ── Активы ─────────────────────────────────────────────────────────────────
  if (p === "/api/assets" && method === "GET") {
    const list = db.prepare(
      "SELECT * FROM assets ORDER BY type ASC, sort_order ASC, created_at DESC"
    ).all();
    const pays = db.prepare("SELECT * FROM payments ORDER BY paid_at DESC").all();
    const monRows = db.prepare(`
      SELECT m.asset_id, m.status, m.latency_ms, m.checked_at
      FROM monitor_results m
      INNER JOIN (
        SELECT asset_id, MAX(checked_at) AS mc
        FROM monitor_results GROUP BY asset_id
      ) t ON m.asset_id=t.asset_id AND m.checked_at=t.mc
    `).all();

    const payMap = {};
    for (const py of pays) {
      if (!payMap[py.asset_id]) payMap[py.asset_id] = [];
      payMap[py.asset_id].push(py);
    }
    const monMap = Object.fromEntries(monRows.map(r => [r.asset_id, r]));

    send(res, 200, list.map(a => ({
      ...publicAsset(a),
      inactive:        Boolean(a.inactive),
      monitor_enabled: Boolean(a.monitor_enabled),
      payments:        payMap[a.id] || [],
      monitor:         monMap[a.id] || null,
    })));
    return;
  }

  if (p === "/api/assets" && method === "POST") {
    const b = await readBody(req);
    if (!b.name || !b.type) { send(res, 400, { error: "name and type required" }); return; }
    const id = uuid(); const ts = now();
    db.prepare(`INSERT INTO assets
      (id,type,name,provider_id,ip,domain,country,expires_at,note,monitor_port,monitor_enabled,sort_order,inactive,panel_url,panel_login,panel_pass_cipher,linked_server_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, b.type, b.name.trim(), b.provider_id||"", b.ip||"", b.domain||"",
           b.country||"", b.expires_at ? isoDate(b.expires_at) : "", b.note||"",
           b.monitor_port||22, b.monitor_enabled!==false?1:0, b.sort_order||0, 0,
           b.panel_url||"", b.panel_login||"", encryptPanelPassword(id, b.panel_pass ?? ""), b.linked_server_id||"",
           ts, ts);
    send(res, 201, publicAsset(db.prepare("SELECT * FROM assets WHERE id=?").get(id))); return;
  }

  const assetPassM = p.match(/^\/api\/assets\/([^/]+)\/panel-password$/);
  if (assetPassM && method === "GET") {
    const asset = db.prepare("SELECT id, panel_pass_cipher FROM assets WHERE id=? AND type='vpn'").get(assetPassM[1]);
    if (!asset) throw new RequestError(404, "VPN-сервис не найден");
    send(res, 200, { password: decryptPanelPassword(asset.id, asset.panel_pass_cipher) }); return;
  }

  const assetM = p.match(/^\/api\/assets\/([^/]+)$/);
  if (assetM) {
    const id = assetM[1];
    if (method === "PUT") {
      const b = await readBody(req);
      const updated = db.prepare(`UPDATE assets SET
        type=?,name=?,provider_id=?,ip=?,domain=?,country=?,expires_at=?,note=?,
        monitor_port=?,monitor_enabled=?,sort_order=?,inactive=?,
        panel_url=?,panel_login=?,panel_pass_cipher=COALESCE(?,panel_pass_cipher),linked_server_id=?,updated_at=?
        WHERE id=?`)
        .run(b.type, b.name||"", b.provider_id||"", b.ip||"", b.domain||"",
             b.country||"", b.expires_at ? isoDate(b.expires_at) : "", b.note||"",
             b.monitor_port||22, b.monitor_enabled!==false?1:0,
             b.sort_order||0, b.inactive?1:0,
             b.panel_url||"", b.panel_login||"",
             b.panel_pass === undefined ? null : encryptPanelPassword(id, b.panel_pass), b.linked_server_id||"",
             now(), id);
      if (!updated.changes) throw new RequestError(404, "Актив не найден");
      send(res, 200, publicAsset(db.prepare("SELECT * FROM assets WHERE id=?").get(id))); return;
    }
    if (method === "DELETE") {
      db.prepare("DELETE FROM assets WHERE id=?").run(id);
      send(res, 200, { ok: true }); return;
    }
  }

  // ── Платежи ────────────────────────────────────────────────────────────────
  if (p === "/api/payments" && method === "POST") {
    const b = await readBody(req);
    const amount = Number(b.amount);
    if (typeof b.asset_id !== "string" || !b.asset_id || !Number.isFinite(amount) || amount <= 0) {
      throw new RequestError(400, "Нужны актив и положительная сумма платежа");
    }
    const shiftMonths = Number(b.shift_months ?? 0);
    const shiftYears = Number(b.shift_years ?? 0);
    const months = shiftMonths + 12 * shiftYears;
    if (![shiftMonths, shiftYears, months].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw new RequestError(400, "Период продления должен быть целым числом месяцев");
    }
    const id = uuid();
    const paidAt = b.paid_at ? isoDate(b.paid_at) : now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const asset = db.prepare("SELECT expires_at FROM assets WHERE id=?").get(b.asset_id);
      if (!asset) throw new RequestError(404, "Актив не найден");
      const expiry = months ? extendExpiry(asset.expires_at, months) : "";
      db.prepare("INSERT INTO payments (id,asset_id,amount,currency,paid_at,note,created_at) VALUES (?,?,?,?,?,?,?)")
        .run(id, b.asset_id, amount, b.currency||"USDT", paidAt, b.note||"", now());
      if (expiry) {
        db.prepare("UPDATE assets SET expires_at=?, updated_at=? WHERE id=?").run(expiry, now(), b.asset_id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    send(res, 201, db.prepare("SELECT * FROM payments WHERE id=?").get(id)); return;
  }

  const payM = p.match(/^\/api\/payments\/([^/]+)$/);
  if (payM && method === "DELETE") {
    db.prepare("DELETE FROM payments WHERE id=?").run(payM[1]);
    send(res, 200, { ok: true }); return;
  }

  // ── Мониторинг API ─────────────────────────────────────────────────────────
  if (p === "/api/monitor/run" && method === "POST") {
    await checkServers();
    send(res, 200, { ok: true }); return;
  }

  const monHistM = p.match(/^\/api\/monitor\/([^/]+)$/);
  if (monHistM && method === "GET") {
    const rows = db.prepare(`
      SELECT checked_at, status, latency_ms
      FROM monitor_results WHERE asset_id=?
      ORDER BY checked_at DESC LIMIT 48
    `).all(monHistM[1]);
    send(res, 200, rows); return;
  }

  // ── Статистика ─────────────────────────────────────────────────────────────
  if (p === "/api/stats" && method === "GET") {
    const totalAssets  = db.prepare("SELECT COUNT(*) AS c FROM assets WHERE inactive=0").get().c;
    const byType       = db.prepare("SELECT type, COUNT(*) AS c FROM assets WHERE inactive=0 GROUP BY type").all();
    const byCurrency   = db.prepare("SELECT currency, SUM(amount) AS total, COUNT(*) AS cnt FROM payments GROUP BY currency ORDER BY total DESC").all();
    const expiringSoon = db.prepare(`
      SELECT id, name, type, expires_at FROM assets
      WHERE inactive=0 AND datetime(expires_at) BETWEEN datetime('now') AND datetime('now','+30 days')
      ORDER BY datetime(expires_at) ASC LIMIT 20
    `).all();
    const monitorDown  = db.prepare(`
      SELECT a.id, a.name, a.ip, m.status, m.latency_ms, m.checked_at
      FROM assets a
      JOIN monitor_results m ON m.id = (
        SELECT id FROM monitor_results WHERE asset_id=a.id ORDER BY checked_at DESC LIMIT 1
      )
      WHERE a.type='server' AND a.inactive=0 AND a.monitor_enabled=1 AND m.status != 'up'
    `).all();
    send(res, 200, { totalAssets, byType, byCurrency, expiringSoon, monitorDown }); return;
  }

  // ── Экспорт CSV ───────────────────────────────────────────────────────────
  if (p === "/api/export/assets" && method === "GET") {
    const list = db.prepare("SELECT * FROM assets WHERE inactive=0 ORDER BY type,name").all();
    const provs = db.prepare("SELECT * FROM providers").all();
    const provMap = Object.fromEntries(provs.map(p => [p.id, p.name]));
    const rows = [["Тип","Название","IP","Домен","Страна","Провайдер","Истекает","Заметка"]];
    for (const a of list) {
      rows.push([a.type, a.name, a.ip, a.domain, a.country, provMap[a.provider_id]||"", a.expires_at, a.note]);
    }
    const csv = makeCsv(rows);
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=assets.csv" });
    res.end("\uFEFF" + csv); return;
  }

  if (p === "/api/export/payments" && method === "GET") {
    const assets2 = db.prepare("SELECT id,name,type FROM assets").all();
    const aMap = Object.fromEntries(assets2.map(a => [a.id, a]));
    const pays = db.prepare("SELECT * FROM payments ORDER BY paid_at DESC").all();
    const rows = [["Актив","Тип","Сумма","Валюта","Дата","Заметка"]];
    for (const p of pays) {
      const a = aMap[p.asset_id] || {};
      rows.push([a.name||"", a.type||"", p.amount, p.currency, p.paid_at, p.note]);
    }
    const csv = makeCsv(rows);
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=payments.csv" });
    res.end("\uFEFF" + csv); return;
  }

  send(res, 404, { error: "Not found" });
}

function makeCsv(rows) {
  return rows.map(row => row.map(value => {
    const text = typeof value === "string" && /^[\s]*[=+@-]/.test(value) ? "'" + value : String(value ?? "");
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(",")).join("\n");
}

function isoDate(value) {
  const timestamp = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) throw new RequestError(400, "Некорректная дата");
  return new Date(timestamp).toISOString();
}

function extendExpiry(expiresAt, months) {
  const date = new Date(expiresAt ? isoDate(expiresAt) : now());
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  if (!Number.isFinite(date.getTime())) throw new RequestError(400, "Некорректный период продления");
  const lastDay = new Date(date);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, lastDay.getUTCDate()));
  return isoDate(date.toJSON());
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    if (error instanceof RequestError) {
      send(res, error.status, { error: error.message });
      return;
    }
    console.warn("[http]", error.code || error.name);
    send(res, 500, { error: "Внутренняя ошибка сервера" });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[vpnpanel] http://0.0.0.0:${PORT}`);
  console.log(`[vpnpanel] data: ${DATA_DIR}`);
  console.log(`[vpnpanel] monitor interval: ${MONITOR_INTERVAL/60000} min`);
  if (TG_TOKEN) console.log("[vpnpanel] Telegram: enabled");
});
