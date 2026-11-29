#!/usr/bin/env bash
# 把工厂注册为 systemd 用户服务（开机自启、挂了自动重启）
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p ~/.config/systemd/user
cp deploy/fan-factory.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now fan-factory.service
# 不登录也常驻（开机即启动）
loginctl enable-linger "$USER" 2>/dev/null || echo "提示：enable-linger 需要权限，可运行 sudo loginctl enable-linger $USER"
sleep 2
systemctl --user --no-pager status fan-factory.service | head -8
echo "面板 http://<本机IP>:8787（无访问控制，仅限可信网络）"
