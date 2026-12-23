#!/usr/bin/env bash
SESSION="${1:-tela-gpu}"
LOCAL_PORT="${2:-8787}"
HOST_PROXY_IP="$(ip route show default | awk '{print $3}')"
while true; do
  ssh -N \
    -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=20 \
    -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes \
    -o "ProxyCommand=env HTTP_PROXY=http://${HOST_PROXY_IP}:7890 HTTPS_PROXY=http://${HOST_PROXY_IP}:7890 /home/may/.local/bin/colab ssh --proxy-mode --force -s ${SESSION}" \
    -i /home/may/.ssh/id_ed25519 \
    -L "0.0.0.0:${LOCAL_PORT}:127.0.0.1:3001" \
    root@colab
  sleep 3
done
