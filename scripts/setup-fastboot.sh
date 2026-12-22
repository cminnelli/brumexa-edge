#!/usr/bin/env bash
# scripts/setup-fastboot.sh — que Brumexa dé señales de vida lo antes posible.
#
# Etapa 1 (sin riesgo, no toca cómo arranca Linux):
#   1. Compila scripts/boot-led (C): la primera luz deja de depender de Node,
#      que en la Pi Zero 2 W tarda ~4 s solo en cargar.
#   2. Instala scripts/brumexa-boot.service: ya no espera el chequeo de la SD.
#   3. Apaga cloud-init (~6 s en cada arranque, solo sirve la primera vez que
#      se graba la SD con Raspberry Pi Imager).
#
# Idempotente. Uso:  sudo bash scripts/setup-fastboot.sh
# install.sh lo corre solo en las unidades nuevas.

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Necesita root: sudo bash $0" >&2
  exit 1
fi

DIR="$(cd "$(dirname "$0")/.." && pwd)"
OWNER="$(stat -c %U "$DIR")"

# 1. Binario de la primera luz (se compila como el dueño del repo)
if ! command -v gcc > /dev/null; then
  apt-get install -y gcc libc6-dev > /dev/null
fi
sudo -u "$OWNER" gcc -O2 -o "$DIR/scripts/boot-led" "$DIR/scripts/boot-led.c" -lm
echo "✔ Primera luz compilada (scripts/boot-led)"

# 2. Servicio de arranque temprano (ruta y usuario reales)
sed -e "s|/home/brumelab/proyectos/brumexa-edge|${DIR}|g" \
    -e "s|^User=brumelab|User=${OWNER}|" \
    "$DIR/scripts/brumexa-boot.service" > /etc/systemd/system/brumexa-boot.service
systemctl daemon-reload
systemctl enable brumexa-boot.service > /dev/null 2>&1
echo "✔ Servicio de arranque temprano al día"

# 3. cloud-init: no hace falta después de la primera puesta en marcha
if [ -d /etc/cloud ] && [ ! -f /etc/cloud/cloud-init.disabled ]; then
  touch /etc/cloud/cloud-init.disabled
  echo "✔ cloud-init apagado"
else
  echo "✔ cloud-init ya estaba apagado"
fi

echo "Listo. Se nota en el próximo arranque (desenchufar y enchufar)."
