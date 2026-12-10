const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec, execSync } = require('child_process');

// ตรวจสอบว่ากำลังรันอยู่ในโหมด Electron หรือไม่
let electronApp = null;
let BrowserWindow = null;
let Tray = null;
let Menu = null;
let dialog = null;
let nativeImage = null;
const isElectron = !!process.versions.electron;

if (isElectron) {
    const electron = require('electron');
    electronApp = electron.app;
    BrowserWindow = electron.BrowserWindow;
    Tray = electron.Tray;
    Menu = electron.Menu;
    dialog = electron.dialog;
    nativeImage = electron.nativeImage;
}

const PORT = process.env.PORT || 9999;

// กำหนดโฟลเดอร์เก็บไฟล์ตั้งค่า commands.json ให้ปลอดภัยทั้งตอนรันปกติและตอน Build เป็น .exe
const CONFIG_DIR = isElectron && electronApp && electronApp.isPackaged
    ? path.dirname(process.execPath)
    : __dirname;
const CONFIG_FILE = path.join(CONFIG_DIR, 'commands.json');

// เก็บ Process ที่กำลังรันอยู่ทั้งหมด
const activeProcesses = {};
// เก็บ Log แยกตามคำสั่ง
const commandLogs = {};
// เก็บ Session Token สำหรับ PIN Lock เวลาเข้าผ่าน Cloudflare Tunnel
const validSessions = new Set();

// ตัวแปรสำหรับ Cloudflare Tunnel
let tunnelProcess = null;
let currentTunnelUrl = '';
let tunnelStarting = false;

// ฟังก์ชันสร้าง Slug ภาษาอังกฤษอัตโนมัติจากชื่อโปรเจกต์
function makeSlug(text, fallback = 'app') {
    if (!text) return fallback;
    const clean = text.toString().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return clean || fallback;
}

// ฟังก์ชันโหลดไฟล์ตั้งค่า commands.json (สร้างให้อัตโนมัติหากยังไม่มี)
function loadConfig() {
    const defaultCfg = {
        activeProjectId: 'proj_default',
        settings: {
            discordWebhook: '',
            tunnelPin: '',
            crashAlert: true,
            setupCompleted: false,
            autoStartTunnel: false
        },
        projects: [
            {
                id: 'proj_default',
                name: 'โปรเจกต์หลัก (My Web & API)',
                slug: 'default',
                webUrl: 'http://localhost:3000',
                rootDir: './',
                description: 'ระบบหน้าบ้าน Web Frontend และหลังบ้าน API Server',
                commands: [
                    {
                        id: 'web',
                        category: 'web',
                        name: 'รันหน้าเว็บ (Frontend)',
                        description: 'เปิดเซิร์ฟเวอร์หน้าบ้านสำหรับพัฒนาเว็บ (Hot Reload)',
                        command: 'npm run dev',
                        cwd: './',
                        url: 'http://localhost:3000',
                        color: '#10b981',
                        autoRun: false,
                        delaySec: 0
                    },
                    {
                        id: 'api',
                        category: 'api',
                        name: 'รันเซิร์ฟเวอร์ (API)',
                        description: 'เปิดระบบหลังบ้านและเชื่อมต่อฐานข้อมูล',
                        command: 'npm run start',
                        cwd: './',
                        url: 'http://localhost:8080',
                        color: '#8b5cf6',
                        autoRun: false,
                        delaySec: 0
                    },
                    {
                        id: 'install',
                        category: 'other',
                        name: 'ติดตั้งแพ็กเกจ (npm install)',
                        description: 'ดาวน์โหลดและอัปเดตไลบรารีทั้งหมดใน package.json',
                        command: 'npm install',
                        cwd: './',
                        url: '',
                        color: '#f59e0b',
                        autoRun: false,
                        delaySec: 0
                    }
                ]
            }
        ]
    };

    if (!fs.existsSync(CONFIG_FILE)) {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaultCfg, null, 2), 'utf8');
        return defaultCfg;
    }

    try {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
        const cfg = JSON.parse(raw);
        if (!cfg.settings) {
            cfg.settings = { discordWebhook: '', tunnelPin: '', crashAlert: true, setupCompleted: true, autoStartTunnel: false };
        }
        if (typeof cfg.settings.crashAlert === 'undefined') cfg.settings.crashAlert = true;
        if (typeof cfg.settings.setupCompleted === 'undefined') cfg.settings.setupCompleted = true;
        if (!Array.isArray(cfg.projects) || cfg.projects.length === 0) {
            cfg.projects = defaultCfg.projects;
            cfg.activeProjectId = defaultCfg.activeProjectId;
        }
        const usedSlugs = new Set();
        cfg.projects.forEach((p, idx) => {
            if (!p.slug) {
                let s = makeSlug(p.name, `proj-${idx + 1}`);
                if (usedSlugs.has(s) || s === 'api') s = `${s}-${idx + 1}`;
                p.slug = s;
            }
            usedSlugs.add(p.slug);
            if (typeof p.webUrl === 'undefined') {
                const webCmd = (p.commands || []).find(c => c.url && c.url.startsWith('http'));
                p.webUrl = webCmd ? webCmd.url : '';
            }
            (p.commands || []).forEach(c => {
                if (typeof c.delaySec === 'undefined') c.delaySec = 0;
            });
        });
        return cfg;
    } catch (e) {
        console.error('Error reading commands.json:', e);
        return defaultCfg;
    }
}

function saveConfig(cfg) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function getActiveProject(cfg) {
    let proj = cfg.projects.find(p => p.id === cfg.activeProjectId);
    if (!proj) {
        proj = cfg.projects[0];
        cfg.activeProjectId = proj.id;
    }
    return proj;
}

// ฟังก์ชันส่งการแจ้งเตือนเข้า Discord Webhook
function sendDiscordNotification(webhookUrl, title, description, colorInt = 3447003) {
    if (!webhookUrl || !webhookUrl.startsWith('http')) return Promise.resolve(false);
    return new Promise((resolve) => {
        try {
            const urlObj = new URL(webhookUrl);
            const payload = JSON.stringify({
                username: '💻 DevLauncher Pro',
                embeds: [
                    {
                        title: title,
                        description: description,
                        color: colorInt,
                        timestamp: new Date().toISOString(),
                        footer: { text: `Host: ${os.hostname()} (${os.platform()})` }
                    }
                ]
            });

            const req = https.request({
                hostname: urlObj.hostname,
                path: urlObj.pathname + urlObj.search,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                }
            }, (res) => {
                res.on('data', () => {});
                res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
            });

            req.on('error', () => resolve(false));
            req.write(payload);
            req.end();
        } catch (e) {
            resolve(false);
        }
    });
}

// ฟังก์ชันบันทึก Log ของแต่ละคำสั่ง
function appendLog(cmdKey, text) {
    if (!commandLogs[cmdKey]) commandLogs[cmdKey] = [];
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        if (line !== '') {
            commandLogs[cmdKey].push(line);
            if (commandLogs[cmdKey].length > 800) {
                commandLogs[cmdKey].shift();
            }
        }
    }
}

// ฟังก์ชันรันคำสั่ง (Spawn Process)
function startCommand(projId, cmdId) {
    const cfg = loadConfig();
    const proj = cfg.projects.find(p => p.id === projId);
    if (!proj) return { ok: false, error: 'ไม่พบโปรเจกต์' };
    const cmdObj = proj.commands.find(c => c.id === cmdId);
    if (!cmdObj) return { ok: false, error: 'ไม่พบคำสั่ง' };

    const key = `${proj.id}::${cmdObj.id}`;
    if (activeProcesses[key]) {
        return { ok: false, error: 'คำสั่งนี้กำลังทำงานอยู่แล้ว' };
    }

    const targetDir = path.resolve(CONFIG_DIR, proj.rootDir || './', cmdObj.cwd || './');
    if (!fs.existsSync(targetDir)) {
        return { ok: false, error: `ไม่พบโฟลเดอร์: ${targetDir}` };
    }

    commandLogs[key] = [`\x1b[36m[DevLauncher]\x1b[0m กำลังรันคำสั่ง: \x1b[1m${cmdObj.command}\x1b[0m`, `\x1b[90m📁 โฟลเดอร์: ${targetDir}\x1b[0m`];

    const child = spawn(cmdObj.command, {
        cwd: targetDir,
        shell: true,
        env: { ...process.env, FORCE_COLOR: '1' }
    });

    activeProcesses[key] = {
        process: child,
        pid: child.pid,
        startTime: Date.now(),
        manualStop: false
    };

    child.stdout.on('data', (data) => {
        appendLog(key, data.toString());
    });

    child.stderr.on('data', (data) => {
        appendLog(key, data.toString());
    });

    child.on('close', (code) => {
        const procInfo = activeProcesses[key];
        const wasManualStop = procInfo ? procInfo.manualStop : false;
        delete activeProcesses[key];

        appendLog(key, `\x1b[33m[DevLauncher] โปรเซสสิ้นสุดการทำงาน (Exit Code: ${code})\x1b[0m`);

        // แจ้งเตือนเข้า Discord เมื่อเซิร์ฟเวอร์ล่มกะทันหัน (Crash Alert)
        const latestCfg = loadConfig();
        if (!wasManualStop && code !== 0 && code !== null && latestCfg.settings?.crashAlert && latestCfg.settings?.discordWebhook) {
            const recentLogs = (commandLogs[key] || []).slice(-6).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
            sendDiscordNotification(
                latestCfg.settings.discordWebhook,
                `🚨 แจ้งเตือน Server หยุดทำงานกะทันหัน (Crash Alert)!`,
                `**โปรเจกต์:** ${proj.name}\n**คำสั่ง:** \`${cmdObj.name}\` (\`${cmdObj.command}\`)\n**Exit Code:** \`${code}\`\n\n**Log ล่าสุด:**\n\`\`\`\n${recentLogs || 'ไม่มีข้อความ Log'}\n\`\`\``,
                15548997
            );
        }
    });

    return { ok: true, pid: child.pid };
}

// ฟังก์ชันหยุดคำสั่ง
function stopCommand(projId, cmdId) {
    const key = `${projId}::${cmdId}`;
    const procInfo = activeProcesses[key];
    if (!procInfo) return { ok: false, error: 'คำสั่งไม่ได้กำลังทำงานอยู่' };

    procInfo.manualStop = true;
    try {
        if (process.platform === 'win32') {
            exec(`taskkill /pid ${procInfo.pid} /T /F`);
        } else {
            process.kill(-procInfo.pid, 'SIGKILL');
        }
    } catch (e) {
        try { procInfo.process.kill('SIGKILL'); } catch (err) {}
    }
    delete activeProcesses[key];
    appendLog(key, `\x1b[31m[DevLauncher] สั่งหยุดการทำงานเรียบร้อยแล้ว\x1b[0m`);
    return { ok: true };
}

