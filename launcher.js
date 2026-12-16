#!/usr/bin/env node
/**
 * ============================================================================
 * DevLauncher Pro (Web Server Edition) - Zero-Dependency Full-Stack Server
 * รองรับ Ubuntu / Debian Server และ Windows 10/11/Server อย่างสมบูรณ์
 * ============================================================================
 */

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec, execSync } = require('child_process');

const PORT = parseInt(process.env.PORT || '9999', 10);
const IS_WIN = process.platform === 'win32';
const CONFIG_PATH = path.join(__dirname, 'commands.json');

// ============================================================================
// 1. การจัดการไฟล์ตั้งค่า (Configuration & Persistence)
// ============================================================================
function getDefaultConfig() {
  return {
    setupDone: true,
    autoTunnel: true,
    discordWebhook: '',
    terminalSecurity: {
      winPasswordHash: '',
      winPasswordSalt: ''
    },
    gitAuth: {
      username: '',
      email: '',
      token: ''
    },
    activeProjectId: 'default-proj',
    projects: [
      {
        id: 'default-proj',
        name: 'โปรเจกต์เริ่มต้น (Default)',
        rootDir: __dirname,
        commands: [
          {
            id: 'cmd-1',
            name: 'ตรวจสอบเวอร์ชัน Node & ระบบ',
            cmd: 'node -v && npm -v',
            category: 'other',
            delaySec: 0,
            healthUrl: '',
            desc: 'ทดสอบการทำงานของ Node.js และ NPM'
          }
        ]
      }
    ],
    tunnelRoutes: []
  };
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      const def = getDefaultConfig();
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(def, null, 2), 'utf8');
      return def;
    }
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const def = getDefaultConfig();
    return {
      ...def,
      ...parsed,
      terminalSecurity: { ...def.terminalSecurity, ...(parsed.terminalSecurity || {}) },
      gitAuth: { ...def.gitAuth, ...(parsed.gitAuth || {}) },
      projects: Array.isArray(parsed.projects) && parsed.projects.length > 0 ? parsed.projects : def.projects,
      tunnelRoutes: Array.isArray(parsed.tunnelRoutes) ? parsed.tunnelRoutes : []
    };
  } catch (err) {
    console.error('[Config Error]', err.message);
    return getDefaultConfig();
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

let appConfig = loadConfig();

// ============================================================================
// 2. ระบบยืนยันตัวตนและจัดการ Session (OS-Aware Security Lock)
// ============================================================================
const activeSessions = new Map();

function createSessionToken(sudoPass = '') {
  const token = crypto.randomBytes(32).toString('hex');
  activeSessions.set(token, { createdAt: Date.now(), sudoPass });
  return token;
}

function isValidSession(req) {
  const authHeader = req.headers['x-auth-token'] || '';
  if (authHeader && activeSessions.has(authHeader)) return true;
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const qToken = urlObj.searchParams.get('token');
  if (qToken && activeSessions.has(qToken)) return true;
  return false;
}

function hashWinPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
}

function verifyLinuxPamPassword(password) {
  return new Promise((resolve) => {
    const user = os.userInfo().username;
    const pyScript = `
import ctypes, sys
from ctypes.util import find_library

libpam = ctypes.CDLL(find_library("pam"))
libc = ctypes.CDLL(find_library("c"))

class PamMessage(ctypes.Structure):
    _fields_ = [("msg_style", ctypes.c_int), ("msg", ctypes.c_char_p)]

class PamResponse(ctypes.Structure):
    _fields_ = [("resp", ctypes.c_char_p), ("resp_retcode", ctypes.c_int)]

CONV_FUNC = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.POINTER(PamMessage)), ctypes.POINTER(ctypes.POINTER(PamResponse)), ctypes.c_void_p)

class PamConv(ctypes.Structure):
    _fields_ = [("conv", CONV_FUNC), ("appdata_ptr", ctypes.c_void_p)]

class PamHandle(ctypes.Structure):
    _fields_ = [("handle", ctypes.c_void_p)]

calloc = libc.calloc
calloc.restype = ctypes.c_void_p
calloc.argtypes = [ctypes.c_size_t, ctypes.c_size_t]

strdup = libc.strdup
strdup.restype = ctypes.c_char_p
strdup.argtypes = [ctypes.c_char_p]

pw = sys.stdin.read().rstrip("\\n").encode("utf-8")

@CONV_FUNC
def my_conv(n_messages, messages, p_response, app_data):
    addr = calloc(n_messages, ctypes.sizeof(PamResponse))
    p_response[0] = ctypes.cast(addr, ctypes.POINTER(PamResponse))
    for i in range(n_messages):
        if messages[i].contents.msg_style == 1:
            p_response[0][i].resp = ctypes.cast(strdup(pw), ctypes.c_char_p)
            p_response[0][i].resp_retcode = 0
    return 0

handle = PamHandle()
conv = PamConv(my_conv, 0)
retval = libpam.pam_start(b"login", sys.argv[1].encode("utf-8"), ctypes.byref(conv), ctypes.byref(handle))
if retval != 0:
    sys.exit(1)
retval = libpam.pam_authenticate(handle, 0)
libpam.pam_end(handle, retval)
sys.exit(0 if retval == 0 else 1)
`;
    const child = spawn('python3', ['-c', pyScript, user], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.write(password + '\n');
    child.stdin.end();
    child.on('close', (code) => {
      if (code === 0) return resolve(true);
      const su = spawn('su', ['-c', 'true', user], { stdio: ['pipe', 'ignore', 'ignore'] });
      su.stdin.write(password + '\n');
      su.stdin.end();
      su.on('close', (suCode) => resolve(suCode === 0));
      su.on('error', () => resolve(false));
    });
    child.on('error', () => {
      const su = spawn('su', ['-c', 'true', user], { stdio: ['pipe', 'ignore', 'ignore'] });
      su.stdin.write(password + '\n');
      su.stdin.end();
      su.on('close', (suCode) => resolve(suCode === 0));
      su.on('error', () => resolve(false));
    });
  });
}

// ============================================================================
// 3. ระบบจัดการ Process, SSE Logs, Health Check & Discord Webhook
// ============================================================================
const runningProcs = new Map();
const sseClients = new Set();

function broadcastSSE(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (e) {
      sseClients.delete(res);
    }
  }
}

function sendDiscordWebhook(content) {
  const webhookUrl = (appConfig.discordWebhook || '').trim();
  if (!webhookUrl || !webhookUrl.startsWith('http')) return;
  try {
    const u = new URL(webhookUrl);
    const body = JSON.stringify({ content: content.slice(0, 1950) });
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => res.resume()
    );
    req.on('error', () => {});
    req.write(body);
    req.end();
  } catch (e) {}
}

function appendCmdLog(cmdId, text) {
  let state = runningProcs.get(cmdId);
  if (!state) {
    state = { proc: null, logs: '', status: 'stopped', manualStop: false, startTime: null };
    runningProcs.set(cmdId, state);
  }
  state.logs += text;
  if (state.logs.length > 120000) {
    state.logs = state.logs.slice(-100000);
  }
  broadcastSSE('log', { cmdId, text });
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (IS_WIN) {
      exec(`taskkill /pid ${proc.pid} /f /t`, () => {});
    } else {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch (e) {
        proc.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch (e) {}
      }, 1500);
    }
  } catch (e) {}
}

function startCommandProcess(projectId, cmdId) {
  const proj = appConfig.projects.find((p) => p.id === projectId);
  if (!proj) return { ok: false, error: 'ไม่พบโปรเจกต์' };
  const cmdObj = proj.commands.find((c) => c.id === cmdId);
  if (!cmdObj) return { ok: false, error: 'ไม่พบคำสั่ง' };

  const existing = runningProcs.get(cmdId);
  if (existing && existing.proc && existing.status === 'running') {
    return { ok: true, message: 'กำลังทำงานอยู่แล้ว' };
  }

  const cwd = fs.existsSync(proj.rootDir) ? proj.rootDir : __dirname;
  const state = {
    proc: null,
    logs: `\n▶ [${new Date().toLocaleTimeString()}] เริ่มรัน: ${cmdObj.cmd}\n📂 โฟลเดอร์: ${cwd}\n----------------------------------------\n`,
    status: 'running',
    manualStop: false,
    startTime: Date.now()
  };
  runningProcs.set(cmdId, state);
  broadcastSSE('log_reset', { cmdId, logs: state.logs });
  broadcastSSE('status', { cmdId, status: 'running' });

  const child = spawn(cmdObj.cmd, {
    cwd,
    shell: true,
    detached: !IS_WIN,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' }
  });
  state.proc = child;

  child.stdout.on('data', (chunk) => appendCmdLog(cmdId, chunk.toString()));
  child.stderr.on('data', (chunk) => appendCmdLog(cmdId, chunk.toString()));

  child.on('close', (code) => {
    const wasManual = state.manualStop;
    state.proc = null;
    state.status = 'stopped';
    const msg = `\n⏹ [${new Date().toLocaleTimeString()}] สิ้นสุดการทำงาน (Exit Code: ${code ?? 0})\n`;
    appendCmdLog(cmdId, msg);
    broadcastSSE('status', { cmdId, status: 'stopped', code });

    if (!wasManual && code !== 0 && code !== null) {
      const tailLines = state.logs.trim().split('\n').slice(-10).join('\n');
      sendDiscordWebhook(
        `🚨 **Crash Alert - DevLauncher Pro**\n` +
          `• **โปรเจกต์:** ${proj.name}\n` +
          `• **คำสั่ง:** \`${cmdObj.name}\` (\`${cmdObj.cmd}\`)\n` +
          `• **Exit Code:** \`${code}\`\n` +
          `\`\`\`\n${tailLines}\n\`\`\``
      );
    }
  });

  child.on('error', (err) => {
    appendCmdLog(cmdId, `\n❌ Error: ${err.message}\n`);
    state.proc = null;
    state.status = 'stopped';
    broadcastSSE('status', { cmdId, status: 'stopped' });
  });

  return { ok: true };
}

function stopCommandProcess(cmdId) {
  const state = runningProcs.get(cmdId);
  if (state && state.proc) {
    state.manualStop = true;
    killProcessTree(state.proc);
  }
  return { ok: true };
}

function stopAllProcesses() {
  for (const [, state] of runningProcs.entries()) {
    if (state && state.proc) {
      state.manualStop = true;
      killProcessTree(state.proc);
    }
  }
}

// ============================================================================
// 4. Interactive System-Wide Terminal (ควบคุมทั้งเครื่อง)
// ============================================================================
const interactiveTerms = new Map();

function createInteractiveSession(cwd, scope = 'system', sudoPass = '') {
  const id = 'term-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const startCwd = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  interactiveTerms.set(id, {
    id,
    cwd: startCwd,
    scope,
    sudoPass,
    logs: `🛡️ System-Wide Terminal พร้อมใช้งาน (${startCwd})\nพิมพ์คำสั่งด้านล่างหรือแตะปุ่มคำสั่งด่วนด้านบน\n`,
    activeProc: null
  });
  return { id, cwd: startCwd };
}

function appendTermLog(termId, text) {
  const sess = interactiveTerms.get(termId);
  if (sess) {
    sess.logs = (sess.logs || '') + text;
    if (sess.logs.length > 80000) sess.logs = sess.logs.slice(-60000);
  }
  broadcastSSE('term_data', { termId, text });
}

function runInteractiveCommand(termId, command, sessionToken = '') {
  const sess = interactiveTerms.get(termId);
  if (!sess) return { ok: false, error: 'ไม่พบเซสชัน Terminal' };

  const trimmed = (command || '').trim();
  if (!trimmed) return { ok: true };

  if (sess.activeProc) {
    try {
      sess.activeProc.stdin.write(command + '\n');
      appendTermLog(termId, command + '\n');
      return { ok: true, logs: sess.logs };
    } catch (e) {}
  }

  appendTermLog(termId, `\n${sess.cwd}> ${trimmed}\n`);

  if (/^cd(\s+.*)?$/i.test(trimmed)) {
    let target = trimmed.replace(/^cd\s*/i, '').trim();
    if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
      target = target.slice(1, -1);
    }
    if (!target || target === '~') {
      target = os.homedir();
    } else if (target === '-') {
      target = sess.prevCwd || sess.cwd;
    } else {
      target = path.resolve(sess.cwd, target);
    }
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      sess.prevCwd = sess.cwd;
      sess.cwd = target;
      broadcastSSE('term_cwd', { termId, cwd: sess.cwd });
    } else {
      appendTermLog(termId, `❌ ไม่พบโฟลเดอร์: ${target}\n`);
    }
    return { ok: true, cwd: sess.cwd, logs: sess.logs };
  }

  if (IS_WIN && /^[a-zA-Z]:$/.test(trimmed)) {
    const driveRoot = trimmed.toUpperCase() + '\\';
    if (fs.existsSync(driveRoot)) {
      sess.prevCwd = sess.cwd;
      sess.cwd = driveRoot;
      broadcastSSE('term_cwd', { termId, cwd: sess.cwd });
    } else {
      appendTermLog(termId, `❌ ไม่พบไดรฟ์: ${driveRoot}\n`);
    }
    return { ok: true, cwd: sess.cwd, logs: sess.logs };
  }

  let execCmd = trimmed;
  const authInfo = activeSessions.get(sessionToken);
  const sudoPass = (authInfo && authInfo.sudoPass) || sess.sudoPass || '';

  if (!IS_WIN && execCmd.startsWith('sudo ') && sudoPass) {
    execCmd = `sudo -S -p "" ${execCmd.slice(5)}`;
  }

  const shellBin = IS_WIN ? 'powershell.exe' : '/bin/bash';
  const shellArgs = IS_WIN ? ['-NoProfile', '-Command', execCmd] : ['-c', execCmd];

  const child = spawn(shellBin, shellArgs, {
    cwd: sess.cwd,
    detached: !IS_WIN,
    env: { ...process.env, FORCE_COLOR: '0' }
  });
  sess.activeProc = child;

  if (!IS_WIN && trimmed.startsWith('sudo ') && sudoPass) {
    try {
      child.stdin.write(sudoPass + '\n');
    } catch (e) {}
  }

  child.stdout.on('data', (d) => appendTermLog(termId, d.toString()));
  child.stderr.on('data', (d) => appendTermLog(termId, d.toString()));
  child.on('close', (code) => {
    sess.activeProc = null;
    if (code !== 0 && code !== null) {
      appendTermLog(termId, `[Exit Code: ${code}]\n`);
    }
  });
  child.on('error', (err) => {
    sess.activeProc = null;
    appendTermLog(termId, `❌ Error: ${err.message}\n`);
  });

  return { ok: true, logs: sess.logs };
}

function stopInteractiveProc(termId) {
  const sess = interactiveTerms.get(termId);
  if (sess && sess.activeProc) {
    killProcessTree(sess.activeProc);
    sess.activeProc = null;
    appendTermLog(termId, '\n^C (หยุดคำสั่งแล้ว)\n');
  }
  return { ok: true };
}

// ============================================================================
// 5. Cloudflare Tunnel & Reverse Proxy (/slug)
// ============================================================================
let tunnelProc = null;
let tunnelUrl = '';
let tunnelStatus = 'stopped';

function notifyDiscordTunnelReady(url) {
  const activeRoutes = (appConfig.tunnelRoutes || []).filter((r) => r.enabled && r.slug);
  let routesText = '';
  if (activeRoutes.length > 0) {
    routesText =
      `\n\n🔗 **เส้นทางบริการที่เปิดใช้งาน (/slug):**\n` +
      activeRoutes.map((r) => `• **${r.name || r.slug}**: ${url}/${r.slug}/`).join('\n');
  }
  sendDiscordWebhook(
    `🚀 **DevLauncher Pro ออนไลน์แล้ว!**\n` +
      `🖥️ **เครื่องเซิร์ฟเวอร์:** \`${os.hostname()}\` (${IS_WIN ? 'Windows' : 'Linux'})\n` +
      `🌐 **ลิงก์ควบคุมหลัก:** ${url}\n` +
      `🔐 **ความปลอดภัย:** ล็อกด้วยรหัสผ่านเครื่องเซิร์ฟเวอร์ตั้งแต่หน้าแรก` +
      routesText
  );
}

