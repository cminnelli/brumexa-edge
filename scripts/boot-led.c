// scripts/boot-led.c — primera luz de Brumexa, lo antes posible en el boot.
//
// Reemplaza a scripts/boot.js como luz temprana: Node tarda ~4 s solo en
// cargar en la Pi Zero 2 W; esto es un binario chico que arranca en
// milisegundos. Hace lo mismo que boot.js:
//   1. Pulso de "cargando" (mismo color y curva que leds.connecting()).
//   2. Cada 500 ms se fija si server.js ya escucha en el puerto; cuando sí,
//      apaga la tira, suelta el SPI y sale — así leds.init() de server.js
//      la toma limpia.
//   3. Si server.js no levanta en 90 s, pasa a un pulso rojo y se queda.
//
// Cómo habla con los NeoPixel: GPIO 10 es el MOSI del SPI0, el mismo modo
// que usa rpi-ws281x en ese pin. Cada bit del LED va como 3 bits de SPI a
// 2.4 MHz: 1 → 110, 0 → 100. Sin librerías.
//
// Color: lo deja server.js en data/boot-led.rgb ("r g b", el color de
// "cargando" del preset elegido). Si no existe, usa el cian de fábrica.
//
// Compilar (lo hace install.sh / setup-fastboot.sh):
//   gcc -O2 -o scripts/boot-led scripts/boot-led.c -lm

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/spi/spidev.h>
#include <math.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define NUM_LEDS    8
#define SPI_HZ      2400000
#define RESET_BYTES 100              /* ~330 µs en bajo: reset del WS2812B */
#define STEP_MS     16
#define PERIOD_MS   1500             /* LOADING_PULSE_PERIOD_MS */
#define FLOOR       0.30             /* LOADING_PULSE_FLOOR */
#define MAX_WAIT_MS 90000

static int spi = -1;
static volatile sig_atomic_t quit = 0;
static uint8_t frame[RESET_BYTES + NUM_LEDS * 9 + RESET_BYTES];

static long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

/* Arma la trama SPI: los 24 bits GRB de cada LED, 3 bits SPI por bit. */
static void render(uint8_t r, uint8_t g, uint8_t b) {
  memset(frame, 0, sizeof frame);
  uint8_t *p = frame + RESET_BYTES;
  for (int led = 0; led < NUM_LEDS; led++) {
    uint32_t grb = ((uint32_t)g << 16) | ((uint32_t)r << 8) | b;
    uint32_t acc = 0; int nbits = 0;
    for (int bit = 23; bit >= 0; bit--) {
      acc = (acc << 3) | (((grb >> bit) & 1) ? 6u : 4u);   /* 110 : 100 */
      nbits += 3;
      while (nbits >= 8) { *p++ = (uint8_t)(acc >> (nbits - 8)); nbits -= 8; }
    }
  }
  struct spi_ioc_transfer t = { .tx_buf = (unsigned long)frame, .len = sizeof frame, .speed_hz = SPI_HZ, .bits_per_word = 8 };
  ioctl(spi, SPI_IOC_MESSAGE(1), &t);
}

/* Misma curva que _asymmetricPulse de lib/leds.js (inhalar 42 %, exhalar el resto). */
static double pulse(double phase) {
  const double rise = 0.42, riseExp = 1.1, fallExp = 1.9;
  if (phase < rise) return pow(sin(fmin(1, phase / rise) * M_PI / 2), riseExp);
  double p = fmin(1, (phase - rise) / (1 - rise));
  return pow(cos(p * M_PI / 2), fallExp);
}

/* ¿server.js ya escucha? Conexión TCP no bloqueante con 300 ms de espera. */
static int server_up(int port) {
  int s = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  if (s < 0) return 0;
  struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port) };
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int ok = 0;
  if (connect(s, (struct sockaddr *)&a, sizeof a) == 0) ok = 1;
  else if (errno == EINPROGRESS) {
    struct pollfd pf = { .fd = s, .events = POLLOUT };
    if (poll(&pf, 1, 300) == 1) {
      int err = 0; socklen_t len = sizeof err;
      getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &len);
      ok = (err == 0);
    }
  }
  close(s);
  return ok;
}

static void on_signal(int sig) { (void)sig; quit = 1; }

int main(int argc, char **argv) {
  const char *dir = argc > 1 ? argv[1] : ".";
  int port = argc > 2 ? atoi(argv[2]) : 3000;
  long t0 = now_ms();

  /* Color de "cargando" que dejó server.js; si no hay, el cian de fábrica. */
  int R = 0, G = 85, B = 255;
  char path[512];
  snprintf(path, sizeof path, "%s/data/boot-led.rgb", dir);
  FILE *f = fopen(path, "r");
  if (f) { int r, g, b; if (fscanf(f, "%d %d %d", &r, &g, &b) == 3) { R = r; G = g; B = b; } fclose(f); }

  /* Tan temprano, /dev/spidev0.0 puede no existir todavía: reintenta ~15 s (antes de udev no hay permiso). */
  for (int i = 0; i < 300 && spi < 0; i++) {
    spi = open("/dev/spidev0.0", O_WRONLY);
    if (spi < 0) usleep(50000);
  }
  if (spi < 0) { perror("[boot-led] /dev/spidev0.0"); return 1; }
  uint8_t mode = SPI_MODE_0, bits = 8; uint32_t hz = SPI_HZ;
  ioctl(spi, SPI_IOC_WR_MODE, &mode);
  ioctl(spi, SPI_IOC_WR_BITS_PER_WORD, &bits);
  ioctl(spi, SPI_IOC_WR_MAX_SPEED_HZ, &hz);
  fprintf(stderr, "[boot-led] primera luz a los %ld ms de arrancar el servicio\n", now_ms() - t0);

  signal(SIGTERM, on_signal);
  signal(SIGINT, on_signal);

  long start = now_ms(), lastCheck = 0;
  int failed = 0;
  while (!quit) {
    long t = now_ms() - start;
    double bright = FLOOR + (1 - FLOOR) * pulse((double)(t % PERIOD_MS) / PERIOD_MS);
    if (failed) render((uint8_t)(255 * (0.15 + 0.5 * bright)), 0, 0);
    else render((uint8_t)(R * bright), (uint8_t)(G * bright), (uint8_t)(B * bright));

    if (!failed && t - lastCheck >= 500) {
      lastCheck = t;
      if (server_up(port)) break;                       /* server.js toma la tira */
      if (t >= MAX_WAIT_MS) { failed = 1; fprintf(stderr, "[boot-led] server.js no levantó en 90 s\n"); }
    }
    usleep(STEP_MS * 1000);
  }
  render(0, 0, 0);
  close(spi);
  return 0;
}
