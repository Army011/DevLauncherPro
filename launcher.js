/**
 * ============================================================================
 * DevLauncher Pro (Web Server Edition) - Zero-Dependency Node.js Core
 * รองรับ: Ubuntu / Debian Server และ Windows (100% Cross-Platform)
 * โมดูลที่ใช้: Built-in Node.js Modules เท่านั้น (http, https, net, fs, path, os, child_process)
 * ============================================================================
 */

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec } = require('child_process');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT, 10) || 9999;
const IS_WIN = process.platform === 'win32';
const CONFIG_PATH = path.join(__dirname, 'commands.json');

// ============================================================================
// 1. STATE & DATA MANAGEMENT (commands.json)
// ============================================================================
const DEFAULT_CONFIG = {
  setupDone: false,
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
      rootDir: process.cwd(),
      commands: [
        {
          id: 'cmd-1',
          name: 'ตรวจสอบเวอร์ชัน Node & ระบบ',
          cmd: 'node -v && npm -v',
          category: 'other',
          delaySec: 0,
          healthUrl: '',
          desc: 'ทดสอบการทำงานของ Node.js และ NPM ในโฟลเดอร์โปรเจกต์'
        }
      ]
    }
  ],
  tunnelRoutes: [
    {
      id: 'route-demo',
      slug: 'app',
      targetUrl: 'http://localhost:3000',
      projectId: 'default-proj',
      enabled: true,
      note: 'ตัวอย่างเส้นทางเว็บแอปพอร์ต 3000'
    }
  ]
};

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
      return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    }
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.autoTunnel === 'undefined') parsed.autoTunnel = true;
    if (!parsed.projects || !Array.isArray(parsed.projects) || parsed.projects.length === 0) {
      parsed.projects = DEFAULT_CONFIG.projects;
    }
    if (!parsed.tunnelRoutes || !Array.isArray(parsed.tunnelRoutes)) {
      parsed.tunnelRoutes = [];
    }
    if (!parsed.gitAuth) {
      parsed.gitAuth = { username: '', email: '', token: '' };
    }
    if (!parsed.terminalSecurity) {
      parsed.terminalSecurity = { winPasswordHash: '', winPasswordSalt: '' };
    }
    return parsed;
  } catch (err) {
    console.error('[Config Error]', err.message);
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

let config = loadConfig();

// Active Child Processes: cmdId -> { proc, status, logs, startTime, manualStop, portConflict, healthStatus }
const runningProcesses = new Map();
// Interactive Shell Sessions: termId -> { id, cwd, activeProc, scope }
const interactiveTerms = new Map();
// Verified Session Tokens (ทั้งหน้าหลักและ System Terminal): token -> { expiresAt, sudoPass }
const verifiedTermTokens = new Map();
// SSE Clients for real-time updates
const sseClients = new Set();

// Cloudflare Tunnel State
let tunnelState = {
  running: false,
  url: '',
  provider: '',
  logs: []
};
let tunnelProc = null;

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

// ============================================================================
// 2. CROSS-PLATFORM PROCESS & SYSTEM UTILITIES
// ============================================================================
function killProcessTree(proc, callback) {
  if (!proc || !proc.pid) {
    if (callback) callback();
    return;
  }
  if (IS_WIN) {
    exec(`taskkill /pid ${proc.pid} /f /t`, () => {
      if (callback) callback();
    });
  } else {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch (e) {
      try {
        proc.kill('SIGTERM');
      } catch (e2) {}
    }
    setTimeout(() => {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch (e) {}
      if (callback) callback();
    }, 800);
  }
}

function killPortProcess(portNumber) {
  return new Promise((resolve) => {
    const p = parseInt(portNumber, 10);
    if (!p || p < 1 || p > 65535) return resolve({ ok: false, message: 'เลขพอร์ตไม่ถูกต้อง' });

    if (IS_WIN) {
      exec(`netstat -ano | findstr :${p}`, (err, stdout) => {
        if (err || !stdout) return resolve({ ok: true, message: `ไม่พบโปรเซสที่ใช้พอร์ต ${p}` });
        const pids = new Set();
        stdout.split('\n').forEach((line) => {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5 && parts[1].endsWith(`:${p}`)) {
            const pid = parts[parts.length - 1];
            if (pid && pid !== '0' && pid !== String(process.pid)) pids.add(pid);
          }
        });
        if (pids.size === 0) return resolve({ ok: true, message: `ไม่พบโปรเซสที่ค้างบนพอร์ต ${p}` });
        const cmds = Array.from(pids).map((pid) => `taskkill /F /PID ${pid}`).join(' & ');
        exec(cmds, () => resolve({ ok: true, message: `เคลียร์พอร์ต ${p} สำเร็จ (PID: ${Array.from(pids).join(', ')})` }));
      });
    } else {
      exec(`fuser -k ${p}/tcp || lsof -ti:${p} | xargs -r kill -9`, () => {
        resolve({ ok: true, message: `เคลียร์พอร์ต ${p} บน Linux เรียบร้อยแล้ว` });
      });
    }
  });
}

function checkPortOpen(port, host = '127.0.0.1', timeout = 400) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    socket.setTimeout(timeout);
    socket.on('connect', () => {
      done = true;
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      if (!done) { done = true; socket.destroy(); resolve(false); }
    });
    socket.on('error', () => {
      if (!done) { done = true; socket.destroy(); resolve(false); }
    });
    socket.connect(port, host);
  });
}

