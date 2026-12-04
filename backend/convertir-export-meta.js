/**
 * Convierte un archivo exportado del administrador de anuncios de Meta en la
 * tabla curada que lee el tablero de Looker.
 *
 * PARA QUE EXISTE: la sincronizacion automatica (routes/pauta.js) necesita un
 * token con permiso de lectura de anuncios, y ese permiso depende del cliente.
 * Mientras llega, esto permite entregarle a Juanma los datos YA, con un
 * archivo que cualquiera con acceso a la cuenta puede exportar en dos minutos.
 *
 * Lo importante es que la salida tiene EXACTAMENTE las mismas columnas que
 * despues va a escribir el robot. Juanma conecta la hoja una sola vez y arma
 * su tablero; el dia que el robot tome el relevo, a el no le cambia nada.
 *
 * Usa las mismas funciones de routes/_meta_ads.js para la tienda y el
 * objetivo, asi que un anuncio queda clasificado igual por los dos caminos.
 *
 *   node convertir-export-meta.js export-de-meta.csv pauta.csv
 *
 * No se conecta a ningun lado: lee un archivo y escribe otro.
 */
const fs = require('fs');
const { tiendaDe, objetivoDe, COLUMNAS_HOJA } = require('./routes/_meta_ads');

/* Las mismas columnas, en el mismo orden, que escribe el robot. Salen de un
   solo lugar para que el tablero de Juanma no se rompa el dia del relevo. */
const ENCABEZADOS = COLUMNAS_HOJA;

/* En el archivo exportado el objetivo viene escrito para personas y en el
   idioma de quien exporta ("Interacción", "Tráfico"), no con el codigo que
   devuelve la API. Se traduce a las mismas cuatro palabras. */
function objetivoDelExport(v) {
  const o = plano(v);
  if (!o) return '';
  if (/trafico|traffic|clics/.test(o))                         return 'trafico';
  if (/reconocimiento|alcance|awareness|reach/.test(o))         return 'alcance';
  if (/interaccion|mensaje|clientes potenciales|ventas|engagement|messag|lead|sales/.test(o)) return 'mensajes';
  return objetivoDe(String(v).replace(/\s+/g, '_'));
}

/* ------------------------------------------------------------------ */
/* Leer el CSV                                                         */
/* ------------------------------------------------------------------ */

/* Excel en español guarda con punto y coma; Meta exporta con coma. Se mira
   la primera linea y gana el que mas aparezca. */
function separadorDe(primeraLinea) {
  const c = (primeraLinea.match(/,/g) || []).length;
  const p = (primeraLinea.match(/;/g) || []).length;
  const t = (primeraLinea.match(/\t/g) || []).length;
  return t > c && t > p ? '\t' : (p > c ? ';' : ',');
}

/* Lector de CSV con comillas: un nombre de campaña puede traer comas o
   saltos de linea adentro, y partir por comas a ciegas lo dañaria. */
function leerCsv(texto) {
  texto = texto.replace(/^﻿/, '');
  const sep = separadorDe(texto.split(/\r?\n/, 1)[0] || '');
  const filas = [];
  let fila = [], campo = '', enComillas = false;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (enComillas) {
      if (ch === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (ch === '"') enComillas = false;
      else campo += ch;
    } else if (ch === '"') enComillas = true;
    else if (ch === sep) { fila.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i++;
      fila.push(campo); campo = '';
      if (fila.some(c => c.trim() !== '')) filas.push(fila);
      fila = [];
    } else campo += ch;
  }
  fila.push(campo);
  if (fila.some(c => c.trim() !== '')) filas.push(fila);
  return filas;
}

/* ------------------------------------------------------------------ */
/* Encontrar las columnas                                              */
/* ------------------------------------------------------------------ */

const plano = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

/* Meta cambia los titulos segun el idioma de quien exporta y de vez en cuando
   los renombra. Por eso no se busca el titulo exacto sino palabras clave, en
   español y en ingles. La primera regla que acierte gana. */