// ฟังก์ชันเคลียร์พอร์ต (Kill Port)
function killPort(portNum) {
    return new Promise((resolve) => {
        const p = parseInt(portNum, 10);
        if (!p || p < 1 || p > 65535) return resolve({ ok: false, error: 'เลขพอร์ตไม่ถูกต้อง' });

        if (process.platform === 'win32') {
            exec(`netstat -ano | findstr :${p}`, (err, stdout) => {
                if (err || !stdout) return resolve({ ok: true, message: `พอร์ต ${p} ว่างอยู่แล้ว` });
                const lines = stdout.trim().split('\n');
                const pids = new Set();
                lines.forEach(line => {
                    const parts = line.trim().split(/\s+/);
                    const pid = parts[parts.length - 1];
                    if (pid && /^\d+$/.test(pid) && pid !== '0') pids.add(pid);
                });
                if (pids.size === 0) return resolve({ ok: true, message: `พอร์ต ${p} ว่างอยู่แล้ว` });
                pids.forEach(pid => {
                    try { execSync(`taskkill /PID ${pid} /F`); } catch (e) {}
                });
                resolve({ ok: true, message: `เคลียร์พอร์ต ${p} (PID: ${Array.from(pids).join(', ')}) สำเร็จ!` });
            });
        } else {
            exec(`fuser -k ${p}/tcp || lsof -ti:${p} | xargs -r kill -9`, (err) => {
                resolve({ ok: true, message: `เคลียร์พอร์ต ${p} เรียบร้อยแล้ว` });
            });
        }
    });
}

// ฟังก์ชันเปิด Cloudflare Tunnel (URL เดียว คุมทั้งระบบและแยกตาม /slug ของแต่ละโปรเจกต์)
function startPublicTunnel() {
    if (tunnelProcess && currentTunnelUrl) {
        return Promise.resolve({ ok: true, url: currentTunnelUrl });
    }
    if (tunnelStarting) {
        return Promise.resolve({ ok: false, error: 'กำลังสร้างลิงก์ Cloudflare Tunnel กรุณารอสักครู่...' });
    }

    tunnelStarting = true;
    return new Promise((resolve) => {
        const child = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${PORT}`], {
            shell: true
        });
        tunnelProcess = child;

        let resolved = false;
        const timeout = setTimeout(() => {
            if (!resolved) {
                resolved = true;
                tunnelStarting = false;
                resolve({ ok: false, error: 'หมดเวลาเชื่อมต่อ Cloudflare Tunnel (ตรวจสอบว่าติดตั้ง cloudflared แล้วหรือยัง)' });
            }
        }, 20000);

        const handleOutput = (data) => {
            const text = data.toString();
            const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
            if (match && !resolved) {
                resolved = true;
                tunnelStarting = false;
                clearTimeout(timeout);
                currentTunnelUrl = match[0];

                const cfg = loadConfig();
                const projectLinks = cfg.projects
                    .filter(p => p.webUrl && p.webUrl.startsWith('http'))
                    .map(p => `• **${p.name}:** ${currentTunnelUrl}/${p.slug}/`)
                    .join('\n');

                console.log(`\n🌍 [Cloudflare Tunnel] ลิงก์ควบคุมหลัก: ${currentTunnelUrl}`);
                if (projectLinks) {
                    console.log(`🔗 ลิงก์โปรเจกต์ย่อย:\n${projectLinks.replace(/\*\*/g, '')}\n`);
                }

                if (cfg.settings?.discordWebhook) {
                    const pinNote = cfg.settings.tunnelPin ? `\n🔒 **รหัส PIN เข้าใช้งาน:** \`${cfg.settings.tunnelPin}\`` : '';
                    const subLinksText = projectLinks ? `\n\n📂 **ลิงก์เว็บแยกตามโปรเจกต์:**\n${projectLinks}` : '';
                    sendDiscordNotification(
                        cfg.settings.discordWebhook,
                        '🌍 เปิดใช้งาน Cloudflare Tunnel เรียบร้อย!',
                        `🖥️ **หน้าควบคุม DevLauncher Pro:**\n${currentTunnelUrl}${subLinksText}${pinNote}`,
                        3066993
                    );
                }

                resolve({ ok: true, url: currentTunnelUrl });
            }
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', () => {
            if (!resolved) {
                resolved = true;
                tunnelStarting = false;
                clearTimeout(timeout);
                tunnelProcess = null;
                resolve({ ok: false, error: 'ไม่พบคำสั่ง cloudflared ในเครื่อง (กรุณาติดตั้ง cloudflared ก่อน)' });
            }
        });

        child.on('close', () => {
            tunnelProcess = null;
            currentTunnelUrl = '';
            tunnelStarting = false;
        });
    });
}

function stopPublicTunnel() {
    if (tunnelProcess) {
        try {
            if (process.platform === 'win32') {
                exec(`taskkill /pid ${tunnelProcess.pid} /T /F`);
            } else {
                tunnelProcess.kill('SIGKILL');
            }
        } catch (e) {}
        tunnelProcess = null;
        currentTunnelUrl = '';
    }
    return { ok: true };
}

// ตรวจสอบสถานะฐานข้อมูล / Services ยอดนิยมในเครื่อง
function checkLocalServices() {
    const net = require('net');
    const services = [
        { name: 'MySQL', port: 3306 },
        { name: 'PostgreSQL', port: 5432 },
        { name: 'MongoDB', port: 27017 },
        { name: 'Redis', port: 6379 },
        { name: 'Docker', port: 2375 }
    ];

    return Promise.all(services.map(svc => new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(350);
        socket.on('connect', () => {
            socket.destroy();
            resolve({ ...svc, online: true });
        });
        socket.on('timeout', () => {
            socket.destroy();
            resolve({ ...svc, online: false });
        });
        socket.on('error', () => {
            resolve({ ...svc, online: false });
        });
        socket.connect(svc.port, '127.0.0.1');
    })));
}

// ตรวจสอบและตั้งค่าเปิดโปรแกรมอัตโนมัติบน Windows Startup
function getWindowsStartupStatus() {
    if (process.platform !== 'win32') return false;
    const startupDir = path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const batPath = path.join(startupDir, 'DevLauncherPro.bat');
    return fs.existsSync(batPath);
}