function checkHttpHealth(urlStr) {
  return new Promise((resolve) => {
    if (!urlStr || !urlStr.startsWith('http')) return resolve(null);
    try {
      const parsed = new URL(urlStr);
      const lib = parsed.protocol === 'https:' ? https : http;
      const req = lib.get(urlStr, { timeout: 2500 }, (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 400 ? res.statusCode : false);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    } catch (e) {
      resolve(false);
    }
  });
}

function sendDiscordWebhook(embed) {
  const webhookUrl = (config.discordWebhook || '').trim();
  if (!webhookUrl || !webhookUrl.startsWith('http')) return;
  try {
    const parsed = new URL(webhookUrl);
    const body = JSON.stringify({
      username: 'DevLauncher Pro',
      embeds: [embed]
    });
    const req = https.request({
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => res.resume());
    req.on('error', () => {});
    req.write(body);
    req.end();
  } catch (e) {}
}

// ============================================================================
// 3. COMMAND EXECUTION ENGINE
// ============================================================================
function startCommand(projectId, cmdId) {
  const proj = config.projects.find((p) => p.id === projectId);
  if (!proj) return { ok: false, error: 'ไม่พบโปรเจกต์' };
  const cmdObj = proj.commands.find((c) => c.id === cmdId);
  if (!cmdObj) return { ok: false, error: 'ไม่พบคำสั่ง' };

  const existing = runningProcesses.get(cmdId);
  if (existing && existing.status === 'running') {
    return { ok: true, message: 'คำสั่งกำลังทำงานอยู่แล้ว' };
  }

  const cwd = fs.existsSync(proj.rootDir) ? proj.rootDir : process.cwd();
  const state = {
    cmdId,
    projectId,
    status: 'running',
    logs: [`[${new Date().toLocaleTimeString()}] 🚀 เริ่มรันคำสั่ง: ${cmdObj.cmd}\n[CWD] ${cwd}\n`],
    startTime: Date.now(),
    manualStop: false,
    portConflict: null,
    healthStatus: null,
    proc: null
  };
  runningProcesses.set(cmdId, state);
  broadcastSSE('cmd-status', { cmdId, status: 'running', portConflict: null });

  const spawnOpts = {
    cwd,
    shell: true,
    env: { ...process.env, FORCE_COLOR: '0' }
  };
  if (!IS_WIN) spawnOpts.detached = true;

  const child = spawn(cmdObj.cmd, [], spawnOpts);
  state.proc = child;

  const handleOutput = (chunk, isErr = false) => {
    const text = chunk.toString('utf8');
    state.logs.push(text);
    if (state.logs.length > 600) state.logs.splice(0, state.logs.length - 600);

    // ตรวจจับ EADDRINUSE อัตโนมัติ
    if (text.includes('EADDRINUSE') || /address already in use/i.test(text)) {
      const m = text.match(/(?:0\.0\.0\.0|127\.0\.0\.1|localhost|:::|:)(\d{2,5})/);
      const detectedPort = m ? parseInt(m[1], 10) : null;
      state.portConflict = detectedPort || 'unknown';
      broadcastSSE('cmd-status', { cmdId, status: state.status, portConflict: state.portConflict });
    }

    broadcastSSE('cmd-log', { cmdId, text, isErr });
  };

  child.stdout.on('data', (d) => handleOutput(d, false));
  child.stderr.on('data', (d) => handleOutput(d, true));

  child.on('close', (code) => {
    state.status = 'stopped';
    state.proc = null;
    const endMsg = `\n[${new Date().toLocaleTimeString()}] ⏹ โปรเซสสิ้นสุดการทำงาน (Exit Code: ${code})\n`;
    state.logs.push(endMsg);
    broadcastSSE('cmd-log', { cmdId, text: endMsg, isErr: code !== 0 });
    broadcastSSE('cmd-status', { cmdId, status: 'stopped', exitCode: code, portConflict: state.portConflict });

    // Crash Alert ไปยัง Discord Webhook หากไม่ได้กดหยุดเองและ Exit Code !== 0
    if (!state.manualStop && code !== 0 && code !== null) {
      const lastLines = state.logs.join('').split('\n').filter(Boolean).slice(-8).join('\n');
      sendDiscordWebhook({
        title: `🚨 แจ้งเตือนโปรเซสหยุดทำงานกะทันหัน (Crash Alert)`,
        color: 15548997,
        fields: [
          { name: 'โปรเจกต์', value: proj.name, inline: true },
          { name: 'คำสั่ง', value: cmdObj.name, inline: true },
          { name: 'Exit Code', value: String(code), inline: true },
          { name: 'Log ล่าสุด', value: '```' + lastLines.slice(0, 950) + '```' }
        ],
        timestamp: new Date().toISOString()
      });
    }
  });

  return { ok: true };
}

function stopCommand(cmdId) {
  const state = runningProcesses.get(cmdId);
  if (!state || !state.proc) return { ok: true };
  state.manualStop = true;
  state.logs.push(`\n[${new Date().toLocaleTimeString()}] 🛑 กำลังหยุดการทำงานตามคำสั่งผู้ใช้...\n`);
  broadcastSSE('cmd-log', { cmdId, text: `\n[${new Date().toLocaleTimeString()}] 🛑 กำลังหยุดการทำงาน...\n` });
  killProcessTree(state.proc);
  return { ok: true };
}

function stopAllCommands() {
  for (const [cmdId, state] of runningProcesses.entries()) {
    if (state.status === 'running' && state.proc) {
      stopCommand(cmdId);
    }
  }
}

// Health check loop ทุก 5 วินาที
setInterval(async () => {
  for (const proj of config.projects) {
    for (const cmd of proj.commands) {
      const st = runningProcesses.get(cmd.id);
      if (st && st.status === 'running' && cmd.healthUrl) {
        const resCode = await checkHttpHealth(cmd.healthUrl);
        if (st.healthStatus !== resCode) {
          st.healthStatus = resCode;
          broadcastSSE('cmd-health', { cmdId: cmd.id, healthStatus: resCode });
        }
      } else if (st && st.healthStatus !== null) {
        st.healthStatus = null;
        broadcastSSE('cmd-health', { cmdId: cmd.id, healthStatus: null });
      }
    }
  }
}, 5000);

// ============================================================================
// 4. CLOUDFLARE TUNNEL & DISCORD NOTIFICATION
// ============================================================================
function startTunnel() {
  if (tunnelState.running) return { ok: true, url: tunnelState.url };
  tunnelState.running = true;
  tunnelState.url = '';
  tunnelState.logs = ['กำลังเริ่มต้น Cloudflare Tunnel ไปที่พอร์ต ' + PORT + '...\n'];
  broadcastSSE('tunnel-status', tunnelState);

  const launchCloudflared = () => {
    tunnelState.provider = 'cloudflared';
    const proc = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${PORT}`], {
      shell: IS_WIN
    });
    tunnelProc = proc;

    const onData = (chunk) => {
      const str = chunk.toString('utf8');
      tunnelState.logs.push(str);
      if (tunnelState.logs.length > 100) tunnelState.logs.shift();
      broadcastSSE('tunnel-log', { text: str });

      const match = str.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (match && !tunnelState.url) {
        tunnelState.url = match[0];
        console.log(`🌐 Cloudflare Tunnel ออนไลน์แล้ว: ${tunnelState.url}`);
        broadcastSSE('tunnel-status', tunnelState);
        notifyTunnelDiscord();
      }
    };

    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', () => {
      tunnelState.logs.push('ไม่พบ cloudflared ในเครื่อง กำลังสลับไปใช้ npx localtunnel...\n');
      launchLocaltunnel();
    });
    proc.on('close', () => {
      if (tunnelProc === proc) {
        tunnelState.running = false;
        tunnelState.url = '';
        tunnelProc = null;
        broadcastSSE('tunnel-status', tunnelState);
      }
    });
  };

  const launchLocaltunnel = () => {
    tunnelState.provider = 'localtunnel';
    const proc = spawn(IS_WIN ? 'npx.cmd' : 'npx', ['--yes', 'localtunnel', '--port', String(PORT)], {
      shell: IS_WIN
    });
    tunnelProc = proc;
    proc.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      tunnelState.logs.push(str);
      broadcastSSE('tunnel-log', { text: str });
      const match = str.match(/https:\/\/[a-zA-Z0-9-]+\.loca\.lt/);
      if (match && !tunnelState.url) {
        tunnelState.url = match[0];
        console.log(`🌐 Localtunnel ออนไลน์แล้ว: ${tunnelState.url}`);
        broadcastSSE('tunnel-status', tunnelState);
        notifyTunnelDiscord();
      }
    });
    proc.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      tunnelState.logs.push(str);
      broadcastSSE('tunnel-log', { text: str });
    });
    proc.on('close', () => {
      tunnelState.running = false;
      tunnelState.url = '';
      tunnelProc = null;
      broadcastSSE('tunnel-status', tunnelState);
    });
  };

  launchCloudflared();
  return { ok: true };
}

function stopTunnel() {
  if (tunnelProc) {
    killProcessTree(tunnelProc);
    tunnelProc = null;
  }
  tunnelState.running = false;
  tunnelState.url = '';
  broadcastSSE('tunnel-status', tunnelState);
  return { ok: true };
}

function notifyTunnelDiscord() {
  if (!tunnelState.url) return;
  const activeRoutes = (config.tunnelRoutes || []).filter((r) => r.enabled);
  const routeLines = activeRoutes.length
    ? activeRoutes.map((r) => `• **/${r.slug}/** → ${tunnelState.url}/${r.slug}/ \`(${r.targetUrl})\``).join('\n')
    : '_ยังไม่มีเส้นทาง /slug ที่เปิดใช้งาน_';

  sendDiscordWebhook({
    title: '🌐 DevLauncher Pro Online (Auto Cloudflare Tunnel)',
    color: 3718648,
    fields: [
      { name: '🖥️ หน้าควบคุมหลัก (Dashboard)', value: tunnelState.url, inline: false },
      { name: '🛡️ ระบบความปลอดภัย', value: IS_WIN ? 'ล็อกด้วยรหัสผ่าน Windows Security Lock' : `ล็อกด้วยรหัสผ่านบัญชีเซิร์ฟเวอร์ (${os.userInfo().username}@${os.hostname()})`, inline: false },
      { name: '🔀 เส้นทางบริการ (/slug)', value: routeLines, inline: false }
    ],
    timestamp: new Date().toISOString()
  });
}

// ============================================================================
// 5. REVERSE PROXY FOR /<slug> ROUTES
// ============================================================================
function handleSlugProxy(req, res, route, subPath) {
  try {
    const target = new URL(route.targetUrl);
    const proxyPath = (subPath || '/') + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
    const headers = { ...req.headers, host: target.host };
    delete headers['accept-encoding']; // ป้องกัน gzip เพื่อให้แทรก <base href> ได้อย่างปลอดภัย

    const proxyReq = (target.protocol === 'https:' ? https : http).request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: proxyPath,
        method: req.method,
        headers
      },
      (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        if (resHeaders.location && resHeaders.location.startsWith('/')) {
          resHeaders.location = `/${route.slug}${resHeaders.location}`;
        }
        const contentType = resHeaders['content-type'] || '';
        if (contentType.includes('text/html')) {
          delete resHeaders['content-length'];
          res.writeHead(proxyRes.statusCode || 200, resHeaders);
          let htmlChunks = [];
          proxyRes.on('data', (c) => htmlChunks.push(c));
          proxyRes.on('end', () => {
            let html = Buffer.concat(htmlChunks).toString('utf8');
            const baseTag = `<base href="/${route.slug}/">`;
            if (/<head[^>]*>/i.test(html)) {
              html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${baseTag}`);
            } else {
              html = baseTag + html;
            }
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
      res.end(`<div style="font-family:sans-serif;background:#0b0f19;color:#f8fafc;padding:40px;text-align:center;">
        <h2>⚠️ ไม่สามารถเชื่อมต่อบริการปลายทาง (/${route.slug})</h2>
        <p style="color:#94a3b8;">ปลายทาง: <code>${route.targetUrl}</code> ยังไม่เปิดทำงาน หรือปฏิเสธการเชื่อมต่อ</p>
        <p style="color:#f87171;font-size:13px;">${err.message}</p>
      </div>`);
    });

    req.pipe(proxyReq);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Proxy Configuration Error: ' + e.message);
  }
}

// ============================================================================
// 6. HELPER FUNCTIONS FOR API ENDPOINTS
// ============================================================================
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 5 * 1024 * 1024) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password), String(salt), 100000, 64, 'sha512').toString('hex');
}

function verifyUbuntuSystemPassword(username, password) {
  return new Promise((resolve) => {
    const safeUser = String(username || os.userInfo().username).replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeUser || !password) return resolve({ ok: false, error: 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน Ubuntu Server' });
    const pyScript = [
      'import pty, os, sys, time',
      'user = sys.argv[1]',
      'pw = os.environ.get("TEST_PAM_PW", "")',
      'pid, fd = pty.fork()',
      'if pid == 0:',
      '    os.execvp("su", ["su", "-c", "true", user])',
      'else:',
      '    buf = b""',
      '    sent = False',
      '    for _ in range(40):',
      '        try:',
      '            chunk = os.read(fd, 1024)',
      '            if not chunk: break',
      '            buf += chunk',
      '            if b"Password:" in buf or b"password:" in buf:',
      '                if not sent:',
      '                    os.write(fd, (pw + "\\n").encode())',
      '                    sent = True',
      '        except OSError:',
      '            break',
      '        time.sleep(0.05)',
      '    _, status = os.waitpid(pid, 0)',
      '    sys.exit(0 if os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0 else 1)'
    ].join('\n');

    const child = spawn('python3', ['-c', pyScript, safeUser], {
      env: { ...process.env, TEST_PAM_PW: password, LC_ALL: 'C' }
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) {}
      resolve({ ok: false, error: 'หมดเวลาการตรวจสอบรหัสผ่านเซิร์ฟเวอร์' });
    }, 6000);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true, username: safeUser });
      else resolve({ ok: false, error: 'รหัสผ่านบัญชี Ubuntu Server ไม่ถูกต้อง' });
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, error: 'ไม่พบ python3 สำหรับตรวจสอบสิทธิ์ PAM บนเซิร์ฟเวอร์' });
    });
  });
}

function isTermAuthorized(req) {
  let token = req.headers['x-term-token'] || '';
  if (!token) {
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/devlauncher_auth=([^;]+)/);
    if (match) token = decodeURIComponent(match[1]);
  }
  if (!token) return null;
  const session = verifiedTermTokens.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    verifiedTermTokens.delete(token);
    return null;
  }
  return session;
}

function translateNpmScriptDesc(name, scriptCmd) {
  const n = name.toLowerCase();
  if (n === 'dev' || n === 'develop') return 'รันเซิร์ฟเวอร์โหมดพัฒนา (Development)';
  if (n === 'start') return 'เริ่มต้นรันแอปพลิเคชัน (Production / Start)';
  if (n === 'build') return 'คอมไพล์และสร้างไฟล์สำหรับใช้งานจริง (Build)';
  if (n === 'test') return 'รันชุดคำสั่งทดสอบระบบ (Test)';
  if (n === 'lint') return 'ตรวจสอบความถูกต้องของโค้ด (Linter)';
  return `รันสคริปต์: ${scriptCmd}`;
}

function checkFullAppAuth(req) {
  return Boolean(isTermAuthorized(req));
}

// ============================================================================
// 7. MAIN HTTP SERVER & API ROUTER
// ============================================================================
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // 1) Reverse Proxy สำหรับเส้นทาง /<slug>
  const firstSegment = pathname.split('/').filter(Boolean)[0];
  if (firstSegment && firstSegment !== 'api') {
    const matchedRoute = (config.tunnelRoutes || []).find(
      (r) => r.enabled && r.slug.toLowerCase() === firstSegment.toLowerCase()
    );
    if (matchedRoute) {
      const subPath = pathname.slice(firstSegment.length + 1) || '/';
      return handleSlugProxy(req, res, matchedRoute, subPath);
    }
  }

  // 2) Security Lock Endpoints (อนุญาตให้เข้าถึงได้ก่อนปลดล็อกหน้าแรก)
  if (pathname === '/api/term/security/status' && req.method === 'GET') {
    const authSess = isTermAuthorized(req);
    return sendJson(res, 200, {
      isWin: IS_WIN,
      systemUser: os.userInfo().username,
      hostname: os.hostname(),
      hasWinPassword: Boolean(config.terminalSecurity && config.terminalSecurity.winPasswordHash),
      unlocked: Boolean(authSess)
    });
  }

  if (pathname === '/api/term/security/setup-win' && req.method === 'POST') {
    if (!IS_WIN) return sendJson(res, 400, { ok: false, error: 'ใช้สำหรับ Windows เท่านั้น' });
    const { newPassword, oldPassword } = await parseJsonBody(req);
    if (!newPassword || newPassword.length < 4) {
      return sendJson(res, 400, { ok: false, error: 'กรุณาตั้งรหัสผ่านอย่างน้อย 4 ตัวอักษร' });
    }
    const existingHash = config.terminalSecurity && config.terminalSecurity.winPasswordHash;
    if (existingHash) {
      const checkOld = hashPassword(oldPassword || '', config.terminalSecurity.winPasswordSalt);
      if (checkOld !== existingHash) {
        return sendJson(res, 401, { ok: false, error: 'รหัสผ่านเดิมไม่ถูกต้อง' });
      }
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(newPassword, salt);
    config.terminalSecurity = { winPasswordHash: hash, winPasswordSalt: salt };
    saveConfig(config);

    const token = crypto.randomBytes(24).toString('hex');
    verifiedTermTokens.set(token, { expiresAt: Date.now() + 8 * 3600 * 1000, sudoPass: '' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `devlauncher_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`
    });
    return res.end(JSON.stringify({ ok: true, token }));
  }

  if (pathname === '/api/term/security/unlock' && req.method === 'POST') {
    const { username, password } = await parseJsonBody(req);

    if (IS_WIN) {
      const sec = config.terminalSecurity || {};
      if (!sec.winPasswordHash) {
        return sendJson(res, 400, { ok: false, error: 'ยังไม่ได้ตั้งรหัสผ่านสำหรับ Windows' });
      }
      const hashed = hashPassword(password || '', sec.winPasswordSalt);
      if (hashed !== sec.winPasswordHash) {
        return sendJson(res, 401, { ok: false, error: 'รหัสผ่านไม่ถูกต้อง' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      verifiedTermTokens.set(token, { expiresAt: Date.now() + 8 * 3600 * 1000, sudoPass: '' });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `devlauncher_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`
      });
      return res.end(JSON.stringify({ ok: true, token }));
    } else {
      const verifyRes = await verifyUbuntuSystemPassword(username, password);
      if (!verifyRes.ok) {
        return sendJson(res, 401, { ok: false, error: verifyRes.error });
      }
      const token = crypto.randomBytes(24).toString('hex');
      verifiedTermTokens.set(token, { expiresAt: Date.now() + 8 * 3600 * 1000, sudoPass: password });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `devlauncher_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`
      });
      return res.end(JSON.stringify({ ok: true, token, username: verifyRes.username }));
    }
  }

  if (pathname === '/api/term/security/lock' && req.method === 'POST') {
    const token = req.headers['x-term-token'] || '';
    if (token) verifiedTermTokens.delete(token);
    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/devlauncher_auth=([^;]+)/);
    if (match) verifiedTermTokens.delete(decodeURIComponent(match[1]));
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'devlauncher_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  // บังคับยืนยัน Security Lock สำหรับ API อื่นๆ ทั้งหมดตั้งแต่หน้าแรก
  if (pathname.startsWith('/api/') && !checkFullAppAuth(req)) {
    return sendJson(res, 401, { ok: false, error: 'APP_LOCKED' });
  }

  // 3) Server-Sent Events (SSE) Stream
  if (pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write('event: ping\ndata: "connected"\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // 4) Initial State & Config
  if (pathname === '/api/state' && req.method === 'GET') {
    const procSummary = {};
    for (const [id, st] of runningProcesses.entries()) {
      procSummary[id] = {
        status: st.status,
        logs: st.logs.join(''),
        portConflict: st.portConflict,
        healthStatus: st.healthStatus
      };
    }
    return sendJson(res, 200, {
      config: {
        ...config,
        terminalSecurity: {
          hasWinPassword: Boolean(config.terminalSecurity && config.terminalSecurity.winPasswordHash)
        }
      },
      platform: process.platform,
      isWin: IS_WIN,
      systemUser: os.userInfo().username,
      hostname: os.hostname(),
      port: PORT,
      processes: procSummary,
      tunnel: tunnelState
    });
  }

  if (pathname === '/api/config' && req.method === 'POST') {
    const body = await parseJsonBody(req);
    config = { ...config, ...body };
    saveConfig(config);
    return sendJson(res, 200, { ok: true, config });
  }

  // 5) Command Runner Controls
  if (pathname === '/api/cmd/start' && req.method === 'POST') {
    const { projectId, cmdId } = await parseJsonBody(req);
    return sendJson(res, 200, startCommand(projectId, cmdId));
  }

  if (pathname === '/api/cmd/stop' && req.method === 'POST') {
    const { cmdId } = await parseJsonBody(req);
    return sendJson(res, 200, stopCommand(cmdId));
  }

  if (pathname === '/api/cmd/stop-all' && req.method === 'POST') {
    stopAllCommands();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/port/kill' && req.method === 'POST') {
    const { port } = await parseJsonBody(req);
    const result = await killPortProcess(port);
    return sendJson(res, 200, result);
  }

  // 6) Web Directory Browser Modal API
  if (pathname === '/api/fs/browse' && req.method === 'GET') {
    let targetDir = parsedUrl.searchParams.get('path') || os.homedir();
    try {
      if (targetDir === '__DRIVES__' && IS_WIN) {
        exec('wmic logicaldisk get name', (err, stdout) => {
          const drives = (stdout || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => /^[A-Z]:$/i.test(s))
            .map((d) => ({ name: d + '\\', path: d + '\\' }));
          return sendJson(res, 200, { current: 'คอมพิวเตอร์ (Drives)', parent: '__DRIVES__', dirs: drives });
        });
        return;
      }
      const resolved = path.resolve(targetDir);
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      const dirs = entries
        .filter((e) => {
          try {
            if (e.name.startsWith('.')) return false;
            if (e.isDirectory()) return true;
            if (e.isSymbolicLink()) return fs.statSync(path.join(resolved, e.name)).isDirectory();
            return false;
          } catch (err) {
            return false;
          }
        })
        .map((e) => ({ name: e.name, path: path.join(resolved, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parentDir = path.dirname(resolved);
      const parent = parentDir === resolved ? (IS_WIN ? '__DRIVES__' : '/') : parentDir;
      return sendJson(res, 200, { current: resolved, parent, home: os.homedir(), dirs });
    } catch (e) {
      return sendJson(res, 200, {
        current: targetDir,
        parent: path.dirname(targetDir),
        home: os.homedir(),
        dirs: [],
        warning: 'ไม่สามารถอ่านโฟลเดอร์ย่อยได้ (' + e.message + ')'
      });
    }
  }

  // 7) Auto Scan package.json Scripts
  if (pathname === '/api/project/scan-scripts' && req.method === 'GET') {
    const dir = parsedUrl.searchParams.get('dir') || '';
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      return sendJson(res, 200, { found: false, scripts: [] });
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = Object.entries(pkg.scripts || {}).map(([name, scriptCmd]) => ({
        name,
        cmd: `npm run ${name}`,
        rawScript: scriptCmd,
        desc: translateNpmScriptDesc(name, scriptCmd),
        category: /dev|start|web|next|vite/.test(name) ? 'web' : /api|server/.test(name) ? 'api' : 'other'
      }));
      return sendJson(res, 200, { found: true, projectName: pkg.name || path.basename(dir), scripts });
    } catch (e) {
      return sendJson(res, 200, { found: false, scripts: [] });
    }
  }

  // 8) Project Inspector (Tech Stack & Structure)
  if (pathname === '/api/project/inspect' && req.method === 'GET') {
    const dir = parsedUrl.searchParams.get('dir') || process.cwd();
    const stack = [];
    let files = [];
    try {
      files = fs.readdirSync(dir);
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        if (deps.next) stack.push('Next.js');
        if (deps.react) stack.push('React');
        if (deps.vue) stack.push('Vue.js');
        if (deps.express) stack.push('Express');
        if (deps.tailwindcss) stack.push('Tailwind CSS');
        if (deps.prisma || deps['@prisma/client']) stack.push('Prisma ORM');
        if (deps.typescript) stack.push('TypeScript');
      }
      if (files.includes('Dockerfile') || files.includes('docker-compose.yml')) stack.push('Docker');
      if (files.includes('requirements.txt') || files.includes('pyproject.toml')) stack.push('Python');
    } catch (e) {}
    return sendJson(res, 200, { stack, files: files.slice(0, 60) });
  }

  // 9) Markdown Docs Reader
  if (pathname === '/api/project/docs' && req.method === 'GET') {
    const dir = parsedUrl.searchParams.get('dir') || process.cwd();
    const file = parsedUrl.searchParams.get('file');
    try {
      if (!file) {
        const mdFiles = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md'));
        return sendJson(res, 200, { files: mdFiles });
      }
      const safePath = path.join(dir, path.basename(file));
      const content = fs.existsSync(safePath) ? fs.readFileSync(safePath, 'utf8') : 'ไม่พบไฟล์';
      return sendJson(res, 200, { content });
    } catch (e) {
      return sendJson(res, 200, { files: [], content: e.message });
    }
  }

  // 10) .env Editor
  if (pathname === '/api/project/env') {
    const dir = parsedUrl.searchParams.get('dir') || process.cwd();
    const envPath = path.join(dir, '.env');
    if (req.method === 'GET') {
      const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      return sendJson(res, 200, { exists: fs.existsSync(envPath), content });
    }
    if (req.method === 'POST') {
      const { content } = await parseJsonBody(req);
      fs.writeFileSync(envPath, content || '', 'utf8');
      return sendJson(res, 200, { ok: true });
    }
  }

  // 11) Git Quick Actions & Account Authentication
  if (pathname === '/api/project/git' && req.method === 'POST') {
    const { dir, action, message, repoUrl, branchName, remoteUrl } = await parseJsonBody(req);
    const cwd = fs.existsSync(dir) ? dir : process.cwd();
    const { username, email, token } = config.gitAuth || {};

    const injectAuthUrl = (rawUrl) => {
      if (!token || !rawUrl || !rawUrl.startsWith('https://')) return rawUrl;
      try {
        const u = new URL(rawUrl);
        u.username = username ? encodeURIComponent(username) : 'oauth2';
        u.password = encodeURIComponent(token);
        return u.toString();
      } catch (e) {
        return rawUrl;
      }
    };

    const maskToken = (str) => {
      if (!token || !str) return str;
      return str.split(token).join('***TOKEN***').split(encodeURIComponent(token)).join('***TOKEN***');
    };

    const runGit = (cmdStr, workDir = cwd) => {
      return new Promise((resolve) => {
        exec(cmdStr, { cwd: workDir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
          resolve({
            ok: !err,
            output: maskToken((stdout || '') + (stderr || ''))
          });
        });
      });
    };

    if (action === 'info') {
      const [statusRes, branchRes, remoteRes, logRes] = await Promise.all([
        runGit('git status -s'),
        runGit('git branch --show-current'),
        runGit('git remote get-url origin'),
        runGit('git log -n 8 --oneline')
      ]);
      return sendJson(res, 200, {
        ok: true,
        isGitRepo: branchRes.ok || remoteRes.ok || statusRes.ok,
        branch: branchRes.ok ? branchRes.output.trim() : '',
        remote: remoteRes.ok ? remoteRes.output.trim() : '',
        status: statusRes.output,
        logs: logRes.ok ? logRes.output : ''
      });
    }

    if (action === 'set-identity') {
      const cmds = [];
      if (username) cmds.push(`git config user.name "${username.replace(/"/g, '\\"')}"`);
      if (email) cmds.push(`git config user.email "${email.replace(/"/g, '\\"')}"`);
      if (cmds.length === 0) return sendJson(res, 200, { ok: true, output: 'บันทึกข้อมูลบัญชีในระบบแล้ว' });
      const r = await runGit(cmds.join(' && '));
      return sendJson(res, 200, { ok: r.ok, output: r.output || 'ตั้งค่า Git user.name / user.email ในโปรเจกต์เรียบร้อยแล้ว' });
    }

    if (action === 'set-remote') {
      const cleanUrl = (remoteUrl || '').trim();
      if (!cleanUrl) return sendJson(res, 200, { ok: false, output: 'กรุณาระบุ Remote URL' });
      const checkOrigin = await runGit('git remote get-url origin');
      const cmd = checkOrigin.ok ? `git remote set-url origin "${cleanUrl}"` : `git remote add origin "${cleanUrl}"`;
      const r = await runGit(cmd);
      return sendJson(res, 200, { ok: r.ok, output: r.output || `อัปเดต origin เป็น ${cleanUrl} เรียบร้อยแล้ว` });
    }

    if (action === 'clone') {
      const rawRepo = (repoUrl || '').trim();
      if (!rawRepo) return sendJson(res, 200, { ok: false, output: 'กรุณาระบุ Repository URL' });
      const authedRepo = injectAuthUrl(rawRepo);
      const r = await runGit(`git clone "${authedRepo}"`);
      return sendJson(res, 200, { ok: r.ok, output: r.output || 'Clone โปรเจกต์สำเร็จ' });
    }

    if (action === 'checkout') {
      const br = (branchName || '').trim();
      if (!br) return sendJson(res, 200, { ok: false, output: 'กรุณาระบุชื่อ Branch' });
      const r = await runGit(`git checkout "${br}" || git checkout -b "${br}"`);
      return sendJson(res, 200, { ok: r.ok, output: r.output || `สลับไปยัง Branch ${br} สำเร็จ` });
    }

    const remoteRes = await runGit('git remote get-url origin');
    const currentRemote = remoteRes.ok ? remoteRes.output.trim() : '';
    const authedRemote = injectAuthUrl(currentRemote);
    const useAuthedUrl = token && currentRemote.startsWith('https://') && authedRemote !== currentRemote;

    let gitCmd = 'git status';
    if (action === 'pull') {
      gitCmd = useAuthedUrl ? `git pull "${authedRemote}"` : 'git pull';
    } else if (action === 'push') {
      const safeMsg = (message || 'Update via DevLauncher Pro').replace(/"/g, '\\"');
      const identityPrefix = [
        username ? `git config user.name "${username.replace(/"/g, '\\"')}"` : '',
        email ? `git config user.email "${email.replace(/"/g, '\\"')}"` : ''
      ].filter(Boolean).join(' && ');
      const pushTarget = useAuthedUrl ? `git push "${authedRemote}" HEAD` : 'git push';
      gitCmd = `${identityPrefix ? identityPrefix + ' && ' : ''}git add . && (git commit -m "${safeMsg}" || true) && ${pushTarget}`;
    }

    const resGit = await runGit(gitCmd);
    return sendJson(res, 200, {
      ok: resGit.ok,
      output: resGit.output || 'ดำเนินการเสร็จสิ้น'
    });
  }

  // 12) Mini API Tester
  if (pathname === '/api/tester' && req.method === 'POST') {
    const { method, url, headers, body } = await parseJsonBody(req);
    try {
      const target = new URL(url);
      const lib = target.protocol === 'https:' ? https : http;
      const start = Date.now();
      const proxyReq = lib.request(
        {
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: target.pathname + target.search,
          method: method || 'GET',
          headers: headers || {}
        },
        (proxyRes) => {
          let chunks = [];
          proxyRes.on('data', (c) => chunks.push(c));
          proxyRes.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            sendJson(res, 200, {
              status: proxyRes.statusCode,
              timeMs: Date.now() - start,
              headers: proxyRes.headers,
              body: rawBody
            });
          });
        }
      );
      proxyReq.on('error', (err) => sendJson(res, 200, { status: 0, error: err.message }));
      if (body && method !== 'GET') proxyReq.write(body);
      proxyReq.end();
    } catch (e) {
      sendJson(res, 200, { status: 0, error: e.message });
    }
    return;
  }

  // 13) System-Wide Interactive Terminal API (+ New Terminal & OS Security Lock)
  if (pathname === '/api/term/create' && req.method === 'POST') {
    const authSess = isTermAuthorized(req);
    if (!authSess) return sendJson(res, 401, { ok: false, error: 'APP_LOCKED' });

    const { cwd, scope } = await parseJsonBody(req);
    const id = 'term-' + Date.now();
    const defaultSystemRoot = IS_WIN ? (process.env.SystemDrive || 'C:') + '\\' : '/';
    const startDir = scope === 'system'
      ? defaultSystemRoot
      : (cwd && fs.existsSync(cwd) ? cwd : os.homedir());
    interactiveTerms.set(id, { id, cwd: startDir, activeProc: null, scope: scope || 'system' });
    return sendJson(res, 200, { ok: true, id, cwd: startDir });
  }

  if (pathname === '/api/term/exec' && req.method === 'POST') {
    const authSess = isTermAuthorized(req);
    if (!authSess) return sendJson(res, 403, { ok: false, error: 'TERM_LOCKED' });

    const { id, command } = await parseJsonBody(req);
    const sess = interactiveTerms.get(id);
    if (!sess) return sendJson(res, 404, { error: 'ไม่พบเซสชัน Terminal' });
    const trimmed = (command || '').trim();
    if (!trimmed) return sendJson(res, 200, { ok: true });

    // รองรับการสลับ Drive บน Windows เช่น D: หรือ C:
    if (IS_WIN && /^[a-zA-Z]:$/.test(trimmed)) {
      const driveRoot = trimmed.toUpperCase() + '\\';
      if (fs.existsSync(driveRoot)) {
        sess.cwd = driveRoot;
        broadcastSSE('term-out', { id, text: `\n📂 สลับไปยังไดรฟ์: ${sess.cwd}\n`, cwd: sess.cwd });
      } else {
        broadcastSSE('term-out', { id, text: `\n❌ ไม่พบไดรฟ์: ${driveRoot}\n`, cwd: sess.cwd });
      }
      return sendJson(res, 200, { ok: true, cwd: sess.cwd });
    }

    // รองรับคำสั่ง cd เปลี่ยนโฟลเดอร์ได้ทั่วทั้งเครื่อง
    if (/^cd(\s+|$)/i.test(trimmed)) {
      const target = trimmed.slice(2).trim().replace(/^["']|["']$/g, '');
      const nextDir = !target || target === '~' ? os.homedir() : path.resolve(sess.cwd, target);
      if (fs.existsSync(nextDir) && fs.statSync(nextDir).isDirectory()) {
        sess.cwd = nextDir;
        broadcastSSE('term-out', { id, text: `\n📂 เปลี่ยนโฟลเดอร์ไปยัง: ${sess.cwd}\n`, cwd: sess.cwd });
      } else {
        broadcastSSE('term-out', { id, text: `\n❌ ไม่พบโฟลเดอร์: ${nextDir}\n`, cwd: sess.cwd });
      }
      return sendJson(res, 200, { ok: true, cwd: sess.cwd });
    }

    if (sess.activeProc) killProcessTree(sess.activeProc);
    broadcastSSE('term-out', { id, text: `\n[${os.userInfo().username}@${os.hostname()}:${sess.cwd}]$ ${trimmed}\n`, cwd: sess.cwd });

    // บน Ubuntu/Linux หากพิมพ์ sudo ... ให้ส่งรหัสผ่านเซิร์ฟเวอร์ให้อัตโนมัติผ่าน sudo -S
    let execCmd = trimmed;
    let autoInjectSudo = false;
    if (!IS_WIN && /^sudo\s+/.test(trimmed) && authSess.sudoPass) {
      execCmd = trimmed.replace(/^sudo\s+/, 'sudo -S -p "" ');
      autoInjectSudo = true;
    }

    const shellBin = IS_WIN ? 'powershell.exe' : '/bin/bash';
    const shellArgs = IS_WIN ? ['-NoProfile', '-Command', execCmd] : ['-c', execCmd];

    const proc = spawn(shellBin, shellArgs, {
      cwd: sess.cwd,
      env: { ...process.env, TERM: 'xterm-256color' },
      detached: !IS_WIN
    });
    sess.activeProc = proc;

    if (autoInjectSudo && proc.stdin) {
      proc.stdin.write(authSess.sudoPass + '\n');
    }

    proc.stdout.on('data', (d) => broadcastSSE('term-out', { id, text: d.toString('utf8') }));
    proc.stderr.on('data', (d) => broadcastSSE('term-out', { id, text: d.toString('utf8') }));
    proc.on('close', (code) => {
      sess.activeProc = null;
      broadcastSSE('term-out', { id, text: `[จบคำสั่ง Exit: ${code}]\n`, done: true });
    });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/term/input' && req.method === 'POST') {
    const authSess = isTermAuthorized(req);
    if (!authSess) return sendJson(res, 403, { ok: false, error: 'TERM_LOCKED' });
    const { id, input } = await parseJsonBody(req);
    const sess = interactiveTerms.get(id);
    if (sess && sess.activeProc && sess.activeProc.stdin) {
      sess.activeProc.stdin.write(input + '\n');
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/term/stop' && req.method === 'POST') {
    const authSess = isTermAuthorized(req);
    if (!authSess) return sendJson(res, 403, { ok: false, error: 'TERM_LOCKED' });
    const { id } = await parseJsonBody(req);
    const sess = interactiveTerms.get(id);
    if (sess && sess.activeProc) {
      killProcessTree(sess.activeProc);
      sess.activeProc = null;
      broadcastSSE('term-out', { id, text: '\n^C หยุดคำสั่งแล้ว\n', done: true });
    }
    return sendJson(res, 200, { ok: true });
  }

  // 14) Tunnel & Cloudflared Linux Installer API
  if (pathname === '/api/tunnel/start' && req.method === 'POST') {
    return sendJson(res, 200, startTunnel());
  }
  if (pathname === '/api/tunnel/stop' && req.method === 'POST') {
    return sendJson(res, 200, stopTunnel());
  }
  if (pathname === '/api/tunnel/install-linux' && req.method === 'POST') {
    if (IS_WIN) return sendJson(res, 400, { ok: false, message: 'ฟีเจอร์นี้สำหรับ Ubuntu / Debian เท่านั้น' });
    const installCmd = 'curl -L --output /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb && sudo dpkg -i /tmp/cloudflared.deb';
    exec(installCmd, (err, stdout, stderr) => {
      return sendJson(res, 200, {
        ok: !err,
        output: (stdout || '') + (stderr || '')
      });
    });
    return;
  }

  // 15) System Telemetry & Database Ports Scanner
  if (pathname === '/api/system/status' && req.method === 'GET') {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMemPercent = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const cpuLoad = os.loadavg()[0].toFixed(2);
    const [mysql, postgres, mongo, redis, docker] = await Promise.all([
      checkPortOpen(3306),
      checkPortOpen(5432),
      checkPortOpen(27017),
      checkPortOpen(6379),
      checkPortOpen(2375)
    ]);
    return sendJson(res, 200, {
      ramPercent: usedMemPercent,
      ramUsedGB: ((totalMem - freeMem) / 1073741824).toFixed(1),
      ramTotalGB: (totalMem / 1073741824).toFixed(1),
      cpuLoad,
      services: { mysql, postgres, mongo, redis, docker }
    });
  }

  // 16) Serve Main Single-Page Web UI (ล็อกตั้งแต่หน้าแรกจนกว่าจะยืนยันตัวตนสำเร็จ)
  const requireBootLock = !checkFullAppAuth(req);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML_UI.replace('__INITIAL_BOOT_LOCK__', String(requireBootLock)));
});

// ============================================================================
// 8. EMBEDDED SINGLE-PAGE WEB UI (HTML + CSS + VANILLA JS)
// ============================================================================
const HTML_UI = String.raw`<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>DevLauncher Pro — ศูนย์รวมควบคุมคำสั่งและเซิร์ฟเวอร์</title>
<style>
  :root {
    --bg-main: #0b0f19;
    --bg-card: #121826;
    --bg-elevated: #1a2235;
    --border: #263147;
    --accent: #38bdf8;
    --accent-hover: #0284c7;
    --text-main: #f1f5f9;
    --text-muted: #94a3b8;
    --green: #22c55e;
    --red: #ef4444;
    --yellow: #eab308;
    --purple: #a855f7;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Thai", sans-serif;
    background: var(--bg-main);
    color: var(--text-main);
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    padding-bottom: 48px;
  }
  button, input, select, textarea {
    font-family: inherit;
    color: var(--text-main);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 12px;
    font-size: 13px;
    outline: none;
    transition: 0.15s;
  }
  button { cursor: pointer; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; }
  button:hover { border-color: var(--accent); background: #222d44; }
  button.primary { background: var(--accent); color: #0b0f19; border-color: var(--accent); font-weight: 700; }
  button.primary:hover { background: #7dd3fc; }
  button.danger { background: rgba(239,68,68,0.15); border-color: var(--red); color: #fca5a5; }
  button.danger:hover { background: var(--red); color: #fff; }
  button.success { background: rgba(34,197,94,0.15); border-color: var(--green); color: #86efac; }
  button.success:hover { background: var(--green); color: #0b0f19; }

  header {
    background: var(--bg-card);
    border-bottom: 1px solid var(--border);
    padding: 12px 20px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
    position: sticky;
    top: 0;
    z-index: 30;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 17px; color: var(--accent); }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 99px; background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-muted); }
  .proj-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

  .container {
    max-width: 1520px;
    width: 100%;
    margin: 0 auto;
    padding: 16px 20px;
    display: grid;
    grid-template-columns: 460px 1fr;
    gap: 18px;
    flex: 1;
  }
  @media (max-width: 1080px) {
    .container { grid-template-columns: 1fr; }
  }

  .panel {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .cat-tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
  .cat-tab { background: transparent; border: 1px solid transparent; color: var(--text-muted); padding: 6px 12px; }
  .cat-tab.active { background: rgba(56,189,248,0.12); border-color: var(--accent); color: var(--accent); }

  .cmd-list { display: flex; flex-direction: column; gap: 10px; max-height: 68vh; overflow-y: auto; padding-right: 4px; }
  .cmd-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    cursor: pointer;
  }
  .cmd-card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(56,189,248,0.3); }
  .cmd-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .status-dot { width: 10px; height: 10px; border-radius: 50%; background: #475569; display: inline-block; flex-shrink: 0; }
  .status-dot.running { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .cmd-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: #090d16;
    padding: 6px 10px;
    border-radius: 6px;
    color: #38bdf8;
    overflow-x: auto;
  }
  .health-pill { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: rgba(34,197,94,0.18); color: #4ade80; border: 1px solid rgba(34,197,94,0.4); }

  .term-tabs { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .term-tab { padding: 6px 12px; font-size: 12px; background: var(--bg-elevated); }
  .term-tab.active { border-color: var(--accent); color: var(--accent); }
  .split-grid { display: grid; grid-template-columns: 1fr; gap: 12px; flex: 1; }
  .split-grid.two { grid-template-columns: 1fr 1fr; }
  @media (max-width: 768px) { .split-grid.two { grid-template-columns: 1fr; } }

  .log-box {
    background: #070a12;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    line-height: 1.55;
    height: 430px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-word;
    color: #e2e8f0;
  }
  .log-box a { color: #38bdf8; text-decoration: underline; }
  .conflict-alert {
    background: rgba(239,68,68,0.15);
    border: 1px solid var(--red);
    border-radius: 8px;
    padding: 10px 14px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    font-size: 13px;
  }

  .tunnel-box {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 10px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--text-muted); font-weight: 600; }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(5, 8, 15, 0.82);
    backdrop-filter: blur(4px);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 100;
    padding: 16px;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--bg-card);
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
  .form-group { display: flex; flex-direction: column; gap: 5px; }
  .form-group label { font-size: 12px; color: var(--text-muted); }

  footer {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    background: #080c14;
    border-top: 1px solid var(--border);
    padding: 6px 20px;
    font-size: 12px;
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    z-index: 40;
  }
  .svc-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px; background: var(--bg-card); border: 1px solid var(--border); }
  .svc-on { color: #4ade80; border-color: rgba(34,197,94,0.4); }
</style>
</head>
<body>

<div id="bootLockOverlay" class="modal-backdrop" style="z-index:999;background:#070b14;">
  <div class="modal" style="max-width:440px;box-shadow:0 20px 50px rgba(0,0,0,0.7);">
    <div style="text-align:center;">
      <div style="font-size:34px;margin-bottom:6px;">🛡️</div>
      <h2 id="bootLockTitle" style="font-size:19px;color:var(--accent);">DevLauncher Pro — Security Lock</h2>
      <p id="bootLockDesc" style="font-size:13px;color:var(--text-muted);margin-top:6px;line-height:1.5;">กำลังตรวจสอบสถานะความปลอดภัยของระบบ...</p>
    </div>

    <div id="ubuntuBootLoginForm" style="display:none;flex-direction:column;gap:10px;">
      <div class="form-group">
        <label>ชื่อบัญชีผู้ใช้บน Ubuntu Server</label>
        <input type="text" id="ubuntuBootUser" readonly style="opacity:0.85;">
      </div>
      <div class="form-group">
        <label>รหัสผ่านบัญชี Ubuntu Server (ใช้รหัสเดียวกับเครื่อง Server)</label>
        <input type="password" id="ubuntuBootPass" placeholder="กรอกรหัสผ่านเครื่อง Server..." onkeydown="if(event.key==='Enter') submitUbuntuBootUnlock()">
      </div>
      <button class="primary" style="justify-content:center;padding:10px;" onclick="submitUbuntuBootUnlock()">🔓 เข้าสู่ระบบ DevLauncher Pro</button>
    </div>

    <div id="winBootSetupForm" style="display:none;flex-direction:column;gap:10px;">
      <div class="form-group" id="winBootOldPassGroup" style="display:none;">
        <label>รหัสผ่านเดิม (กรณีเปลี่ยนรหัสใหม่)</label>
        <input type="password" id="winBootOldPass" placeholder="กรอกรหัสผ่านเดิม...">
      </div>
      <div class="form-group">
        <label>ตั้งรหัสผ่านใหม่สำหรับ Windows (อย่างน้อย 4 ตัวอักษร)</label>
        <input type="password" id="winBootNewPass" placeholder="ตั้งรหัสผ่านใหม่..." onkeydown="if(event.key==='Enter') submitWinBootSetup()">
      </div>
      <div class="form-group">
        <label>ยืนยันรหัสผ่านใหม่</label>
        <input type="password" id="winBootConfirmPass" placeholder="กรอกรหัสผ่านใหม่อีกครั้ง..." onkeydown="if(event.key==='Enter') submitWinBootSetup()">
      </div>
      <button class="primary" style="justify-content:center;padding:10px;" onclick="submitWinBootSetup()">💾 ตั้งรหัสผ่านและเข้าสู่ระบบ</button>
    </div>

    <div id="winBootUnlockForm" style="display:none;flex-direction:column;gap:10px;">
      <div class="form-group">
        <label>รหัสผ่านเข้าใช้งาน (Windows Security Lock)</label>
        <input type="password" id="winBootUnlockPass" placeholder="กรอกรหัสผ่านที่ตั้งไว้..." onkeydown="if(event.key==='Enter') submitWinBootUnlock()">
      </div>
      <div style="display:flex;gap:8px;">
        <button class="primary" style="flex:1;justify-content:center;padding:10px;" onclick="submitWinBootUnlock()">🔓 เข้าสู่ระบบ</button>
        <button onclick="switchWinBootToReset()">🔄 ตั้งรหัสใหม่</button>
      </div>
    </div>

    <div id="bootLockError" style="color:var(--red);font-size:12.5px;text-align:center;"></div>
  </div>
</div>

<header>
  <div class="brand">
    <span>⚡ DevLauncher Pro</span>
    <span class="badge" id="osBadge">Web Server Edition</span>
  </div>

  <div class="proj-bar">
    <select id="projectSelect" onchange="switchProject(this.value)" style="min-width:210px;font-weight:600;"></select>
    <button onclick="openProjectModal('create')">+ โปรเจกต์</button>
    <button onclick="openProjectModal('edit')">✏️ แก้ไข</button>
    <button class="danger" onclick="deleteCurrentProject()">🗑️</button>
    <button onclick="scanPackageScripts()">🔍 สแกน package.json</button>
  </div>

  <div class="proj-bar">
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
  <div class="panel">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div>
        <h3 style="font-size:15px;">🎛️ ชุดคำสั่งควบคุม (Commands)</h3>
        <div id="projDirLabel" style="font-size:11px;color:var(--text-muted);word-break:break-all;margin-top:2px;"></div>
      </div>
      <button class="primary" onclick="openCmdModal()">+ เพิ่มคำสั่ง</button>
    </div>

    <div class="toolbar">
      <button class="success" onclick="runAllInCategory()">▶ รันทั้งหมด</button>
      <button onclick="runSequential()">⛓️ รันตามลำดับ (Sequential)</button>
      <button class="danger" onclick="stopAllCommands()">⏹ หยุดทั้งหมด</button>
    </div>

    <div class="cat-tabs" id="catTabs">
      <button class="cat-tab active" data-cat="all" onclick="setCategory('all')">ทั้งหมด</button>
      <button class="cat-tab" data-cat="web" onclick="setCategory('web')">🌐 เว็บ (web)</button>
      <button class="cat-tab" data-cat="api" onclick="setCategory('api')">⚡ API (api)</button>
      <button class="cat-tab" data-cat="other" onclick="setCategory('other')">📦 อื่นๆ (other)</button>
    </div>

    <div class="cmd-list" id="cmdList"></div>
  </div>

  <div style="display:flex;flex-direction:column;gap:16px;">
    <div class="panel">
      <div class="term-tabs">
        <button class="term-tab active" id="tabCmdLog" onclick="switchRightMode('cmd')">📟 Log คำสั่ง</button>
        <button class="success" onclick="createInteractiveTerm('system')">🖥️ System Terminal (ทั้งเครื่อง)</button>
        <button onclick="createInteractiveTerm('project')">+ Project Terminal</button>
        <div id="customTermTabs" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
        <div style="margin-left:auto;display:flex;gap:6px;align-items:center;">
          <button id="splitBtn" onclick="toggleSplitView()">◫ แบ่ง 2 จอ / Split View</button>
        </div>
      </div>

      <div id="cmdLogSection">
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;align-items:center;">
          <input type="text" id="logSearchInput" placeholder="🔍 ค้นหาใน Log..." oninput="renderActiveLogs()" style="flex:1;min-width:160px;">
          <label style="font-size:12px;display:flex;align-items:center;gap:5px;cursor:pointer;">
            <input type="checkbox" id="errorOnlyChk" onchange="renderActiveLogs()"> กรองเฉพาะ Error
          </label>
          <button onclick="clearCurrentLog()">🧹 ล้างหน้าจอ</button>
        </div>

        <div id="portConflictBanner"></div>

        <div class="split-grid" id="splitGrid">
          <div>
            <div style="font-size:12px;color:var(--accent);margin-bottom:4px;display:flex;justify-content:space-between;">
              <span id="pane1Title">หน้าจอหลัก: ยังไม่ได้เลือกคำสั่ง</span>
            </div>
            <div class="log-box" id="logPane1"></div>
          </div>
          <div id="pane2Wrapper" style="display:none;">
            <div style="font-size:12px;color:var(--purple);margin-bottom:4px;display:flex;justify-content:space-between;align-items:center;">
              <span>หน้าจอที่ 2:</span>
              <select id="pane2Select" onchange="selectPane2(this.value)" style="padding:2px 8px;font-size:12px;"></select>
            </div>
            <div class="log-box" id="logPane2"></div>
          </div>
        </div>
      </div>

      <div id="interactiveTermSection" style="display:none;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:12px;flex-wrap:wrap;gap:6px;">
          <span id="termCwdDisplay" style="color:var(--accent);font-weight:600;">📂 CWD: -</span>
          <div style="display:flex;gap:6px;">
            <button style="padding:4px 8px;font-size:11px;" onclick="quickCdRoot()">🌐 ไปที่ Root (/ หรือ C:\)</button>
            <button style="padding:4px 8px;font-size:11px;" onclick="quickCdProject()">📁 ไปที่โฟลเดอร์โปรเจกต์</button>
            <button class="danger" style="padding:4px 8px;font-size:11px;" onclick="stopActiveTermProc()">⏹ หยุดคำสั่ง (Ctrl+C)</button>
          </div>
        </div>
        <div class="log-box" id="interactiveLogBox" style="height:360px;"></div>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <input type="text" id="termCmdInput" placeholder="พิมพ์คำสั่งควบคุมทั้งเครื่อง (รองรับ sudo, PowerShell, cd, ลูกศรขึ้น/ลง)..." style="flex:1;" onkeydown="handleTermKey(event)">
          <button class="primary" onclick="sendTermCommand()">ส่งคำสั่ง</button>
          <button onclick="sendTermStdin()">ส่ง Stdin</button>
        </div>
      </div>
    </div>

    <div class="panel">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <h3 style="font-size:15px;">🌐 Single Cloudflare Tunnel & เส้นทาง Reverse Proxy (/slug)</h3>
          <p style="font-size:12px;color:var(--text-muted);">เปิดอุโมงค์อัตโนมัติที่พอร์ต <span id="serverPortText">9999</span> และส่งลิงก์เข้า Discord ทันที</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="installCfBtn" style="display:none;" onclick="installCloudflaredLinux()">🐧 ติดตั้ง cloudflared บน Ubuntu / Debian อัตโนมัติ</button>
          <button class="success" id="startTunnelBtn" onclick="startTunnel()">🚀 เปิด Cloudflare Tunnel</button>
          <button class="danger" id="stopTunnelBtn" style="display:none;" onclick="stopTunnel()">⏹ ปิด Tunnel</button>
        </div>
      </div>

      <div id="tunnelStatusBox" class="tunnel-box" style="display:none;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div>
            <span style="color:var(--green);font-weight:700;">● Tunnel ออนไลน์:</span>
            <a id="tunnelPublicUrl" href="#" target="_blank" style="color:var(--accent);font-weight:700;margin-left:6px;">กำลังสร้างลิงก์...</a>
          </div>
          <button onclick="copyText(document.getElementById('tunnelPublicUrl').textContent)">📋 คัดลอกลิงก์</button>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px;">
        <strong style="font-size:13px;">🔀 ตารางจัดการเส้นทาง /slug แบบอิสระ</strong>
        <button class="primary" onclick="openRouteModal()">+ เพิ่มเส้นทาง /slug</button>
      </div>

      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr>
              <th>สถานะ</th>
              <th>เส้นทาง (Slug)</th>
              <th>ปลายทาง (Target URL)</th>
              <th>โปรเจกต์ที่ผูก</th>
              <th>หมายเหตุ</th>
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
  <div style="display:flex;gap:14px;align-items:center;">
    <span>🖥️ RAM: <strong id="ramStat">-</strong></span>
    <span>⚙️ CPU Load: <strong id="cpuStat">-</strong></span>
  </div>
  <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
    <span>พอร์ตบริการในเครื่อง:</span>
    <span class="svc-pill" id="svc-mysql">MySQL :3306</span>
    <span class="svc-pill" id="svc-postgres">PostgreSQL :5432</span>
    <span class="svc-pill" id="svc-mongo">MongoDB :27017</span>
    <span class="svc-pill" id="svc-redis">Redis :6379</span>
    <span class="svc-pill" id="svc-docker">Docker :2375</span>
  </div>
</footer>

<div id="projectModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="projModalTitle">จัดการโปรเจกต์</h3>
    <div class="form-group">
      <label>ชื่อโปรเจกต์</label>
      <input type="text" id="projNameInput" placeholder="เช่น ระบบหลังบ้าน E-Commerce">
    </div>
    <div class="form-group">
      <label>โฟลเดอร์โปรเจกต์ (Root Directory)</label>
      <div style="display:flex;gap:8px;">
        <input type="text" id="projDirInput" style="flex:1;" placeholder="/var/www/my-app หรือ C:\Projects\my-app">
        <button onclick="openDirBrowser('projDirInput')">📁 เลือกโฟลเดอร์</button>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('projectModal')">ยกเลิก</button>
      <button class="primary" onclick="saveProjectModal()">บันทึกโปรเจกต์</button>
    </div>
  </div>
</div>

<div id="dirBrowserModal" class="modal-backdrop">
  <div class="modal">
    <h3>📁 เลือกโฟลเดอร์โปรเจกต์ (Web Directory Browser)</h3>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <button type="button" onclick="browseDir(browserState.parent)">⬆️ โฟลเดอร์แม่</button>
      <button type="button" onclick="browseDir(browserState.home)">🏠 Home</button>
      <input type="text" id="browserCurrentPath" style="flex:1;min-width:200px;font-size:12px;" placeholder="พิมพ์หรือเลือกโฟลเดอร์..." onkeydown="if(event.key==='Enter') browseDir(this.value)">
      <button type="button" onclick="browseDir(document.getElementById('browserCurrentPath').value)">ไปที่ Path</button>
    </div>
    <div id="browserWarning" style="color:var(--yellow);font-size:12px;display:none;"></div>
    <div id="browserDirList" style="max-height:300px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;padding:6px;display:flex;flex-direction:column;gap:4px;"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button type="button" onclick="closeModal('dirBrowserModal')">ยกเลิก</button>
      <button type="button" class="primary" onclick="confirmDirSelection()">✅ เลือกโฟลเดอร์นี้</button>
    </div>
  </div>
</div>

<div id="cmdModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="cmdModalTitle">เพิ่ม / แก้ไขปุ่มคำสั่ง</h3>
    <input type="hidden" id="editCmdId">
    <div class="form-group">
      <label>ชื่อปุ่มคำสั่ง</label>
      <input type="text" id="cmdNameInput" placeholder="เช่น รัน Backend API">
    </div>
    <div class="form-group">
      <label>คำสั่งที่จะรัน (Shell Command)</label>
      <input type="text" id="cmdTextInput" placeholder="เช่น npm run dev">
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <div class="form-group">
        <label>หมวดหมู่</label>
        <select id="cmdCatInput">
          <option value="web">🌐 เว็บ (web)</option>
          <option value="api">⚡ API (api)</option>
          <option value="other">📦 อื่นๆ (other)</option>
        </select>
      </div>
      <div class="form-group">
        <label>เวลาหน่วงก่อนรันถัดไป (วินาที - สำหรับ Sequential)</label>
        <input type="number" id="cmdDelayInput" value="0" min="0">
      </div>
    </div>
    <div class="form-group">
      <label>HTTP Health Check URL (ไม่บังคับ - แสดงป้ายไฟเขียวเมื่อตอบสนอง 200 OK)</label>
      <input type="text" id="cmdHealthInput" placeholder="เช่น http://localhost:3000/health">
    </div>
    <div class="form-group">
      <label>คำอธิบายเพิ่มเติม</label>
      <input type="text" id="cmdDescInput" placeholder="อธิบายหน้าที่ของคำสั่งนี้">
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('cmdModal')">ยกเลิก</button>
      <button class="primary" onclick="saveCmdModal()">บันทึกคำสั่ง</button>
    </div>
  </div>
</div>

<div id="scanModal" class="modal-backdrop">
  <div class="modal">
    <h3>🔍 สแกนพบสคริปต์ใน package.json</h3>
    <p style="font-size:12px;color:var(--text-muted);">เลือกรายการสคริปต์ที่ต้องการนำเข้าเป็นปุ่มคำสั่งอัตโนมัติ</p>
    <div id="scanScriptsList" style="display:flex;flex-direction:column;gap:8px;max-height:320px;overflow-y:auto;"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('scanModal')">ปิด</button>
      <button class="primary" onclick="importScannedScripts()">📥 นำเข้าที่เลือก</button>
    </div>
  </div>
</div>

<div id="routeModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="routeModalTitle">+ เพิ่มเส้นทาง /slug</h3>
    <input type="hidden" id="editRouteId">
    <div class="form-group">
      <label>ชื่อเส้นทาง Slug (เช่น app, api, web2 — ห้ามซ้ำกัน และห้ามใช้คำว่า api)</label>
      <input type="text" id="routeSlugInput" placeholder="เช่น app">
    </div>
    <div class="form-group">
      <label>ปลายทาง (กรอกเลขพอร์ตเช่น 3000, 5173 หรือ URL เต็มเช่น http://localhost:3000)</label>
      <input type="text" id="routeTargetInput" placeholder="3000 หรือ http://localhost:3000">
    </div>
    <div class="form-group">
      <label>ผูกกับโปรเจกต์ (ไม่บังคับ)</label>
      <select id="routeProjSelect"></select>
    </div>
    <div class="form-group">
      <label>หมายเหตุ</label>
      <input type="text" id="routeNoteInput" placeholder="เช่น Frontend React App">
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('routeModal')">ยกเลิก</button>
      <button class="primary" onclick="saveRouteModal()">บันทึกเส้นทาง</button>
    </div>
  </div>
</div>

<div id="toolsModal" class="modal-backdrop">
  <div class="modal" style="max-width:780px;">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h3 id="toolsModalTitle">เครื่องมือ DevOps</h3>
      <button onclick="closeModal('toolsModal')">✕ ปิด</button>
    </div>
    <div id="toolsModalBody"></div>
  </div>
</div>

<div id="settingsModal" class="modal-backdrop">
  <div class="modal">
    <h3 id="settingsTitle">⚙️ ตั้งค่าระบบ & การแจ้งเตือน</h3>
    <div class="form-group">
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;color:var(--text-main);">
        <input type="checkbox" id="cfgAutoTunnelInput" checked>
        <span>🚀 เปิด Cloudflare Tunnel อัตโนมัติทันทีเมื่อเปิดโปรแกรม / เปิดเครื่องเซิร์ฟเวอร์</span>
      </label>
    </div>
    <div class="form-group">
      <label>🔔 Discord Webhook URL (ส่งลิงก์ Tunnel อัตโนมัติ และแจ้งเตือนเมื่อโปรเซส Crash)</label>
      <input type="text" id="cfgDiscordInput" placeholder="https://discord.com/api/webhooks/...">
    </div>
    <div style="border-top:1px solid var(--border);padding-top:12px;display:flex;gap:8px;flex-wrap:wrap;">
      <button onclick="exportConfig()">📤 Export commands.json</button>
      <label style="cursor:pointer;display:inline-flex;align-items:center;gap:6px;background:var(--bg-elevated);border:1px solid var(--border);border-radius:8px;padding:8px 12px;font-size:13px;">
        📥 Import commands.json
        <input type="file" accept=".json" style="display:none;" onchange="importConfig(event)">
      </label>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button onclick="closeModal('settingsModal')">ปิด</button>
      <button class="primary" onclick="saveSettings()">💾 บันทึกการตั้งค่า</button>
    </div>
  </div>
</div>

<script>
let appState = {
  config: null,
  platform: 'linux',
  isWin: false,
  port: 9999,
  processes: {},
  tunnel: { running: false, url: '' }
};

let currentCategory = 'all';
let selectedCmdId = null;
let pane2CmdId = null;
let isSplitView = false;
let rightMode = 'cmd';
let activeTermId = null;
let termAuthToken = sessionStorage.getItem('devlauncher_term_token') || '';
const termSessions = {};

const browserState = { targetInputId: '', current: '', parent: '', home: '' };
let scannedScriptsCache = [];
let projectModalMode = 'create';

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (termAuthToken) {
    opts.headers['x-term-token'] = termAuthToken;
  }
  if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (res.status === 401 && !url.includes('/api/term/security/')) {
    showBootLockScreen();
    throw new Error('Unauthorized');
  }
  return res.json();
}

async function showBootLockScreen() {
  document.getElementById('bootLockOverlay').classList.add('open');
  document.getElementById('bootLockError').textContent = '';
  document.getElementById('ubuntuBootLoginForm').style.display = 'none';
  document.getElementById('winBootSetupForm').style.display = 'none';
  document.getElementById('winBootUnlockForm').style.display = 'none';

  const status = await fetch('/api/term/security/status', {
    headers: termAuthToken ? { 'x-term-token': termAuthToken } : {}
  }).then((r) => r.json());

  if (!status.isWin) {
    document.getElementById('bootLockTitle').textContent = '🐧 Ubuntu Server Security Lock';
    document.getElementById('bootLockDesc').textContent = 'กรุณากรอกรหัสผ่านเดียวกันกับบัญชีผู้ใช้บนเครื่อง Ubuntu Server เพื่อเข้าใช้งานระบบและควบคุมเซิร์ฟเวอร์';
    document.getElementById('ubuntuBootUser').value = status.systemUser || 'ubuntu';
    document.getElementById('ubuntuBootPass').value = '';
    document.getElementById('ubuntuBootLoginForm').style.display = 'flex';
  } else if (!status.hasWinPassword) {
    document.getElementById('bootLockTitle').textContent = '🪟 ตั้งรหัสผ่านใหม่ (Windows Security Lock)';
    document.getElementById('bootLockDesc').textContent = 'กรุณาตั้งรหัสผ่านใหม่สำหรับป้องกันการเข้าถึง DevLauncher Pro และ System Terminal บนเครื่อง Windows';
    document.getElementById('winBootOldPassGroup').style.display = 'none';
    document.getElementById('winBootNewPass').value = '';
    document.getElementById('winBootConfirmPass').value = '';
    document.getElementById('winBootSetupForm').style.display = 'flex';
  } else {
    document.getElementById('bootLockTitle').textContent = '🪟 Windows Security Lock';
    document.getElementById('bootLockDesc').textContent = 'กรุณากรอกรหัสผ่านที่ตั้งไว้เพื่อเข้าใช้งาน DevLauncher Pro';
    document.getElementById('winBootUnlockPass').value = '';
    document.getElementById('winBootUnlockForm').style.display = 'flex';
  }
}

function switchWinBootToReset() {
  document.getElementById('bootLockError').textContent = '';
  document.getElementById('winBootUnlockForm').style.display = 'none';
  document.getElementById('winBootOldPassGroup').style.display = 'block';
  document.getElementById('winBootNewPass').value = '';
  document.getElementById('winBootConfirmPass').value = '';
  document.getElementById('winBootSetupForm').style.display = 'flex';
}

async function submitUbuntuBootUnlock() {
  const username = document.getElementById('ubuntuBootUser').value.trim();
  const password = document.getElementById('ubuntuBootPass').value;
  document.getElementById('bootLockError').textContent = '⏳ กำลังตรวจสอบรหัสผ่านกับระบบ Ubuntu Server...';
  const res = await api('/api/term/security/unlock', 'POST', { username, password });
  if (!res.ok) {
    document.getElementById('bootLockError').textContent = '❌ ' + (res.error || 'รหัสผ่านไม่ถูกต้อง');
    return;
  }
  termAuthToken = res.token;
  sessionStorage.setItem('devlauncher_term_token', termAuthToken);
  document.getElementById('bootLockOverlay').classList.remove('open');
  initApp(true);
}

async function submitWinBootSetup() {
  const oldPassword = document.getElementById('winBootOldPass').value;
  const newPassword = document.getElementById('winBootNewPass').value;
  const confirmPassword = document.getElementById('winBootConfirmPass').value;
  if (newPassword !== confirmPassword) {
    document.getElementById('bootLockError').textContent = '❌ รหัสผ่านใหม่และยืนยันรหัสผ่านไม่ตรงกัน';
    return;
  }
  const res = await api('/api/term/security/setup-win', 'POST', { oldPassword, newPassword });
  if (!res.ok) {
    document.getElementById('bootLockError').textContent = '❌ ' + (res.error || 'ไม่สามารถตั้งรหัสผ่านได้');
    return;
  }
  termAuthToken = res.token;
  sessionStorage.setItem('devlauncher_term_token', termAuthToken);
  document.getElementById('bootLockOverlay').classList.remove('open');
  initApp(true);
}

async function submitWinBootUnlock() {
  const password = document.getElementById('winBootUnlockPass').value;
  const res = await api('/api/term/security/unlock', 'POST', { password });
  if (!res.ok) {
    document.getElementById('bootLockError').textContent = '❌ ' + (res.error || 'รหัสผ่านไม่ถูกต้อง');
    return;
  }
  termAuthToken = res.token;
  sessionStorage.setItem('devlauncher_term_token', termAuthToken);
  document.getElementById('bootLockOverlay').classList.remove('open');
  initApp(true);
}

async function lockSystemNow() {
  await fetch('/api/term/security/lock', {
    method: 'POST',
    headers: termAuthToken ? { 'x-term-token': termAuthToken } : {}
  });
  termAuthToken = '';
  sessionStorage.removeItem('devlauncher_term_token');
  showBootLockScreen();
}

async function initApp(skipInitialLockCheck = false) {
  if (__INITIAL_BOOT_LOCK__ && !skipInitialLockCheck) {
    await showBootLockScreen();
    return;
  }
  try {
    const data = await api('/api/state');
    appState = data;
    document.getElementById('bootLockOverlay').classList.remove('open');
    document.getElementById('osBadge').textContent = data.isWin ? 'Windows Server' : 'Ubuntu / Linux Server';
    document.getElementById('serverPortText').textContent = data.port;
    if (!data.isWin) {
      document.getElementById('installCfBtn').style.display = 'inline-flex';
    }
    const activeProj = getActiveProject();
    if (activeProj && activeProj.commands.length > 0 && !selectedCmdId) {
      selectedCmdId = activeProj.commands[0].id;
    }
    renderAll();
    connectSSE();
    pollSystemStatus();
    setInterval(pollSystemStatus, 5000);

    if (!appState.config.setupDone) {
      openSettingsModal(true);
    }
  } catch (e) {}
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('cmd-log', (e) => {
    const { cmdId, text } = JSON.parse(e.data);
    if (!appState.processes[cmdId]) appState.processes[cmdId] = { status: 'running', logs: '' };
    appState.processes[cmdId].logs += text;
    if (cmdId === selectedCmdId || (isSplitView && cmdId === pane2CmdId)) {
      renderActiveLogs();
    }
  });
  es.addEventListener('cmd-status', (e) => {
    const { cmdId, status, portConflict } = JSON.parse(e.data);
    if (!appState.processes[cmdId]) appState.processes[cmdId] = { logs: '' };
    appState.processes[cmdId].status = status;
    if (portConflict !== undefined) appState.processes[cmdId].portConflict = portConflict;
    renderCommands();
    if (cmdId === selectedCmdId) renderPortConflictBanner();
  });
  es.addEventListener('cmd-health', (e) => {
    const { cmdId, healthStatus } = JSON.parse(e.data);
    if (!appState.processes[cmdId]) appState.processes[cmdId] = { logs: '' };
    appState.processes[cmdId].healthStatus = healthStatus;
    renderCommands();
  });
  es.addEventListener('tunnel-status', (e) => {
    appState.tunnel = JSON.parse(e.data);
    renderTunnelUI();
  });
  es.addEventListener('term-out', (e) => {
    const { id, text, cwd } = JSON.parse(e.data);
    if (termSessions[id]) {
      termSessions[id].logs += text;
      if (cwd) termSessions[id].cwd = cwd;
      if (rightMode === 'term' && activeTermId === id) {
        renderInteractiveTerm();
      }
    }
  });
}

async function pollSystemStatus() {
  try {
    const st = await api('/api/system/status');
    document.getElementById('ramStat').textContent = st.ramUsedGB + '/' + st.ramTotalGB + ' GB (' + st.ramPercent + '%)';
    document.getElementById('cpuStat').textContent = st.cpuLoad;
    Object.entries(st.services).forEach(([key, isOn]) => {
      const el = document.getElementById('svc-' + key);
      if (el) el.classList.toggle('svc-on', isOn);
    });
  } catch (e) {}
}

function getActiveProject() {
  const cfg = appState.config;
  return cfg.projects.find((p) => p.id === cfg.activeProjectId) || cfg.projects[0];
}

function renderAll() {
  renderProjectDropdown();
  renderCommands();
  renderActiveLogs();
  renderTunnelUI();
  renderRoutesTable();
}

function renderProjectDropdown() {
  const sel = document.getElementById('projectSelect');
  const activeProj = getActiveProject();
  sel.innerHTML = appState.config.projects
    .map((p) => '<option value="' + p.id + '" ' + (p.id === activeProj.id ? 'selected' : '') + '>📁 ' + escapeHtml(p.name) + '</option>')
    .join('');
  document.getElementById('projDirLabel').textContent = '📂 ' + activeProj.rootDir;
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
  const listEl = document.getElementById('cmdList');
  const pane2Sel = document.getElementById('pane2Select');

  pane2Sel.innerHTML = proj.commands
    .map((c) => '<option value="' + c.id + '" ' + (c.id === pane2CmdId ? 'selected' : '') + '>' + escapeHtml(c.name) + '</option>')
    .join('');

  const filtered = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  if (filtered.length === 0) {
    listEl.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:30px;">ยังไม่มีคำสั่งในหมวดหมู่นี้ กด "+ เพิ่มคำสั่ง" หรือ "สแกน package.json"</div>';
    return;
  }

  listEl.innerHTML = filtered.map((cmd) => {
    const proc = appState.processes[cmd.id] || {};
    const isRunning = proc.status === 'running';
    const isSelected = cmd.id === selectedCmdId;
    const catLabel = cmd.category === 'web' ? '🌐 เว็บ' : cmd.category === 'api' ? '⚡ API' : '📦 อื่นๆ';
    const healthBadge = proc.healthStatus ? '<span class="health-pill">● ' + proc.healthStatus + ' OK</span>' : '';
    const delayBadge = cmd.delaySec > 0 ? '<span class="badge">⏱ หน่วง ' + cmd.delaySec + 'วิ</span>' : '';
    const descHtml = cmd.desc ? '<div style="font-size:12px;color:var(--text-muted);">' + escapeHtml(cmd.desc) + '</div>' : '';
    const actionBtn = isRunning
      ? '<button class="danger" onclick="stopSingleCmd(\'' + cmd.id + '\')">⏹ หยุด</button>'
      : '<button class="success" onclick="startSingleCmd(\'' + cmd.id + '\')">▶ รัน</button>';

    return '<div class="cmd-card ' + (isSelected ? 'selected' : '') + '" onclick="selectCommand(\'' + cmd.id + '\')">' +
      '<div class="cmd-top">' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
          '<span class="status-dot ' + (isRunning ? 'running' : '') + '"></span>' +
          '<strong>' + escapeHtml(cmd.name) + '</strong>' +
          '<span class="badge">' + catLabel + '</span>' +
          healthBadge + delayBadge +
        '</div>' +
        '<div style="display:flex;gap:4px;" onclick="event.stopPropagation()">' +
          '<button style="padding:4px 7px;" onclick="moveCommand(\'' + cmd.id + '\', -1)" title="เลื่อนขึ้น">▲</button>' +
          '<button style="padding:4px 7px;" onclick="moveCommand(\'' + cmd.id + '\', 1)" title="เลื่อนลง">▼</button>' +
          '<button style="padding:4px 7px;" onclick="openCmdModal(\'' + cmd.id + '\')" title="แก้ไข">✏️</button>' +
          '<button class="danger" style="padding:4px 7px;" onclick="deleteCommand(\'' + cmd.id + '\')" title="ลบ">🗑️</button>' +
        '</div>' +
      '</div>' +
      descHtml +
      '<div class="cmd-code">' + escapeHtml(cmd.cmd) + '</div>' +
      '<div style="display:flex;justify-content:flex-end;gap:8px;" onclick="event.stopPropagation()">' +
        actionBtn +
      '</div>' +
    '</div>';
  }).join('');
}

function selectCommand(cmdId) {
  selectedCmdId = cmdId;
  switchRightMode('cmd');
  renderCommands();
  renderActiveLogs();
  renderPortConflictBanner();
}

function formatLogHtml(rawText) {
  const search = document.getElementById('logSearchInput').value.trim().toLowerCase();
  const errOnly = document.getElementById('errorOnlyChk').checked;
  let lines = (rawText || '').split('\n');
  if (errOnly) {
    lines = lines.filter((l) => /error|err!|exception|failed|eaddrinuse|warn/i.test(l));
  }
  if (search) {
    lines = lines.filter((l) => l.toLowerCase().includes(search));
  }
  const escaped = escapeHtml(lines.join('\n'));
  const urlRegex = new RegExp('(https?:\\/\\/[^\\s<]+)', 'g');
  return escaped.replace(urlRegex, '<a href="$1" target="_blank">$1</a>');
}

function renderActiveLogs() {
  const proj = getActiveProject();
  const cmd1 = proj.commands.find((c) => c.id === selectedCmdId);
  const pane1 = document.getElementById('logPane1');
  document.getElementById('pane1Title').textContent = cmd1 ? 'หน้าจอหลัก: ' + cmd1.name : 'หน้าจอหลัก: ยังไม่ได้เลือกคำสั่ง';
  pane1.innerHTML = cmd1 && appState.processes[cmd1.id] ? formatLogHtml(appState.processes[cmd1.id].logs) : '<span style="color:var(--text-muted);">ยังไม่มีข้อมูล Log...</span>';
  pane1.scrollTop = pane1.scrollHeight;

  if (isSplitView && pane2CmdId) {
    const pane2 = document.getElementById('logPane2');
    pane2.innerHTML = appState.processes[pane2CmdId] ? formatLogHtml(appState.processes[pane2CmdId].logs) : '';
    pane2.scrollTop = pane2.scrollHeight;
  }
}

function renderPortConflictBanner() {
  const banner = document.getElementById('portConflictBanner');
  const proc = appState.processes[selectedCmdId];
  if (proc && proc.portConflict) {
    const p = proc.portConflict;
    const btnHtml = p !== 'unknown' ? '<button class="danger" onclick="killConflictPort(' + p + ')">⚡ เคลียร์พอร์ตทันที (:' + p + ')</button>' : '';
    banner.innerHTML = '<div class="conflict-alert" style="margin-bottom:8px;">' +
      '<div><strong>⚠️ ตรวจพบพอร์ตซ้ำ (EADDRINUSE):</strong> พอร์ต <code>' + p + '</code> กำลังถูกใช้งานโดยโปรเซสอื่นอยู่</div>' +
      btnHtml + '</div>';
  } else {
    banner.innerHTML = '';
  }
}

async function killConflictPort(port) {
  const res = await api('/api/port/kill', 'POST', { port });
  if (appState.processes[selectedCmdId]) {
    appState.processes[selectedCmdId].portConflict = null;
    appState.processes[selectedCmdId].logs += '\n[System] ' + res.message + '\n';
  }
  renderPortConflictBanner();
  renderActiveLogs();
}

function toggleSplitView() {
  isSplitView = !isSplitView;
  const grid = document.getElementById('splitGrid');
  const wrapper = document.getElementById('pane2Wrapper');
  grid.classList.toggle('two', isSplitView);
  wrapper.style.display = isSplitView ? 'block' : 'none';
  if (isSplitView && !pane2CmdId) {
    const proj = getActiveProject();
    if (proj.commands.length > 1) pane2CmdId = proj.commands[1].id;
    else if (proj.commands.length === 1) pane2CmdId = proj.commands[0].id;
  }
  renderCommands();
  renderActiveLogs();
}

function selectPane2(cmdId) {
  pane2CmdId = cmdId;
  renderActiveLogs();
}

function clearCurrentLog() {
  if (selectedCmdId && appState.processes[selectedCmdId]) {
    appState.processes[selectedCmdId].logs = '';
    renderActiveLogs();
  }
}

async function startSingleCmd(cmdId) {
  const proj = getActiveProject();
  selectCommand(cmdId);
  await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId });
}

async function stopSingleCmd(cmdId) {
  await api('/api/cmd/stop', 'POST', { cmdId });
}

async function stopAllCommands() {
  await api('/api/cmd/stop-all', 'POST');
}

async function runAllInCategory() {
  const proj = getActiveProject();
  const list = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  for (const cmd of list) {
    await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId: cmd.id });
  }
}

async function runSequential() {
  const proj = getActiveProject();
  const list = proj.commands.filter((c) => currentCategory === 'all' || c.category === currentCategory);
  for (const cmd of list) {
    selectCommand(cmd.id);
    await api('/api/cmd/start', 'POST', { projectId: proj.id, cmdId: cmd.id });
    const delayMs = (parseInt(cmd.delaySec, 10) || 1) * 1000;
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

async function switchProject(projectId) {
  appState.config.activeProjectId = projectId;
  await api('/api/config', 'POST', { activeProjectId: projectId });
  const proj = getActiveProject();
  selectedCmdId = proj.commands[0] ? proj.commands[0].id : null;
  renderAll();
}

function openProjectModal(mode) {
  projectModalMode = mode;
  const proj = getActiveProject();
  document.getElementById('projModalTitle').textContent = mode === 'create' ? '+ สร้างโปรเจกต์ใหม่' : '✏️ แก้ไขข้อมูลโปรเจกต์';
  document.getElementById('projNameInput').value = mode === 'create' ? '' : proj.name;
  document.getElementById('projDirInput').value = proj.rootDir;
  document.getElementById('projectModal').classList.add('open');
}

async function saveProjectModal() {
  const name = document.getElementById('projNameInput').value.trim();
  const rootDir = document.getElementById('projDirInput').value.trim();
  if (!name || !rootDir) return;

  if (projectModalMode === 'create') {
    const newProj = { id: 'proj-' + Date.now(), name, rootDir, commands: [] };
    appState.config.projects.push(newProj);
    appState.config.activeProjectId = newProj.id;
    selectedCmdId = null;
  } else {
    const proj = getActiveProject();
    proj.name = name;
    proj.rootDir = rootDir;
  }
  await api('/api/config', 'POST', {
    projects: appState.config.projects,
    activeProjectId: appState.config.activeProjectId
  });
  closeModal('projectModal');
  renderAll();
  if (projectModalMode === 'create') scanPackageScripts();
}

async function deleteCurrentProject() {
  if (appState.config.projects.length <= 1) return;
  const activeId = appState.config.activeProjectId;
  appState.config.projects = appState.config.projects.filter((p) => p.id !== activeId);
  appState.config.activeProjectId = appState.config.projects[0].id;
  await api('/api/config', 'POST', {
    projects: appState.config.projects,
    activeProjectId: appState.config.activeProjectId
  });
  renderAll();
}

async function openDirBrowser(targetInputId) {
  browserState.targetInputId = targetInputId;
  const initialPath = document.getElementById(targetInputId).value || '';
  document.getElementById('dirBrowserModal').classList.add('open');
  await browseDir(initialPath);
}

async function browseDir(dirPath) {
  const data = await api('/api/fs/browse?path=' + encodeURIComponent(dirPath || ''));
  const warnEl = document.getElementById('browserWarning');
  if (data.warning) {
    warnEl.textContent = '⚠️ ' + data.warning;
    warnEl.style.display = 'block';
  } else {
    warnEl.style.display = 'none';
  }
  browserState.current = data.current || dirPath;
  browserState.parent = data.parent || '/';
  browserState.home = data.home || browserState.current;
  document.getElementById('browserCurrentPath').value = browserState.current;

  const list = document.getElementById('browserDirList');
  list.innerHTML = '';
  if (!data.dirs || data.dirs.length === 0) {
    list.innerHTML = '<div style="padding:16px;text-align:center;color:var(--text-muted);">ไม่มีโฟลเดอร์ย่อย (กด "✅ เลือกโฟลเดอร์นี้" เพื่อใช้โฟลเดอร์ปัจจุบันได้เลย)</div>';
    return;
  }
  data.dirs.forEach((d) => {
    const item = document.createElement('div');
    item.style.cssText = 'padding:8px 10px;border-radius:6px;cursor:pointer;background:var(--bg-elevated);display:flex;align-items:center;gap:8px;';
    item.textContent = '📁 ' + d.name;
    item.onmouseover = () => { item.style.background = '#222d44'; };
    item.onmouseout = () => { item.style.background = 'var(--bg-elevated)'; };
    item.onclick = () => browseDir(d.path);
    list.appendChild(item);
  });
}

function confirmDirSelection() {
  const typedPath = document.getElementById('browserCurrentPath').value.trim();
  document.getElementById(browserState.targetInputId).value = typedPath || browserState.current;
  closeModal('dirBrowserModal');
}

function openCmdModal(cmdId = null) {
  const proj = getActiveProject();
  document.getElementById('editCmdId').value = cmdId || '';
  if (cmdId) {
    const c = proj.commands.find((x) => x.id === cmdId);
    document.getElementById('cmdModalTitle').textContent = '✏️ แก้ไขคำสั่ง';
    document.getElementById('cmdNameInput').value = c.name;
    document.getElementById('cmdTextInput').value = c.cmd;
    document.getElementById('cmdCatInput').value = c.category || 'other';
    document.getElementById('cmdDelayInput').value = c.delaySec || 0;
    document.getElementById('cmdHealthInput').value = c.healthUrl || '';
    document.getElementById('cmdDescInput').value = c.desc || '';
  } else {
    document.getElementById('cmdModalTitle').textContent = '+ เพิ่มคำสั่งใหม่';
    document.getElementById('cmdNameInput').value = '';
    document.getElementById('cmdTextInput').value = '';
    document.getElementById('cmdCatInput').value = 'web';
    document.getElementById('cmdDelayInput').value = 0;
    document.getElementById('cmdHealthInput').value = '';
    document.getElementById('cmdDescInput').value = '';
  }
  document.getElementById('cmdModal').classList.add('open');
}

async function saveCmdModal() {
  const proj = getActiveProject();
  const editId = document.getElementById('editCmdId').value;
  const payload = {
    id: editId || 'cmd-' + Date.now(),
    name: document.getElementById('cmdNameInput').value.trim(),
    cmd: document.getElementById('cmdTextInput').value.trim(),
    category: document.getElementById('cmdCatInput').value,
    delaySec: parseInt(document.getElementById('cmdDelayInput').value, 10) || 0,
    healthUrl: document.getElementById('cmdHealthInput').value.trim(),
    desc: document.getElementById('cmdDescInput').value.trim()
  };
  if (!payload.name || !payload.cmd) return;

  if (editId) {
    const idx = proj.commands.findIndex((c) => c.id === editId);
    if (idx !== -1) proj.commands[idx] = payload;
  } else {
    proj.commands.push(payload);
    if (!selectedCmdId) selectedCmdId = payload.id;
  }
  await api('/api/config', 'POST', { projects: appState.config.projects });
  closeModal('cmdModal');
  renderCommands();
}

async function deleteCommand(cmdId) {
  const proj = getActiveProject();
  proj.commands = proj.commands.filter((c) => c.id !== cmdId);
  await api('/api/config', 'POST', { projects: appState.config.projects });
  renderCommands();
}

async function moveCommand(cmdId, dir) {
  const proj = getActiveProject();
  const idx = proj.commands.findIndex((c) => c.id === cmdId);
  const targetIdx = idx + dir;
  if (idx < 0 || targetIdx < 0 || targetIdx >= proj.commands.length) return;
  const temp = proj.commands[idx];
  proj.commands[idx] = proj.commands[targetIdx];
  proj.commands[targetIdx] = temp;
  await api('/api/config', 'POST', { projects: appState.config.projects });
  renderCommands();
}

async function scanPackageScripts() {
  const proj = getActiveProject();
  const data = await api('/api/project/scan-scripts?dir=' + encodeURIComponent(proj.rootDir));
  scannedScriptsCache = data.scripts || [];
  const list = document.getElementById('scanScriptsList');
  if (!data.found || scannedScriptsCache.length === 0) {
    list.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted);">ไม่พบไฟล์ package.json หรือไม่มี scripts ในโฟลเดอร์นี้</div>';
  } else {
    list.innerHTML = scannedScriptsCache.map((s, i) =>
      '<label style="display:flex;gap:10px;align-items:flex-start;background:var(--bg-elevated);padding:10px;border-radius:8px;cursor:pointer;">' +
        '<input type="checkbox" class="scan-chk" value="' + i + '" checked style="margin-top:3px;">' +
        '<div>' +
          '<strong>' + escapeHtml(s.name) + '</strong> <code style="color:var(--accent);font-size:12px;">(' + escapeHtml(s.cmd) + ')</code>' +
          '<div style="font-size:12px;color:var(--text-muted);">' + escapeHtml(s.desc) + '</div>' +
        '</div>' +
      '</label>'
    ).join('');
  }
  document.getElementById('scanModal').classList.add('open');
}

async function importScannedScripts() {
  const proj = getActiveProject();
  document.querySelectorAll('.scan-chk:checked').forEach((chk, idx) => {
    const s = scannedScriptsCache[parseInt(chk.value, 10)];
    if (s) {
      proj.commands.push({
        id: 'cmd-' + Date.now() + '-' + idx,
        name: s.name,
        cmd: s.cmd,
        category: s.category,
        delaySec: 0,
        healthUrl: '',
        desc: s.desc
      });
    }
  });
  await api('/api/config', 'POST', { projects: appState.config.projects });
  closeModal('scanModal');
  renderCommands();
}

function switchRightMode(mode) {
  rightMode = mode;
  document.getElementById('cmdLogSection').style.display = mode === 'cmd' ? 'block' : 'none';
  document.getElementById('interactiveTermSection').style.display = mode === 'term' ? 'block' : 'none';
  document.getElementById('tabCmdLog').classList.toggle('active', mode === 'cmd');
  renderTermTabs();
}

async function createInteractiveTerm(scope = 'system') {
  const proj = getActiveProject();
  const res = await api('/api/term/create', 'POST', { cwd: proj.rootDir, scope });
  if (!res.ok) return;
  termSessions[res.id] = {
    id: res.id,
    cwd: res.cwd,
    scope,
    logs: '🛡️ ยืนยันตัวตนสำเร็จ — เปิด System-Wide Terminal (' + res.cwd + ')\nพิมพ์คำสั่งได้ทั้งเครื่อง (รองรับ cd, sudo, PowerShell)\n',
    history: [],
    histIdx: -1
  };
  activeTermId = res.id;
  switchRightMode('term');
  renderInteractiveTerm();
}

async function quickCdRoot() {
  if (!activeTermId) return;
  const rootCmd = appState.isWin ? 'cd C:\\' : 'cd /';
  await api('/api/term/exec', 'POST', { id: activeTermId, command: rootCmd });
}

async function quickCdProject() {
  if (!activeTermId) return;
  const proj = getActiveProject();
  await api('/api/term/exec', 'POST', { id: activeTermId, command: 'cd "' + proj.rootDir + '"' });
}

function renderTermTabs() {
  const box = document.getElementById('customTermTabs');
  box.innerHTML = Object.keys(termSessions).map((id, i) => {
    const label = termSessions[id].scope === 'system' ? '🖥️ SysTerm #' + (i + 1) : '💻 ProjTerm #' + (i + 1);
    return '<button class="term-tab ' + (rightMode === 'term' && activeTermId === id ? 'active' : '') + '" onclick="selectTerm(\'' + id + '\')">' + label + '</button>';
  }).join('');
}

function selectTerm(id) {
  activeTermId = id;
  switchRightMode('term');
  renderInteractiveTerm();
}

function renderInteractiveTerm() {
  const sess = termSessions[activeTermId];
  if (!sess) return;
  document.getElementById('termCwdDisplay').textContent = '📂 CWD: ' + sess.cwd;
  const box = document.getElementById('interactiveLogBox');
  box.textContent = sess.logs;
  box.scrollTop = box.scrollHeight;
}

async function sendTermCommand() {
  if (!activeTermId) return;
  const inp = document.getElementById('termCmdInput');
  const cmd = inp.value;
  if (!cmd.trim()) return;
  const sess = termSessions[activeTermId];
  sess.history.push(cmd);
  sess.histIdx = sess.history.length;
  inp.value = '';
  await api('/api/term/exec', 'POST', { id: activeTermId, command: cmd });
}

async function sendTermStdin() {
  if (!activeTermId) return;
  const inp = document.getElementById('termCmdInput');
  await api('/api/term/input', 'POST', { id: activeTermId, input: inp.value });
  inp.value = '';
}

async function stopActiveTermProc() {
  if (!activeTermId) return;
  await api('/api/term/stop', 'POST', { id: activeTermId });
}

function handleTermKey(e) {
  const sess = termSessions[activeTermId];
  if (!sess) return;
  if (e.key === 'Enter') {
    sendTermCommand();
  } else if (e.key === 'ArrowUp') {
    if (sess.histIdx > 0) {
      sess.histIdx--;
      e.target.value = sess.history[sess.histIdx];
    }
  } else if (e.key === 'ArrowDown') {
    if (sess.histIdx < sess.history.length - 1) {
      sess.histIdx++;
      e.target.value = sess.history[sess.histIdx];
    } else {
      sess.histIdx = sess.history.length;
      e.target.value = '';
    }
  }
}

async function startTunnel() {
  document.getElementById('tunnelStatusBox').style.display = 'block';
  await api('/api/tunnel/start', 'POST');
}

async function stopTunnel() {
  await api('/api/tunnel/stop', 'POST');
}

async function installCloudflaredLinux() {
  const btn = document.getElementById('installCfBtn');
  btn.textContent = '⏳ กำลังติดตั้ง cloudflared...';
  const res = await api('/api/tunnel/install-linux', 'POST');
  btn.textContent = res.ok ? '✅ ติดตั้ง cloudflared สำเร็จ' : '❌ ติดตั้งไม่สำเร็จ';
}

function renderTunnelUI() {
  const t = appState.tunnel;
  document.getElementById('startTunnelBtn').style.display = t.running ? 'none' : 'inline-flex';
  document.getElementById('stopTunnelBtn').style.display = t.running ? 'inline-flex' : 'none';
  document.getElementById('tunnelStatusBox').style.display = t.running ? 'block' : 'none';
  const link = document.getElementById('tunnelPublicUrl');
  link.textContent = t.url || 'กำลังสร้างลิงก์ Cloudflare Tunnel...';
  link.href = t.url || '#';
  renderRoutesTable();
}

function renderRoutesTable() {
  const tbody = document.getElementById('routesTableBody');
  const routes = appState.config.tunnelRoutes || [];
  const baseUrl = appState.tunnel.url || ('http://localhost:' + appState.port);

  if (routes.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:16px;">ยังไม่มีเส้นทาง /slug</td></tr>';
    return;
  }

  tbody.innerHTML = routes.map((r) => {
    const proj = appState.config.projects.find((p) => p.id === r.projectId);
    const fullUrl = baseUrl + '/' + r.slug + '/';
    return '<tr>' +
      '<td><input type="checkbox" ' + (r.enabled ? 'checked' : '') + ' onchange="toggleRoute(\'' + r.id + '\', this.checked)"></td>' +
      '<td><a href="' + fullUrl + '" target="_blank" style="color:var(--accent);font-weight:700;">/' + escapeHtml(r.slug) + '</a></td>' +
      '<td><code>' + escapeHtml(r.targetUrl) + '</code></td>' +
      '<td>' + (proj ? escapeHtml(proj.name) : '-') + '</td>' +
      '<td style="color:var(--text-muted);">' + escapeHtml(r.note || '') + '</td>' +
      '<td style="display:flex;gap:4px;">' +
        '<button style="padding:4px 8px;" onclick="openRouteModal(\'' + r.id + '\')">✏️</button>' +
        '<button class="danger" style="padding:4px 8px;" onclick="deleteRoute(\'' + r.id + '\')">🗑️</button>' +
      '</td>' +
    '</tr>';
  }).join('');
}

function openRouteModal(routeId = null) {
  document.getElementById('editRouteId').value = routeId || '';
  const projSel = document.getElementById('routeProjSelect');
  projSel.innerHTML = '<option value="">-- ไม่ผูกโปรเจกต์ --</option>' +
    appState.config.projects.map((p) => '<option value="' + p.id + '">' + escapeHtml(p.name) + '</option>').join('');

  if (routeId) {
    const r = appState.config.tunnelRoutes.find((x) => x.id === routeId);
    document.getElementById('routeModalTitle').textContent = '✏️ แก้ไขเส้นทาง /slug';
    document.getElementById('routeSlugInput').value = r.slug;
    document.getElementById('routeTargetInput').value = r.targetUrl;
    projSel.value = r.projectId || '';
    document.getElementById('routeNoteInput').value = r.note || '';
  } else {
    document.getElementById('routeModalTitle').textContent = '+ เพิ่มเส้นทาง /slug';
    document.getElementById('routeSlugInput').value = '';
    document.getElementById('routeTargetInput').value = '';
    projSel.value = appState.config.activeProjectId;
    document.getElementById('routeNoteInput').value = '';
  }
  document.getElementById('routeModal').classList.add('open');
}

async function saveRouteModal() {
  const editId = document.getElementById('editRouteId').value;
  let slug = document.getElementById('routeSlugInput').value.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  let targetUrl = document.getElementById('routeTargetInput').value.trim();
  if (!slug || slug === 'api') return;
  if (/^\d{2,5}$/.test(targetUrl)) targetUrl = 'http://localhost:' + targetUrl;
  if (!targetUrl.startsWith('http')) targetUrl = 'http://' + targetUrl;

  const duplicate = appState.config.tunnelRoutes.find((r) => r.slug === slug && r.id !== editId);
  if (duplicate) return;

  const payload = {
    id: editId || 'route-' + Date.now(),
    slug,
    targetUrl,
    projectId: document.getElementById('routeProjSelect').value,
    enabled: true,
    note: document.getElementById('routeNoteInput').value.trim()
  };

  if (editId) {
    const idx = appState.config.tunnelRoutes.findIndex((r) => r.id === editId);
    if (idx !== -1) {
      payload.enabled = appState.config.tunnelRoutes[idx].enabled;
      appState.config.tunnelRoutes[idx] = payload;
    }
  } else {
    appState.config.tunnelRoutes.push(payload);
  }
  await api('/api/config', 'POST', { tunnelRoutes: appState.config.tunnelRoutes });
  closeModal('routeModal');
  renderRoutesTable();
}

async function toggleRoute(id, enabled) {
  const r = appState.config.tunnelRoutes.find((x) => x.id === id);
  if (r) r.enabled = enabled;
  await api('/api/config', 'POST', { tunnelRoutes: appState.config.tunnelRoutes });
}

async function deleteRoute(id) {
  appState.config.tunnelRoutes = appState.config.tunnelRoutes.filter((r) => r.id !== id);
  await api('/api/config', 'POST', { tunnelRoutes: appState.config.tunnelRoutes });
  renderRoutesTable();
}

async function openToolsModal(tab) {
  const proj = getActiveProject();
  const titleEl = document.getElementById('toolsModalTitle');
  const bodyEl = document.getElementById('toolsModalBody');
  document.getElementById('toolsModal').classList.add('open');

  if (tab === 'inspect') {
    titleEl.textContent = '📋 รายละเอียดโปรเจกต์ & Tech Stack';
    bodyEl.innerHTML = 'กำลังตรวจสอบ...';
    const data = await api('/api/project/inspect?dir=' + encodeURIComponent(proj.rootDir));
    const badges = data.stack.length
      ? data.stack.map((s) => '<span class="badge" style="color:var(--accent);border-color:var(--accent);">' + escapeHtml(s) + '</span>').join('')
      : '<span class="badge">ไม่ระบุ</span>';
    bodyEl.innerHTML = '<div style="display:flex;flex-direction:column;gap:12px;">' +
      '<div><strong>โฟลเดอร์:</strong> <code>' + escapeHtml(proj.rootDir) + '</code></div>' +
      '<div><strong>เทคโนโลยีที่ตรวจพบ:</strong><br><div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">' + badges + '</div></div>' +
      '<div><strong>โครงสร้างไฟล์หลัก:</strong><div class="log-box" style="height:220px;margin-top:6px;">' + escapeHtml(data.files.join('\n')) + '</div></div>' +
    '</div>';
  } else if (tab === 'docs') {
    titleEl.textContent = '📖 คู่มือเอกสาร (.md)';
    const data = await api('/api/project/docs?dir=' + encodeURIComponent(proj.rootDir));
    if (!data.files || data.files.length === 0) {
      bodyEl.innerHTML = '<p style="color:var(--text-muted);">ไม่พบไฟล์ .md ในโฟลเดอร์โปรเจกต์นี้</p>';
      return;
    }
    const opts = data.files.map((f) => '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + '</option>').join('');
    bodyEl.innerHTML = '<div style="display:flex;gap:8px;margin-bottom:10px;align-items:center;">' +
        '<select id="mdFileSel" onchange="loadMdDoc(this.value)">' + opts + '</select>' +
        '<label style="font-size:12px;"><input type="checkbox" id="mdRawChk" onchange="loadMdDoc(document.getElementById(\'mdFileSel\').value)"> ดูแบบ Raw</label>' +
      '</div>' +
      '<div id="mdViewerBox" class="log-box" style="height:360px;font-family:inherit;white-space:normal;"></div>';
    loadMdDoc(data.files[0]);
  } else if (tab === 'env') {
    titleEl.textContent = '🔑 จัดการไฟล์ .env';
    const data = await api('/api/project/env?dir=' + encodeURIComponent(proj.rootDir));
    bodyEl.innerHTML = '<div style="display:flex;flex-direction:column;gap:10px;">' +
        '<div style="font-size:12px;color:var(--text-muted);">ไฟล์: ' + escapeHtml(proj.rootDir) + '/.env</div>' +
        '<textarea id="envEditorArea" rows="14" style="font-family:monospace;width:100%;">' + escapeHtml(data.content) + '</textarea>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;">' +
          '<span id="envSaveMsg" style="color:var(--green);font-size:12px;align-self:center;"></span>' +
          '<button class="primary" onclick="saveEnvFile()">💾 บันทึกไฟล์ .env</button>' +
        '</div>' +
      '</div>';
  } else if (tab === 'api') {
    titleEl.textContent = '🚀 ทดสอบ API (Mini API Tester)';
    bodyEl.innerHTML = '<div style="display:flex;flex-direction:column;gap:10px;">' +
        '<div style="display:flex;gap:8px;">' +
          '<select id="apiMethodSel"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select>' +
          '<input type="text" id="apiUrlInput" value="http://localhost:3000/api" style="flex:1;">' +
          '<button class="primary" onclick="sendApiTest()">ยิงคำขอ</button>' +
        '</div>' +
        '<textarea id="apiHeadersInput" rows="2" placeholder=\'Headers JSON เช่น {"Authorization": "Bearer ..."}\'></textarea>' +
        '<textarea id="apiBodyInput" rows="4" placeholder=\'Request Body JSON เช่น {"name": "test"}\'></textarea>' +
        '<div id="apiResMeta" style="font-size:12px;color:var(--accent);"></div>' +
        '<div id="apiResBox" class="log-box" style="height:220px;"></div>' +
      '</div>';
  } else if (tab === 'git') {
    titleEl.textContent = '🌿 Git Account Login & Repository Manager';
    const gAuth = appState.config.gitAuth || { username: '', email: '', token: '' };
    bodyEl.innerHTML = '<div style="display:flex;flex-direction:column;gap:12px;">' +
        '<div style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;">' +
            '<strong style="font-size:13px;color:var(--accent);">🔐 บัญชีผู้ใช้ & Personal Access Token (GitHub / GitLab)</strong>' +
            '<span id="gitLoginBadge" class="badge">' + (gAuth.token ? '🟢 เชื่อมต่อ Token แล้ว' : '⚪ ยังไม่ได้ใส่ Token') + '</span>' +
          '</div>' +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">' +
            '<input type="text" id="gitUserInput" placeholder="Git Username (เช่น somchai)" value="' + escapeHtml(gAuth.username || '') + '">' +
            '<input type="email" id="gitEmailInput" placeholder="Git Email (เช่น dev@example.com)" value="' + escapeHtml(gAuth.email || '') + '">' +
          '</div>' +
          '<div style="display:flex;gap:8px;">' +
            '<input type="password" id="gitTokenInput" placeholder="Personal Access Token (ghp_... หรือ glpat-...)" value="' + escapeHtml(gAuth.token || '') + '" style="flex:1;">' +
            '<button class="primary" onclick="saveGitAuth()">💾 บันทึก & Login Git</button>' +
          '</div>' +
        '</div>' +

        '<div id="gitRepoMeta" style="font-size:12px;color:var(--text-muted);display:flex;flex-wrap:wrap;gap:12px;align-items:center;">กำลังตรวจสอบสถานะ Repository...</div>' +

        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<button onclick="runGitAction(\'status\')">📊 git status</button>' +
          '<button class="success" onclick="runGitAction(\'pull\')">⬇️ git pull</button>' +
          '<input type="text" id="gitBranchInput" placeholder="ชื่อ Branch (เช่น main หรือ dev)" style="width:180px;">' +
          '<button onclick="runGitAction(\'checkout\')">🔀 สลับ/สร้าง Branch</button>' +
        '</div>' +

        '<div style="display:flex;gap:8px;">' +
          '<input type="text" id="gitCommitMsg" placeholder="ข้อความ Commit..." style="flex:1;">' +
          '<button class="primary" onclick="runGitAction(\'push\')">⬆️ Add + Commit + Push</button>' +
        '</div>' +

        '<details style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:8px;padding:8px 12px;">' +
          '<summary style="cursor:pointer;font-size:12px;color:var(--accent);">📦 Clone Repository ใหม่ / ตั้งค่า Remote Origin URL</summary>' +
          '<div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">' +
            '<div style="display:flex;gap:8px;">' +
              '<input type="text" id="gitCloneUrlInput" placeholder="https://github.com/user/repo.git (Clone ลงในโฟลเดอร์โปรเจกต์นี้)" style="flex:1;">' +
              '<button onclick="runGitAction(\'clone\')">📥 Git Clone</button>' +
            '</div>' +
            '<div style="display:flex;gap:8px;">' +
              '<input type="text" id="gitRemoteUrlInput" placeholder="ตั้งค่า Origin URL เช่น https://github.com/user/repo.git" style="flex:1;">' +
              '<button onclick="runGitAction(\'set-remote\')">🔗 ตั้งค่า Remote</button>' +
            '</div>' +
          '</div>' +
        '</details>' +

        '<div id="gitOutBox" class="log-box" style="height:210px;">พร้อมทำงาน...</div>' +
      '</div>';
    refreshGitInfo();
  }
}

async function saveGitAuth() {
  const proj = getActiveProject();
  const gitAuth = {
    username: document.getElementById('gitUserInput').value.trim(),
    email: document.getElementById('gitEmailInput').value.trim(),
    token: document.getElementById('gitTokenInput').value.trim()
  };
  appState.config.gitAuth = gitAuth;
  await api('/api/config', 'POST', { gitAuth });
  document.getElementById('gitLoginBadge').textContent = gitAuth.token ? '🟢 เชื่อมต่อ Token แล้ว' : '⚪ ยังไม่ได้ใส่ Token';
  const res = await api('/api/project/git', 'POST', { dir: proj.rootDir, action: 'set-identity' });
  document.getElementById('gitOutBox').textContent = '✅ บันทึกข้อมูลบัญชี Git เรียบร้อยแล้ว\n' + (res.output || '');
}

async function refreshGitInfo() {
  const proj = getActiveProject();
  const info = await api('/api/project/git', 'POST', { dir: proj.rootDir, action: 'info' });
  const metaEl = document.getElementById('gitRepoMeta');
  if (!metaEl) return;
  if (info.isGitRepo) {
    metaEl.innerHTML = '<span>🌿 Branch: <strong style="color:var(--green);">' + escapeHtml(info.branch || 'HEAD') + '</strong></span>' +
      '<span>🔗 Remote: <code>' + escapeHtml(info.remote || 'ยังไม่ผูก origin') + '</code></span>';
    if (document.getElementById('gitRemoteUrlInput') && info.remote) {
      document.getElementById('gitRemoteUrlInput').value = info.remote;
    }
    if (info.logs) {
      document.getElementById('gitOutBox').textContent = '📜 ประวัติ Commit ล่าสุด:\n' + info.logs;
    }
  } else {
    metaEl.innerHTML = '<span style="color:var(--yellow);">⚠️ โฟลเดอร์นี้ยังไม่ได้เป็น Git Repository (สามารถใช้เมนู Git Clone ด้านล่างได้)</span>';
  }
}

async function loadMdDoc(fileName) {
  const proj = getActiveProject();
  const data = await api('/api/project/docs?dir=' + encodeURIComponent(proj.rootDir) + '&file=' + encodeURIComponent(fileName));
  const isRaw = document.getElementById('mdRawChk').checked;
  const box = document.getElementById('mdViewerBox');
  if (isRaw) {
    box.style.whiteSpace = 'pre-wrap';
    box.textContent = data.content;
  } else {
    box.style.whiteSpace = 'normal';
    let html = escapeHtml(data.content)
      .replace(/^### (.*$)/gim, '<h4>$1</h4>')
      .replace(/^## (.*$)/gim, '<h3>$1</h3>')
      .replace(/^# (.*$)/gim, '<h2>$1</h2>')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
    box.innerHTML = html;
  }
}

async function saveEnvFile() {
  const proj = getActiveProject();
  const content = document.getElementById('envEditorArea').value;
  await api('/api/project/env?dir=' + encodeURIComponent(proj.rootDir), 'POST', { content });
  document.getElementById('envSaveMsg').textContent = '✅ บันทึกไฟล์ .env สำเร็จแล้ว';
}

async function sendApiTest() {
  const method = document.getElementById('apiMethodSel').value;
  const url = document.getElementById('apiUrlInput').value;
  let headers = {};
  try { headers = JSON.parse(document.getElementById('apiHeadersInput').value || '{}'); } catch (e) {}
  const body = document.getElementById('apiBodyInput').value;
  const res = await api('/api/tester', 'POST', { method, url, headers, body });
  document.getElementById('apiResMeta').textContent = 'Status: ' + res.status + ' | เวลาตอบสนอง: ' + (res.timeMs || 0) + ' ms';
  try {
    document.getElementById('apiResBox').textContent = JSON.stringify(JSON.parse(res.body), null, 2);
  } catch (e) {
    document.getElementById('apiResBox').textContent = res.body || res.error || '';
  }
}

async function runGitAction(action) {
  const proj = getActiveProject();
  const message = document.getElementById('gitCommitMsg') ? document.getElementById('gitCommitMsg').value : '';
  const repoUrl = document.getElementById('gitCloneUrlInput') ? document.getElementById('gitCloneUrlInput').value : '';
  const branchName = document.getElementById('gitBranchInput') ? document.getElementById('gitBranchInput').value : '';
  const remoteUrl = document.getElementById('gitRemoteUrlInput') ? document.getElementById('gitRemoteUrlInput').value : '';
  document.getElementById('gitOutBox').textContent = '⏳ กำลังรันคำสั่ง Git...';
  const res = await api('/api/project/git', 'POST', {
    dir: proj.rootDir,
    action,
    message,
    repoUrl,
    branchName,
    remoteUrl
  });
  document.getElementById('gitOutBox').textContent = res.output;
  if (['clone', 'checkout', 'set-remote', 'pull', 'push'].includes(action)) {
    refreshGitInfo();
  }
}

function openSettingsModal(isWizard = false) {
  document.getElementById('settingsTitle').textContent = isWizard
    ? '👋 ยินดีต้อนรับสู่ DevLauncher Pro (ตั้งค่าเริ่มต้น)'
    : '⚙️ ตั้งค่าระบบ & สำรองข้อมูล';
  document.getElementById('cfgAutoTunnelInput').checked = appState.config.autoTunnel !== false;
  document.getElementById('cfgDiscordInput').value = appState.config.discordWebhook || '';
  document.getElementById('settingsModal').classList.add('open');
}

async function saveSettings() {
  const autoTunnel = document.getElementById('cfgAutoTunnelInput').checked;
  const discordWebhook = document.getElementById('cfgDiscordInput').value.trim();
  appState.config.autoTunnel = autoTunnel;
  appState.config.discordWebhook = discordWebhook;
  appState.config.setupDone = true;
  await api('/api/config', 'POST', { autoTunnel, discordWebhook, setupDone: true });
  closeModal('settingsModal');
  if (autoTunnel && !appState.tunnel.running) {
    startTunnel();
  }
}

function exportConfig() {
  const blob = new Blob([JSON.stringify(appState.config, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'commands.json';
  a.click();
}

function importConfig(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (ev) => {
    try {
      const imported = JSON.parse(ev.target.result);
      appState.config = imported;
      await api('/api/config', 'POST', imported);
      closeModal('settingsModal');
      renderAll();
    } catch (err) {}
  };
  reader.readAsText(file);
}

function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

function copyText(txt) {
  navigator.clipboard.writeText(txt);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

window.addEventListener('DOMContentLoaded', () => initApp(false));
</script>
</body>
</html>`;

// ============================================================================
// 9. START SERVER, AUTO TUNNEL & GRACEFUL SHUTDOWN
// ============================================================================
server.listen(PORT, '0.0.0.0', () => {
  console.log('==============================================================');
  console.log(`⚡ DevLauncher Pro (Web Server Edition) พร้อมใช้งานแล้ว!`);
  console.log(`🌐 เปิดใช้งานในเครื่อง: http://localhost:${PORT}`);
  console.log(`🖥️ ระบบปฏิบัติการ: ${process.platform} (${os.arch()})`);
  console.log('==============================================================');

  // เปิด Cloudflare Tunnel อัตโนมัติทันทีที่เปิดโปรแกรม / เปิดเครื่องเซิร์ฟเวอร์
  if (config.autoTunnel !== false) {
    console.log('🚀 กำลังเปิด Cloudflare Tunnel อัตโนมัติ...');
    startTunnel();
  }
});

process.on('SIGINT', () => {
  console.log('\nกำลังปิดโปรเซสทั้งหมดอย่างปลอดภัย...');
  stopAllCommands();
  stopTunnel();
  setTimeout(() => process.exit(0), 600);
});