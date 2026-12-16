#!/usr/bin/env bash
set -euo pipefail

# GTST+ Phase E EC2 Staging & Production Host Setup (Idempotent)
# Supports Ubuntu 22.04/24.04/26.04 (apt) and Amazon Linux 2023 (dnf).
# Expects application code already placed at /srv/gtst/app and secrets configured in /srv/gtst/app/backend/.env.

APP_DIR="${APP_DIR:-/srv/gtst/app}"
STUDENT_DIR="/srv/gtst/student"
ADMIN_DIR="/srv/gtst/admin"
DOMAIN="${DOMAIN:-13.235.49.247.sslip.io}"
CERTBOT_EMAIL="${CERTBOT_EMAIL:-}"
# Match either 52.66.49.58.sslip.io or 13.235.49.247.sslip.io placeholder in templates
DEFAULT_TEMPLATE_DOMAIN="13.235.49.247.sslip.io"

echo "[1/7] Checking host specs & SELinux..."
uname -a
free -m
df -h /

if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" = "Enforcing" ]; then
  echo "Enabling SELinux httpd_can_network_connect for Nginx -> Express proxy..."
  sudo setsebool -P httpd_can_network_connect 1
fi

TOTAL_MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
echo "[2/7] Checking RAM (${TOTAL_MEM_MB} MB) and conditional swapfile..."
if [ "${TOTAL_MEM_MB:-0}" -lt 2048 ]; then
  if [ ! -f /swapfile ]; then
    sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=progress
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
    sudo swapon /swapfile
    grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  elif ! swapon --show | grep -q '/swapfile'; then
    sudo swapon /swapfile
  fi
else
  echo "Skipping /swapfile (${TOTAL_MEM_MB} MB RAM available; preserving root disk space)."
fi

echo "[3/7] Installing Node.js 22 LTS (>=22.12 for Vite 8 & backend), Nginx, Certbot, and PM2..."
if command -v apt-get >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y nginx certbot python3-certbot-nginx curl tar gzip git
  CANDIDATE_NODE="$(apt-cache policy nodejs 2>/dev/null | awk '/Candidate:/ {print $2}' | cut -d. -f1 | tr -dc '0-9')"
  NODE_MAJOR="$(node -v 2>/dev/null | sed 's/v\([0-9]*\).*/\1/' || echo 0)"
  if [ "${NODE_MAJOR:-0}" -lt 22 ]; then
    if [ "${CANDIDATE_NODE:-0}" -ge 22 ]; then
      sudo apt-get install -y nodejs npm
    else
      curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
      sudo apt-get install -y nodejs
    fi
  fi
elif command -v dnf >/dev/null 2>&1; then
  sudo dnf install -y nginx certbot python3-certbot-nginx tar gzip git
  NODE_MAJOR="$(node -v 2>/dev/null | sed 's/v\([0-9]*\).*/\1/' || echo 0)"
  if [ "${NODE_MAJOR:-0}" -lt 22 ]; then
    sudo dnf remove -y nodejs nodejs20 nodejs-npm nodejs20-npm >/dev/null 2>&1 || true
    curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
    sudo dnf install -y nodejs
  fi
fi

if ! command -v pm2 >/dev/null 2>&1; then
  sudo npm install -g pm2
fi

echo "[4/7] Validating backend env & installing production dependencies..."
if [ ! -f "$APP_DIR/backend/.env" ]; then
  echo "ERROR: Missing $APP_DIR/backend/.env. Create it from backend/.env.production.example before running." >&2
  exit 1
fi
chmod 600 "$APP_DIR/backend/.env"

if [ ! -f "$APP_DIR/backend/certs/global-bundle.pem" ]; then
  echo "ERROR: Missing $APP_DIR/backend/certs/global-bundle.pem." >&2
  exit 1
fi

cd "$APP_DIR/backend"
npm ci --omit=dev

echo "[5/7] Building Student (/) & Admin (/admin/) SPAs and publishing static files..."
cd "$APP_DIR"
npm ci
VITE_SAME_ORIGIN_API=true VITE_BACKUP_API_URL=NONE npm run build
sudo mkdir -p "$STUDENT_DIR"
sudo rm -rf "${STUDENT_DIR:?}"/*
sudo cp -r "$APP_DIR/dist/"* "$STUDENT_DIR/"
rm -rf "$APP_DIR/node_modules"

cd "$APP_DIR/admin-frontend"
npm ci
VITE_SAME_ORIGIN_API=true VITE_BACKUP_API_URL=NONE VITE_BASE_PATH=/admin/ npm run build
sudo mkdir -p "$ADMIN_DIR"
sudo rm -rf "${ADMIN_DIR:?}"/*
sudo cp -r "$APP_DIR/admin-frontend/dist/"* "$ADMIN_DIR/"
rm -rf "$APP_DIR/admin-frontend/node_modules"

sudo chmod -R a+rX "$STUDENT_DIR" "$ADMIN_DIR"

echo "[6/7] Starting PM2 backend service..."
sudo mkdir -p /var/log/gtst
sudo chown -R "$USER:$USER" /var/log/gtst
pm2 delete gtst-backend >/dev/null 2>&1 || true
pm2 start "$APP_DIR/deploy/pm2/ecosystem.config.cjs"
pm2 save

echo "[7/7] Configuring Nginx (mime.types WASM + bootstrap / TLS)..."
if [ -f /etc/nginx/mime.types ] && ! grep -q "application/wasm" /etc/nginx/mime.types; then
  sudo sed -i 's|^}$|    application/wasm                      wasm;\n}|' /etc/nginx/mime.types
fi

if [ -d /etc/nginx/sites-enabled ]; then
  NGINX_CONF_DIR="/etc/nginx/sites-enabled"
  sudo rm -f /etc/nginx/sites-enabled/default
else
  NGINX_CONF_DIR="/etc/nginx/conf.d"
fi

if [ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  sed "s/$DEFAULT_TEMPLATE_DOMAIN/$DOMAIN/g" "$APP_DIR/deploy/nginx/gtst.conf" | sudo tee "$NGINX_CONF_DIR/gtst.conf" >/dev/null
else
  sed "s/$DEFAULT_TEMPLATE_DOMAIN/$DOMAIN/g" "$APP_DIR/deploy/nginx/gtst-http-bootstrap.conf" | sudo tee "$NGINX_CONF_DIR/gtst.conf" >/dev/null
fi

sudo nginx -t
sudo systemctl enable nginx
sudo systemctl restart nginx

if [ -n "$CERTBOT_EMAIL" ] && [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  sudo mkdir -p /var/www/certbot
  sudo certbot certonly --webroot -w /var/www/certbot -d "$DOMAIN" --non-interactive --agree-tos -m "$CERTBOT_EMAIL"
  sed "s/$DEFAULT_TEMPLATE_DOMAIN/$DOMAIN/g" "$APP_DIR/deploy/nginx/gtst.conf" | sudo tee "$NGINX_CONF_DIR/gtst.conf" >/dev/null
  sudo nginx -t
  sudo systemctl reload nginx
fi

echo "Done! Next local checks:"
curl -fsS http://127.0.0.1:5000/api/health && echo
curl -fsS http://127.0.0.1:5000/api/ready && echo
