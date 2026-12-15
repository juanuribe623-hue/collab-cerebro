/**
 * Pruebas de dos protecciones traidas de Senzo el 4 de diciembre de 2026:
 *
 *  1. La firma del webhook. Meta firma cada llamada con el secreto de la app.
 *     Sin revisarla, cualquiera con la direccion podia inventar mensajes
 *     entrantes. Se activa en dos pasos (observar, despues rechazar) porque
 *     un secreto mal copiado en modo estricto dejaria mudo al asistente.
 *
 *  2. Releer el chat justo antes de enviar. Si una persona tomo la
 *     conversacion mientras el modelo pensaba, la respuesta se bota.
 *
 * La segunda parte levanta el servidor de verdad en un puerto libre y le
 * manda llamadas firmadas y sin firmar. No toca Meta ni la base: sin
 * WHATSAPP_COMPANY_ID el webhook responde y no procesa nada.
 *
 *   node probar-firma.js
 */
process.env.SUPABASE_URL         = process.env.SUPABASE_URL         || 'https://ejemplo.supabase.co';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'llave-de-mentira';

const crypto = require('crypto');
const { spawn } = require('child_process');
const { _test } = require('./routes/whatsapp');
const { firmaCoincide, modoFirma, revisarFirma, personaEntro } = _test;

let fallos = 0;
const ok = (c, msg) => { if (!c) { console.log('  FALLA  ' + msg); fallos++; } else console.log('  ok     ' + msg); };

const SECRETO = 'secreto-de-prueba-que-no-es-de-ninguna-app';
const firmar = (cuerpo, secreto = SECRETO) =>
  'sha256=' + crypto.createHmac('sha256', secreto).update(cuerpo).digest('hex');

