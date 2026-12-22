#!/usr/bin/env bash
# scripts/setup-captive.sh — portal cautivo de la red de configuración.
#
# Con esto, al unirse con el QR a la red de Brumexa, el celular abre SOLA
# la página del onboarding (como el Wi-Fi de un hotel). Un solo QR.
#
#   1. DNS: con la red de configuración arriba, CUALQUIER nombre resuelve a
#      la Pi (solo el dnsmasq de esa red: el Wi-Fi de casa no se toca).
#      + DHCP opción 114 (RFC 8910): le dice al celular "esto es un portal,
#      la página está acá" (iOS 14+, Android 11+).
#   2. Puerto 80 → 3000: los celulares chequean por http://…:80. De paso,
#      http://<hostname>.local anda sin :3000 en la red de casa.
#
# Idempotente: se puede correr de nuevo sin romper nada.
# Uso (una sola vez, necesita root):  sudo bash scripts/setup-captive.sh [puerto]
# install.sh lo corre solo en las unidades nuevas.

set -euo pipefail
PORT="${1:-3000}"
AP_IP="10.42.0.1"

if [ "$(id -u)" -ne 0 ]; then
  echo "Necesita root: sudo bash $0" >&2
  exit 1
fi

# 1. DNS + DHCP del hotspot (NetworkManager lo lee al levantar la red de configuración)
mkdir -p /etc/NetworkManager/dnsmasq-shared.d
cat > /etc/NetworkManager/dnsmasq-shared.d/brumexa-captive.conf <<EOF
# Brumexa — portal cautivo (scripts/setup-captive.sh). Solo afecta la red de configuración.
address=/#/${AP_IP}
dhcp-option=114,http://${AP_IP}/onboarding
EOF
echo "✔ DNS del portal cautivo"

# 2. Puerto 80 → ${PORT} (solo tráfico dirigido a la propia Pi)
cat > /etc/brumexa-captive.nft <<EOF
table ip brumexa_captive
delete table ip brumexa_captive
table ip brumexa_captive {
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    fib daddr type local tcp dport 80 redirect to :${PORT}
  }
}
EOF
cat > /etc/systemd/system/brumexa-captive.service <<EOF
[Unit]
Description=Brumexa: puerto 80 -> ${PORT} (portal cautivo)
After=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/brumexa-captive.nft
ExecStop=/usr/sbin/nft delete table ip brumexa_captive

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable brumexa-captive >/dev/null 2>&1
systemctl restart brumexa-captive
echo "✔ Puerto 80 → ${PORT}"

# 3. avahi-publish: para anunciar "brumexa.local" en la red de configuración (iPhone)
if ! command -v avahi-publish >/dev/null 2>&1; then
  apt-get install -y avahi-utils >/dev/null 2>&1 && echo "✔ avahi-utils (brumexa.local)" || echo "⚠ No pude instalar avahi-utils: en iPhone usá 10.42.0.1"
else
  echo "✔ avahi-utils (brumexa.local)"
fi

echo "Listo. Se usa la próxima vez que se levante la red de configuración."