function startCloudflareTunnel() {
  if (tunnelProc && (tunnelStatus === 'running' || tunnelStatus === 'starting')) {
    return { ok: true, status: tunnelStatus, url: tunnelUrl };
  }
  tunnelStatus = 'starting';
  tunnelUrl = '';
  broadcastSSE('tunnel', { status: tunnelStatus, url: tunnelUrl });

  const cfBin = IS_WIN ? 'cloudflared.exe' : 'cloudflared';
  const child = spawn(cfBin, ['tunnel', '--url', `http://localhost:${PORT}`], {
    shell: IS_WIN
  });
  tunnelProc = child;

  const handleOutput = (chunk) => {
    const str = chunk.toString();
    const match = str.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
    if (match && !tunnelUrl) {
      tunnelUrl = match[0];
      tunnelStatus = 'running';
      broadcastSSE('tunnel', { status: tunnelStatus, url: tunnelUrl });
      notifyDiscordTunnelReady(tunnelUrl);
    }
  };

  child.stdout.on('data', handleOutput);
  child.stderr.on('data', handleOutput);

  child.on('error', () => {
    const lt = spawn('npx', ['--yes', 'localtunnel', '--port', String(PORT)], { shell: true });
    tunnelProc = lt;
    lt.stdout.on('data', (c) => {
      const m = c.toString().match(/https:\/\/[a-zA-Z0-9-]+\.loca\.lt/);
      if (m && !tunnelUrl) {
        tunnelUrl = m[0];
        tunnelStatus = 'running';
        broadcastSSE('tunnel', { status: tunnelStatus, url: tunnelUrl });
        notifyDiscordTunnelReady(tunnelUrl);
      }
    });
    lt.on('close', () => {
      tunnelProc = null;
      tunnelStatus = 'stopped';
      tunnelUrl = '';
      broadcastSSE('tunnel', { status: tunnelStatus, url: '' });
    });
  });

  child.on('close', () => {
    if (tunnelProc === child) {
      tunnelProc = null;
      tunnelStatus = 'stopped';
      tunnelUrl = '';
      broadcastSSE('tunnel', { status: tunnelStatus, url: '' });
    }
  });

  return { ok: true, status: tunnelStatus };
}

function stopCloudflareTunnel() {
  if (tunnelProc) {
    killProcessTree(tunnelProc);
    tunnelProc = null;
  }
  tunnelStatus = 'stopped';
  tunnelUrl = '';
  broadcastSSE('tunnel', { status: tunnelStatus, url: '' });
  return { ok: true };
}

function handleReverseProxy(req, res, route, subPath) {
  let targetStr = (route.targetUrl || '').trim();
  if (/^\d+$/.test(targetStr)) {
    targetStr = `http://127.0.0.1:${targetStr}`;
  } else if (!/^https?:\/\//i.test(targetStr)) {
    targetStr = `http://${targetStr}`;
  }

  let targetUrl;
  try {
    targetUrl = new URL(targetStr);
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad Gateway: Invalid targetUrl');
  }

  const forwardPath = subPath.startsWith('/') ? subPath : '/' + subPath;
  const mod = targetUrl.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: targetUrl.host };
  delete headers['accept-encoding'];

  const proxyReq = mod.request(
    {
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: forwardPath,
      method: req.method,
      headers
    },
    (proxyRes) => {
      const cType = proxyRes.headers['content-type'] || '';
      const resHeaders = { ...proxyRes.headers };
      delete resHeaders['content-length'];

      if (cType.includes('text/html')) {
        const chunks = [];
        proxyRes.on('data', (c) => chunks.push(c));
        proxyRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          const baseTag = `<base href="/${route.slug}/">`;
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${baseTag}`);
          } else {
            html = baseTag + html;
          }
          res.writeHead(proxyRes.statusCode || 200, resHeaders);
          res.end(html);
        });
      } else {
        res.writeHead(proxyRes.statusCode || 200, resHeaders);
        proxyRes.pipe(res);
      }
    }
  );

  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<div style="font-family:sans-serif;padding:24px;background:#0b0f19;color:#f8fafc;">` +
        `<h2>⚠️ ไม่สามารถเชื่อมต่อบริการปลายทาง (${targetStr})</h2>` +
        `<p>กรุณาตรวจสอบว่าบริการบนพอร์ตดังกล่าวกำลังรันอยู่หรือไม่ (${err.message})</p></div>`
    );
  });

  req.pipe(proxyReq);
}

// ============================================================================
// 6. Helper Functions (Port Killer, System Stats, Git, Project Tools)
// ============================================================================
function checkTcpPort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(350);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => {
      resolve(false);
    });
    socket.connect(port, host);
  });
}

function checkHttpHealth(urlStr) {
  return new Promise((resolve) => {
    if (!urlStr) return resolve(false);
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.get(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          timeout: 1200
        },
        (res) => {
          res.resume();
          resolve(res.statusCode >= 200 && res.statusCode < 400);
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.on('error', () => resolve(false));
    } catch (e) {
      resolve(false);
    }
  });
}

