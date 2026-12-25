'use strict';

// Orbe de Brumexa: una esfera de miles de partículas recorrida por olas, en
// WebGL y sin librerías. La dibuja la placa de video de quien abre el panel,
// no la Raspberry.
//   const orb = BxOrb(canvas);
//   orb.set({ mode, amp });  // mode: sleep | listen | think | speak | ok | err; amp 0..1
//   orb.strip(fill);         // colores en vivo de la tira de luces: fill(out, n, now) escribe
//                            // n colores r,g,b (0..1) de una punta a la otra (LedSim.mirror)
//   orb.stop();
// Los colores de la tira se ven de izquierda a derecha en la esfera, y donde la
// luz es más fuerte la superficie se levanta: hace el mismo movimiento. Sin
// strip() usa los colores de la marca.
// Si el equipo no llega a dibujarla fluida, baja sola la cantidad de
// partículas. Quieta si el sistema pide menos movimiento; en pausa con la
// pestaña oculta. Sin WebGL usa una versión simple en 2D (abajo).
(function () {
  // Cada estado: cuánto y qué tan rápido se mueven las olas, giro, brillo y colores.
  //   wave alto de las olas · speed velocidad · spin giro · voice cuánto responde a amp
  //   ring 0 esfera … 1 anillo · glow brillo · tint 0 violeta … 1 celeste
  const STATES = {
    sleep:  { wave: 0.055, speed: 0.38, spin: 0.10, voice: 0.0,  ring: 0, glow: 0.95, tint: 0.30, size: 1.00 },
    listen: { wave: 0.085, speed: 0.75, spin: 0.16, voice: 0.75, ring: 0, glow: 1.00, tint: 0.12, size: 1.02 },
    think:  { wave: 0.090, speed: 1.15, spin: 0.85, voice: 0.0,  ring: 1, glow: 1.05, tint: 0.45, size: 1.00 },
    speak:  { wave: 0.100, speed: 1.10, spin: 0.22, voice: 1.0,  ring: 0, glow: 1.10, tint: 0.80, size: 1.02 },
    ok:     { wave: 0.080, speed: 0.80, spin: 0.25, voice: 0.0,  ring: 0, glow: 1.05, tint: 0.50, size: 1.05 },
    err:    { wave: 0.035, speed: 0.30, spin: 0.06, voice: 0.0,  ring: 0, glow: 0.75, tint: 0.50, size: 0.97 },
  };
  // [fondo de la ola, medio, cresta] según tema; ok y err pisan los tres.
  const COLORS = {
    dark:  { cool: [0.25, 0.62, 1.00], main: [0.55, 0.42, 0.98], crest: [0.86, 0.80, 1.00] },
    light: { cool: [0.10, 0.55, 0.88], main: [0.42, 0.33, 0.88], crest: [0.66, 0.30, 0.86] },
    ok:    { cool: [0.10, 0.62, 0.55], main: [0.16, 0.74, 0.52], crest: [0.55, 0.95, 0.75] },
    err:   { cool: [0.70, 0.16, 0.26], main: [0.90, 0.32, 0.34], crest: [1.00, 0.66, 0.58] },
  };

  // Puntos de la tira que se le pasan a la placa: los 8 LEDs y los 7 medios.
  const LEDS = 15;

  const VERT = `
    attribute vec4 a_p;                 // xyz: lugar en la esfera, w: azar 0..1
    uniform float u_flow, u_ripple, u_spin, u_wave, u_amp, u_ring, u_tint, u_scale, u_px, u_dust;
    uniform vec2 u_tilt;
    uniform vec3 u_led[${LEDS}], u_alt[${LEDS}], u_crest;
    uniform float u_mean;
    varying vec3 v_col; varying float v_a;

    // La luz de la tira en x (0..1), suavizada entre un punto y el siguiente.
    float at; vec3 ledAt(float x) {
      float f = clamp(x, 0.0, 1.0) * float(${LEDS - 1}), i = min(floor(f), float(${LEDS - 2}));
      at = smoothstep(0.0, 1.0, f - i);
      return mix(u_led[int(i)], u_led[int(i) + 1], at);
    }
    vec3 altAt(float x) {
      float f = clamp(x, 0.0, 1.0) * float(${LEDS - 1}), i = min(floor(f), float(${LEDS - 2}));
      return mix(u_alt[int(i)], u_alt[int(i) + 1], smoothstep(0.0, 1.0, f - i));
    }
    vec3 turn(vec3 q) {
      float cs = cos(u_spin), sn = sin(u_spin);
      q.xz = vec2(q.x * cs - q.z * sn, q.x * sn + q.z * cs);
      float ax = 0.36 + u_tilt.y; cs = cos(ax); sn = sin(ax);
      q.yz = vec2(q.y * cs - q.z * sn, q.y * sn + q.z * cs);
      cs = cos(u_tilt.x); sn = sin(u_tilt.x);
      q.xz = vec2(q.x * cs - q.z * sn, q.x * sn + q.z * cs);
      return q;
    }

    // Olas suaves: senos que se deforman entre sí, sin cortes ni repetición visible.
    float swell(vec3 p, float t) {
      vec3 q = p * 1.7;
      q += 0.60 * sin(q.yzx * 1.6 + vec3(t, t * 0.8 + 1.7, t * 1.1 + 4.1));
      q += 0.38 * sin(q.zxy * 2.4 - vec3(t * 0.9, t * 1.2 + 2.3, t * 0.7));
      return (sin(q.x * 1.9 + t) + sin(q.y * 2.1 - t * 0.7) + sin(q.z * 1.8 + t * 0.5)) / 3.0;
    }

    void main() {
      vec3 p = a_p.xyz; float seed = a_p.w;
      float n = swell(p, u_flow);
      // La voz: ondas que nacen adelante y recorren toda la esfera.
      float d = acos(clamp(dot(p, normalize(vec3(0.25, 0.35, -0.9))), -1.0, 1.0));
      float rip = sin(d * 9.0 - u_ripple) * exp(-d * 0.55);
      // Lugar en la tira: de izquierda a derecha como se ve, con el borde ondulado.
      vec3 seen = turn(p);
      float lx = 0.5 + 0.47 * seen.x + 0.05 * n + 0.035 * sin(seen.y * 3.0 + u_flow);
      vec4 led = vec4(ledAt(lx), 1.0);
      float lum = max(led.r, max(led.g, led.b));
      float lift = (sqrt(lum) - u_mean) * 0.11;
      float h = n * u_wave * (1.0 + u_amp * 0.9) + rip * u_amp * 0.085 + lift;
      float crest = smoothstep(-0.15, 0.95, n + rip * u_amp * 0.8);

      // Polvo: unas pocas partículas sueltas alrededor.
      float loose = step(1.0 - u_dust, seed);
      float far = loose * (0.06 + 0.26 * fract(seed * 91.7)) * (1.0 + 0.25 * sin(u_flow * 0.8 + seed * 40.0));
      vec3 ball = p * (1.0 + h + far);

      // Pensando: la esfera se abre en un anillo que ondula.
      float lon = atan(p.z, p.x), tube = asin(clamp(p.y, -1.0, 1.0)) * 2.0 + seed * 6.2832;
      float th = 0.05 + 0.17 * fract(seed * 57.3) + h * 0.5 + far * 0.5;
      float R = 0.98 + 0.05 * sin(lon * 3.0 + u_flow * 2.0);
      vec3 ringP = vec3(cos(lon) * (R + cos(tube) * th), sin(tube) * th * 0.75 + 0.11 * sin(lon * 2.0 - u_flow * 2.4), sin(lon) * (R + cos(tube) * th));
      // Cada partícula sale a su tiempo: se desarma y se arma como un fluido.
      float k = smoothstep(0.0, 1.0, clamp(u_ring * 1.6 - seed * 0.6, 0.0, 1.0));
      vec3 q = mix(ball, ringP, k);

      q = turn(q);

      float persp = 3.6 / (3.6 + q.z);
      gl_Position = vec4(q.xy * persp * u_scale, 0.0, 1.0);

      float near = clamp((1.15 - q.z) / 2.3, 0.0, 1.0);
      // Borde de la esfera más encendido, como una burbuja.
      float rim = pow(1.0 - min(1.0, abs(q.z) / max(length(q), 0.001)), 2.2) * (1.0 - k);
      gl_PointSize = max(1.0, u_px * persp * (0.75 + near * 0.85 + crest * 0.9 + loose * 0.3) * (0.8 + 0.4 * fract(seed * 13.7)));
      vec3 c = mix(led.rgb, altAt(lx), clamp(u_tint + 0.55 * sin(p.y * 2.2 + n * 2.0 + u_flow * 0.4), 0.0, 1.0)) / max(lum, 0.02);
      v_col = mix(c, u_crest, crest * crest * 0.55);
      v_a = (0.10 + 0.62 * near * near + 0.30 * rim) * (0.45 + 0.75 * crest) * (1.0 - loose * 0.35) * (0.42 + 0.88 * sqrt(lum));
    }`;

  const FRAG = `
    precision mediump float;
    varying vec3 v_col; varying float v_a;
    uniform float u_glow, u_add;
    void main() {
      float r = length(gl_PointCoord - 0.5) * 2.0;
      float a = (1.0 - smoothstep(0.45, 1.0, r)) * v_a * u_glow;
      if (a < 0.004) discard;
      gl_FragColor = vec4(v_col * a, a * (1.0 - u_add));   // u_add 1: suma luz (tema oscuro)
    }`;

  const UNIFORMS = ['flow', 'ripple', 'spin', 'wave', 'amp', 'ring', 'tint', 'scale', 'px', 'dust', 'tilt', 'led', 'alt', 'crest', 'mean', 'glow', 'add'];

  // n puntos parejos sobre la esfera (espiral de Fibonacci), cada uno con su azar.
  function sphere(n) {
    const out = new Float32Array(n * 4);
    let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < n; i++) {
      const y = 1 - ((i + 0.5) / n) * 2, r = Math.sqrt(1 - y * y), th = i * 2.399963;
      out.set([Math.cos(th) * r, y, Math.sin(th) * r, rnd()], i * 4);
    }
    return out;
  }

  function program(gl) {
    const pr = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, 'precision highp float;' + VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(sh));
      gl.attachShader(pr, sh);
    }
    gl.bindAttribLocation(pr, 0, 'a_p'); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(pr));
    return pr;
  }

  const luma = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
  const unit = (v) => Math.max(0, Math.min(1, v));
  // Un color de la tira llevado a la pantalla: en oscuro, los azules profundos
  // se aclaran un poco; en claro, los casi blancos se oscurecen con su propio
  // tono (si no, no se verían contra el fondo). Se conserva cuánto brilla.
  function onScreen(out, at, r, g, b, dark) {
    const v = Math.max(r, g, b, 0.001); r /= v; g /= v; b /= v;
    const l = luma(r, g, b);
    if (dark) { const k = l < 0.34 ? (0.34 - l) / (1 - l) : 0; r += (1 - r) * k; g += (1 - g) * k; b += (1 - b) * k; }
    else { const L = Math.min(l, 0.42), k = l > 0.5 ? 1 + (l - 0.5) * 6.5 : 1; r = unit(L + (r - l) * k); g = unit(L + (g - l) * k); b = unit(L + (b - l) * k); }
    out[at] = r * v; out[at + 1] = g * v; out[at + 2] = b * v;
  }
  // El mismo color, corrido unos grados: le da profundidad sin cambiar de color.
  function shifted(out, src, at, deg) {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), k = (1 - c) / 3, q = Math.sqrt(1 / 3) * Math.sin(a);
    const [r, g, b] = [src[at], src[at + 1], src[at + 2]];
    out[at] = unit(r * (c + k) + g * (k - q) + b * (k + q)); out[at + 1] = unit(r * (k + q) + g * (c + k) + b * (k - q)); out[at + 2] = unit(r * (k - q) + g * (k + q) + b * (c + k));
  }

  // Resorte sin rebote: arranca y frena suave aunque cambie de destino a mitad
  // de camino, así las formas se reacomodan en vez de saltar.
  function spring(x, w) {
    let v = 0;
    return {
      get x() { return x; },
      push(dv) { v += dv; },
      to(target, dt) {
        for (let left = dt; left > 0; left -= 1 / 60) { const h = Math.min(left, 1 / 60); v += (w * w * (target - x) - 2 * w * v) * h; x += v * h; }
        return x;
      },
      jump(target) { x = target; v = 0; return x; },
    };
  }

  function orbGL(cv, gl) {
    const small = Math.min(window.innerWidth, window.innerHeight) < 600 || (navigator.hardwareConcurrency || 8) <= 4;
    const MAX = small ? 9000 : 16000, MIN = 2000;
    // sets: los puntos cargados. Son dos solo mientras una cantidad reemplaza a
    // otra, fundiéndose (cambiarla de golpe se veía como un corte).
    let U = {}, max = MAX, sets = [];
    function setup() {
      const pr = program(gl); gl.useProgram(pr);
      U = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(pr, `u_${n}`)]));
      sets = [];
      gl.enableVertexAttribArray(0);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.clearColor(0, 0, 0, 0);
    }
    function load(n) {
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, sphere(n), gl.STATIC_DRAW);
      sets.push({ n, buf, k: sets.length ? 0 : 1 });
    }
    setup();

    const isDark = () => document.documentElement.dataset.theme === 'dark';
    let mode = 'sleep', modeT = 0, ampIn = 0, amp = 0, flow = 0, ripple = 0, spin = 0, fill = null;
    const cur = Object.fromEntries(Object.entries(STATES.sleep).map(([k, v]) => [k, spring(v, k === 'ring' ? 2.8 : 3.6)]));
    const pop = spring(0, 4), tilt = [0, 0], aim = [0, 0];
    const raw = new Float32Array(LEDS * 3), led = new Float32Array(LEDS * 3), alt = new Float32Array(LEDS * 3), crest = [1, 1, 1];
    const own = JSON.parse(JSON.stringify(COLORS[isDark() ? 'dark' : 'light']));
    let themeK = isDark() ? 1 : 0, born = -0.25;   // aparece de a poco, cuando ya llegaron los colores

    // Colores de la tira (o los de la marca) listos para la placa.
    function colors(now, dark, ease) {
      let sum = 0;
      if (fill) {
        fill(raw, LEDS, now);
        const avg = [0, 0, 0];
        for (let i = 0; i < LEDS * 3; i += 3) {
          onScreen(led, i, raw[i], raw[i + 1], raw[i + 2], dark); shifted(alt, led, i, 11);
          for (let j = 0; j < 3; j++) avg[j] += led[i + j];
        }
        const top = Math.max(...avg, 0.001), w = dark ? 0.6 : 0;
        for (let j = 0; j < 3; j++) { const c = avg[j] / top; crest[j] = c * (dark ? 1 - w : 0.72) + w; }
      } else {
        const pal = COLORS[mode] || (dark ? COLORS.dark : COLORS.light);
        for (const k in own) for (let j = 0; j < 3; j++) own[k][j] += (pal[k][j] - own[k][j]) * ease;
        for (let i = 0; i < LEDS * 3; i++) { led[i] = own.main[i % 3] * 0.45; alt[i] = own.cool[i % 3] * 0.45; crest[i % 3] = own.crest[i % 3]; }
      }
      for (let i = 0; i < LEDS * 3; i += 3) sum += Math.sqrt(Math.max(led[i], led[i + 1], led[i + 2]));
      return sum / LEDS;
    }

    function frame(dt, still) {
      const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h || gl.isContextLost()) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1), W = Math.round(w * dpr), H = Math.round(h * dpr);
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const now = performance.now(), dark = isDark();
      // Pensar muy cortito no alcanza a abrir el anillo: solo si dura.
      const to = STATES[mode === 'think' && now - modeT < 300 && !still ? 'listen' : mode] || STATES.sleep;
      const ease = (rate) => (still ? 1 : 1 - Math.exp(-dt * rate));
      const s = {}; for (const k in cur) s[k] = still ? cur[k].jump(to[k]) : cur[k].to(to[k], dt);
      const target = ampIn * s.voice;
      amp += (target - amp) * ease(target > amp ? 9 : 4);   // sube rápido, baja suave
      born = still ? 1 : Math.min(1, born + dt / 0.9);
      const p = still ? pop.jump(0) : pop.to(0, dt);
      themeK += ((dark ? 1 : 0) - themeK) * ease(6);
      tilt[0] += (aim[0] - tilt[0]) * ease(3); tilt[1] += (aim[1] - tilt[1]) * ease(3);
      if (!still) { flow += dt * (s.speed + amp * 0.9); ripple += dt * (5 + amp * 5); spin += dt * s.spin; }
      const mean = colors(now, dark, ease(3.5));

      const breath = 1 + 0.018 * Math.sin(flow * 2.2), side = Math.min(w, h);
      // En una esfera chica (la bienvenida) no entran tantas: se empastaría.
      const n = Math.min(max, Math.round((side * side * 0.11) / 500) * 500 || 500), top = sets[sets.length - 1];
      if (!top || (sets.length === 1 && Math.abs(n - top.n) > top.n * 0.12)) load(n);
      if (sets.length > 1) {
        sets[1].k = still ? 1 : Math.min(1, sets[1].k + dt / 0.9);
        if (sets[1].k >= 1) gl.deleteBuffer(sets.shift().buf);
      }

      gl.viewport(0, 0, W, H); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(U.flow, flow); gl.uniform1f(U.ripple, ripple); gl.uniform1f(U.spin, spin);
      gl.uniform1f(U.wave, s.wave); gl.uniform1f(U.amp, amp); gl.uniform1f(U.ring, unit(s.ring));
      gl.uniform1f(U.tint, s.tint); gl.uniform1f(U.scale, 0.66 * s.size * breath * (1 + amp * 0.05 + p * 0.05));
      gl.uniform1f(U.dust, 0.05); gl.uniform2f(U.tilt, tilt[0], tilt[1]);
      gl.uniform3fv(U.led, led); gl.uniform3fv(U.alt, alt); gl.uniform3fv(U.crest, crest); gl.uniform1f(U.mean, mean);
      gl.uniform1f(U.add, themeK);
      for (const set of sets) {
        const k = sets.length > 1 && set === sets[0] ? 1 - sets[1].k : set.k;
        gl.uniform1f(U.glow, s.glow * (0.95 - 0.1 * themeK) * (1 + p * 0.25) * k * Math.max(0, born) * Math.max(0, born));
        // Con menos partículas, cada una un poco más grande: se ve igual de llena.
        gl.uniform1f(U.px, (side / 340) * dpr * 1.25 * Math.pow(MAX / set.n, 0.3) * (small ? 1.15 : 1));
        gl.bindBuffer(gl.ARRAY_BUFFER, set.buf); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.POINTS, 0, set.n);
      }
    }

    // Se inclina apenas hacia el mouse.
    const onMove = (e) => {
      const b = cv.getBoundingClientRect();
      aim[0] = Math.max(-1, Math.min(1, (e.clientX - b.left - b.width / 2) / window.innerWidth)) * -0.5;
      aim[1] = Math.max(-1, Math.min(1, (e.clientY - b.top - b.height / 2) / window.innerHeight)) * 0.35;
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    const onLost = (e) => e.preventDefault(), onBack = () => { setup(); ctl.redraw(); };
    cv.addEventListener('webglcontextlost', onLost); cv.addEventListener('webglcontextrestored', onBack);

    // Si le cuesta (menos de ~40 cuadros por segundo), menos partículas.
    let slow = 0;
    const ctl = {
      minGap: 0,
      frame(dt, still) {
        frame(dt, still);
        if (still) return;
        slow = Math.max(0, slow + (dt > 0.025 ? 1 : -0.5));
        if (slow > 40 && sets.length === 1 && sets[0].n > MIN) { max = Math.max(MIN, Math.round(sets[0].n * 0.7)); slow = 0; }
      },
      set(o) {
        if (o.mode && o.mode !== mode) { mode = o.mode; modeT = performance.now(); if (mode === 'ok' || mode === 'listen') pop.push(5); }   // se infla suave
        if (o.amp !== undefined) ampIn = Math.max(0, Math.min(1, +o.amp || 0));
      },
      strip(fn) { fill = fn; },
      redraw: () => {},
      stop() {
        window.removeEventListener('pointermove', onMove);
        cv.removeEventListener('webglcontextlost', onLost); cv.removeEventListener('webglcontextrestored', onBack);
        gl.getExtension('WEBGL_lose_context')?.loseContext();   // el navegador permite pocos a la vez
      },
    };
    return ctl;
  }

  // Respaldo sin WebGL: la misma idea, con pocas partículas en canvas 2D.
  function orb2D(cv) {
    const N = 420, pts = sphere(N), g = cv.getContext('2d');
    let mode = 'sleep', ampIn = 0, a = 0, t = 0, rot = 0, fill = null;
    const raw = new Float32Array(LEDS * 3), led = new Float32Array(3);
    return {
      minGap: 0.03,
      frame(dt, still) {
        const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1), st = STATES[mode] || STATES.sleep;
        if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
        g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
        if (!still) { t += dt * st.speed; rot += dt * st.spin; }
        a += (ampIn * st.voice - a) * 0.15;
        const dark = document.documentElement.dataset.theme === 'dark', c = COLORS[mode] || COLORS[dark ? 'dark' : 'light'];
        if (fill) fill(raw, LEDS, performance.now());
        g.fillStyle = `rgb(${c.main.map((v) => Math.round(v * 255)).join(',')})`;
        const R = Math.min(w, h) * 0.33, cy = Math.cos(rot), sy = Math.sin(rot);
        for (let i = 0; i < N; i++) {
          const x = pts[i * 4], y = pts[i * 4 + 1], z = pts[i * 4 + 2];
          const n = Math.sin(x * 3 + t * 2 + Math.sin(y * 4 - t)) * Math.sin(z * 3 - t * 1.4);
          const k = 1 + n * (st.wave * 1.6 + a * 0.12), x1 = (x * cy - z * sy) * k, z1 = (x * sy + z * cy) * k;
          const sc = 3.4 / (3.4 + z1), near = Math.max(0, Math.min(1, (1.1 - z1) / 2.2));
          let light = 1;
          if (fill) {
            const at = Math.max(0, Math.min(LEDS - 1, Math.round((0.5 + 0.5 * x1) * (LEDS - 1)))) * 3;
            light = 0.42 + 0.88 * Math.sqrt(Math.max(raw[at], raw[at + 1], raw[at + 2]));
            onScreen(led, 0, raw[at], raw[at + 1], raw[at + 2], dark);
            const v = Math.max(led[0], led[1], led[2], 0.001);
            g.fillStyle = `rgb(${Math.round((led[0] / v) * 255)},${Math.round((led[1] / v) * 255)},${Math.round((led[2] / v) * 255)})`;
          }
          g.globalAlpha = Math.min(1, (0.12 + near * 0.7) * st.glow * light);
          g.beginPath(); g.arc(w / 2 + x1 * R * sc, h / 2 - y * k * R * sc, (0.6 + near * 1.1) * sc, 0, 6.2832); g.fill();
        }
        g.globalAlpha = 1;
      },
      set(o) { if (o.mode) mode = o.mode; if (o.amp !== undefined) ampIn = Math.max(0, Math.min(1, +o.amp || 0)); },
      strip(fn) { fill = fn; },
      stop() {},
    };
  }

  window.BxOrb = function BxOrb(cv) {
    let orb = null;
    const gl = cv.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: 'low-power' });
    if (gl) {
      try { orb = orbGL(cv, gl); } catch (e) {
        // La placa no pudo con el programa: ese canvas ya no sirve para 2D, va uno nuevo.
        console.warn('[orb] sin WebGL:', e.message);
        const c2 = cv.cloneNode(); cv.replaceWith(c2); cv = c2;
      }
    }
    orb = orb || orb2D(cv);

    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0, last = 0;
    const still = () => orb.frame(0, true);
    function loop(ts) {
      raf = requestAnimationFrame(loop);
      if (document.hidden) { last = 0; return; }
      const dt = last ? (ts - last) / 1000 : Math.max(0.016, orb.minGap);
      if (dt < orb.minGap) return;
      last = ts;
      orb.frame(Math.min(dt, 0.1), false);
    }
    function sync() {
      cancelAnimationFrame(raf); raf = 0; last = 0;
      if (mq.matches) still(); else raf = requestAnimationFrame(loop);
    }
    // Quieta no hay cuadros: hay que repintar al cambiar de tamaño o de tema.
    const repaint = () => { if (mq.matches) still(); };
    const theme = new MutationObserver(repaint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('resize', repaint);
    orb.redraw = repaint;
    mq.addEventListener?.('change', sync);
    sync();

    return {
      set(o) { orb.set(o); repaint(); },
      strip(fn) { orb.strip(fn); repaint(); },
      stop() {
        cancelAnimationFrame(raf); raf = 0;
        mq.removeEventListener?.('change', sync); window.removeEventListener('resize', repaint); theme.disconnect();
        orb.stop();
      },
    };
  };
})();
