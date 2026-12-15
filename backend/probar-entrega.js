/**
 * Pruebas de las mejoras traidas de Senzo el 15 de diciembre de 2026:
 *
 *  1. Estado de entrega de cada mensaje (enviado, entregado, leido, no entregado).
 *  2. Contactos que escriben sin mostrar su celular.
 *  3. Dos mensajes seguidos del cliente: una sola respuesta, con todo.
 *  4. Cuando el asistente no logra contestar: queda escrito, avisa y reintenta.
 *  5. La ventana de 24 horas y el mensaje aprobado para volver a abrirla.
 *  6. Excel, Word y PowerPoint como adjuntos.
 *  7. Que todo siga funcionando si la base todavia no tiene las columnas nuevas.
 *
 * No toca Meta, ni el modelo, ni la base: los tres se reemplazan aqui por
 * dobles que guardan lo que se les pide. Asi se prueba el camino entero de un
 * mensaje, desde que llega al webhook hasta lo que le sale al cliente.
 *
 *   node probar-entrega.js
 */
process.env.SUPABASE_URL         = 'https://ejemplo.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'llave-de-mentira';
process.env.WHATSAPP_TOKEN       = 'token-de-mentira';
process.env.WHATSAPP_PHONE_ID    = '100200300';
process.env.CLAUDE_API_KEY       = 'llave-de-mentira';
process.env.WHATSAPP_REINTENTO_MS = '60';
delete process.env.WHATSAPP_TPL_SALUDO;

const path = require('path');
const EMPRESA = '11111111-1111-1111-1111-111111111111';

/* ------------------------------------------------------------------ */
/* Base de mentira                                                     */
/* ------------------------------------------------------------------ */
const BASE = { wa_config: [], wa_chats: [], wa_mensajes: [], wa_origenes: [], wa_anuncios: [] };
let sinTablaAnuncios = false;
let faltanColumnas = false;
const NUEVAS = { wa_mensajes: ['wamid', 'estado', 'falla_codigo', 'falla_motivo', 'plantilla'], wa_chats: ['wa_user_id'] };
let reloj = Date.parse('2026-12-15T15:00:00Z'), sec = 0;
const ahoraIso = () => new Date(reloj + (++sec)).toISOString();
const uuid = () => { const n = String(++sec).padStart(12, '0'); return `00000000-0000-4000-8000-${n}`; };
const faltaAlguna = (tabla, llaves) => faltanColumnas && llaves.some(k => (NUEVAS[tabla] || []).includes(k));

function consulta(tabla) {
  const q = { filtros: [], orden: null, tope: null, accion: 'select', fila: null, cambio: null };
  const filas = () => BASE[tabla].filter(f => q.filtros.every(fn => fn(f)));
  const correr = () => {
    if (tabla === 'wa_anuncios' && sinTablaAnuncios) return { data: null, error: { message: 'relation "wa_anuncios" does not exist' } };
    const cols = q.filtros.map(f => f.col).filter(Boolean);
    if (faltaAlguna(tabla, cols)) return { data: null, error: { message: `column ${tabla}.${cols[0]} does not exist` } };
    if (q.accion === 'insert') {
      if (faltaAlguna(tabla, Object.keys(q.fila))) return { data: null, error: { message: `Could not find the 'wamid' column of '${tabla}'` } };
      const f = { id: uuid(), ...q.fila };
      if (tabla === 'wa_mensajes' || tabla === 'wa_origenes') f.ts = f.ts || ahoraIso();
      if (tabla === 'wa_chats') Object.assign(f, { tomado: false, no_leido: false, silencio_hasta: null, escalado_hasta: null, ...q.fila, id: f.id });
      BASE[tabla].push(f);
      return { data: [f], error: null };
    }
    if (q.accion === 'update') {
      if (faltaAlguna(tabla, Object.keys(q.cambio))) return { data: null, error: { message: 'column does not exist' } };
      filas().forEach(f => Object.assign(f, q.cambio));
      return { data: null, error: null };
    }
    let r = filas().map(f => ({ ...f }));
    if (q.orden) r.sort((a, b) => (a[q.orden.col] < b[q.orden.col] ? -1 : a[q.orden.col] > b[q.orden.col] ? 1 : 0) * (q.orden.asc ? 1 : -1));
    if (q.tope != null) r = r.slice(0, q.tope);
    return { data: r, error: null };
  };
  const uno = () => { const r = correr(); return r.error ? r : { data: (r.data && r.data[0]) || null, error: null }; };
  const api = {
    select: () => api,
    insert: fila => { q.accion = 'insert'; q.fila = fila; return api; },
    update: cambio => { q.accion = 'update'; q.cambio = cambio; return api; },
    upsert: fila => { q.accion = 'insert'; q.fila = fila; return api; },
    eq: (col, v) => { const fn = f => f[col] === v; fn.col = col; q.filtros.push(fn); return api; },
    in: (col, vs) => { const fn = f => vs.includes(f[col]); fn.col = col; q.filtros.push(fn); return api; },
    not: () => { q.filtros.push(() => false); return api; },
    order: (col, o) => { q.orden = { col, asc: !o || o.ascending !== false }; return api; },
    limit: n => { q.tope = n; return api; },
    maybeSingle: async () => uno(),
    single: async () => uno(),
    then: (ok, mal) => Promise.resolve(correr()).then(ok, mal),
  };
  return api;
}
const supabaseFalso = { from: consulta, storage: { from: () => ({}) } };

