#!/usr/bin/env bash
set -e

echo "================================================================"
echo "⚡ DevLauncher Pro (Web Server Edition) - Ubuntu / Debian Setup"
echo "================================================================"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || pwd)"
if [ "$SCRIPT_DIR" = "/dev/fd" ] || [[ "$SCRIPT_DIR" == /proc/* ]]; then
  APP_DIR="$(pwd)"
else
  APP_DIR="$SCRIPT_DIR"
fi
cd "$APP_DIR"

# ตรวจสอบไฟล์หลัก (รองรับทั้ง launcher.js และ devlauncher_pro_server_embedded_ui.js)
ENTRY_FILE="launcher.js"
if [ ! -f "$ENTRY_FILE" ] && [ -f "devlauncher_pro_server_embedded_ui.js" ]; then
  ENTRY_FILE="devlauncher_pro_server_embedded_ui.js"
fi

if [ ! -f "$ENTRY_FILE" ]; then
  echo "❌ ไม่พบไฟล์ launcher.js ในโฟลเดอร์ $APP_DIR กรุณาวางไฟล์ไว้ในโฟลเดอร์เดียวกันก่อนรัน"
  exit 1
fi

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

# 4. ติดตั้ง PM2 สำหรับรันบริการอัตโนมัติเบื้องหลังและเปิดพร้อมเครื่อง
if ! command -v pm2 &> /dev/null; then
  echo "⚙️ [4/5] กำลังติดตั้ง PM2..."
  sudo npm install -g pm2
else
  echo "✅ [4/5] พบ PM2 ในระบบแล้ว"
fi

# 5. ตั้งค่า Interactive Configuration
echo ""
echo "🛠️ [5/5] ตั้งค่าการเชื่อมต่ออัตโนมัติ (ระบบใช้รหัสผ่านบัญชี Ubuntu Server ในการล็อกหน้าแรก)"
read -p "🔹 พอร์ตสำหรับ DevLauncher Pro [ค่าเริ่มต้น: 9999]: " INPUT_PORT
SERVER_PORT=${INPUT_PORT:-9999}

read -p "🔔 Discord Webhook URL (สำหรับส่งลิงก์ Tunnel อัตโนมัติเมื่อเปิดเครื่อง): " INPUT_WEBHOOK

node -e '
const fs = require("fs");
const path = require("path");
const cfgPath = path.join(process.argv[2], "commands.json");
let cfg = {
  setupDone: true,
  autoTunnel: true,
  discordWebhook: "",
  terminalSecurity: { winPasswordHash: "", winPasswordSalt: "" },
  gitAuth: { username: "", email: "", token: "" },
  activeProjectId: "default-proj",
  projects: [{
    id: "default-proj",
    name: "โปรเจกต์เริ่มต้น (Default)",
    rootDir: process.argv[2],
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
cfg.autoTunnel = true;
cfg.discordWebhook = process.argv[1] || "";
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
' "$INPUT_WEBHOOK" "$APP_DIR"

# เปิดพอร์ตบน UFW หากเปิดใช้งานอยู่
if command -v ufw &> /dev/null && sudo ufw status | grep -q "Status: active"; then
  sudo ufw allow "$SERVER_PORT"/tcp || true
fi

# รันด้วย PM2 และตั้งค่าให้เปิดอัตโนมัติเมื่อเปิดเครื่องเซิร์ฟเวอร์ (pm2 startup)
pm2 delete devlauncher-pro 2>/dev/null || true
PORT=$SERVER_PORT pm2 start "$APP_DIR/$ENTRY_FILE" --name "devlauncher-pro"
pm2 save

STARTUP_CMD=$(pm2 startup systemd -u "$USER" --hp "$HOME" | grep -E "sudo env|sudo systemctl" | head -n 1 || true)
if [ -n "$STARTUP_CMD" ]; then
  eval "$STARTUP_CMD" || true
  pm2 save
fi

echo ""
echo "================================================================"
echo "🎉 ติดตั้งและเปิดระบบอัตโนมัติสำเร็จแล้ว!"
echo "🌐 ในเครื่อง: http://localhost:${SERVER_PORT}"
echo "🚀 Cloudflare Tunnel กำลังเปิดอัตโนมัติและจะส่งลิงก์เข้า Discord ทันที!"
echo "📊 ดูสถานะ PM2: pm2 status | ดู Log: pm2 logs devlauncher-pro"
echo "================================================================"