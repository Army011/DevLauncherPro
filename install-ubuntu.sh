#!/usr/bin/env bash
set -e

echo "================================================================"
echo "⚡ DevLauncher Pro (Web Server Edition) - Ubuntu / Debian Setup"
echo "================================================================"

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

# 1. อัปเดตระบบและติดตั้งเครื่องมือพื้นฐาน
echo "📦 [1/5] กำลังอัปเดตแพ็กเกจระบบ..."
sudo apt-get update -y
sudo apt-get install -y curl wget git ca-certificates gnupg lsof psmisc python3

# 2. ติดตั้ง Node.js 20 LTS
if ! command -v node &> /dev/null || [ "$(node -v | cut -d'.' -f1 | tr -d 'v')" -lt 18 ]; then
  echo "🟢 [2/5] กำลังติดตั้ง Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "✅ [2/5] พบ Node.js เวอร์ชัน $(node -v) แล้ว"
fi

# 3. ติดตั้ง cloudflared สำหรับ Cloudflare Tunnel
if ! command -v cloudflared &> /dev/null; then
  echo "🌐 [3/5] กำลังติดตั้ง cloudflared..."
  ARCH=$(dpkg --print-architecture)
  curl -L --output /tmp/cloudflared.deb "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb"
  sudo dpkg -i /tmp/cloudflared.deb
  rm -f /tmp/cloudflared.deb
else
  echo "✅ [3/5] พบ cloudflared ในระบบแล้ว"
fi

# 4. ติดตั้ง PM2 สำหรับรันบริการอัตโนมัติเบื้องหลัง
if ! command -v pm2 &> /dev/null; then
  echo "⚙️ [4/5] กำลังติดตั้ง PM2..."
  sudo npm install -g pm2
else
  echo "✅ [4/5] พบ PM2 ในระบบแล้ว"
fi

# 5. ตั้งค่า Interactive Configuration
echo ""
echo "🛠️ [5/5] ตั้งค่าการเชื่อมต่อและความปลอดภัยเบื้องต้น"
read -p "🔹 พอร์ตสำหรับ DevLauncher Pro [ค่าเริ่มต้น: 9999]: " INPUT_PORT
SERVER_PORT=${INPUT_PORT:-9999}

read -p "🔐 ตั้งรหัส PIN ป้องกันการเข้าถึงจากภายนอก (เว้นว่างหากไม่ตั้ง): " INPUT_PIN
read -p "🔔 Discord Webhook URL (เว้นว่างหากไม่ตั้ง): " INPUT_WEBHOOK
read -p "🚀 ต้องการเปิด Cloudflare Tunnel อัตโนมัติทันทีหรือไม่? (y/N): " AUTO_TUNNEL

node -e '
const fs = require("fs");
const cfgPath = "./commands.json";
let cfg = {
  setupDone: true,
  tunnelPin: "",
  discordWebhook: "",
  terminalSecurity: { winPasswordHash: "", winPasswordSalt: "" },
  gitAuth: { username: "", email: "", token: "" },
  activeProjectId: "default-proj",
  projects: [{
    id: "default-proj",
    name: "โปรเจกต์เริ่มต้น (Default)",
    rootDir: process.cwd(),
    commands: [{
      id: "cmd-1",
      name: "ตรวจสอบเวอร์ชัน Node & ระบบ",
      cmd: "node -v && npm -v",
      category: "other",
      delaySec: 0,
      healthUrl: "",
      desc: "ทดสอบการทำงานของ Node.js และ NPM"
    }]
  }],
  tunnelRoutes: []
};
if (fs.existsSync(cfgPath)) {
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(cfgPath, "utf8")) }; } catch (e) {}
}
cfg.setupDone = true;
cfg.tunnelPin = process.argv[1] || "";
cfg.discordWebhook = process.argv[2] || "";
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
' "$INPUT_PIN" "$INPUT_WEBHOOK"

# รันด้วย PM2
pm2 delete devlauncher-pro 2>/dev/null || true
PORT=$SERVER_PORT pm2 start "$APP_DIR/launcher.js" --name "devlauncher-pro"
pm2 save

if [[ "$AUTO_TUNNEL" =~ ^[Yy]$ ]]; then
  sleep 2
  echo "🌐 กำลังเปิด Cloudflare Tunnel..."
  curl -s -X POST "http://localhost:${SERVER_PORT}/api/tunnel/start" > /dev/null || true
fi

echo ""
echo "================================================================"
echo "🎉 ติดตั้งและเริ่มต้น DevLauncher Pro สำเร็จแล้ว!"
echo "🌐 เข้าใช้งานได้ที่: http://localhost:${SERVER_PORT}"
echo "📊 ดูสถานะ PM2: pm2 status | ดู Log: pm2 logs devlauncher-pro"
echo "================================================================"