/* Los modulos reales se reemplazan ANTES de cargar el de WhatsApp. */
const poner = (ruta, exportado) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports: exportado, children: [], paths: [] };
};
poner(path.join(__dirname, 'routes/_supabase.js'), supabaseFalso);
const AVISOS = [];
poner(path.join(__dirname, 'routes/_push.js'), {
  avisar: async (_c, a) => { AVISOS.push(a); }, llavePublica: async () => null,
  suscribir: async () => true, desuscribir: async () => {}, destinoSeguro: () => true,
});

/* ------------------------------------------------------------------ */
/* Meta y el modelo, de mentira                                        */
/* ------------------------------------------------------------------ */
const ENVIOS = [];      /* lo que se le mando a Meta */
const MODELO = [];      /* lo que se le pregunto al modelo */
let modelo = { demora: 0, falla: null, texto: null };
let meta   = { demora: 0, falla: null };
const dormir = ms => new Promise(r => setTimeout(r, ms));
const respuesta = (status, cuerpo) => ({
  ok: status < 400, status,
  json: async () => cuerpo, text: async () => (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)),
});
global.fetch = async (url, opts) => {
  const cuerpo = opts && opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
  if (String(url).includes('api.anthropic.com')) {
    const n = MODELO.push(cuerpo);
    if (modelo.demora) await dormir(modelo.demora);
    if (modelo.falla) return respuesta(400, modelo.falla);
    const ult = cuerpo.messages[cuerpo.messages.length - 1].content;
    return respuesta(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: modelo.texto || `Respuesta ${n} a: ${ult}` }] });
  }
  if (String(url).includes('graph.facebook.com')) {
    if (meta.demora) await dormir(meta.demora);
    if (meta.falla) return respuesta(400, meta.falla);
    const n = ENVIOS.push(cuerpo);
    return respuesta(200, { messages: [{ id: 'wamid.SALE' + n }] });
  }
  throw new Error('llamada a la red que la prueba no esperaba: ' + url);
};

const wa = require('./routes/whatsapp');
const media = require('./routes/_media');
const T = wa._test;

let fallos = 0;
const ok = (c, msg) => { if (!c) { console.log('  FALLA  ' + msg); fallos++; } else console.log('  ok     ' + msg); };
const callar = fn => async (...a) => {   /* las pruebas provocan errores a proposito: que no ensucien la salida */
  const g = { log: console.log, warn: console.warn, error: console.error };
  console.warn = console.error = () => {}; console.log = (...x) => { if (/^\s+(ok|FALLA)/.test(String(x[0]))) g.log(...x); };
  try { return await fn(...a); } finally { Object.assign(console, g); }
};

function limpiar() {
  BASE.wa_chats.length = BASE.wa_mensajes.length = BASE.wa_origenes.length = BASE.wa_anuncios.length = 0;
  sinTablaAnuncios = false; T.olvidarAnuncios();
  BASE.wa_config.length = 0;
  BASE.wa_config.push({ company_id: EMPRESA, activo: true, nombre_bot: 'Pris', nombre_humano: 'Gabi',
                        horario: { modo: 'siempre' }, silencio_min: 45, escalamiento_min: 90, catalogo: null });
  ENVIOS.length = MODELO.length = AVISOS.length = 0;
  modelo = { demora: 0, falla: null, texto: null }; meta = { demora: 0, falla: null };
  faltanColumnas = false;
  T.pensando.clear(); for (const f of T.fallos.values()) clearTimeout(f.timer); T.fallos.clear();
}
let nMsg = 0;
const entrante = (texto, extra = {}) => ({ id: 'wamid.ENTRA' + (++nMsg), from: '573001112233', type: 'text', text: { body: texto }, ...extra });
const valor = (nombre = 'Yolanda Pira', extra = {}) => ({ contacts: [{ profile: { name: nombre }, ...extra }] });
const atender = callar((msg, v) => T.atenderMensaje(EMPRESA, v || valor(), msg));
const mensajes = de => BASE.wa_mensajes.filter(m => !de || m.de === de);