function setWindowsStartup(enable) {
    if (process.platform !== 'win32') return { ok: false, error: 'ฟีเจอร์นี้รองรับเฉพาะบน Windows' };
    const startupDir = path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const batPath = path.join(startupDir, 'DevLauncherPro.bat');

    try {
        if (enable) {
            const targetCmd = isElectron && electronApp && electronApp.isPackaged
                ? `start "" "${process.execPath}"`
                : `cd /d "${__dirname}" && start "" node launcher.js`;
            fs.writeFileSync(batPath, `@echo off\r\n${targetCmd}\r\n`, 'utf8');
        } else {
            if (fs.existsSync(batPath)) fs.unlinkSync(batPath);
        }
        return { ok: true, enabled: enable };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

// ฟังก์ชันอ่าน Cookie
function parseCookies(req) {
    const list = {};
    const rc = req.headers.cookie;
    if (rc) {
        rc.split(';').forEach((cookie) => {
            const parts = cookie.split('=');
            list[parts.shift().trim()] = decodeURI(parts.join('='));
        });
    }
    return list;
}

// ตรวจสอบสิทธิ์ PIN เมื่อเข้าผ่านอินเทอร์เน็ตภายนอก (ไม่ใช่ localhost)
function isAuthorized(req) {
    const host = (req.headers.host || '').toLowerCase();
    const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
    if (isLocal) return true;

    const cfg = loadConfig();
    const pin = (cfg.settings?.tunnelPin || '').trim();
    if (!pin) return true;

    const cookies = parseCookies(req);
    return cookies.devlauncher_session && validSessions.has(cookies.devlauncher_session);
}

// หน้าต่างล็อกอิน PIN สำหรับเข้าผ่านอินเทอร์เน็ต
const PIN_LOGIN_HTML = `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>🔒 ยืนยันรหัส PIN - DevLauncher Pro</title>
<style>
  body { background:#0f172a; color:#f8fafc; font-family:system-ui,-apple-system,sans-serif; display:flex; align-items:center; justify-content:center; height:100vh; margin:0; }
  .card { background:#1e293b; padding:2rem; border-radius:1rem; border:1px solid #334155; width:90%; max-width:360px; text-align:center; box-shadow:0 20px 25px -5px rgba(0,0,0,0.5); }
  input { width:100%; padding:0.75rem; margin:1rem 0; border-radius:0.5rem; border:1px solid #475569; background:#0f172a; color:#fff; font-size:1.25rem; text-align:center; letter-spacing:0.25rem; box-sizing:border-box; }
  button { width:100%; padding:0.75rem; border-radius:0.5rem; border:none; background:#3b82f6; color:#fff; font-weight:bold; font-size:1rem; cursor:pointer; }
  button:hover { background:#2563eb; }
</style>
</head>
<body>
  <div class="card">
    <div style="font-size:2.5rem;margin-bottom:0.5rem;">🔒</div>
    <h2 style="margin:0 0 0.5rem 0;">DevLauncher Pro</h2>
    <p style="color:#94a3b8;font-size:0.875rem;margin:0;">กรุณากรอกรหัส PIN เพื่อเข้าควบคุมระบบจากภายนอก</p>
    <input type="password" id="pin" placeholder="••••" autofocus onkeydown="if(event.key==='Enter') unlock()">
    <button onclick="unlock()">ปลดล็อกเข้าใช้งาน</button>
    <p id="err" style="color:#f87171;font-size:0.875rem;margin-top:0.75rem;display:none;">รหัส PIN ไม่ถูกต้อง</p>
  </div>
  <script>
    async function unlock() {
      const pin = document.getElementById('pin').value;
      const res = await fetch('/api/unlock', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({pin}) });
      const data = await res.json();
      if (data.ok) location.reload();
      else document.getElementById('err').style.display = 'block';
    }
  </script>
</body>
</html>`;

// ============================================================================
// หน้าเว็บหลัก UI (HTML + CSS + JS ครบในตัว)
// ============================================================================
const HTML_UI = `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>💻 DevLauncher Pro</title>
<style>
  :root {
    --bg: #0b1120;
    --panel: #111827;
    --card: #1e293b;
    --card-hover: #263348;
    --border: #334155;
    --text: #f1f5f9;
    --text-muted: #94a3b8;
    --primary: #3b82f6;
    --success: #10b981;
    --danger: #ef4444;
    --warning: #f59e0b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Thai", sans-serif;
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }
  /* Header */
  header {
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    padding: 0.65rem 1rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .brand { display: flex; align-items: center; gap: 0.6rem; font-weight: 700; font-size: 1.05rem; }
  .badge { background: rgba(59,130,246,0.15); color: #60a5fa; border: 1px solid rgba(59,130,246,0.3); padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.72rem; }
  .proj-bar { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
  select, input, textarea {
    background: #0f172a;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    padding: 0.45rem 0.65rem;
    font-size: 0.85rem;
    outline: none;
  }
  select:focus, input:focus, textarea:focus { border-color: var(--primary); }
  button {
    background: var(--card);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    padding: 0.45rem 0.75rem;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    transition: all 0.15s;
  }
  button:hover { background: var(--card-hover); border-color: #475569; }
  button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
  button.primary:hover { background: #2563eb; }
  button.success { background: var(--success); border-color: var(--success); color: #fff; }
  button.success:hover { background: #059669; }
  button.danger { background: rgba(239,68,68,0.15); border-color: rgba(239,68,68,0.4); color: #f87171; }
  button.danger:hover { background: var(--danger); color: #fff; }
  button.sm { padding: 0.28rem 0.55rem; font-size: 0.76rem; }

  /* Main Layout */
  .main-container {
    display: flex;
    flex: 1;
    overflow: hidden;
  }
  .left-pane {
    width: 48%;
    min-width: 360px;
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .right-pane {
    flex: 1;
    display: flex;
    flex-direction: column;
    background: #070b14;
    overflow: hidden;
  }

  /* Sub-navigation tabs */
  .tabs {
    display: flex;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    padding: 0 0.75rem;
    gap: 0.25rem;
    overflow-x: auto;
  }
  .tab {
    padding: 0.6rem 0.85rem;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-muted);
    border-bottom: 2px solid transparent;
    cursor: pointer;
    white-space: nowrap;
  }
  .tab.active { color: #60a5fa; border-bottom-color: #3b82f6; }

  .pane-body {
    flex: 1;
    overflow-y: auto;
    padding: 0.85rem;
  }

  /* Status bar */
  .db-bar {
    display: flex;
    gap: 0.4rem;
    flex-wrap: wrap;
    padding: 0.45rem 0.85rem;
    background: rgba(15,23,42,0.8);
    border-bottom: 1px solid var(--border);
    font-size: 0.74rem;
    align-items: center;
  }
  .svc-pill {
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    background: #1e293b;
    border: 1px solid #334155;
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
  .dot.on { background: #10b981; box-shadow: 0 0 6px #10b981; }
  .dot.off { background: #64748b; }

  /* Command Cards */
  .cmd-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-left: 4px solid var(--primary);
    border-radius: 0.6rem;
    padding: 0.75rem;
    margin-bottom: 0.65rem;
    transition: transform 0.1s;
  }
  .cmd-card.running {
    border-color: rgba(16,185,129,0.5);
    box-shadow: 0 0 0 1px rgba(16,185,129,0.2);
  }
  .cmd-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.5rem;
  }
  .cmd-title { font-weight: 700; font-size: 0.92rem; display: flex; align-items: center; gap: 0.45rem; }
  .cmd-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    background: #0f172a;
    color: #38bdf8;
    padding: 0.25rem 0.5rem;
    border-radius: 0.35rem;
    font-size: 0.78rem;
    margin: 0.45rem 0;
    display: block;
    overflow-x: auto;
  }
  .cmd-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-top: 0.5rem;
    align-items: center;
  }

  /* Terminal */
  .term-header {
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    padding: 0.5rem 0.85rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  .term-grid {
    display: flex;
    flex: 1;
    overflow: hidden;
  }
  .term-box {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-right: 1px solid var(--border);
  }
  .term-box:last-child { border-right: none; }
  .term-output {
    flex: 1;
    padding: 0.75rem;
    overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.8rem;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-all;
    color: #e2e8f0;
  }
  .port-alert {
    background: rgba(239,68,68,0.15);
    border: 1px solid rgba(239,68,68,0.4);
    color: #fca5a5;
    padding: 0.5rem 0.75rem;
    margin: 0.5rem;
    border-radius: 0.45rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 0.8rem;
  }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.72);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 50;
    padding: 1rem;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    width: 100%;
    max-width: 520px;
    max-height: 90vh;
    overflow-y: auto;
    padding: 1.25rem;
    box-shadow: 0 25px 50px -12px rgba(0,0,0,0.6);
  }
  .form-group { margin-bottom: 0.8rem; }
  .form-group label { display: block; font-size: 0.8rem; color: var(--text-muted); margin-bottom: 0.3rem; font-weight: 600; }
  .form-group input, .form-group select, .form-group textarea { width: 100%; }
  .row-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.5rem 0.65rem;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    margin-bottom: 0.4rem;
    font-size: 0.82rem;
  }

  /* Toast */
  #toast {
    position: fixed;
    bottom: 1rem;
    right: 1rem;
    background: #1e293b;
    border: 1px solid #3b82f6;
    color: #fff;
    padding: 0.65rem 1rem;
    border-radius: 0.5rem;
    font-size: 0.85rem;
    box-shadow: 0 10px 15px -3px rgba(0,0,0,0.5);
    display: none;
    z-index: 100;
  }

  @media (max-width: 860px) {
    .main-container { flex-direction: column; overflow-y: auto; }
    .left-pane { width: 100%; min-width: 0; height: 55vh; border-right: none; border-bottom: 1px solid var(--border); }
    .right-pane { height: 45vh; }
  }
</style>
</head>
<body>

<header>
  <div class="brand">
    <span>💻 DevLauncher Pro</span>
    <span class="badge" id="envBadge">Web / Server Mode</span>
  </div>

  <div class="proj-bar">
    <select id="projectSelect" onchange="switchProject(this.value)" title="เลือกโปรเจกต์"></select>
    <button class="sm primary" onclick="openProjectModal(false)" title="เพิ่มโปรเจกต์ใหม่">➕ โปรเจกต์</button>
    <button class="sm" onclick="openProjectModal(true)" title="แก้ไขโปรเจกต์ปัจจุบัน">⚙️ ตั้งค่า</button>
    <button class="sm danger" onclick="deleteCurrentProject()" title="ลบโปรเจกต์ปัจจุบัน">🗑️</button>
  </div>
</header>

<div class="db-bar" id="dbStatusBar">
  <span style="color:var(--text-muted);font-weight:600;">🗄️ บริการในเครื่อง:</span>
  <span id="dbPills">กำลังตรวจสอบ...</span>
</div>

<div class="main-container">
  <!-- LEFT PANE -->
  <div class="left-pane">
    <div class="tabs">
      <div class="tab active" data-tab="commands" onclick="switchTab('commands')">🚀 คำสั่งรัน</div>
      <div class="tab" data-tab="tools" onclick="switchTab('tools')">⚡ เครื่องมือด่วน & Tunnel</div>
      <div class="tab" data-tab="env" onclick="switchTab('env')">🔑 จัดการ .env</div>
      <div class="tab" data-tab="git" onclick="switchTab('git')">🌿 Git & สแกน</div>
    </div>

    <!-- TAB: COMMANDS -->
    <div class="pane-body" id="tab-commands">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem; flex-wrap:wrap; gap:0.4rem;">
        <div>
          <strong id="projTitleDisplay" style="font-size:0.95rem;">-</strong>
          <div id="projTunnelLinkDisplay" style="font-size:0.76rem; color:#38bdf8; margin-top:2px;"></div>
        </div>
        <div style="display:flex; gap:0.35rem; flex-wrap:wrap;">
          <button class="sm success" onclick="runAllCommands(false)">▶ รันทั้งหมด</button>
          <button class="sm" onclick="runAllCommands(true)" title="รันทีละคำสั่งตามลำดับพร้อมหน่วงเวลา">⛓️ รันตามลำดับ</button>
          <button class="sm primary" onclick="openCmdModal(null)">➕ เพิ่มคำสั่ง</button>
        </div>
      </div>
      <div id="commandList"></div>
    </div>

    <!-- TAB: TOOLS & TUNNEL -->
    <div class="pane-body" id="tab-tools" style="display:none;">
      <div style="background:var(--card); border:1px solid var(--border); border-radius:0.6rem; padding:0.85rem; margin-bottom:0.85rem;">
        <div style="font-weight:700; margin-bottom:0.4rem;">🌍 Cloudflare Tunnel (URL เดียว คุมทุกโปรเจกต์)</div>
        <p style="font-size:0.78rem; color:var(--text-muted); margin:0 0 0.65rem 0;">
          สร้างลิงก์ HTTPS สาธารณะเพื่อเข้าควบคุมจากมือถือ/ภายนอก และเข้าเว็บแต่ละโปรเจกต์ผ่าน <code>/ชื่อโปรเจกต์/</code>
        </p>
        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; margin-bottom:0.6rem;">
          <button class="primary" id="btnStartTunnel" onclick="startTunnel()">🌍 เปิด Cloudflare Tunnel</button>
          <button class="danger" id="btnStopTunnel" onclick="stopTunnel()" style="display:none;">⏹ ปิด Tunnel</button>
          <button class="sm" id="btnInstallCloudflared" onclick="installCloudflaredLinux()" style="display:none;">🐧 ติดตั้ง cloudflared (Ubuntu/Debian)</button>
        </div>
        <div id="tunnelActiveBox" style="display:none; background:#0f172a; padding:0.65rem; border-radius:0.45rem; border:1px solid #334155; font-size:0.8rem;">
          <div style="margin-bottom:0.4rem;">
            <strong>🖥️ ลิงก์ควบคุมหลัก:</strong> <a id="tunnelMainLink" href="#" target="_blank" style="color:#38bdf8;">-</a>
            <button class="sm" onclick="copyText(document.getElementById('tunnelMainLink').href)">📋 คัดลอก</button>
          </div>
          <div id="tunnelSubLinks"></div>
        </div>

        <hr style="border:none; border-top:1px solid var(--border); margin:0.8rem 0;">
        <div class="form-group">
          <label>💬 Discord Webhook URL (ส่งลิงก์ Tunnel & แจ้งเตือน Server ล่มอัตโนมัติ)</label>
          <div style="display:flex; gap:0.35rem;">
            <input type="text" id="discordWebhookInput" placeholder="https://discord.com/api/webhooks/..." onkeydown="if(event.key==='Enter') saveRemoteSettings(true)">
            <button class="sm primary" onclick="saveRemoteSettings(true)">💾 บันทึก & เทส</button>
          </div>
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label>🔒 รหัส PIN ล็อกหน้าเว็บเมื่อเข้าจากภายนอก (เว้นว่างได้)</label>
          <div style="display:flex; gap:0.35rem;">
            <input type="text" id="tunnelPinInput" placeholder="เช่น 1234" onkeydown="if(event.key==='Enter') saveRemoteSettings(false)">
            <button class="sm" onclick="saveRemoteSettings(false)">💾 บันทึก PIN</button>
          </div>
        </div>
      </div>

      <div style="background:var(--card); border:1px solid var(--border); border-radius:0.6rem; padding:0.85rem; margin-bottom:0.85rem;">
        <div style="font-weight:700; margin-bottom:0.4rem;">⚡ เคลียร์พอร์ตที่ค้าง (Kill Port)</div>
        <div style="display:flex; gap:0.4rem;">
          <input type="number" id="killPortInput" placeholder="ระบุเลขพอร์ต เช่น 3000" style="max-width:180px;">
          <button class="danger" onclick="doKillPort()">⚡ เคลียร์พอร์ต</button>
        </div>
      </div>

      <div style="background:var(--card); border:1px solid var(--border); border-radius:0.6rem; padding:0.85rem;">
        <div style="font-weight:700; margin-bottom:0.5rem;">💾 สำรองข้อมูล & ระบบอัตโนมัติ</div>
        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; margin-bottom:0.6rem;">
          <button class="sm" onclick="exportConfig()">📤 Export ตั้งค่า (commands.json)</button>
          <button class="sm" onclick="document.getElementById('importFileInput').click()">📥 Import ตั้งค่า</button>
          <input type="file" id="importFileInput" accept=".json" style="display:none;" onchange="importConfig(event)">
        </div>
        <div id="winStartupBox" style="display:none; margin-top:0.5rem; font-size:0.82rem;">
          <label style="display:inline-flex; align-items:center; gap:0.4rem; cursor:pointer;">
            <input type="checkbox" id="chkWinStartup" onchange="toggleWinStartup(this.checked)">
            🚀 เปิด DevLauncher Pro อัตโนมัติเมื่อเปิดเครื่อง Windows
          </label>
        </div>
      </div>
    </div>

    <!-- TAB: ENV EDITOR -->
    <div class="pane-body" id="tab-env" style="display:none;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.6rem;">
        <strong>🔑 แก้ไขไฟล์ .env ของโปรเจกต์</strong>
        <div style="display:flex; gap:0.35rem;">
          <button class="sm" onclick="loadEnvFile()">🔄 โหลดใหม่</button>
          <button class="sm primary" onclick="saveEnvFile()">💾 บันทึก .env</button>
        </div>
      </div>
      <textarea id="envEditorArea" rows="16" style="width:100%; font-family:monospace; font-size:0.8rem;" placeholder="KEY=VALUE"></textarea>
    </div>

    <!-- TAB: GIT & SCAN -->
    <div class="pane-body" id="tab-git" style="display:none;">
      <div style="background:var(--card); border:1px solid var(--border); border-radius:0.6rem; padding:0.85rem; margin-bottom:0.85rem;">
        <div style="font-weight:700; margin-bottom:0.4rem;">📥 สแกนคำสั่งจาก package.json อัตโนมัติ</div>
        <button class="primary sm" onclick="scanPackageJson()">🔍 สแกนและนำเข้าคำสั่ง</button>
      </div>

      <div style="background:var(--card); border:1px solid var(--border); border-radius:0.6rem; padding:0.85rem;">
        <div style="font-weight:700; margin-bottom:0.5rem;">🌿 Git Quick Actions</div>
        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; margin-bottom:0.6rem;">
          <button class="sm" onclick="runGitAction('status')">📊 git status</button>
          <button class="sm" onclick="runGitAction('pull')">⬇️ git pull</button>
        </div>
        <div style="display:flex; gap:0.4rem;">
          <input type="text" id="gitCommitMsg" placeholder="ข้อความ Commit เช่น update code">
          <button class="sm success" onclick="runGitAction('push')">⬆️ Commit & Push</button>
        </div>
        <pre id="gitOutputBox" style="background:#0f172a; padding:0.6rem; border-radius:0.4rem; font-size:0.75rem; margin-top:0.6rem; max-height:200px; overflow:auto; display:none;"></pre>
      </div>
    </div>
  </div>

  <!-- RIGHT PANE (TERMINAL) -->
  <div class="right-pane">
    <div class="term-header">
      <div style="display:flex; align-items:center; gap:0.4rem; flex-wrap:wrap;">
        <span style="font-weight:700; font-size:0.85rem;">📟 Terminal:</span>
        <select id="termSelect1" onchange="selectTerminal(1, this.value)"></select>
        <select id="termSelect2" onchange="selectTerminal(2, this.value)" style="display:none;"></select>
      </div>
      <div style="display:flex; gap:0.35rem; align-items:center;">
        <input type="text" id="logSearchInput" placeholder="🔍 ค้นหาใน Log..." style="padding:0.28rem 0.5rem; font-size:0.76rem; width:130px;" oninput="renderTerminals()">
        <button class="sm" id="btnSplitView" onclick="toggleSplitView()">◫ แบ่ง 2 จอ</button>
        <button class="sm" onclick="clearCurrentLog()">🧹 ล้างจอ</button>
      </div>
    </div>

    <div class="term-grid" id="termGrid">
      <div class="term-box" id="termBox1">
        <div id="portAlert1"></div>
        <div class="term-output" id="termOut1">เลือกคำสั่งด้านซ้ายแล้วกด "▶ รัน" เพื่อดูผลลัพธ์...</div>
      </div>
      <div class="term-box" id="termBox2" style="display:none;">
        <div id="portAlert2"></div>
        <div class="term-output" id="termOut2">เลือกคำสั่งที่ 2 ด้านบนเพื่อดู Log คู่กัน...</div>
      </div>
    </div>
  </div>
</div>

<!-- MODAL: ADD/EDIT PROJECT -->
<div class="modal-backdrop" id="projectModal">
  <div class="modal">
    <h3 id="projModalTitle" style="margin-top:0;">➕ เพิ่มโปรเจกต์ใหม่</h3>
    <input type="hidden" id="edit-proj-id">
    <div class="form-group">
      <label>ชื่อโปรเจกต์</label>
      <input type="text" id="inp-proj-name" placeholder="เช่น ระบบร้านค้าออนไลน์" oninput="autoSlugFromName()">
    </div>
    <div class="form-group">
      <label>เส้นทางบน Cloudflare Tunnel (/slug)</label>
      <input type="text" id="inp-proj-slug" placeholder="เช่น shop" oninput="updateProjSlugPreview()">
      <div id="projSlugPreviewBox" style="font-size:0.75rem; color:#38bdf8; margin-top:0.35rem;"></div>
    </div>
    <div class="form-group">
      <label>URL เว็บโปรเจกต์ (Local URL สำหรับทำ Tunnel Reverse Proxy)</label>
      <div style="display:flex; gap:0.35rem;">
        <input type="text" id="inp-proj-weburl" placeholder="เช่น http://localhost:3000" oninput="updateProjSlugPreview()">
        <select id="sel-proj-cmdurl" style="max-width:150px;" onchange="if(this.value){document.getElementById('inp-proj-weburl').value=this.value;updateProjSlugPreview();}">
          <option value="">-- เลือกจากคำสั่ง --</option>
        </select>
      </div>
    </div>
    <div class="form-group">
      <label>โฟลเดอร์หลักของโปรเจกต์ (Root Directory)</label>
      <div style="display:flex; gap:0.35rem;">
        <input type="text" id="inp-proj-dir" placeholder="./">
        <button type="button" onclick="openFolderPicker('inp-proj-dir')">📂 เลือก</button>
      </div>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:0.5rem; margin-top:1rem;">
      <button onclick="closeModal('projectModal')">ยกเลิก</button>
      <button class="primary" onclick="saveProjectForm()">💾 บันทึกโปรเจกต์</button>
    </div>
  </div>
</div>

<!-- MODAL: ADD/EDIT COMMAND -->
<div class="modal-backdrop" id="cmdModal">
  <div class="modal">
    <h3 id="cmdModalTitle" style="margin-top:0;">➕ เพิ่มคำสั่งใหม่</h3>
    <input type="hidden" id="edit-cmd-id">
    <div class="form-group">
      <label>ชื่อปุ่มคำสั่ง</label>
      <input type="text" id="inp-cmd-name" placeholder="เช่น รันหน้าเว็บ (Frontend)">
    </div>
    <div class="form-group">
      <label>คำสั่งที่จะรัน (Command)</label>
      <input type="text" id="inp-cmd-command" placeholder="เช่น npm run dev">
    </div>
    <div class="form-group">
      <label>โฟลเดอร์ย่อย (Sub-directory เทียบกับโปรเจกต์)</label>
      <div style="display:flex; gap:0.35rem;">
        <input type="text" id="inp-cmd-cwd" value="./">
        <button type="button" onclick="openFolderPicker('inp-cmd-cwd')">📂 เลือก</button>
      </div>
    </div>
    <div class="form-group">
      <label>ลิงก์เปิดเว็บ (ถ้ามี)</label>
      <input type="text" id="inp-cmd-url" placeholder="เช่น http://localhost:3000">
    </div>
    <div style="display:flex; gap:0.6rem;">
      <div class="form-group" style="flex:1;">
        <label>หน่วงเวลาตอนรันตามลำดับ (วินาที)</label>
        <input type="number" id="inp-cmd-delay" value="0" min="0" max="60">
      </div>
      <div class="form-group" style="flex:1;">
        <label>สีแถบการ์ด</label>
        <input type="color" id="inp-cmd-color" value="#10b981" style="height:36px; padding:2px;">
      </div>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:0.5rem; margin-top:1rem;">
      <button onclick="closeModal('cmdModal')">ยกเลิก</button>
      <button class="primary" onclick="saveCmdForm()">💾 บันทึกคำสั่ง</button>
    </div>
  </div>
</div>

<!-- MODAL: WEB FOLDER BROWSER (สำหรับ Ubuntu / Linux / Web Mode) -->
<div class="modal-backdrop" id="webFolderBrowserModal">
  <div class="modal">
    <h3 style="margin-top:0;">📂 เลือกโฟลเดอร์บนเครื่อง Server</h3>
    <div style="display:flex; gap:0.4rem; margin-bottom:0.6rem; align-items:center;">
      <button class="sm" onclick="loadWebDirList('HOME')">🏠 Home</button>
      <button class="sm" id="btnWebDirUp" onclick="loadWebDirList(currentParentDir)">⬆ ขึ้น</button>
      <input type="text" id="webDirCurrentPath" readonly style="flex:1; font-size:0.78rem;">
    </div>
    <div id="webDirListBox" style="max-height:260px; overflow-y:auto; border:1px solid var(--border); border-radius:0.45rem; padding:0.4rem; background:#0f172a;"></div>
    <div style="display:flex; justify-content:flex-end; gap:0.5rem; margin-top:0.85rem;">
      <button onclick="closeModal('webFolderBrowserModal')">ยกเลิก</button>
      <button class="success" onclick="confirmWebDirSelection()">✅ เลือกโฟลเดอร์นี้</button>
    </div>
  </div>
</div>

<!-- MODAL: FIRST-TIME SETUP WIZARD -->
<div class="modal-backdrop" id="setupWizardModal">
  <div class="modal">
    <h3 style="margin-top:0;">🎉 ยินดีต้อนรับสู่ DevLauncher Pro!</h3>
    <p style="font-size:0.85rem; color:var(--text-muted); line-height:1.5;">
      ตรวจพบการเปิดใช้งานครั้งแรก คุณต้องการเปิดใช้ <b>Cloudflare Tunnel</b> เพื่อสร้างลิงก์เข้าควบคุมระบบจากภายนอกทันทีเลยหรือไม่?
    </p>
    <div class="form-group">
      <label>💬 Discord Webhook URL (ไม่บังคับ)</label>
      <input type="text" id="wiz-discord" placeholder="https://discord.com/api/webhooks/...">
    </div>
    <div class="form-group">
      <label>🔒 ตั้งรหัส PIN ป้องกันการเข้าถึง (ไม่บังคับ)</label>
      <input type="text" id="wiz-pin" placeholder="เช่น 1234">
    </div>
    <div style="display:flex; justify-content:flex-end; gap:0.5rem; margin-top:1rem;">
      <button onclick="finishSetupWizard(false)">ข้ามไปก่อน</button>
      <button class="primary" onclick="finishSetupWizard(true)">🌍 บันทึกและเปิด Tunnel เลย</button>
    </div>
  </div>
</div>

<div id="toast"></div>

<script>
  let appState = null;
  let activeTerm1 = '';
  let activeTerm2 = '';
  let isSplitView = false;
  let folderTargetInputId = '';
  let currentBrowseDir = '';
  let currentParentDir = '';

  function showToast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.display = 'none'; }, 3200);
  }

  function copyText(txt) {
    navigator.clipboard.writeText(txt);
    showToast('📋 คัดลอกลิงก์เรียบร้อยแล้ว!');
  }

  function closeModal(id) {
    document.getElementById(id).classList.remove('open');
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach(el => {
      el.classList.toggle('active', el.dataset.tab === tabName);
    });
    ['commands', 'tools', 'env', 'git'].forEach(t => {
      document.getElementById('tab-' + t).style.display = (t === tabName) ? 'block' : 'none';
    });
    if (tabName === 'env') loadEnvFile();
  }

  // แปลง ANSI color เป็น HTML อย่างปลอดภัย
  function ansiToHtml(str) {
    const escaped = str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return escaped
      .replace(/\x1b\[1m/g, '<b>')
      .replace(/\x1b\[31m/g, '<span style="color:#f87171;">')
      .replace(/\x1b\[32m/g, '<span style="color:#34d399;">')
      .replace(/\x1b\[33m/g, '<span style="color:#fbbf24;">')
      .replace(/\x1b\[36m/g, '<span style="color:#38bdf8;">')
      .replace(/\x1b\[90m/g, '<span style="color:#94a3b8;">')
      .replace(/\x1b\[0m/g, '</span></b>');
  }

  async function fetchState() {
    try {
      const res = await fetch('/api/state');
      if (res.status === 401) {
        location.reload();
        return;
      }
      appState = await res.json();
      renderApp();
    } catch (e) {}
  }

  function renderApp() {
    if (!appState) return;
    const { config, runningKeys, tunnelUrl, platform, isElectron, winStartup } = appState;
    const activeProj = config.projects.find(p => p.id === config.activeProjectId) || config.projects[0];

    document.getElementById('envBadge').textContent = isElectron ? 'Desktop .exe Mode' : `Web Mode (${platform})`;
    if (platform === 'win32') {
      document.getElementById('winStartupBox').style.display = 'block';
      document.getElementById('chkWinStartup').checked = !!winStartup;
    } else {
      document.getElementById('btnInstallCloudflared').style.display = 'inline-flex';
    }

    // First-time setup wizard
    if (config.settings && config.settings.setupCompleted === false && !window._wizardShown) {
      window._wizardShown = true;
      document.getElementById('setupWizardModal').classList.add('open');
    }

    // Project dropdown
    const projSel = document.getElementById('projectSelect');
    projSel.innerHTML = config.projects.map(p =>
      `<option value="${p.id}" ${p.id === activeProj.id ? 'selected' : ''}>📁 ${p.name}</option>`
    ).join('');

    document.getElementById('projTitleDisplay').textContent = `${activeProj.name} (${activeProj.rootDir})`;
    const linkDisp = document.getElementById('projTunnelLinkDisplay');
    if (tunnelUrl && activeProj.webUrl) {
      const fullSub = `${tunnelUrl}/${activeProj.slug}/`;
      linkDisp.innerHTML = `🌍 Tunnel โปรเจกต์: <a href="${fullSub}" target="_blank" style="color:#38bdf8;">${fullSub}</a>`;
    } else if (activeProj.slug) {
      linkDisp.textContent = `เส้นทาง Tunnel: /${activeProj.slug}/ -> ${activeProj.webUrl || 'ยังไม่ระบุ URL'}`;
    } else {
      linkDisp.textContent = '';
    }

    // Tunnel UI
    if (tunnelUrl) {
      document.getElementById('btnStartTunnel').style.display = 'none';
      document.getElementById('btnStopTunnel').style.display = 'inline-flex';
      document.getElementById('tunnelActiveBox').style.display = 'block';
      const mainLink = document.getElementById('tunnelMainLink');
      mainLink.href = tunnelUrl;
      mainLink.textContent = tunnelUrl;

      const subHtml = config.projects
        .filter(p => p.webUrl && p.webUrl.startsWith('http'))
        .map(p => {
          const u = `${tunnelUrl}/${p.slug}/`;
          return `<div style="margin-top:4px;">• <b>${p.name}:</b> <a href="${u}" target="_blank" style="color:#34d399;">${u}</a> <button class="sm" onclick="copyText('${u}')">📋</button></div>`;
        }).join('');
      document.getElementById('tunnelSubLinks').innerHTML = subHtml;
    } else {
      document.getElementById('btnStartTunnel').style.display = 'inline-flex';
      document.getElementById('btnStopTunnel').style.display = 'none';
      document.getElementById('tunnelActiveBox').style.display = 'none';
    }

    // Settings inputs (อัปเดตเฉพาะตอนไม่ได้พิมพ์อยู่)
    const whInp = document.getElementById('discordWebhookInput');
    if (document.activeElement !== whInp) whInp.value = config.settings?.discordWebhook || '';
    const pinInp = document.getElementById('tunnelPinInput');
    if (document.activeElement !== pinInp) pinInp.value = config.settings?.tunnelPin || '';

    // Command list
    const listEl = document.getElementById('commandList');
    if (!activeProj.commands || activeProj.commands.length === 0) {
      listEl.innerHTML = `<div style="text-align:center; padding:2rem; color:var(--text-muted); border:1px dashed var(--border); border-radius:0.6rem;">
        ยังไม่มีคำสั่งในโปรเจกต์นี้ กดปุ่ม <b>"➕ เพิ่มคำสั่ง"</b> หรือไปที่แท็บ <b>"🌿 Git & สแกน"</b> เพื่อดึงจาก package.json ได้เลย
      </div>`;
    } else {
      listEl.innerHTML = activeProj.commands.map((c, idx) => {
        const key = `${activeProj.id}::${c.id}`;
        const isRunning = runningKeys.includes(key);
        return `
          <div class="cmd-card ${isRunning ? 'running' : ''}" style="border-left-color:${c.color || '#3b82f6'};">
            <div class="cmd-header">
              <div class="cmd-title">
                <span class="dot ${isRunning ? 'on' : 'off'}"></span>
                <span>${c.name}</span>
                ${c.delaySec > 0 ? `<span class="badge">⏳ หน่วง ${c.delaySec}วิ</span>` : ''}
              </div>
              <div style="display:flex; gap:2px;">
                <button class="sm" onclick="moveCommand(${idx}, -1)" ${idx === 0 ? 'disabled' : ''} title="เลื่อนขึ้น">↑</button>
                <button class="sm" onclick="moveCommand(${idx}, 1)" ${idx === activeProj.commands.length - 1 ? 'disabled' : ''} title="เลื่อนลง">↓</button>
                <button class="sm" onclick="openCmdModal('${c.id}')" title="แก้ไข">✏️</button>
                <button class="sm danger" onclick="deleteCommand('${c.id}')" title="ลบ">🗑️</button>
              </div>
            </div>
            <code class="cmd-code">$ ${c.command}</code>
            <div class="cmd-actions">
              ${isRunning
                ? `<button class="sm danger" onclick="stopCmd('${c.id}')">⏹ หยุดทำงาน</button>`
                : `<button class="sm success" onclick="startCmd('${c.id}')">▶ รันคำสั่ง</button>`
              }
              <button class="sm" onclick="focusTerminal('${key}')">📟 ดู Log</button>
              ${c.url ? `<a href="${c.url}" target="_blank" style="text-decoration:none;"><button class="sm" type="button">🌐 เปิดเว็บ</button></a>` : ''}
            </div>
          </div>
        `;
      }).join('');
    }

    // Terminal selectors
    const allCmdOptions = activeProj.commands.map(c => {
      const k = `${activeProj.id}::${c.id}`;
      const runMark = runningKeys.includes(k) ? '🟢 ' : '';
      return `<option value="${k}">${runMark}${c.name}</option>`;
    }).join('');

    if (!activeTerm1 && activeProj.commands.length > 0) {
      activeTerm1 = `${activeProj.id}::${activeProj.commands[0].id}`;
    }
    if (!activeTerm2 && activeProj.commands.length > 1) {
      activeTerm2 = `${activeProj.id}::${activeProj.commands[1].id}`;
    }

    const s1 = document.getElementById('termSelect1');
    const s2 = document.getElementById('termSelect2');
    s1.innerHTML = allCmdOptions || '<option value="">-- ไม่มีคำสั่ง --</option>';
    s2.innerHTML = allCmdOptions || '<option value="">-- ไม่มีคำสั่ง --</option>';
    if (activeTerm1) s1.value = activeTerm1;
    if (activeTerm2) s2.value = activeTerm2;

    renderTerminals();
  }

  function renderTerminals() {
    if (!appState) return;
    const search = (document.getElementById('logSearchInput').value || '').toLowerCase();
    renderSingleTerminal(1, activeTerm1, search);
    if (isSplitView) {
      renderSingleTerminal(2, activeTerm2, search);
    }
  }

  function renderSingleTerminal(slot, key, search) {
    const outEl = document.getElementById('termOut' + slot);
    const alertEl = document.getElementById('portAlert' + slot);
    if (!key || !appState.logs[key]) {
      outEl.innerHTML = '<span style="color:#64748b;">ยังไม่มีข้อความ Log สำหรับคำสั่งนี้...</span>';
      alertEl.innerHTML = '';
      return;
    }

    let lines = appState.logs[key];
    const fullText = lines.join('\n');

    // ตรวจจับ Error พอร์ตซ้ำ (EADDRINUSE)
    const portMatch = fullText.match(/EADDRINUSE.*?:(\d+)|port\s+(\d+)\s+is\s+already\s+in\s+use/i);
    if (portMatch) {
      const stuckPort = portMatch[1] || portMatch[2];
      const cmdId = key.split('::')[1];
      alertEl.innerHTML = `
        <div class="port-alert">
          <span>⚠️ ตรวจพบพอร์ต <b>${stuckPort}</b> ถูกใช้งานค้างอยู่!</span>
          <button class="sm danger" onclick="killAndRestart('${stuckPort}', '${cmdId}')">⚡ เคลียร์พอร์ต ${stuckPort} แล้วรันใหม่ทันที</button>
        </div>
      `;
    } else {
      alertEl.innerHTML = '';
    }

    if (search) {
      lines = lines.filter(l => l.toLowerCase().includes(search));
    }

    const wasAtBottom = outEl.scrollHeight - outEl.scrollTop <= outEl.clientHeight + 40;
    outEl.innerHTML = lines.map(ansiToHtml).join('\n');
    if (wasAtBottom) {
      outEl.scrollTop = outEl.scrollHeight;
    }
  }

  function toggleSplitView() {
    isSplitView = !isSplitView;
    document.getElementById('termBox2').style.display = isSplitView ? 'flex' : 'none';
    document.getElementById('termSelect2').style.display = isSplitView ? 'inline-block' : 'none';
    document.getElementById('btnSplitView').classList.toggle('primary', isSplitView);
    renderTerminals();
  }

  function selectTerminal(slot, key) {
    if (slot === 1) activeTerm1 = key;
    else activeTerm2 = key;
    renderTerminals();
  }

  function focusTerminal(key) {
    activeTerm1 = key;
    document.getElementById('termSelect1').value = key;
    renderTerminals();
  }

  async function clearCurrentLog() {
    if (!activeTerm1) return;
    await fetch('/api/clear-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: activeTerm1 })
    });
    fetchState();
  }

  async function startCmd(cmdId) {
    const projId = appState.config.activeProjectId;
    activeTerm1 = `${projId}::${cmdId}`;
    const res = await fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId, cmdId })
    });
    const data = await res.json();
    if (!data.ok) showToast('❌ ' + data.error);
    fetchState();
  }

  async function stopCmd(cmdId) {
    const projId = appState.config.activeProjectId;
    await fetch('/api/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId, cmdId })
    });
    fetchState();
  }

  async function runAllCommands(sequential) {
    const proj = appState.config.projects.find(p => p.id === appState.config.activeProjectId);
    if (!proj || !proj.commands.length) return;
    showToast(sequential ? '⛓️ กำลังรันคำสั่งตามลำดับ...' : '▶ กำลังรันคำสั่งทั้งหมด...');
    for (const c of proj.commands) {
      await startCmd(c.id);
      if (sequential && c.delaySec > 0) {
        await new Promise(r => setTimeout(r, c.delaySec * 1000));
      }
    }
  }

  async function killAndRestart(port, cmdId) {
    showToast(`⚡ กำลังเคลียร์พอร์ต ${port}...`);
    await fetch('/api/kill-port', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port })
    });
    setTimeout(() => startCmd(cmdId), 600);
  }

  async function doKillPort() {
    const port = document.getElementById('killPortInput').value;
    if (!port) return;
    const res = await fetch('/api/kill-port', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port })
    });
    const data = await res.json();
    showToast(data.ok ? '✅ ' + data.message : '❌ ' + data.error);
  }

  // Project Management
  async function switchProject(projId) {
    activeTerm1 = '';
    activeTerm2 = '';
    await fetch('/api/project/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId })
    });
    fetchState();
  }

  function autoSlugFromName() {
    const editId = document.getElementById('edit-proj-id').value;
    if (editId) return;
    const name = document.getElementById('inp-proj-name').value;
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    document.getElementById('inp-proj-slug').value = slug;
    updateProjSlugPreview();
  }

  function updateProjSlugPreview() {
    const box = document.getElementById('projSlugPreviewBox');
    if (!box || !appState) return;
    const editId = document.getElementById('edit-proj-id').value;
    const rawSlug = document.getElementById('inp-proj-slug').value.trim().toLowerCase().replace(/^[\/]+/, '');
    const webUrl = document.getElementById('inp-proj-weburl').value.trim();
    const baseDomain = appState.tunnelUrl || 'https://xxxx.trycloudflare.com';

    if (!rawSlug) {
      box.innerHTML = '<span style="color:#94a3b8;">ระบุชื่อเส้นทาง เช่น <code>shop</code> หรือ <code>app1</code></span>';
      return;
    }
    if (rawSlug === 'api') {
      box.innerHTML = '<span style="color:#f87171;">⚠️ ห้ามใช้คำว่า <b>api</b> เพราะซ้ำกับเส้นทางระบบหลังบ้าน</span>';
      return;
    }
    const isDuplicate = appState.config.projects.some(p => p.slug === rawSlug && p.id !== editId);
    if (isDuplicate) {
      box.innerHTML = `<span style="color:#fbbf24;">⚠️ ชื่อเส้นทาง <b>/${rawSlug}</b> ซ้ำกับโปรเจกต์อื่นแล้ว</span>`;
      return;
    }
    box.innerHTML = `🔗 ตัวอย่างลิงก์: <b>${baseDomain}/${rawSlug}/</b> ${webUrl ? `→ <code>${webUrl}</code>` : ''}`;
  }

  function openProjectModal(isEdit) {
    const activeProj = appState.config.projects.find(p => p.id === appState.config.activeProjectId);
    const selCmdUrl = document.getElementById('sel-proj-cmdurl');
    selCmdUrl.innerHTML = '<option value="">-- เลือกจากคำสั่ง --</option>' +
      (activeProj && isEdit ? activeProj.commands.filter(c => c.url).map(c => `<option value="${c.url}">${c.name} (${c.url})</option>`).join('') : '');

    if (isEdit && activeProj) {
      document.getElementById('projModalTitle').textContent = '⚙️ ตั้งค่าโปรเจกต์';
      document.getElementById('edit-proj-id').value = activeProj.id;
      document.getElementById('inp-proj-name').value = activeProj.name;
      document.getElementById('inp-proj-slug').value = activeProj.slug || '';
      document.getElementById('inp-proj-weburl').value = activeProj.webUrl || '';
      document.getElementById('inp-proj-dir').value = activeProj.rootDir || './';
    } else {
      document.getElementById('projModalTitle').textContent = '➕ เพิ่มโปรเจกต์ใหม่';
      document.getElementById('edit-proj-id').value = '';
      document.getElementById('inp-proj-name').value = '';
      document.getElementById('inp-proj-slug').value = '';
      document.getElementById('inp-proj-weburl').value = '';
      document.getElementById('inp-proj-dir').value = './';
    }
    updateProjSlugPreview();
    document.getElementById('projectModal').classList.add('open');
  }

  async function saveProjectForm() {
    const id = document.getElementById('edit-proj-id').value;
    const name = document.getElementById('inp-proj-name').value.trim();
    const slug = document.getElementById('inp-proj-slug').value.trim().toLowerCase().replace(/^[\/]+/, '');
    const webUrl = document.getElementById('inp-proj-weburl').value.trim();
    const rootDir = document.getElementById('inp-proj-dir').value.trim() || './';

    if (!name) return showToast('⚠️ กรุณากรอกชื่อโปรเจกต์');
    if (slug === 'api') return showToast('⚠️ ห้ามใช้ชื่อเส้นทาง api');

    const res = await fetch('/api/project/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, slug, webUrl, rootDir })
    });
    const data = await res.json();
    if (!data.ok) return showToast('❌ ' + data.error);
    closeModal('projectModal');
    showToast('✅ บันทึกข้อมูลโปรเจกต์เรียบร้อย');
    fetchState();
  }

  async function deleteCurrentProject() {
    if (appState.config.projects.length <= 1) {
      return showToast('⚠️ ต้องมีโปรเจกต์อย่างน้อย 1 โปรเจกต์');
    }
    const res = await fetch('/api/project/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: appState.config.activeProjectId })
    });
    const data = await res.json();
    if (data.ok) {
      showToast('🗑️ ลบโปรเจกต์เรียบร้อยแล้ว');
      fetchState();
    }
  }

  // Command Modal
  function openCmdModal(cmdId) {
    const activeProj = appState.config.projects.find(p => p.id === appState.config.activeProjectId);
    const cmd = cmdId ? activeProj.commands.find(c => c.id === cmdId) : null;
    if (cmd) {
      document.getElementById('cmdModalTitle').textContent = '✏️ แก้ไขคำสั่ง';
      document.getElementById('edit-cmd-id').value = cmd.id;
      document.getElementById('inp-cmd-name').value = cmd.name;
      document.getElementById('inp-cmd-command').value = cmd.command;
      document.getElementById('inp-cmd-cwd').value = cmd.cwd || './';
      document.getElementById('inp-cmd-url').value = cmd.url || '';
      document.getElementById('inp-cmd-delay').value = cmd.delaySec || 0;
      document.getElementById('inp-cmd-color').value = cmd.color || '#10b981';
    } else {
      document.getElementById('cmdModalTitle').textContent = '➕ เพิ่มคำสั่งใหม่';
      document.getElementById('edit-cmd-id').value = '';
      document.getElementById('inp-cmd-name').value = '';
      document.getElementById('inp-cmd-command').value = '';
      document.getElementById('inp-cmd-cwd').value = './';
      document.getElementById('inp-cmd-url').value = '';
      document.getElementById('inp-cmd-delay').value = 0;
      document.getElementById('inp-cmd-color').value = '#10b981';
    }
    document.getElementById('cmdModal').classList.add('open');
  }

  async function saveCmdForm() {
    const cmdData = {
      id: document.getElementById('edit-cmd-id').value,
      name: document.getElementById('inp-cmd-name').value.trim(),
      command: document.getElementById('inp-cmd-command').value.trim(),
      cwd: document.getElementById('inp-cmd-cwd').value.trim() || './',
      url: document.getElementById('inp-cmd-url').value.trim(),
      delaySec: parseInt(document.getElementById('inp-cmd-delay').value || '0', 10),
      color: document.getElementById('inp-cmd-color').value
    };
    if (!cmdData.name || !cmdData.command) return showToast('⚠️ กรุณากรอกชื่อและคำสั่ง');

    await fetch('/api/command/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId, cmd: cmdData })
    });
    closeModal('cmdModal');
    showToast('✅ บันทึกคำสั่งเรียบร้อย');
    fetchState();
  }

  async function deleteCommand(cmdId) {
    await fetch('/api/command/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId, cmdId })
    });
    showToast('🗑️ ลบคำสั่งเรียบร้อย');
    fetchState();
  }

  async function moveCommand(index, direction) {
    await fetch('/api/command/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId, index, direction })
    });
    fetchState();
  }

  // Folder Picker (รองรับทั้ง Desktop Electron และ Web Browser บน Ubuntu)
  async function openFolderPicker(targetInputId) {
    folderTargetInputId = targetInputId;
    if (appState && appState.isElectron) {
      const res = await fetch('/api/pick-folder');
      const data = await res.json();
      if (data.path) {
        document.getElementById(targetInputId).value = data.path;
      }
    } else {
      document.getElementById('webFolderBrowserModal').classList.add('open');
      loadWebDirList('');
    }
  }

  async function loadWebDirList(dirPath) {
    const res = await fetch('/api/list-dirs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: dirPath })
    });
    const data = await res.json();
    if (!data.ok) return showToast('❌ ' + data.error);
    currentBrowseDir = data.current;
    currentParentDir = data.parent;
    document.getElementById('webDirCurrentPath').value = data.current;

    const listEl = document.getElementById('webDirListBox');
    if (!data.dirs || data.dirs.length === 0) {
      listEl.innerHTML = '<div style="padding:1rem; text-align:center; color:#64748b; font-size:0.8rem;">ไม่มีโฟลเดอร์ย่อย</div>';
      return;
    }
    listEl.innerHTML = data.dirs.map(d => {
      const safePath = d.fullPath.replace(/\\/g, '\\\\').replace(/'/g, '&#39;');
      return `
        <div class="row-item" style="cursor:pointer; margin-bottom:2px;" onclick="loadWebDirList('${safePath}')">
          <span style="color:#f8fafc; font-weight:600;">📁 ${d.name}</span>
          <span style="color:var(--text-muted); font-size:0.75rem;">เปิด ›</span>
        </div>
      `;
    }).join('');
  }

  function confirmWebDirSelection() {
    if (folderTargetInputId && currentBrowseDir) {
      document.getElementById(folderTargetInputId).value = currentBrowseDir;
    }
    closeModal('webFolderBrowserModal');
  }

  // Tunnel & Settings
  async function startTunnel() {
    showToast('⏳ กำลังสร้างลิงก์ Cloudflare Tunnel...');
    const res = await fetch('/api/tunnel/start', { method: 'POST' });
    const data = await res.json();
    if (data.ok) {
      showToast('🌍 เปิด Cloudflare Tunnel สำเร็จ!');
    } else {
      showToast('❌ ' + data.error);
    }
    fetchState();
  }

  async function stopTunnel() {
    await fetch('/api/tunnel/stop', { method: 'POST' });
    showToast('⏹ ปิด Cloudflare Tunnel แล้ว');
    fetchState();
  }

  async function saveRemoteSettings(testDiscord) {
    const discordWebhook = document.getElementById('discordWebhookInput').value.trim();
    const tunnelPin = document.getElementById('tunnelPinInput').value.trim();
    const res = await fetch('/api/settings/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordWebhook, tunnelPin, testDiscord })
    });
    const data = await res.json();
    if (data.ok) {
      showToast(testDiscord && discordWebhook ? '✅ บันทึกและส่งข้อความทดสอบเข้า Discord แล้ว!' : '✅ บันทึกการตั้งค่าเรียบร้อย');
    }
    fetchState();
  }

  async function finishSetupWizard(enableTunnel) {
    const discordWebhook = document.getElementById('wiz-discord').value.trim();
    const tunnelPin = document.getElementById('wiz-pin').value.trim();
    await fetch('/api/settings/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordWebhook, tunnelPin, setupCompleted: true, testDiscord: !!discordWebhook })
    });
    closeModal('setupWizardModal');
    if (enableTunnel) {
      startTunnel();
    } else {
      fetchState();
    }
  }

  async function installCloudflaredLinux() {
    showToast('🐧 กำลังติดตั้ง cloudflared บน Ubuntu/Debian กรุณารอสักครู่...');
    const res = await fetch('/api/install-cloudflared', { method: 'POST' });
    const data = await res.json();
    showToast(data.ok ? '✅ ติดตั้ง cloudflared สำเร็จ!' : '❌ ' + data.error);
  }

  async function toggleWinStartup(enable) {
    const res = await fetch('/api/win-startup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enable })
    });
    const data = await res.json();
    showToast(data.ok ? (enable ? '✅ เปิดใช้งานอัตโนมัติเมื่อเปิดเครื่องแล้ว' : '⏹ ปิดการเปิดอัตโนมัติแล้ว') : '❌ ' + data.error);
  }

  // Export / Import
  function exportConfig() {
    const blob = new Blob([JSON.stringify(appState.config, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'commands.json';
    a.click();
  }

  function importConfig(event) {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        await fetch('/api/config/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed)
        });
        showToast('✅ นำเข้าการตั้งค่าเรียบร้อยแล้ว');
        fetchState();
      } catch (err) {
        showToast('❌ ไฟล์ JSON ไม่ถูกต้อง');
      }
    };
    reader.readAsText(file);
  }

  // .env Editor
  async function loadEnvFile() {
    const res = await fetch('/api/env/read?projId=' + encodeURIComponent(appState.config.activeProjectId));
    const data = await res.json();
    document.getElementById('envEditorArea').value = data.content || '';
  }

  async function saveEnvFile() {
    const content = document.getElementById('envEditorArea').value;
    const res = await fetch('/api/env/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId, content })
    });
    const data = await res.json();
    showToast(data.ok ? '✅ บันทึกไฟล์ .env เรียบร้อย' : '❌ ' + data.error);
  }

  // Scan package.json & Git
  async function scanPackageJson() {
    const res = await fetch('/api/scan-package', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId })
    });
    const data = await res.json();
    showToast(data.ok ? `✅ นำเข้า ${data.added} คำสั่งจาก package.json สำเร็จ!` : '❌ ' + data.error);
    fetchState();
  }

  async function runGitAction(action) {
    const msg = document.getElementById('gitCommitMsg').value.trim();
    const outBox = document.getElementById('gitOutputBox');
    outBox.style.display = 'block';
    outBox.textContent = '⏳ กำลังรันคำสั่ง Git...';
    const res = await fetch('/api/git', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projId: appState.config.activeProjectId, action, msg })
    });
    const data = await res.json();
    outBox.textContent = data.output || data.error || 'เสร็จสิ้น';
  }

  // Check DB Services
  async function fetchDbServices() {
    try {
      const res = await fetch('/api/services');
      const list = await res.json();
      document.getElementById('dbPills').innerHTML = list.map(s =>
        `<span class="svc-pill"><span class="dot ${s.online ? 'on' : 'off'}"></span>${s.name} :${s.port}</span>`
      ).join('');
    } catch (e) {}
  }

  fetchState();
  fetchDbServices();
  setInterval(fetchState, 1500);
  setInterval(fetchDbServices, 10000);
</script>
</body>
</html>`;

// ============================================================================
// HTTP Server + Reverse Proxy สำหรับแต่ละโปรเจกต์ (/slug/...)
// ============================================================================
function readJsonBody(req) {
    return new Promise((resolve) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            try { resolve(JSON.parse(body || '{}')); }
            catch (e) { resolve({}); }
        });
    });
}

