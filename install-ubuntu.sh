#!/usr/bin/env bash
set -e

echo "=================================================================="
echo "💻 DevLauncher Pro - ตัวติดตั้งอัตโนมัติสำหรับ Ubuntu / Debian Server"
echo "=================================================================="
echo ""

# ตรวจสอบสิทธิ์ root หรือ sudo
SUDO=""
if [ "$EUID" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "❌ กรุณารันด้วยสิทธิ์ root หรือติดตั้ง sudo ก่อน"
    exit 1
  fi
fi

# 1. อัปเดตแพ็กเกจพื้นฐาน
echo "🔄 [1/5] กำลังตรวจสอบแพ็กเกจพื้นฐาน (curl, git, ca-certificates)..."
$SUDO apt-get update -y -qq
$SUDO apt-get install -y -qq curl git ca-certificates gnupg lsb-release

# 2. ติดตั้ง Node.js 20 LTS หากยังไม่มี
if ! command -v node >/dev/null 2>&1; then
  echo "📦 [2/5] ไม่พบ Node.js กำลังติดตั้ง Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO -E bash -
  $SUDO apt-get install -y -qq nodejs
else
  echo "✅ [2/5] พบ Node.js เวอร์ชัน $(node -v) แล้ว"
fi

# 3. ดาวน์โหลดโปรเจกต์จาก GitHub (กรณีรันผ่าน curl | bash จากข้างนอกโฟลเดอร์)
INSTALL_DIR="${INSTALL_DIR:-$HOME/DevLauncherPro}"
REPO_URL="${REPO_URL:-}"

if [ ! -f "./launcher.js" ]; then
  if [ -z "$REPO_URL" ]; then
    echo ""
    read -p "🔗 วางลิงก์ GitHub Repo ของคุณ (เช่น https://github.com/username/DevLauncherPro.git): " INPUT_REPO < /dev/tty
    REPO_URL="$INPUT_REPO"
  fi

  if [ -n "$REPO_URL" ]; then
    echo "📥 กำลังดึงโค้ดจาก GitHub ลงใน $INSTALL_DIR ..."
    if [ -d "$INSTALL_DIR/.git" ]; then
      cd "$INSTALL_DIR" && git pull
    else
      git clone "$REPO_URL" "$INSTALL_DIR"
      cd "$INSTALL_DIR"
    fi
  else
    echo "⚠️ ไม่พบไฟล์ launcher.js กรุณาระบุลิงก์ GitHub Repo หรือรันภายในโฟลเดอร์โปรเจกต์"
    exit 1
  fi
else
  INSTALL_DIR="$(pwd)"
  echo "✅ [3/5] พบไฟล์โปรเจกต์ใน $INSTALL_DIR"
fi

# 4. ติดตั้ง cloudflared สำหรับ Ubuntu / Debian (.deb)
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "🌍 [4/5] กำลังติดตั้ง cloudflared สำหรับ Ubuntu / Debian..."
  ARCH=$(dpkg --print-architecture)
  TMP_DEB="/tmp/cloudflared-linux-${ARCH}.deb"
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" -o "$TMP_DEB"
  $SUDO dpkg -i "$TMP_DEB" || $SUDO apt-get install -f -y -qq
  rm -f "$TMP_DEB"
  echo "✅ ติดตั้ง cloudflared สำเร็จ!"
else
  echo "✅ [4/5] พบ cloudflared ติดตั้งไว้แล้ว"
fi

# ติดตั้ง PM2 เพื่อให้รันเบื้องหลังบน Server ได้เสถียร
if ! command -v pm2 >/dev/null 2>&1; then
  echo "⚙️ กำลังติดตั้ง PM2 (Process Manager สำหรับ Ubuntu Server)..."
  $SUDO npm install -g pm2 --silent
fi

echo ""
echo "=================================================================="
echo "🛠️  ตั้งค่าเริ่มต้นสำหรับทดสอบบน Ubuntu / Debian Server"
echo "=================================================================="

# ถามตอนติดตั้งใหม่เลยว่าต้องการเปิด Cloudflare Tunnel หรือไม่
read -p "❓ ต้องการเปิดรัน Cloudflare Tunnel เพื่อรับลิงก์เข้าควบคุมจากภายนอกเลยหรือไม่? (y/n) [ค่าเริ่มต้น: y]: " ASK_TUNNEL < /dev/tty
ASK_TUNNEL=${ASK_TUNNEL:-y}

read -p "💬 ใส่ Discord Webhook URL เพื่อส่งลิงก์ Tunnel เข้าแชทอัตโนมัติ (กด Enter เพื่อข้าม): " ASK_DISCORD < /dev/tty
read -p "🔒 ตั้งรหัส PIN ป้องกันการเข้าถึงจากภายนอก เช่น 1234 (กด Enter เพื่อข้าม): " ASK_PIN < /dev/tty

# สร้างหรืออัปเดตไฟล์ commands.json ด้วย Node.js
node -e '
const fs = require("fs");
const cfgPath = "./commands.json";
let cfg = {
  activeProjectId: "proj_default",
  settings: { discordWebhook: "", tunnelPin: "", crashAlert: true, setupCompleted: true, autoStartTunnel: false },
  projects: [{
    id: "proj_default",
    name: "Ubuntu Server Project",
    slug: "default",
    webUrl: "http://localhost:3000",
    rootDir: "./",
    description: "โปรเจกต์ทดสอบบน Ubuntu / Debian Server",
    commands: []
  }]
};
if (fs.existsSync(cfgPath)) {
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch (e) {}
}
if (!cfg.settings) cfg.settings = {};
cfg.settings.discordWebhook = process.env.CFG_DISCORD || cfg.settings.discordWebhook || "";
cfg.settings.tunnelPin = process.env.CFG_PIN || cfg.settings.tunnelPin || "";
cfg.settings.crashAlert = true;
cfg.settings.setupCompleted = true;
cfg.settings.autoStartTunnel = (process.env.CFG_TUNNEL || "y").toLowerCase().startsWith("y");
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
' CFG_DISCORD="$ASK_DISCORD" CFG_PIN="$ASK_PIN" CFG_TUNNEL="$ASK_TUNNEL"

echo ""
echo "🚀 [5/5] กำลังเริ่มต้นรัน DevLauncher Pro ผ่าน PM2..."
pm2 delete devlauncher-pro >/dev/null 2>&1 || true
pm2 start launcher.js --name "devlauncher-pro"
pm2 save >/dev/null 2>&1 || true

echo ""
echo "=================================================================="
echo "🎉 ติดตั้งและเปิดใช้งาน DevLauncher Pro เรียบร้อยแล้ว!"
echo "=================================================================="
echo "🖥️  เข้าใช้งานในเครือข่าย: http://$(hostname -I | awk '{print $1}'):9999"

if [[ "$ASK_TUNNEL" =~ ^[Yy]$ ]]; then
  echo "🌍 กำลังรอสร้างลิงก์ Cloudflare Tunnel (trycloudflare.com)..."
  sleep 4
  pm2 logs devlauncher-pro --lines 25 --nostream | grep -E "trycloudflare\.com|ลิงก์ควบคุมหลัก|Discord" || true
  echo ""
  echo "💡 ดูลิงก์หรือ Log แบบ Real-time ได้ตลอดเวลาด้วยคำสั่ง: pm2 logs devlauncher-pro"
fi