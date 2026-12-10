const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec } = require('child_process');

let electronApp = null;
let BrowserWindow = null;
let Tray = null;
let Menu = null;
let nativeImage = null;
let Notification = null;
let dialog = null;
let mainWindow = null;
let tray = null;
let isQuitting = false;

try {
    const electron = require('electron');
    if (electron && electron.app) {
        electronApp = electron.app;
        BrowserWindow = electron.BrowserWindow;
        Tray = electron.Tray;
        Menu = electron.Menu;
        nativeImage = electron.nativeImage;
        Notification = electron.Notification;
        dialog = electron.dialog;
    }
} catch (e) {}

const PORT = 9999;
const BASE_DIR = process.env.PORTABLE_EXECUTABLE_DIR || (process.pkg ? path.dirname(process.execPath) : __dirname);
const CONFIG_PATH = path.join(BASE_DIR, 'commands.json');
let activePublicTunnelUrl = '';

// สร้างไอคอนรูปคอม 💻 แบบ SVG Base64 สำหรับทั้งหน้าต่างโปรแกรม, System Tray และ Favicon
const COMP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#6366f1"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="45" font-size="36" text-anchor="middle">💻</text></svg>`;
const COMP_ICON_DATA_URL = 'data:image/svg+xml;base64,' + Buffer.from(COMP_ICON_SVG).toString('base64');

function makeProjectSlug(name, fallbackIdx = 0) {
    const cleaned = String(name || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9ก-๙_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned || ('project-' + (fallbackIdx + 1));
}

function loadConfig() {
    if (!fs.existsSync(CONFIG_PATH)) {
        const defaultData = {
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
                    name: 'โปรเจกต์หลัก (Default)',
                    slug: 'default',
                    webUrl: 'http://localhost:3000',
                    rootDir: './',
                    description: 'ระบบเว็บแอปพลิเคชันและ API หลัก',
                    commands: [
                        { id: 'web', category: 'web', name: 'รันหน้าเว็บ (Frontend)', description: 'เปิดเซิร์ฟเวอร์หน้าบ้านสำหรับพัฒนาเว็บ (Hot Reload)', command: 'npm run dev', cwd: './', url: 'http://localhost:3000', color: '#10b981', autoRun: false, delaySec: 0 },
                        { id: 'css', category: 'web', name: 'รัน Tailwind / CSS', description: 'คอมไพล์ไฟล์ CSS อัตโนมัติเมื่อมีการแก้คลาส', command: 'npm run css', cwd: './', url: '', color: '#06b6d4', autoRun: false, delaySec: 0 },
                        { id: 'api', category: 'api', name: 'รันเซิร์ฟเวอร์ (API)', description: 'เปิดระบบหลังบ้านและเชื่อมต่อฐานข้อมูล', command: 'npm run start', cwd: './', url: 'http://localhost:8080', color: '#8b5cf6', autoRun: false, delaySec: 0 },
                        { id: 'other', category: 'other', name: 'ติดตั้งแพ็กเกจ (Install)', description: 'ดาวน์โหลดและอัปเดตไลบรารีทั้งหมดใน package.json', command: 'npm install', cwd: './', url: '', color: '#f59e0b', autoRun: false, delaySec: 0 }
                    ]
                }
            ]
        };
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultData, null, 2), 'utf8');
        return defaultData;
    }
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        if (Array.isArray(raw)) {
            const migrated = {
                activeProjectId: 'proj_default',
                settings: { discordWebhook: '', tunnelPin: '', crashAlert: true, setupCompleted: true, autoStartTunnel: false },
                projects: [{ id: 'proj_default', name: 'โปรเจกต์หลัก', slug: 'default', webUrl: 'http://localhost:3000', rootDir: './', description: '', commands: raw }]
            };
            saveConfig(migrated);
            return migrated;
        }
        if (!raw.settings) raw.settings = { discordWebhook: '', tunnelPin: '', crashAlert: true, setupCompleted: true, autoStartTunnel: false };
        if (raw.settings.crashAlert === undefined) raw.settings.crashAlert = true;
        if (raw.settings.setupCompleted === undefined) raw.settings.setupCompleted = true;
        if (raw.settings.autoStartTunnel === undefined) raw.settings.autoStartTunnel = false;
        raw.projects.forEach((p, i) => {
            if (!p.rootDir) p.rootDir = './';
            if (p.description === undefined) p.description = '';
            if (!p.slug) p.slug = makeProjectSlug(p.name, i);
            if (p.webUrl === undefined) {
                const webCmd = (p.commands || []).find(c => c.url && c.url.startsWith('http'));
                p.webUrl = webCmd ? webCmd.url : '';
            }
            (p.commands || []).forEach(c => {
                if (c.description === undefined) c.description = '';
                if (c.delaySec === undefined) c.delaySec = 0;
            });
        });
        return raw;
    } catch (e) {
        return { activeProjectId: 'proj_default', settings: { discordWebhook: '', tunnelPin: '', crashAlert: true, setupCompleted: true, autoStartTunnel: false }, projects: [{ id: 'proj_default', name: 'โปรเจกต์หลัก', slug: 'default', webUrl: '', rootDir: './', description: '', commands: [] }] };
    }
}

function saveConfig(data) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2), 'utf8');
}

function getActiveProject(cfg) {
    let proj = cfg.projects.find(p => p.id === cfg.activeProjectId);
    if (!proj && cfg.projects.length > 0) {
        proj = cfg.projects[0];
        cfg.activeProjectId = proj.id;
    }
    return proj;
}

function getProjectBasePath(proj) {
    return path.resolve(BASE_DIR, (proj && proj.rootDir) ? proj.rootDir : './');
}

let appConfig = loadConfig();
const runningProcesses = {};
const manualStoppedIds = new Set();
const logs = { git_console: [], tunnel_console: [] };
const healthStatus = {};
const dbServicesStatus = { MySQL: false, PostgreSQL: false, MongoDB: false, Redis: false, Docker: false };
const customTerminals = [];

function addLog(id, text) {
    if (!logs[id]) logs[id] = [];
    const time = new Date().toLocaleTimeString('th-TH');
    logs[id].push(`[${time}] ${text}`);
    if (logs[id].length > 350) logs[id].shift();
}

function notifyDesktop(title, body) {
    if (Notification && Notification.isSupported()) {
        new Notification({ title, body }).show();
    }
}

function startCommand(id) {
    appConfig = loadConfig();
    const proj = getActiveProject(appConfig);
    if (!proj) return { success: false };

    if (runningProcesses[id]) return { success: false, message: 'กำลังทำงานอยู่แล้ว' };
    const cmdConfig = proj.commands.find(c => c.id === id);
    if (!cmdConfig) return { success: false, message: 'ไม่พบคำสั่ง' };

    manualStoppedIds.delete(id);
    const projRoot = getProjectBasePath(proj);
    const targetDir = path.resolve(projRoot, cmdConfig.cwd || './');
    addLog(id, `▶ เริ่มทำงาน: ${cmdConfig.command} (โฟลเดอร์: ${targetDir})`);

    try {
        const child = spawn(cmdConfig.command, {
            cwd: targetDir,
            shell: true,
            env: { ...process.env, FORCE_COLOR: '1' }
        });
        runningProcesses[id] = child;

        child.stdout.on('data', (data) => addLog(id, data.toString().trim()));
        child.stderr.on('data', (data) => addLog(id, `⚠ ${data.toString().trim()}`));
        child.on('close', (code) => {
            addLog(id, `⏹ จบการทำงาน (Exit Code: ${code})`);
            const wasManualStop = manualStoppedIds.has(id);
            manualStoppedIds.delete(id);

            if (runningProcesses[id]) {
                notifyDesktop(
                    code === 0 ? `✅ เสร็จสิ้น: ${cmdConfig.name}` : `❌ หยุดทำงาน: ${cmdConfig.name}`,
                    `คำสั่ง "${cmdConfig.command}" จบการทำงาน (Code: ${code})`
                );

                // แจ้งเตือนเข้า Discord เมื่อ Server ล่มกะทันหัน (Crash Alert)
                if (code !== 0 && !wasManualStop && appConfig.settings && appConfig.settings.crashAlert && appConfig.settings.discordWebhook) {
                    const lastLines = (logs[id] || []).slice(-4).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
                    sendDiscordNotification(
                        `🚨 **แจ้งเตือนเซิร์ฟเวอร์หยุดทำงานกะทันหัน (Crash Alert)!**\n` +
                        `• **โปรเจกต์:** ${proj.name}\n` +
                        `• **คำสั่ง:** ${cmdConfig.name} (\`${cmdConfig.command}\`)\n` +
                        `• **Exit Code:** \`${code}\`\n` +
                        `\`\`\`\n${lastLines}\n\`\`\``
                    );
                }
            }
            delete runningProcesses[id];
        });
        child.on('error', (err) => {
            addLog(id, `❌ Error: ${err.message}`);
            delete runningProcesses[id];
        });
        return { success: true };
    } catch (err) {
        addLog(id, `❌ ไม่สามารถรันคำสั่งได้: ${err.message}`);
        return { success: false, message: err.message };
    }
}

function stopCommand(id) {
    const child = runningProcesses[id];
    if (!child) return { success: false };

    manualStoppedIds.add(id);
    delete runningProcesses[id];
    if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', child.pid, '/f', '/t']);
    } else {
        child.kill('SIGINT');
    }
    addLog(id, '⏹ สั่งหยุดการทำงานโดยผู้ใช้');
    return { success: true };
}

function stopAllCommands() {
    Object.keys(runningProcesses).forEach(id => stopCommand(id));
}

function createCustomTerminal() {
    appConfig = loadConfig();
    const proj = getActiveProject(appConfig);
    const projRoot = getProjectBasePath(proj);
    const num = customTerminals.length + 1;
    const termId = 'term_custom_' + Date.now();
    const termInfo = {
        id: termId,
        name: `Terminal #${num}`,
        cwd: projRoot
    };
    customTerminals.push(termInfo);
    logs[termId] = [`💻 เปิดหน้าต่าง ${termInfo.name} พร้อมใช้งาน (โฟลเดอร์: ${projRoot})`, `💡 พิมพ์คำสั่งที่ช่องด้านล่างแล้วกด Enter เพื่อรันได้เลยครับ`];
    return termInfo;
}