(async () => {
  /* ---------------------------------------------------------------- */
  console.log('\nLogica pura');

  ok(T.llaveChat('+57 300 111 2233') === '573001112233', 'un celular se guarda en digitos');
  ok(T.llaveChat('CO.1660748169182590') === 'CO.1660748169182590', 'un identificador sin numero se guarda tal cual');
  ok(media.esBSUID('CO.1660748169182590') && !media.esBSUID('573001112233') && !media.esBSUID('') && !media.esBSUID('co.123'),
     'se distingue un identificador de un celular');
  ok(JSON.stringify(media.destinoWA('573001112233')) === '{"to":"573001112233"}', 'a un celular se le escribe con "to"');
  ok(media.destinoWA('CO.166074').recipient === 'CO.166074' && !('to' in media.destinoWA('CO.166074')),
     'a un contacto sin numero se le escribe con "recipient"');

  ok(T.cambioDeEstado('sent', { status: 'delivered' }).estado === 'delivered', 'enviado pasa a entregado');
  ok(T.cambioDeEstado('delivered', { status: 'read' }).estado === 'read', 'entregado pasa a leido');
  ok(T.cambioDeEstado('read', { status: 'delivered' }) === null, 'un "entregado" que llega tarde no devuelve un "leido"');
  ok(T.cambioDeEstado('delivered', { status: 'failed', errors: [{ code: 131026 }] }) === null, 'una falla no pisa algo que ya se entrego');
  const f = T.cambioDeEstado('sent', { status: 'failed', errors: [{ code: 131026 }] });
  ok(f.estado === 'failed' && f.falla_codigo === 131026 && /no tiene WhatsApp/.test(f.falla_motivo), 'la falla trae el motivo en español');
  ok(/código 999/.test(T.cambioDeEstado('sent', { status: 'failed', errors: [{ code: 999 }] }).falla_motivo), 'un codigo desconocido se muestra con su numero');
  ok(T.cambioDeEstado('failed', { status: 'delivered' }) === null, 'despues de una falla no se marca entregado');
  ok(T.cambioDeEstado('sent', { status: 'cualquiera' }) === null, 'un estado que no existe se ignora');

  ok(T.contenidoDe({ type: 'interactive', interactive: { button_reply: { title: 'Ver vestidos' } } }).texto === 'Ver vestidos', 'tocar un boton cuenta como texto');
  ok(T.contenidoDe({ type: 'button', button: { text: 'Sí, cuéntame' } }).texto === 'Sí, cuéntame', 'responder un mensaje aprobado con su boton cuenta como texto');
  ok(T.contenidoDe({ type: 'sticker', sticker: {} }) === null && T.contenidoDe({ type: 'text' }) === null, 'lo que no se maneja se ignora sin reventar');
  ok(T.remitenteDe({ contacts: [{ user_id: 'CO.555666', profile: { username: 'yola' } }] }, {}).bsuid === 'CO.555666', 'el identificador se lee del contacto');
  ok(T.remitenteDe({}, { from_user_id: 'x<script>' }).bsuid === '', 'un identificador con forma rara se descarta');

  ok(T.causaDeFallo('Claude 400: Your credit balance is too low') === 'saldo', 'se reconoce cuando se acabo el saldo');
  ok(T.causaDeFallo('envío: No se pudo enviar') === 'envio' && T.causaDeFallo('fetch failed') === 'tecnica', 'se distingue falla de envio de falla tecnica');
  ok(T.esAvisoDeFallo({ tipo: 'nota', texto: T.textoDeFallo({ nombre_bot: 'Pris' }, 'saldo') }), 'el aviso de falla se reconoce');
  ok(!T.esAvisoDeFallo({ tipo: 'nota', texto: '[El asistente pasó esta conversación a una persona.]' }), 'la nota de escalamiento no se confunde con una falla');
  const orden = T.conLoPendienteAlFinal([{ de: 'cliente', ts: '1' }, { de: 'cliente', ts: '3' }, { de: 'bot', ts: '4' }], '1');
  ok(orden.map(m => m.ts).join('') === '143', 'lo que el cliente escribio mientras salia la respuesta se lee despues de ella');
  ok(T.conLoPendienteAlFinal([{ de: 'cliente', ts: '1' }, { de: 'bot', ts: '2' }], null).length === 2, 'y sin nada pendiente el historial no se toca');
  ok(!/—|–/.test(['saldo', 'envio', 'tecnica'].map(c => T.textoDeFallo({ nombre_bot: 'Pris' }, c)).join('')), 'los avisos no llevan guion largo');

  const H = 3600000, ya = Date.parse('2026-12-15T15:00:00Z');
  ok(T.ventanaAbierta([{ de: 'cliente', ts: new Date(ya - 23 * H).toISOString() }], ya) === true, 'a las 23 horas todavia se puede escribir');
  ok(T.ventanaAbierta([{ de: 'cliente', ts: new Date(ya - 25 * H).toISOString() }, { de: 'humano', ts: new Date(ya - H).toISOString() }], ya) === false,
     'a las 25 horas ya no, aunque una persona haya escrito despues');
  ok(T.ventanaAbierta([{ de: 'bot', ts: new Date(ya).toISOString() }], ya) === false, 'si el cliente nunca escribio no hay ventana');

  ok(T.aperturaDe({}) === null, 'sin la variable no hay mensaje aprobado');
  ok(T.aperturaDe({ WHATSAPP_TPL_SALUDO: 'saludo; drop' }) === null, 'un nombre con caracteres raros no se acepta');
  const ap = T.aperturaDe({ WHATSAPP_TPL_SALUDO: 'saludo_casa_precis', WHATSAPP_TPL_SALUDO_TEXTO: 'Hola {{1}}, te escribe Gabi.' });
  ok(ap && T.textoDeApertura(ap, 'Yolanda') === 'Hola Yolanda, te escribe Gabi.', 'la bandeja muestra el texto con el nombre puesto');
  ok(T.nombreSaludo({ nombre: 'YOLANDA PIRA' }) === 'Yolanda' && T.nombreSaludo({ nombre: '🌸✨' }) === 'de nuevo' && T.nombreSaludo({}) === 'de nuevo',
     'el saludo usa el primer nombre, o "de nuevo" si no hay uno de verdad');
  const hilo = [{ de: 'cliente', ts: new Date(ya - 80 * H).toISOString() },
                { de: 'humano', plantilla: 'saludo_casa_precis', estado: 'delivered', ts: new Date(ya - 30 * H).toISOString() }];
  ok(T.aperturaBloqueada(T.aperturaEnviada(hilo, 'saludo_casa_precis'), ya) === true, 'el saludo no se repite antes de 7 dias');
  ok(T.aperturaBloqueada(T.aperturaEnviada(hilo, 'saludo_casa_precis'), ya + 8 * 24 * H) === false, 'a los 7 dias se puede repetir');
  hilo[1].estado = 'failed';
  ok(T.aperturaBloqueada(T.aperturaEnviada(hilo, 'saludo_casa_precis'), ya) === false, 'si Meta aviso que no lo entrego, se puede repetir ya');
  hilo.push({ de: 'cliente', ts: new Date(ya - H).toISOString() });
  ok(T.aperturaEnviada(hilo, 'saludo_casa_precis') === null, 'cuando la persona contesta, el saludo anterior ya no cuenta');

  ok(media.mimeArchivo('', 'Lista de precios.XLSX').includes('spreadsheetml'), 'un Excel sin tipo se reconoce por la extension');
  ok(media.mimeArchivo('application/octet-stream', 'propuesta.docx').includes('wordprocessingml'), 'un Word que llega como "octet-stream" tambien');
  ok(media.mimeArchivo('image/jpeg', 'foto.jpg') === 'image/jpeg' && media.mimeArchivo('application/pdf', 'x') === 'application/pdf', 'fotos y PDF siguen igual');
  ok(media.mimeArchivo('application/zip', 'cosas.zip') === '' && media.mimeArchivo('', 'virus.exe') === '', 'lo que WhatsApp no recibe se rechaza');

  /* ---------------------------------------------------------------- */
  console.log('\nUn mensaje normal, de punta a punta');
  limpiar();
  await atender(entrante('Hola, vi lo que llegó esta semana', { referral: { source_type: 'ad', source_id: '120252088543080615', headline: 'Calle 79' } }));
  ok(BASE.wa_chats.length === 1 && BASE.wa_chats[0].telefono === '573001112233' && BASE.wa_chats[0].nombre === 'Yolanda Pira', 'se crea la conversacion con su nombre');
  ok(BASE.wa_chats[0].origen_tipo === 'ad', 'queda marcada como llegada por un anuncio');
  ok(mensajes('cliente').length === 1 && mensajes('cliente')[0].wamid && !mensajes('cliente')[0].estado, 'el mensaje del cliente guarda su identificador, sin estado de entrega');
  ok(mensajes('bot').length === 1 && mensajes('bot')[0].wamid === 'wamid.SALE1' && mensajes('bot')[0].estado === 'sent', 'la respuesta queda como "enviado" con su identificador');
  ok(ENVIOS.length === 1 && ENVIOS[0].to === '573001112233', 'le sale un solo mensaje, a su celular');
  ok(/inteligencia artificial/i.test(ENVIOS[0].text.body), 'el primer mensaje lleva el aviso legal');
  ok(AVISOS.length === 0, 'si el asistente contesto, no se molesta a nadie con un aviso');

  console.log('\nEstado de entrega');
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.SALE1', status: 'delivered' }]);
  ok(mensajes('bot')[0].estado === 'delivered', 'llega el aviso y queda "entregado"');
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.SALE1', status: 'read' }, { id: 'wamid.SALE1', status: 'sent' }]);
  ok(mensajes('bot')[0].estado === 'read', 'queda "leido" y un "enviado" atrasado no lo devuelve');
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.NO-EXISTE', status: 'read' }, null, { status: 'read' }, { id: 12, status: 'read' }]);
  ok(true, 'avisos de mensajes que no son nuestros, o mal formados, no revientan');
  await callar(T.anotarEstados)('22222222-2222-2222-2222-222222222222', [{ id: 'wamid.SALE1', status: 'failed' }]);
  ok(mensajes('bot')[0].estado === 'read', 'un aviso de otra empresa no toca este mensaje');

  BASE.wa_mensajes.push({ id: uuid(), chat_id: BASE.wa_chats[0].id, company_id: EMPRESA, de: 'humano', tipo: 'text', texto: 'Hola, soy Gabi', wamid: 'wamid.GABI', estado: 'sent', ts: ahoraIso() });
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.GABI', status: 'failed', errors: [{ code: 131047 }] }]);
  const gabi = BASE.wa_mensajes.find(m => m.wamid === 'wamid.GABI');
  ok(gabi.estado === 'failed' && /24 horas/.test(gabi.falla_motivo), 'un mensaje de Gabi que no llega queda marcado con el motivo');
  ok(AVISOS.length === 1 && /no le llegó/.test(AVISOS[0].titulo) && AVISOS[0].url.includes(BASE.wa_chats[0].id), 'y a ella le llega el aviso, directo a esa conversacion');

  console.log('\nMeta repite un mensaje');
  limpiar();
  const repetido = entrante('¿Tienen vestidos?');
  await atender(repetido); await atender(repetido);
  ok(mensajes('cliente').length === 1 && ENVIOS.length === 1, 'el mensaje repetido no se guarda ni se contesta dos veces');

  /* ---------------------------------------------------------------- */
  console.log('\nContacto que escribe sin mostrar su celular');
  limpiar();
  await atender({ id: 'wamid.SINNUM1', type: 'text', text: { body: 'Hola' }, from_user_id: 'CO.1660748169182590' }, valor('Eliana'));
  ok(BASE.wa_chats.length === 1 && BASE.wa_chats[0].telefono === 'CO.1660748169182590', 'la conversacion se guarda con su identificador');
  ok(ENVIOS.length === 1 && ENVIOS[0].recipient === 'CO.1660748169182590' && ENVIOS[0].recipient_type === 'individual' && !('to' in ENVIOS[0]),
     'el asistente le contesta a su identificador, no a un celular vacio');

  limpiar();
  await atender(entrante('Hola'), valor('Yolanda', { user_id: 'CO.777888999' }));
  ok(BASE.wa_chats[0].wa_user_id === 'CO.777888999', 'si mostro el celular, tambien se guarda su identificador');
  await atender({ id: 'wamid.SINNUM2', type: 'text', text: { body: 'Soy yo otra vez' }, from_user_id: 'CO.777888999' }, valor('Yolanda'));
  ok(BASE.wa_chats.length === 1 && mensajes('cliente').length === 2, 'y cuando despues escribe sin mostrarlo, sigue en la misma conversacion');
  ok(ENVIOS[1].to === '573001112233', 'y se le responde al celular que ya conociamos');

  limpiar();
  await atender({ id: 'wamid.NADIE', type: 'text', text: { body: 'Hola' } }, {});
  ok(BASE.wa_chats.length === 0 && ENVIOS.length === 0, 'un mensaje sin remitente se ignora: no crea una conversacion vacia');

  /* ---------------------------------------------------------------- */
  console.log('\nDos mensajes seguidos del cliente');
  limpiar(); modelo.demora = 120;
  const p1 = atender(entrante('Hola, vi lo que llegó a la Calle 79'));
  await dormir(40);
  const p2 = atender(entrante('¿Tienen el vestido rojo en talla M?'));
  await Promise.all([p1, p2]);
  ok(ENVIOS.length === 1, 'al cliente le llega UNA sola respuesta, no dos');
  ok(MODELO.length === 2 && MODELO[1].messages.filter(m => m.role === 'user').length === 2, 'la respuesta se penso de nuevo con los dos mensajes');
  ok(/vestido rojo/.test(ENVIOS[0].text.body), 'y contesta lo ultimo que pregunto');
  ok((ENVIOS[0].text.body.match(/inteligencia artificial/gi) || []).length === 1, 'el aviso legal va una sola vez');
  ok(AVISOS.length === 0 && T.pensando.size === 0, 'no se manda aviso por el mensaje que quedo en cola, y el turno se libera');

  limpiar(); modelo.demora = 30; meta.demora = 120;
  const q1 = atender(entrante('Hola'));
  await dormir(80);                       /* el modelo ya respondio; el envio a Meta va en camino */
  const q2 = atender(entrante('¿Dónde quedan?'));
  await Promise.all([q1, q2]);
  ok(ENVIOS.length === 2 && /Dónde quedan/.test(ENVIOS[1].text.body), 'si el segundo llega cuando la respuesta ya iba saliendo, se contesta enseguida');
  ok(MODELO.length === 2 && MODELO[1].messages.map(m => m.role).join(',') === 'user,assistant,user',
     'y el modelo lee la conversacion en el orden en que de verdad paso');
  ok((ENVIOS.map(e => e.text.body).join(' ').match(/inteligencia artificial/gi) || []).length === 1, 'y el aviso legal no se repite en la segunda');

  limpiar(); modelo.demora = 60;
  const r1 = atender(entrante('uno')); await dormir(15);
  const r2 = atender(entrante('dos')); await dormir(70);
  const r3 = atender(entrante('tres')); await dormir(70);
  const r4 = atender(entrante('cuatro'));
  await Promise.all([r1, r2, r3, r4]);
  ok(ENVIOS.length >= 1 && ENVIOS.length <= 3 && T.pensando.size === 0, 'alguien que escribe sin parar igual recibe respuesta: no se queda pensando para siempre');
  const ultimoModelo = MODELO[MODELO.length - 1].messages;
  ok(/cuatro/.test(ultimoModelo[ultimoModelo.length - 1].content), 'y lo ultimo que se le contesta incluye su ultimo mensaje');

  /* ---------------------------------------------------------------- */
  console.log('\nUna persona entra mientras el asistente piensa');
  limpiar(); modelo.demora = 80;
  const s1 = atender(entrante('Hola'));
  await dormir(30); BASE.wa_chats[0].tomado = true;
  await s1;
  ok(ENVIOS.length === 0 && mensajes('bot').length === 0, 'la respuesta se bota y no le escribe encima a la persona');
  ok(T.fallos.size === 0, 'y eso no cuenta como una falla');

  /* ---------------------------------------------------------------- */
  console.log('\nEl asistente no logra contestar');
  limpiar(); modelo.falla = { error: { message: 'Your credit balance is too low to access the API' } };
  await atender(entrante('Hola, ¿están abiertos?'));
  const notas = () => BASE.wa_mensajes.filter(m => m.tipo === 'nota');
  ok(ENVIOS.length === 0 && notas().length === 1 && /Pris no pudo responder: se acabó el saldo/.test(notas()[0].texto), 'queda escrito en la conversacion, con el motivo');
  ok(BASE.wa_chats[0].no_leido === true, 'la conversacion queda sin leer');
  ok(AVISOS.length === 1 && /Pris no pudo responder · Yolanda Pira/.test(AVISOS[0].titulo) && /saldo/.test(AVISOS[0].cuerpo), 'el aviso al celular dice que fallo y por que');
  await dormir(150);                       /* dos reintentos, que tambien fallan */
  ok(MODELO.length >= 2, 'lo vuelve a intentar solo');
  ok(notas().length === 1 && AVISOS.length === 1, 'sin llenar la conversacion de notas ni el celular de avisos');
  modelo.falla = null;
  await dormir(150);
  ok(ENVIOS.length === 1 && /están abiertos/.test(ENVIOS[0].text.body), 'cuando el servicio vuelve, le contesta al cliente sin que nadie haga nada');
  ok(T.fallos.size === 0, 'y deja de reintentar');
  const antes = MODELO.length; await dormir(150);
  ok(MODELO.length === antes && ENVIOS.length === 1, 'no le vuelve a escribir despues');

  limpiar(); modelo.falla = 'fetch failed';
  await atender(entrante('Hola'));
  BASE.wa_mensajes.push({ id: uuid(), chat_id: BASE.wa_chats[0].id, company_id: EMPRESA, de: 'humano', tipo: 'text', texto: 'Hola, soy Gabi', ts: ahoraIso() });
  modelo.falla = null; const m0 = MODELO.length;
  await dormir(150);
  ok(MODELO.length === m0 && ENVIOS.length === 0 && T.fallos.size === 0, 'si Gabi ya le contesto, el asistente no reintenta ni le escribe encima');

  limpiar(); meta.falla = { error: { code: 131000, message: 'Something went wrong' } };
  await atender(entrante('Hola'));
  ok(notas().length === 1 && /WhatsApp no dejó enviar/.test(notas()[0].texto) && mensajes('bot').filter(m => m.tipo !== 'nota').length === 0,
     'si lo que falla es el envio, no queda anotado como si le hubiera llegado');
  for (const x of T.fallos.values()) clearTimeout(x.timer); T.fallos.clear();

  /* ---------------------------------------------------------------- */
  console.log('\nConversacion larga');
  limpiar();
  BASE.wa_chats.push({ id: uuid(), company_id: EMPRESA, telefono: '573001112233', nombre: 'Yolanda', tomado: false, no_leido: false, silencio_hasta: null, escalado_hasta: null });
  for (let i = 0; i < 70; i++) {
    BASE.wa_mensajes.push({ id: uuid(), chat_id: BASE.wa_chats[0].id, company_id: EMPRESA, de: i % 2 ? 'bot' : 'cliente', tipo: 'text', texto: 'viejo ' + i, ts: ahoraIso() });
  }
  await atender(entrante('¿Y la blusa azul?'));
  ok(ENVIOS.length === 1 && /blusa azul/.test(ENVIOS[0].text.body), 'con mas de 60 mensajes el asistente sigue viendo lo ultimo y contesta');

  /* ---------------------------------------------------------------- */
  console.log('\nLa base todavia sin las columnas nuevas');
  limpiar(); faltanColumnas = true;
  await atender(entrante('Hola'), valor('Yolanda', { user_id: 'CO.777888999' }));
  ok(mensajes('cliente').length === 1 && mensajes('bot').length === 1 && ENVIOS.length === 1, 'el mensaje entra y el asistente contesta igual');
  ok(!('wamid' in mensajes('bot')[0]), 'solo se deja de guardar el estado de entrega');
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.SALE1', status: 'delivered' }]);
  ok(true, 'los avisos de entrega no revientan');
  await atender({ id: 'wamid.SINNUM3', type: 'text', text: { body: 'Hola' }, from_user_id: 'CO.123456789' }, valor('Eliana'));
  ok(BASE.wa_chats.length === 2 && ENVIOS[1].recipient === 'CO.123456789', 'y un contacto sin numero se atiende igual');

  /* ---------------------------------------------------------------- */
  console.log('\nDe cual anuncio llego (15 de diciembre de 2026)');
  const G2 = '120252088543080615';
  const delAnuncio = (texto, extra = {}) => entrante(texto, { referral: {
    source_type: 'ad', source_id: G2, headline: 'Casa Precis Calle 79', body: 'Esto es lo que acaba de entrar a la Calle 79.',
    source_url: 'https://fb.me/abc123', media_type: 'video', thumbnail_url: 'https://scontent.xx.fbcdn.net/v/t1/mini.jpg', ...extra } });

  ok(T.enlaceDeMeta('https://fb.me/abc') && T.enlaceDeMeta('https://www.facebook.com/x/posts/1') && T.enlaceDeMeta('https://www.instagram.com/p/x/'), 'los enlaces de Meta se aceptan');
  ok(!T.enlaceDeMeta('https://evil.com/fb.me') && !T.enlaceDeMeta('http://fb.me/abc') && !T.enlaceDeMeta('javascript:alert(1)') &&
     !T.enlaceDeMeta('https://fb.me.evil.com/x') && !T.enlaceDeMeta('https://facebook.com@evil.com/x') && !T.enlaceDeMeta(''),
     'un enlace que no es de Meta, o que lo aparenta, no entra a la bandeja');
  ok(T.imagenDeMeta('https://scontent.xx.fbcdn.net/a.jpg') && !T.imagenDeMeta('https://evil.com/a.jpg'), 'con la imagen del anuncio pasa lo mismo');

  limpiar();
  BASE.wa_anuncios.push({ company_id: EMPRESA, anuncio_id: G2, tipo: 'ad', nombre: 'Lo que llegó esta semana (G2)', tienda: 'Calle 79',
                          muestra: 'vestido verde de Mawina, bolso tejido de Vesper' });
  await atender(delAnuncio('Hola'));
  const ficha = BASE.wa_anuncios[0];
  ok(BASE.wa_anuncios.length === 1 && ficha.url === 'https://fb.me/abc123' && /fbcdn/.test(ficha.miniatura) && ficha.tipo_media === 'video',
     'al llegar alguien por el anuncio, la ficha guarda el enlace y la imagen');
  ok(ficha.nombre === 'Lo que llegó esta semana (G2)' && /Mawina/.test(ficha.muestra) && /acaba de entrar/.test(ficha.cuerpo),
     'sin pisar el nombre ni lo que el equipo escribio que muestra');
  ok(/Calle 79/.test(MODELO[0].system) && /vestido verde de Mawina/.test(MODELO[0].system), 'el asistente sabe de que tienda es y que piezas muestra');
  await atender(entrante('¿Está disponible?'));
  ok(/DE DÓNDE VIENE/.test(MODELO[1].system) && /vestido verde de Mawina/.test(MODELO[1].system),
     'y lo sigue sabiendo en el segundo mensaje, que es cuando preguntan "¿esta disponible?"');
  ok(/cuál de esas piezas/.test(MODELO[1].system), 'con la instruccion de preguntar cual de esas piezas, en vez de adivinar');
  const vista = await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0]);
  ok(vista.nombre === 'Lo que llegó esta semana (G2)' && vista.tienda === 'Calle 79' && vista.url === 'https://fb.me/abc123' && /Mawina/.test(vista.muestra) && /acaba de entrar/.test(vista.cuerpo),
     'la bandeja recibe nombre, tienda, texto, enlace y piezas');

  limpiar();
  await atender(delAnuncio('Hola', { source_url: 'https://evil.com/phish', thumbnail_url: 'https://evil.com/x.jpg' }));
  ok(BASE.wa_anuncios.length === 1 && !BASE.wa_anuncios[0].url && !BASE.wa_anuncios[0].miniatura, 'un anuncio nuevo crea su ficha sola, y un enlace ajeno no se guarda');
  ok(/pantallazo/.test(MODELO[0].system), 'sin piezas escritas, el asistente pide que le digan cual o un pantallazo');

  limpiar(); sinTablaAnuncios = true;
  await atender(delAnuncio('Hola'));
  await atender(entrante('¿Está disponible?'));
  ok(ENVIOS.length === 2, 'sin la tabla nueva todo sigue funcionando');
  ok(/DE DÓNDE VIENE/.test(MODELO[1].system) && /acaba de entrar/.test(MODELO[1].system), 'y el asistente igual recuerda el anuncio en el segundo mensaje');
  const sinFicha = await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0]);
  ok(sinFicha && sinFicha.id === G2 && /acaba de entrar/.test(sinFicha.cuerpo) && !sinFicha.nombre, 'y la bandeja muestra el texto del anuncio aunque no tenga ficha');

  limpiar();
  await atender(delAnuncio('Hola'));
  BASE.wa_chats[0].origen_en = new Date(Date.now() - 9 * 24 * 3600000).toISOString();
  await atender(entrante('Hola otra vez'));
  ok(!/DE DÓNDE VIENE/.test(MODELO[1].system), 'pasada una semana ya no se le habla del anuncio');

  limpiar();
  await atender(entrante('Hola'));
  ok(!/DE DÓNDE VIENE/.test(MODELO[0].system) && (await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0])) === null, 'quien no llego por un anuncio no tiene nada de esto');

  console.log(fallos ? `\n${fallos} prueba(s) fallaron.\n` : '\nTodo en orden.\n');
  process.exit(fallos ? 1 : 0);
})().catch(e => { console.error('La prueba revento:', e); process.exit(1); });
