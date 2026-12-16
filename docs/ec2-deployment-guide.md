# GTST+ AWS EC2 Deployment Guide (`ap-south-1`)

> Status: Prepared during Phase C. Do not execute production cutover or modify DNS/Render/Vercel until Phase E/F approval is granted.

## 1. Target Infrastructure Summary
- **EC2 Instance**: `i-0166ad5ddfd2426d9` (`GTST+-Mock-2`, `m7i-flex.large`, Public IP `13.235.49.247`, Private IP `172.31.7.232`, Ubuntu 26.04 LTS, VPC `vpc-03747a006ffeb9340`)
- **AWS RDS**: `database-1.crugccm26jpp.ap-south-1.rds.amazonaws.com:5432` (Private VPC IP `172.31.30.206`, DB `gtst_plus_snapshot`)
- **Process Architecture**: Nginx (443 TLS + 80 redirect) -> static Student (`/`) + static Admin (`/admin/`) + PM2 Node.js (`127.0.0.1:5000`).

## 2. Pre-Deployment Host Audit (Run First on EC2)
Connect via SSH (`ubuntu@13.235.49.247`, key `GTST-EXAM-MOCK-2.pem`, restricted to operator `/32`) or AWS SSM Session Manager:
```bash
cat /etc/os-release
nproc && free -m && df -h
ss -tlnp
```

## 3. Runtime & Disk/Swap Provisioning
1. Ensure swap if instance RAM `< 2048 MB` (skipped automatically on `m7i-flex.large` with `7,775 MiB` RAM to preserve the 6.7 GB root disk).
2. Install Node.js 22 LTS (`>=20.19` / `>=22.12` required by Vite 8), Nginx, Git, Certbot, and PM2 (`npm i -g pm2`).

## 4. Build & Directory Layout
```text
/srv/gtst/
  app/                # Uploaded from verified local workspace (feat/hybrid-aws-migration)
  student/            # Copied from dist/ (built with VITE_SAME_ORIGIN_API=true)
  admin/              # Copied from admin-frontend/dist/ (built with VITE_SAME_ORIGIN_API=true, VITE_BASE_PATH=/admin/)
```

1. **Apply Pending Database Migrations in Exact Order (when upgrading RDS `gtst_plus_snapshot`)**:
   - Execute `backend/sql/024_live_invigilation.sql`, `backend/sql/025_live_screen_sharing.sql`, and `backend/sql/026_proctoring_controls_and_risk.sql` as RDS master user, followed by `backend/sql/rds_app_role.sql` so `gtst_app_user` receives grants and RLS policies on all Phase A/B tables and RPCs.
2. **Upload verified code bundle to `/srv/gtst/app`** (`backend/.env` populated securely with `chmod 600` using `gtst_app_user` credentials + `LIVE_INVIGILATION_ENABLED`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` when enabling live streaming — never committed to Git).
3. **Install Dependencies & Build Frontends** (`backend` with `--omit=dev` including `socket.io` and `livekit-server-sdk`; root student portal with `socket.io-client` and `livekit-client`; `admin-frontend` with `socket.io-client` and `livekit-client` + `VITE_BASE_PATH=/admin/`).
4. **Update Nginx & Restart PM2**:
   - Promote [`deploy/nginx/gtst.conf`](../deploy/nginx/gtst.conf), which includes the WebSocket-enabled `location /socket.io/` proxy block (`proxy_http_version 1.1`, `Upgrade`/`Connection "upgrade"`, `86400s` timeouts) ahead of `/api/`.
   - Run `nginx -t && systemctl reload nginx` and `pm2 restart gtst-backend --update-env`.
   - For `1,000+` concurrent sockets, verify `/etc/nginx/nginx.conf` sets `worker_rlimit_nofile 8192;` and `worker_connections 4096;`.
5. **Initial Bootstrap Reference**:
   ```bash
   sudo chmod +x /srv/gtst/app/deploy/scripts/ec2-setup.sh
   DOMAIN=13.235.49.247.sslip.io CERTBOT_EMAIL=<ops-email> /srv/gtst/app/deploy/scripts/ec2-setup.sh
   ```
   Enable PM2 systemd persistence (`pm2 startup`) and log rotation (`pm2 install pm2-logrotate`).

## 5. Verification Probes
```bash
curl -fsS https://13.235.49.247.sslip.io/api/health
curl -fsS https://13.235.49.247.sslip.io/api/ready
curl -fsS https://13.235.49.247.sslip.io/api/live-invigilation/config
```
Verify Socket.IO `/proctoring` handshake succeeds over WSS (`401`/`connect_error` for unauthenticated sockets, clean connect for valid JWTs).