const REGLAS = {
  fecha:     [/^dia$/, /^day$/, /^fecha$/, /^date$/],
  campana:   [/nombre de la campana/, /campaign name/],
  conjunto:  [/nombre del conjunto/, /ad set name/],
  anuncio:   [/nombre del anuncio/, /^ad name$/],
  objetivo:  [/^objetivo$/, /^objective$/],
  gasto:     [/importe gastado/, /amount spent/],
  alcance:   [/^alcance$/, /^reach$/],
  frecuencia:[/^frecuencia$/, /^frequency$/],
  impresiones:[/^impresiones$/, /^impressions$/],
  conversaciones: [/conversaciones con mensajes iniciadas/, /conversaciones de mensajes iniciadas/, /messaging conversations started/],
  clics_enlace:   [/^clics en el enlace$/, /^link clicks$/],
  visitas_pagina: [/visitas a la pagina de destino/, /landing page views/],
  inicio:    [/inicio del informe/, /reporting starts/],
  fin:       [/fin del informe/, /reporting ends/],
};

function ubicarColumnas(encabezado) {
  const cols = {};
  const titulos = encabezado.map(plano);
  for (const [campo, reglas] of Object.entries(REGLAS)) {
    for (const re of reglas) {
      const i = titulos.findIndex(t => re.test(t));
      if (i >= 0) { cols[campo] = i; break; }
    }
  }
  return cols;
}

/* ------------------------------------------------------------------ */
/* Numeros                                                             */
/* ------------------------------------------------------------------ */

/* Enteros (alcance, clics): se quita todo lo que no sea digito. "1.580" y
   "1,580" son mil quinientos ochenta en los dos idiomas. */
const entero = v => { const n = parseInt(String(v || '').replace(/[^\d-]/g, ''), 10); return Number.isFinite(n) ? n : 0; };

/* Con decimales (gasto, frecuencia). El problema es que "11.221" puede ser
   once mil o once coma dos, segun el idioma del archivo. Reglas:
   - si trae punto y coma, el ultimo de los dos es el decimal
   - si trae un solo separador seguido de exactamente tres digitos, es de miles
   - si no, es decimal */
