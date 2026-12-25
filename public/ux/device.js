'use strict';

// La luz de Brumexa como se ve de frente (pantalla Luz): la parte de arriba, con
// el hueco de su ventana. Se calcula por píxel en la placa de video: la tira está
// escondida arriba, su luz se difunde por el fondo, prende las paredes del hueco y
// se escapa apenas a la carcasa. No se ven los LEDs, igual que en la real.
//   const d = BxDevice(canvas);
//   d.shell('#6d3fd1');          color de la carcasa
//   d.draw(light, n, gain);      n colores r,g,b (0..1) a lo largo de la tira, × gain
//   d.stop();                    al salir de la pantalla
// El canvas es más grande que su caja (ver .device en ux.css): el resplandor
// necesita ese margen para apagarse solo, sin cortarse contra un borde.
window.BxDevice = (() => {
  const ROOM_X = 1.8;                 // cuánto más ancho que la caja, igual que en ux.css
  // Medidas tomadas de una foto de frente (la carcasa va de x 48 a 938).
  const X0 = 48, X1 = 938, TOP = 236, CX = 493, CY = 600;
  const FADE = [740, 1010];           // entre estas alturas se funde con el fondo
  const WINDOW = 'M540 374C640 372 720 378 760 396C812 420 828 470 826 540C822 690 808 830 794 930C786 985 760 1022 716 1052C620 1116 510 1180 400 1234C330 1264 280 1280 236 1264C190 1244 170 1180 162 1120C148 990 146 820 152 680C158 560 180 490 240 436C310 384 420 376 540 374Z';
  const N = 15;                       // puntos de luz a lo largo de la tira

  const VERT = `#version 300 es
    in vec2 a; void main() { gl_Position = vec4(a, 0., 1.); }`;
  const FRAG = `#version 300 es
    precision highp float;
    uniform sampler2D sdf; uniform vec3 L[${N}]; uniform vec3 base; uniform vec2 org, res; uniform float px, dark;
    out vec4 o;
    float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
    float win(vec2 p) { return texture(sdf, (p - vec2(0., 274.)) / 1000.).r; }
    // Cuánto hueco hay alrededor (0..1), ya difuminado: sombras sin quiebres.
    float open(vec2 p) { return texture(sdf, (p - vec2(0., 274.)) / 1000.).g; }
    float band(float x, float c, float w) { x = (x - c) / w; return exp(-x * x); }
    vec3 enc(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 0.), vec3(1. / 2.4)) - .055, step(.0031308, c)); }
    // Como una cámara: lo muy fuerte tiende a blanco sin perder el color.
    vec3 film(vec3 c) { float m = max(c.r, max(c.g, c.b)); c += max(0., m - .55) * .055; return 1. - exp(-c * 1.7); }

    void main() {
      vec2 f = gl_FragCoord.xy; f.y = res.y - f.y;
      vec2 p = f * px + org;
      float d = win(p), e = 3.;
      vec2 n = vec2(win(p + vec2(e, 0.)) - win(p - vec2(e, 0.)), win(p + vec2(0., e)) - win(p - vec2(0., e)));
      n /= max(length(n), 1e-4);

      // Cuánta luz de la tira llega acá: al fondo, a las paredes y al aire.
      vec3 back = vec3(0.), wall = vec3(0.), air = vec3(0.);
      for (int i = 0; i < ${N}; i++) {
        float t = float(i) / ${N - 1}., k = t * 2. - 1.;
        vec2 q = p - vec2(mix(205., 775., t), 405. + 95. * k * k * k * k);
        float a = 1. / (1. + q.x * q.x / 15000. + q.y * q.y / (q.y > 0. ? 47000. : 30000.));
        back += L[i] * a * a;
        wall += L[i] / (1. + q.x * q.x / 15000. + q.y * q.y / 420000.);
        air += L[i] * exp(-q.x * q.x / 160000.);
      }
      back *= .27; wall *= .185; air *= .105;

      // --- Carcasa: plástico mate, costados que giran, luz de estudio.
      vec2 c = vec2(${(X0 + X1) / 2}., ${TOP}. + 1000.), h = vec2(${(X1 - X0) / 2}., 1000.);
      float r = 62.;
      vec2 q = abs(p - c) - h + r;
      float body = length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r;
      float sx = clamp((p.x - ${X0}.) / 118., 0., 1.), dx = clamp((${X1}. - p.x) / 118., 0., 1.), ty = clamp(-body / 26., 0., 1.);
      float topw = smoothstep(120., 0., p.y - ${TOP}.);
      float nx = (dx < 1. ? pow(1. - dx, 1.6) : 0.) - (sx < 1. ? pow(1. - sx, 1.6) : 0.);
      float ny = -pow(1. - ty, 2.) * topw;
      float grain = hash(floor(p / 2.2)) - .5;
      float lum = dot(base, vec3(.2126, .7152, .0722));
      float lit = mix(.62, .80, smoothstep(.3, .8, lum)) - .30 * nx * nx - .16 * nx - ny * .35 + .20 * smoothstep(900., ${TOP}., p.y) + .10 * band(p.x, 560., 300.) + grain * .035;
      float sheen = band(nx, -.50, .17) * .85 + band(nx, .55, .13) * .34 + band(nx, -.97, .10) * .25 + band(nx, .97, .08) * .30;
      sheen += (1. - ty) * (1. - ty) * topw * .55 + .11 * band(p.x, 590., 230.) * smoothstep(1000., 250., p.y);
      vec3 shell = base * lit * 1.25 + (vec3(.9, .95, 1.) * .055 + base * .32) * sheen * mix(1., .55, smoothstep(.3, .8, lum));
      // La luz que se escapa del hueco roza la carcasa.
      float od = max(d, 0.);
      vec3 spill = wall * (.62 * exp(-od / 17.) + .20 * exp(-od / 62.));
      shell += spill * (base * .9 + .035) * (1. + .35 * grain);
      // Canto redondeado del hueco: se hunde (sombra) y el filo agarra brillo.
      float lipS = smoothstep(17., 0., d);
      shell *= 1. - .55 * lipS * (.55 + .45 * n.y);
      float key = .30 + .70 * smoothstep(-.1, 1., -n.y + .25 * -n.x);
      shell += band(d, 3.2, 2.6) * (wall * .85 * (.35 + .65 * key) + (vec3(.10) + base * .35) * (.25 + .5 * smoothstep(-.2, 1., n.y)));

      // --- Hueco: paredes a los costados (más finas arriba) y el fondo.
      // El fondo es la misma forma, más atrás: más angosta y corrida hacia abajo.
      vec2 b = vec2(488. + (p.x - 488.) / .845, 374. + (p.y - 393.) / .97);
      float d2 = win(b) * .87, u = clamp(-d / max(d2 - d, 1e-3), 0., 1.), up = smoothstep(.2, 1., -n.y);
      float ob = open(b), shade = 1. - smoothstep(.45, 1., open(p + vec2(-22., -64.)));
      vec3 dim = mix(base, vec3(lum), .2) * mix(.13, .045, smoothstep(.2, .8, lum)) + .004;
      vec3 amb = dim * mix(1., .12, shade);
      // Pared: oscura en el filo, viva al medio, y se apaga donde toca el fondo.
      float wp = mix(.45, 1., smoothstep(0., .4, u)) * mix(1., .34, smoothstep(.55, 1., u));
      vec3 side = amb * 1.5 * (.6 + .4 * u) + wall * 1.75 * wp * (.94 - .06 * n.x);
      float ao = smoothstep(.40, .99, ob) * .84 + .16;
      vec3 floorC = amb * (.35 + .65 * ao) + (back * 2.05 + wall * .02) * ao;
      // El fondo es satinado: refleja apenas la pared encendida de cada lado.
      floorC += wall * .10 * band(ob, .80, .10) * (1. - smoothstep(.0, .8, up));
      vec3 hole = mix(floorC, side, smoothstep(-px, px, d2));
      hole *= 1. - .5 * smoothstep(-6., 0., d);
      hole *= 1. + grain * .012;

      vec3 col = mix(film(hole), film(shell), smoothstep(-px * .75, px * .75, d));
      float A = smoothstep(px * .75, -px * .75, body), y = clamp((p.y - ${FADE[0]}.) / ${FADE[1] - FADE[0]}., 0., 1.);
      A *= 1. - y * y * y * (y * (y * 6. - 15.) + 10.);

      // --- Resplandor en el aire: se apaga solo antes del borde.
      vec2 g = (p - vec2(493., 580.)) / vec2(850., 445.);
      float halo = pow(max(0., 1. - dot(g, g)), 2.4);
      vec3 ge = enc(film(air * 1.3)); float gm = max(ge.r, max(ge.g, ge.b));
      float ga = gm * halo * mix(.38, .46, dark);
      vec3 gc = ge / max(gm, 1e-3);
      vec4 res4 = vec4(enc(col) * A + gc * ga * (1. - A), A + ga * (1. - A));
      // Medio nivel de ruido: sin escalones en los degradados.
      float z = (hash(f) + hash(f + 57.) - 1.) / 255. * step(.002, res4.a);
      res4 += z; o = vec4(min(res4.rgb, res4.a), res4.a);
    }`;

  // Distancia de cada punto al borde de la ventana (negativa adentro), en una
  // textura que cubre x 0..1000, y 274..1274.
  let field = null;
  function distances() {
    if (field) return field;
    const S = 256, path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', WINDOW);
    const len = path.getTotalLength(), P = [], M = 260;
    for (let i = 0; i < M; i++) { const q = path.getPointAtLength((len * i) / M); P.push(q.x, q.y - 274); }
    field = new Float32Array(S * S);
    for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
      const x = ((i + 0.5) / S) * 1000, y = ((j + 0.5) / S) * 1000; let best = 1e9, inside = false;
      for (let k = 0, m = M - 1; k < M; m = k++) {
        const ax = P[m * 2], ay = P[m * 2 + 1], bx = P[k * 2] - ax, by = P[k * 2 + 1] - ay, vx = x - ax, vy = y - ay;
        const t = Math.max(0, Math.min(1, (vx * bx + vy * by) / (bx * bx + by * by))), ex = vx - bx * t, ey = vy - by * t;
        best = Math.min(best, ex * ex + ey * ey);
        if ((ay > y) !== (ay + by > y) && x < (bx * (y - ay)) / by + ax) inside = !inside;
      }
      field[j * S + i] = Math.sqrt(best) * (inside ? -1 : 1);
    }
    // Segundo canal: la ventana difuminada (campana de ~46), para las sombras.
    const mask = field.map((d) => Math.max(0, Math.min(1, 0.5 - d / 4))), R = 36, K = [];
    for (let q = -R; q <= R; q++) K.push(Math.exp(-(q * q) / 288));
    const sum = K.reduce((a, b) => a + b), pass = (src, dx, dy) => { const out = new Float32Array(S * S); for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let v = 0; for (let q = -R; q <= R; q++) v += src[Math.max(0, Math.min(S - 1, y + dy * q)) * S + Math.max(0, Math.min(S - 1, x + dx * q))] * K[q + R]; out[y * S + x] = v / sum; } return out; };
    const soft = pass(pass(mask, 1, 0), 0, 1), both = new Float32Array(S * S * 2);
    for (let i = 0; i < S * S; i++) { both[i * 2] = field[i]; both[i * 2 + 1] = soft[i]; }
    return (field = both);
  }

  const lin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

  function real(cv, gl) {
    let U = {}, lost = false, base = [0, 0, 0], last = null;
    const L = new Float32Array(N * 3);
    function setup() {
      const pr = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
        const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(sh));
        gl.attachShader(pr, sh);
      }
      gl.linkProgram(pr); gl.useProgram(pr);
      U = {}; for (const k of ['L', 'base', 'org', 'res', 'px', 'dark']) U[k] = gl.getUniformLocation(pr, k);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const at = gl.getAttribLocation(pr, 'a'); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, 256, 256, 0, gl.RG, gl.FLOAT, distances());
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    }
    setup();
    const onLost = (e) => { e.preventDefault(); lost = true; }, onBack = () => { lost = false; setup(); if (last) api.draw(...last); };
    cv.addEventListener('webglcontextlost', onLost); cv.addEventListener('webglcontextrestored', onBack);
    const api = {
      shell(hex) { base = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255)); },
      draw(light, n, gain = 1) {
        const W = cv.clientWidth, H = cv.clientHeight; last = [light, n, gain]; if (!W || !H || lost) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.round(W * dpr), h = Math.round(H * dpr);
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
        // El color, puro; la fuerza, aparte: así de tenue no se ensucia.
        for (let i = 0; i < N; i++) {
          const k = Math.round((i * (n - 1)) / (N - 1)) * 3, v = Math.max(light[k], light[k + 1], light[k + 2], 1e-4), a = Math.pow(Math.min(1, v * gain), 1.15);
          for (let j = 0; j < 3; j++) L[i * 3 + j] = Math.pow(lin(light[k + j] / v), 1.4) * a;
        }
        const px = (X1 - X0) / ((W / ROOM_X) * 0.9 * dpr);
        gl.viewport(0, 0, w, h);
        gl.uniform3fv(U.L, L); gl.uniform3fv(U.base, base); gl.uniform1f(U.px, px); gl.uniform2f(U.res, w, h);
        gl.uniform2f(U.org, CX - (w / 2) * px, CY - (h / 2) * px); gl.uniform1f(U.dark, document.documentElement.dataset.theme === 'dark' ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      stop() {
        cv.removeEventListener('webglcontextlost', onLost); cv.removeEventListener('webglcontextrestored', onBack);
        gl.getExtension('WEBGL_lose_context')?.loseContext();   // el navegador permite pocos a la vez
      },
    };
    return api;
  }

  // Respaldo sin WebGL2: la misma forma, dibujada plana en canvas 2D.
  function flat(cv) {
    const g = cv.getContext('2d');
    let color = '#1c1c1e', body = null, glass = null, aura = null, tint = null, key = '', G = {};

    const WL = 150, WR = 826;
      const winP = new Path2D(WINDOW);
    const bodyP = new Path2D(`M${X0} 1300L${X0} ${TOP + 74}Q${X0} ${TOP} ${X0 + 74} ${TOP}L${X1 - 74} ${TOP}Q${X1} ${TOP} ${X1} ${TOP + 74}L${X1} 1300Z`);

    const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
    const css = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${Math.min(1, a)})`;
    const W3 = [255, 255, 255], K3 = [0, 0, 0];
    const inRef = (c) => c.setTransform(G.dpr * G.s, 0, 0, G.dpr * G.s, G.dpr * G.ox, G.dpr * G.oy);
    const layer = (draw) => { const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; const x = c.getContext('2d'); inRef(x); draw(x); return c; };
    const grad = (c, x0, y0, x1, y1, stops) => { const q = c.createLinearGradient(x0, y0, x1, y1); for (const [p, v] of stops) q.addColorStop(p, v); return q; };

    // Lo que no cambia con la luz. Se rehace si cambia el tamaño, el tema o el color.
    function build(W, H, dpr, dark) {
      const s = ((W / ROOM_X) * 0.9) / (X1 - X0);
      G = { dpr, dark, s, ox: W / 2 - CX * s, oy: H / 2 - CY * s };
      const base = rgb(color), light = (0.3 * base[0] + 0.59 * base[1] + 0.11 * base[2]) / 255 > 0.6; G.light = light;
      const hi = (k) => css(mix(base, W3, k)), lo = (k) => css(mix(base, K3, k));
      const gl = mix(light ? [70, 72, 80] : base, [12, 13, 18], 0.72);
      body = layer((c) => {
        // Frente casi liso y costados que giran y toman luz.
        const L = light ? [0.1, 0.55, 0.12, 0.0] : [0.26, 0.36, 0.06, 0.12];
        c.fillStyle = grad(c, X0, 0, X1, 0, [[0, hi(L[0])], [0.03, hi(L[1])], [0.075, hi(L[0] * 0.6)], [0.14, lo(L[3] + 0.04)], [0.32, lo(L[3])], [0.62, hi(L[2])], [0.87, lo(L[3])], [0.94, lo(L[3] + 0.14)], [0.985, hi(L[2] + 0.05)], [1, hi(L[0])]]);
        c.fill(bodyP);
        c.fillStyle = grad(c, 0, TOP, 0, 700, [[0, `rgba(255,255,255,${light ? 0.4 : 0.12})`], [0.4, 'rgba(255,255,255,0)'], [1, `rgba(0,0,0,${light ? 0.05 : 0.2})`]]); c.fill(bodyP);
        c.save(); c.clip(bodyP); c.lineWidth = 10; c.strokeStyle = grad(c, 0, TOP, 0, 700, [[0, `rgba(255,255,255,${light ? 0.95 : 0.42})`], [0.16, `rgba(255,255,255,${light ? 0.4 : 0.12})`], [1, 'rgba(255,255,255,.03)']]); c.stroke(bodyP); c.restore();
        if (light) { c.lineWidth = 3; c.strokeStyle = 'rgba(0,0,0,.1)'; c.stroke(bodyP); }
        // Vidrio apagado.
        c.fillStyle = css(gl); c.fill(winP);
      });
      // Resplandor alrededor de la ventana, difuminado de una sola vez: se tiñe
      // por cuadro. Se dibuja la sombra de la ventana, con la ventana afuera.
      aura = layer((c) => {
        const far = 4000;
        c.save(); c.clip(bodyP); c.translate(-far, 0); c.shadowColor = '#000'; c.shadowOffsetX = far * s * dpr;
        for (const [b, a] of [[150, 0.75], [60, 0.6]]) { c.globalAlpha = a; c.shadowBlur = b * s * dpr; c.fill(winP); }
        c.restore();
      });
      tint = layer(() => {}).getContext('2d'); inRef(tint);
      // Encima de la luz: el filo del vidrio.
      glass = layer((c) => {
        c.save(); c.clip(winP);
        c.lineWidth = 9; c.strokeStyle = grad(c, 0, 374, 0, 800, [[0, 'rgba(255,255,255,.5)'], [0.25, 'rgba(255,255,255,.2)'], [1, 'rgba(255,255,255,.08)']]); c.stroke(winP);
        c.restore();
        c.lineWidth = 5; c.strokeStyle = `rgba(0,0,0,${light ? 0.22 : 0.4})`; c.stroke(winP);
      });
    }

    // Una mancha de luz: elipse que se apaga suave, sin borde.
    function spot(x, y, rx, ry, c, a) {
      if (a < 0.004) return;
      g.save(); g.translate(x, y); g.scale(1, ry / rx);
      const s = g.createRadialGradient(0, 0, 0, 0, 0, rx);
      for (let q = 0; q <= 1; q += 0.125) s.addColorStop(q, css(c, Math.min(1, a) * Math.pow(1 - q * q, 2.2)));
      g.fillStyle = s; g.fillRect(-rx, -rx, rx * 2, rx * 2); g.restore();
    }

    return {
      stop() {},
      shell(hex) { color = hex; },
      draw(light, n, gain = 1) {
        const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
        const dpr = Math.min(3, window.devicePixelRatio || 1), dark = document.documentElement.dataset.theme === 'dark';
        const k = `${W}x${H}@${dpr}${dark}${color}`;
        if (k !== key) { key = k; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); build(W, H, dpr, dark); }
        // El vidrio difunde: cada lugar mezcla la luz de sus vecinos.
        const L = [];
        for (let i = 0; i < n; i++) {
          const c = [0, 0, 0]; let t = 0;
          for (let q = -4; q <= 4; q++) { const m = Math.min(n - 1, Math.max(0, i + q)) * 3, w = Math.exp(-(q * q) / 5); t += w; for (let j = 0; j < 3; j++) c[j] += light[m + j] * w; }
          const v = Math.max(...c, 0.0001);
          L.push({ x: WL + ((WR - WL) * i) / (n - 1), c: c.map((q) => Math.round((q / v) * 255)), v: Math.min(1, (v / t) * gain) });
        }
        // Para lo ancho y tenue, 4 zonas: muchas manchas casi transparentes se
        // redondean a cero en las puntas y dejan un borde.
        const zones = [0, 1, 2, 3].map((z) => L[Math.round(((z + 0.5) * (n - 1)) / 4)]);
        const sides = [L[Math.round((n - 1) * 0.25)], L[Math.round((n - 1) * 0.75)]];
        const along = (a, w = 0, e = 1) => grad(g, WL, 0, WR, 0, L.map((p, i) => [i / (n - 1), css(mix(p.c, W3, w), a * Math.pow(p.v, e))]));
        const over = 'source-over', px = (l) => { g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(l, 0, 0); inRef(g); };

        g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = over; g.clearRect(0, 0, cv.width, cv.height);
        px(body);
        // Sobre la carcasa, alrededor de la ventana.
        tint.globalCompositeOperation = 'copy'; tint.setTransform(1, 0, 0, 1, 0, 0); tint.drawImage(aura, 0, 0); inRef(tint);
        tint.globalCompositeOperation = 'source-in'; tint.fillStyle = along(G.light ? 0.7 : 0.75); tint.fillRect(X0, TOP, X1 - X0, 1100);
        g.globalCompositeOperation = G.light ? over : 'lighter'; px(tint.canvas); g.globalCompositeOperation = over;
        // Adentro: el vidrio entero encendido, más vivo arriba, donde está la tira.
        g.save(); g.clip(winP); g.lineJoin = 'round';
        g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(body, 0, 0); inRef(g);
        g.fillStyle = along(0.94, 0, 0.7); g.fillRect(100, 340, 780, 960);
        g.globalCompositeOperation = 'screen';
        for (const p of zones) spot(p.x, 430, 300, 250, mix(p.c, W3, 0.3), p.v * 0.3);
        // Filo más claro que sigue la curva.
        g.strokeStyle = along(0.09, 0.45);
        for (let i = 0; i < 8; i++) { g.lineWidth = 74 - i * 9; g.stroke(winP); }
        g.restore();
        px(glass);
        // Se funde hacia abajo, sin corte.
        g.globalCompositeOperation = 'destination-in';
        g.fillStyle = grad(g, 0, FADE[0], 0, FADE[1], [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => { const q = i / 8; return [q, `rgba(0,0,0,${1 - q * q * (3 - 2 * q)})`]; }));
        g.fillRect(-2000, -2000, 5000, 5000);
        // Resplandor en el aire, detrás de todo.
        g.globalCompositeOperation = 'destination-over';
        for (const p of sides) spot(p.x, CY - 20, 620, 440, p.c, p.v * (dark ? 0.32 : 0.28));
        g.globalCompositeOperation = over;
      },
    };
  }

  return function BxDevice(cv) {
    const gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: 'low-power' });
    return gl ? real(cv, gl) : flat(cv);
  };
})();