(async () => {
  console.log('\nLa firma, sola');

  const cuerpo = Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: {} }] }] }));
  ok(firmaCoincide(SECRETO, cuerpo, firmar(cuerpo)) === true, 'una llamada bien firmada coincide');
  ok(firmaCoincide(SECRETO, cuerpo, firmar(cuerpo, 'otro-secreto')) === false, 'firmada con otro secreto no coincide');
  ok(firmaCoincide(SECRETO, cuerpo, '') === false, 'sin cabecera no coincide');
  ok(firmaCoincide(SECRETO, cuerpo, undefined) === false, 'con la cabecera ausente tampoco, y no revienta');
  ok(firmaCoincide(SECRETO, cuerpo, 'sha256=abc') === false, 'una firma de otro largo no coincide ni revienta la comparacion');
  ok(firmaCoincide(SECRETO, Buffer.from(cuerpo.toString() + ' '), firmar(cuerpo)) === false,
     'un solo espacio de mas en el cuerpo y ya no coincide');
  ok(firmaCoincide(SECRETO, cuerpo, firmar(cuerpo).replace('sha256=', 'sha1=')) === false,
     'tiene que ser sha256, no otro algoritmo');
  ok(firmaCoincide('', cuerpo, firmar(cuerpo, '')) === false,
     'sin secreto configurado nada coincide: un secreto vacio no puede validar');
  ok(firmaCoincide(SECRETO, undefined, firmar(Buffer.alloc(0))) === true, 'sin cuerpo se firma el vacio, no revienta');

  console.log('\nLos tres estados, y que el orden de activacion sea seguro');

  ok(modoFirma({}) === 'sin secreto', 'sin secreto: no se valida');
  ok(modoFirma({ WHATSAPP_APP_SECRET: 'x' }) === 'observacion', 'con secreto: observa');
  ok(modoFirma({ WHATSAPP_APP_SECRET: 'x', WHATSAPP_FIRMA_ESTRICTA: '1' }) === 'estricta', 'con los dos: estricta');
  ok(modoFirma({ WHATSAPP_FIRMA_ESTRICTA: '1' }) === 'sin secreto',
     'estricta sin secreto NO rechaza todo: sin secreto no hay contra que comparar');
  ok(modoFirma({ WHATSAPP_APP_SECRET: 'x', WHATSAPP_FIRMA_ESTRICTA: 'true' }) === 'observacion',
     'solo el valor exacto 1 prende el modo estricto');

  const silencio = console.error; console.error = () => {};   // estas llamadas escriben en el log a proposito
  const req = (firma) => ({ rawBody: cuerpo, headers: firma ? { 'x-hub-signature-256': firma } : {} });
  const obs = { WHATSAPP_APP_SECRET: SECRETO };
  const est = { WHATSAPP_APP_SECRET: SECRETO, WHATSAPP_FIRMA_ESTRICTA: '1' };
  ok(revisarFirma(req(null), {}) === true, 'sin secreto todo pasa, como antes');
  ok(revisarFirma(req(firmar(cuerpo)), obs) === true, 'en observacion lo bien firmado pasa');
  ok(revisarFirma(req('sha256=falsa'), obs) === true, 'en observacion lo mal firmado TAMBIEN pasa: solo se registra');
  ok(revisarFirma(req(firmar(cuerpo)), est) === true, 'en estricta lo bien firmado pasa');
  ok(revisarFirma(req('sha256=falsa'), est) === false, 'en estricta lo mal firmado se rechaza');
  ok(revisarFirma(req(null), est) === false, 'en estricta lo que llega sin firma se rechaza');
  console.error = silencio;

  console.log('\nReleer el chat antes de enviar');

  const ahora = new Date('2026-12-04T15:00:00-05:00');
  ok(personaEntro({ tomado: true }, ahora) === true, 'si alguien prendio "Atender yo", el asistente no envia');
  ok(personaEntro({ tomado: false, silencio_hasta: '2026-12-04T15:30:00-05:00' }, ahora) === true,
     'si una persona acaba de escribir (silencio vigente), tampoco');
  ok(personaEntro({ tomado: false, silencio_hasta: '2026-12-04T14:00:00-05:00' }, ahora) === false,
     'un silencio que ya vencio no frena nada');
  ok(personaEntro({ tomado: false, silencio_hasta: null }, ahora) === false, 'chat libre: el asistente envia');
  ok(personaEntro({ tomado: false, escalado_hasta: '2026-12-04T16:00:00-05:00' }, ahora) === false,
     'la escalacion la pone el asistente, no cuenta como que entro una persona');
  ok(personaEntro(null, ahora) === false, 'si el chat no se pudo leer no se frena la respuesta');

  console.log('\nEl servidor de verdad, con llamadas firmadas y sin firmar');

  async function conServidor(env, fn) {
    const puerto = 4700 + Math.floor(Math.random() * 200);
    const limpio = { ...process.env };
    delete limpio.WHATSAPP_APP_SECRET; delete limpio.WHATSAPP_FIRMA_ESTRICTA;
    delete limpio.WHATSAPP_COMPANY_ID; delete limpio.META_ADS_TOKEN;
    const hijo = spawn(process.execPath, ['server.js'], {
      cwd: __dirname, env: { ...limpio, ...env, PORT: String(puerto) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let salida = '';
    hijo.stdout.on('data', d => { salida += d; });
    hijo.stderr.on('data', d => { salida += d; });
    try {
      for (let i = 0; i < 60 && !salida.includes('corriendo'); i++) await new Promise(r => setTimeout(r, 100));
      await new Promise(r => setTimeout(r, 150));
      const llamar = (cuerpoTxt, firma) => fetch(`http://127.0.0.1:${puerto}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(firma ? { 'X-Hub-Signature-256': firma } : {}) },
        body: cuerpoTxt,
      }).then(r => r.status);
      await fn(llamar, () => salida);
    } finally { hijo.kill(); }
  }

  /* Con espacios y tildes a proposito: si el servidor firmara el JSON vuelto a
     armar en vez de los bytes que llegaron, esta firma no coincidiria. */
  const real = '{ "entry": [ { "changes": [ { "value": { "nota": "señal con tilde" } } ] } ] }';

  await conServidor({}, async (llamar, log) => {
    ok(await llamar(real, null) === 200, 'sin secreto: el webhook responde 200 como siempre');
    ok(log().includes('SIN VALIDAR'), 'y el arranque avisa que la firma no se esta validando');
  });

  await conServidor({ WHATSAPP_APP_SECRET: SECRETO }, async (llamar, log) => {
    ok(await llamar(real, firmar(Buffer.from(real))) === 200, 'observacion: lo bien firmado entra');
    ok(await llamar(real, 'sha256=inventada') === 200, 'observacion: lo mal firmado tambien entra, no se pierde ningun mensaje');
    await new Promise(r => setTimeout(r, 200));
    ok(log().includes('la firma de Meta coincide'), 'el log dice cuando la firma coincide: es la señal para el paso 2');
    ok(log().includes('NO coincide'), 'y deja registrada la que no coincidio');
    ok(log().includes('en observacion'), 'el arranque dice que esta en observacion');
  });

  await conServidor({ WHATSAPP_APP_SECRET: SECRETO, WHATSAPP_FIRMA_ESTRICTA: '1' }, async (llamar, log) => {
    ok(await llamar(real, firmar(Buffer.from(real))) === 200,
       'estricta: una llamada firmada sobre los bytes exactos entra (el servidor guarda el cuerpo crudo)');
    ok(await llamar(real, 'sha256=inventada') === 401, 'estricta: una firma inventada se rechaza con 401');
    ok(await llamar(real, null) === 401, 'estricta: sin firma se rechaza');
    ok(await llamar(real, firmar(Buffer.from(real), 'otro-secreto')) === 401, 'estricta: firmada con otro secreto se rechaza');
    ok(log().includes('ESTRICTA'), 'el arranque dice que esta en modo estricto');
  });

  console.log(fallos ? `\n${fallos} FALLAS\n` : '\nTodo pasa.\n');
  process.exit(fallos ? 1 : 0);
})();