function decimal(v) {
  let s = String(v || '').replace(/[^\d.,-]/g, '');
  if (!s) return 0;
  const p = s.lastIndexOf('.'), c = s.lastIndexOf(',');
  if (p >= 0 && c >= 0) {
    s = p > c ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else if (p >= 0 || c >= 0) {
    const sepChar = p >= 0 ? '.' : ',';
    const partes = s.split(sepChar);
    const deMiles = partes.length > 2 || (partes.length === 2 && partes[1].length === 3 && partes[0].length <= 3 && partes[0] !== '0');
    s = deMiles ? partes.join('') : partes.join('.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/* La fecha sale como AAAA-MM-DD. Meta la exporta asi, pero si alguien abrio y
   guardo el archivo en Excel puede quedar DD/MM/AAAA. */
function fechaIso(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

/* ------------------------------------------------------------------ */
/* Convertir                                                           */
/* ------------------------------------------------------------------ */

function convertir(textoCsv) {
  const filas = leerCsv(textoCsv);
  if (filas.length < 2) throw new Error('El archivo no trae filas de datos.');
  const cols = ubicarColumnas(filas[0]);

  /* Sin estas no hay tabla. Se dice cual falta y como arreglarlo, en vez de
     entregar un archivo a medias que parezca bueno. */
  const faltan = [];
  if (cols.fecha == null && !(cols.inicio != null && cols.fin != null)) faltan.push('"Día" (activar el desglose Por tiempo > Día antes de exportar)');
  if (cols.campana == null) faltan.push('"Nombre de la campaña"');
  if (cols.anuncio == null) faltan.push('"Nombre del anuncio" (exportar desde la pestaña Anuncios, no Campañas)');
  if (cols.gasto == null)   faltan.push('"Importe gastado"');
  if (faltan.length) throw new Error('Al archivo le faltan columnas:\n  - ' + faltan.join('\n  - '));

  const avisos = [];
  for (const [campo, nombre] of [['conversaciones', 'Conversaciones con mensajes iniciadas'], ['clics_enlace', 'Clics en el enlace'],
                                 ['visitas_pagina', 'Visitas a la página de destino'], ['alcance', 'Alcance'], ['frecuencia', 'Frecuencia'], ['objetivo', 'Objetivo']]) {
    if (cols[campo] == null) avisos.push(`No viene la columna "${nombre}": queda en cero o vacía.`);
  }

  const salida = [];
  let saltadas = 0;
  for (const f of filas.slice(1)) {
    const val = campo => (cols[campo] == null ? '' : (f[cols[campo]] || '').trim());

    let fecha = fechaIso(val('fecha'));
    /* Sin desglose por dia, sirve solo si el informe es de un unico dia. */
    if (!fecha && val('inicio') && val('inicio') === val('fin')) fecha = fechaIso(val('inicio'));
    const anuncio = val('anuncio'), campana = val('campana');
    /* La fila de totales que Meta pone al final no tiene anuncio ni fecha. */
    if (!fecha || !anuncio) { saltadas++; continue; }

    salida.push([
      fecha, tiendaDe(campana), campana, val('conjunto'), anuncio,
      objetivoDelExport(val('objetivo')),
      Math.round(decimal(val('gasto')) * 100) / 100,
      entero(val('alcance')),
      Math.round(decimal(val('frecuencia')) * 100) / 100,
      entero(val('conversaciones')),
      0,   /* conversaciones_whatsapp: la llena el robot cuando los anuncios apunten al 310 */
      entero(val('clics_enlace')),
      entero(val('visitas_pagina')),
    ]);
  }
  salida.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  return { encabezados: ENCABEZADOS, filas: salida, saltadas, avisos };
}

/* Al escribir, todo campo de texto va entre comillas. Ademas, si empieza por
   = + - o @ se le antepone un apostrofo: una hoja de calculo ejecutaria eso
   como formula, y el nombre de un anuncio lo escribe una persona. */
function aCsv({ encabezados, filas }) {
  const celda = v => {
    if (typeof v === 'number') return String(v);
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  return [encabezados.join(','), ...filas.map(f => f.map(celda).join(','))].join('\n') + '\n';
}

module.exports = { convertir, aCsv, leerCsv, decimal, entero, fechaIso, ENCABEZADOS };

if (require.main === module) {
  const [entrada, salida] = process.argv.slice(2);
  if (!entrada || !salida) {
    console.log('Uso: node convertir-export-meta.js <export-de-meta.csv> <pauta.csv>');
    process.exit(1);
  }
  try {
    const r = convertir(fs.readFileSync(entrada, 'utf8'));
    fs.writeFileSync(salida, aCsv(r));
    const dias = [...new Set(r.filas.map(f => f[0]))];
    const gasto = r.filas.reduce((s, f) => s + f[6], 0);
    const sinTienda = [...new Set(r.filas.filter(f => f[1] === 'sin definir').map(f => f[2]))];
    console.log(`\nListo: ${r.filas.length} filas, ${dias.length} días (${dias[dias.length - 1]} a ${dias[0]}).`);
    console.log(`Gasto total: $${Math.round(gasto).toLocaleString('es-CO')}`);
    console.log(`Conversaciones: ${r.filas.reduce((s, f) => s + f[9], 0)} · Clics en el enlace: ${r.filas.reduce((s, f) => s + f[11], 0)}`);
    if (r.saltadas) console.log(`Se saltaron ${r.saltadas} filas sin anuncio o sin fecha (normalmente es la fila de totales).`);
    if (sinTienda.length) console.log(`\nOJO, campañas a las que no se les reconoció tienda:\n  - ${sinTienda.join('\n  - ')}`);
    r.avisos.forEach(a => console.log('Aviso: ' + a));
    console.log(`\nArchivo: ${salida}\nComparar el gasto total con el que muestra Meta antes de entregarlo.\n`);
  } catch (e) {
    console.error('\nNo se pudo convertir: ' + e.message + '\n');
    process.exit(1);
  }
}
