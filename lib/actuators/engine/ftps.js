'use strict';

// El archivo más nuevo de un equipo por FTP/FTPS (paso "ultimoArchivo").
//   conexion: { host, puerto, usuario, clave, inseguro, implicito? (default: sí con puerto 990) }
//   paso:     { carpetas: ['/', '/cache'], extension: '.3mf', preferir: 'nombre', quitar: 'regex',
//               extraer: { plato: 'plate_(\\d+)' }, porDefecto: { plato: '1' } }
//   → { ruta, nombre, ...extraídos } | null

const ftp = require('basic-ftp');

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// "Nov 18 08:43" (este año, o el anterior si queda en el futuro) o "May 27 2026".
function parseDate(f) {
  if (f.modifiedAt instanceof Date) return f.modifiedAt.getTime();
  const m = String(f.rawModifiedAt || '').trim().match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/);
  if (!m || !(m[1].toLowerCase() in MONTHS)) return 0;
  const mon = MONTHS[m[1].toLowerCase()], day = Number(m[2]);
  if (m[3]) return new Date(Number(m[3]), mon, day).getTime();
  const now = new Date();
  let d = new Date(now.getFullYear(), mon, day, Number(m[4]), Number(m[5]));
  if (d.getTime() > now.getTime() + 86_400_000) d = new Date(now.getFullYear() - 1, mon, day, Number(m[4]), Number(m[5]));
  return d.getTime();
}

async function lastFile(conn = {}, step = {}) {
  const c = new ftp.Client(8000);
  const strip = step.quitar ? new RegExp(step.quitar, 'i') : null;
  const base = (n) => (strip ? String(n).replace(strip, '') : String(n));
  const port = Number(conn.puerto) || 21;
  const implicit = conn.implicito !== undefined ? !!conn.implicito : port === 990;
  try {
    await c.access({
      host: String(conn.host || '').trim(), port, user: conn.usuario || 'anonymous', password: conn.clave || '',
      secure: implicit ? 'implicit' : !!conn.seguro, secureOptions: { rejectUnauthorized: !conn.inseguro },
    });
    const ext = String(step.extension || '').toLowerCase();
    const files = [];
    for (const dir of step.carpetas || ['/']) {
      const list = await c.list(dir).catch(() => []);
      for (const f of list) {
        if (!f.isFile || (ext && !f.name.toLowerCase().endsWith(ext))) continue;
        files.push({ ruta: `${dir === '/' ? '' : dir.replace(/^\/+|\/+$/g, '') + '/'}${f.name}`, nombre: f.name, fecha: parseDate(f) });
      }
    }
    if (!files.length) return null;
    const want = String(step.preferir || '').trim().toLowerCase();
    const pick = (want && files.find((f) => base(f.nombre).toLowerCase() === base(want).toLowerCase()))
      || files.sort((a, b) => b.fecha - a.fecha)[0];
    const out = { ruta: pick.ruta, nombre: base(pick.nombre) };
    for (const [k, re] of Object.entries(step.extraer || {})) {
      out[k] = (pick.nombre.match(new RegExp(re, 'i')) || [])[1] ?? (step.porDefecto || {})[k] ?? '';
    }
    return out;
  } catch {
    return null;
  } finally {
    c.close();
  }
}

module.exports = { lastFile };