function killPortProcess(port) {
  return new Promise((resolve) => {
    const p = parseInt(port, 10);
    if (!p || p < 1 || p > 65535) return resolve({ ok: false, error: 'พอร์ตไม่ถูกต้อง' });
    if (IS_WIN) {
      exec(`netstat -ano | findstr :${p}`, (err, stdout) => {
        if (!stdout) return resolve({ ok: true, message: `ไม่พบโปรเซสที่ใช้พอร์ต ${p}` });
        const pids = new Set();
        stdout.split('\n').forEach((line) => {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && /^\d+$/.test(pid) && pid !== '0') pids.add(pid);
        });
        if (pids.size === 0) return resolve({ ok: true, message: `ไม่พบ PID บนพอร์ต ${p}` });
        const cmds = Array.from(pids).map((pid) => `taskkill /F /PID ${pid}`).join(' & ');
        exec(cmds, () => resolve({ ok: true, message: `ปิดโปรเซสบนพอร์ต ${p} เรียบร้อยแล้ว` }));
      });
    } else {
      exec(`fuser -k ${p}/tcp || lsof -ti:${p} | xargs -r kill -9`, () => {
        resolve({ ok: true, message: `เคลียร์พอร์ต ${p} บน Linux เรียบร้อยแล้ว` });
      });
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 5 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function buildAuthenticatedGitUrl(rawUrl, gitAuth) {
  if (!gitAuth || !gitAuth.token || !rawUrl || !rawUrl.startsWith('https://')) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.username = encodeURIComponent(gitAuth.username || 'oauth2');
    u.password = encodeURIComponent(gitAuth.token);
    return u.toString();
  } catch (e) {
    return rawUrl;
  }
}

function sanitizeGitOutput(text, token) {
  if (!token) return text;
  return text.split(token).join('***TOKEN***').split(encodeURIComponent(token)).join('***TOKEN***');
}

// ============================================================================
// 7. Embedded Single-Page Web UI (Mobile-First + Smart Terminal)
// ============================================================================
const HTML_UI = String.raw`<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>DevLauncher Pro (Web Server Edition)</title>
<style>
  :root {
    --bg: #0b0f19;
    --panel: #121826;
    --panel-2: #182136;
    --border: #253049;
    --text: #f1f5f9;
    --text-muted: #94a3b8;
    --accent: #38bdf8;
    --accent-hover: #0ea5e9;
    --green: #22c55e;
    --red: #ef4444;
    --amber: #f59e0b;
    --purple: #a855f7;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    max-width: 100%;
    overflow-x: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Thai", sans-serif;
    background: var(--bg);
    color: var(--text);
    padding-bottom: 48px;
  }
  button, input, select, textarea {
    font-family: inherit;
    font-size: 13.5px;
    color: var(--text);
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 12px;
    outline: none;
  }
  button {
    cursor: pointer;
    font-weight: 600;
    transition: 0.15s;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  button:hover { border-color: var(--accent); background: #1e2942; }
  button.primary { background: var(--accent); color: #06101f; border-color: var(--accent); }
  button.primary:hover { background: var(--accent-hover); }
  button.success { background: rgba(34,197,94,0.16); color: #4ade80; border-color: rgba(34,197,94,0.4); }
  button.danger { background: rgba(239,68,68,0.16); color: #f87171; border-color: rgba(239,68,68,0.4); }
  button.warning { background: rgba(245,158,11,0.16); color: #fbbf24; border-color: rgba(245,158,11,0.4); }

  header {
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    padding: 10px 18px;
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
    position: sticky;
    top: 0;
    z-index: 40;
  }
  .brand { font-size: 16px; font-weight: 800; color: var(--accent); display: flex; align-items: center; gap: 8px; }
  .proj-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }

  .container {
    max-width: 1560px;
    margin: 0 auto;
    padding: 14px 18px;
    display: grid;
    grid-template-columns: 440px minmax(0, 1fr);
    gap: 16px;
  }
  .container > * {
    min-width: 0;
    max-width: 100%;
  }
  @media (max-width: 1080px) {
    .container { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 768px) {
    body { padding-bottom: 66px; }
    header {
      padding: 8px 12px;
      gap: 8px;
      flex-wrap: nowrap;
    }
    .brand { font-size: 14.5px; white-space: nowrap; }
    .brand .badge { display: none; }
    .desktop-tools-bar, .desktop-only { display: none !important; }
    .proj-bar { flex: 1; min-width: 0; justify-content: flex-end; }
    .proj-bar select { width: 100%; max-width: 185px; font-size: 13px; padding: 6px 8px; }
    .container { padding: 8px; gap: 8px; width: 100%; max-width: 100vw; }
    .panel { padding: 8px; border-radius: 10px; width: 100%; max-width: 100%; min-width: 0; overflow: hidden; }
    .cmd-list { max-height: none; }
    .log-box {
      height: 36vh !important;
      font-size: 10.5px;
      line-height: 1.35;
      padding: 6px 8px;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
      overflow-x: hidden;
      width: 100%;
      max-width: 100%;
      display: block;
    }
    .log-box.nowrap-mode {
      white-space: pre !important;
      word-break: normal !important;
      overflow-x: auto !important;
    }
    .mobile-nav { display: flex !important; }
    .mobile-hidden { display: none !important; }
    footer { display: none !important; }
    .modal { padding: 14px; max-height: 90vh; }
    button { padding: 6px 9px; font-size: 12px; }
    .term-tabs { gap: 4px; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; width: 100%; }
    .term-tabs::-webkit-scrollbar { display: none; }
    .term-tab { padding: 5px 8px; font-size: 11.5px; flex-shrink: 0; }
  }

  .mobile-nav {
    display: none;
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    height: 56px;
    background: #0d1322;
    border-top: 1px solid var(--border);
    z-index: 60;
    justify-content: space-around;
    align-items: center;
    padding: 0 4px;
  }
  .mobile-nav-btn {
    flex: 1;
    height: 46px;
    background: transparent;
    border: none;
    border-radius: 10px;
    color: var(--text-muted);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    font-size: 11px;
    padding: 4px;
  }
  .mobile-nav-btn.active {
    color: var(--accent);
    background: rgba(56,189,248,0.12);
    font-weight: 700;
  }
  .mobile-nav-btn span.ico { font-size: 16px; line-height: 1; }

  .quick-chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 4px 0 6px 0;
    scrollbar-width: none;
  }
  .quick-chips::-webkit-scrollbar { display: none; }
  .chip-btn {
    flex-shrink: 0;
    padding: 5px 10px;
    font-size: 11.5px;
    border-radius: 99px;
    background: #131c31;
    border: 1px solid var(--border);
    color: #cbd5e1;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .chip-btn:hover { border-color: var(--accent); color: var(--accent); }

  .panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .cat-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .cat-tab { background: transparent; border: 1px solid var(--border); color: var(--text-muted); font-size: 12.5px; padding: 5px 10px; }
  .cat-tab.active { background: rgba(56,189,248,0.15); border-color: var(--accent); color: var(--accent); }

  .cmd-list { display: flex; flex-direction: column; gap: 10px; max-height: calc(100vh - 250px); overflow-y: auto; padding-right: 2px; }
  .cmd-card {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 11px;
    transition: 0.15s;
    cursor: pointer;
  }
  .cmd-card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(56,189,248,0.3); }
  .cmd-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #475569; display: inline-block; flex-shrink: 0; }
  .dot.running { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 99px; background: rgba(148,163,184,0.15); color: var(--text-muted); }
  .badge.ok { background: rgba(34,197,94,0.18); color: #4ade80; border: 1px solid rgba(34,197,94,0.35); }
  .cmd-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: #0a0f1c;
    padding: 6px 8px;
    border-radius: 6px;
    color: #cbd5e1;
    margin: 7px 0;
    word-break: break-all;
  }

  .term-tabs { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .term-tab { padding: 5px 10px; font-size: 12.5px; background: transparent; border: 1px solid var(--border); color: var(--text-muted); }
  .term-tab.active { background: var(--accent); color: #06101f; border-color: var(--accent); }

  .log-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
  .log-grid.split { grid-template-columns: 1fr 1fr; }
  @media (max-width: 900px) { .log-grid.split { grid-template-columns: 1fr; } }

  .log-box {
    background: #070a12;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    height: 360px;
    width: 100%;
    max-width: 100%;
    overflow-x: hidden;
    overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
    color: #e2e8f0;
  }
  .log-box.nowrap-mode {
    white-space: pre;
    word-break: normal;
    overflow-x: auto;
  }
  .log-box a { color: var(--accent); text-decoration: underline; }
  .port-alert {
    background: rgba(245,158,11,0.14);
    border: 1px solid rgba(245,158,11,0.45);
    border-radius: 8px;
    padding: 9px 12px;
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
    color: #fde68a;
  }

  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--text-muted); font-weight: 600; background: #0e1422; }

  footer {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    background: #090d16;
    border-top: 1px solid var(--border);
    padding: 6px 18px;
    font-size: 12px;
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 10px;
    z-index: 35;
  }
  .svc-pill { display: inline-flex; align-items: center; gap: 4px; margin-right: 10px; }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(3, 7, 18, 0.82);
    backdrop-filter: blur(4px);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 14px;
    z-index: 100;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    width: 100%;
    max-width: 680px;
    max-height: 88vh;
    overflow-y: auto;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .modal h3 { margin: 0; font-size: 17px; color: var(--accent); }
  .field { display: flex; flex-direction: column; gap: 5px; }
  .field label { font-size: 12.5px; color: var(--text-muted); font-weight: 600; }
  .dir-item {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--panel-2);
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dir-item:hover { border-color: var(--accent); }

  #bootLockOverlay {
    position: fixed;
    inset: 0;
    background: radial-gradient(circle at top, #131c33 0%, #070a12 100%);
    z-index: 9999;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .lock-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px 24px;
    width: 100%;
    max-width: 420px;
    box-shadow: 0 20px 50px rgba(0,0,0,0.65);
    display: flex;
    flex-direction: column;
    gap: 14px;
    text-align: center;
  }
</style>
</head>
<body>

<div id="bootLockOverlay">
  <div class="lock-card">
    <div style="font-size:38px;">🛡️</div>
    <h2 style="margin:0;color:var(--accent);font-size:20px;">DevLauncher Pro Security Lock</h2>
    <p id="lockSubtitle" style="margin:0;font-size:13px;color:var(--text-muted);">กำลังตรวจสอบสถานะความปลอดภัย...</p>

    <div id="winSetupGroup" style="display:none;flex-direction:column;gap:10px;text-align:left;">
      <div class="field">
        <label>ตั้งรหัสผ่านใหม่สำหรับ Windows (อย่างน้อย 4 ตัวอักษร)</label>
        <input type="password" id="winNewPassInput" placeholder="กรอกรหัสผ่านใหม่...">
      </div>
      <div class="field">
        <label>ยืนยันรหัสผ่านอีกครั้ง</label>
        <input type="password" id="winConfirmPassInput" placeholder="กรอกรหัสผ่านอีกครั้ง...">
      </div>
    </div>

    <div id="loginPassGroup" style="display:none;flex-direction:column;gap:10px;text-align:left;">
      <div class="field">
        <label id="loginPassLabel">รหัสผ่านเข้าใช้งาน</label>
        <input type="password" id="unlockPassInput" placeholder="กรอกรหัสผ่าน..." onkeydown="if(event.key==='Enter') submitUnlock()">
      </div>
    </div>

    <div id="lockErrorMsg" style="color:#f87171;font-size:12.5px;min-height:18px;"></div>
    <button class="primary" style="justify-content:center;padding:11px;font-size:14.5px;" onclick="submitUnlock()">🔓 ปลดล็อกเข้าสู่ระบบ</button>
  </div>
</div>

<header>
  <div class="brand">
    <span>⚡ DevLauncher Pro</span>
    <span class="badge" id="osBadge">Server</span>
  </div>

  <div class="proj-bar">
    <select id="projectSelect" onchange="switchProject(this.value)" style="min-width:190px;"></select>
    <button class="desktop-only" onclick="openProjectModal(false)">+ โปรเจกต์</button>
    <button class="desktop-only" onclick="openProjectModal(true)">✏️ แก้ไข</button>
    <button class="danger desktop-only" onclick="deleteCurrentProject()">🗑️</button>
    <button class="desktop-only" onclick="scanPackageScripts()">🔍 สแกน package.json</button>
  </div>

  <div class="proj-bar desktop-tools-bar">
    <button onclick="openToolsModal('inspect')">📋 รายละเอียด</button>
    <button onclick="openToolsModal('docs')">📖 คู่มือ (.md)</button>
    <button onclick="openToolsModal('env')">🔑 .env</button>
    <button onclick="openToolsModal('api')">🚀 ทดสอบ API</button>
    <button onclick="openToolsModal('git')">🌿 Git</button>
    <button onclick="openSettingsModal()">⚙️ ตั้งค่า</button>
    <button class="danger" onclick="lockSystemNow()" title="ล็อกหน้าจอและออกจากระบบ">🔒 ล็อกระบบ</button>
  </div>
</header>

<div class="container">
  <div class="panel" id="leftCommandsPanel">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div style="font-weight:700;font-size:15px;">🎛️ ปุ่มคำสั่งโปรเจกต์</div>
      <button class="primary" onclick="openCmdModal()">+ เพิ่มคำสั่ง</button>
    </div>

    <div style="font-size:12px;color:var(--text-muted);word-break:break-all;" id="projRootDisplay">📂 -</div>

    <div class="cat-tabs" id="catTabs">
      <button class="cat-tab active" data-cat="all" onclick="setCategory('all')">ทั้งหมด</button>
      <button class="cat-tab" data-cat="web" onclick="setCategory('web')">🌐 เว็บ</button>
      <button class="cat-tab" data-cat="api" onclick="setCategory('api')">⚡ API</button>
      <button class="cat-tab" data-cat="other" onclick="setCategory('other')">📦 อื่นๆ</button>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:6px;">
      <button class="success" onclick="runAllInCategory()">▶ รันทั้งหมด</button>
      <button class="warning" onclick="runSequentialInCategory()">⛓️ รันตามลำดับ</button>
      <button class="danger" onclick="stopAllCommands()">⏹ หยุดทั้งหมด</button>
    </div>

    <div class="cmd-list" id="cmdList"></div>
  </div>

  <div id="rightMainColumn" style="display:flex;flex-direction:column;gap:16px;">
    <div class="panel" id="rightTerminalPanel">
      <div class="term-tabs">
        <button class="term-tab active" id="tabCmdLog" onclick="switchRightMode('cmd')">📟 Log คำสั่ง</button>
        <button class="term-tab" id="tabSysTerm" onclick="openOrFocusSystemTerm()">🖥️ Terminal สั่งงาน (ทั้งเครื่อง)</button>
        <button onclick="createInteractiveTerm('project')" title="เปิดแท็บ Terminal เพิ่ม">+ แท็บใหม่</button>
        <div id="customTermTabs" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
        <div class="desktop-only" style="margin-left:auto;display:flex;gap:6px;align-items:center;">
          <button id="splitBtn" onclick="toggleSplitView()">◫ แบ่ง 2 จอ</button>
        </div>
      </div>

      <div id="cmdLogSection">
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px;">
          <input type="text" id="logSearchInput" placeholder="🔍 ค้นหาใน Log..." oninput="renderLogs()" style="flex:1;min-width:130px;">
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="checkbox" id="errOnlyCheck" onchange="renderLogs()"> Error
          </label>
          <select id="splitCmdSelect" style="display:none;" onchange="renderLogs()"></select>
          <button style="padding:5px 8px;font-size:11.5px;" onclick="adjustLogFontSize(-1)" title="ลดขนาดตัวอักษร">A-</button>
          <button style="padding:5px 8px;font-size:11.5px;" onclick="adjustLogFontSize(1)" title="เพิ่มขนาดตัวอักษร">A+</button>
          <button style="padding:5px 8px;font-size:11.5px;" onclick="clearCurrentLog()">🧹 ล้าง</button>
        </div>

        <div class="port-alert" id="portAlertBox">
          <span id="portAlertText">⚠️ ตรวจพบพอร์ตถูกใช้งานซ้ำ (EADDRINUSE)</span>
          <button class="warning" id="killPortBtn">⚡ เคลียร์พอร์ตทันที</button>
        </div>

        <div class="log-grid" id="logGrid">
          <div>
            <div style="font-size:12px;color:var(--accent);margin-bottom:4px;font-weight:600;" id="primaryLogTitle">หน้าจอหลัก</div>
            <div class="log-box" id="primaryLogBox"></div>
          </div>
          <div id="secondaryLogWrap" style="display:none;">
            <div style="font-size:12px;color:var(--purple);margin-bottom:4px;font-weight:600;" id="secondaryLogTitle">หน้าจอที่ 2</div>
            <div class="log-box" id="secondaryLogBox"></div>
          </div>
        </div>
      </div>

      <div id="interactiveTermSection" style="display:none;min-width:0;max-width:100%;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:11.5px;flex-wrap:wrap;gap:5px;background:#0a0f1c;padding:6px 8px;border-radius:8px;border:1px solid var(--border);max-width:100%;">
          <span id="termCwdDisplay" style="color:var(--accent);font-weight:700;word-break:break-all;font-size:11px;max-width:100%;">📂 -</span>
          <div style="display:flex;gap:4px;flex-wrap:wrap;">
            <button style="padding:4px 7px;font-size:11px;" onclick="quickCdRoot()">🌐 Root</button>
            <button style="padding:4px 7px;font-size:11px;" onclick="quickCdProject()">📁 โปรเจกต์</button>
            <button style="padding:4px 7px;font-size:11px;" id="wrapToggleBtn" onclick="toggleTermWrap()">↩️ ตัดบรรทัด: เปิด</button>
            <button style="padding:4px 7px;font-size:11px;" onclick="adjustLogFontSize(-1)">A-</button>
            <button style="padding:4px 7px;font-size:11px;" onclick="adjustLogFontSize(1)">A+</button>
            <button style="padding:4px 7px;font-size:11px;" onclick="clearActiveTermLog()">🧹 ล้าง</button>
            <button class="danger" style="padding:4px 7px;font-size:11px;" onclick="stopActiveTermProc()">⏹ หยุด</button>
          </div>
        </div>

        <div class="quick-chips" id="termQuickChips" style="max-width:100%;"></div>

        <div class="log-box" id="interactiveLogBox" style="height:300px;"></div>

        <div class="quick-chips" style="margin-top:6px;max-width:100%;">
          <button type="button" class="chip-btn" onclick="termHistoryStep(-1)">⬆️</button>
          <button type="button" class="chip-btn" onclick="termHistoryStep(1)">⬇️</button>
          <button type="button" class="chip-btn" onclick="runQuickTermCmd('cd ..')">cd ..</button>
          <button type="button" class="chip-btn" onclick="insertTermChar('/')">/</button>
          <button type="button" class="chip-btn" onclick="insertTermChar('sudo ')">sudo</button>
          <button type="button" class="chip-btn" onclick="sendTermStdin()">⌨️ Stdin</button>
        </div>

        <div style="display:flex;gap:6px;margin-top:6px;width:100%;max-width:100%;">
          <input type="text" id="termCmdInput" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="พิมพ์คำสั่ง..." style="flex:1;min-width:0;font-size:13.5px;padding:8px 10px;font-family:monospace;" onkeydown="handleTermKey(event)">
          <button class="primary" style="padding:8px 12px;font-size:13.5px;flex-shrink:0;" onclick="sendTermCommand()">▶ รัน</button>
        </div>
      </div>
    </div>

    <div class="panel" id="rightTunnelPanel">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <div style="font-weight:700;font-size:15px;">🌐 Single Cloudflare Tunnel & Reverse Proxy (/slug)</div>
          <div style="font-size:12px;color:var(--text-muted);">เปิด Tunnel อัตโนมัติเมื่อเริ่มระบบ และส่งลิงก์เข้า Discord ทันที</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <button id="installCfLinuxBtn" style="display:none;" onclick="installCloudflaredLinux()">🐧 ติดตั้ง cloudflared บน Ubuntu/Debian</button>
          <button class="success" id="startTunnelBtn" onclick="startTunnel()">🚀 เปิด Tunnel</button>
          <button class="danger" id="stopTunnelBtn" style="display:none;" onclick="stopTunnel()">⏹ ปิด Tunnel</button>
          <button class="primary" onclick="openRouteModal()">+ เพิ่มเส้นทาง /slug</button>
        </div>
      </div>

      <div id="tunnelBanner" style="background:#0a0f1c;border:1px solid var(--border);border-radius:8px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <span id="tunnelUrlDisplay" style="font-size:13px;color:var(--text-muted);">สถานะ Tunnel: ปิดอยู่</span>
        <button id="copyTunnelBtn" style="display:none;" onclick="copyTunnelUrl()">📋 คัดลอกลิงก์</button>
      </div>

      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr>
              <th>เปิดใช้</th>
              <th>ชื่อบริการ</th>
              <th>เส้นทาง (Slug)</th>
              <th>ปลายทาง (Target)</th>
              <th>ลิงก์สาธารณะ</th>
              <th>จัดการ</th>
            </tr>
          </thead>
          <tbody id="routesTableBody"></tbody>
        </table>
      </div>
    </div>
  </div>
</div>

<footer>
  <div id="sysStatsDisplay">💻 RAM: - | CPU Load: -</div>
  <div id="dbPortsDisplay"></div>
</footer>

<nav class="mobile-nav" id="mobileBottomNav">
  <button class="mobile-nav-btn active" id="mNav-cmds" onclick="setMobileTab('cmds')">
    <span class="ico">🎛️</span>
    <span>คำสั่ง</span>
  </button>
  <button class="mobile-nav-btn" id="mNav-term" onclick="setMobileTab('term')">
    <span class="ico">🖥️</span>
    <span>Terminal</span>
  </button>
  <button class="mobile-nav-btn" id="mNav-tunnel" onclick="setMobileTab('tunnel')">
    <span class="ico">🌐</span>
    <span>Tunnel</span>
  </button>
  <button class="mobile-nav-btn" id="mNav-tools" onclick="openMobileToolsSheet()">
    <span class="ico">🧰</span>
    <span>เครื่องมือ</span>
  </button>
</nav>

<div id="mobileToolsModal" class="modal-backdrop">
  <div class="modal" style="max-width:420px;">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h3>🧰 จัดการโปรเจกต์ & เครื่องมือ</h3>
      <button onclick="closeModal('mobileToolsModal')">✕</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openProjectModal(false)">+ เพิ่มโปรเจกต์</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openProjectModal(true)">✏️ แก้ไขโปรเจกต์</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');scanPackageScripts()">🔍 สแกน package</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openToolsModal('git')">🌿 Git & Login</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openToolsModal('env')">🔑 จัดการ .env</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openToolsModal('inspect')">📋 รายละเอียด</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openToolsModal('docs')">📖 คู่มือ (.md)</button>
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openToolsModal('api')">🚀 ทดสอบ API</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:2px;">
      <button style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');openSettingsModal()">⚙️ ตั้งค่า</button>
      <button class="danger" style="justify-content:center;padding:12px;" onclick="closeModal('mobileToolsModal');lockSystemNow()">🔒 ล็อกระบบ</button>
    </div>
  </div>
</div>

<!-- Modal: เพิ่ม/แก้ไขโปรเจกต์ -->
<div id="projectModal" class="modal-backdrop">
  <div class="modal" style="max-width:540px;">
    <h3 id="projectModalTitle">+ เพิ่มโปรเจกต์ใหม่</h3>
    <div class="field">
      <label>ชื่อโปรเจกต์</label>
      <input type="text" id="projNameInput" placeholder="เช่น My Web App">
    </div>
    <div class="field">
      <label>โฟลเดอร์หลักของโปรเจกต์ (Root Directory)</label>
      <div style="display:flex;gap:8px;">
        <input type="text" id="projDirInput" style="flex:1;" placeholder="เช่น C:\Projects\MyApp หรือ /home/user/myapp">
        <button type="button" onclick="openDirBrowser()">📂 เลือกโฟลเดอร์</button>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('projectModal')">ยกเลิก</button>
      <button class="primary" onclick="saveProjectModal()">💾 บันทึกโปรเจกต์</button>
    </div>
  </div>
</div>

<!-- Modal: Web Directory Browser (Windows Explorer Style) -->
<div id="dirBrowserModal" class="modal-backdrop">
  <div class="modal" style="max-width:780px;gap:10px;">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h3>📂 เลือกโฟลเดอร์โปรเจกต์ (File Explorer)</h3>
      <button onclick="closeModal('dirBrowserModal')">✕</button>
    </div>

    <!-- Navigation & Address Bar -->
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;background:#0a0f1c;padding:7px;border-radius:8px;border:1px solid var(--border);">
      <button onclick="browseBackDir()" id="dirBackBtn" title="ย้อนกลับ" style="padding:5px 9px;">⬅️</button>
      <button onclick="browseUpDir()" title="ขึ้นโฟลเดอร์แม่" style="padding:5px 9px;">⬆️</button>
      <button onclick="browseDir(currentBrowsePath)" title="รีเฟรช" style="padding:5px 9px;">🔄</button>
      <input type="text" id="dirBrowserPathInput" style="flex:1;min-width:160px;font-family:monospace;font-size:12.5px;padding:5px 9px;" onkeydown="if(event.key==='Enter') browseDir(this.value)">
      <button class="success" onclick="toggleNewFolderInput()" style="padding:5px 10px;">📁+ สร้างโฟลเดอร์ใหม่</button>
    </div>

    <!-- Inline New Folder Input -->
    <div id="newFolderInlineBox" style="display:none;gap:6px;align-items:center;background:rgba(34,197,94,0.1);border:1px solid rgba(34,197,94,0.4);padding:8px;border-radius:8px;">
      <span>📁</span>
      <input type="text" id="newFolderNameInput" placeholder="ตั้งชื่อโฟลเดอร์ใหม่ (เช่น MyWebApp)..." style="flex:1;padding:5px 9px;" onkeydown="if(event.key==='Enter') createNewFolderAction(); else if(event.key==='Escape') toggleNewFolderInput(false);">
      <button class="primary" onclick="createNewFolderAction()" style="padding:5px 10px;">✅ สร้าง</button>
      <button onclick="toggleNewFolderInput(false)" style="padding:5px 9px;">ยกเลิก</button>
    </div>

    <!-- Explorer Split Pane: Quick Access Sidebar + Folder List -->
    <div style="display:grid;grid-template-columns:175px 1fr;gap:10px;min-height:290px;max-height:360px;">
      <div id="dirQuickSidebar" style="background:#0a0f1c;border:1px solid var(--border);border-radius:8px;padding:8px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;"></div>
      <div id="dirBrowserList" style="background:#0a0f1c;border:1px solid var(--border);border-radius:8px;padding:8px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;"></div>
    </div>

    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;border-top:1px solid var(--border);padding-top:10px;">
      <div style="font-size:12px;color:var(--text-muted);word-break:break-all;flex:1;">
        ที่เลือก: <strong id="selectedDirPreview" style="color:var(--accent);">-</strong>
      </div>
      <div style="display:flex;gap:8px;">
        <button onclick="closeModal('dirBrowserModal')">ยกเลิก</button>
        <button class="primary" onclick="confirmDirSelection()">✅ เลือกโฟลเดอร์นี้</button>
      </div>
    </div>
  </div>
</div>

<!-- Modal: เพิ่ม/แก้ไขคำสั่ง -->
<div id="cmdModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="cmdModalTitle">เพิ่มปุ่มคำสั่ง</h3>
    <div class="field">
      <label>ชื่อปุ่มคำสั่ง</label>
      <input type="text" id="cmdNameInput" placeholder="เช่น รัน Backend API">
    </div>
    <div class="field">
      <label>คำสั่งจริง (Command)</label>
      <input type="text" id="cmdExecInput" placeholder="เช่น npm run dev">
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <div class="field">
        <label>หมวดหมู่</label>
        <select id="cmdCatInput">
          <option value="web">🌐 เว็บ (web)</option>
          <option value="api">⚡ API (api)</option>
          <option value="other">📦 อื่นๆ (other)</option>
        </select>
      </div>
      <div class="field">
        <label>หน่วงเวลาตอนรันตามลำดับ (วินาที)</label>
        <input type="number" id="cmdDelayInput" value="0" min="0">
      </div>
    </div>
    <div class="field">
      <label>URL สำหรับ HTTP Health Check (ไม่บังคับ)</label>
      <input type="text" id="cmdHealthInput" placeholder="เช่น http://localhost:3000">
    </div>
    <div class="field">
      <label>คำอธิบาย</label>
      <input type="text" id="cmdDescInput" placeholder="คำอธิบายสั้นๆ">
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('cmdModal')">ยกเลิก</button>
      <button class="primary" onclick="saveCmdModal()">💾 บันทึกคำสั่ง</button>
    </div>
  </div>
</div>

<!-- Modal: สแกน package.json -->
<div id="pkgScanModal" class="modal-backdrop">
  <div class="modal">
    <h3>🔍 นำเข้า Scripts จาก package.json</h3>
    <div id="pkgScriptsList" style="display:flex;flex-direction:column;gap:8px;max-height:340px;overflow-y:auto;"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('pkgScanModal')">ปิด</button>
      <button class="primary" onclick="importSelectedPkgScripts()">📥 นำเข้าที่เลือก</button>
    </div>
  </div>
</div>

<!-- Modal: เพิ่ม/แก้ไข Tunnel Route (/slug) -->
<div id="routeModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="routeModalTitle">เพิ่มเส้นทาง Tunnel (/slug)</h3>
    <div class="field">
      <label>ชื่อบริการ</label>
      <input type="text" id="routeNameInput" placeholder="เช่น หน้าเว็บหลัก หรือ Backend API">
    </div>
    <div class="field">
      <label>ชื่อ Slug (ภาษาอังกฤษตัวเล็ก/ตัวเลข/ขีดกลาง ห้ามซ้ำ)</label>
      <input type="text" id="routeSlugInput" placeholder="เช่น web หรือ api">
    </div>
    <div class="field">
      <label>ปลายทาง (กรอกเลขพอร์ตเช่น 3000, 5173 หรือ URL เต็ม)</label>
      <input type="text" id="routeTargetInput" placeholder="เช่น 3000 หรือ http://localhost:5173">
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('routeModal')">ยกเลิก</button>
      <button class="primary" onclick="saveRouteModal()">💾 บันทึกเส้นทาง</button>
    </div>
  </div>
</div>

<!-- Modal: ตั้งค่าระบบ & Export/Import -->
<div id="settingsModal" class="modal-backdrop">
  <div class="modal">
    <h3>⚙️ ตั้งค่าระบบ & การแจ้งเตือน</h3>
    <div class="field">
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--text);">
        <input type="checkbox" id="setAutoTunnelCheck" style="width:16px;height:16px;">
        เปิด Cloudflare Tunnel อัตโนมัติทันทีที่เปิดโปรแกรม / เปิดเครื่องเซิร์ฟเวอร์
      </label>
    </div>
    <div class="field">
      <label>Discord Webhook URL (ส่งลิงก์ Tunnel และแจ้งเตือน Crash อัตโนมัติ)</label>
      <input type="text" id="setDiscordInput" placeholder="https://discord.com/api/webhooks/...">
    </div>
    <div id="winChangePassBox" style="display:none;border-top:1px solid var(--border);padding-top:10px;">
      <div class="field">
        <label>เปลี่ยนรหัสผ่านเข้าใช้งาน (Windows)</label>
        <input type="password" id="setNewWinPassInput" placeholder="เว้นว่างไว้หากไม่ต้องการเปลี่ยนรหัสผ่าน">
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;border-top:1px solid var(--border);padding-top:10px;">
      <button onclick="exportConfigFile()">📤 Export commands.json</button>
      <button onclick="document.getElementById('importFileInput').click()">📥 Import commands.json</button>
      <input type="file" id="importFileInput" accept=".json" style="display:none;" onchange="importConfigFile(event)">
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('settingsModal')">ปิด</button>
      <button class="primary" onclick="saveSettingsModal()">💾 บันทึกการตั้งค่า</button>
    </div>
  </div>
</div>

<!-- Modal: เครื่องมือ DevOps (Inspect, Docs, Env, API, Git) -->
<div id="toolsModal" class="modal-backdrop">
  <div class="modal" style="max-width:780px;">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h3 id="toolsModalTitle">🧰 เครื่องมือ DevOps</h3>
      <button onclick="closeModal('toolsModal')">✕</button>
    </div>
    <div id="toolsModalBody" style="display:flex;flex-direction:column;gap:12px;"></div>
  </div>
</div>

<script>
let appState = null;
let currentCategory = 'all';
let selectedCmdId = null;
let splitView = false;
let editingProj = false;
let editingCmdId = null;
let editingRouteId = null;
let currentBrowsePath = '';
let dirHistoryStack = [];
let scannedPkgScripts = {};

let rightMode = 'cmd';
let activeTermId = null;
let mobileActiveTab = 'cmds';
let termAuthToken = sessionStorage.getItem('devlauncher_term_token') || '';
const termSessions = {};
const cmdLogsMap = {};
const cmdStatusMap = {};
const cmdHealthMap = {};

async function api(url, method = 'GET', body = null) {
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-auth-token': termAuthToken
    }
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (res.status === 401) {
    showBootLock();
    return { ok: false, error: 'Unauthorized' };
  }
  return res.json();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function linkify(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/(https?:\/\/[^\s<>"']+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}

// ============================================================================
// Boot Security Lock (ล็อกตั้งแต่หน้าแรก)
// ============================================================================
async function checkBootAuth() {
  const info = await fetch('/api/auth/status', {
    headers: { 'x-auth-token': termAuthToken }
  }).then((r) => r.json());

  if (info.authenticated) {
    document.getElementById('bootLockOverlay').style.display = 'none';
    await initDashboard();
  } else {
    showBootLock(info);
  }
}

function showBootLock(info) {
  const overlay = document.getElementById('bootLockOverlay');
  overlay.style.display = 'flex';
  const sub = document.getElementById('lockSubtitle');
  const winSetup = document.getElementById('winSetupGroup');
  const loginGrp = document.getElementById('loginPassGroup');
  const lbl = document.getElementById('loginPassLabel');

  if (!info) {
    sub.textContent = 'กรุณายืนยันตัวตนเพื่อเข้าใช้งานระบบ';
    loginGrp.style.display = 'flex';
    winSetup.style.display = 'none';
    return;
  }

  if (info.isWin && !info.winPasswordSet) {
    sub.textContent = 'ตรวจพบการใช้งานบน Windows ครั้งแรก กรุณาตั้งรหัสผ่านใหม่เพื่อความปลอดภัย';
    winSetup.style.display = 'flex';
    loginGrp.style.display = 'none';
  } else {
    sub.textContent = info.isWin
      ? 'กรุณากรอกรหัสผ่าน Windows ที่ตั้งไว้เพื่อเข้าใช้งาน'
      : 'กรุณากรอกรหัสผ่านบัญชีผู้ใช้ของ Ubuntu Server (' + escapeHtml(info.osUser || 'server') + ')';
    lbl.textContent = info.isWin ? 'รหัสผ่านเข้าใช้งาน (Windows)' : 'รหัสผ่านเครื่อง Server (' + escapeHtml(info.osUser || 'Ubuntu') + ')';
    winSetup.style.display = 'none';
    loginGrp.style.display = 'flex';
    setTimeout(() => document.getElementById('unlockPassInput').focus(), 100);
  }
}

async function submitUnlock() {
  const errEl = document.getElementById('lockErrorMsg');
  errEl.textContent = 'กำลังตรวจสอบ...';

  const winSetupVisible = document.getElementById('winSetupGroup').style.display !== 'none';
  let payload = {};
  if (winSetupVisible) {
    const p1 = document.getElementById('winNewPassInput').value;
    const p2 = document.getElementById('winConfirmPassInput').value;
    if (!p1 || p1.length < 4) {
      errEl.textContent = '❌ รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร';
      return;
    }
    if (p1 !== p2) {
      errEl.textContent = '❌ รหัสผ่านทั้งสองช่องไม่ตรงกัน';
      return;
    }
    payload = { password: p1, isSetup: true };
  } else {
    const pw = document.getElementById('unlockPassInput').value;
    if (!pw) {
      errEl.textContent = '❌ กรุณากรอกรหัสผ่าน';
      return;
    }
    payload = { password: pw };
  }

  const res = await fetch('/api/auth/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).then((r) => r.json());

  if (res.ok && res.token) {
    termAuthToken = res.token;
    sessionStorage.setItem('devlauncher_term_token', termAuthToken);
    errEl.textContent = '';
    document.getElementById('unlockPassInput').value = '';
    document.getElementById('bootLockOverlay').style.display = 'none';
    await initDashboard();
  } else {
    errEl.textContent = '❌ ' + (res.error || 'รหัสผ่านไม่ถูกต้อง');
  }
}

async function lockSystemNow() {
  await api('/api/auth/logout', 'POST');
  termAuthToken = '';
  sessionStorage.removeItem('devlauncher_term_token');
  location.reload();
}

// ============================================================================
// Dashboard Initialization & State Rendering
// ============================================================================
async function initDashboard() {
  const data = await api('/api/state');
  if (!data || !data.config) return;
  appState = data;
  document.getElementById('osBadge').textContent = data.isWin ? 'Windows' : 'Ubuntu / Linux';
  if (!data.isWin) {
    document.getElementById('installCfLinuxBtn').style.display = 'inline-flex';
  } else {
    document.getElementById('winChangePassBox').style.display = 'block';
  }

  Object.assign(cmdLogsMap, data.logs || {});
  Object.assign(cmdStatusMap, data.statuses || {});

  const activeProj = getActiveProject();
  if (activeProj && activeProj.commands.length > 0 && !selectedCmdId) {
    selectedCmdId = activeProj.commands[0].id;
  }

  renderTermQuickChips();
  applyMobileLayout();
  renderAll();
  connectSSE();
  pollSystemStatus();
  setInterval(pollSystemStatus, 1800);
}

function getActiveProject() {
  if (!appState) return null;
  return (
    appState.config.projects.find((p) => p.id === appState.config.activeProjectId) ||
    appState.config.projects[0]
  );
}

function renderAll() {
  renderProjectSelect();
  renderCommands();
  renderLogs();
  renderTunnelSection();
}

function renderProjectSelect() {
  const sel = document.getElementById('projectSelect');
  sel.innerHTML = appState.config.projects
    .map((p) => '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + '</option>')
    .join('');
  const proj = getActiveProject();
  if (proj) {
    sel.value = proj.id;
    document.getElementById('projRootDisplay').textContent = '📂 ' + proj.rootDir;
  }
}

function setCategory(cat) {
  currentCategory = cat;
  document.querySelectorAll('.cat-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cat === cat);
  });
  renderCommands();
}

function renderCommands() {
  const proj = getActiveProject();
  const list = document.getElementById('cmdList');
  if (!proj) return;

  const filtered = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  if (filtered.length === 0) {
    list.innerHTML = '<div style="color:var(--text-muted);text-align:center;padding:24px;">ยังไม่มีคำสั่งในหมวดหมู่นี้ กด "+ เพิ่มคำสั่ง" หรือ "🔍 สแกน package.json"</div>';
    return;
  }

  const catLabels = { web: '🌐 เว็บ', api: '⚡ API', other: '📦 อื่นๆ' };
  list.innerHTML = filtered
    .map((c) => {
      const isRunning = cmdStatusMap[c.id] === 'running';
      const isHealthy = cmdHealthMap[c.id] === true;
      const isSelected = selectedCmdId === c.id;
      return (
        '<div class="cmd-card ' + (isSelected ? 'selected' : '') + '" onclick="selectCommand(\'' + c.id + '\')">' +
          '<div class="cmd-top">' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
              '<span class="dot ' + (isRunning ? 'running' : '') + '"></span>' +
              '<strong>' + escapeHtml(c.name) + '</strong>' +
              '<span class="badge">' + (catLabels[c.category] || '📦 อื่นๆ') + '</span>' +
              (isHealthy ? '<span class="badge ok">200 OK</span>' : '') +
              (c.delaySec > 0 ? '<span class="badge">⏱ ' + c.delaySec + 's</span>' : '') +
            '</div>' +
            '<div style="display:flex;gap:4px;" onclick="event.stopPropagation()">' +
              '<button style="padding:3px 7px;" onclick="moveCommand(\'' + c.id + '\', -1)" title="เลื่อนขึ้น">▲</button>' +
              '<button style="padding:3px 7px;" onclick="moveCommand(\'' + c.id + '\', 1)" title="เลื่อนลง">▼</button>' +
              '<button style="padding:3px 7px;" onclick="openCmdModal(\'' + c.id + '\')" title="แก้ไข">✏️</button>' +
              '<button class="danger" style="padding:3px 7px;" onclick="deleteCommand(\'' + c.id + '\')" title="ลบ">🗑️</button>' +
            '</div>' +
          '</div>' +
          (c.desc ? '<div style="font-size:12px;color:var(--text-muted);margin-top:4px;">' + escapeHtml(c.desc) + '</div>' : '') +
          '<div class="cmd-code">$ ' + escapeHtml(c.cmd) + '</div>' +
          '<div style="display:flex;gap:6px;" onclick="event.stopPropagation()">' +
            (!isRunning
              ? '<button class="success" onclick="startSingleCmd(\'' + c.id + '\')">▶ รัน</button>'
              : '<button class="danger" onclick="stopSingleCmd(\'' + c.id + '\')">⏹ หยุด</button>') +
            '<button onclick="selectCommand(\'' + c.id + '\');if(window.innerWidth<=768){setMobileTab(\'term\');switchRightMode(\'cmd\');}">📟 ดู Log</button>' +
          '</div>' +
        '</div>'
      );
    })
    .join('');

  const splitSel = document.getElementById('splitCmdSelect');
  const prevVal = splitSel.value;
  splitSel.innerHTML = proj.commands
    .map((c) => '<option value="' + c.id + '">จอที่ 2: ' + escapeHtml(c.name) + '</option>')
    .join('');
  if (prevVal && proj.commands.some((c) => c.id === prevVal)) {
    splitSel.value = prevVal;
  } else if (proj.commands.length > 1) {
    splitSel.value = proj.commands[1].id;
  }
}

function selectCommand(cmdId) {
  selectedCmdId = cmdId;
  renderCommands();
  renderLogs();
}

function renderLogs() {
  const proj = getActiveProject();
  if (!proj) return;
  const search = (document.getElementById('logSearchInput').value || '').toLowerCase();
  const errOnly = document.getElementById('errOnlyCheck').checked;

  const filterText = (raw) => {
    if (!raw) return 'ยังไม่มีข้อความ Log...';
    let lines = raw.split('\n');
    if (errOnly) {
      lines = lines.filter((l) => /error|err!|exception|failed|eaddrinuse|fatal/i.test(l));
    }
    if (search) {
      lines = lines.filter((l) => l.toLowerCase().includes(search));
    }
    return lines.join('\n') || 'ไม่พบข้อความที่ตรงกับเงื่อนไข';
  };

  const c1 = proj.commands.find((c) => c.id === selectedCmdId);
  document.getElementById('primaryLogTitle').textContent = c1 ? '📟 ' + c1.name : 'หน้าจอหลัก';
  const raw1 = c1 ? (cmdLogsMap[c1.id] || '') : '';
  const box1 = document.getElementById('primaryLogBox');
  box1.innerHTML = linkify(filterText(raw1));
  box1.scrollTop = box1.scrollHeight;

  const portMatch = raw1.match(/EADDRINUSE[^\d]*(\d{2,5})/i) || raw1.match(/address already in use[^\d]*(\d{2,5})/i);
  const alertBox = document.getElementById('portAlertBox');
  if (portMatch) {
    const busyPort = portMatch[1];
    alertBox.style.display = 'flex';
    document.getElementById('portAlertText').textContent = '⚠️ พอร์ต :' + busyPort + ' ถูกใช้งานอยู่แล้ว (EADDRINUSE)';
    document.getElementById('killPortBtn').onclick = () => killBusyPort(busyPort);
  } else {
    alertBox.style.display = 'none';
  }

  if (splitView) {
    const c2Id = document.getElementById('splitCmdSelect').value;
    const c2 = proj.commands.find((c) => c.id === c2Id);
    document.getElementById('secondaryLogTitle').textContent = c2 ? '📟 ' + c2.name : 'หน้าจอที่ 2';
    const box2 = document.getElementById('secondaryLogBox');
    box2.innerHTML = linkify(filterText(c2 ? (cmdLogsMap[c2.id] || '') : ''));
    box2.scrollTop = box2.scrollHeight;
  }
}

async function killBusyPort(port) {
  const res = await api('/api/port/kill', 'POST', { port });
  alertBoxMsg(res.message || 'ดำเนินการเคลียร์พอร์ตแล้ว');
}

function alertBoxMsg(msg) {
  if (selectedCmdId) {
    cmdLogsMap[selectedCmdId] = (cmdLogsMap[selectedCmdId] || '') + '\n⚡ ' + msg + '\n';
    renderLogs();
  }
}

function toggleSplitView() {
  splitView = !splitView;
  document.getElementById('logGrid').classList.toggle('split', splitView);
  document.getElementById('secondaryLogWrap').style.display = splitView ? 'block' : 'none';
  document.getElementById('splitCmdSelect').style.display = splitView ? 'inline-block' : 'none';
  document.getElementById('splitBtn').classList.toggle('active', splitView);
  renderLogs();
}

function clearCurrentLog() {
  if (selectedCmdId) {
    cmdLogsMap[selectedCmdId] = '';
    renderLogs();
  }
}

// ============================================================================
// Mobile Navigation & Smart Interactive Terminal
// ============================================================================
function switchRightMode(mode) {
  rightMode = mode;
  document.getElementById('cmdLogSection').style.display = mode === 'cmd' ? 'block' : 'none';
  document.getElementById('interactiveTermSection').style.display = mode === 'term' ? 'block' : 'none';
  document.getElementById('tabCmdLog').classList.toggle('active', mode === 'cmd');
  const sysTab = document.getElementById('tabSysTerm');
  if (sysTab) sysTab.classList.toggle('active', mode === 'term');
  renderTermTabs();
  if (mode === 'term') {
    setTimeout(() => {
      const inp = document.getElementById('termCmdInput');
      if (inp) inp.focus();
    }, 80);
  }
}

function setMobileTab(tab) {
  mobileActiveTab = tab;
  document.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.remove('active'));
  const activeBtn = document.getElementById('mNav-' + tab);
  if (activeBtn) activeBtn.classList.add('active');
  applyMobileLayout();
  if (tab === 'term') {
    openOrFocusSystemTerm();
  }
}

function applyMobileLayout() {
  const isMobile = window.innerWidth <= 768;
  const leftCmds = document.getElementById('leftCommandsPanel');
  const rightCol = document.getElementById('rightMainColumn');
  const rightTerm = document.getElementById('rightTerminalPanel');
  const rightTunnel = document.getElementById('rightTunnelPanel');
  if (!leftCmds || !rightCol) return;

  if (!isMobile) {
    leftCmds.classList.remove('mobile-hidden');
    rightCol.classList.remove('mobile-hidden');
    rightTerm.classList.remove('mobile-hidden');
    rightTunnel.classList.remove('mobile-hidden');
    return;
  }

  leftCmds.classList.toggle('mobile-hidden', mobileActiveTab !== 'cmds');
  rightCol.classList.toggle('mobile-hidden', mobileActiveTab === 'cmds');
  rightTerm.classList.toggle('mobile-hidden', mobileActiveTab !== 'term');
  rightTunnel.classList.toggle('mobile-hidden', mobileActiveTab !== 'tunnel');
}

window.addEventListener('resize', applyMobileLayout);

function openMobileToolsSheet() {
  document.getElementById('mobileToolsModal').classList.add('open');
}

async function openOrFocusSystemTerm() {
  const existingIds = Object.keys(termSessions);
  if (existingIds.length > 0) {
    if (!activeTermId || !termSessions[activeTermId]) {
      activeTermId = existingIds[0];
    }
    switchRightMode('term');
    renderInteractiveTerm();
  } else {
    await createInteractiveTerm('system');
  }
}

function renderTermQuickChips() {
  const box = document.getElementById('termQuickChips');
  if (!box) return;
  const presets = appState.isWin
    ? [
        { label: '📂 dir', cmd: 'dir' },
        { label: '📍 pwd', cmd: 'pwd' },
        { label: '📊 tasklist', cmd: 'tasklist | select -first 20' },
        { label: '💾 Disk', cmd: 'Get-PSDrive -PSProvider FileSystem' },
        { label: '🌿 git status', cmd: 'git status' },
        { label: '📦 npm i', cmd: 'npm install' },
        { label: '🌐 ipconfig', cmd: 'ipconfig' }
      ]
    : [
        { label: '📂 ls -la', cmd: 'ls -la' },
        { label: '📍 pwd', cmd: 'pwd' },
        { label: '⚙️ pm2 status', cmd: 'pm2 status' },
        { label: '💾 df -h', cmd: 'df -h' },
        { label: '🧠 free -h', cmd: 'free -h' },
        { label: '🌿 git status', cmd: 'git status' },
        { label: '📦 npm i', cmd: 'npm install' },
        { label: '🔌 ss -tulpn', cmd: 'ss -tulpn' }
      ];
  box.innerHTML = presets
    .map((p) => '<button type="button" class="chip-btn" onclick="runQuickTermCmd(\'' + p.cmd.replace(/'/g, "\\'") + '\')">' + escapeHtml(p.label) + '</button>')
    .join('');
}

async function runQuickTermCmd(cmd) {
  if (!activeTermId) await openOrFocusSystemTerm();
  const inp = document.getElementById('termCmdInput');
  inp.value = cmd;
  await sendTermCommand();
}

function insertTermChar(ch) {
  const inp = document.getElementById('termCmdInput');
  inp.value += ch;
  inp.focus();
}

function termHistoryStep(delta) {
  const sess = termSessions[activeTermId];
  if (!sess || !sess.history.length) return;
  const inp = document.getElementById('termCmdInput');
  sess.histIdx = Math.max(0, Math.min(sess.history.length, sess.histIdx + delta));
  inp.value = sess.histIdx < sess.history.length ? sess.history[sess.histIdx] : '';
  inp.focus();
}

function clearActiveTermLog() {
  if (activeTermId && termSessions[activeTermId]) {
    termSessions[activeTermId].logs = '';
    renderInteractiveTerm();
  }
}

let termNoWrap = false;
function toggleTermWrap() {
  termNoWrap = !termNoWrap;
  const box = document.getElementById('interactiveLogBox');
  const btn = document.getElementById('wrapToggleBtn');
  if (box) box.classList.toggle('nowrap-mode', termNoWrap);
  if (btn) btn.textContent = termNoWrap ? '↔️ ตัดบรรทัด: ปิด' : '↩️ ตัดบรรทัด: เปิด';
}

let currentLogFontSize = window.innerWidth <= 768 ? 10.5 : 12.5;
function adjustLogFontSize(delta) {
  currentLogFontSize = Math.max(8, Math.min(18, currentLogFontSize + delta * 0.5));
  document.querySelectorAll('.log-box').forEach((el) => {
    el.style.fontSize = currentLogFontSize + 'px';
  });
}

async function createInteractiveTerm(scope = 'system') {
  const proj = getActiveProject();
  const res = await api('/api/term/create', 'POST', { cwd: proj.rootDir, scope });
  if (!res.ok) return;
  termSessions[res.id] = {
    id: res.id,
    cwd: res.cwd,
    scope,
    logs: '🛡️ System-Wide Terminal พร้อมใช้งาน (' + res.cwd + ')\nเลือกปุ่มคำสั่งด่วนด้านบน หรือพิมพ์คำสั่งด้านล่างเพื่อควบคุมทั้งเครื่อง\n',
    history: [],
    histIdx: 0
  };
  activeTermId = res.id;
  if (window.innerWidth <= 768 && mobileActiveTab !== 'term') {
    setMobileTab('term');
  } else {
    switchRightMode('term');
    renderInteractiveTerm();
  }
}

async function quickCdRoot() {
  if (!activeTermId) return;
  await runQuickTermCmd(appState.isWin ? 'cd C:\\' : 'cd /');
}

async function quickCdProject() {
  if (!activeTermId) return;
  const proj = getActiveProject();
  await runQuickTermCmd('cd "' + proj.rootDir + '"');
}

function renderTermTabs() {
  const box = document.getElementById('customTermTabs');
  const ids = Object.keys(termSessions);
  if (ids.length <= 1) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = ids
    .map((id, i) => {
      const label = termSessions[id].scope === 'system' ? '🖥️ จอ #' + (i + 1) : '📁 โปรเจกต์ #' + (i + 1);
      return '<button class="term-tab ' + (rightMode === 'term' && activeTermId === id ? 'active' : '') + '" onclick="selectTerm(\'' + id + '\')">' + label + '</button>';
    })
    .join('');
}

function selectTerm(id) {
  activeTermId = id;
  switchRightMode('term');
  renderInteractiveTerm();
}

function renderInteractiveTerm() {
  const sess = termSessions[activeTermId];
  if (!sess) return;
  document.getElementById('termCwdDisplay').textContent = '📂 ตำแหน่ง: ' + sess.cwd;
  const box = document.getElementById('interactiveLogBox');
  box.innerHTML = linkify(sess.logs);
  box.scrollTop = box.scrollHeight;
}

async function sendTermCommand() {
  const inp = document.getElementById('termCmdInput');
  const cmd = inp.value;
  if (!cmd.trim() || !activeTermId) return;
  const sess = termSessions[activeTermId];
  sess.history.push(cmd);
  sess.histIdx = sess.history.length;
  inp.value = '';
  sess.logs += '\n' + sess.cwd + '> ' + cmd + '\n';
  renderInteractiveTerm();
  const res = await api('/api/term/exec', 'POST', { termId: activeTermId, command: cmd });
  if (res.cwd) sess.cwd = res.cwd;
  if (typeof res.logs === 'string') sess.logs = res.logs;
  renderInteractiveTerm();
  setTimeout(pollSystemStatus, 400);
}

async function sendTermStdin() {
  if (!activeTermId) return;
  const inp = document.getElementById('termCmdInput');
  const val = inp.value;
  inp.value = '';
  await api('/api/term/exec', 'POST', { termId: activeTermId, command: val });
}

function handleTermKey(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    sendTermCommand();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    termHistoryStep(-1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    termHistoryStep(1);
  }
}

async function stopActiveTermProc() {
  if (!activeTermId) return;
  await api('/api/term/stop', 'POST', { termId: activeTermId });
}

// ============================================================================
// Command Execution Controls
// ============================================================================
async function startSingleCmd(cmdId) {
  const proj = getActiveProject();
  if (!proj) return;
  selectCommand(cmdId);
  cmdStatusMap[cmdId] = 'running';
  renderCommands();
  if (window.innerWidth <= 768) {
    setMobileTab('term');
    switchRightMode('cmd');
  }
  const res = await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId });
  if (!res || !res.ok) {
    cmdStatusMap[cmdId] = 'stopped';
    cmdLogsMap[cmdId] = (cmdLogsMap[cmdId] || '') + '\n❌ ไม่สามารถรันคำสั่งได้: ' + (res?.error || 'Server error') + '\n';
    renderCommands();
    renderLogs();
  }
}

async function stopSingleCmd(cmdId) {
  await api('/api/cmd/stop', 'POST', { cmdId });
}

async function runAllInCategory() {
  const proj = getActiveProject();
  const list = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  for (const c of list) {
    await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId: c.id });
  }
}

async function runSequentialInCategory() {
  const proj = getActiveProject();
  const list = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  for (const c of list) {
    selectCommand(c.id);
    await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId: c.id });
    const waitMs = Math.max(0, Number(c.delaySec || 0)) * 1000;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

async function stopAllCommands() {
  await api('/api/cmd/stop-all', 'POST');
}

async function moveCommand(cmdId, dir) {
  const proj = getActiveProject();
  const idx = proj.commands.findIndex((c) => c.id === cmdId);
  const newIdx = idx + dir;
  if (idx < 0 || newIdx < 0 || newIdx >= proj.commands.length) return;
  const [item] = proj.commands.splice(idx, 1);
  proj.commands.splice(newIdx, 0, item);
  await saveConfigToServer();
  renderCommands();
}

// ============================================================================
// Project & Command Modals + Directory Browser
// ============================================================================
function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

async function saveConfigToServer() {
  await api('/api/config', 'POST', appState.config);
}

async function switchProject(projId) {
  appState.config.activeProjectId = projId;
  await saveConfigToServer();
  const proj = getActiveProject();
  selectedCmdId = proj && proj.commands[0] ? proj.commands[0].id : null;
  renderAll();
}

function openProjectModal(isEdit) {
  editingProj = isEdit;
  const proj = getActiveProject();
  const modal = document.getElementById('projectModal');
  if (!modal) return;
  const titleEl = document.getElementById('projectModalTitle');
  const nameEl = document.getElementById('projNameInput');
  const dirEl = document.getElementById('projDirInput');
  if (titleEl) titleEl.textContent = isEdit ? '✏️ แก้ไขโปรเจกต์' : '+ เพิ่มโปรเจกต์ใหม่';
  if (nameEl) nameEl.value = isEdit && proj ? proj.name : '';
  if (dirEl) dirEl.value = isEdit && proj ? proj.rootDir : '';
  modal.classList.add('open');
}

async function saveProjectModal() {
  const name = document.getElementById('projNameInput').value.trim();
  const rootDir = document.getElementById('projDirInput').value.trim();
  if (!name || !rootDir) return;

  if (editingProj) {
    const proj = getActiveProject();
    proj.name = name;
    proj.rootDir = rootDir;
  } else {
    const newId = 'proj-' + Date.now();
    appState.config.projects.push({
      id: newId,
      name,
      rootDir,
      commands: []
    });
    appState.config.activeProjectId = newId;
    selectedCmdId = null;
  }
  await saveConfigToServer();
  closeModal('projectModal');
  renderAll();
  if (!editingProj) scanPackageScripts();
}

async function deleteCurrentProject() {
  if (appState.config.projects.length <= 1) return;
  const proj = getActiveProject();
  appState.config.projects = appState.config.projects.filter((p) => p.id !== proj.id);
  appState.config.activeProjectId = appState.config.projects[0].id;
  await saveConfigToServer();
  renderAll();
}

async function openDirBrowser() {
  const initPath = document.getElementById('projDirInput').value.trim();
  dirHistoryStack = [];
  toggleNewFolderInput(false);
  document.getElementById('dirBrowserModal').classList.add('open');
  await browseDir(initPath, false);
}

async function browseDir(dirPath, pushHistory = true) {
  const res = await api('/api/fs/list', 'POST', { dirPath });
  if (!res.ok) return;
  if (pushHistory && currentBrowsePath && currentBrowsePath !== res.currentPath) {
    dirHistoryStack.push(currentBrowsePath);
  }
  currentBrowsePath = res.currentPath;
  document.getElementById('dirBrowserPathInput').value = currentBrowsePath;
  const preview = document.getElementById('selectedDirPreview');
  if (preview) preview.textContent = currentBrowsePath;

  const sidebar = document.getElementById('dirQuickSidebar');
  if (sidebar && Array.isArray(res.quickLinks)) {
    sidebar.innerHTML = '<div style="font-size:11px;color:var(--text-muted);font-weight:700;padding:2px 4px;">⭐ ทางลัด & ไดรฟ์</div>';
    res.quickLinks.forEach((q) => {
      const btn = document.createElement('div');
      btn.className = 'dir-item';
      btn.style.padding = '6px 8px';
      btn.style.fontSize = '12px';
      if (currentBrowsePath.toLowerCase() === q.path.toLowerCase()) {
        btn.style.borderColor = 'var(--accent)';
        btn.style.background = 'rgba(56,189,248,0.12)';
      }
      btn.innerHTML = '<span>' + escapeHtml(q.icon || '📁') + '</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(q.name) + '</span>';
      btn.onclick = () => browseDir(q.path);
      sidebar.appendChild(btn);
    });
  }

  const list = document.getElementById('dirBrowserList');
  list.innerHTML = '';

  if (res.dirs.length === 0) {
    list.innerHTML = '<div style="color:var(--text-muted);padding:20px;text-align:center;">ไม่มีโฟลเดอร์ย่อยในตำแหน่งนี้<br><span style="font-size:12px;">กด "📁+ สร้างโฟลเดอร์ใหม่" ด้านบนเพื่อสร้างโฟลเดอร์โปรเจกต์ได้ทันที</span></div>';
    return;
  }

  res.dirs.forEach((d) => {
    const item = document.createElement('div');
    item.className = 'dir-item';
    item.style.justifyContent = 'space-between';
    item.style.padding = '7px 10px';
    item.innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">' +
        '<span>📁</span>' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(d.name) + '</span>' +
      '</div>' +
      '<button type="button" style="padding:2px 7px;font-size:11px;flex-shrink:0;" title="เปลี่ยนชื่อโฟลเดอร์">✏️</button>';

    const renameBtn = item.querySelector('button');
    renameBtn.onclick = (e) => {
      e.stopPropagation();
      startInlineRenameDir(item, d);
    };
    item.onclick = () => browseDir(d.path);
    list.appendChild(item);
  });
}

function startInlineRenameDir(rowEl, dirObj) {
  rowEl.onclick = null;
  rowEl.innerHTML =
    '<div style="display:flex;align-items:center;gap:6px;width:100%;">' +
      '<span>📁</span>' +
      '<input type="text" value="' + escapeHtml(dirObj.name) + '" style="flex:1;padding:3px 7px;font-size:12.5px;">' +
      '<button type="button" class="primary" style="padding:3px 8px;font-size:11.5px;">บันทึก</button>' +
      '<button type="button" style="padding:3px 7px;font-size:11.5px;">✕</button>' +
    '</div>';
  const inp = rowEl.querySelector('input');
  const [saveBtn, cancelBtn] = rowEl.querySelectorAll('button');
  inp.focus();
  inp.select();

  const doSave = async () => {
    const newName = inp.value.trim();
    if (!newName || newName === dirObj.name) return browseDir(currentBrowsePath, false);
    const res = await api('/api/fs/rename', 'POST', { oldPath: dirObj.path, newName });
    if (res.ok) browseDir(currentBrowsePath, false);
  };
  saveBtn.onclick = doSave;
  cancelBtn.onclick = () => browseDir(currentBrowsePath, false);
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') doSave();
    if (e.key === 'Escape') browseDir(currentBrowsePath, false);
  };
}

function toggleNewFolderInput(forceState) {
  const box = document.getElementById('newFolderInlineBox');
  const inp = document.getElementById('newFolderNameInput');
  if (!box) return;
  const show = typeof forceState === 'boolean' ? forceState : box.style.display === 'none';
  box.style.display = show ? 'flex' : 'none';
  if (show && inp) {
    inp.value = '';
    setTimeout(() => inp.focus(), 50);
  }
}

async function createNewFolderAction() {
  const inp = document.getElementById('newFolderNameInput');
  const folderName = (inp ? inp.value : '').trim();
  if (!folderName || !currentBrowsePath) return;
  const res = await api('/api/fs/mkdir', 'POST', { parentPath: currentBrowsePath, folderName });
  if (res.ok && res.newPath) {
    toggleNewFolderInput(false);
    await browseDir(res.newPath);
  }
}

function browseBackDir() {
  if (dirHistoryStack.length === 0) return;
  const prev = dirHistoryStack.pop();
  browseDir(prev, false);
}

function browseUpDir() {
  if (!currentBrowsePath) return;
  const sep = currentBrowsePath.includes('\\') ? '\\' : '/';
  const parts = currentBrowsePath.split(sep).filter(Boolean);
  if (parts.length <= 1) {
    browseDir(sep === '\\' ? parts[0] + '\\' : '/');
  } else {
    parts.pop();
    const parent = sep === '\\' ? parts.join('\\') + '\\' : '/' + parts.join('/');
    browseDir(parent);
  }
}

function browseHomeDir() {
  browseDir('');
}

function confirmDirSelection() {
  document.getElementById('projDirInput').value = currentBrowsePath;
  closeModal('dirBrowserModal');
}

function openCmdModal(cmdId = null) {
  editingCmdId = cmdId;
  const proj = getActiveProject();
  const cmd = cmdId ? proj.commands.find((c) => c.id === cmdId) : null;
  document.getElementById('cmdModalTitle').textContent = cmd ? '✏️ แก้ไขคำสั่ง' : '+ เพิ่มปุ่มคำสั่ง';
  document.getElementById('cmdNameInput').value = cmd ? cmd.name : '';
  document.getElementById('cmdExecInput').value = cmd ? cmd.cmd : '';
  document.getElementById('cmdCatInput').value = cmd ? cmd.category : 'web';
  document.getElementById('cmdDelayInput').value = cmd ? (cmd.delaySec || 0) : 0;
  document.getElementById('cmdHealthInput').value = cmd ? (cmd.healthUrl || '') : '';
  document.getElementById('cmdDescInput').value = cmd ? (cmd.desc || '') : '';
  document.getElementById('cmdModal').classList.add('open');
}

async function saveCmdModal() {
  const name = document.getElementById('cmdNameInput').value.trim();
  const cmdStr = document.getElementById('cmdExecInput').value.trim();
  if (!name || !cmdStr) return;

  const proj = getActiveProject();
  const payload = {
    id: editingCmdId || 'cmd-' + Date.now(),
    name,
    cmd: cmdStr,
    category: document.getElementById('cmdCatInput').value,
    delaySec: Number(document.getElementById('cmdDelayInput').value || 0),
    healthUrl: document.getElementById('cmdHealthInput').value.trim(),
    desc: document.getElementById('cmdDescInput').value.trim()
  };

  if (editingCmdId) {
    const idx = proj.commands.findIndex((c) => c.id === editingCmdId);
    if (idx >= 0) proj.commands[idx] = payload;
  } else {
    proj.commands.push(payload);
    if (!selectedCmdId) selectedCmdId = payload.id;
  }

  await saveConfigToServer();
  closeModal('cmdModal');
  renderCommands();
}

async function deleteCommand(cmdId) {
  const proj = getActiveProject();
  proj.commands = proj.commands.filter((c) => c.id !== cmdId);
  await saveConfigToServer();
  renderCommands();
}

async function scanPackageScripts() {
  const proj = getActiveProject();
  const res = await api('/api/project/scan-pkg', 'POST', { rootDir: proj.rootDir });
  const box = document.getElementById('pkgScriptsList');
  if (!res.ok || !res.scripts || Object.keys(res.scripts).length === 0) {
    box.innerHTML = '<div style="color:var(--text-muted);">ไม่พบไฟล์ package.json หรือไม่มี scripts ในโฟลเดอร์นี้</div>';
  } else {
    scannedPkgScripts = res.scripts;
    box.innerHTML = Object.entries(res.scripts)
      .map(
        ([k, v]) =>
          '<label style="display:flex;align-items:flex-start;gap:8px;background:var(--panel-2);padding:9px;border-radius:8px;border:1px solid var(--border);cursor:pointer;">' +
            '<input type="checkbox" class="pkg-chk" value="' + escapeHtml(k) + '" checked style="margin-top:3px;">' +
            '<div><strong>npm run ' + escapeHtml(k) + '</strong><div style="font-size:12px;color:var(--text-muted);">' + escapeHtml(v.desc) + ' (<code>' + escapeHtml(v.raw) + '</code>)</div></div>' +
          '</label>'
      )
      .join('');
  }
  document.getElementById('pkgScanModal').classList.add('open');
}

async function importSelectedPkgScripts() {
  const proj = getActiveProject();
  const checked = Array.from(document.querySelectorAll('.pkg-chk:checked')).map((el) => el.value);
  for (const key of checked) {
    const info = scannedPkgScripts[key];
    if (!info) continue;
    proj.commands.push({
      id: 'cmd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
      name: 'NPM: ' + key,
      cmd: 'npm run ' + key,
      category: info.category || 'other',
      delaySec: 0,
      healthUrl: '',
      desc: info.desc
    });
  }
  await saveConfigToServer();
  closeModal('pkgScanModal');
  renderCommands();
}

// ============================================================================
// Cloudflare Tunnel & Reverse Proxy (/slug)
// ============================================================================
function renderTunnelSection() {
  const urlDisp = document.getElementById('tunnelUrlDisplay');
  const startBtn = document.getElementById('startTunnelBtn');
  const stopBtn = document.getElementById('stopTunnelBtn');
  const copyBtn = document.getElementById('copyTunnelBtn');

  if (appState.tunnelStatus === 'running' && appState.tunnelUrl) {
    urlDisp.innerHTML = '🟢 ออนไลน์: <a href="' + appState.tunnelUrl + '" target="_blank" style="color:var(--accent);font-weight:700;">' + appState.tunnelUrl + '</a>';
    startBtn.style.display = 'none';
    stopBtn.style.display = 'inline-flex';
    copyBtn.style.display = 'inline-flex';
  } else if (appState.tunnelStatus === 'starting') {
    urlDisp.textContent = '🟡 กำลังเชื่อมต่อ Cloudflare Tunnel...';
    startBtn.style.display = 'none';
    stopBtn.style.display = 'inline-flex';
    copyBtn.style.display = 'none';
  } else {
    urlDisp.textContent = '🔴 สถานะ Tunnel: ปิดอยู่';
    startBtn.style.display = 'inline-flex';
    stopBtn.style.display = 'none';
    copyBtn.style.display = 'none';
  }

  const tbody = document.getElementById('routesTableBody');
  const routes = appState.config.tunnelRoutes || [];
  if (routes.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);">ยังไม่มีเส้นทาง /slug กด "+ เพิ่มเส้นทาง /slug" เพื่อแชร์พอร์ตเว็บหรือ API ออกภายนอก</td></tr>';
    return;
  }

  tbody.innerHTML = routes
    .map((r) => {
      const pubUrl = appState.tunnelUrl ? appState.tunnelUrl + '/' + r.slug + '/' : '/' + r.slug + '/';
      return (
        '<tr>' +
          '<td><input type="checkbox" ' + (r.enabled ? 'checked' : '') + ' onchange="toggleRouteEnabled(\'' + r.id + '\', this.checked)"></td>' +
          '<td><strong>' + escapeHtml(r.name || r.slug) + '</strong></td>' +
          '<td><code>/' + escapeHtml(r.slug) + '</code></td>' +
          '<td><code>' + escapeHtml(r.targetUrl) + '</code></td>' +
          '<td>' + (appState.tunnelUrl && r.enabled ? '<a href="' + pubUrl + '" target="_blank" style="color:var(--accent);">' + pubUrl + '</a>' : '<span style="color:var(--text-muted);">' + pubUrl + '</span>') + '</td>' +
          '<td>' +
            '<button style="padding:3px 7px;" onclick="openRouteModal(\'' + r.id + '\')">✏️</button> ' +
            '<button class="danger" style="padding:3px 7px;" onclick="deleteRoute(\'' + r.id + '\')">🗑️</button>' +
          '</td>' +
        '</tr>'
      );
    })
    .join('');
}

async function startTunnel() {
  appState.tunnelStatus = 'starting';
  renderTunnelSection();
  await api('/api/tunnel/start', 'POST');
}

async function stopTunnel() {
  await api('/api/tunnel/stop', 'POST');
}

function copyTunnelUrl() {
  if (appState.tunnelUrl) {
    navigator.clipboard.writeText(appState.tunnelUrl);
  }
}

async function installCloudflaredLinux() {
  await createInteractiveTerm('system');
  await runQuickTermCmd(
    'curl -L --output /tmp/cloudflared.deb "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$(dpkg --print-architecture).deb" && sudo dpkg -i /tmp/cloudflared.deb && rm -f /tmp/cloudflared.deb'
  );
}

function openRouteModal(routeId = null) {
  editingRouteId = routeId;
  const r = routeId ? appState.config.tunnelRoutes.find((x) => x.id === routeId) : null;
  document.getElementById('routeModalTitle').textContent = r ? '✏️ แก้ไขเส้นทาง /slug' : '+ เพิ่มเส้นทาง Tunnel (/slug)';
  document.getElementById('routeNameInput').value = r ? r.name : '';
  document.getElementById('routeSlugInput').value = r ? r.slug : '';
  document.getElementById('routeTargetInput').value = r ? r.targetUrl : '';
  document.getElementById('routeModal').classList.add('open');
}

async function saveRouteModal() {
  const name = document.getElementById('routeNameInput').value.trim();
  const slug = document.getElementById('routeSlugInput').value.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
  const targetUrl = document.getElementById('routeTargetInput').value.trim();
  if (!slug || !targetUrl || slug === 'api') return;

  const dup = appState.config.tunnelRoutes.find((x) => x.slug === slug && x.id !== editingRouteId);
  if (dup) return;

  if (editingRouteId) {
    const r = appState.config.tunnelRoutes.find((x) => x.id === editingRouteId);
    if (r) {
      r.name = name || slug;
      r.slug = slug;
      r.targetUrl = targetUrl;
    }
  } else {
    appState.config.tunnelRoutes.push({
      id: 'rt-' + Date.now(),
      name: name || slug,
      slug,
      targetUrl,
      enabled: true
    });
  }

  await saveConfigToServer();
  closeModal('routeModal');
  renderTunnelSection();
}

async function toggleRouteEnabled(id, enabled) {
  const r = appState.config.tunnelRoutes.find((x) => x.id === id);
  if (r) {
    r.enabled = enabled;
    await saveConfigToServer();
    renderTunnelSection();
  }
}

async function deleteRoute(id) {
  appState.config.tunnelRoutes = appState.config.tunnelRoutes.filter((x) => x.id !== id);
  await saveConfigToServer();
  renderTunnelSection();
}

// ============================================================================
// Settings & Export / Import
// ============================================================================
function openSettingsModal() {
  document.getElementById('setAutoTunnelCheck').checked = appState.config.autoTunnel !== false;
  document.getElementById('setDiscordInput').value = appState.config.discordWebhook || '';
  document.getElementById('setNewWinPassInput').value = '';
  document.getElementById('settingsModal').classList.add('open');
}

async function saveSettingsModal() {
  appState.config.autoTunnel = document.getElementById('setAutoTunnelCheck').checked;
  appState.config.discordWebhook = document.getElementById('setDiscordInput').value.trim();
  const newWinPass = document.getElementById('setNewWinPassInput').value;
  await saveConfigToServer();
  if (appState.isWin && newWinPass && newWinPass.length >= 4) {
    await api('/api/auth/change-win-pass', 'POST', { newPassword: newWinPass });
  }
  closeModal('settingsModal');
}

function exportConfigFile() {
  const blob = new Blob([JSON.stringify(appState.config, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'commands.json';
  a.click();
}

function importConfigFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(reader.result);
      appState.config = { ...appState.config, ...parsed };
      await saveConfigToServer();
      closeModal('settingsModal');
      renderAll();
    } catch (err) {}
  };
  reader.readAsText(file);
}

// ============================================================================
// DevOps Tools Modal (Inspect, Docs, Env, API Tester, Git + Account Login)
// ============================================================================
async function openToolsModal(tab) {
  const proj = getActiveProject();
  const modal = document.getElementById('toolsModal');
  const title = document.getElementById('toolsModalTitle');
  const body = document.getElementById('toolsModalBody');
  modal.classList.add('open');
  body.innerHTML = '<div style="color:var(--text-muted);">กำลังโหลดข้อมูล...</div>';

  if (tab === 'inspect') {
    title.textContent = '📋 รายละเอียดโปรเจกต์ & Tech Stack';
    const res = await api('/api/tools/inspect', 'POST', { rootDir: proj.rootDir });
    body.innerHTML =
      '<div><strong>Tech Stack ที่ตรวจพบ:</strong> ' +
      (res.stack && res.stack.length ? res.stack.map((s) => '<span class="badge ok">' + escapeHtml(s) + '</span>').join(' ') : 'ไม่พบข้อมูลเฉพาะ') +
      '</div>' +
      '<div class="log-box" style="height:260px;">' + escapeHtml((res.files || []).join('\n')) + '</div>';
  } else if (tab === 'docs') {
    title.textContent = '📖 คู่มือเอกสาร (.md)';
    const res = await api('/api/tools/docs', 'POST', { rootDir: proj.rootDir });
    if (!res.docs || res.docs.length === 0) {
      body.innerHTML = '<div style="color:var(--text-muted);">ไม่พบไฟล์ .md ในโฟลเดอร์โปรเจกต์</div>';
    } else {
      body.innerHTML =
        '<select id="mdFileSelect" onchange="renderSelectedMd()">' +
        res.docs.map((d, i) => '<option value="' + i + '">' + escapeHtml(d.name) + '</option>').join('') +
        '</select>' +
        '<div class="log-box" id="mdContentBox" style="height:320px;"></div>';
      window._loadedDocs = res.docs;
      renderSelectedMd();
    }
  } else if (tab === 'env') {
    title.textContent = '🔑 จัดการไฟล์ .env';
    const res = await api('/api/tools/env', 'POST', { rootDir: proj.rootDir, action: 'read' });
    body.innerHTML =
      '<textarea id="envEditorArea" rows="13" style="width:100%;font-family:monospace;">' + escapeHtml(res.content || '') + '</textarea>' +
      '<div style="display:flex;justify-content:flex-end;"><button class="primary" onclick="saveEnvFile()">💾 บันทึกไฟล์ .env</button></div>';
  } else if (tab === 'api') {
    title.textContent = '🚀 ทดสอบ API (Mini API Tester)';
    body.innerHTML =
      '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
        '<select id="apiMethodSel"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select>' +
        '<input type="text" id="apiUrlInput" style="flex:1;min-width:200px;" placeholder="http://localhost:3000/api/health">' +
        '<button class="primary" onclick="sendMiniApiTest()">▶ ส่ง Request</button>' +
      '</div>' +
      '<textarea id="apiBodyInput" rows="4" placeholder=\'JSON Body (เช่น {"hello":"world"})\'>' + '</textarea>' +
      '<div class="log-box" id="apiResponseBox" style="height:240px;">ผลลัพธ์จะแสดงที่นี่...</div>';
  } else if (tab === 'git') {
    title.textContent = '🌿 Git Quick Actions & Account Login';
    const g = appState.config.gitAuth || {};
    const statusRes = await api('/api/tools/git', 'POST', { rootDir: proj.rootDir, action: 'info' });
    body.innerHTML =
      '<div style="background:#0a0f1c;border:1px solid var(--border);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">' +
          '<div style="font-weight:700;color:var(--accent);">🔐 เข้าสู่ระบบบัญชี Git (GitHub / GitLab Login)</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
            '<button class="primary" style="padding:4px 9px;font-size:12px;" onclick="startGitDeviceLogin()">🚀 Login GitHub (Device Code)</button>' +
            '<a href="https://github.com/settings/tokens/new?scopes=repo,workflow&description=DevLauncherPro" target="_blank" style="text-decoration:none;"><button type="button" style="padding:4px 9px;font-size:12px;">🔗 สร้าง Token GitHub</button></a>' +
          '</div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">' +
          '<input type="text" id="gitUserInput" value="' + escapeHtml(g.username || '') + '" placeholder="Git Username">' +
          '<input type="text" id="gitEmailInput" value="' + escapeHtml(g.email || '') + '" placeholder="Git Email">' +
        '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<input type="password" id="gitTokenInput" style="flex:1;min-width:180px;" value="' + escapeHtml(g.token || '') + '" placeholder="Personal Access Token (ghp_... หรือ glpat-...)">' +
          '<button class="primary" onclick="saveGitAccount()">💾 บันทึก & ผูกบัญชี</button>' +
          '<button class="success" onclick="testGitConnection()">🔌 ทดสอบการเชื่อมต่อ</button>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;">' +
        '<button onclick="runGitAction(\'status\')">📊 git status</button>' +
        '<button class="success" onclick="runGitAction(\'pull\')">⬇️ git pull</button>' +
        '<input type="text" id="gitCommitMsg" style="flex:1;min-width:160px;" placeholder="ข้อความ Commit...">' +
        '<button class="primary" onclick="runGitAction(\'push\')">⬆️ Add + Commit + Push</button>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;">' +
        '<input type="text" id="gitCloneUrl" style="flex:1;min-width:180px;" placeholder="https://github.com/user/repo.git (รองรับ Private Repo)">' +
        '<button onclick="runGitAction(\'clone\')">📥 Clone ปกติ</button>' +
        '<button class="primary" onclick="runGitAction(\'clone-shallow\')" title="ดึงเฉพาะ Commit ล่าสุด เร็วกว่ามาก">⚡ Clone ด่วน (ตื้น)</button>' +
        '<button class="danger" onclick="runGitAction(\'clone-fresh\')" title="ลบโฟลเดอร์ปลายทางที่ค้างอยู่แล้ว Clone ใหม่ทั้งหมด">🧹 ลบเดิม & Clone ใหม่</button>' +
      '</div>' +
      '<div class="log-box" id="gitOutputBox" style="height:210px;">' + linkify(statusRes.output || '') + '</div>';
  }
}

function renderSelectedMd() {
  const idx = Number(document.getElementById('mdFileSelect').value || 0);
  const doc = (window._loadedDocs || [])[idx];
  if (doc) document.getElementById('mdContentBox').textContent = doc.content;
}

async function saveEnvFile() {
  const proj = getActiveProject();
  const content = document.getElementById('envEditorArea').value;
  await api('/api/tools/env', 'POST', { rootDir: proj.rootDir, action: 'write', content });
  closeModal('toolsModal');
}

async function sendMiniApiTest() {
  const method = document.getElementById('apiMethodSel').value;
  const url = document.getElementById('apiUrlInput').value.trim();
  const body = document.getElementById('apiBodyInput').value;
  const out = document.getElementById('apiResponseBox');
  if (!url) return;
  out.textContent = 'กำลังส่ง Request...';
  const res = await api('/api/tools/http-test', 'POST', { method, url, body });
  out.textContent = 'Status: ' + res.status + '\n\n' + res.data;
}

async function saveGitAccount() {
  const proj = getActiveProject();
  appState.config.gitAuth = {
    username: document.getElementById('gitUserInput').value.trim(),
    email: document.getElementById('gitEmailInput').value.trim(),
    token: document.getElementById('gitTokenInput').value.trim()
  };
  await saveConfigToServer();
  const res = await api('/api/tools/git', 'POST', { rootDir: proj.rootDir, action: 'config-user' });
  if (res.gitAuth) {
    appState.config.gitAuth = res.gitAuth;
    document.getElementById('gitUserInput').value = res.gitAuth.username || '';
    document.getElementById('gitEmailInput').value = res.gitAuth.email || '';
  }
  document.getElementById('gitOutputBox').innerHTML = linkify(res.output || 'บันทึกและผูกบัญชี Git สำเร็จ');
}

async function startGitDeviceLogin() {
  const proj = getActiveProject();
  const out = document.getElementById('gitOutputBox');
  out.textContent = '⏳ กำลังขอรหัส Login จาก GitHub (Device Flow)...';
  const res = await api('/api/tools/git', 'POST', { rootDir: proj.rootDir, action: 'gh-login' });
  out.innerHTML = linkify(res.output || '');
  if (res.ok && res.pollLogin) {
    const timer = setInterval(async () => {
      const chk = await api('/api/tools/git', 'POST', { rootDir: proj.rootDir, action: 'gh-login-status' });
      if (chk.output) out.innerHTML = linkify(chk.output);
      if (chk.done) {
        clearInterval(timer);
        if (chk.gitAuth) {
          appState.config.gitAuth = chk.gitAuth;
          document.getElementById('gitUserInput').value = chk.gitAuth.username || '';
          document.getElementById('gitEmailInput').value = chk.gitAuth.email || '';
          document.getElementById('gitTokenInput').value = chk.gitAuth.token || '';
        }
      }
    }, 2500);
  }
}

async function testGitConnection() {
  const proj = getActiveProject();
  const out = document.getElementById('gitOutputBox');
  appState.config.gitAuth = {
    username: document.getElementById('gitUserInput').value.trim(),
    email: document.getElementById('gitEmailInput').value.trim(),
    token: document.getElementById('gitTokenInput').value.trim()
  };
  await saveConfigToServer();
  out.textContent = '⏳ กำลังทดสอบการเชื่อมต่อบัญชี Git และ Remote Repository...';
  const res = await api('/api/tools/git', 'POST', {
    rootDir: proj.rootDir,
    action: 'test-conn',
    repoUrl: document.getElementById('gitCloneUrl')?.value || ''
  });
  out.innerHTML = linkify(res.output || '');
}

async function runGitAction(action) {
  const proj = getActiveProject();
  const out = document.getElementById('gitOutputBox');
  out.textContent = action.startsWith('clone')
    ? '⏳ กำลัง Clone โปรเจกต์จาก Git (หากไฟล์ใหญ่จะใช้เวลาสักครู่)...'
    : '⏳ กำลังรันคำสั่ง Git...';
  const res = await api('/api/tools/git', 'POST', {
    rootDir: proj.rootDir,
    action,
    message: document.getElementById('gitCommitMsg')?.value || '',
    repoUrl: document.getElementById('gitCloneUrl')?.value || ''
  });
  out.innerHTML = linkify(res.output || '');
}

// ============================================================================
// Server-Sent Events (SSE) & System Status Polling
// ============================================================================
function connectSSE() {
  const es = new EventSource('/api/events?token=' + encodeURIComponent(termAuthToken));
  es.addEventListener('log', (e) => {
    const d = JSON.parse(e.data);
    cmdLogsMap[d.cmdId] = (cmdLogsMap[d.cmdId] || '') + d.text;
    if (d.cmdId === selectedCmdId || splitView) renderLogs();
  });
  es.addEventListener('log_reset', (e) => {
    const d = JSON.parse(e.data);
    cmdLogsMap[d.cmdId] = d.logs;
    renderLogs();
  });
  es.addEventListener('status', (e) => {
    const d = JSON.parse(e.data);
    cmdStatusMap[d.cmdId] = d.status;
    renderCommands();
  });
  es.addEventListener('term_data', (e) => {
    const d = JSON.parse(e.data);
    if (termSessions[d.termId]) {
      termSessions[d.termId].logs += d.text;
      if (d.termId === activeTermId) renderInteractiveTerm();
    }
  });
  es.addEventListener('term_cwd', (e) => {
    const d = JSON.parse(e.data);
    if (termSessions[d.termId]) {
      termSessions[d.termId].cwd = d.cwd;
      if (d.termId === activeTermId) renderInteractiveTerm();
    }
  });
  es.addEventListener('tunnel', (e) => {
    const d = JSON.parse(e.data);
    appState.tunnelStatus = d.status;
    appState.tunnelUrl = d.url;
    renderTunnelSection();
  });
}

async function pollSystemStatus() {
  const proj = getActiveProject();
  const res = await api('/api/system/status', 'POST', { projectId: proj ? proj.id : '' });
  if (!res || !res.ok) return;
  document.getElementById('sysStatsDisplay').textContent =
    '💻 RAM: ' + res.usedMemGb + ' / ' + res.totalMemGb + ' GB | CPU Load: ' + res.cpuLoad;

  const dbLabels = [
    { name: 'MySQL', port: 3306 },
    { name: 'PostgreSQL', port: 5432 },
    { name: 'MongoDB', port: 27017 },
    { name: 'Redis', port: 6379 },
    { name: 'Docker', port: 2375 }
  ];
  document.getElementById('dbPortsDisplay').innerHTML = dbLabels
    .map((s) => {
      const active = res.ports && res.ports[s.port];
      return '<span class="svc-pill">' + (active ? '🟢' : '⚪') + ' ' + s.name + ' :' + s.port + '</span>';
    })
    .join('');

  if (res.health) {
    Object.assign(cmdHealthMap, res.health);
  }
  if (res.statuses) {
    Object.assign(cmdStatusMap, res.statuses);
  }
  if (res.logs && selectedCmdId && res.logs[selectedCmdId]) {
    cmdLogsMap[selectedCmdId] = res.logs[selectedCmdId];
    renderLogs();
  }
  if (res.termLogs && activeTermId && typeof res.termLogs[activeTermId] === 'string') {
    if (termSessions[activeTermId] && termSessions[activeTermId].logs !== res.termLogs[activeTermId]) {
      termSessions[activeTermId].logs = res.termLogs[activeTermId];
      if (rightMode === 'term') renderInteractiveTerm();
    }
  }
  renderCommands();
}

checkBootAuth();
</script>
</body>
</html>`;

// ============================================================================
// 8. Main HTTP Server & API Router
// ============================================================================
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (!pathname.startsWith('/api/') && pathname !== '/') {
    const segs = pathname.split('/').filter(Boolean);
    if (segs.length > 0) {
      const slug = segs[0].toLowerCase();
      const route = (appConfig.tunnelRoutes || []).find((r) => r.enabled && r.slug === slug);
      if (route) {
        const subPath = '/' + segs.slice(1).join('/') + urlObj.search;
        return handleReverseProxy(req, res, route, subPath);
      }
    }
  }

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML_UI);
  }

  if (req.method === 'GET' && pathname === '/favicon.ico') {
    const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b0f19"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-size="38">⚡</text></svg>';
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    return res.end(svgIcon);
  }

  if (req.method === 'GET' && pathname === '/api/auth/status') {
    return sendJson(res, 200, {
      authenticated: isValidSession(req),
      isWin: IS_WIN,
      osUser: os.userInfo().username,
      winPasswordSet: Boolean(appConfig.terminalSecurity && appConfig.terminalSecurity.winPasswordHash)
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/unlock') {
    const body = await readJsonBody(req);
    const pw = String(body.password || '');
    if (IS_WIN) {
      const sec = appConfig.terminalSecurity || {};
      if (!sec.winPasswordHash) {
        if (pw.length < 4) return sendJson(res, 400, { ok: false, error: 'รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร' });
        const salt = crypto.randomBytes(16).toString('hex');
        appConfig.terminalSecurity = {
          winPasswordSalt: salt,
          winPasswordHash: hashWinPassword(pw, salt)
        };
        saveConfig(appConfig);
        return sendJson(res, 200, { ok: true, token: createSessionToken() });
      }
      const checkHash = hashWinPassword(pw, sec.winPasswordSalt);
      if (checkHash === sec.winPasswordHash) {
        return sendJson(res, 200, { ok: true, token: createSessionToken() });
      }
      return sendJson(res, 403, { ok: false, error: 'รหัสผ่าน Windows ไม่ถูกต้อง' });
    } else {
      const valid = await verifyLinuxPamPassword(pw);
      if (valid) {
        return sendJson(res, 200, { ok: true, token: createSessionToken(pw) });
      }
      return sendJson(res, 403, { ok: false, error: 'รหัสผ่านบัญชี Ubuntu Server ไม่ถูกต้อง' });
    }
  }

  if (!isValidSession(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const tok = req.headers['x-auth-token'];
    if (tok) activeSessions.delete(tok);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/auth/change-win-pass') {
    const body = await readJsonBody(req);
    if (IS_WIN && body.newPassword && body.newPassword.length >= 4) {
      const salt = crypto.randomBytes(16).toString('hex');
      appConfig.terminalSecurity = {
        winPasswordSalt: salt,
        winPasswordHash: hashWinPassword(body.newPassword, salt)
      };
      saveConfig(appConfig);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(':\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    const logs = {};
    const statuses = {};
    for (const [k, v] of runningProcs.entries()) {
      logs[k] = v.logs;
      statuses[k] = v.status;
    }
    return sendJson(res, 200, {
      isWin: IS_WIN,
      config: appConfig,
      logs,
      statuses,
      tunnelStatus,
      tunnelUrl
    });
  }

  if (req.method === 'POST' && pathname === '/api/config') {
    const body = await readJsonBody(req);
    appConfig = { ...appConfig, ...body };
    saveConfig(appConfig);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/cmd/start') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, startCommandProcess(body.projectId, body.cmdId));
  }

  if (req.method === 'POST' && pathname === '/api/cmd/stop') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, stopCommandProcess(body.cmdId));
  }

  if (req.method === 'POST' && pathname === '/api/cmd/stop-all') {
    stopAllProcesses();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/port/kill') {
    const body = await readJsonBody(req);
    const result = await killPortProcess(body.port);
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && pathname === '/api/term/create') {
    const body = await readJsonBody(req);
    const tok = req.headers['x-auth-token'] || '';
    const authInfo = activeSessions.get(tok);
    const session = createInteractiveSession(body.cwd, body.scope || 'system', authInfo ? authInfo.sudoPass : '');
    return sendJson(res, 200, { ok: true, ...session });
  }

  if (req.method === 'POST' && pathname === '/api/term/exec') {
    const body = await readJsonBody(req);
    const tok = req.headers['x-auth-token'] || '';
    return sendJson(res, 200, runInteractiveCommand(body.termId, body.command, tok));
  }

  if (req.method === 'POST' && pathname === '/api/term/stop') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, stopInteractiveProc(body.termId));
  }

  if (req.method === 'POST' && pathname === '/api/tunnel/start') {
    return sendJson(res, 200, startCloudflareTunnel());
  }

  if (req.method === 'POST' && pathname === '/api/tunnel/stop') {
    return sendJson(res, 200, stopCloudflareTunnel());
  }

  if (req.method === 'POST' && pathname === '/api/fs/list') {
    const body = await readJsonBody(req);
    let target = (body.dirPath || '').trim() || os.homedir();
    const quickLinks = [];
    const home = os.homedir();
    quickLinks.push({ name: 'Home', path: home, icon: '🏠' });

    if (IS_WIN) {
      const desktop = path.join(home, 'Desktop');
      const docs = path.join(home, 'Documents');
      if (fs.existsSync(desktop)) quickLinks.push({ name: 'Desktop', path: desktop, icon: '🖥️' });
      if (fs.existsSync(docs)) quickLinks.push({ name: 'Documents', path: docs, icon: '📄' });
      for (let code = 67; code <= 90; code++) {
        const letter = String.fromCharCode(code);
        const drv = `${letter}:\\`;
        try {
          if (fs.existsSync(drv)) {
            quickLinks.push({ name: `Drive (${letter}:)`, path: drv, icon: '💽' });
          }
        } catch (e) {}
      }
    } else {
      quickLinks.push({ name: 'Root (/)', path: '/', icon: '🌐' });
      if (fs.existsSync('/var/www')) quickLinks.push({ name: '/var/www', path: '/var/www', icon: '📂' });
      if (fs.existsSync('/opt')) quickLinks.push({ name: '/opt', path: '/opt', icon: '📂' });
    }

    try {
      target = path.resolve(target);
      const entries = fs.readdirSync(target, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => ({ name: e.name, path: path.join(target, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return sendJson(res, 200, { ok: true, currentPath: target, dirs, quickLinks });
    } catch (e) {
      return sendJson(res, 200, { ok: true, currentPath: home, dirs: [], quickLinks });
    }
  }

  if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
    const body = await readJsonBody(req);
    const parentPath = (body.parentPath || '').trim();
    const folderName = (body.folderName || '').trim().replace(/[<>:"/\\|?*]/g, '');
    if (!parentPath || !folderName) {
      return sendJson(res, 400, { ok: false, error: 'ชื่อโฟลเดอร์ไม่ถูกต้อง' });
    }
    try {
      const newPath = path.join(path.resolve(parentPath), folderName);
      fs.mkdirSync(newPath, { recursive: true });
      return sendJson(res, 200, { ok: true, newPath });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/fs/rename') {
    const body = await readJsonBody(req);
    const oldPath = (body.oldPath || '').trim();
    const newName = (body.newName || '').trim().replace(/[<>:"/\\|?*]/g, '');
    if (!oldPath || !newName) {
      return sendJson(res, 400, { ok: false, error: 'ข้อมูลไม่ถูกต้อง' });
    }
    try {
      const resolvedOld = path.resolve(oldPath);
      const newPath = path.join(path.dirname(resolvedOld), newName);
      fs.renameSync(resolvedOld, newPath);
      return sendJson(res, 200, { ok: true, newPath });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/project/scan-pkg') {
    const body = await readJsonBody(req);
    const pkgPath = path.join(body.rootDir || '', 'package.json');
    if (!fs.existsSync(pkgPath)) return sendJson(res, 200, { ok: false });
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = {};
      for (const [k, v] of Object.entries(pkg.scripts || {})) {
        let desc = 'รันคำสั่ง ' + k;
        let category = 'other';
        if (/dev|start|serve/i.test(k)) {
          desc = 'เริ่มต้นเซิร์ฟเวอร์พัฒนา / รันแอปพลิเคชัน';
          category = /api|server|backend/i.test(v) ? 'api' : 'web';
        } else if (/build/i.test(k)) {
          desc = 'คอมไพล์และสร้างไฟล์สำหรับ Production';
        } else if (/test/i.test(k)) {
          desc = 'รันชุดทดสอบอัตโนมัติ';
        }
        scripts[k] = { raw: v, desc, category };
      }
      return sendJson(res, 200, { ok: true, scripts });
    } catch (e) {
      return sendJson(res, 200, { ok: false });
    }
  }

  if (req.method === 'POST' && pathname === '/api/system/status') {
    const body = await readJsonBody(req);
    const totalMemGb = (os.totalmem() / 1024 / 1024 / 1024).toFixed(1);
    const usedMemGb = ((os.totalmem() - os.freemem()) / 1024 / 1024 / 1024).toFixed(1);
    const cpuLoad = os.loadavg()[0].toFixed(2);

    const checkPorts = [3306, 5432, 27017, 6379, 2375];
    const ports = {};
    await Promise.all(
      checkPorts.map(async (p) => {
        ports[p] = await checkTcpPort(p);
      })
    );

    const health = {};
    const statuses = {};
    const logs = {};
    for (const [k, v] of runningProcs.entries()) {
      statuses[k] = v.status;
      logs[k] = v.logs;
    }

    const termLogs = {};
    for (const [tid, ts] of interactiveTerms.entries()) {
      termLogs[tid] = ts.logs || '';
    }

    const proj = appConfig.projects.find((p) => p.id === body.projectId);
    if (proj) {
      await Promise.all(
        proj.commands.map(async (c) => {
          if (c.healthUrl) health[c.id] = await checkHttpHealth(c.healthUrl);
        })
      );
    }

    return sendJson(res, 200, { ok: true, totalMemGb, usedMemGb, cpuLoad, ports, health, statuses, logs, termLogs });
  }

  if (req.method === 'POST' && pathname === '/api/tools/inspect') {
    const body = await readJsonBody(req);
    const root = body.rootDir || __dirname;
    const stack = [];
    const files = [];
    try {
      const items = fs.readdirSync(root);
      items.slice(0, 80).forEach((f) => files.push(f));
      if (items.includes('Dockerfile')) stack.push('Docker');
      if (items.includes('package.json')) {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        if (deps.next) stack.push('Next.js');
        if (deps.react) stack.push('React');
        if (deps.vue) stack.push('Vue');
        if (deps.express) stack.push('Express');
        if (deps.tailwindcss) stack.push('Tailwind CSS');
        if (deps.prisma || deps['@prisma/client']) stack.push('Prisma');
      }
    } catch (e) {}
    return sendJson(res, 200, { ok: true, stack, files });
  }

  if (req.method === 'POST' && pathname === '/api/tools/docs') {
    const body = await readJsonBody(req);
    const root = body.rootDir || __dirname;
    const docs = [];
    try {
      fs.readdirSync(root)
        .filter((f) => f.toLowerCase().endsWith('.md'))
        .forEach((f) => {
          docs.push({ name: f, content: fs.readFileSync(path.join(root, f), 'utf8') });
        });
    } catch (e) {}
    return sendJson(res, 200, { ok: true, docs });
  }

  if (req.method === 'POST' && pathname === '/api/tools/env') {
    const body = await readJsonBody(req);
    const envPath = path.join(body.rootDir || __dirname, '.env');
    if (body.action === 'write') {
      fs.writeFileSync(envPath, body.content || '', 'utf8');
      return sendJson(res, 200, { ok: true });
    }
    const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    return sendJson(res, 200, { ok: true, content });
  }

  if (req.method === 'POST' && pathname === '/api/tools/http-test') {
    const body = await readJsonBody(req);
    try {
      const u = new URL(body.url);
      const mod = u.protocol === 'https:' ? https : http;
      const payload = body.body || '';
      const headers = {};
      if (payload && body.method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const result = await new Promise((resolve) => {
        const r = mod.request(
          {
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: body.method || 'GET',
            headers,
            timeout: 8000
          },
          (resp) => {
            let txt = '';
            resp.on('data', (c) => (txt += c.toString()));
            resp.on('end', () => resolve({ status: resp.statusCode, data: txt }));
          }
        );
        r.on('error', (err) => resolve({ status: 'ERR', data: err.message }));
        if (payload && body.method !== 'GET') r.write(payload);
        r.end();
      });
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 200, { status: 'ERR', data: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/tools/git') {
    const body = await readJsonBody(req);
    const cwd = body.rootDir || __dirname;
    const gAuth = appConfig.gitAuth || {};
    let cmd = 'git status';

    if (body.action === 'info') {
      cmd = 'git status -s && echo "--- Recent Commits ---" && git log -n 5 --oneline 2>/dev/null || true';
    } else if (body.action === 'gh-login') {
      try {
        execSync('gh --version', { stdio: 'ignore' });
      } catch (e) {
        return sendJson(res, 200, {
          ok: false,
          output: 'ℹ️ เครื่องนี้ยังไม่ได้ติดตั้ง GitHub CLI (gh)\n• คุณสามารถกดปุ่ม "🔗 สร้าง Token GitHub" ด้านบนเพื่อสร้าง Token แล้ววางในช่องด้านล่าง หรือติดตั้ง gh ด้วยคำสั่ง: sudo apt install gh -y'
        });
      }
      global._ghLoginState = { output: '⏳ กำลังเริ่มต้น GitHub Login...\n', done: false, gitAuth: null };
      const ghProc = spawn('gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'], {
        stdio: ['pipe', 'pipe', 'pipe']
      });
      ghProc.stdin.write('\n');
      const onData = (c) => {
        global._ghLoginState.output += c.toString();
      };
      ghProc.stdout.on('data', onData);
      ghProc.stderr.on('data', onData);
      ghProc.on('close', (code) => {
        if (code === 0) {
          try {
            const tok = execSync('gh auth token', { encoding: 'utf8' }).trim();
            const user = execSync('gh api user --jq .login', { encoding: 'utf8' }).trim();
            const email = `${user}@users.noreply.github.com`;
            appConfig.gitAuth = { username: user, email, token: tok };
            saveConfig(appConfig);
            execSync(`git config --global user.name "${user}" && git config --global user.email "${email}" && gh auth setup-git`);
            global._ghLoginState.gitAuth = appConfig.gitAuth;
            global._ghLoginState.output += `\n✅ เข้าสู่ระบบ GitHub สำเร็จ! บัญชี: ${user} (ผูกกับ Git ของทั้งเครื่องเรียบร้อยแล้ว)`;
          } catch (e) {
            global._ghLoginState.output += '\n✅ Login สำเร็จแล้ว';
          }
        } else {
          global._ghLoginState.output += '\n❌ การเข้าสู่ระบบถูกยกเลิกหรือหมดเวลา';
        }
        global._ghLoginState.done = true;
      });
      await new Promise((r) => setTimeout(r, 1200));
      return sendJson(res, 200, { ok: true, pollLogin: true, output: global._ghLoginState.output });
    } else if (body.action === 'gh-login-status') {
      const st = global._ghLoginState || { output: '', done: true, gitAuth: null };
      return sendJson(res, 200, { ok: true, ...st });
    } else if (body.action === 'config-user') {
      let resolvedUser = gAuth.username;
      let resolvedEmail = gAuth.email;
      if (gAuth.token && (!resolvedUser || !resolvedEmail)) {
        try {
          const isGitLab = gAuth.token.startsWith('glpat-');
          const apiUrl = isGitLab ? 'https://gitlab.com/api/v4/user' : 'https://api.github.com/user';
          const info = await new Promise((resolve) => {
            const r = https.get(
              apiUrl,
              { headers: { 'User-Agent': 'DevLauncher-Pro', Authorization: `Bearer ${gAuth.token}` }, timeout: 5000 },
              (resp) => {
                let d = '';
                resp.on('data', (c) => (d += c.toString()));
                resp.on('end', () => resolve(resp.statusCode === 200 ? JSON.parse(d) : null));
              }
            );
            r.on('error', () => resolve(null));
          });
          if (info) {
            resolvedUser = resolvedUser || info.login || info.username || '';
            resolvedEmail = resolvedEmail || info.email || (resolvedUser ? `${resolvedUser}@users.noreply.github.com` : '');
            appConfig.gitAuth = { ...gAuth, username: resolvedUser, email: resolvedEmail };
            saveConfig(appConfig);
          }
        } catch (e) {}
      }

      const cmds = [];
      if (resolvedUser) cmds.push(`git config --global user.name "${resolvedUser.replace(/"/g, '')}"`);
      if (resolvedEmail) cmds.push(`git config --global user.email "${resolvedEmail.replace(/"/g, '')}"`);
      if (gAuth.token) {
        try {
          const credPath = path.join(os.homedir(), '.git-credentials');
          const uName = encodeURIComponent(resolvedUser || 'oauth2');
          const uTok = encodeURIComponent(gAuth.token);
          const host = gAuth.token.startsWith('glpat-') ? 'gitlab.com' : 'github.com';
          const line = `https://${uName}:${uTok}@${host}`;
          let existing = fs.existsSync(credPath) ? fs.readFileSync(credPath, 'utf8') : '';
          const filtered = existing.split('\n').filter((l) => l && !l.includes(`@${host}`));
          filtered.push(line);
          fs.writeFileSync(credPath, filtered.join('\n') + '\n', { mode: 0o600 });
          cmds.push('git config --global credential.helper store');
        } catch (e) {}
      }
      const runStr = cmds.length ? cmds.join(' && ') + ' && echo "✅ บันทึกและผูกบัญชี Git กับทั้งเครื่องเรียบร้อย (พร้อมใช้งาน git push/pull ใน Terminal ทันที)"' : 'echo "✅ บันทึกการตั้งค่าเรียบร้อย"';
      exec(runStr, { cwd }, (err, stdout, stderr) => {
        sendJson(res, 200, {
          ok: !err,
          gitAuth: appConfig.gitAuth,
          output: sanitizeGitOutput((stdout || '') + (stderr || ''), gAuth.token)
        });
      });
      return;
    } else if (body.action === 'pull') {
      let origin = '';
      try {
        origin = execSync('git remote get-url origin', { cwd }).toString().trim();
      } catch (e) {}
      const authUrl = buildAuthenticatedGitUrl(origin, gAuth);
      cmd = authUrl && authUrl !== origin ? `git pull "${authUrl}"` : 'git pull';
    } else if (body.action === 'push') {
      const msg = (body.message || 'update via DevLauncher Pro').replace(/"/g, '\\"');
      let origin = '';
      try {
        origin = execSync('git remote get-url origin', { cwd }).toString().trim();
      } catch (e) {}
      const authUrl = buildAuthenticatedGitUrl(origin, gAuth);
      const pushTarget = authUrl && authUrl !== origin ? `"${authUrl}"` : '';
      cmd = `git add . && (git diff --cached --quiet || git commit -m "${msg}") && git push ${pushTarget}`;
    } else if (body.action === 'clone' || body.action === 'clone-shallow' || body.action === 'clone-fresh') {
      const rawUrl = (body.repoUrl || '').trim();
      if (!rawUrl) {
        return sendJson(res, 200, { ok: false, output: '❌ กรุณากรอก URL ของ Repository ก่อนกด Clone' });
      }
      const authUrl = buildAuthenticatedGitUrl(rawUrl, gAuth);
      if (body.action === 'clone-fresh') {
        const repoName = rawUrl.split('/').pop().replace(/\.git$/i, '').replace(/[^a-zA-Z0-9._-]/g, '');
        if (repoName) {
          const targetDir = path.join(cwd, repoName);
          if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
          }
        }
      }
      const depthFlag = (body.action === 'clone-shallow' || body.action === 'clone-fresh') ? '--depth 1 ' : '';
      cmd = `git clone ${depthFlag}--progress "${authUrl}"`;
    } else if (body.action === 'test-conn') {
      const logs = [];
      let targetUrl = (body.repoUrl || '').trim();
      if (!targetUrl) {
        try {
          targetUrl = execSync('git remote get-url origin', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        } catch (e) {}
      }

      if (gAuth.token) {
        try {
          const isGitLab = targetUrl.includes('gitlab.com') || gAuth.token.startsWith('glpat-');
          const apiUrl = isGitLab ? 'https://gitlab.com/api/v4/user' : 'https://api.github.com/user';
          const apiRes = await new Promise((resolve) => {
            const r = https.get(
              apiUrl,
              {
                headers: {
                  'User-Agent': 'DevLauncher-Pro',
                  Authorization: `Bearer ${gAuth.token}`,
                  Accept: 'application/json'
                },
                timeout: 6000
              },
              (resp) => {
                let d = '';
                resp.on('data', (c) => (d += c.toString()));
                resp.on('end', () => resolve({ status: resp.statusCode, data: d }));
              }
            );
            r.on('error', (e) => resolve({ status: 0, error: e.message }));
            r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'Timeout' }); });
          });

          if (apiRes.status === 200) {
            const u = JSON.parse(apiRes.data);
            logs.push(`✅ ยืนยันตัวตน Token สำเร็จ! บัญชี: ${u.login || u.username || u.name} (${isGitLab ? 'GitLab' : 'GitHub'})`);
          } else {
            logs.push(`❌ ตรวจสอบ Token ไม่ผ่าน (HTTP ${apiRes.status || 'ERR'}): Token อาจหมดอายุหรือไม่ถูกต้อง`);
          }
        } catch (e) {
          logs.push(`⚠️ ไม่สามารถตรวจสอบ Token ผ่าน API ได้: ${e.message}`);
        }
      } else {
        logs.push('ℹ️ ยังไม่ได้กรอก Personal Access Token (จะทดสอบด้วยสิทธิ์ Git ในเครื่องแทน)');
      }

      if (targetUrl) {
        const authUrl = buildAuthenticatedGitUrl(targetUrl, gAuth);
        exec(`git ls-remote "${authUrl}" HEAD`, { cwd, timeout: 10000 }, (err, stdout, stderr) => {
          if (!err) {
            logs.push(`✅ เชื่อมต่อ Repository สำเร็จ! (${targetUrl})\n   HEAD: ${(stdout || '').trim().split(/\s+/)[0] || 'OK'}`);
          } else {
            const errMsg = sanitizeGitOutput((stderr || err.message || '').trim(), gAuth.token);
            logs.push(`❌ เชื่อมต่อ Repository ไม่สำเร็จ (${targetUrl}):\n${errMsg}`);
          }
          sendJson(res, 200, { ok: !err, output: logs.join('\n\n') });
        });
      } else {
        logs.push('ℹ️ โฟลเดอร์นี้ยังไม่ได้ผูก Git Remote (origin) — หากต้องการทดสอบเจาะจง Repo ให้วาง URL ในช่อง Clone แล้วกดทดสอบอีกครั้ง');
        sendJson(res, 200, { ok: true, output: logs.join('\n\n') });
      }
      return;
    }

    exec(cmd, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 180000 }, (err, stdout, stderr) => {
      const combined = sanitizeGitOutput((stdout || '') + (stderr || ''), gAuth.token);
      sendJson(res, 200, { ok: !err, output: combined || (err ? err.message : 'สำเร็จ') });
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

// ============================================================================
// 9. Start Server & Auto-Launch Cloudflare Tunnel
// ============================================================================
server.listen(PORT, '0.0.0.0', () => {
  console.log('================================================================');
  console.log(`⚡ DevLauncher Pro (Web Server Edition) กำลังทำงานที่พอร์ต ${PORT}`);
  console.log(`🌐 Local URL: http://localhost:${PORT}`);
  console.log('================================================================');

  if (appConfig.autoTunnel !== false) {
    console.log('🚀 กำลังเปิด Cloudflare Tunnel อัตโนมัติ...');
    startCloudflareTunnel();
  }
});

process.on('SIGINT', () => {
  stopAllProcesses();
  stopCloudflareTunnel();
  process.exit(0);
});

process.on('SIGTERM', () => {
  stopAllProcesses();
  stopCloudflareTunnel();
  process.exit(0);
});