/**
 * Escritor de Hojas de Google, con cuenta de servicio.
 *
 * POR QUE A UNA HOJA: Looker Studio no tiene conector nativo de Meta (Google
 * y Meta compiten), pero si tiene conector nativo y gratis de Hojas de
 * Google. Entonces el camino barato es: nosotros escribimos la hoja, Juanma
 * la conecta en Looker como cualquier otra fuente. Cero pesos al mes.
 *
 * POR QUE SIN LIBRERIA: googleapis arrastra decenas de paquetes para hacer
 * esto, que son treinta lineas con el crypto que ya trae Node. Menos codigo
 * ajeno es menos superficie que auditar.
 *
 * Necesita en el entorno (Railway, NUNCA en el codigo ni por chat):
 *   GOOGLE_SA_EMAIL        correo de la cuenta de servicio
 *   GOOGLE_SA_PRIVATE_KEY  la llave privada, con los saltos de linea como \n
 *
 * La hoja la crea el cliente y la comparte con ese correo como editor. Asi la
 * hoja es de Casa Precis y no nuestra: si manaña no trabajamos juntos, el
 * tablero no se cae.
 */
const crypto = require('crypto');

const b64url = buf => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/* El token de Google vale una hora. Se guarda en memoria para no pedir uno
   nuevo en cada sincronizacion. Si el proceso se reinicia se pide otro. */
let cache = { token: null, vence: 0 };

async function tokenDeAcceso() {
  if (cache.token && Date.now() < cache.vence - 60000) return cache.token;

  const email = process.env.GOOGLE_SA_EMAIL;
  const llave = (process.env.GOOGLE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!email) throw new Error('falta GOOGLE_SA_EMAIL en el entorno');
  if (!llave) throw new Error('falta GOOGLE_SA_PRIVATE_KEY en el entorno');

  const ahora = Math.floor(Date.now() / 1000);
  const cabeza = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const cuerpo = b64url(JSON.stringify({
    iss: email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: ahora,
    exp: ahora + 3600,
  }));

  const firma = crypto.createSign('RSA-SHA256')
    .update(`${cabeza}.${cuerpo}`)
    .sign(llave);
  const jwt = `${cabeza}.${cuerpo}.${b64url(firma)}`;

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const j = await r.json().catch(() => null);
  /* Se reporta el codigo y la descripcion de Google, nunca el jwt ni la
     llave: el jwt firmado sirve para pedir otro token. */
  if (!r.ok || !j?.access_token) {
    throw new Error(`Google no dio token (${r.status}): ${j?.error_description || j?.error || 'sin detalle'}`);
  }

  cache = { token: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return cache.token;
}

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

/* Los ids de hoja de Google son letras, numeros, guion y guion bajo. Se
   valida antes de meterlo en una URL. */
const idValido = s => /^[A-Za-z0-9_-]{20,80}$/.test(String(s || ''));

/**
 * Reemplaza el contenido de una pestaña por la tabla que se le pase.
 * valores es una matriz: la primera fila son los encabezados.
 *
 * Borra y vuelve a escribir en vez de ir agregando. Es lo que hace que la
 * sincronizacion se pueda correr cuantas veces sea sin duplicar nada, y que
 * si Meta corrige un numero de ayer, la hoja lo corrija tambien.
 */
async function reemplazarPestana(sheetId, pestana, valores) {
  if (!idValido(sheetId)) throw new Error('PAUTA_SHEET_ID no tiene la forma de un id de hoja de Google');
  if (!/^[A-Za-z0-9 _-]{1,60}$/.test(String(pestana || ''))) throw new Error('nombre de pestaña invalido');

  const token = await tokenDeAcceso();
  const cab = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const rango = encodeURIComponent(pestana);

  const limpiar = await fetch(`${SHEETS}/${sheetId}/values/${rango}:clear`, {
    method: 'POST', headers: cab, body: '{}',
  });
  if (!limpiar.ok) {
    const j = await limpiar.json().catch(() => null);
    const m = j?.error?.message || `HTTP ${limpiar.status}`;
    /* El error mas comun aqui no es tecnico: la hoja existe pero no esta
       compartida con la cuenta de servicio, o la pestaña se llama distinto. */
    throw new Error(`No se pudo limpiar la pestaña "${pestana}": ${m}. ` +
      `Revisar que la hoja este compartida como editor con ${process.env.GOOGLE_SA_EMAIL} ` +
      `y que la pestaña se llame exactamente "${pestana}".`);
  }

  const escribir = await fetch(
    `${SHEETS}/${sheetId}/values/${rango}!A1?valueInputOption=RAW`,
    { method: 'PUT', headers: cab, body: JSON.stringify({ values: valores }) }
  );
  if (!escribir.ok) {
    const j = await escribir.json().catch(() => null);
    throw new Error(`No se pudo escribir la hoja: ${j?.error?.message || `HTTP ${escribir.status}`}`);
  }

  const j = await escribir.json().catch(() => ({}));
  return { filas: valores.length - 1, celdas: j.updatedCells || null };
}

module.exports = { reemplazarPestana, tokenDeAcceso, _test: { idValido, b64url } };