function runInCustomTerminal(termId, rawCmd) {
    const cmdText = (rawCmd || '').trim();
    if (!cmdText) return { success: false, message: 'กรุณาพิมพ์คำสั่ง' };

    let termInfo = customTerminals.find(t => t.id === termId);
    if (!termInfo) {
        termInfo = createCustomTerminal();
        termId = termInfo.id;
    }

    if (runningProcesses[termId]) {
        try {
            runningProcesses[termId].stdin.write(cmdText + '\n');
            addLog(termId, `> ${cmdText}`);
            return { success: true, termId };
        } catch (e) {
            return { success: false, message: 'มีคำสั่งกำลังทำงานอยู่ กรุณากดหยุดก่อน' };
        }
    }

    if (cmdText.toLowerCase().startsWith('cd ')) {
        const subDir = cmdText.slice(3).trim().replace(/^["']|["']$/g, '');
        const nextPath = path.resolve(termInfo.cwd, subDir);
        if (fs.existsSync(nextPath) && fs.statSync(nextPath).isDirectory()) {
            termInfo.cwd = nextPath;
            addLog(termId, `$ ${cmdText}`);
            addLog(termId, `📂 เปลี่ยนโฟลเดอร์ไปยัง: ${termInfo.cwd}`);
        } else {
            addLog(termId, `$ ${cmdText}`);
            addLog(termId, `❌ ไม่พบโฟลเดอร์: ${nextPath}`);
        }
        return { success: true, termId };
    }

    addLog(termId, `📂 ${termInfo.cwd}`);
    addLog(termId, `$ ${cmdText}`);

    try {
        const child = spawn(cmdText, {
            cwd: termInfo.cwd,
            shell: true,
            env: { ...process.env, FORCE_COLOR: '1' }
        });
        runningProcesses[termId] = child;

        child.stdout.on('data', (data) => addLog(termId, data.toString().trim()));
        child.stderr.on('data', (data) => addLog(termId, `⚠ ${data.toString().trim()}`));
        child.on('close', (code) => {
            addLog(termId, `⏹ จบคำสั่ง (Exit Code: ${code})`);
            delete runningProcesses[termId];
        });
        child.on('error', (err) => {
            addLog(termId, `❌ Error: ${err.message}`);
            delete runningProcesses[termId];
        });
        return { success: true, termId };
    } catch (err) {
        addLog(termId, `❌ ไม่สามารถรันคำสั่งได้: ${err.message}`);
        return { success: false, message: err.message };
    }
}

function killPort(portNum, callback) {
    const p = parseInt(portNum, 10);
    if (!p || p < 1 || p > 65535) return callback({ success: false, message: 'เลขพอร์ตไม่ถูกต้อง' });

    if (process.platform === 'win32') {
        exec(`netstat -ano | findstr :${p}`, (err, stdout) => {
            if (!stdout) return callback({ success: false, message: `ไม่พบโปรแกรมที่ใช้งานพอร์ต ${p}` });
            const lines = stdout.trim().split('\n');
            const pids = new Set();
            lines.forEach(line => {
                const parts = line.trim().split(/\s+/);
                const pid = parts[parts.length - 1];
                if (pid && !isNaN(pid) && pid !== '0') pids.add(pid);
            });
            if (pids.size === 0) return callback({ success: false, message: `ไม่พบ Process บนพอร์ต ${p}` });
            pids.forEach(pid => exec(`taskkill /PID ${pid} /F`));
            setTimeout(() => {
                callback({ success: true, message: `เคลียร์พอร์ต ${p} เรียบร้อยแล้ว (PID: ${[...pids].join(', ')})` });
            }, 350);
        });
    } else {
        exec(`lsof -ti:${p} | xargs kill -9`, (err) => {
            if (err) return callback({ success: false, message: `ไม่พบ Process บนพอร์ต ${p}` });
            callback({ success: true, message: `เคลียร์พอร์ต ${p} เรียบร้อยแล้ว` });
        });
    }
}

function openTarget(cwd, type, url) {
    const proj = getActiveProject(appConfig);
    const projRoot = getProjectBasePath(proj);
    const targetDir = path.resolve(projRoot, cwd || './');
    if (type === 'folder') {
        const cmd = process.platform === 'win32' ? `explorer "${targetDir}"` : (process.platform === 'darwin' ? `open "${targetDir}"` : `xdg-open "${targetDir}"`);
        exec(cmd);
    } else if (type === 'vscode') {
        exec(`code "${targetDir}"`);
    } else if (type === 'url' && url) {
        const cmd = process.platform === 'win32' ? `start "" "${url}"` : (process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`);
        exec(cmd);
    }
}

function readEnvFile(relPath = '.env') {
    const proj = getActiveProject(appConfig);
    const target = path.resolve(getProjectBasePath(proj), relPath);
    if (!fs.existsSync(target)) return { exists: false, content: '' };
    return { exists: true, content: fs.readFileSync(target, 'utf8') };
}

function writeEnvFile(relPath = '.env', content = '') {
    const proj = getActiveProject(appConfig);
    const target = path.resolve(getProjectBasePath(proj), relPath);
    fs.writeFileSync(target, content, 'utf8');
    return { success: true };
}

function scanPackageJson(relDir = './') {
    const proj = getActiveProject(appConfig);
    const pkgPath = path.resolve(getProjectBasePath(proj), relDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return { success: false, message: 'ไม่พบไฟล์ package.json ในโฟลเดอร์นี้' };
    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const scripts = pkg.scripts || {};
        return { success: true, scripts };
    } catch (e) {
        return { success: false, message: 'อ่านไฟล์ package.json ไม่สำเร็จ' };
    }
}

function runGitAction(action, commitMsg, callback) {
    const proj = getActiveProject(appConfig);
    const projRoot = getProjectBasePath(proj);
    let gitCmd = 'git status';
    if (action === 'pull') gitCmd = 'git pull';
    else if (action === 'push') {
        const safeMsg = (commitMsg || 'Update code').replace(/"/g, '\\"');
        gitCmd = `git add . && git commit -m "${safeMsg}" && git push`;
    }
    addLog('git_console', `▶ รันคำสั่ง: ${gitCmd} (ใน ${projRoot})`);
    exec(gitCmd, { cwd: projRoot }, (err, stdout, stderr) => {
        if (stdout) addLog('git_console', stdout.trim());
        if (stderr) addLog('git_console', stderr.trim());
        if (err) addLog('git_console', `❌ Error: ${err.message}`);
        else addLog('git_console', `✅ เสร็จสิ้นคำสั่ง Git (${action})`);
        callback({ success: !err });
    });
}

function inspectActiveProject() {
    appConfig = loadConfig();
    const proj = getActiveProject(appConfig);
    if (!proj) return { exists: false };

    const projRoot = getProjectBasePath(proj);
    if (!fs.existsSync(projRoot)) {
        return { exists: false, rootPath: projRoot, project: proj };
    }

    let pkgInfo = null;
    const pkgPath = path.join(projRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            pkgInfo = {
                name: pkg.name || proj.name,
                version: pkg.version || '-',
                description: pkg.description || '',
                scripts: pkg.scripts || {},
                dependencies: Object.keys(pkg.dependencies || {}),
                devDependencies: Object.keys(pkg.devDependencies || {})
            };
        } catch (e) {}
    }

    const mdFiles = [];
    const topItems = [];
    try {
        const entries = fs.readdirSync(projRoot, { withFileTypes: true });
        entries.forEach(entry => {
            if (entry.name === 'node_modules' || entry.name === '.git') return;
            topItems.push({ name: entry.name, isDir: entry.isDirectory() });
            if (!entry.isDirectory() && entry.name.toLowerCase().endsWith('.md')) {
                mdFiles.push(entry.name);
            } else if (entry.isDirectory()) {
                try {
                    const subEntries = fs.readdirSync(path.join(projRoot, entry.name), { withFileTypes: true });
                    subEntries.forEach(sub => {
                        if (!sub.isDirectory() && sub.name.toLowerCase().endsWith('.md')) {
                            mdFiles.push(`${entry.name}/${sub.name}`);
                        }
                    });
                } catch (e) {}
            }
        });
    } catch (e) {}

    const allDeps = pkgInfo ? [...pkgInfo.dependencies, ...pkgInfo.devDependencies] : [];
    const stack = [];
    if (allDeps.includes('next')) stack.push('Next.js');
    if (allDeps.includes('react')) stack.push('React');
    if (allDeps.includes('vue')) stack.push('Vue.js');
    if (allDeps.includes('express')) stack.push('Express API');
    if (allDeps.includes('@nestjs/core')) stack.push('NestJS API');
    if (allDeps.includes('tailwindcss')) stack.push('Tailwind CSS');
    if (allDeps.includes('prisma') || allDeps.includes('@prisma/client')) stack.push('Prisma ORM');
    if (allDeps.includes('mongoose')) stack.push('MongoDB');
    if (allDeps.includes('mysql2') || allDeps.includes('mysql')) stack.push('MySQL');
    if (allDeps.includes('typescript')) stack.push('TypeScript');
    if (fs.existsSync(path.join(projRoot, 'docker-compose.yml'))) stack.push('Docker');
    if (fs.existsSync(path.join(projRoot, 'requirements.txt'))) stack.push('Python');

    return {
        exists: true,
        rootPath: projRoot,
        project: proj,
        pkgInfo,
        mdFiles,
        topItems: topItems.sort((a, b) => Number(b.isDir) - Number(a.isDir)),
        stack
    };
}

function readMarkdownFile(relFile) {
    const proj = getActiveProject(appConfig);
    const projRoot = getProjectBasePath(proj);
    const target = path.resolve(projRoot, relFile);
    if (!target.startsWith(projRoot) || !fs.existsSync(target)) {
        return { success: false, message: 'ไม่พบไฟล์ Markdown นี้' };
    }
    return { success: true, fileName: relFile, content: fs.readFileSync(target, 'utf8') };
}

function checkSinglePortOpen(port) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(700);
        socket.once('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.once('timeout', () => {
            socket.destroy();
            resolve(false);
        });
        socket.once('error', () => {
            socket.destroy();
            resolve(false);
        });
        socket.connect(port, '127.0.0.1');
    });
}

async function checkDatabasesHealth() {
    const targets = [
        { name: 'MySQL', port: 3306 },
        { name: 'PostgreSQL', port: 5432 },
        { name: 'MongoDB', port: 27017 },
        { name: 'Redis', port: 6379 },
        { name: 'Docker', port: 2375 }
    ];
    for (const t of targets) {
        dbServicesStatus[t.name] = await checkSinglePortOpen(t.port);
    }
}

function checkAllUrlsHealth() {
    const proj = getActiveProject(appConfig);
    if (proj) {
        proj.commands.forEach(c => {
            if (!c.url || !c.url.startsWith('http')) {
                delete healthStatus[c.id];
                return;
            }
            try {
                const client = c.url.startsWith('https') ? https : http;
                const req = client.get(c.url, { timeout: 1500 }, (res) => {
                    healthStatus[c.id] = res.statusCode;
                    res.resume();
                });
                req.on('error', () => { healthStatus[c.id] = 0; });
                req.on('timeout', () => { req.destroy(); healthStatus[c.id] = 0; });
            } catch (e) {
                healthStatus[c.id] = 0;
            }
        });
    }
    checkDatabasesHealth();
}
setInterval(checkAllUrlsHealth, 3500);
checkAllUrlsHealth();

function proxyApiRequest({ method, targetUrl, headersStr, bodyStr }, callback) {
    try {
        const parsed = new URL(targetUrl);
        const client = parsed.protocol === 'https:' ? https : http;
        let headers = {};
        if (headersStr) {
            try { headers = JSON.parse(headersStr); } catch (e) {}
        }
        if (bodyStr && !headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
        }
        const startTime = Date.now();
        const req = client.request(parsed, { method: method || 'GET', headers, timeout: 8000 }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                callback({
                    success: true,
                    status: res.statusCode,
                    timeMs: Date.now() - startTime,
                    headers: res.headers,
                    body: data
                });
            });
        });
        req.on('error', (err) => callback({ success: false, error: err.message }));
        if (bodyStr && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            req.write(bodyStr);
        }
        req.end();
    } catch (e) {
        callback({ success: false, error: 'URL ไม่ถูกต้อง: ' + e.message });
    }
}

function sendDiscordNotification(messageText, callback) {
    appConfig = loadConfig();
    const webhookUrl = (appConfig.settings && appConfig.settings.discordWebhook || '').trim();
    if (!webhookUrl) {
        if (callback) callback({ success: false, message: 'ยังไม่ได้ตั้งค่า Discord Webhook URL' });
        return;
    }
    try {
        const parsed = new URL(webhookUrl);
        const client = parsed.protocol === 'https:' ? https : http;
        const payload = JSON.stringify({
            username: '💻 DevLauncher Pro',
            content: messageText
        });
        const req = client.request(parsed, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 8000
        }, (res) => {
            res.resume();
            if (res.statusCode >= 200 && res.statusCode < 300) {
                if (callback) callback({ success: true, message: 'ส่งแจ้งเตือนเข้า Discord เรียบร้อยแล้ว!' });
            } else {
                if (callback) callback({ success: false, message: `Discord ตอบกลับ Error (${res.statusCode})` });
            }
        });
        req.on('error', (err) => {
            if (callback) callback({ success: false, message: 'ส่ง Discord ไม่สำเร็จ: ' + err.message });
        });
        req.write(payload);
        req.end();
    } catch (e) {
        if (callback) callback({ success: false, message: 'รูปแบบ Discord Webhook URL ไม่ถูกต้อง' });
    }
}

function startPublicTunnel(targetPortOrUrl) {
    let port = String(PORT);
    if (targetPortOrUrl && /^\d+$/.test(String(targetPortOrUrl).trim())) {
        port = String(targetPortOrUrl).trim();
    } else if (targetPortOrUrl) {
        try {
            const u = new URL(targetPortOrUrl);
            port = u.port || (u.protocol === 'https:' ? '443' : '80');
        } catch (e) {}
    }

    if (runningProcesses['tunnel_console']) {
        stopCommand('tunnel_console');
    }
    activePublicTunnelUrl = '';
    addLog('tunnel_console', `🌍 กำลังสร้าง Single Cloudflare Tunnel URL สำหรับพอร์ต ${port} (รองรับลิงก์แยกตาม /ชื่อโปรเจกต์)...`);
    const tunnelCmd = `cloudflared tunnel --url http://localhost:${port} || npx --yes localtunnel --port ${port}`;
    const child = spawn(tunnelCmd, { cwd: BASE_DIR, shell: true });
    runningProcesses['tunnel_console'] = child;

    let sentDiscordForThisSession = false;
    const handleTunnelOutput = (rawChunk) => {
        const text = rawChunk.toString().trim();
        addLog('tunnel_console', text);
        if (!sentDiscordForThisSession) {
            const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.(trycloudflare\.com|loca\.lt)/i);
            if (match) {
                sentDiscordForThisSession = true;
                const publicUrl = match[0];
                activePublicTunnelUrl = publicUrl;
                appConfig = loadConfig();

                const projLinks = [];
                (appConfig.projects || []).forEach(p => {
                    if (p.webUrl && p.slug) {
                        projLinks.push(`• **${p.name}**: ${publicUrl}/${encodeURIComponent(p.slug)}/`);
                    }
                });

                addLog('tunnel_console', `🔗 ลิงก์ควบคุมหลัก: ${publicUrl}`);
                if (projLinks.length > 0) {
                    addLog('tunnel_console', `📂 ลิงก์โปรเจกต์ย่อยภายใต้ Tunnel เดียว:\n` + projLinks.map(l => l.replace(/\*\*/g, '')).join('\n'));
                }

                if (appConfig.settings && appConfig.settings.discordWebhook) {
                    const pinNote = appConfig.settings.tunnelPin ? `\n🔒 **รหัส PIN เข้าใช้งานหน้าควบคุม:** \`${appConfig.settings.tunnelPin}\`` : '';
                    const projSection = projLinks.length > 0
                        ? `\n\n🌐 **ลิงก์เข้าหน้าเว็บแต่ละโปรเจกต์ (Tunnel เดียว):**\n${projLinks.join('\n')}`
                        : '';
                    sendDiscordNotification(`💻 **DevLauncher Pro (Single Cloudflare Tunnel)**\n🎛️ หน้าควบคุมหลัก: ${publicUrl}${pinNote}${projSection}`, (res) => {
                        addLog('tunnel_console', res.success ? `💬 ${res.message}` : `⚠️ ${res.message}`);
                        if (res.success) notifyDesktop('💬 ส่งลิงก์ Tunnel เข้า Discord แล้ว', publicUrl);
                    });
                }
            }
        }
    };

    child.stdout.on('data', handleTunnelOutput);
    child.stderr.on('data', handleTunnelOutput);
    child.on('close', () => {
        activePublicTunnelUrl = '';
        addLog('tunnel_console', '⏹ ปิดการเชื่อมต่อ Public Tunnel แล้ว');
        delete runningProcesses['tunnel_console'];
    });
    return { success: true };
}

function proxyProjectWebRequest(req, res, proj, subPathWithQuery) {
    try {
        const targetBase = new URL(proj.webUrl);
        const client = targetBase.protocol === 'https:' ? https : http;
        const forwardPath = subPathWithQuery.startsWith('/') ? subPathWithQuery : '/' + subPathWithQuery;

        const headers = { ...req.headers };
        headers.host = targetBase.host;
        delete headers['accept-encoding'];

        const proxyReq = client.request({
            hostname: targetBase.hostname,
            port: targetBase.port || (targetBase.protocol === 'https:' ? 443 : 80),
            path: forwardPath,
            method: req.method,
            headers,
            timeout: 15000
        }, (proxyRes) => {
            const contentType = proxyRes.headers['content-type'] || '';
            const resHeaders = { ...proxyRes.headers };
            delete resHeaders['content-length'];

            if (resHeaders.location && resHeaders.location.startsWith('/')) {
                resHeaders.location = `/${proj.slug}${resHeaders.location}`;
            }

            if (contentType.includes('text/html')) {
                let htmlChunks = [];
                proxyRes.on('data', c => htmlChunks.push(c));
                proxyRes.on('end', () => {
                    let html = Buffer.concat(htmlChunks).toString('utf8');
                    const prefix = `/${proj.slug}`;
                    if (html.includes('<head>')) {
                        html = html.replace('<head>', `<head><base href="${prefix}/">`);
                    }
                    html = html.replace(/(href|src|action)=["']\/(?!\/)/gi, `$1="${prefix}/`);
                    res.writeHead(proxyRes.statusCode || 200, resHeaders);
                    res.end(html);
                });
            } else {
                res.writeHead(proxyRes.statusCode || 200, resHeaders);
                proxyRes.pipe(res);
            }
        });

        proxyReq.on('error', (err) => {
            res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`
                <div style="font-family:sans-serif;background:#0b0f19;color:#f8fafc;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:20px;">
                    <h2 style="color:#f87171;">⚠️ เว็บของโปรเจกต์ "${proj.name}" ยังไม่เปิดทำงาน</h2>
                    <p style="color:#94a3b8;">ปลายทาง <code>${proj.webUrl}</code> ไม่ตอบสนอง (${err.message})</p>
                    <p style="color:#38bdf8;">กรุณากดรันคำสั่งของโปรเจกต์นี้ใน DevLauncher Pro ก่อนครับ</p>
                </div>
            `);
        });

        req.pipe(proxyReq);
    } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Proxy Error: ' + e.message);
    }
}

function getWindowsStartupStatus(callback) {
    if (process.platform !== 'win32') return callback({ supported: false, enabled: false });
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    exec(`reg query "${regKey}" /v DevLauncherPro`, (err, stdout) => {
        callback({ supported: true, enabled: !err && stdout.includes('DevLauncherPro') });
    });
}

function setWindowsStartup(enable, callback) {
    if (process.platform !== 'win32') return callback({ success: false, message: 'รองรับเฉพาะ Windows' });
    const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    if (enable) {
        const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
        const launchCmd = electronApp ? `"${exePath}"` : `"${process.execPath}" "${__filename}"`;
        exec(`reg add "${regKey}" /v DevLauncherPro /t REG_SZ /d "${launchCmd.replace(/"/g, '\\"')}" /f`, (err) => {
            if (err) return callback({ success: false, message: 'ตั้งค่าไม่สำเร็จ: ' + err.message });
            callback({ success: true, message: 'เปิดใช้งาน: เปิดโปรแกรมอัตโนมัติเมื่อเปิดเครื่อง Windows แล้ว' });
        });
    } else {
        exec(`reg delete "${regKey}" /v DevLauncherPro /f`, () => {
            callback({ success: true, message: 'ปิดการเปิดโปรแกรมอัตโนมัติเมื่อเปิดเครื่องแล้ว' });
        });
    }
}

function installCloudflaredLinux(callback) {
    if (process.platform !== 'linux') {
        return callback({ success: false, message: 'ฟังก์ชันนี้สำหรับ Ubuntu / Debian Linux เท่านั้น' });
    }
    addLog('tunnel_console', '🐧 กำลังตรวจสอบและติดตั้ง cloudflared บน Ubuntu / Debian...');
    const installScript = `
        if command -v cloudflared >/dev/null 2>&1; then
            echo "ALREADY_INSTALLED"
        else
            ARCH=$(dpkg --print-architecture 2>/dev/null || echo "amd64")
            curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-\${ARCH}.deb" -o /tmp/cloudflared.deb &&
            (sudo dpkg -i /tmp/cloudflared.deb || dpkg -i /tmp/cloudflared.deb) &&
            rm -f /tmp/cloudflared.deb
        fi
    `;
    exec(installScript, (err, stdout, stderr) => {
        if (stdout && stdout.includes('ALREADY_INSTALLED')) {
            addLog('tunnel_console', '✅ มี cloudflared ติดตั้งอยู่ในเครื่องเรียบร้อยแล้ว');
            return callback({ success: true, message: 'มี cloudflared ติดตั้งในเครื่องแล้ว พร้อมใช้งาน!' });
        }
        if (err) {
            addLog('tunnel_console', `❌ ติดตั้ง cloudflared ไม่สำเร็จ: ${stderr || err.message}`);
            return callback({ success: false, message: 'ติดตั้งไม่สำเร็จ (อาจต้องใช้สิทธิ์ sudo): ' + err.message });
        }
        addLog('tunnel_console', '✅ ติดตั้ง cloudflared บน Ubuntu / Debian สำเร็จแล้ว!');
        callback({ success: true, message: '✅ ติดตั้ง cloudflared สำเร็จแล้ว!' });
    });
}

function getSystemStats() {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMemPercent = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const load = os.loadavg()[0];
    return {
        ramPercent: usedMemPercent,
        ramUsedGB: ((totalMem - freeMem) / (1024 ** 3)).toFixed(1),
        ramTotalGB: (totalMem / (1024 ** 3)).toFixed(1),
        cpuLoad: load.toFixed(2)
    };
}

const HTML_UI = `
<!DOCTYPE html>
<html lang="th">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>💻 DevLauncher Pro</title>
    <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>💻</text></svg>">
    <style>
        :root {
            --bg-main: #0b0f19;
            --bg-panel: #121826;
            --bg-card: #192234;
            --bg-hover: #212d44;
            --border: rgba(148, 163, 184, 0.15);
            --accent: #38bdf8;
            --text-main: #f8fafc;
            --text-muted: #94a3b8;
        }
        * { box-sizing: border-box; font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }
        body {
            margin: 0;
            height: 100vh;
            background: var(--bg-main);
            color: var(--text-main);
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }

        header {
            min-height: 54px;
            padding: 6px 16px;
            background: var(--bg-panel);
            border-bottom: 1px solid var(--border);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .brand-area { display: flex; align-items: center; gap: 10px; }
        .brand-logo {
            width: 34px; height: 34px; border-radius: 9px;
            background: linear-gradient(135deg, #38bdf8, #6366f1);
            display: flex; align-items: center; justify-content: center;
            font-size: 1.15rem; flex-shrink: 0;
            box-shadow: 0 2px 10px rgba(56, 189, 248, 0.3);
        }
        .app-name-badge {
            font-weight: 800;
            font-size: 0.92rem;
            color: var(--text-main);
            letter-spacing: 0.2px;
            white-space: nowrap;
        }
        .proj-selector {
            display: flex; align-items: center; gap: 4px;
            background: var(--bg-main); border: 1px solid var(--border);
            padding: 4px 10px; border-radius: 8px;
        }
        .proj-selector select {
            background: transparent; border: none; color: var(--text-main);
            font-weight: 600; font-size: 0.88rem; outline: none; cursor: pointer;
            max-width: 180px;
        }
        .proj-selector select option { background: var(--bg-panel); color: white; }

        .top-desktop-nav {
            display: flex;
            align-items: center;
            gap: 4px;
            background: var(--bg-main);
            padding: 4px;
            border-radius: 9px;
            border: 1px solid var(--border);
        }
        .top-nav-btn {
            background: transparent;
            border: 1px solid transparent;
            color: var(--text-muted);
            padding: 5px 9px;
            border-radius: 6px;
            font-size: 0.78rem;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
            transition: 0.15s;
        }
        .top-nav-btn:hover { color: white; background: rgba(255, 255, 255, 0.06); }
        .top-nav-btn.active {
            background: rgba(56, 189, 248, 0.18);
            color: var(--accent);
            border-color: rgba(56, 189, 248, 0.4);
        }

        .header-btns { display: flex; align-items: center; gap: 8px; }
        .btn {
            padding: 7px 12px; border-radius: 8px; border: 1px solid transparent;
            font-size: 0.8rem; font-weight: 600; cursor: pointer;
            display: inline-flex; align-items: center; gap: 6px;
            transition: 0.15s; white-space: nowrap;
        }
        .btn-primary { background: #2563eb; color: white; }
        .btn-primary:hover { background: #3b82f6; }
        .btn-term { background: rgba(16, 185, 129, 0.16); color: #34d399; border-color: rgba(16, 185, 129, 0.35); }
        .btn-term:hover { background: #10b981; color: #051b14; }
        .btn-danger { background: rgba(239, 68, 68, 0.14); color: #f87171; border-color: rgba(239, 68, 68, 0.3); }
        .btn-danger:hover { background: #ef4444; color: white; }
        .btn-more { background: rgba(255, 255, 255, 0.06); color: var(--text-main); border-color: var(--border); }
        .btn-more:hover, .btn-more.active { background: rgba(56, 189, 248, 0.15); border-color: var(--accent); color: var(--accent); }
        .btn-ghost { background: rgba(255, 255, 255, 0.05); color: var(--text-main); border-color: var(--border); }
        .btn-ghost:hover { background: rgba(255, 255, 255, 0.12); }

        .icon-btn {
            background: transparent; border: none; color: var(--text-muted);
            cursor: pointer; padding: 4px 6px; border-radius: 6px; font-size: 0.85rem;
        }
        .icon-btn:hover { background: rgba(255, 255, 255, 0.1); color: white; }

        .tools-popup-backdrop {
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.72);
            backdrop-filter: blur(4px);
            display: none;
            justify-content: center;
            align-items: center;
            z-index: 800;
            padding: 18px;
        }
        .tools-popup-backdrop.open { display: flex; }

        .tools-popup-box {
            background: var(--bg-panel);
            border: 1px solid rgba(56, 189, 248, 0.25);
            border-radius: 14px;
            width: 100%;
            max-width: 920px;
            max-height: 85vh;
            display: flex;
            flex-direction: column;
            box-shadow: 0 24px 60px rgba(0, 0, 0, 0.75);
            overflow: hidden;
            transition: max-width 0.15s ease;
        }
        .tools-popup-box.vertical-compact {
            max-width: 540px;
        }
        .tools-popup-header {
            padding: 12px 16px;
            background: rgba(11, 15, 25, 0.65);
            border-bottom: 1px solid var(--border);
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 10px;
        }
        .tools-popup-title {
            font-size: 0.98rem;
            font-weight: 700;
            color: var(--accent);
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .tools-popup-body {
            padding: 16px 18px;
            overflow-y: auto;
            flex: 1;
        }

        .mobile-menu-grid {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
        .mobile-menu-card {
            display: flex;
            align-items: center;
            justify-content: space-between;
            background: var(--bg-card);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 12px 14px;
            color: var(--text-main);
            cursor: pointer;
            text-align: left;
            transition: 0.15s;
        }
        .mobile-menu-card:hover {
            background: var(--bg-hover);
            border-color: var(--accent);
        }
        .mobile-menu-card-left {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        .mobile-menu-icon {
            font-size: 1.35rem;
            width: 36px;
            height: 36px;
            border-radius: 8px;
            background: rgba(56, 189, 248, 0.12);
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .mobile-menu-title {
            font-weight: 700;
            font-size: 0.92rem;
            color: #f8fafc;
        }
        .mobile-menu-sub {
            font-size: 0.75rem;
            color: var(--text-muted);
            margin-top: 2px;
        }

        .vertical-stack {
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        .desktop-grid-2 {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
            gap: 12px;
        }
        .desktop-grid-3 {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
            gap: 12px;
        }

        .workspace {
            flex: 1;
            display: flex;
            overflow: hidden;
            position: relative;
        }

        .left-panel {
            width: 430px;
            min-width: 350px;
            background: var(--bg-panel);
            border-right: 1px solid var(--border);
            display: flex;
            flex-direction: column;
            padding: 14px;
            gap: 12px;
        }
        .cat-bar {
            display: flex;
            background: var(--bg-main);
            padding: 4px;
            border-radius: 9px;
            border: 1px solid var(--border);
        }
        .cat-btn {
            flex: 1; border: none; background: transparent; color: var(--text-muted);
            padding: 6px 4px; border-radius: 6px; font-size: 0.78rem; font-weight: 600;
            cursor: pointer; transition: 0.15s;
        }
        .cat-btn.active { background: var(--accent); color: #090d16; }

        .list-meta {
            display: flex; justify-content: space-between; align-items: center;
            font-size: 0.76rem; color: var(--text-muted); gap: 6px; flex-wrap: wrap;
        }
        .run-all-link {
            background: none; border: none; color: #34d399; font-weight: 600;
            font-size: 0.75rem; cursor: pointer; padding: 3px 6px; border-radius: 5px;
        }
        .run-all-link:hover { background: rgba(52, 211, 153, 0.12); }

        .cmd-list {
            flex: 1;
            overflow-y: auto;
            display: flex;
            flex-direction: column;
            gap: 9px;
            padding-right: 2px;
        }
        .cmd-list::-webkit-scrollbar { width: 5px; }
        .cmd-list::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.12); border-radius: 4px; }

        .cmd-card {
            background: var(--bg-card);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 11px 12px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            cursor: pointer;
            transition: 0.15s;
        }
        .cmd-card:hover { background: var(--bg-hover); border-color: rgba(255, 255, 255, 0.25); }
        .cmd-card.selected { border-color: var(--accent); background: rgba(56, 189, 248, 0.08); }

        .reorder-col {
            display: flex;
            flex-direction: column;
            gap: 2px;
            flex-shrink: 0;
        }
        .reorder-btn {
            background: rgba(255, 255, 255, 0.04);
            border: 1px solid var(--border);
            color: var(--text-muted);
            width: 20px;
            height: 18px;
            border-radius: 4px;
            font-size: 0.62rem;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 0;
        }
        .reorder-btn:hover { background: rgba(56, 189, 248, 0.2); color: white; border-color: var(--accent); }

        .cmd-meta { flex: 1; min-width: 0; }
        .cmd-title-row { display: flex; align-items: center; gap: 6px; margin-bottom: 3px; }
        .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #475569; flex-shrink: 0; }
        .status-dot.running { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
        .cmd-title {
            font-weight: 600; font-size: 0.9rem; color: var(--text-main);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .tag-cat { font-size: 0.65rem; padding: 1px 6px; border-radius: 5px; font-weight: 600; flex-shrink: 0; }
        .cat-web { background: rgba(16, 185, 129, 0.16); color: #34d399; }
        .cat-api { background: rgba(139, 92, 246, 0.16); color: #a78bfa; }
        .cat-other { background: rgba(245, 158, 11, 0.16); color: #fbbf24; }
        .cat-term { background: rgba(56, 189, 248, 0.18); color: #38bdf8; }
        .badge-ok { font-size: 0.65rem; background: rgba(34, 197, 94, 0.2); color: #4ade80; padding: 1px 5px; border-radius: 4px; font-weight: 700; }
        .badge-delay { font-size: 0.64rem; background: rgba(245, 158, 11, 0.16); color: #fbbf24; padding: 1px 5px; border-radius: 4px; }

        .cmd-desc {
            font-size: 0.77rem;
            color: #cbd5e1;
            margin-bottom: 3px;
            line-height: 1.32;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
        }
        .cmd-code {
            font-family: 'Consolas', monospace;
            font-size: 0.73rem;
            color: var(--text-muted);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }

        .cmd-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
        .btn-run-toggle {
            padding: 7px 12px;
            border-radius: 8px;
            border: none;
            font-weight: 700;
            font-size: 0.78rem;
            color: white;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            transition: 0.15s;
        }
        .btn-run-toggle:hover { filter: brightness(1.1); }
        .btn-run-toggle.running { background: #ef4444 !important; }

        .act-icon {
            width: 26px; height: 26px; border-radius: 7px;
            background: rgba(255, 255, 255, 0.05); border: 1px solid var(--border);
            color: var(--text-muted); cursor: pointer;
            display: inline-flex; align-items: center; justify-content: center;
            font-size: 0.76rem;
        }
        .act-icon:hover { background: rgba(255, 255, 255, 0.14); color: white; }

        .right-panel {
            flex: 1;
            display: flex;
            flex-direction: column;
            background: var(--bg-main);
            min-width: 0;
        }
        .term-topbar {
            height: 44px;
            padding: 0 14px;
            background: rgba(18, 24, 38, 0.75);
            border-bottom: 1px solid var(--border);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        .term-title {
            font-size: 0.84rem; font-weight: 600; color: var(--accent);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .term-tools { display: flex; align-items: center; gap: 6px; }
        .term-search {
            background: var(--bg-main); border: 1px solid var(--border);
            color: white; padding: 4px 10px; border-radius: 6px;
            font-size: 0.78rem; width: 155px; outline: none;
        }

        .terminals-container {
            flex: 1;
            display: flex;
            overflow: hidden;
        }
        .term-pane {
            flex: 1;
            display: flex;
            flex-direction: column;
            min-width: 0;
            overflow: hidden;
        }
        .term-pane.secondary {
            border-left: 2px solid rgba(56, 189, 248, 0.3);
        }
        .split-pane-header {
            background: rgba(25, 34, 52, 0.9);
            padding: 6px 12px;
            border-bottom: 1px solid var(--border);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            font-size: 0.78rem;
        }
        .split-pane-header select {
            background: var(--bg-main);
            border: 1px solid var(--border);
            color: #7dd3fc;
            padding: 3px 8px;
            border-radius: 6px;
            font-size: 0.78rem;
            outline: none;
        }

        .terminal-box {
            flex: 1;
            padding: 14px 16px;
            overflow-y: auto;
            font-family: 'Consolas', 'Courier New', monospace;
            font-size: 0.85rem;
            line-height: 1.6;
            color: #e2e8f0;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .terminal-box a { color: #38bdf8; text-decoration: underline; cursor: pointer; }
        .log-err { color: #f87171; background: rgba(239, 68, 68, 0.12); display: block; padding: 1px 5px; border-radius: 3px; }
        .log-warn { color: #fbbf24; }
        .log-thai-hint {
            display: block;
            font-family: 'Segoe UI', system-ui, sans-serif;
            font-size: 0.8rem;
            margin: 3px 0 7px 0;
            padding: 6px 10px;
            border-radius: 6px;
            line-height: 1.45;
            white-space: normal;
        }
        .log-thai-hint.err {
            background: rgba(239, 68, 68, 0.16);
            border-left: 3px solid #ef4444;
            color: #fecaca;
        }
        .log-thai-hint.warn {
            background: rgba(245, 158, 11, 0.15);
            border-left: 3px solid #f59e0b;
            color: #fde68a;
        }
        .quick-fix-port-btn {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            margin-top: 6px;
            background: #ef4444;
            color: white;
            border: none;
            padding: 5px 11px;
            border-radius: 6px;
            font-size: 0.76rem;
            font-weight: 700;
            cursor: pointer;
        }
        .quick-fix-port-btn:hover { background: #dc2626; }

        .term-input-bar {
            display: none;
            align-items: center;
            gap: 8px;
            padding: 10px 14px;
            background: var(--bg-panel);
            border-top: 1px solid rgba(56, 189, 248, 0.35);
        }
        .term-input-bar.show {
            display: flex;
        }
        .term-prompt-symbol {
            font-family: 'Consolas', monospace;
            font-weight: 700;
            color: #34d399;
            font-size: 0.92rem;
            user-select: none;
        }
        .term-cmd-input {
            flex: 1;
            background: var(--bg-main);
            border: 1px solid var(--border);
            color: #f8fafc;
            font-family: 'Consolas', 'Courier New', monospace;
            font-size: 0.86rem;
            padding: 7px 11px;
            border-radius: 7px;
            outline: none;
        }
        .term-cmd-input:focus {
            border-color: var(--accent);
        }

        .d-section { display: none; flex-direction: column; gap: 12px; }
        .d-section.active { display: flex; }

        @media (min-width: 1240px) {
            #btnMoreTools { display: none !important; }
            .top-desktop-nav { display: flex; }
        }
        @media (max-width: 1239px) {
            .top-desktop-nav { display: none !important; }
            #btnMoreTools { display: inline-flex; }
            .app-name-badge { display: none; }
        }

        .card-sub { background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
        .card-sub h4 { margin: 0 0 10px 0; font-size: 0.86rem; color: var(--accent); }
        .row-item {
            display: flex; justify-content: space-between; align-items: center; gap: 8px;
            padding: 7px 9px; border-radius: 7px; background: rgba(255, 255, 255, 0.03);
            font-size: 0.8rem; margin-bottom: 5px;
        }
        .script-info-col { flex: 1; min-width: 0; }
        .script-desc-txt { font-size: 0.74rem; color: #cbd5e1; margin-top: 2px; line-height: 1.3; }
        .script-raw-txt { font-size: 0.69rem; color: var(--text-muted); font-family: monospace; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .tag-wrap { display: flex; flex-wrap: wrap; gap: 6px; }
        .tech-pill { background: rgba(56, 189, 248, 0.12); border: 1px solid rgba(56, 189, 248, 0.3); color: #7dd3fc; padding: 2px 9px; border-radius: 12px; font-size: 0.75rem; font-weight: 600; }
        .dep-pill { background: rgba(255, 255, 255, 0.06); color: #cbd5e1; padding: 2px 7px; border-radius: 5px; font-size: 0.73rem; font-family: monospace; }
        .code-area {
            min-height: 180px; width: 100%; background: var(--bg-main); border: 1px solid var(--border);
            color: #34d399; font-family: monospace; font-size: 0.84rem; padding: 10px; border-radius: 8px; resize: vertical; outline: none;
        }
        .md-box {
            min-height: 260px; max-height: 55vh; background: var(--bg-main); border: 1px solid var(--border);
            border-radius: 8px; padding: 16px; overflow-y: auto; line-height: 1.65; font-size: 0.88rem;
        }
        .md-box h1 { font-size: 1.3rem; color: #38bdf8; margin-top: 0; border-bottom: 1px solid var(--border); padding-bottom: 5px; }
        .md-box h2 { font-size: 1.1rem; color: #818cf8; }
        .md-box code { background: rgba(255, 255, 255, 0.08); padding: 2px 5px; border-radius: 4px; color: #fbbf24; }
        .md-box pre { background: #070a12; padding: 10px; border-radius: 6px; overflow-x: auto; }

        .db-badge {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 7px;
            border-radius: 5px;
            font-size: 0.71rem;
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid var(--border);
        }
        .db-dot { width: 6px; height: 6px; border-radius: 50%; background: #475569; }
        .db-dot.on { background: #22c55e; box-shadow: 0 0 6px #22c55e; }

        footer {
            min-height: 32px;
            padding: 3px 16px;
            background: var(--bg-panel);
            border-top: 1px solid var(--border);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            font-size: 0.74rem;
            color: var(--text-muted);
            flex-shrink: 0;
            flex-wrap: wrap;
        }

        .modal-backdrop {
            position: fixed; inset: 0; background: rgba(0, 0, 0, 0.75);
            backdrop-filter: blur(4px); display: none; justify-content: center; align-items: center;
            z-index: 999; padding: 16px;
        }
        .modal-backdrop.show { display: flex; }
        .modal-box {
            background: var(--bg-panel); border: 1px solid var(--border);
            padding: 20px; border-radius: 12px; width: 100%; max-width: 440px;
            box-shadow: 0 20px 45px rgba(0, 0, 0, 0.7);
        }
        .modal-box h3 { margin: 0 0 14px 0; font-size: 1.05rem; }
        .field { margin-bottom: 10px; }
        .field label { display: block; font-size: 0.78rem; color: var(--text-muted); margin-bottom: 4px; }
        .field input, .field select {
            width: 100%; padding: 8px 10px; border-radius: 7px;
            border: 1px solid var(--border); background: var(--bg-main); color: white; font-size: 0.84rem; outline: none;
        }

        .scan-check-list {
            max-height: 270px;
            overflow-y: auto;
            display: flex;
            flex-direction: column;
            gap: 7px;
            margin: 10px 0;
            padding-right: 4px;
        }
        .scan-check-item {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            background: var(--bg-card);
            border: 1px solid var(--border);
            padding: 9px 11px;
            border-radius: 8px;
            cursor: pointer;
            transition: 0.15s;
        }
        .scan-check-item:hover { border-color: var(--accent); }
        .scan-check-item input[type="checkbox"] { margin-top: 3px; accent-color: var(--accent); width: 16px; height: 16px; cursor: pointer; }

        .toast {
            position: fixed; bottom: 40px; right: 18px; background: #1e293b;
            border-left: 4px solid var(--accent); color: white; padding: 9px 15px;
            border-radius: 8px; box-shadow: 0 10px 25px rgba(0, 0, 0, 0.5);
            transform: translateY(100px); opacity: 0; transition: 0.25s; z-index: 1000; font-size: 0.82rem;
        }
        .toast.show { transform: translateY(0); opacity: 1; }

        @media (max-width: 820px) {
            .workspace { flex-direction: column; }
            .left-panel { width: 100%; max-height: 48vh; border-right: none; border-bottom: 1px solid var(--border); }
            .term-search { width: 110px; }
            .terminals-container { flex-direction: column; }
            .term-pane.secondary { border-left: none; border-top: 2px solid rgba(56, 189, 248, 0.3); }
        }
    </style>
</head>
<body>
    <header>
        <div class="brand-area">
            <div class="brand-logo" title="💻 DevLauncher Pro">💻</div>
            <span class="app-name-badge">DevLauncher Pro</span>
            <div class="proj-selector">
                <select id="projectSelect" onchange="switchProject(this.value)"></select>
                <button class="icon-btn" title="ตั้งค่าโปรเจกต์/เลือกโฟลเดอร์" onclick="openProjectModal(true)">⚙️</button>
                <button class="icon-btn" title="เพิ่มโปรเจกต์ใหม่" onclick="openProjectModal(false)">➕</button>
                <button class="icon-btn" title="ลบโปรเจกต์ปัจจุบัน" onclick="askDeleteProject()" style="color:#f87171;">🗑️</button>
            </div>
        </div>

        <nav class="top-desktop-nav" id="desktopTopNav">
            <button class="top-nav-btn" id="nav-scripts" onclick="openToolsPopup('scripts')">📜 คำสั่ง</button>
            <button class="top-nav-btn" id="nav-routes" onclick="openToolsPopup('routes')">🌐 เส้นทาง Tunnel</button>
            <button class="top-nav-btn" id="nav-quick" onclick="openToolsPopup('quick')">⚡ เครื่องมือด่วน</button>
            <button class="top-nav-btn" id="nav-info" onclick="openToolsPopup('info')">📋 โปรเจกต์</button>
            <button class="top-nav-btn" id="nav-md" onclick="openToolsPopup('md')">📖 คู่มือ (.md)</button>
            <button class="top-nav-btn" id="nav-env" onclick="openToolsPopup('env')">🔑 .env</button>
            <button class="top-nav-btn" id="nav-api" onclick="openToolsPopup('api')">🚀 เทส API</button>
        </nav>

        <div class="header-btns">
            <button class="btn btn-term" onclick="openNewTerminal()" title="เปิดหน้าต่าง Terminal พิมพ์คำสั่งเอง">+ New Terminal</button>
            <button class="btn btn-primary" onclick="openFormModal()">+ เพิ่มคำสั่ง</button>
            <button class="btn btn-danger" onclick="stopAll()">⏹ หยุดทั้งหมด</button>
            <button class="btn btn-more" id="btnMoreTools" onclick="openMobileMenuPicker()">☰ เมนูเพิ่มเติม</button>
        </div>
    </header>

    <div class="tools-popup-backdrop" id="toolsPopupBackdrop" onclick="if(event.target === this) closeToolsPopup()">
        <div class="tools-popup-box" id="toolsPopupBox">
            <div class="tools-popup-header">
                <div class="tools-popup-title" id="toolsPopupTitle">📜 คำสั่ง</div>
                <button class="btn btn-ghost" style="padding:5px 12px; font-size:0.78rem;" onclick="closeToolsPopup()">✕ ปิดหน้าต่าง</button>
            </div>

            <div class="tools-popup-body">
                <!-- เมนูเลือกคำสั่งสำหรับจอเล็ก/มือถือ -->
                <div class="d-section" id="dsec-menu">
                    <div class="mobile-menu-grid">
                        <button class="mobile-menu-card" onclick="closeToolsPopup(); openNewTerminal();">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">💻</div>
                                <div>
                                    <div class="mobile-menu-title">New Terminal (พิมพ์คำสั่งเอง)</div>
                                    <div class="mobile-menu-sub">เปิดหน้าต่างพิมพ์คำสั่งอิสระในโฟลเดอร์โปรเจกต์</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('scripts')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">📜</div>
                                <div>
                                    <div class="mobile-menu-title">คำสั่ง (Tech Stack & Scripts)</div>
                                    <div class="mobile-menu-sub">ดูเทคโนโลยีและคำสั่ง npm ทั้งหมดในโปรเจกต์</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('routes')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">🌐</div>
                                <div>
                                    <div class="mobile-menu-title">จัดการเส้นทาง Tunnel (/ชื่อโปรเจกต์)</div>
                                    <div class="mobile-menu-sub">ตั้งค่าเส้นทาง /slug, Local URL และคัดลอกลิงก์ทุกโปรเจกต์</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('quick')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">⚡</div>
                                <div>
                                    <div class="mobile-menu-title">เครื่องมือด่วน & ตั้งค่าระบบ</div>
                                    <div class="mobile-menu-sub">Cloudflare Tunnel, Discord, สำรองข้อมูล, เปิดพร้อม Windows</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('info')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">📋</div>
                                <div>
                                    <div class="mobile-menu-title">รายละเอียดโปรเจกต์</div>
                                    <div class="mobile-menu-sub">ดูโครงสร้างไฟล์และแพ็กเกจที่ติดตั้ง</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('md')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">📖</div>
                                <div>
                                    <div class="mobile-menu-title">คู่มือเอกสาร (.md)</div>
                                    <div class="mobile-menu-sub">เปิดอ่านไฟล์ README และคู่มือในโปรเจกต์</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('env')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">🔑</div>
                                <div>
                                    <div class="mobile-menu-title">จัดการไฟล์ .env</div>
                                    <div class="mobile-menu-sub">ดูและแก้ไขค่าตัวแปร Environment</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>

                        <button class="mobile-menu-card" onclick="selectPopupTab('api')">
                            <div class="mobile-menu-card-left">
                                <div class="mobile-menu-icon">🚀</div>
                                <div>
                                    <div class="mobile-menu-title">ทดสอบ API (Mini Tester)</div>
                                    <div class="mobile-menu-sub">ยิงทดสอบ GET / POST ดูผลลัพธ์ JSON</div>
                                </div>
                            </div>
                            <span style="color:var(--text-muted);">›</span>
                        </button>
                    </div>
                </div>

                <!-- 0. คำสั่ง (Tech Stack & Scripts) -->
                <div class="d-section" id="dsec-scripts">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                        <div>
                            <strong id="scriptsProjTitle" style="font-size:0.98rem;">Tech Stack & Scripts</strong>
                            <span style="font-size:0.76rem; color:var(--text-muted); margin-left:6px;">(ดึงจาก package.json ของโปรเจกต์ปัจจุบัน)</span>
                        </div>
                        <button class="btn btn-primary" style="padding:5px 12px;" onclick="loadProjectInfo()">🔄 รีเฟรชคำสั่ง</button>
                    </div>
                    <div class="card-sub">
                        <h4>🛠️ เทคโนโลยีที่ใช้ (Tech Stack)</h4>
                        <div class="tag-wrap" id="infoTechStack"></div>
                    </div>
                    <div class="card-sub">
                        <h4>📜 รายการคำสั่งทั้งหมด (Scripts)</h4>
                        <div id="infoScriptsList" style="max-height:360px; overflow-y:auto;"></div>
                    </div>
                </div>

                <!-- 0.5 จัดการเส้นทาง Tunnel (/ชื่อโปรเจกต์) -->
                <div class="d-section" id="dsec-routes">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                        <div>
                            <strong style="font-size:0.98rem;">🌐 จัดการเส้นทาง Tunnel (/ชื่อโปรเจกต์)</strong>
                            <div style="font-size:0.76rem; color:var(--text-muted); margin-top:2px;">ใช้ลิงก์ Cloudflare Tunnel เดียว แยกเข้าแต่ละโปรเจกต์ตามเส้นทาง <code>/slug</code></div>
                        </div>
                        <div style="display:flex; gap:6px;">
                            <button class="btn btn-primary" style="padding:5px 11px;" onclick="startTunnelFromDrawer()">🌍 เปิด/สร้าง Tunnel</button>
                            <button class="btn btn-ghost" style="padding:5px 11px;" onclick="closeToolsPopup(); openProjectModal(false);">➕ เพิ่มโปรเจกต์ใหม่</button>
                        </div>
                    </div>

                    <div id="routesTunnelStatusBanner" class="card-sub" style="padding:10px 14px;"></div>

                    <div class="card-sub">
                        <h4>🔗 รายการเส้นทาง /slug ของทุกโปรเจกต์ (แก้ไขและบันทึกได้ทันที)</h4>
                        <div id="tunnelRoutesManagerList" style="display:flex; flex-direction:column; gap:10px; max-height:380px; overflow-y:auto;"></div>
                    </div>
                </div>

                <!-- 1. เครื่องมือด่วน -->
                <div class="d-section" id="dsec-quick">
                    <div class="vertical-stack">
                        <div class="card-sub">
                            <h4>📂 ทางลัด & แชร์ออกเน็ต (Single Cloudflare Tunnel)</h4>
                            <div style="display:flex; gap:6px; margin-bottom:12px;">
                                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="quickAction('./', 'folder', '')">📁 เปิดโฟลเดอร์</button>
                                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="quickAction('./', 'vscode', '')">💻 VS Code</button>
                            </div>
                            <div style="font-size:0.76rem; color:var(--text-muted); margin-bottom:5px;">สร้าง Single Tunnel URL (ใช้ลิงก์เดียวเข้าได้ทั้งหน้าควบคุม และ <code>/ชื่อโปรเจกต์</code>):</div>
                            <div style="display:flex; gap:6px; margin-bottom:8px;">
                                <input type="text" id="tunnelPortInput" value="${PORT}" placeholder="พอร์ตหลัก ${PORT}" style="flex:1; padding:6px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.8rem;">
                                <button class="btn btn-primary" onclick="startTunnelFromDrawer()">🌍 สร้างลิงก์</button>
                                <button class="btn btn-ghost" onclick="selectCard('tunnel_console'); closeToolsPopup();">ดู Log</button>
                            </div>
                            <div id="linuxCloudflaredBox" style="display:none; margin-bottom:10px;">
                                <button class="btn btn-ghost" style="width:100%; justify-content:center; border-color:rgba(56,189,248,0.35); color:#7dd3fc;" onclick="installCloudflaredOnUbuntu()">🐧 ติดตั้ง cloudflared บน Ubuntu / Debian อัตโนมัติ</button>
                            </div>
                            <div id="activeTunnelLinksBox" style="display:none; background:rgba(56,189,248,0.08); border:1px solid rgba(56,189,248,0.25); border-radius:8px; padding:9px 10px; margin-bottom:10px; font-size:0.76rem;"></div>
                            <div style="border-top:1px solid var(--border); padding-top:10px; margin-top:4px;">
                                <div style="font-size:0.76rem; color:#7dd3fc; font-weight:600; margin-bottom:6px;">💬 แจ้งเตือน Discord (Tunnel + Crash Alert) & 🔒 PIN ระยะไกล</div>
                                <div style="display:flex; flex-direction:column; gap:6px;">
                                    <input type="password" id="discordWebhookInput" placeholder="วาง Discord Webhook URL แล้วกด Enter เพื่อบันทึกและทดสอบ..." onkeydown="if(event.key==='Enter') saveRemoteSettings(true)" style="width:100%; padding:6px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.78rem;">
                                    <label style="display:flex; align-items:center; gap:6px; font-size:0.76rem; color:#cbd5e1; cursor:pointer;">
                                        <input type="checkbox" id="crashAlertCheck" checked> 🚨 ส่งแจ้งเตือนเข้า Discord ทันทีเมื่อ Server ล่มกะทันหัน (Crash Alert)
                                    </label>
                                    <div style="display:flex; gap:6px;">
                                        <input type="text" id="tunnelPinInput" maxlength="10" placeholder="ตั้งรหัส PIN (เมื่อเปิดผ่านเน็ต)" onkeydown="if(event.key==='Enter') saveRemoteSettings(false)" style="flex:1; padding:6px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.78rem;">
                                        <button class="btn btn-primary" style="padding:5px 10px;" onclick="saveRemoteSettings(false)">💾 บันทึก</button>
                                        <button class="btn btn-ghost" style="padding:5px 10px;" onclick="testDiscordWebhook()">🔔 เทส</button>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="card-sub">
                            <h4>⚙️ ตั้งค่าระบบ & สำรองข้อมูล (Backup / Windows Startup)</h4>
                            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px; padding:7px 9px; background:rgba(255,255,255,0.03); border-radius:7px;">
                                <span style="font-size:0.8rem;">🚀 เปิด DevLauncher Pro อัตโนมัติเมื่อเปิดเครื่อง Windows</span>
                                <input type="checkbox" id="winStartupCheck" onchange="toggleWindowsStartup(this.checked)" style="width:17px; height:17px; accent-color:var(--accent); cursor:pointer;">
                            </div>
                            <div style="display:flex; gap:8px;">
                                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="exportConfigBackup()">📤 Export ตั้งค่า (.json)</button>
                                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="document.getElementById('importConfigFileInput').click()">📥 Import ตั้งค่า (.json)</button>
                                <input type="file" id="importConfigFileInput" accept=".json" style="display:none;" onchange="importConfigBackup(event)">
                            </div>
                        </div>

                        <div class="card-sub">
                            <h4>📥 นำเข้าคำสั่งจากโฟลเดอร์ย่อย (Sub-folder package.json)</h4>
                            <div style="display:flex; gap:6px; margin-bottom:8px;">
                                <input type="text" id="importCwd" value="./" style="flex:1; padding:6px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.8rem;">
                                <button class="btn btn-primary" onclick="scanPkg()">สแกน</button>
                            </div>
                            <div id="scannedScriptsList" style="max-height:140px; overflow-y:auto;"></div>
                        </div>

                        <div class="card-sub">
                            <h4>🌿 Git Quick Actions & ⚡ Kill Port</h4>
                            <div style="display:flex; gap:6px; margin-bottom:8px;">
                                <button class="btn btn-ghost" style="padding:5px 9px;" onclick="doGit('pull')">⬇ Pull</button>
                                <button class="btn btn-ghost" style="padding:5px 9px;" onclick="doGit('status')">ℹ Status</button>
                                <button class="btn btn-ghost" style="padding:5px 9px;" onclick="selectCard('git_console'); closeToolsPopup();">Git Log</button>
                            </div>
                            <div style="display:flex; gap:6px; margin-bottom:10px;">
                                <input type="text" id="gitCommitMsg" placeholder="ข้อความ Commit..." style="flex:1; padding:5px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.8rem;">
                                <button class="btn btn-primary" style="padding:5px 10px;" onclick="doGit('push')">⬆ Push</button>
                            </div>
                            <div style="display:flex; gap:6px;">
                                <input type="number" id="killPortInput" placeholder="เลขพอร์ตที่ค้าง เช่น 3000" style="flex:1; padding:5px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:white; font-size:0.8rem;">
                                <button class="btn btn-danger" style="padding:5px 10px;" onclick="doKillPort()">เคลียร์พอร์ต</button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 2. รายละเอียดโปรเจกต์ -->
                <div class="d-section" id="dsec-info">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                        <div>
                            <strong id="infoProjTitle" style="font-size:1.05rem;">โปรเจกต์</strong>
                            <span id="infoProjPath" style="font-size:0.78rem; color:var(--text-muted); font-family:monospace; margin-left:8px;"></span>
                            <div id="infoProjDesc" style="font-size:0.82rem; color:#7dd3fc; margin-top:3px;"></div>
                        </div>
                        <button class="btn btn-primary" style="padding:5px 12px;" onclick="loadProjectInfo()">🔄 สแกนโปรเจกต์ใหม่</button>
                    </div>
                    <div class="desktop-grid-2">
                        <div class="card-sub">
                            <h4>📁 โครงสร้างไฟล์หลัก</h4>
                            <div id="infoFilesTree" style="max-height:300px; overflow-y:auto;"></div>
                        </div>
                        <div class="card-sub">
                            <h4>📦 แพ็กเกจที่ติดตั้ง (Dependencies)</h4>
                            <div class="tag-wrap" id="infoDepsCloud" style="max-height:300px; overflow-y:auto;"></div>
                        </div>
                    </div>
                </div>

                <!-- 3. อ่านเอกสาร .md -->
                <div class="d-section" id="dsec-md">
                    <div style="display:flex; gap:8px; align-items:center;">
                        <select id="mdFileSelect" onchange="loadSelectedMd()" style="max-width:340px; background:var(--bg-main); border:1px solid var(--border); color:white; padding:6px 10px; border-radius:7px; font-size:0.82rem;"></select>
                        <button class="btn btn-ghost" style="padding:6px 10px;" onclick="refreshMdList()">🔄 รีเฟรช</button>
                        <button class="btn btn-primary" style="padding:6px 12px;" id="btnToggleRawMd" onclick="toggleMdRawMode()">📝 ดูโค้ดดิบ (Raw)</button>
                    </div>
                    <div class="md-box" id="mdRenderBox">ไม่พบไฟล์ .md ในโปรเจกต์นี้</div>
                </div>

                <!-- 4. จัดการ .env -->
                <div class="d-section" id="dsec-env">
                    <div style="display:flex; gap:8px; align-items:center;">
                        <input type="text" id="envPathInput" value=".env" style="background:var(--bg-main); border:1px solid var(--border); color:white; padding:6px 10px; border-radius:7px; width:180px; font-size:0.82rem;">
                        <button class="btn btn-ghost" onclick="loadEnv()">🔄 โหลดไฟล์</button>
                        <button class="btn btn-primary" onclick="saveEnv()">💾 บันทึก .env</button>
                    </div>
                    <textarea class="code-area" id="envTextarea" placeholder="PORT=8080&#10;DATABASE_URL=..."></textarea>
                </div>

                <!-- 5. ทดสอบ API -->
                <div class="d-section" id="dsec-api">
                    <div style="display:flex; gap:8px; flex-wrap:wrap;">
                        <select id="apiMethod" style="background:var(--bg-main); border:1px solid var(--border); color:#38bdf8; font-weight:700; padding:6px 10px; border-radius:7px;">
                            <option value="GET">GET</option>
                            <option value="POST">POST</option>
                            <option value="PUT">PUT</option>
                            <option value="DELETE">DELETE</option>
                        </select>
                        <input type="text" id="apiUrlInput" value="http://localhost:8080" style="flex:1; min-width:220px; background:var(--bg-main); border:1px solid var(--border); color:white; padding:6px 10px; border-radius:7px; font-family:monospace; font-size:0.82rem;">
                        <button class="btn btn-primary" onclick="sendApiTest()">🚀 ยิงทดสอบ API</button>
                    </div>
                    <div class="desktop-grid-3">
                        <div>
                            <div style="font-size:0.76rem; color:var(--text-muted); margin-bottom:4px;">Headers & JSON Body</div>
                            <textarea id="apiHeadersInput" class="code-area" style="min-height:70px; margin-bottom:8px; font-size:0.78rem;">{"Content-Type": "application/json"}</textarea>
                            <textarea id="apiBodyInput" class="code-area" style="min-height:110px; font-size:0.78rem;">{"test": true}</textarea>
                        </div>
                        <div style="grid-column: span 2;">
                            <div style="font-size:0.78rem; color:#34d399; font-weight:600; margin-bottom:4px;" id="apiResMeta">ผลลัพธ์ (Response):</div>
                            <pre id="apiResOutput" style="height:192px; background:var(--bg-main); border:1px solid var(--border); border-radius:8px; padding:12px; margin:0; overflow:auto; font-size:0.82rem; color:#e2e8f0;">กดปุ่ม "🚀 ยิงทดสอบ API" เพื่อดูผลลัพธ์...</pre>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <div class="workspace">
        <div class="left-panel">
            <div class="cat-bar">
                <button class="cat-btn active" onclick="setCategory('all')">ทั้งหมด</button>
                <button class="cat-btn" onclick="setCategory('web')">🌐 เว็บ</button>
                <button class="cat-btn" onclick="setCategory('api')">⚡ API</button>
                <button class="cat-btn" onclick="setCategory('other')">📦 อื่นๆ</button>
            </div>

            <div class="list-meta">
                <span id="countLabel">คำสั่งทั้งหมด (0)</span>
                <div style="display:flex; gap:4px;">
                    <button class="run-all-link" style="color:#38bdf8;" onclick="runSequentialGroup()" title="รันทีละคำสั่งตามลำดับบนลงล่างพร้อมหน่วงเวลา">⛓️ รันตามลำดับ</button>
                    <button class="run-all-link" onclick="runCategoryGroup()" title="สั่งรันพร้อมกันทั้งหมดในหมวดนี้">▶ รันทั้งหมด</button>
                </div>
            </div>

            <div class="cmd-list" id="cards-list"></div>
        </div>

        <div class="right-panel">
            <div class="term-topbar">
                <div class="term-title" id="termHeaderInfo">📟 Terminal Output</div>
                <div class="term-tools">
                    <button class="btn btn-ghost" id="btnSplitView" style="padding:3px 9px; font-size:0.75rem;" onclick="toggleSplitView()" title="แบ่งหน้าจอดู 2 Terminal พร้อมกัน">◫ แบ่ง 2 จอ</button>
                    <input type="text" class="term-search" id="logSearchInput" placeholder="🔍 ค้นหาใน Log..." oninput="renderTerminalNow()">
                    <label style="display:flex; align-items:center; gap:4px; font-size:0.75rem; color:var(--text-muted); cursor:pointer; white-space:nowrap;">
                        <input type="checkbox" id="onlyErrorCheck" onchange="renderTerminalNow()"> เฉพาะ Error
                    </label>
                    <button class="icon-btn" title="คัดลอก Log" onclick="copyCurrentLog()">📋</button>
                    <button class="icon-btn" title="ล้างหน้าจอ" onclick="clearCurrentLog()">🗑️</button>
                </div>
            </div>

            <div class="terminals-container">
                <!-- จอ Terminal หลัก (ซ้าย) -->
                <div class="term-pane">
                    <div class="terminal-box" id="term-output">เลือกคำสั่งด้านซ้ายแล้วกด "▶ รัน" หรือกดปุ่ม "+ New Terminal" เพื่อพิมพ์คำสั่งเอง...</div>
                    <div class="term-input-bar" id="customTermInputBar">
                        <span class="term-prompt-symbol">$</span>
                        <input type="text" class="term-cmd-input" id="customCmdInput" placeholder="พิมพ์คำสั่งที่นี่ เช่น npm install, node -v, git status, dir แล้วกด Enter..." onkeydown="handleCustomTermKey(event)">
                        <button class="btn btn-primary" style="padding:6px 12px;" onclick="sendCustomTerminalCmd()">▶ รัน</button>
                        <button class="btn btn-danger" style="padding:6px 10px;" id="btnStopCustomTerm" onclick="stopCustomTerminalCmd()" title="หยุดคำสั่งที่กำลังทำงาน (Ctrl+C)">⏹ หยุด</button>
                    </div>
                </div>

                <!-- จอ Terminal เสริม (ขวา - แสดงเมื่อกดปุ่ม แบ่ง 2 จอ) -->
                <div class="term-pane secondary" id="secondaryTermPane" style="display:none;">
                    <div class="split-pane-header">
                        <div style="display:flex; align-items:center; gap:6px;">
                            <span style="color:#38bdf8; font-weight:700;">จอที่ 2:</span>
                            <select id="secondaryTermSelect" onchange="secondaryActiveId = this.value; renderTerminalNow();"></select>
                        </div>
                        <button class="icon-btn" title="ปิดจอที่ 2" onclick="toggleSplitView()">✕</button>
                    </div>
                    <div class="terminal-box" id="term-output-2">เลือกคำสั่งจากแถบด้านบนของจอที่ 2 เพื่อดู Log คู่กัน...</div>
                </div>
            </div>
        </div>
    </div>

    <footer>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <span style="color:#34d399; cursor:pointer;" onclick="copyWebUrl()" title="คลิกเพื่อคัดลอกลิงก์">💻 DevLauncher Pro • http://localhost:${PORT}</span>
            <div id="dbStatusBar" style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;"></div>
        </div>
        <div id="sysMetrics">RAM: --% | CPU: --</div>
    </footer>

    <div class="modal-backdrop" id="formModal">
        <div class="modal-box">
            <h3 id="modalTitle">เพิ่มปุ่มคำสั่งใหม่</h3>
            <input type="hidden" id="edit-id">
            <div style="display:flex; gap:10px;">
                <div class="field" style="flex:1;">
                    <label>หมวดหมู่</label>
                    <select id="inp-category">
                        <option value="web">🌐 เว็บ (Frontend / CSS)</option>
                        <option value="api">⚡ API (Backend)</option>
                        <option value="other">📦 อื่นๆ</option>
                    </select>
                </div>
                <div class="field" style="width:90px;">
                    <label>หน่วงเวลา (วิ)</label>
                    <input type="number" id="inp-delay" min="0" max="60" value="0" title="หน่วงเวลาก่อนรันคำสั่งถัดไปตอนกด รันตามลำดับ">
                </div>
                <div class="field" style="width:65px;">
                    <label>สีปุ่ม</label>
                    <input type="color" id="inp-color" value="#10b981" style="height:35px; padding:2px;">
                </div>
            </div>
            <div class="field"><label>ชื่อปุ่มคำสั่ง</label><input type="text" id="inp-name" placeholder="เช่น รันหน้าเว็บ / Build CSS"></div>
            <div class="field"><label>รายละเอียด (คำสั่งนี้ทำอะไร)</label><input type="text" id="inp-desc" placeholder="เช่น เปิดเซิร์ฟเวอร์หน้าบ้านสำหรับพัฒนาเว็บ"></div>
            <div class="field"><label>คำสั่ง (Command)</label><input type="text" id="inp-cmd" placeholder="เช่น npm run dev"></div>
            <div class="field"><label>โฟลเดอร์ย่อย (CWD)</label><input type="text" id="inp-cwd" value="./"></div>
            <div class="field"><label>URL หน้าเว็บ/API (ถ้ามี)</label><input type="text" id="inp-url" placeholder="http://localhost:3000"></div>
            <label style="display:flex; align-items:center; gap:6px; font-size:0.8rem; color:var(--text-muted); cursor:pointer;">
                <input type="checkbox" id="inp-autorun"> ⚡ รันอัตโนมัติเมื่อเปิดโปรแกรม
            </label>
            <div style="display:flex; gap:8px; margin-top:14px;">
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="closeFormModal()">ยกเลิก</button>
                <button class="btn btn-primary" style="flex:1; justify-content:center;" onclick="submitForm()">บันทึก</button>
            </div>
        </div>
    </div>

    <div class="modal-backdrop" id="projectModal">
        <div class="modal-box" style="max-width:480px;">
            <h3 id="projModalTitle">จัดการโปรเจกต์</h3>
            <input type="hidden" id="edit-proj-id">
            <div class="field"><label>ชื่อโปรเจกต์</label><input type="text" id="inp-proj-name" placeholder="เช่น ระบบขนส่ง V8" oninput="autoFillProjSlug()"></div>
            <div style="display:flex; gap:8px;">
                <div class="field" style="flex:1; margin-bottom:4px;">
                    <label>เส้นทาง Tunnel (/ชื่อโปรเจกต์)</label>
                    <input type="text" id="inp-proj-slug" placeholder="เช่น transport-v8" oninput="updateProjSlugPreview()">
                </div>
                <div class="field" style="flex:1.35; margin-bottom:4px;">
                    <label>URL เว็บโปรเจกต์ (Local)</label>
                    <div style="display:flex; gap:4px;">
                        <input type="text" id="inp-proj-weburl" placeholder="http://localhost:3000" oninput="updateProjSlugPreview()">
                        <select id="sel-proj-cmd-url" title="เลือกจาก URL ของคำสั่งในโปรเจกต์" style="width:36px; padding:4px; cursor:pointer;" onchange="if(this.value){document.getElementById('inp-proj-weburl').value=this.value;updateProjSlugPreview();this.value='';}">
                            <option value="">▼</option>
                        </select>
                    </div>
                </div>
            </div>
            <div id="projSlugLivePreview" style="font-size:0.75rem; color:#38bdf8; background:rgba(56,189,248,0.08); border:1px solid rgba(56,189,248,0.2); padding:6px 9px; border-radius:6px; margin-bottom:10px;"></div>
            <div class="field">
                <label>โฟลเดอร์โปรเจกต์ (Path)</label>
                <div style="display:flex; gap:6px;">
                    <input type="text" id="inp-proj-dir" value="./">
                    <button class="btn btn-ghost" type="button" onclick="browseProjectFolder()">📂 เลือก</button>
                </div>
            </div>
            <div class="field"><label>รายละเอียดการทำงาน</label><input type="text" id="inp-proj-desc" placeholder="อธิบายสั้นๆ เกี่ยวกับโปรเจกต์นี้"></div>
            <div style="display:flex; gap:8px; margin-top:14px;">
                <button class="btn btn-danger" id="btnDeleteProjInModal" style="display:none; padding:7px 10px;" onclick="document.getElementById('projectModal').classList.remove('show'); askDeleteProject();">🗑️ ลบ</button>
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="document.getElementById('projectModal').classList.remove('show')">ยกเลิก</button>
                <button class="btn btn-primary" style="flex:1.2; justify-content:center;" onclick="saveProjectForm()">บันทึก</button>
            </div>
        </div>
    </div>

    <!-- Popup เลือกโฟลเดอร์บนหน้าเว็บ (ใช้ได้ทั้ง Ubuntu Server, Linux, Windows Web) -->
    <div class="modal-backdrop" id="webFolderBrowserModal" style="z-index:1100;">
        <div class="modal-box" style="max-width:480px;">
            <h3 style="color:#38bdf8; margin-bottom:6px;">📂 เลือกโฟลเดอร์ในเครื่อง Server</h3>
            <div style="display:flex; gap:6px; align-items:center; margin-bottom:8px;">
                <button class="btn btn-ghost" style="padding:5px 9px;" onclick="loadWebDirList('..')">⬆ ขึ้น</button>
                <button class="btn btn-ghost" style="padding:5px 9px;" onclick="loadWebDirList('~')">🏠 Home</button>
                <input type="text" id="webBrowserCurrentPath" readonly style="flex:1; padding:6px 9px; border-radius:7px; border:1px solid var(--border); background:var(--bg-main); color:#7dd3fc; font-family:monospace; font-size:0.78rem;">
            </div>
            <div class="scan-check-list" id="webBrowserDirList" style="max-height:260px;"></div>
            <div style="display:flex; gap:8px; margin-top:12px;">
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="document.getElementById('webFolderBrowserModal').classList.remove('show')">ยกเลิก</button>
                <button class="btn btn-primary" style="flex:1.4; justify-content:center;" onclick="confirmWebSelectedFolder()">✅ เลือกโฟลเดอร์นี้</button>
            </div>
        </div>
    </div>

    <!-- Popup ยืนยันก่อนเพิ่มคำสั่งอัตโนมัติหลังสแกนโปรเจกต์ -->
    <div class="modal-backdrop" id="autoScanConfirmModal">
        <div class="modal-box" style="max-width:490px;">
            <h3 style="color:#38bdf8; margin-bottom:6px;">🔍 พบคำสั่งใหม่ในโปรเจกต์นี้</h3>
            <p style="color:var(--text-muted); font-size:0.8rem; margin:0 0 8px 0;">
                ระบบสแกนพบคำสั่งใน <code style="color:#fbbf24;">package.json</code> ที่ยังไม่มีในแถบด้านซ้าย กรุณาเลือกคำสั่งที่ต้องการเพิ่มอัตโนมัติ:
            </p>
            <div class="scan-check-list" id="autoScanCheckList"></div>
            <div style="display:flex; gap:8px; margin-top:12px;">
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="document.getElementById('autoScanConfirmModal').classList.remove('show')">ข้ามไปก่อน</button>
                <button class="btn btn-primary" style="flex:1.4; justify-content:center;" id="btnConfirmAutoAdd" onclick="confirmAutoAddScripts()">✅ เพิ่มคำสั่งที่เลือก</button>
            </div>
        </div>
    </div>

    <div class="modal-backdrop" id="confirmModal">
        <div class="modal-box">
            <h3 id="confirmModalTitle">ยืนยันการลบคำสั่ง</h3>
            <p id="confirmModalDesc" style="color:var(--text-muted); font-size:0.84rem;">ต้องการลบคำสั่งนี้ออกจากโปรเจกต์ใช่หรือไม่?</p>
            <div style="display:flex; gap:8px; margin-top:14px;">
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="document.getElementById('confirmModal').classList.remove('show')">ยกเลิก</button>
                <button class="btn" style="flex:1; justify-content:center; background:#ef4444; color:white;" id="confirmDelBtn">ยืนยันการลบ</button>
            </div>
        </div>
    </div>

    <div class="modal-backdrop" id="pinLockModal" style="z-index:2000; background:rgba(7,10,18,0.96);">
        <div class="modal-box" style="max-width:340px; text-align:center;">
            <div style="font-size:2.2rem; margin-bottom:6px;">🔒</div>
            <h3 style="margin-bottom:6px;">ยืนยันรหัส PIN เข้าใช้งานระยะไกล</h3>
            <p style="color:var(--text-muted); font-size:0.8rem; margin:0 0 14px 0;">คุณกำลังเข้าถึง DevLauncher Pro จากภายนอก กรุณากรอกรหัส PIN ที่ตั้งไว้</p>
            <input type="password" id="unlockPinInput" placeholder="กรอกรหัส PIN..." onkeydown="if(event.key==='Enter') submitUnlockPin()" style="width:100%; text-align:center; letter-spacing:4px; font-size:1.1rem; padding:10px; border-radius:8px; border:1px solid var(--accent); background:var(--bg-main); color:white; margin-bottom:10px; outline:none;">
            <button class="btn btn-primary" style="width:100%; justify-content:center; padding:9px;" onclick="submitUnlockPin()">🔓 ปลดล็อกเข้าใช้งาน</button>
        </div>
    </div>

    <!-- Popup ถามตอนติดตั้ง/เปิดใช้งานครั้งแรก (First-Time Tunnel Setup Wizard) -->
    <div class="modal-backdrop" id="firstSetupModal" style="z-index:1500;">
        <div class="modal-box" style="max-width:450px;">
            <div style="display:flex; align-items:center; gap:10px; margin-bottom:8px;">
                <span style="font-size:1.8rem;">🌍</span>
                <div>
                    <h3 style="margin:0; color:#38bdf8;">ตั้งค่า Cloudflare Tunnel สำหรับทดสอบ</h3>
                    <div style="font-size:0.75rem; color:var(--text-muted);">ตรวจพบการติดตั้งใหม่ — คุณต้องการเปิดใช้งาน Tunnel เลยหรือไม่?</div>
                </div>
            </div>
            <div class="field">
                <label>💬 Discord Webhook URL (ส่งลิงก์เข้าแชทอัตโนมัติ - ไม่บังคับ)</label>
                <input type="text" id="setupDiscordInput" placeholder="https://discord.com/api/webhooks/...">
            </div>
            <div class="field">
                <label>🔒 ตั้งรหัส PIN ป้องกันการเข้าถึงจากภายนอก (ไม่บังคับ)</label>
                <input type="text" id="setupPinInput" maxlength="10" placeholder="เช่น 1234">
            </div>
            <label style="display:flex; align-items:center; gap:6px; font-size:0.78rem; color:#cbd5e1; cursor:pointer; margin-top:6px;">
                <input type="checkbox" id="setupAutoTunnelCheck"> ⚡ เปิดรัน Cloudflare Tunnel อัตโนมัติทุกครั้งที่เปิดโปรแกรม
            </label>
            <div style="display:flex; gap:8px; margin-top:14px;">
                <button class="btn btn-ghost" style="flex:1; justify-content:center;" onclick="finishFirstSetup(false)">ข้ามไปก่อน</button>
                <button class="btn btn-primary" style="flex:1.4; justify-content:center;" onclick="finishFirstSetup(true)">🚀 บันทึก & เปิด Tunnel ทันที</button>
            </div>
        </div>
    </div>

    <div class="toast" id="toast"></div>

    <script>
        let config = { activeProjectId: '', projects: [] };
        let commands = [];
        let customTerms = [];
        let activeId = '';
        let secondaryActiveId = '';
        let isSplitView = false;
        let currentCategory = 'all';
        let activeTopTab = '';
        let lastRunningMap = {};
        let lastLogsMap = {};
        let lastHealthMap = {};
        let lastDbStatus = {};
        let currentTunnelUrl = '';
        let pendingAutoScripts = [];
        let cmdHistory = [];
        let cmdHistoryIdx = -1;
        let serverPlatform = '';
        let firstSetupPrompted = false;

        const CAT_BADGES = {
            web: { text: 'เว็บ', cls: 'cat-web' },
            api: { text: 'API', cls: 'cat-api' },
            other: { text: 'อื่นๆ', cls: 'cat-other' }
        };

        function describeNpmScript(name, cmdStr = '') {
            const n = name.toLowerCase();
            const c = cmdStr.toLowerCase();
            if (c.includes('tailwindcss') || n.includes('css')) {
                return c.includes('--watch') || c.includes('-w')
                    ? 'คอมไพล์ไฟล์ Tailwind CSS อัตโนมัติแบบ Real-time เมื่อแก้โค้ด'
                    : 'คอมไพล์และบีบอัดไฟล์ CSS สำหรับใช้งานจริง';
            }
            if (n === 'dev' || n.includes('dev')) return 'เปิดเซิร์ฟเวอร์โหมดพัฒนา (Development) พร้อมรีโหลดอัตโนมัติ';
            if (n === 'start' || n.includes('start')) return 'เริ่มต้นรันระบบหลัก / เซิร์ฟเวอร์ใช้งานจริง';
            if (n === 'build' || n.includes('build')) return 'คอมไพล์และรวมไฟล์โปรเจกต์เพื่อเตรียมอัปโหลดขึ้น Production';
            if (n.includes('lint')) return 'ตรวจสอบความถูกต้องและรูปแบบการเขียนโค้ด (Code Linter)';
            if (n.includes('test')) return 'รันชุดทดสอบระบบอัตโนมัติ (Unit / Integration Test)';
            if (n.includes('preview')) return 'จำลองเปิดดูหน้าเว็บหลังจาก Build เสร็จแล้ว';
            if (n.includes('format') || c.includes('prettier')) return 'จัดรูปแบบโค้ดให้สวยงามเป็นระเบียบอัตโนมัติ';
            if (n.includes('migrate') || c.includes('prisma')) return 'จัดการโครงสร้างฐานข้อมูล / อัปเดตตาราง (Database Migration)';
            if (n.includes('seed')) return 'เพิ่มข้อมูลเริ่มต้นตัวอย่างลงในฐานข้อมูล';
            if (n.includes('api') || n.includes('server')) return 'เปิดเซิร์ฟเวอร์หลังบ้าน (Backend API)';
            if (n.includes('exe') || c.includes('electron')) return 'รันหรือแพ็กโปรแกรมเป็นไฟล์แอปพลิเคชัน Desktop (.exe)';
            return 'รันคำสั่งเฉพาะของโปรเจกต์ตามที่ตั้งค่าไว้ใน package.json';
        }

        function showToast(msg) {
            const t = document.getElementById('toast');
            t.textContent = msg;
            t.classList.add('show');
            setTimeout(() => t.classList.remove('show'), 2500);
        }

        function copyWebUrl() {
            navigator.clipboard.writeText('http://localhost:${PORT}');
            showToast('คัดลอกลิงก์ http://localhost:${PORT} แล้ว');
        }

        // สลับเปิด/ปิดหน้าจอ Split Terminal (แบ่ง 2 จอ)
        function toggleSplitView() {
            isSplitView = !isSplitView;
            const pane2 = document.getElementById('secondaryTermPane');
            const btn = document.getElementById('btnSplitView');
            pane2.style.display = isSplitView ? 'flex' : 'none';
            btn.classList.toggle('active', isSplitView);
            if (isSplitView) {
                populateSecondarySelect();
                if (!secondaryActiveId && commands.length > 1) {
                    const otherCmd = commands.find(c => c.id !== activeId);
                    secondaryActiveId = otherCmd ? otherCmd.id : commands[0].id;
                    document.getElementById('secondaryTermSelect').value = secondaryActiveId;
                }
            }
            renderTerminalNow();
        }

        function populateSecondarySelect() {
            const sel = document.getElementById('secondaryTermSelect');
            if (!sel) return;
            const opts = [
                ...commands.map(c => \`<option value="\${c.id}">\${c.name} ($ \${c.command})</option>\`),
                ...customTerms.map(t => \`<option value="\${t.id}">💻 \${t.name}</option>\`),
                '<option value="git_console">🌿 Git Console</option>',
                '<option value="tunnel_console">🌍 Public Tunnel Log</option>'
            ].join('');
            if (sel.innerHTML !== opts) {
                const prev = secondaryActiveId;
                sel.innerHTML = opts;
                if (prev) sel.value = prev;
            }
        }

        // เปิดหน้าต่าง New Terminal สำหรับพิมพ์คำสั่งเอง
        async function openNewTerminal() {
            const res = await fetch('/api/terminal/new', { method: 'POST' });
            const data = await res.json();
            if (data && data.id) {
                activeId = data.id;
                await syncData();
                const inp = document.getElementById('customCmdInput');
                if (inp) inp.focus();
                showToast('💻 เปิด ' + data.name + ' พร้อมพิมพ์คำสั่งแล้ว');
            }
        }

        async function sendCustomTerminalCmd() {
            const inp = document.getElementById('customCmdInput');
            const cmd = inp.value.trim();
            if (!cmd) return;
            cmdHistory.push(cmd);
            cmdHistoryIdx = cmdHistory.length;
            inp.value = '';

            await fetch('/api/terminal/exec', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: activeId, command: cmd })
            });
            syncData();
        }

        async function stopCustomTerminalCmd() {
            if (!activeId.startsWith('term_custom_')) return;
            await fetch(\`/api/stop?id=\${activeId}\`, { method: 'POST' });
            syncData();
        }

        function handleCustomTermKey(e) {
            if (e.key === 'Enter') {
                sendCustomTerminalCmd();
            } else if (e.key === 'ArrowUp') {
                if (cmdHistoryIdx > 0) {
                    cmdHistoryIdx--;
                    e.target.value = cmdHistory[cmdHistoryIdx] || '';
                }
                e.preventDefault();
            } else if (e.key === 'ArrowDown') {
                if (cmdHistoryIdx < cmdHistory.length - 1) {
                    cmdHistoryIdx++;
                    e.target.value = cmdHistory[cmdHistoryIdx] || '';
                } else {
                    cmdHistoryIdx = cmdHistory.length;
                    e.target.value = '';
                }
                e.preventDefault();
            }
        }

        async function removeCustomTerminal(termId) {
            await fetch(\`/api/terminal/close?id=\${termId}\`, { method: 'POST' });
            if (activeId === termId) {
                activeId = commands.length > 0 ? commands[0].id : '';
            }
            syncData();
        }

        const POPUP_TITLES = {
            menu: '☰ เลือกเมนูเครื่องมือ',
            scripts: '📜 คำสั่ง (Tech Stack & Scripts)',
            routes: '🌐 จัดการเส้นทาง Tunnel (/ชื่อโปรเจกต์)',
            quick: '⚡ เครื่องมือด่วน & ตั้งค่าระบบ',
            info: '📋 รายละเอียดโปรเจกต์',
            md: '📖 คู่มือเอกสาร (.md)',
            env: '🔑 จัดการไฟล์ .env',
            api: '🚀 ทดสอบ API (Mini Tester)'
        };

        function openMobileMenuPicker() {
            selectPopupTab('menu');
        }

        function openToolsPopup(tab) {
            selectPopupTab(tab);
        }

        function selectPopupTab(tab) {
            activeTopTab = tab;
            const box = document.getElementById('toolsPopupBox');
            box.classList.toggle('vertical-compact', tab === 'quick' || tab === 'menu');
            document.getElementById('toolsPopupTitle').textContent = POPUP_TITLES[tab] || 'เครื่องมือ';

            document.getElementById('toolsPopupBackdrop').classList.add('open');
            document.getElementById('btnMoreTools').classList.add('active');

            ['menu', 'scripts', 'routes', 'quick', 'info', 'md', 'env', 'api'].forEach(t => {
                const navBtn = document.getElementById('nav-' + t);
                if (navBtn) navBtn.classList.toggle('active', t === tab);
                const secEl = document.getElementById('dsec-' + t);
                if (secEl) secEl.classList.toggle('active', t === tab);
            });

            if (tab === 'scripts' || tab === 'info') loadProjectInfo();
            if (tab === 'routes') renderTunnelRoutesManager();
            if (tab === 'quick') {
                scanPkg();
                loadStartupStatus();
                if (config.settings) {
                    document.getElementById('discordWebhookInput').value = config.settings.discordWebhook || '';
                    document.getElementById('tunnelPinInput').value = config.settings.tunnelPin || '';
                    document.getElementById('crashAlertCheck').checked = config.settings.crashAlert !== false;
                }
                renderActiveTunnelLinks();
            }
            if (tab === 'md') refreshMdList();
            if (tab === 'env') loadEnv();
        }

        function renderActiveTunnelLinks() {
            const box = document.getElementById('activeTunnelLinksBox');
            if (!box) return;
            if (!currentTunnelUrl) {
                box.style.display = 'none';
                return;
            }
            box.style.display = 'block';
            const projItems = (config.projects || []).filter(p => p.webUrl && p.slug).map(p => {
                const fullLink = \`\${currentTunnelUrl}/\${p.slug}/\`;
                return \`<div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-top:4px; padding-top:4px; border-top:1px dashed rgba(255,255,255,0.1);">
                    <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">🌐 <strong>\${p.name}</strong>: <a href="\${fullLink}" target="_blank" style="color:#38bdf8;">/\${p.slug}/</a></span>
                    <button class="btn btn-ghost" style="padding:2px 7px; font-size:0.7rem;" onclick="navigator.clipboard.writeText('\${fullLink}'); showToast('คัดลอกลิงก์แล้ว');">คัดลอก</button>
                </div>\`;
            }).join('');
            box.innerHTML = \`
                <div style="color:#34d399; font-weight:700; margin-bottom:4px;">● Single Tunnel กำลังออนไลน์:</div>
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                    <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">🎛️ หน้าควบคุม: <a href="\${currentTunnelUrl}" target="_blank" style="color:#38bdf8;">\${currentTunnelUrl}</a></span>
                    <button class="btn btn-ghost" style="padding:2px 7px; font-size:0.7rem;" onclick="navigator.clipboard.writeText('\${currentTunnelUrl}'); showToast('คัดลอกลิงก์แล้ว');">คัดลอก</button>
                </div>
                \${projItems}
            \`;
        }

        function closeToolsPopup() {
            activeTopTab = '';
            document.getElementById('toolsPopupBackdrop').classList.remove('open');
            document.getElementById('btnMoreTools').classList.remove('active');
            ['menu', 'scripts', 'routes', 'quick', 'info', 'md', 'env', 'api'].forEach(t => {
                const navBtn = document.getElementById('nav-' + t);
                if (navBtn) navBtn.classList.remove('active');
            });
        }

        function renderTunnelRoutesManager() {
            const banner = document.getElementById('routesTunnelStatusBanner');
            const listEl = document.getElementById('tunnelRoutesManagerList');
            if (!banner || !listEl) return;

            const domain = currentTunnelUrl || 'https://xxxx.trycloudflare.com';
            if (currentTunnelUrl) {
                banner.innerHTML = \`
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
                        <div style="font-size:0.82rem;">
                            <span style="color:#34d399; font-weight:700;">● Tunnel ออนไลน์อยู่:</span>
                            <a href="\${currentTunnelUrl}" target="_blank" style="color:#38bdf8; margin-left:6px; font-family:monospace;">\${currentTunnelUrl}</a>
                        </div>
                        <button class="btn btn-ghost" style="padding:4px 10px; font-size:0.74rem;" onclick="navigator.clipboard.writeText('\${currentTunnelUrl}'); showToast('คัดลอกลิงก์หลักแล้ว');">📋 คัดลอกลิงก์หลัก</button>
                    </div>
                \`;
            } else {
                banner.innerHTML = \`
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; font-size:0.8rem; color:var(--text-muted);">
                        <span>⚪ ยังไม่ได้เปิด Cloudflare Tunnel (ตัวอย่างลิงก์จะแสดงเป็น <code>https://xxxx.trycloudflare.com/slug/</code>)</span>
                        <button class="btn btn-primary" style="padding:4px 10px; font-size:0.74rem;" onclick="startTunnelFromDrawer()">🌍 เปิด Tunnel ตอนนี้</button>
                    </div>
                \`;
            }

            const projects = config.projects || [];
            if (projects.length === 0) {
                listEl.innerHTML = '<div style="color:var(--text-muted); font-size:0.82rem;">ยังไม่มีโปรเจกต์</div>';
                return;
            }

            listEl.innerHTML = projects.map(p => {
                const safeSlug = (p.slug || '').replace(/"/g, '&quot;');
                const safeWebUrl = (p.webUrl || '').replace(/"/g, '&quot;');
                const fullUrl = p.slug ? \`\${domain}/\${p.slug}/\` : '';
                const isActiveProj = p.id === config.activeProjectId;
                return \`
                <div style="background:rgba(255,255,255,0.03); border:1px solid \${isActiveProj ? 'rgba(56,189,248,0.4)' : 'var(--border)'}; border-radius:9px; padding:11px 12px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
                        <div style="display:flex; align-items:center; gap:6px;">
                            <strong style="font-size:0.9rem; color:#f8fafc;">\${p.name}</strong>
                            \${isActiveProj ? '<span class="badge-ok">กำลังเลือกอยู่</span>' : ''}
                        </div>
                        <div style="display:flex; gap:5px;">
                            \${fullUrl ? \`<button class="btn btn-ghost" style="padding:3px 8px; font-size:0.72rem;" onclick="navigator.clipboard.writeText('\${fullUrl}'); showToast('คัดลอกลิงก์แล้ว');">📋 คัดลอกลิงก์</button>\` : ''}
                            \${(currentTunnelUrl && p.slug) ? \`<a href="\${fullUrl}" target="_blank" class="btn btn-ghost" style="padding:3px 8px; font-size:0.72rem; text-decoration:none; color:#38bdf8;">🌐 เปิดเว็บ</a>\` : ''}
                        </div>
                    </div>

                    <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end;">
                        <div style="flex:1; min-width:150px;">
                            <label style="display:block; font-size:0.72rem; color:var(--text-muted); margin-bottom:3px;">เส้นทาง Tunnel (/slug)</label>
                            <input type="text" id="route-slug-\${p.id}" value="\${safeSlug}" placeholder="เช่น shop" style="width:100%; padding:6px 9px; border-radius:6px; border:1px solid var(--border); background:var(--bg-main); color:#7dd3fc; font-family:monospace; font-size:0.8rem;">
                        </div>
                        <div style="flex:1.4; min-width:190px;">
                            <label style="display:block; font-size:0.72rem; color:var(--text-muted); margin-bottom:3px;">ปลายทาง Local URL</label>
                            <input type="text" id="route-url-\${p.id}" value="\${safeWebUrl}" placeholder="http://localhost:3000" style="width:100%; padding:6px 9px; border-radius:6px; border:1px solid var(--border); background:var(--bg-main); color:white; font-family:monospace; font-size:0.8rem;">
                        </div>
                        <button class="btn btn-primary" style="padding:6px 12px; font-size:0.78rem;" onclick="saveSingleProjectRoute('\${p.id}')">💾 บันทึก</button>
                    </div>
                    <div style="font-size:0.72rem; color:var(--text-muted); margin-top:6px;">
                        ลิงก์เข้าถึง: <code style="color:#38bdf8;">\${fullUrl || '(ยังไม่ตั้งชื่อเส้นทาง)'}</code> \${p.webUrl ? '→ <code>' + p.webUrl + '</code>' : ''}
                    </div>
                </div>
                \`;
            }).join('');
        }

        async function saveSingleProjectRoute(projId) {
            const proj = (config.projects || []).find(p => p.id === projId);
            if (!proj) return;
            const slugInput = document.getElementById('route-slug-' + projId);
            const urlInput = document.getElementById('route-url-' + projId);
            const slug = (slugInput ? slugInput.value : '').trim().toLowerCase().replace(/^\\/+/, '');
            const webUrl = (urlInput ? urlInput.value : '').trim();

            if (!slug) return showToast('⚠️ กรุณากรอกชื่อเส้นทาง /slug');
            if (slug === 'api') return showToast('⚠️ ห้ามใช้ชื่อเส้นทาง api');
            if ((config.projects || []).some(p => p.slug && p.slug.toLowerCase() === slug && p.id !== projId)) {
                return showToast('⚠️ ชื่อเส้นทาง /' + slug + ' ซ้ำกับโปรเจกต์อื่นแล้ว');
            }

            await fetch('/api/project/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: proj.id,
                    name: proj.name,
                    slug,
                    webUrl,
                    rootDir: proj.rootDir || './',
                    description: proj.description || ''
                })
            });
            showToast(\`💾 บันทึกเส้นทาง /\${slug} เรียบร้อยแล้ว\`);
            await syncData();
            renderTunnelRoutesManager();
        }

        function setCategory(cat) {
            currentCategory = cat;
            document.querySelectorAll('.cat-btn').forEach((el, idx) => {
                const cats = ['all', 'web', 'api', 'other'];
                el.classList.toggle('active', cats[idx] === cat);
            });
            renderCards(lastRunningMap);
        }

        async function moveCommandOrder(cmdId, direction) {
            await fetch('/api/config/reorder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: cmdId, direction })
            });
            syncData();
        }

        function renderCards(runningMap) {
            const list = document.getElementById('cards-list');
            const filtered = currentCategory === 'all' ? commands : commands.filter(c => (c.category || 'other') === currentCategory);
            document.getElementById('countLabel').textContent = \`คำสั่งทั้งหมด (\${filtered.length})\`;

            let customTermHtml = '';
            if (customTerms.length > 0) {
                customTermHtml = customTerms.map(t => {
                    const isRun = !!runningMap[t.id];
                    return \`
                    <div class="cmd-card \${t.id === activeId ? 'selected' : ''}" id="card-\${t.id}" onclick="selectCard('\${t.id}')">
                        <div class="cmd-meta">
                            <div class="cmd-title-row">
                                <span class="status-dot \${isRun ? 'running' : ''}" id="dot-\${t.id}"></span>
                                <span class="cmd-title">💻 \${t.name}</span>
                                <span class="tag-cat cat-term">Interactive</span>
                            </div>
                            <div class="cmd-code" title="\${t.cwd}">📂 \${t.cwd}</div>
                        </div>
                        <div class="cmd-actions" onclick="event.stopPropagation()">
                            <button class="act-icon" title="ปิด Terminal นี้" onclick="removeCustomTerminal('\${t.id}')">✕</button>
                        </div>
                    </div>\`;
                }).join('');
            }

            if (filtered.length === 0 && !customTermHtml) {
                list.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:28px 10px; font-size:0.84rem;">ยังไม่มีคำสั่งในหมวดนี้<br>กด "+ เพิ่มคำสั่ง" หรือ "+ New Terminal" ด้านบนได้เลย</div>';
                return;
            }

            const cmdCardsHtml = filtered.map((c, idx) => {
                const isRun = !!runningMap[c.id];
                const cat = CAT_BADGES[c.category] || CAT_BADGES.other;
                const descHtml = c.description ? \`<div class="cmd-desc" title="\${c.description}">\${c.description}</div>\` : '';
                const delayBadge = (c.delaySec && c.delaySec > 0) ? \`<span class="badge-delay" title="หน่วงเวลา \${c.delaySec} วินาที">⏳ \${c.delaySec}s</span>\` : '';
                return \`
                <div class="cmd-card \${c.id === activeId ? 'selected' : ''}" id="card-\${c.id}" onclick="selectCard('\${c.id}')">
                    <div class="reorder-col" onclick="event.stopPropagation()">
                        <button class="reorder-btn" title="เลื่อนขึ้น" onclick="moveCommandOrder('\${c.id}', 'up')" \${idx === 0 ? 'disabled style="opacity:0.3;"' : ''}>▲</button>
                        <button class="reorder-btn" title="เลื่อนลง" onclick="moveCommandOrder('\${c.id}', 'down')" \${idx === filtered.length - 1 ? 'disabled style="opacity:0.3;"' : ''}>▼</button>
                    </div>

                    <div class="cmd-meta">
                        <div class="cmd-title-row">
                            <span class="status-dot \${isRun ? 'running' : ''}" id="dot-\${c.id}"></span>
                            <span class="cmd-title" title="\${c.name}">\${c.name}</span>
                            <span class="tag-cat \${cat.cls}">\${cat.text}</span>
                            \${delayBadge}
                            <span id="health-\${c.id}"></span>
                        </div>
                        \${descHtml}
                        <div class="cmd-code" title="$ \${c.command}">$ \${c.command}</div>
                    </div>

                    <div class="cmd-actions" onclick="event.stopPropagation()">
                        \${c.url ? \`<button class="act-icon" title="เปิดหน้าเว็บ (\${c.url})" onclick="quickAction('\${c.cwd}', 'url', '\${c.url}')">🌐</button>\` : ''}
                        <button class="act-icon" title="รีสตาร์ท" onclick="restartCmd('\${c.id}')">🔄</button>
                        <button class="act-icon" title="แก้ไข" onclick="openFormModal('\${c.id}')">✎</button>
                        <button class="act-icon" title="ลบ" onclick="askDelete('\${c.id}')">✕</button>
                        <button class="btn-run-toggle \${isRun ? 'running' : ''}" id="btn-tog-\${c.id}" style="background:\${c.color}" onclick="toggleCmd('\${c.id}')">
                            \${isRun ? '⏹ หยุด' : '▶ รัน'}
                        </button>
                    </div>
                </div>
                \`;
            }).join('');

            list.innerHTML = customTermHtml + cmdCardsHtml;
            updateStatus(runningMap);
        }

        function updateStatus(runningMap) {
            customTerms.forEach(t => {
                const isRun = !!runningMap[t.id];
                const card = document.getElementById(\`card-\${t.id}\`);
                const dot = document.getElementById(\`dot-\${t.id}\`);
                if (card) card.classList.toggle('selected', t.id === activeId);
                if (dot) dot.classList.toggle('running', isRun);
            });

            commands.forEach(c => {
                const isRun = !!runningMap[c.id];
                const card = document.getElementById(\`card-\${c.id}\`);
                const dot = document.getElementById(\`dot-\${c.id}\`);
                const btn = document.getElementById(\`btn-tog-\${c.id}\`);
                const healthEl = document.getElementById(\`health-\${c.id}\`);

                if (card) card.classList.toggle('selected', c.id === activeId);
                if (dot) dot.classList.toggle('running', isRun);
                if (btn) {
                    btn.classList.toggle('running', isRun);
                    btn.innerHTML = isRun ? '⏹ หยุด' : '▶ รัน';
                }
                if (healthEl && c.url) {
                    const code = lastHealthMap[c.id];
                    if (code && code >= 200 && code < 400) {
                        healthEl.className = 'badge-ok';
                        healthEl.textContent = \`\${code}\`;
                    } else {
                        healthEl.className = '';
                        healthEl.textContent = '';
                    }
                }
            });
        }

        async function toggleCmd(id) {
            const isRun = !!lastRunningMap[id];
            activeId = id;
            await fetch(\`/api/\${isRun ? 'stop' : 'start'}?id=\${id}\`, { method: 'POST' });
            syncData();
        }

        async function restartCmd(id) {
            activeId = id;
            showToast('กำลังรีสตาร์ทคำสั่ง...');
            await fetch(\`/api/stop?id=\${id}\`, { method: 'POST' });
            setTimeout(async () => {
                await fetch(\`/api/start?id=\${id}\`, { method: 'POST' });
                syncData();
            }, 550);
        }

        function selectCard(id) {
            activeId = id;
            syncData();
            if (id.startsWith('term_custom_')) {
                setTimeout(() => {
                    const inp = document.getElementById('customCmdInput');
                    if (inp) inp.focus();
                }, 50);
            }
        }

        async function runCategoryGroup() {
            const filtered = currentCategory === 'all' ? commands : commands.filter(c => (c.category || 'other') === currentCategory);
            for (const c of filtered) {
                if (!lastRunningMap[c.id]) await fetch(\`/api/start?id=\${c.id}\`, { method: 'POST' });
            }
            showToast(\`สั่งรันพร้อมกันทั้งหมด (\${filtered.length} รายการ)\`);
            syncData();
        }

        async function runSequentialGroup() {
            const filtered = currentCategory === 'all' ? commands : commands.filter(c => (c.category || 'other') === currentCategory);
            if (!filtered.length) return;
            showToast(\`⛓️ เริ่มรันต่อเนื่องตามลำดับ (\${filtered.length} รายการ)...\`);
            for (let i = 0; i < filtered.length; i++) {
                const c = filtered[i];
                if (!lastRunningMap[c.id]) {
                    activeId = c.id;
                    await fetch(\`/api/start?id=\${c.id}\`, { method: 'POST' });
                    await syncData();
                }
                const waitSec = (c.delaySec && c.delaySec > 0) ? c.delaySec : 2;
                if (i < filtered.length - 1) {
                    await new Promise(r => setTimeout(r, waitSec * 1000));
                }
            }
            showToast('✅ สั่งรันครบตามลำดับเรียบร้อยแล้ว');
        }

        async function stopAll() {
            await fetch('/api/stop-all', { method: 'POST' });
            showToast('หยุดการทำงานทั้งหมดแล้ว');
            syncData();
        }

        async function quickAction(cwd, type, url) {
            await fetch('/api/open', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cwd, type, url })
            });
        }

        async function startTunnelFromDrawer() {
            const portVal = document.getElementById('tunnelPortInput').value.trim() || '${PORT}';
            selectCard('tunnel_console');
            closeToolsPopup();
            await fetch('/api/tunnel', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: portVal })
            });
            showToast('กำลังสร้าง Single Public Tunnel URL...');
            syncData();
        }

        async function saveRemoteSettings(autoTestDiscord = false) {
            const discordWebhook = document.getElementById('discordWebhookInput').value.trim();
            const tunnelPin = document.getElementById('tunnelPinInput').value.trim();
            const crashAlert = document.getElementById('crashAlertCheck').checked;
            await fetch('/api/settings/remote', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ discordWebhook, tunnelPin, crashAlert })
            });
            showToast('💾 บันทึกการตั้งค่า Discord และ PIN เรียบร้อยแล้ว');
            await syncData();
            if (autoTestDiscord && discordWebhook) {
                const res = await fetch('/api/discord/test', { method: 'POST' });
                const data = await res.json();
                showToast(data.message);
            }
        }

        async function testDiscordWebhook() {
            await saveRemoteSettings(true);
        }

        async function loadStartupStatus() {
            const res = await fetch('/api/startup');
            const data = await res.json();
            const cb = document.getElementById('winStartupCheck');
            if (cb) {
                cb.disabled = !data.supported;
                cb.checked = !!data.enabled;
            }
            const linuxBox = document.getElementById('linuxCloudflaredBox');
            if (linuxBox) {
                linuxBox.style.display = serverPlatform === 'linux' ? 'block' : 'none';
            }
        }

        async function installCloudflaredOnUbuntu() {
            selectCard('tunnel_console');
            closeToolsPopup();
            showToast('🐧 กำลังติดตั้ง cloudflared บน Ubuntu / Debian...');
            const res = await fetch('/api/tunnel/install-linux', { method: 'POST' });
            const data = await res.json();
            showToast(data.message);
            syncData();
        }

        async function finishFirstSetup(startTunnelNow) {
            const discordWebhook = document.getElementById('setupDiscordInput').value.trim();
            const tunnelPin = document.getElementById('setupPinInput').value.trim();
            const autoStartTunnel = document.getElementById('setupAutoTunnelCheck').checked;

            await fetch('/api/settings/remote', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    discordWebhook,
                    tunnelPin,
                    crashAlert: true,
                    setupCompleted: true,
                    autoStartTunnel
                })
            });

            document.getElementById('firstSetupModal').classList.remove('show');
            if (startTunnelNow) {
                selectCard('tunnel_console');
                await fetch('/api/tunnel', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url: '${PORT}' })
                });
                showToast('🌍 บันทึกค่าและกำลังเปิด Cloudflare Tunnel...');
            } else {
                showToast('✅ บันทึกการตั้งค่าเริ่มต้นแล้ว');
            }
            syncData();
        }

        async function toggleWindowsStartup(enable) {
            const res = await fetch('/api/startup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enable })
            });
            const data = await res.json();
            showToast(data.message || 'อัปเดตการตั้งค่าแล้ว');
        }

        function exportConfigBackup() {
            const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'devlauncher-backup-' + new Date().toISOString().slice(0, 10) + '.json';
            a.click();
            URL.revokeObjectURL(url);
            showToast('📤 ดาวน์โหลดไฟล์สำรองการตั้งค่าเรียบร้อยแล้ว');
        }

        function importConfigBackup(event) {
            const file = event.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (e) => {
                try {
                    const parsed = JSON.parse(e.target.result);
                    const res = await fetch('/api/config/import-full', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(parsed)
                    });
                    const data = await res.json();
                    showToast(data.message || 'นำเข้าการตั้งค่าสำเร็จ');
                    await syncData();
                } catch (err) {
                    showToast('❌ ไฟล์ JSON ไม่ถูกต้อง');
                }
            };
            reader.readAsText(file);
            event.target.value = '';
        }

        function isLocalHostAccess() {
            const h = window.location.hostname;
            return h === 'localhost' || h === '127.0.0.1' || h === '::1';
        }

        function checkRemotePinLock(requiredPin) {
            const modal = document.getElementById('pinLockModal');
            if (!requiredPin || isLocalHostAccess()) {
                modal.classList.remove('show');
                return;
            }
            const savedPin = sessionStorage.getItem('devlauncher_unlocked_pin');
            if (savedPin === requiredPin) {
                modal.classList.remove('show');
            } else {
                modal.classList.add('show');
            }
        }

        function submitUnlockPin() {
            const entered = document.getElementById('unlockPinInput').value.trim();
            const requiredPin = (config.settings && config.settings.tunnelPin) || '';
            if (entered === requiredPin) {
                sessionStorage.setItem('devlauncher_unlocked_pin', entered);
                document.getElementById('pinLockModal').classList.remove('show');
                document.getElementById('unlockPinInput').value = '';
                showToast('🔓 ปลดล็อกเรียบร้อยแล้ว');
            } else {
                showToast('❌ รหัส PIN ไม่ถูกต้อง');
            }
        }

        async function doKillPort() {
            const port = document.getElementById('killPortInput').value;
            if (!port) return showToast('กรุณากรอกเลขพอร์ต');
            const res = await fetch(\`/api/kill-port?port=\${port}\`, { method: 'POST' });
            const data = await res.json();
            showToast(data.message);
        }

        async function killPortAndRestart(port, cmdId) {
            showToast(\`⚡ กำลังเคลียร์พอร์ต \${port} และรันใหม่...\`);
            const res = await fetch(\`/api/kill-port?port=\${port}\`, { method: 'POST' });
            const data = await res.json();
            showToast(data.message);
            if (cmdId && !cmdId.startsWith('term_custom_')) {
                setTimeout(async () => {
                    await fetch(\`/api/start?id=\${cmdId}\`, { method: 'POST' });
                    syncData();
                }, 600);
            }
        }

        const ANSI_COLORS = {
            30: '#64748b', 31: '#f87171', 32: '#4ade80', 33: '#facc15',
            34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#f1f5f9',
            90: '#94a3b8', 91: '#fca5a5', 92: '#86efac', 93: '#fde047',
            94: '#93c5fd', 95: '#d8b4fe', 96: '#67e8f9', 97: '#ffffff'
        };

        function ansiToHtml(escapedText) {
            let fg = '';
            let bold = false;
            let isOpen = false;
            const regex = /(?:\\u001b|\\x1b|\\033)\\[([0-9;]*)m/gi;

            let out = escapedText.replace(regex, (_, codesStr) => {
                const codes = codesStr ? codesStr.split(';').map(Number) : [0];
                codes.forEach(c => {
                    if (c === 0) { fg = ''; bold = false; }
                    else if (c === 1) { bold = true; }
                    else if (c === 22) { bold = false; }
                    else if (c === 39) { fg = ''; }
                    else if (ANSI_COLORS[c]) { fg = ANSI_COLORS[c]; }
                });
                let closeTag = isOpen ? '</span>' : '';
                isOpen = false;
                if (fg || bold) {
                    let styles = [];
                    if (fg) styles.push('color:' + fg);
                    if (bold) styles.push('font-weight:700');
                    isOpen = true;
                    return closeTag + '<span style="' + styles.join(';') + '">';
                }
                return closeTag;
            });
            if (isOpen) out += '</span>';
            return out;
        }

        function explainLogAnomalyThai(plainLower, targetCmdId) {
            if (plainLower.includes('eaddrinuse') || plainLower.includes('address already in use')) {
                const portMatch = plainLower.match(/:(\d{2,5})/);
                const portNum = portMatch ? portMatch[1] : '';
                const portTxt = portNum ? 'พอร์ต ' + portNum : 'พอร์ตนี้';
                const quickFixBtn = portNum
                    ? \`<br><button class="quick-fix-port-btn" onclick="killPortAndRestart('\${portNum}', '\${targetCmdId}')">⚡ เคลียร์พอร์ต \${portNum} แล้วรันใหม่ทันที</button>\`
                    : '';
                return {
                    type: 'err',
                    msg: \`💡 สรุปสาเหตุ: \${portTxt} กำลังถูกโปรแกรมอื่นใช้งานอยู่ (พอร์ตซ้ำ)\${quickFixBtn}\`
                };
            }
            if (plainLower.includes('cannot find module') || plainLower.includes('err_module_not_found') || plainLower.includes('module not found')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: หาไฟล์หรือแพ็กเกจ (Module) ไม่พบ — ลองรันคำสั่ง "npm install" หรือตรวจสอบชื่อไฟล์/Path ที่ import' };
            }
            if (plainLower.includes('enoent') && plainLower.includes('package.json')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: ไม่พบไฟล์ package.json ในโฟลเดอร์ที่เลือก — กรุณาตรวจสอบตั้งค่าโฟลเดอร์โปรเจกต์ (⚙️) ให้ถูกต้อง' };
            }
            if (plainLower.includes('econnrefused')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: เชื่อมต่อปลายทางไม่ได้ (Connection Refused) — อาจยังไม่ได้เปิดฐานข้อมูล (MySQL/MongoDB) หรือเซิร์ฟเวอร์ API ปลายทางยังไม่ทำงาน' };
            }
            if (plainLower.includes('syntaxerror') || plainLower.includes('unexpected token')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: โค้ดเขียนผิดหลักไวยากรณ์ (Syntax Error) — เช่น ลืมปิดวงเล็บ ปีกกา หรือเครื่องหมายคำพูดในไฟล์ที่แจ้งเตือน' };
            }
            if (plainLower.includes('typeerror') || plainLower.includes('referenceerror')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: เรียกใช้ตัวแปรที่ไม่ได้ประกาศ หรือเข้าถึงค่าที่เป็น null / undefined ในโค้ด' };
            }
            if (plainLower.includes('missing script')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: ไม่มีชื่อคำสั่ง npm script นี้ในไฟล์ package.json ของโปรเจกต์' };
            }
            if (plainLower.includes('is not recognized as an internal or external command') || plainLower.includes('command not found')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: เครื่องคอมพิวเตอร์ไม่รู้จักคำสั่งนี้ — อาจยังไม่ได้ติดตั้งโปรแกรมหรือแพ็กเกจที่จำเป็น' };
            }
            if (plainLower.includes('caniuse-lite is outdated')) {
                return { type: 'warn', msg: '💡 คำแนะนำ (ไม่กระทบการทำงาน): ฐานข้อมูลเบราว์เซอร์ของ Tailwind/Browserslist เก่าแล้ว สามารถอัปเดตได้ด้วยการรันคำสั่ง "npx update-browserslist-db@latest"' };
            }
            if (plainLower.includes('deprecated')) {
                return { type: 'warn', msg: '💡 คำเตือน: แพ็กเกจบางตัวเป็นเวอร์ชันเก่า (Deprecated) ยังใช้งานได้ปกติแต่ควรอัปเดตในอนาคต' };
            }
            if (plainLower.includes('npm err!')) {
                return { type: 'err', msg: '💡 สรุปสาเหตุ: คำสั่ง npm ทำงานล้มเหลว กรุณาตรวจสอบข้อความ Error ด้านบนหรือเช็กการเชื่อมต่ออินเทอร์เน็ต' };
            }
            return null;
        }

        function formatLogHtml(lines, targetCmdId) {
            const keyword = document.getElementById('logSearchInput').value.trim().toLowerCase();
            const onlyErr = document.getElementById('onlyErrorCheck').checked;

            const filtered = lines.filter(line => {
                const plain = line.replace(/(?:\\u001b|\\x1b|\\033)\\[[0-9;]*[a-zA-Z]/gi, '').toLowerCase();
                const isErrOrWarn = plain.includes('error') || plain.includes('err!') || plain.includes('exception') || plain.includes('failed') || line.includes('❌') || line.includes('⚠');
                if (onlyErr && !isErrOrWarn) return false;
                if (keyword && !plain.includes(keyword)) return false;
                return true;
            });

            return filtered.map(rawLine => {
                const plainLower = rawLine.replace(/(?:\\u001b|\\x1b|\\033)\\[[0-9;]*[a-zA-Z]/gi, '').toLowerCase();
                let escaped = rawLine.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                escaped = ansiToHtml(escaped);
                escaped = escaped.replace(/(https?:\\/\\/[^\\s<\\]\\)"',]+)/g, '<a onclick="quickAction(\\'\\', \\'url\\', \\'$1\\')">$1</a>');

                const thaiHint = explainLogAnomalyThai(plainLower, targetCmdId);
                const hintHtml = thaiHint ? \`<span class="log-thai-hint \${thaiHint.type}">\${thaiHint.msg}</span>\` : '';

                if (plainLower.includes('error') || plainLower.includes('err!') || plainLower.includes('exception') || plainLower.includes('failed') || rawLine.includes('❌')) {
                    return \`<span class="log-err">\${escaped}</span>\${hintHtml}\`;
                }
                if (plainLower.includes('warn') || rawLine.includes('⚠')) {
                    return \`<span class="log-warn">\${escaped}</span>\${hintHtml}\`;
                }
                return escaped + hintHtml;
            }).join('\\n');
        }

        function renderTerminalNow() {
            const output = document.getElementById('term-output');
            const isBottom = output.scrollHeight - output.clientHeight <= output.scrollTop + 45;
            const lines = lastLogsMap[activeId] || [];
            output.innerHTML = lines.length ? formatLogHtml(lines, activeId) : 'เลือกคำสั่งด้านซ้ายแล้วกด "▶ รัน" หรือกดปุ่ม "+ New Terminal" เพื่อพิมพ์คำสั่งเอง...';
            if (isBottom) output.scrollTop = output.scrollHeight;

            if (isSplitView) {
                const output2 = document.getElementById('term-output-2');
                const isBottom2 = output2.scrollHeight - output2.clientHeight <= output2.scrollTop + 45;
                const lines2 = lastLogsMap[secondaryActiveId] || [];
                output2.innerHTML = lines2.length ? formatLogHtml(lines2, secondaryActiveId) : 'เลือกคำสั่งจากแถบด้านบนของจอที่ 2 เพื่อดู Log คู่กัน...';
                if (isBottom2) output2.scrollTop = output2.scrollHeight;
            }
        }

        async function clearCurrentLog() {
            await fetch(\`/api/clear?id=\${activeId}\`, { method: 'POST' });
            syncData();
        }
        function copyCurrentLog() {
            navigator.clipboard.writeText(document.getElementById('term-output').innerText);
            showToast('คัดลอก Log แล้ว');
        }

        function renderDbStatusFooter(dbMap) {
            const bar = document.getElementById('dbStatusBar');
            if (!bar || !dbMap) return;
            const items = Object.keys(dbMap).map(name => {
                const isOn = !!dbMap[name];
                return \`<span class="db-badge" title="\${name}: \${isOn ? 'เปิดทำงานอยู่' : 'ปิดอยู่'}"><span class="db-dot \${isOn ? 'on' : ''}"></span>\${name}</span>\`;
            }).join('');
            bar.innerHTML = items;
        }

        async function syncData() {
            try {
                const res = await fetch('/api/status');
                const data = await res.json();
                lastRunningMap = data.running;
                lastLogsMap = data.logs;
                lastHealthMap = data.health || {};
                lastDbStatus = data.dbStatus || {};
                currentTunnelUrl = data.tunnelUrl || '';
                serverPlatform = data.platform || '';
                config = data.config;

                if (!firstSetupPrompted && config.settings && config.settings.setupCompleted === false) {
                    firstSetupPrompted = true;
                    document.getElementById('firstSetupModal').classList.add('show');
                }

                checkRemotePinLock(config.settings && config.settings.tunnelPin);
                if (activeTopTab === 'quick') renderActiveTunnelLinks();

                const sel = document.getElementById('projectSelect');
                const projOptions = config.projects.map(p => \`<option value="\${p.id}" \${p.id === config.activeProjectId ? 'selected' : ''}>\${p.name}</option>\`).join('');
                if (sel.innerHTML !== projOptions) sel.innerHTML = projOptions;

                const activeProj = config.projects.find(p => p.id === config.activeProjectId) || config.projects[0];
                const newCmds = activeProj ? activeProj.commands : [];
                const newCustomTerms = data.customTerminals || [];

                if (JSON.stringify(commands) !== JSON.stringify(newCmds) || JSON.stringify(customTerms) !== JSON.stringify(newCustomTerms)) {
                    commands = newCmds;
                    customTerms = newCustomTerms;
                    if (!activeId && commands.length > 0) activeId = commands[0].id;
                    renderCards(data.running);
                    if (isSplitView) populateSecondarySelect();
                } else {
                    updateStatus(data.running);
                }

                const activeCmd = commands.find(c => c.id === activeId);
                const activeCustomTerm = customTerms.find(t => t.id === activeId);
                let titleText = activeCmd ? \`📟 \${activeCmd.name} ($ \${activeCmd.command})\` : '📟 Terminal Output';
                if (activeCustomTerm) titleText = \`💻 \${activeCustomTerm.name} (\${activeCustomTerm.cwd})\`;
                if (activeId === 'git_console') titleText = '🌿 Git Console';
                if (activeId === 'tunnel_console') titleText = '🌍 Public Tunnel Log (Single Cloudflare Tunnel)';
                document.getElementById('termHeaderInfo').textContent = titleText;

                const inputBar = document.getElementById('customTermInputBar');
                const isCustomTerm = !!activeCustomTerm;
                inputBar.classList.toggle('show', isCustomTerm);
                if (isCustomTerm) {
                    const stopBtn = document.getElementById('btnStopCustomTerm');
                    stopBtn.style.display = lastRunningMap[activeId] ? 'inline-flex' : 'none';
                }

                renderTerminalNow();
                renderDbStatusFooter(lastDbStatus);

                if (data.stats) {
                    document.getElementById('sysMetrics').textContent = \`RAM: \${data.stats.ramPercent}% (\${data.stats.ramUsedGB}/\${data.stats.ramTotalGB} GB) | CPU: \${data.stats.cpuLoad}\`;
                }
            } catch (e) {}
        }

        async function switchProject(projId) {
            await fetch(\`/api/project/switch?id=\${projId}\`, { method: 'POST' });
            activeId = '';
            await syncData();
            await checkAndPromptAutoScan();
        }

        function autoFillProjSlug() {
            const editId = document.getElementById('edit-proj-id').value;
            if (editId) return;
            const rawName = document.getElementById('inp-proj-name').value;
            const slug = rawName.toLowerCase().trim().replace(/[^a-z0-9ก-๙_-]+/g, '-').replace(/^-+|-+$/g, '');
            document.getElementById('inp-proj-slug').value = slug;
            updateProjSlugPreview();
        }

        function updateProjSlugPreview() {
            const box = document.getElementById('projSlugLivePreview');
            if (!box) return;
            const editId = document.getElementById('edit-proj-id').value;
            const slug = document.getElementById('inp-proj-slug').value.trim().toLowerCase().replace(/^\\/+/, '');
            const webUrl = document.getElementById('inp-proj-weburl').value.trim();
            const domain = currentTunnelUrl || 'https://xxxx.trycloudflare.com';

            if (!slug) {
                box.innerHTML = '💡 ระบุชื่อเส้นทาง เช่น <code>shop</code> หรือ <code>api-v2</code> เพื่อเข้าผ่าน Tunnel';
                return;
            }
            if (slug === 'api') {
                box.innerHTML = '<span style="color:#f87171;">⚠️ ห้ามใช้ชื่อ <b>api</b> เพราะจะซ้ำกับเส้นทางระบบหลังบ้านของ DevLauncher Pro</span>';
                return;
            }
            const isDup = (config.projects || []).some(p => p.slug && p.slug.toLowerCase() === slug && p.id !== editId);
            if (isDup) {
                box.innerHTML = \`<span style="color:#fbbf24;">⚠️ เส้นทาง <b>/\${slug}</b> ซ้ำกับโปรเจกต์อื่นแล้ว กรุณาเปลี่ยนชื่อใหม่</span>\`;
                return;
            }
            box.innerHTML = \`🔗 ลิงก์เข้าโปรเจกต์: <strong>\${domain}/\${slug}/</strong> \${webUrl ? '→ <code>' + webUrl + '</code>' : '(ยังไม่ระบุ Local URL)'}\`;
        }

        function openProjectModal(isEdit = false) {
            const activeProj = config.projects.find(p => p.id === config.activeProjectId) || config.projects[0];
            const urlSelect = document.getElementById('sel-proj-cmd-url');
            const cmdUrls = (isEdit && activeProj && activeProj.commands)
                ? activeProj.commands.filter(c => c.url && c.url.startsWith('http'))
                : [];
            urlSelect.style.display = cmdUrls.length > 0 ? 'block' : 'none';
            urlSelect.innerHTML = '<option value="">▼ เลือกจากคำสั่ง</option>' +
                cmdUrls.map(c => \`<option value="\${c.url}">\${c.name} (\${c.url})</option>\`).join('');

            if (isEdit) {
                document.getElementById('projModalTitle').textContent = 'ตั้งค่าโปรเจกต์';
                document.getElementById('edit-proj-id').value = activeProj.id;
                document.getElementById('inp-proj-name').value = activeProj.name || '';
                document.getElementById('inp-proj-slug').value = activeProj.slug || '';
                document.getElementById('inp-proj-weburl').value = activeProj.webUrl || '';
                document.getElementById('inp-proj-dir').value = activeProj.rootDir || './';
                document.getElementById('inp-proj-desc').value = activeProj.description || '';
                document.getElementById('btnDeleteProjInModal').style.display = config.projects.length > 1 ? 'inline-flex' : 'none';
            } else {
                document.getElementById('projModalTitle').textContent = 'เพิ่มโปรเจกต์ใหม่';
                document.getElementById('edit-proj-id').value = '';
                document.getElementById('inp-proj-name').value = '';
                document.getElementById('inp-proj-slug').value = '';
                document.getElementById('inp-proj-weburl').value = 'http://localhost:3000';
                document.getElementById('inp-proj-dir').value = './';
                document.getElementById('inp-proj-desc').value = '';
                document.getElementById('btnDeleteProjInModal').style.display = 'none';
            }
            updateProjSlugPreview();
            document.getElementById('projectModal').classList.add('show');
        }

        async function browseProjectFolder() {
            const res = await fetch('/api/dialog/folder');
            const data = await res.json();
            if (data.path) {
                document.getElementById('inp-proj-dir').value = data.path;
                if (!document.getElementById('inp-proj-name').value.trim()) {
                    const folderName = data.path.split(/[\\\\/]/).filter(Boolean).pop();
                    if (folderName) {
                        document.getElementById('inp-proj-name').value = folderName;
                        autoFillProjSlug();
                    }
                }
            } else {
                const startPath = document.getElementById('inp-proj-dir').value.trim() || './';
                document.getElementById('webFolderBrowserModal').classList.add('show');
                loadWebDirList(startPath);
            }
        }

        let currentBrowsingAbsPath = '';
        async function loadWebDirList(targetDir) {
            let queryPath = targetDir;
            if (targetDir === '..' && currentBrowsingAbsPath) {
                queryPath = currentBrowsingAbsPath + '/..';
            }
            const res = await fetch(\`/api/fs/dirs?path=\${encodeURIComponent(queryPath)}\`);
            const data = await res.json();
            if (!data.success) return showToast(data.message || 'เปิดโฟลเดอร์ไม่ได้');
            currentBrowsingAbsPath = data.currentPath;
            document.getElementById('webBrowserCurrentPath').value = data.currentPath;
            const listEl = document.getElementById('webBrowserDirList');
            if (!data.dirs || data.dirs.length === 0) {
                listEl.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:20px; font-size:0.8rem;">(ไม่มีโฟลเดอร์ย่อยข้างใน)</div>';
                return;
            }
            listEl.innerHTML = data.dirs.map(d => \`
                <div class="row-item" style="cursor:pointer; margin-bottom:2px;" onclick="loadWebDirList('\${d.fullPath.replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'")}')">
                    <span style="color:#f8fafc; font-weight:600;">📁 \${d.name}</span>
                    <span style="color:var(--text-muted); font-size:0.75rem;">เปิด ›</span>
                </div>
            \`).join('');
        }

        function confirmWebSelectedFolder() {
            if (!currentBrowsingAbsPath) return;
            document.getElementById('inp-proj-dir').value = currentBrowsingAbsPath;
            if (!document.getElementById('inp-proj-name').value.trim()) {
                const folderName = currentBrowsingAbsPath.split(/[\\\\/]/).filter(Boolean).pop();
                if (folderName) {
                    document.getElementById('inp-proj-name').value = folderName;
                    autoFillProjSlug();
                }
            }
            document.getElementById('webFolderBrowserModal').classList.remove('show');
            showToast('เลือกโฟลเดอร์แล้ว');
        }

        async function saveProjectForm() {
            const id = document.getElementById('edit-proj-id').value;
            const name = document.getElementById('inp-proj-name').value.trim();
            const slug = document.getElementById('inp-proj-slug').value.trim().toLowerCase().replace(/^\\/+/, '');
            const webUrl = document.getElementById('inp-proj-weburl').value.trim();
            const rootDir = document.getElementById('inp-proj-dir').value.trim() || './';
            const description = document.getElementById('inp-proj-desc').value.trim();
            if (!name) return showToast('กรุณากรอกชื่อโปรเจกต์');
            if (slug === 'api') return showToast('⚠️ ห้ามใช้ชื่อเส้นทาง api');
            if ((config.projects || []).some(p => p.slug && p.slug.toLowerCase() === slug && p.id !== id)) {
                return showToast('⚠️ ชื่อเส้นทาง /' + slug + ' ซ้ำกับโปรเจกต์อื่นแล้ว');
            }

            await fetch('/api/project/save', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id, name, slug, webUrl, rootDir, description })
            });
            document.getElementById('projectModal').classList.remove('show');
            showToast('บันทึกโปรเจกต์เรียบร้อย');
            await syncData();
            await checkAndPromptAutoScan();
        }

        function askDeleteProject() {
            if (!config.projects || config.projects.length <= 1) {
                return showToast('ไม่สามารถลบโปรเจกต์สุดท้ายได้ (ต้องมีอย่างน้อย 1 โปรเจกต์)');
            }
            const activeProj = config.projects.find(p => p.id === config.activeProjectId) || config.projects[0];
            document.getElementById('confirmModalTitle').textContent = 'ยืนยันการลบโปรเจกต์';
            document.getElementById('confirmModalDesc').textContent = \`ต้องการลบโปรเจกต์ "\${activeProj.name}" และคำสั่งทั้งหมดในโปรเจกต์นี้ใช่หรือไม่?\`;
            document.getElementById('confirmModal').classList.add('show');
            document.getElementById('confirmDelBtn').onclick = async () => {
                const res = await fetch(\`/api/project/delete?id=\${activeProj.id}\`, { method: 'POST' });
                const data = await res.json();
                document.getElementById('confirmModal').classList.remove('show');
                if (data.success) {
                    activeId = '';
                    showToast('ลบโปรเจกต์เรียบร้อยแล้ว');
                    await syncData();
                } else {
                    showToast(data.message || 'ลบโปรเจกต์ไม่สำเร็จ');
                }
            };
        }

        async function checkAndPromptAutoScan() {
            try {
                const res = await fetch('/api/scan-pkg?cwd=./');
                const data = await res.json();
                if (!data.success || !data.scripts) return;

                const existingCmds = new Set(commands.map(c => c.command.trim().toLowerCase()));
                const newItems = [];

                Object.keys(data.scripts).forEach(k => {
                    const fullCmd = 'npm run ' + k;
                    if (!existingCmds.has(fullCmd.toLowerCase())) {
                        const rawScript = data.scripts[k];
                        const cat = (k.includes('api') || k.includes('server')) ? 'api' : (k.includes('dev') || k.includes('css') || k.includes('web') ? 'web' : 'other');
                        newItems.push({
                            scriptName: k,
                            command: fullCmd,
                            rawScript,
                            description: describeNpmScript(k, rawScript),
                            category: cat
                        });
                    }
                });

                if (newItems.length === 0) return;

                pendingAutoScripts = newItems;
                const listEl = document.getElementById('autoScanCheckList');
                listEl.innerHTML = newItems.map((item, idx) => {
                    const cat = CAT_BADGES[item.category] || CAT_BADGES.other;
                    return \`
                    <label class="scan-check-item">
                        <input type="checkbox" class="auto-scan-cb" data-idx="\${idx}" checked>
                        <div style="flex:1; min-width:0;">
                            <div style="display:flex; align-items:center; gap:6px; margin-bottom:2px;">
                                <strong style="font-size:0.88rem; color:#f8fafc;">\${item.command}</strong>
                                <span class="tag-cat \${cat.cls}">\${cat.text}</span>
                            </div>
                            <div style="font-size:0.76rem; color:#cbd5e1; line-height:1.3;">\${item.description}</div>
                            <div style="font-size:0.7rem; color:var(--text-muted); font-family:monospace; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">$ \${item.rawScript}</div>
                        </div>
                    </label>\`;
                }).join('');

                document.getElementById('autoScanConfirmModal').classList.add('show');
            } catch (e) {}
        }

        async function confirmAutoAddScripts() {
            const checkboxes = document.querySelectorAll('.auto-scan-cb:checked');
            if (checkboxes.length === 0) {
                document.getElementById('autoScanConfirmModal').classList.remove('show');
                return showToast('ไม่ได้เลือกคำสั่งใดๆ');
            }

            let addedCount = 0;
            for (const cb of checkboxes) {
                const idx = parseInt(cb.getAttribute('data-idx'), 10);
                const item = pendingAutoScripts[idx];
                if (!item) continue;
                await fetch('/api/config/save', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: 'cmd_' + Date.now() + '_' + idx + '_' + item.scriptName,
                        category: item.category,
                        name: item.scriptName,
                        description: item.description,
                        command: item.command,
                        cwd: './',
                        url: '',
                        color: item.category === 'web' ? '#10b981' : (item.category === 'api' ? '#8b5cf6' : '#f59e0b'),
                        autoRun: false,
                        delaySec: 0
                    })
                });
                addedCount++;
            }

            document.getElementById('autoScanConfirmModal').classList.remove('show');
            showToast(\`เพิ่มคำสั่งอัตโนมัติเรียบร้อย (\${addedCount} รายการ)\`);
            await syncData();
        }

        async function loadProjectInfo() {
            const res = await fetch('/api/project/inspect');
            const data = await res.json();
            const activeProj = config.projects.find(p => p.id === config.activeProjectId) || {};
            document.getElementById('infoProjTitle').textContent = activeProj.name || 'โปรเจกต์';
            document.getElementById('scriptsProjTitle').textContent = \`คำสั่งในโปรเจกต์: \${activeProj.name || 'โปรเจกต์'}\`;
            document.getElementById('infoProjPath').textContent = data.rootPath || activeProj.rootDir || './';
            document.getElementById('infoProjDesc').textContent = activeProj.description || (data.pkgInfo && data.pkgInfo.description) || 'ยังไม่ได้ระบุคำอธิบายโปรเจกต์';

            if (!data.exists) {
                document.getElementById('infoTechStack').innerHTML = '<span style="color:#f87171;">ไม่พบโฟลเดอร์นี้</span>';
                document.getElementById('infoScriptsList').innerHTML = '<span style="color:#f87171; font-size:0.8rem;">ไม่พบโฟลเดอร์โปรเจกต์</span>';
                return;
            }
            document.getElementById('infoTechStack').innerHTML = data.stack.length
                ? data.stack.map(s => \`<span class="tech-pill">\${s}</span>\`).join('')
                : '<span style="font-size:0.78rem; color:var(--text-muted);">ทั่วไป</span>';

            const scripts = (data.pkgInfo && data.pkgInfo.scripts) ? data.pkgInfo.scripts : {};
            const scriptKeys = Object.keys(scripts);
            document.getElementById('infoScriptsList').innerHTML = scriptKeys.length
                ? scriptKeys.map(k => {
                    const desc = describeNpmScript(k, scripts[k]);
                    const safeDesc = desc.replace(/'/g, "\\'");
                    return \`
                    <div class="row-item" style="align-items:flex-start;">
                        <div class="script-info-col">
                            <strong style="color:#f8fafc;">npm run \${k}</strong>
                            <div class="script-desc-txt">\${desc}</div>
                            <div class="script-raw-txt" title="\${scripts[k]}">$ \${scripts[k]}</div>
                        </div>
                        <button class="btn btn-primary" style="padding:4px 10px; font-size:0.74rem; flex-shrink:0;" onclick="importSingleScript('\${k}', './', '\${safeDesc}')">+ เพิ่มปุ่ม</button>
                    </div>\`;
                }).join('')
                : '<div style="font-size:0.78rem; color:var(--text-muted);">ไม่พบรายการ scripts ใน package.json</div>';

            document.getElementById('infoFilesTree').innerHTML = data.topItems.map(item => {
                const isMd = !item.isDir && item.name.toLowerCase().endsWith('.md');
                return \`
                <div class="row-item">
                    <span>\${item.isDir ? '📁' : (isMd ? '📖' : '📄')} \${item.name}</span>
                    \${isMd ? \`<button class="btn btn-ghost" style="padding:2px 8px; font-size:0.72rem; color:#38bdf8;" onclick="openMdDirectly('\${item.name}')">อ่าน</button>\` : ''}
                </div>\`;
            }).join('');

            const deps = data.pkgInfo ? [...data.pkgInfo.dependencies, ...data.pkgInfo.devDependencies] : [];
            document.getElementById('infoDepsCloud').innerHTML = deps.map(d => \`<span class="dep-pill">\${d}</span>\`).join('');
        }

        let currentMdRaw = '';
        let isMdRawMode = false;
        function renderMarkdownSimple(md) {
            let html = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            html = html.replace(/\`\`\`([\\s\\S]*?)\`\`\`/g, '<pre><code>$1</code></pre>');
            html = html.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
            html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
            html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
            html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');
            html = html.replace(/\\*\\*(.*?)\\*\\*/g, '<strong>$1</strong>');
            html = html.replace(/^[\\*\\-] (.*$)/gim, '<li>$1</li>');
            html = html.replace(/\\n/g, '<br>');
            return html;
        }
        async function refreshMdList(preferred = '') {
            const res = await fetch('/api/project/inspect');
            const data = await res.json();
            const sel = document.getElementById('mdFileSelect');
            const files = data.mdFiles || [];
            if (!files.length) {
                sel.innerHTML = '<option value="">-- ไม่มีไฟล์ .md --</option>';
                document.getElementById('mdRenderBox').textContent = 'ไม่พบไฟล์ .md ในโปรเจกต์นี้';
                return;
            }
            sel.innerHTML = files.map(f => \`<option value="\${f}">\${f}</option>\`).join('');
            if (preferred && files.includes(preferred)) sel.value = preferred;
            loadSelectedMd();
        }
        async function loadSelectedMd() {
            const file = document.getElementById('mdFileSelect').value;
            if (!file) return;
            const res = await fetch(\`/api/md?file=\${encodeURIComponent(file)}\`);
            const data = await res.json();
            if (!data.success) return;
            currentMdRaw = data.content;
            document.getElementById('mdRenderBox').innerHTML = isMdRawMode
                ? \`<pre style="margin:0; white-space:pre-wrap;">\${currentMdRaw.replace(/</g, '&lt;')}</pre>\`
                : renderMarkdownSimple(currentMdRaw);
        }
        function toggleMdRawMode() {
            isMdRawMode = !isMdRawMode;
            document.getElementById('btnToggleRawMd').textContent = isMdRawMode ? '✨ จัดรูปแบบ' : '📝 ดูโค้ดดิบ (Raw)';
            if (currentMdRaw) loadSelectedMd();
        }
        function openMdDirectly(file) {
            selectPopupTab('md');
            refreshMdList(file);
        }

        async function loadEnv() {
            const file = document.getElementById('envPathInput').value.trim() || '.env';
            const res = await fetch(\`/api/env?file=\${encodeURIComponent(file)}\`);
            const data = await res.json();
            document.getElementById('envTextarea').value = data.content || '';
        }
        async function saveEnv() {
            const file = document.getElementById('envPathInput').value.trim() || '.env';
            const content = document.getElementById('envTextarea').value;
            await fetch('/api/env', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ file, content })
            });
            showToast(\`บันทึก \${file} แล้ว\`);
        }

        async function scanPkg() {
            const cwd = document.getElementById('importCwd').value.trim() || './';
            const res = await fetch(\`/api/scan-pkg?cwd=\${encodeURIComponent(cwd)}\`);
            const data = await res.json();
            const box = document.getElementById('scannedScriptsList');
            if (!data.success) {
                box.innerHTML = \`<div style="color:#f87171; font-size:0.78rem;">\${data.message}</div>\`;
                return;
            }
            box.innerHTML = Object.keys(data.scripts).map(k => {
                const desc = describeNpmScript(k, data.scripts[k]);
                const safeDesc = desc.replace(/'/g, "\\'");
                return \`
                <div class="row-item" style="align-items:flex-start;">
                    <div class="script-info-col">
                        <strong>npm run \${k}</strong>
                        <div class="script-desc-txt">\${desc}</div>
                        <div class="script-raw-txt">\${data.scripts[k]}</div>
                    </div>
                    <button class="btn btn-primary" style="padding:3px 9px; font-size:0.74rem; flex-shrink:0;" onclick="importSingleScript('\${k}', '\${cwd}', '\${safeDesc}')">+ เพิ่ม</button>
                </div>\`;
            }).join('');
        }
        async function importSingleScript(scriptName, cwd, customDesc = '') {
            const cat = (scriptName.includes('api') || scriptName.includes('server')) ? 'api' : (scriptName.includes('dev') || scriptName.includes('css') || scriptName.includes('web') ? 'web' : 'other');
            const desc = customDesc || describeNpmScript(scriptName, '');
            await fetch('/api/config/save', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: 'cmd_' + Date.now() + '_' + scriptName,
                    category: cat, name: scriptName, description: desc, command: 'npm run ' + scriptName,
                    cwd, url: '', color: cat === 'web' ? '#10b981' : (cat === 'api' ? '#8b5cf6' : '#f59e0b'), autoRun: false, delaySec: 0
                })
            });
            showToast(\`เพิ่มปุ่ม "\${scriptName}" แล้ว\`);
            syncData();
        }

        async function doGit(action) {
            const msg = document.getElementById('gitCommitMsg').value.trim();
            selectCard('git_console');
            closeToolsPopup();
            await fetch('/api/git', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, msg })
            });
            if (action === 'push') document.getElementById('gitCommitMsg').value = '';
            syncData();
        }

        async function sendApiTest() {
            const method = document.getElementById('apiMethod').value;
            const targetUrl = document.getElementById('apiUrlInput').value.trim();
            const headersStr = document.getElementById('apiHeadersInput').value.trim();
            const bodyStr = document.getElementById('apiBodyInput').value.trim();
            document.getElementById('apiResOutput').textContent = 'กำลังส่ง Request...';
            const res = await fetch('/api/proxy-test', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ method, targetUrl, headersStr, bodyStr })
            });
            const data = await res.json();
            if (!data.success) {
                document.getElementById('apiResMeta').textContent = '❌ Error';
                document.getElementById('apiResOutput').textContent = data.error;
                return;
            }
            document.getElementById('apiResMeta').textContent = \`Status: \${data.status} (\${data.timeMs} ms)\`;
            try { document.getElementById('apiResOutput').textContent = JSON.stringify(JSON.parse(data.body), null, 2); }
            catch (e) { document.getElementById('apiResOutput').textContent = data.body; }
        }

        function openFormModal(editId = '') {
            document.getElementById('edit-id').value = editId;
            if (editId) {
                const cmd = commands.find(c => c.id === editId);
                document.getElementById('modalTitle').textContent = 'แก้ไขคำสั่ง';
                document.getElementById('inp-category').value = cmd.category || 'other';
                document.getElementById('inp-delay').value = cmd.delaySec || 0;
                document.getElementById('inp-name').value = cmd.name;
                document.getElementById('inp-desc').value = cmd.description || '';
                document.getElementById('inp-cmd').value = cmd.command;
                document.getElementById('inp-cwd').value = cmd.cwd;
                document.getElementById('inp-url').value = cmd.url || '';
                document.getElementById('inp-color').value = cmd.color;
                document.getElementById('inp-autorun').checked = !!cmd.autoRun;
            } else {
                document.getElementById('modalTitle').textContent = 'เพิ่มปุ่มคำสั่งใหม่';
                document.getElementById('inp-category').value = currentCategory === 'all' ? 'web' : currentCategory;
                document.getElementById('inp-delay').value = 0;
                document.getElementById('inp-name').value = '';
                document.getElementById('inp-desc').value = '';
                document.getElementById('inp-cmd').value = '';
                document.getElementById('inp-cwd').value = './';
                document.getElementById('inp-url').value = '';
                document.getElementById('inp-color').value = '#10b981';
                document.getElementById('inp-autorun').checked = false;
            }
            document.getElementById('formModal').classList.add('show');
        }
        function closeFormModal() { document.getElementById('formModal').classList.remove('show'); }

        async function submitForm() {
            const id = document.getElementById('edit-id').value || ('cmd_' + Date.now());
            const payload = {
                id,
                category: document.getElementById('inp-category').value,
                delaySec: parseInt(document.getElementById('inp-delay').value, 10) || 0,
                name: document.getElementById('inp-name').value.trim(),
                description: document.getElementById('inp-desc').value.trim(),
                command: document.getElementById('inp-cmd').value.trim(),
                cwd: document.getElementById('inp-cwd').value.trim() || './',
                url: document.getElementById('inp-url').value.trim(),
                color: document.getElementById('inp-color').value,
                autoRun: document.getElementById('inp-autorun').checked
            };
            if (!payload.name || !payload.command) return showToast('กรุณากรอกข้อมูลให้ครบ');
            await fetch('/api/config/save', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            closeFormModal();
            showToast('บันทึกคำสั่งแล้ว');
            syncData();
        }

        function askDelete(id) {
            document.getElementById('confirmModalTitle').textContent = 'ยืนยันการลบคำสั่ง';
            document.getElementById('confirmModalDesc').textContent = 'ต้องการลบคำสั่งนี้ออกจากโปรเจกต์ใช่หรือไม่?';
            document.getElementById('confirmModal').classList.add('show');
            document.getElementById('confirmDelBtn').onclick = async () => {
                await fetch(\`/api/config/delete?id=\${id}\`, { method: 'POST' });
                document.getElementById('confirmModal').classList.remove('show');
                showToast('ลบคำสั่งแล้ว');
                syncData();
            };
        }

        setInterval(syncData, 950);
        syncData();
    </script>
</body>
</html>
`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    // ตรวจสอบเส้นทาง /ชื่อโปรเจกต์ เพื่อส่งต่อไปยังเว็บของโปรเจกต์นั้นผ่าน Tunnel เดียว
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/') {
        appConfig = loadConfig();
        const segs = url.pathname.split('/').filter(Boolean);
        if (segs.length > 0) {
            const firstSeg = decodeURIComponent(segs[0]).toLowerCase();
            const matchedProj = (appConfig.projects || []).find(p => p.slug && p.slug.toLowerCase() === firstSeg && p.webUrl);
            if (matchedProj) {
                const prefixLen = ('/' + segs[0]).length;
                const restPath = url.pathname.slice(prefixLen) || '/';
                return proxyProjectWebRequest(req, res, matchedProj, restPath + url.search);
            }
        }
    }

    if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(HTML_UI);
    }
    if (url.pathname === '/api/status') {
        appConfig = loadConfig();
        const runningState = {};
        Object.keys(runningProcesses).forEach(k => runningState[k] = true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            config: appConfig,
            running: runningState,
            logs,
            health: healthStatus,
            dbStatus: dbServicesStatus,
            stats: getSystemStats(),
            customTerminals,
            tunnelUrl: activePublicTunnelUrl,
            platform: process.platform
        }));
    }
    if (url.pathname === '/api/terminal/new' && req.method === 'POST') {
        const created = createCustomTerminal();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(created));
    }
    if (url.pathname === '/api/terminal/exec' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { id, command } = JSON.parse(body);
            const result = runInCustomTerminal(id, command);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
        return;
    }
    if (url.pathname === '/api/terminal/close' && req.method === 'POST') {
        const id = url.searchParams.get('id');
        stopCommand(id);
        const idx = customTerminals.findIndex(t => t.id === id);
        if (idx >= 0) customTerminals.splice(idx, 1);
        delete logs[id];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(startCommand(url.searchParams.get('id'))));
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(stopCommand(url.searchParams.get('id'))));
    }
    if (url.pathname === '/api/stop-all' && req.method === 'POST') {
        stopAllCommands();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    if (url.pathname === '/api/kill-port' && req.method === 'POST') {
        return killPort(url.searchParams.get('port'), (result) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    }
    if (url.pathname === '/api/open' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { cwd, type, url: targetUrl } = JSON.parse(body);
            openTarget(cwd, type, targetUrl);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }
    if (url.pathname === '/api/clear' && req.method === 'POST') {
        const id = url.searchParams.get('id');
        if (logs[id]) logs[id] = [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    if (url.pathname === '/api/env' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(readEnvFile(url.searchParams.get('file') || '.env')));
    }
    if (url.pathname === '/api/env' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { file, content } = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(writeEnvFile(file, content)));
        });
        return;
    }
    if (url.pathname === '/api/scan-pkg' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(scanPackageJson(url.searchParams.get('cwd') || './')));
    }
    if (url.pathname === '/api/git' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { action, msg } = JSON.parse(body);
            runGitAction(action, msg, (result) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            });
        });
        return;
    }
    if (url.pathname === '/api/proxy-test' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const payload = JSON.parse(body);
            proxyApiRequest(payload, (result) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            });
        });
        return;
    }
    if (url.pathname === '/api/tunnel' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { url: targetUrl } = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(startPublicTunnel(targetUrl)));
        });
        return;
    }
    if (url.pathname === '/api/tunnel/install-linux' && req.method === 'POST') {
        return installCloudflaredLinux((result) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    }
    if (url.pathname === '/api/settings/remote' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { discordWebhook, tunnelPin, crashAlert, setupCompleted, autoStartTunnel } = JSON.parse(body);
            appConfig = loadConfig();
            const prevSettings = appConfig.settings || {};
            appConfig.settings = {
                discordWebhook: (discordWebhook !== undefined ? discordWebhook : prevSettings.discordWebhook || '').trim(),
                tunnelPin: (tunnelPin !== undefined ? tunnelPin : prevSettings.tunnelPin || '').trim(),
                crashAlert: crashAlert !== undefined ? crashAlert !== false : (prevSettings.crashAlert !== false),
                setupCompleted: setupCompleted !== undefined ? !!setupCompleted : true,
                autoStartTunnel: autoStartTunnel !== undefined ? !!autoStartTunnel : !!prevSettings.autoStartTunnel
            };
            saveConfig(appConfig);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }
    if (url.pathname === '/api/discord/test' && req.method === 'POST') {
        return sendDiscordNotification('🔔 **ทดสอบการเชื่อมต่อสำเร็จ!** DevLauncher Pro พร้อมส่งลิงก์ Cloudflare Tunnel และแจ้งเตือน Crash Alert เข้าห้องนี้แล้วครับ 💻', (result) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    }
    if (url.pathname === '/api/startup' && req.method === 'GET') {
        return getWindowsStartupStatus((result) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    }
    if (url.pathname === '/api/startup' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { enable } = JSON.parse(body);
            setWindowsStartup(!!enable, (result) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            });
        });
        return;
    }
    if (url.pathname === '/api/config/import-full' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const imported = JSON.parse(body);
                if (!imported || !Array.isArray(imported.projects)) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: false, message: 'โครงสร้างไฟล์ Backup ไม่ถูกต้อง' }));
                }
                saveConfig(imported);
                appConfig = loadConfig();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: `📥 นำเข้าข้อมูลสำเร็จ (${appConfig.projects.length} โปรเจกต์)` }));
            } catch (e) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, message: 'อ่านไฟล์ JSON ไม่สำเร็จ' }));
            }
        });
        return;
    }
    if (url.pathname === '/api/config/reorder' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { id, direction } = JSON.parse(body);
            appConfig = loadConfig();
            const proj = getActiveProject(appConfig);
            const idx = proj.commands.findIndex(c => c.id === id);
            if (idx >= 0) {
                const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
                if (targetIdx >= 0 && targetIdx < proj.commands.length) {
                    const temp = proj.commands[idx];
                    proj.commands[idx] = proj.commands[targetIdx];
                    proj.commands[targetIdx] = temp;
                    saveConfig(appConfig);
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }
    if (url.pathname === '/api/dialog/folder' && req.method === 'GET') {
        if (dialog && mainWindow) {
            return dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] }).then(result => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ path: result.canceled ? '' : result.filePaths[0] }));
            });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ path: '', useWebBrowser: true }));
    }
    if (url.pathname === '/api/fs/dirs' && req.method === 'GET') {
        let reqPath = url.searchParams.get('path') || './';
        if (reqPath === '~') reqPath = os.homedir();
        const resolved = path.resolve(BASE_DIR, reqPath);
        try {
            const entries = fs.readdirSync(resolved, { withFileTypes: true });
            const dirs = entries
                .filter(e => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
                .map(e => ({ name: e.name, fullPath: path.join(resolved, e.name) }))
                .sort((a, b) => a.name.localeCompare(b.name));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: true, currentPath: resolved, dirs }));
        } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, message: 'ไม่สามารถเข้าถึงโฟลเดอร์นี้ได้: ' + e.message }));
        }
    }
    if (url.pathname === '/api/project/inspect' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(inspectActiveProject()));
    }
    if (url.pathname === '/api/md' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(readMarkdownFile(url.searchParams.get('file') || 'README.md')));
    }
    if (url.pathname === '/api/project/switch' && req.method === 'POST') {
        appConfig = loadConfig();
        appConfig.activeProjectId = url.searchParams.get('id');
        saveConfig(appConfig);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    if (url.pathname === '/api/project/save' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const { id, name, slug, webUrl, rootDir, description } = JSON.parse(body);
            appConfig = loadConfig();
            const cleanSlug = makeProjectSlug(slug || name, appConfig.projects.length);
            if (id) {
                const proj = appConfig.projects.find(p => p.id === id);
                if (proj) {
                    proj.name = name;
                    proj.slug = cleanSlug;
                    proj.webUrl = (webUrl || '').trim();
                    proj.rootDir = rootDir || './';
                    proj.description = description || '';
                }
            } else {
                const newId = 'proj_' + Date.now();
                appConfig.projects.push({
                    id: newId,
                    name,
                    slug: cleanSlug,
                    webUrl: (webUrl || '').trim(),
                    rootDir: rootDir || './',
                    description: description || '',
                    commands: []
                });
                appConfig.activeProjectId = newId;
            }
            saveConfig(appConfig);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }
    if (url.pathname === '/api/project/delete' && req.method === 'POST') {
        const delId = url.searchParams.get('id');
        appConfig = loadConfig();
        if (appConfig.projects.length <= 1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, message: 'ไม่สามารถลบโปรเจกต์สุดท้ายได้' }));
        }
        const targetProj = appConfig.projects.find(p => p.id === delId);
        if (targetProj && targetProj.commands) {
            targetProj.commands.forEach(c => stopCommand(c.id));
        }
        appConfig.projects = appConfig.projects.filter(p => p.id !== delId);
        if (appConfig.activeProjectId === delId) {
            appConfig.activeProjectId = appConfig.projects[0].id;
        }
        saveConfig(appConfig);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    if (url.pathname === '/api/config/save' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            const item = JSON.parse(body);
            appConfig = loadConfig();
            const proj = getActiveProject(appConfig);
            const idx = proj.commands.findIndex(c => c.id === item.id);
            if (idx >= 0) proj.commands[idx] = item;
            else { proj.commands.push(item); logs[item.id] = []; }
            saveConfig(appConfig);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
        return;
    }
    if (url.pathname === '/api/config/delete' && req.method === 'POST') {
        const id = url.searchParams.get('id');
        stopCommand(id);
        appConfig = loadConfig();
        const proj = getActiveProject(appConfig);
        proj.commands = proj.commands.filter(c => c.id !== id);
        saveConfig(appConfig);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true }));
    }
    res.writeHead(404);
    res.end('Not Found');
});

