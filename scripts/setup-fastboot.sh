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
# Etapa 2 (toca cómo arranca Linux, con copia de respaldo):
#   4. Sin initramfs: el kernel monta la SD directo (ext4 y el driver de la
#      SD vienen integrados, se verifica antes). La revisión de la SD tras un
#      corte de luz pasa a hacerse DESPUÉS de la primera luz, no antes.
#   5. Arranque silencioso: sin logo de colores, sin espera inicial, sin
#      consola en pantalla (la Pi no tiene pantalla).
#   Respaldo: /boot/firmware/config.txt.brumexa-bak y cmdline.txt.brumexa-bak.
#   Si la Pi no arrancara: poner la SD en la PC y renombrar esos dos .bak
#   a config.txt y cmdline.txt (la partición de arranque se ve en Windows).
#
# Idempotente. Uso:  sudo bash scripts/setup-fastboot.sh [--reiniciar]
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

# 4 y 5. Arranque de Linux más corto
BOOT=/boot/firmware
[ -d "$BOOT" ] || BOOT=/boot
CFG="$BOOT/config.txt"; CMD="$BOOT/cmdline.txt"
if [ -f "$CFG" ] && [ -f "$CMD" ]; then
  [ -f "$CFG.brumexa-bak" ] || cp "$CFG" "$CFG.brumexa-bak"
  [ -f "$CMD.brumexa-bak" ] || cp "$CMD" "$CMD.brumexa-bak"

  BUILTIN="/lib/modules/$(uname -r)/modules.builtin"
  if grep -q '/ext4.ko' "$BUILTIN" && grep -q '/mmc_block.ko' "$BUILTIN"; then
    if grep -q '^auto_initramfs=1' "$CFG"; then
      sed -i 's/^auto_initramfs=1/auto_initramfs=0/' "$CFG"
    elif ! grep -q '^auto_initramfs=0' "$CFG"; then
      printf '\n[all]\nauto_initramfs=0\n' >> "$CFG"
    fi
    echo "✔ Sin initramfs (la SD se monta directo)"
  else
    echo "• initramfs se deja: este kernel no trae ext4/mmc integrados"
  fi

  if ! grep -q '^# Brumexa: arranque rápido' "$CFG"; then
    printf '\n[all]\n# Brumexa: arranque rápido (scripts/setup-fastboot.sh)\ndisable_splash=1\nboot_delay=0\n' >> "$CFG"
  fi
  LINE="$(head -n1 "$CMD")"
  LINE="$(echo "$LINE" | sed -e 's/ console=tty1//')"
  echo "$LINE" | grep -qw quiet || LINE="$LINE quiet"
  echo "$LINE" > "$CMD"
  echo "✔ Arranque silencioso (sin logo, sin espera, sin consola en pantalla)"
else
  echo "• No encontré config.txt/cmdline.txt: se saltea la etapa 2"
fi

echo "Listo. Se nota en el próximo arranque."
if [ "${1:-}" = "--reiniciar" ]; then
  echo "Reiniciando en 3 s..."
  (sleep 3; systemctl reboot) > /dev/null 2>&1 &
fi
