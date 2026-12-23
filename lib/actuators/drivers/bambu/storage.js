'use strict';

// Archivos de la tarjeta de la impresora, por FTPS (puerto 990, mismo usuario
// y código que MQTT). Los trabajos mandados desde la nube quedan en /cache.
//
//   lastFile(bambu, preferido?) → { ruta, nombre, plato } | null
//     preferido: el que la impresora dice que imprimió último (si está en la
//     tarjeta, gana); si no, el .3mf más nuevo.

const ftp = require('basic-ftp');

const DIRS = ['/', '/cache'];
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// "Nov 18 08:43" (este año, o el anterior si queda en el futuro) o "May 27 2026".
function parseDate(raw) {
  const m = String(raw || '').trim().match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/);
  if (!m || !(m[1].toLowerCase() in MONTHS)) return 0;
  const mon = MONTHS[m[1].toLowerCase()], day = Number(m[2]);
  if (m[3]) return new Date(Number(m[3]), mon, day).getTime();
  const now = new Date();
  let d = new Date(now.getFullYear(), mon, day, Number(m[4]), Number(m[5]));
  if (d.getTime() > now.getTime() + 86_400_000) d = new Date(now.getFullYear() - 1, mon, day, Number(m[4]), Number(m[5]));
  return d.getTime();
}

const plateOf = (name) => (String(name).match(/plate_(\d+)/i) || [])[1] || '1';
const clean = (n) => String(n || '').trim().replace(/\.gcode\.3mf$|\.3mf$/i, '').toLowerCase();

async function lastFile({ ip, codigo }, preferido) {
  const c = new ftp.Client(8000);
  try {
    await c.access({ host: String(ip).trim(), port: 990, user: 'bblp', password: String(codigo).trim(), secure: 'implicit', secureOptions: { rejectUnauthorized: false } });
    const files = [];
    for (const dir of DIRS) {
      const list = await c.list(dir).catch(() => []);
      for (const f of list) if (f.isFile && /\.3mf$/i.test(f.name)) files.push({ ruta: `${dir === '/' ? '' : dir.slice(1) + '/'}${f.name}`, nombre: f.name, fecha: parseDate(f.rawModifiedAt) });
    }
    if (!files.length) return null;
    const pick = (preferido && files.find((f) => clean(f.nombre) === clean(preferido)))
      || files.sort((a, b) => b.fecha - a.fecha)[0];
    return { ruta: pick.ruta, nombre: pick.nombre.replace(/\.gcode\.3mf$|\.3mf$/i, ''), plato: plateOf(pick.nombre) };
  } catch {
    return null;
  } finally {
    c.close();
  }
}

module.exports = { lastFile };