const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = parsedUrl.pathname;

    // 1. Endpoint ปลดล็อก PIN
    if (pathname === '/api/unlock' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = loadConfig();
        if (body.pin === cfg.settings?.tunnelPin) {
            const token = Math.random().toString(36).substring(2) + Date.now().toString(36);
            validSessions.add(token);
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Set-Cookie': `devlauncher_session=${token}; Path=/; HttpOnly`
            });
            return res.end(JSON.stringify({ ok: true }));
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false }));
    }

    // 2. ตรวจสอบสิทธิ์การเข้าถึง (PIN Lock)
    if (!isAuthorized(req)) {
        if (pathname.startsWith('/api/')) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(PIN_LOGIN_HTML);
    }

    // 3. API Routes ของ DevLauncher Pro
    if (pathname.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');

        if (pathname === '/api/state') {
            const cfg = loadConfig();
            return res.end(JSON.stringify({
                config: cfg,
                runningKeys: Object.keys(activeProcesses),
                logs: commandLogs,
                tunnelUrl: currentTunnelUrl,
                platform: process.platform,
                isElectron,
                winStartup: getWindowsStartupStatus()
            }));
        }

        if (pathname === '/api/services') {
            const svcs = await checkLocalServices();
            return res.end(JSON.stringify(svcs));
        }

        if (pathname === '/api/start' && req.method === 'POST') {
            const { projId, cmdId } = await readJsonBody(req);
            return res.end(JSON.stringify(startCommand(projId, cmdId)));
        }

        if (pathname === '/api/stop' && req.method === 'POST') {
            const { projId, cmdId } = await readJsonBody(req);
            return res.end(JSON.stringify(stopCommand(projId, cmdId)));
        }

        if (pathname === '/api/clear-log' && req.method === 'POST') {
            const { key } = await readJsonBody(req);
            if (key) commandLogs[key] = [];
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/kill-port' && req.method === 'POST') {
            const { port } = await readJsonBody(req);
            const result = await killPort(port);
            return res.end(JSON.stringify(result));
        }

        if (pathname === '/api/project/select' && req.method === 'POST') {
            const { projId } = await readJsonBody(req);
            const cfg = loadConfig();
            cfg.activeProjectId = projId;
            saveConfig(cfg);
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/project/save' && req.method === 'POST') {
            const { id, name, slug, webUrl, rootDir } = await readJsonBody(req);
            const cfg = loadConfig();
            const cleanSlug = makeSlug(slug || name, 'app');
            if (cleanSlug === 'api') {
                return res.end(JSON.stringify({ ok: false, error: 'ห้ามใช้ชื่อเส้นทาง api' }));
            }
            if (cfg.projects.some(p => p.slug === cleanSlug && p.id !== id)) {
                return res.end(JSON.stringify({ ok: false, error: `เส้นทาง /${cleanSlug} ซ้ำกับโปรเจกต์อื่น` }));
            }

            if (id) {
                const proj = cfg.projects.find(p => p.id === id);
                if (proj) {
                    proj.name = name;
                    proj.slug = cleanSlug;
                    proj.webUrl = webUrl;
                    proj.rootDir = rootDir;
                }
            } else {
                const newId = 'proj_' + Date.now();
                cfg.projects.push({
                    id: newId,
                    name,
                    slug: cleanSlug,
                    webUrl,
                    rootDir,
                    commands: []
                });
                cfg.activeProjectId = newId;
            }
            saveConfig(cfg);
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/project/delete' && req.method === 'POST') {
            const { id } = await readJsonBody(req);
            const cfg = loadConfig();
            if (cfg.projects.length <= 1) {
                return res.end(JSON.stringify({ ok: false, error: 'ไม่สามารถลบโปรเจกต์สุดท้ายได้' }));
            }
            cfg.projects = cfg.projects.filter(p => p.id !== id);
            cfg.activeProjectId = cfg.projects[0].id;
            saveConfig(cfg);
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/command/save' && req.method === 'POST') {
            const { projId, cmd } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId);
            if (!proj) return res.end(JSON.stringify({ ok: false }));
            if (cmd.id) {
                const idx = proj.commands.findIndex(c => c.id === cmd.id);
                if (idx !== -1) proj.commands[idx] = { ...proj.commands[idx], ...cmd };
            } else {
                cmd.id = 'cmd_' + Date.now();
                proj.commands.push(cmd);
            }
            saveConfig(cfg);
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/command/delete' && req.method === 'POST') {
            const { projId, cmdId } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId);
            if (proj) {
                proj.commands = proj.commands.filter(c => c.id !== cmdId);
                saveConfig(cfg);
            }
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/command/move' && req.method === 'POST') {
            const { projId, index, direction } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId);
            if (proj) {
                const newIdx = index + direction;
                if (newIdx >= 0 && newIdx < proj.commands.length) {
                    const temp = proj.commands[index];
                    proj.commands[index] = proj.commands[newIdx];
                    proj.commands[newIdx] = temp;
                    saveConfig(cfg);
                }
            }
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/tunnel/start' && req.method === 'POST') {
            const result = await startPublicTunnel();
            return res.end(JSON.stringify(result));
        }

        if (pathname === '/api/tunnel/stop' && req.method === 'POST') {
            return res.end(JSON.stringify(stopPublicTunnel()));
        }

        if (pathname === '/api/settings/save' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const cfg = loadConfig();
            if (!cfg.settings) cfg.settings = {};
            if (typeof body.discordWebhook === 'string') cfg.settings.discordWebhook = body.discordWebhook;
            if (typeof body.tunnelPin === 'string') cfg.settings.tunnelPin = body.tunnelPin;
            if (typeof body.setupCompleted === 'boolean') cfg.settings.setupCompleted = body.setupCompleted;
            saveConfig(cfg);

            if (body.testDiscord && cfg.settings.discordWebhook) {
                await sendDiscordNotification(
                    cfg.settings.discordWebhook,
                    '✅ เชื่อมต่อ Discord Webhook สำเร็จ!',
                    'ระบบ **DevLauncher Pro** พร้อมส่งลิงก์ Cloudflare Tunnel และแจ้งเตือนสถานะเซิร์ฟเวอร์เข้าห้องนี้แล้วครับ',
                    3447003
                );
            }
            return res.end(JSON.stringify({ ok: true }));
        }

        if (pathname === '/api/install-cloudflared' && req.method === 'POST') {
            const cmd = 'ARCH=$(dpkg --print-architecture) && curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" -o /tmp/cloudflared.deb && sudo dpkg -i /tmp/cloudflared.deb && rm -f /tmp/cloudflared.deb';
            exec(cmd, (err, stdout, stderr) => {
                if (err) return res.end(JSON.stringify({ ok: false, error: stderr || err.message }));
                return res.end(JSON.stringify({ ok: true }));
            });
            return;
        }

        if (pathname === '/api/win-startup' && req.method === 'POST') {
            const { enable } = await readJsonBody(req);
            return res.end(JSON.stringify(setWindowsStartup(enable)));
        }

        if (pathname === '/api/config/import' && req.method === 'POST') {
            const imported = await readJsonBody(req);
            if (imported && Array.isArray(imported.projects)) {
                saveConfig(imported);
                return res.end(JSON.stringify({ ok: true }));
            }
            return res.end(JSON.stringify({ ok: false, error: 'รูปแบบไฟล์ไม่ถูกต้อง' }));
        }

        if (pathname === '/api/pick-folder' && isElectron && dialog) {
            const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
            return res.end(JSON.stringify({ path: result.canceled ? '' : result.filePaths[0] }));
        }

        if (pathname === '/api/list-dirs' && req.method === 'POST') {
            const { dir } = await readJsonBody(req);
            const target = (!dir || dir === 'HOME') ? os.homedir() : path.resolve(dir);
            try {
                const entries = fs.readdirSync(target, { withFileTypes: true });
                const dirs = entries
                    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
                    .map(e => ({ name: e.name, fullPath: path.join(target, e.name) }))
                    .sort((a, b) => a.name.localeCompare(b.name));
                return res.end(JSON.stringify({
                    ok: true,
                    current: target,
                    parent: path.dirname(target),
                    dirs
                }));
            } catch (e) {
                return res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        }

        if (pathname === '/api/env/read') {
            const projId = parsedUrl.searchParams.get('projId');
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId) || getActiveProject(cfg);
            const envPath = path.resolve(CONFIG_DIR, proj.rootDir || './', '.env');
            const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
            return res.end(JSON.stringify({ ok: true, content }));
        }

        if (pathname === '/api/env/write' && req.method === 'POST') {
            const { projId, content } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId) || getActiveProject(cfg);
            const envPath = path.resolve(CONFIG_DIR, proj.rootDir || './', '.env');
            try {
                fs.writeFileSync(envPath, content, 'utf8');
                return res.end(JSON.stringify({ ok: true }));
            } catch (e) {
                return res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        }

        if (pathname === '/api/scan-package' && req.method === 'POST') {
            const { projId } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId) || getActiveProject(cfg);
            const pkgPath = path.resolve(CONFIG_DIR, proj.rootDir || './', 'package.json');
            if (!fs.existsSync(pkgPath)) {
                return res.end(JSON.stringify({ ok: false, error: 'ไม่พบไฟล์ package.json ในโฟลเดอร์โปรเจกต์' }));
            }
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                const scripts = pkg.scripts || {};
                let added = 0;
                for (const [k, v] of Object.entries(scripts)) {
                    const cmdStr = `npm run ${k}`;
                    if (!proj.commands.some(c => c.command === cmdStr)) {
                        proj.commands.push({
                            id: 'cmd_' + Date.now() + '_' + added,
                            category: 'web',
                            name: `Script: ${k}`,
                            command: cmdStr,
                            cwd: './',
                            url: '',
                            color: '#06b6d4',
                            delaySec: 0
                        });
                        added++;
                    }
                }
                saveConfig(cfg);
                return res.end(JSON.stringify({ ok: true, added }));
            } catch (e) {
                return res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        }

        if (pathname === '/api/git' && req.method === 'POST') {
            const { projId, action, msg } = await readJsonBody(req);
            const cfg = loadConfig();
            const proj = cfg.projects.find(p => p.id === projId) || getActiveProject(cfg);
            const cwd = path.resolve(CONFIG_DIR, proj.rootDir || './');
            let gitCmd = 'git status';
            if (action === 'pull') gitCmd = 'git pull';
            if (action === 'push') {
                const safeMsg = (msg || 'update').replace(/"/g, '\\"');
                gitCmd = `git add . && git commit -m "${safeMsg}" && git push`;
            }
            exec(gitCmd, { cwd }, (err, stdout, stderr) => {
                return res.end(JSON.stringify({
                    ok: !err,
                    output: (stdout || '') + (stderr ? '\n' + stderr : '')
                }));
            });
            return;
        }

        res.writeHead(404);
        return res.end(JSON.stringify({ ok: false, error: 'API Not Found' }));
    }

    // 4. Reverse Proxy สำหรับเส้นทาง /<project-slug>/...
    const cfg = loadConfig();
    const matchedProj = cfg.projects.find(p =>
        p.slug && p.webUrl && p.webUrl.startsWith('http') &&
        (pathname === `/${p.slug}` || pathname.startsWith(`/${p.slug}/`))
    );

    if (matchedProj) {
        if (pathname === `/${matchedProj.slug}`) {
            res.writeHead(302, { Location: `/${matchedProj.slug}/` });
            return res.end();
        }
        try {
            const targetBase = new URL(matchedProj.webUrl);
            const strippedPath = pathname.slice(matchedProj.slug.length + 1) || '/';
            const proxyReq = http.request({
                hostname: targetBase.hostname,
                port: targetBase.port || 80,
                path: strippedPath + parsedUrl.search,
                method: req.method,
                headers: { ...req.headers, host: targetBase.host }
            }, (proxyRes) => {
                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.pipe(res, { end: true });
            });

            proxyReq.on('error', () => {
                res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h3>❌ ไม่สามารถเชื่อมต่อโปรเจกต์ "${matchedProj.name}" (${matchedProj.webUrl})</h3><p>กรุณากดรันเซิร์ฟเวอร์ของโปรเจกต์นี้ใน DevLauncher Pro ก่อนครับ</p>`);
            });

            req.pipe(proxyReq, { end: true });
            return;
        } catch (e) {}
    }

    // 5. หน้าเว็บหลัก DevLauncher Pro
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_UI);
});

// เริ่มต้น Server และตรวจสอบ Auto-Start Tunnel
server.listen(PORT, () => {
    console.log(`\n💻 DevLauncher Pro พร้อมใช้งานแล้วที่: http://localhost:${PORT}`);
    const cfg = loadConfig();
    if (cfg.settings?.autoStartTunnel || process.env.AUTO_TUNNEL === '1') {
        startPublicTunnel();
    }
});

// รองรับโหมด Desktop Electron (.exe)
if (isElectron && electronApp) {
    let mainWindow = null;
    let tray = null;

    electronApp.whenReady().then(() => {
        mainWindow = new BrowserWindow({
            width: 1240,
            height: 800,
            title: 'DevLauncher Pro',
            webPreferences: { nodeIntegration: false }
        });
        mainWindow.setMenuBarVisibility(false);
        mainWindow.loadURL(`http://localhost:${PORT}`);

        mainWindow.on('close', (e) => {
            if (!electronApp.isQuitting) {
                e.preventDefault();
                mainWindow.hide();
            }
        });

        try {
            const icon = nativeImage.createEmpty();
            tray = new Tray(icon);
            tray.setToolTip('DevLauncher Pro');
            tray.setContextMenu(Menu.buildFromTemplate([
                { label: 'เปิดหน้าต่าง DevLauncher Pro', click: () => mainWindow.show() },
                { type: 'separator' },
                { label: 'ออกจากโปรแกรม', click: () => { electronApp.isQuitting = true; electronApp.quit(); } }
            ]));
            tray.on('click', () => mainWindow.show());
        } catch (e) {}
    });
}