function createDesktopWindow() {
    const appIcon = nativeImage ? nativeImage.createFromDataURL(COMP_ICON_DATA_URL) : undefined;
    mainWindow = new BrowserWindow({
        width: 1360,
        height: 800,
        minWidth: 420,
        minHeight: 540,
        title: '💻 DevLauncher Pro',
        icon: appIcon,
        autoHideMenuBar: true,
        backgroundColor: '#0b0f19',
        webPreferences: { nodeIntegration: false, contextIsolation: true }
    });
    mainWindow.loadURL(`http://localhost:${PORT}`);

    mainWindow.on('close', (event) => {
        if (!isQuitting && tray) {
            event.preventDefault();
            mainWindow.hide();
            notifyDesktop('💻 DevLauncher Pro ยังทำงานอยู่', 'โปรแกรมย่อลงมุมขวาล่างแล้ว');
        }
    });
}

function setupSystemTray() {
    if (!Tray || !nativeImage) return;
    const icon = nativeImage.createFromDataURL(COMP_ICON_DATA_URL).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    const contextMenu = Menu.buildFromTemplate([
        { label: '💻 เปิดหน้าต่าง DevLauncher Pro', click: () => mainWindow.show() },
        { label: '⏹ หยุดการทำงานทั้งหมด', click: () => stopAllCommands() },
        { type: 'separator' },
        { label: '❌ ออกจากโปรแกรมถาวร', click: () => { isQuitting = true; stopAllCommands(); electronApp.quit(); } }
    ]);
    tray.setToolTip('💻 DevLauncher Pro');
    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => mainWindow.show());
}

server.listen(PORT, '0.0.0.0', () => {
    console.log(`💻 DevLauncher Pro พร้อมใช้งานที่ http://localhost:${PORT}`);

    const proj = getActiveProject(appConfig);
    if (proj && proj.commands) {
        proj.commands.forEach(c => {
            if (c.autoRun) startCommand(c.id);
        });
    }

    if (appConfig.settings && appConfig.settings.autoStartTunnel) {
        startPublicTunnel(PORT);
    }

    if (electronApp) {
        electronApp.whenReady().then(() => {
            createDesktopWindow();
            setupSystemTray();
        });
    }
});