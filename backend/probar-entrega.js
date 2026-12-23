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
process.env.WHATSAPP_AGRUPAR_MS   = '0';   /* la espera para juntar mensajes se prueba aparte, abajo */
delete process.env.WHATSAPP_SEGUIMIENTO;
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
/* Una hora antes de ahora, no una fecha fija. Con la fecha fija (15 de
   diciembre de 2026) las pruebas del reintento pasaban ese dia y fallaban al
   siguiente: los mensajes quedaban por fuera de las 24 horas de WhatsApp y el
   asistente, con razon, ya no reintentaba. */
let reloj = Date.now() - 3600 * 1000, sec = 0;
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
    /* Para probar el camino de la busqueda: la primera vez pide buscar, y
       cuando ya le llego el resultado, contesta. */
    if (modelo.busca && typeof ult === 'string') {
      return respuesta(200, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_' + n, name: 'buscar_producto', input: modelo.busca }] });
    }
    return respuesta(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: modelo.texto || `Respuesta ${n} a: ${typeof ult === 'string' ? ult : 'la busqueda'}` }] });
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
/* El guion viaja en bloques (para el cache de Claude). Para las pruebas se lee
   como lo lee el modelo: todos los bloques pegados. */
const sysDe = cuerpo => T.textoDelSystem(cuerpo.system);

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

  BASE.wa_mensajes.push({ id: uuid(), chat_id: BASE.wa_chats[0].id, company_id: EMPRESA, de: 'humano', tipo: 'text', texto: 'Hola Ana, te escribimos de Casa Precis.', wamid: 'wamid.TANDA', plantilla: 'regalos_navidad_24_6pm', estado: 'sent', ts: ahoraIso() });
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.TANDA', status: 'failed', errors: [{ code: 131049 }] }]);
  const tanda = BASE.wa_mensajes.find(m => m.wamid === 'wamid.TANDA');
  ok(tanda.estado === 'failed' && /promocionales/.test(tanda.falla_motivo), 'un mensaje por tandas que Meta no entrega queda marcado con el motivo');
  ok(AVISOS.length === 1, 'pero no le manda un aviso al equipo por cada uno');
  process.env.WHATSAPP_TPL_SALUDO = 'saludo_casa_precis';
  BASE.wa_mensajes.push({ id: uuid(), chat_id: BASE.wa_chats[0].id, company_id: EMPRESA, de: 'humano', tipo: 'text', texto: 'Hola Ana, te escribe Gabi.', wamid: 'wamid.SALUDO', plantilla: 'saludo_casa_precis', estado: 'sent', ts: ahoraIso() });
  await callar(T.anotarEstados)(EMPRESA, [{ id: 'wamid.SALUDO', status: 'failed', errors: [{ code: 131026 }] }]);
  delete process.env.WHATSAPP_TPL_SALUDO;
  ok(AVISOS.length === 2, 'el saludo que una persona manda a un cliente si avisa cuando no llega');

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
  ok(/Calle 79/.test(sysDe(MODELO[0])) && /vestido verde de Mawina/.test(sysDe(MODELO[0])), 'el asistente sabe de que tienda es y que piezas muestra');
  await atender(entrante('¿Está disponible?'));
  ok(/DE DÓNDE VIENE/.test(sysDe(MODELO[1])) && /vestido verde de Mawina/.test(sysDe(MODELO[1])),
     'y lo sigue sabiendo en el segundo mensaje, que es cuando preguntan "¿esta disponible?"');
  ok(/cuál de esas piezas/.test(sysDe(MODELO[1])), 'con la instruccion de preguntar cual de esas piezas, en vez de adivinar');
  const vista = await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0]);
  ok(vista.nombre === 'Lo que llegó esta semana (G2)' && vista.tienda === 'Calle 79' && vista.url === 'https://fb.me/abc123' && /Mawina/.test(vista.muestra) && /acaba de entrar/.test(vista.cuerpo),
     'la bandeja recibe nombre, tienda, texto, enlace y piezas');

  limpiar();
  await atender(delAnuncio('Hola', { source_url: 'https://evil.com/phish', thumbnail_url: 'https://evil.com/x.jpg' }));
  ok(BASE.wa_anuncios.length === 1 && !BASE.wa_anuncios[0].url && !BASE.wa_anuncios[0].miniatura, 'un anuncio nuevo crea su ficha sola, y un enlace ajeno no se guarda');
  ok(/pantallazo/.test(sysDe(MODELO[0])), 'sin piezas escritas, el asistente pide que le digan cual o un pantallazo');

  limpiar(); sinTablaAnuncios = true;
  await atender(delAnuncio('Hola'));
  await atender(entrante('¿Está disponible?'));
  ok(ENVIOS.length === 2, 'sin la tabla nueva todo sigue funcionando');
  ok(/DE DÓNDE VIENE/.test(sysDe(MODELO[1])) && /acaba de entrar/.test(sysDe(MODELO[1])), 'y el asistente igual recuerda el anuncio en el segundo mensaje');
  const sinFicha = await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0]);
  ok(sinFicha && sinFicha.id === G2 && /acaba de entrar/.test(sinFicha.cuerpo) && !sinFicha.nombre, 'y la bandeja muestra el texto del anuncio aunque no tenga ficha');

  limpiar();
  await atender(delAnuncio('Hola'));
  BASE.wa_chats[0].origen_en = new Date(Date.now() - 9 * 24 * 3600000).toISOString();
  await atender(entrante('Hola otra vez'));
  ok(!/DE DÓNDE VIENE/.test(sysDe(MODELO[1])), 'pasada una semana ya no se le habla del anuncio');

  limpiar();
  await atender(entrante('Hola'));
  ok(!/DE DÓNDE VIENE/.test(sysDe(MODELO[0])) && (await T.anuncioDelChat(EMPRESA, BASE.wa_chats[0])) === null, 'quien no llego por un anuncio no tiene nada de esto');

  /* ---------------------------------------------------------------- */
  /* Primera revision de conversaciones de Casa Precis, 16 dic 2026.    */
  /* ---------------------------------------------------------------- */
  console.log('\nCaso 07: dos mensajes seguidos, una sola respuesta');
  limpiar(); process.env.WHATSAPP_AGRUPAR_MS = '120';
  ok(T.esperaParaAgrupar() === 120, 'la espera para juntar mensajes se puede configurar');
  const g1 = atender(entrante('Hola, vi los tres looks de la tienda de Cartagena y quiero preguntar por uno.'));
  await dormir(50);
  const g2 = atender(entrante('Increíbles'));
  await Promise.all([g1, g2]);
  ok(MODELO.length === 1 && ENVIOS.length === 1, 'la clienta que escribe "vi los tres looks" y luego "Increíbles" recibe una sola respuesta');
  const vistoPorElModelo = MODELO[0].messages.map(m => m.content).join(' | ');
  ok(/tres looks/.test(vistoPorElModelo) && /Increíbles/.test(vistoPorElModelo), 'y esa respuesta se pensó con los dos mensajes');

  limpiar();
  const h1 = atender(entrante('uno')); await dormir(60);
  const h2 = atender(entrante('dos')); await dormir(100);
  const h3 = atender(entrante('tres'));
  await Promise.all([h1, h2, h3]);
  ok(ENVIOS.length === 1 && /tres/.test(MODELO[MODELO.length - 1].messages.map(m => m.content).join(' ')), 'si sigue escribiendo se le espera un poco mas, y se le contesta todo junto');

  limpiar();
  const j1 = atender(entrante('Hola'));
  await dormir(40); BASE.wa_chats[0].tomado = true;
  await j1;
  ok(ENVIOS.length === 0 && MODELO.length === 0, 'si una persona toma el chat durante la espera, el asistente ni siquiera piensa');

  limpiar();
  let guardado = 0;
  const k1 = callar((m, alGuardar) => T.atenderMensaje(EMPRESA, valor(), m, alGuardar))(entrante('Hola, vi los tres looks'), () => { guardado = MODELO.length + 1; });
  await dormir(30);
  ok(guardado === 1 && mensajes('cliente').length === 1 && ENVIOS.length === 0, 'el webhook puede seguir con el siguiente mensaje apenas el primero queda guardado, sin esperar la respuesta');
  await atender(entrante('Increíbles')); await k1;
  ok(ENVIOS.length === 1 && MODELO.length === 1, 'asi dos mensajes que Meta manda juntos en una sola llamada tambien reciben una sola respuesta');

  limpiar(); process.env.WHATSAPP_AGRUPAR_MS = '0';
  ok(T.esperaParaAgrupar() === 0, 'con 0 la espera queda apagada');
  delete process.env.WHATSAPP_AGRUPAR_MS;
  ok(T.esperaParaAgrupar() === 6000, 'y si nadie la configura son seis segundos');
  process.env.WHATSAPP_AGRUPAR_MS = '0';

  /* ---------------------------------------------------------------- */
  console.log('\nCaso 09: del anuncio de Flor de Mayo no salen piezas de otra marca');
  const cat = require('./routes/_catalogo')._test;
  const pieza = (handle, title, vendor, tags) => cat.normalizar({
    handle, title, vendor, tags, published_at: '2026-12-01', images: [{ src: `https://cdn.shopify.com/${handle}.jpg` }],
    options: [{ name: 'Color' }, { name: 'Talla' }], variants: [{ option1: 'verde', option2: 'unica', price: '200000', available: true }] });
  cat.ponerCatalogo('tienda-de-prueba.com', [
    pieza('anillo-flor', 'ANILLO FLOR', 'Sol de Flor', ['anillos']),
    pieza('llavero-flor-campana', 'LLAVERO FLOR CAMPANA', 'Sol de Flor', ['llaveros']),
    pieza('pareo-flor-amazona', 'PAREO FLOR AMAZONA', 'Flor Amazona', ['pareos']),
    pieza('pantalon-vexillaria', 'PANTALÓN VEXILLARIA BLOCK PRINT', 'Manuela Cabrales', ['pantalones']),
    pieza('chal-heliconia', 'CHAL DE LANA HELICONIA', 'Manuela Cabrales', ['chales']),
  ]);
  const MC = '120252113116850615';
  const deManuela = texto => entrante(texto, { referral: {
    source_type: 'ad', source_id: MC, headline: 'Manuela Cabrales en la Calle 79',
    body: 'Flor de Mayo, la nueva colección de Manuela Cabrales, ya está en Casa Precis.' } });
  const conCatalogo = () => {
    limpiar();
    BASE.wa_config[0].catalogo = { shopify: 'tienda-de-prueba.com' };
    BASE.wa_anuncios.push({ company_id: EMPRESA, anuncio_id: MC, tipo: 'ad', nombre: 'Manuela Cabrales, Flor de Mayo (campaña aparte)', tienda: 'Calle 79',
                            muestra: 'Colección Flor de Mayo de Manuela Cabrales: conjunto verde, conjunto azul, chal gris con hojas' });
  };
  const fotos = () => ENVIOS.filter(e => e.type === 'image').map(e => e.image.caption);

  conCatalogo(); modelo.busca = { que: 'Flor de Mayo' }; modelo.texto = 'Mira estas piezas de la colección, ¿cuál te gustó?';
  await atender(deManuela('Hola, vi la colección de Manuela Cabrales y quiero saber qué piezas tienen.'));
  ok(fotos().length === 2 && fotos().every(f => /Manuela Cabrales/.test(f)), 'las fotos que le llegan son de Manuela Cabrales');
  ok(!fotos().some(f => /Sol de Flor|Flor Amazona/.test(f)), 'y no le llega el llavero ni el anillo de Sol de Flor');
  const resultado = JSON.stringify(MODELO[1].messages[MODELO[1].messages.length - 1].content);
  ok(/llegó por el anuncio de Manuela Cabrales/.test(resultado) && /dentro de Manuela Cabrales/.test(resultado), 'al asistente se le dice que la busqueda se quedo en esa marca');
  ok(!/utm_content|utm_term/.test(fotos().join(' ')), 'y los enlaces de las fotos ya van cortos');

  conCatalogo(); modelo.busca = { que: 'anillo', otras_marcas: true }; modelo.texto = 'Claro, mira este.';
  await atender(deManuela('¿Y tienen anillos de otras marcas?'));
  ok(fotos().some(f => /Sol de Flor/.test(f)), 'si la persona pide otras marcas, ahi si se le muestran');

  conCatalogo(); modelo.busca = { que: 'Flor de Mayo' };
  await atender(deManuela('Hola'));
  await atender(entrante('¿cuánto vale el chal?'));
  ok(fotos().every(f => /Manuela Cabrales/.test(f)), 'en el segundo mensaje, que ya no trae el anuncio, sigue buscando dentro de la marca');

  conCatalogo();
  await atender(deManuela('Hola'));
  const sys = sysDe(MODELO[0]);
  ok(/TU PRIMER MENSAJE ES CORTO/.test(sys) && /Nunca la copies ni la enumeres completa/.test(sys), 'caso 06: se le pide un saludo corto y no enumerar las piezas del anuncio');
  ok(/crúzalo primero con las piezas del anuncio/.test(sys), 'caso 01: lo que el cliente describe mal se cruza con las piezas del anuncio');
  ok(/No le ofrezcas piezas de otras marcas/.test(sys), 'caso 09: la conversacion se queda en la marca anunciada');
  ok(/no quiere decir que la persona esté en esa ciudad/.test(sys), 'caso 02: no se asume en que ciudad esta');
  ok(!/Manuela Cabrales, Flor de Mayo \(campaña aparte\)/.test(sys), 'el nombre interno del anuncio no entra al texto que lee el asistente');
  ok(!/—|–/.test(sys.slice(sys.indexOf('DE DÓNDE VIENE'))), 'y nada de eso lleva guion largo');

  limpiar(); BASE.wa_config[0].catalogo = { shopify: 'tienda-de-prueba.com' };
  modelo.busca = { que: 'Flor de Mayo' };
  await atender(entrante('Hola, busco algo de flor de mayo'));
  ok(fotos().length === 2 && fotos().some(f => !/Manuela Cabrales/.test(f)), 'quien no llego por un anuncio sigue buscando en toda la tienda');

  /* ---------------------------------------------------------------- */
  /* 17 de diciembre de 2026: una clienta vio dos blusas, contesto "No
     gracias" y el asistente le mando una tercera y le repitio las dos. */
  console.log('\n17 de diciembre: "No gracias" y piezas repetidas');
  const dice = texto => ({ de: 'cliente', texto });
  ok(T.dijoQueNo([dice('No gracias')]) && T.dijoQueNo([dice('No, muchas gracias')]) && T.dijoQueNo([dice('Ninguna me gusta')]) &&
     T.dijoQueNo([dice('no era lo que buscaba')]) && T.dijoQueNo([dice('Por ahora no')]),
     'un no corto se reconoce como un no');
  ok(!T.dijoQueNo([dice('No gracias, ¿tienen camisas?')]) && !T.dijoQueNo([dice('no quiero ese, quiero ver otro')]) &&
     !T.dijoQueNo([dice('No gracias pero muéstrame vestidos')]) && !T.dijoQueNo([dice('No quiero ir a la tienda, me lo envían')]),
     'un no que trae otra peticion sigue su camino normal');
  ok(!T.dijoQueNo([dice('No')]) && !T.dijoQueNo([dice('Gracias')]) && !T.dijoQueNo([dice('No sé cuál escoger')]) &&
     !T.dijoQueNo([dice('No gracias'), { de: 'bot', texto: 'Listo' }]),
     'y un "no" suelto, un "gracias" o una duda no cuentan como rechazo');
  ok(T.piezasYaEnviadas([{ de: 'bot', tipo: 'image', texto: '*BLUSA EIRA*\nÁngela Jaramillo\n$360.000' }, { de: 'bot', tipo: 'text', texto: '*Hola*' },
                         { de: 'humano', tipo: 'image', texto: '*OTRA*' }]).join() === 'BLUSA EIRA',
     'las piezas ya enviadas se leen del pie de las fotos que mando el asistente');

  limpiar(); BASE.wa_config[0].catalogo = { shopify: 'aretes-de-prueba.com' };
  cat.ponerCatalogo('aretes-de-prueba.com', ['LUNA', 'SOL', 'MAR'].map(n => pieza('aretes-' + n.toLowerCase(), 'ARETES ' + n, 'Sara & Flora', ['aretes'])));
  modelo.busca = { que: 'aretes' }; modelo.texto = 'Mira estas dos, ¿cuál te gusta?';
  await atender(entrante('Hola, busco unos aretes'));
  const primeras = fotos().map(f => f.split('\n')[0]);
  ok(primeras.length === 2, 'la primera vez le llegan dos piezas, no tres');

  ENVIOS.length = MODELO.length = 0;
  await atender(entrante('No gracias'));
  ok(fotos().length === 0 && ENVIOS.length === 1, 'cuando dice "No gracias" le llega un solo mensaje y ninguna foto');
  ok(MODELO.every(m => !m.tools.some(h => h.name === 'buscar_producto')), 'en ese turno el asistente no tiene con que buscar');
  ok(/acaba de decirte que no/.test(sysDe(MODELO[0])) && /no repitas ni vuelvas a ofrecer las que ya vio/.test(sysDe(MODELO[0])),
     'y se le pide no insistir ni repetir lo que ya mostro');
  ok(!/—|–/.test(sysDe(MODELO[0]).slice(sysDe(MODELO[0]).indexOf('EN ESTE MENSAJE'))), 'esa instruccion tampoco lleva guion largo');

  ENVIOS.length = MODELO.length = 0;
  await atender(entrante('Bueno, muéstrame más aretes'));
  const segundas = fotos().map(f => f.split('\n')[0]);
  ok(segundas.length === 1 && !primeras.includes(segundas[0]), 'si despues pide mas, le llega lo que no habia visto y no las mismas dos');
  ok(MODELO[0].tools.some(h => h.name === 'buscar_producto') && !/acaba de decirte que no/.test(sysDe(MODELO[0])), 'y el asistente vuelve a poder buscar');
  const aviso = JSON.stringify(MODELO[1].messages[MODELO[1].messages.length - 1].content);
  ok(/Ya le habías mostrado antes/.test(aviso), 'al asistente se le recuerda que piezas ya vio la persona');

  ENVIOS.length = MODELO.length = 0;
  await atender(entrante('¿Y qué más aretes hay?'));
  ok(fotos().length === 0 && /solo aparecen piezas que ya le mostraste/.test(JSON.stringify(MODELO[1].messages[MODELO[1].messages.length - 1].content)),
     'cuando ya vio todo lo que hay, no se le repite ninguna');

  /* ---------------------------------------------------------------- */
  /* 19 de diciembre de 2026: cada anuncio con su landing. A quien llega por
     el anuncio solo se le muestran las piezas de esa landing. */
  console.log('\n19 de diciembre: la landing del anuncio');
  const deG2 = texto => entrante(texto, { referral: {
    source_type: 'ad', source_id: G2, headline: 'Lo que llegó esta semana a la Calle 79',
    body: 'Esto es lo que acaba de entrar a la Calle 79, y de casi todo hay pocas unidades.' } });
  const conLanding = () => {
    limpiar();
    /* La landing de cada anuncio vive en la configuracion de la empresa. */
    BASE.wa_config[0].catalogo = { shopify: 'tienda-de-prueba.com', utm: { campaign: 'pris-whatsapp' }, landings: { [G2]: 'landing-de-prueba' } };
    BASE.wa_anuncios.push({ company_id: EMPRESA, anuncio_id: G2, tipo: 'ad', nombre: 'Lo que llegó esta semana (G2)', tienda: 'Calle 79',
                            muestra: 'chal gris, pareo azul' });
    cat.ponerColeccion('tienda-de-prueba.com', 'landing-de-prueba', ['chal-heliconia', 'pareo-flor-amazona']);
  };
  const resultadoBusqueda = () => JSON.stringify(MODELO[1].messages[MODELO[1].messages.length - 1].content);

  /* 21 de diciembre de 2026: el primer mensaje saluda y manda la landing. */
  conLanding(); modelo.busca = { que: 'lo del anuncio', del_anuncio: true }; modelo.texto = '¿Hay alguna pieza que te haya enganchado?';
  await atender(deG2('Hola, vi lo que llegó esta semana a la Calle 79 y quiero saber qué queda.'));
  const primero = ENVIOS[0].text.body;
  ok(/^¡Hola! Soy Pris, tu asistente virtual con inteligencia artificial\. Gabi puede retomar/.test(primero),
     'el primer mensaje saluda y dice quien escribe, aunque el modelo haya arrancado sin saludar');
  ok(primero.includes('https://tienda-de-prueba.com/collections/landing-de-prueba?utm_source=whatsapp') && /Aquí puedes ver las piezas de ese anuncio/.test(primero),
     'y lleva el enlace de la landing del anuncio, aunque el modelo no lo haya puesto');
  ok(fotos().length === 0 && /En el primer mensaje no se mandan piezas sueltas/.test(resultadoBusqueda()),
     'en ese primer mensaje no salen piezas sueltas: va el enlace');
  ok((primero.match(/inteligencia artificial/g) || []).length === 1 && (primero.match(/Gabi/g) || []).length === 1, 'el aviso legal no queda repetido');
  const sysL = sysDe(MODELO[0]);
  ok(/EN TU PRIMER MENSAJE: saluda diciendo quién eres, comparte ese enlace/.test(sysL) && /SI NO ESTÁS SEGURA, NO ADIVINES/.test(sysL),
     'al asistente se le pide saludar, mandar la landing y no adivinar');

  ENVIOS.length = MODELO.length = 0; modelo.texto = 'Mira estas dos, ¿cuál fue la que viste?';
  await atender(entrante('Muéstrame qué queda'));
  ok(fotos().length === 2 && /CHAL DE LANA HELICONIA/.test(fotos()[0]) && /PAREO FLOR AMAZONA/.test(fotos()[1]),
     'del segundo mensaje en adelante, lo del anuncio sale en el orden de la landing');
  ok(!/^¡Hola! Soy Pris/.test(ENVIOS[0].text.body) && !ENVIOS[0].text.body.includes('/collections/'), 'y ya no se repite el saludo ni el enlace');

  conLanding(); modelo.busca = null; modelo.texto = 'Hola, qué gusto. Mira las piezas aquí: https://tienda-de-prueba.com/collections/landing-de-prueba?utm_source=whatsapp&utm_medium=asistente&utm_campaign=pris-whatsapp ¿Cuál te gustó?';
  await atender(deG2('Hola, vi lo que llegó esta semana.'));
  ok(!/^¡Hola! Soy Pris/.test(ENVIOS[0].text.body) && (ENVIOS[0].text.body.match(/collections\/landing-de-prueba/g) || []).length === 1,
     'si el modelo ya saludo y ya puso el enlace, no se le agrega nada dos veces');

  conLanding(); modelo.busca = null; modelo.texto = 'Which piece caught your eye?';
  await atender(deG2('Hi, I saw your ad about Colombian designers and I have a question.'));
  ok(/^Hi! I'm Pris, an AI virtual assistant\. Gabi from our team/.test(ENVIOS[0].text.body) && /You can see the pieces from that ad here/.test(ENVIOS[0].text.body) &&
     !/Te escribe Pris/.test(ENVIOS[0].text.body), 'a quien escribe en ingles se le saluda y se le manda la landing en ingles');

  const delicado = 'https://tienda-de-prueba.com/collections/coleccion-de-ocasion-tambien-aqui?utm_source=whatsapp&utm_medium=asistente';
  ok(T.aFormatoWhatsApp('Mira aqui la coleccion: ' + delicado + '. Tambien esta — aqui: ' + delicado) ===
     'Mira aquí la colección: ' + delicado + '. También esta, aquí: ' + delicado,
     'al corregir tildes y guiones los enlaces quedan intactos: uno con "coleccion" en la direccion ya no se daña');

  limpiar(); modelo.texto = 'Encontré dos piezas disponibles.';
  await atender(entrante('Buenas, tienen vestidos?'));
  ok(/^¡Hola! Soy Pris/.test(ENVIOS[0].text.body) && !ENVIOS[0].text.body.includes('/collections/'), 'quien no llego por un anuncio tambien recibe el saludo, sin enlace');

  /* "El rosado de bolas": una pieza puntual que no se puede ubicar. */
  conLanding(); BASE.wa_config[0].catalogo.landings = {}; modelo.busca = { que: 'top rosado', pieza_puntual: true }; modelo.texto = 'Prefiero confirmarla con Gabi antes que mostrarte otra.';
  await atender(deG2('Hola')); ENVIOS.length = MODELO.length = 0;
  await atender(entrante('El rosado de bolas'));
  ok(fotos().length === 0 && /No pude ubicar con certeza la pieza/.test(resultadoBusqueda()) && /No le mandes piezas parecidas/.test(resultadoBusqueda()),
     'una pieza puntual que no se ubica con certeza no trae ninguna foto parecida');
  ok(MODELO[0].tools.find(h => h.name === 'buscar_producto').input_schema.properties.pieza_puntual, 'la busqueda tiene como decir que es una pieza puntual');

  conLanding(); BASE.wa_config[0].catalogo.landings = {}; modelo.busca = { que: 'chal heliconia', pieza_puntual: true }; modelo.texto = 'Mira, este es.';
  await atender(deG2('Hola')); ENVIOS.length = MODELO.length = 0;
  await atender(entrante('Quiero el chal Heliconia'));
  ok(fotos().length === 1 && /CHAL DE LANA HELICONIA/.test(fotos()[0]), 'si la persona dice el nombre de la pieza, esa si se le manda');

  /* Una foto: el asistente no la puede ver y tiene que saberlo. */
  limpiar(); modelo.texto = 'No puedo ver fotos, le paso tu mensaje a Gabi.';
  await atender({ id: 'wamid.FOTO' + (++nMsg), from: '573001112233', type: 'image', image: { id: 'm1', mime_type: 'image/jpeg' } });
  const leido = MODELO[0].messages[MODELO[0].messages.length - 1].content;
  ok(/La persona envió una foto\. Tú no puedes ver fotos/.test(leido), 'cuando mandan una foto, el asistente lee que no la puede ver en vez de un "[imagen]" suelto');
  ok(T.loQueLeeElModelo({ de: 'cliente', tipo: 'image', texto: 'cuánto vale este' }).includes('Escribió con ella: "cuánto vale este"') &&
     /nota de voz\. Tú no puedes oírla/.test(T.loQueLeeElModelo({ de: 'cliente', tipo: 'audio', texto: '[nota de voz]' })) &&
     T.loQueLeeElModelo({ de: 'bot', tipo: 'image', texto: '*BLUSA*' }) === '*BLUSA*',
     'el texto que acompaña la foto se conserva, y las fotos que manda el asistente se leen igual que antes');

  conLanding(); modelo.busca = { que: 'lo del anuncio', del_anuncio: true }; modelo.texto = 'Mira estas dos.';
  await atender(deG2('Hola')); ENVIOS.length = MODELO.length = 0;
  await atender(entrante('Qué queda'));
  ok(/LAS PIEZAS DE ESE ANUNCIO/.test(sysL) && /CHAL DE LANA HELICONIA \(Manuela Cabrales, \$200\.000\)/.test(sysL) && /Son las ÚNICAS que le puedes mostrar/.test(sysL),
     'el asistente lee los nombres reales de las piezas del anuncio antes de contestar');
  ok(/https:\/\/tienda-de-prueba\.com\/collections\/landing-de-prueba\?utm_source=whatsapp/.test(sysL), 'y tiene el enlace de la landing para quien pide "el catálogo"');
  ok(MODELO[0].tools.find(h => h.name === 'buscar_producto').input_schema.properties.del_anuncio, 'la busqueda tiene como pedir "lo del anuncio"');
  ok(!/—|–/.test(sysL.slice(sysL.indexOf('DE DÓNDE VIENE'))), 'y nada de eso lleva guion largo');

  conLanding(); modelo.busca = { que: 'anillo' }; modelo.texto = 'Eso no lo tengo por aquí.';
  await atender(deG2('¿Tienen anillos?'));
  ok(fotos().length === 0 && /NO está entre las piezas del anuncio/.test(resultadoBusqueda()),
     'si pide algo que no es del anuncio no le llega ninguna foto, aunque en la tienda si haya');

  conLanding(); modelo.busca = { que: 'anillo', otras_marcas: true };
  await atender(deG2('Muéstrame anillos de otras marcas'));
  ok(fotos().length === 0, 'y no hay forma de salirse de la landing desde la conversacion');

  conLanding(); BASE.wa_config[0].catalogo.landings = {}; modelo.busca = { que: 'anillo' }; modelo.texto = 'Mira este.';
  await atender(deG2('¿Tienen anillos?'));
  ok(fotos().length === 1 && /ANILLO FLOR/.test(fotos()[0]) && !/LAS PIEZAS DE ESE ANUNCIO/.test(sysDe(MODELO[0])) && !ENVIOS[0].text.body.includes('/collections/'),
     'un anuncio sin landing sigue buscando en toda la tienda, como antes, y no manda ningun enlace');

  conLanding(); BASE.wa_config[0].catalogo.landings = { [G2]: '../../admin', 'no-es-un-id': 'landing-de-prueba' }; modelo.busca = { que: 'anillo' };
  await atender(deG2('¿Tienen anillos?'));
  ok(!/LAS PIEZAS DE ESE ANUNCIO/.test(sysDe(MODELO[0])) && !/admin/.test(sysDe(MODELO[0])), 'un valor raro en la landing se ignora y no llega al asistente');

  /* ---------------------------------------------------------------- */
  console.log('\nSeguimiento a quien dejo de responder (viene apagado)');
  ok(T.seguimientoActivo({}) === false && T.seguimientoActivo({ WHATSAPP_SEGUIMIENTO: '0' }) === false && T.seguimientoActivo({ WHATSAPP_SEGUIMIENTO: '1' }) === true,
     'solo se prende con WHATSAPP_SEGUIMIENTO=1');
  const CFG = { activo: true, nombre_bot: 'Pris', nombre_humano: 'Gabi', horario: { modo: 'siempre' } };
  const CHAT = { tomado: false, silencio_hasta: null, escalado_hasta: null };
  const mediodia = new Date('2026-12-17T17:00:00Z');   /* 12 m. en Bogota */
  const hace = m => new Date(mediodia.getTime() - m * 60000).toISOString();
  const cli = (texto, m) => ({ de: 'cliente', tipo: 'text', texto, ts: hace(m) });
  const bot = (texto, m, tipo = 'text') => ({ de: 'bot', tipo, texto, ts: hace(m) });
  const [S1, S2] = T.SEGUIMIENTOS;
  const delAnuncioSolo = m => [cli('Hola, vi los tres looks y quiero preguntar por uno.', m + 1), bot('¡Hola! Soy Pris. ¿Cuál de los looks te gustó?', m)];
  const toca = (hist, cuando = mediodia, chat = CHAT, cfg = CFG) => T.seguimientoQueToca(cfg, chat, hist, cuando);

  ok(toca(delAnuncioSolo(10)) === null, 'a los 10 minutos todavia no');
  ok(toca(delAnuncioSolo(30)).texto === S1 && toca(delAnuncioSolo(30)).numero === 1, 'a los 30 minutos sin respuesta va el primero, ofreciendo las fotos');
  ok(toca(delAnuncioSolo(300)) === null, 'si ya pasaron cinco horas, el primero no se manda a destiempo');
  ok(toca([...delAnuncioSolo(30), bot('*VESTIDO*\nBianco', 29, 'image')]).texto === S2, 'a quien ya le llegaron fotos no se le ofrecen fotos: se le pregunta cual le gusto');
  ok(toca([cli('Hola', 31), bot('Estamos en la Calle 79A # 8-45, abrimos hasta las 7.', 30)]) === null, 'si el asistente no dejo ninguna pregunta abierta, no hay seguimiento');
  ok(toca([...delAnuncioSolo(30), { de: 'humano', tipo: 'text', texto: 'Hola, te habla Gabi', ts: hace(5) }]) === null, 'si escribio una persona del equipo, no');
  ok(toca(delAnuncioSolo(30), mediodia, { ...CHAT, tomado: true }) === null, 'si el chat esta tomado, no');
  ok(toca(delAnuncioSolo(30), mediodia, { ...CHAT, escalado_hasta: new Date(mediodia.getTime() + 3600000).toISOString() }) === null, 'si el asistente lo paso a una persona, no');
  ok(toca(delAnuncioSolo(30), mediodia, CHAT, { ...CFG, activo: false }) === null, 'si el asistente esta apagado, no');
  ok(toca([cli('No gracias, muy caro', 31), bot('Entiendo. ¿Quieres ver otras opciones?', 30)]) === null, 'si la persona dijo que no, no se le insiste');
  ok(toca([cli('Gracias', 31), bot('Con gusto. ¿Te ayudo con algo más?', 30)]) === null, 'si solo dio las gracias, tampoco');
  ok(toca([cli('Hi, I saw your ad and I have a question.', 31), bot('Hi! I am Pris. Which piece did you like?', 30)]) === null, 'a quien escribe en ingles no se le manda un texto en español');
  const noche = new Date('2026-12-17T03:30:00Z');   /* 10:30 p. m. en Bogota */
  const deNoche = [{ de: 'cliente', tipo: 'text', texto: 'Hola, vi los looks', ts: new Date(noche.getTime() - 31 * 60000).toISOString() },
                   { de: 'bot', tipo: 'text', texto: '¿Cuál te gustó?', ts: new Date(noche.getTime() - 30 * 60000).toISOString() }];
  ok(toca(deNoche, noche) === null, 'de noche no se le escribe a nadie');

  const conUno = m => [cli('Hola, vi los tres looks y quiero preguntar por uno.', m + 30), bot('¿Cuál de los looks te gustó?', m + 29), bot(S1, m)];
  ok(toca(conUno(200)) === null, 'quien solo mando el mensaje del anuncio recibe un seguimiento, no dos');
  const interesada = m => [cli('Hola, vi los tres looks', m + 32), cli('Increíbles', m + 31), bot('¿Cuál de los looks te gustó?', m + 30), bot(S1, m)];
  ok(toca(interesada(60)) === null, 'el segundo no sale una hora despues del primero');
  ok(toca(interesada(185)).texto === S2 && toca(interesada(185)).numero === 2, 'a quien mostro interes le llega el segundo pasadas las tres horas y media');
  ok(toca([...interesada(185), bot(S2, 1)]) === null, 'y despues del segundo no hay un tercero');
  ok(toca([...interesada(185), cli('El rosado', 1)]) === null, 'si la persona responde, ya no es seguimiento: es conversacion');
  ok(toca([cli('Hola, vi los looks', 23 * 60 + 40), cli('Increíbles', 23 * 60 + 35), bot('¿Cuál te gustó?', 23 * 60 + 30), bot(S1, 23 * 60 + 5)], mediodia) === null,
     'cuando van a cumplirse las 24 horas de WhatsApp ya no se escribe');
  ok(!/—|–/.test(S1 + S2) && !/sin intereses/i.test(S1 + S2), 'los dos textos van sin guion largo');

  /* El barrido completo, con la base de mentira. */
  limpiar();
  await atender(entrante('Hola, vi los tres looks y quiero preguntar por uno.'));
  BASE.wa_mensajes.forEach(m => { m.ts = new Date(mediodia.getTime() - 30 * 60000 + (m.de === 'bot' ? 1000 : 0)).toISOString(); });
  BASE.wa_mensajes.filter(m => m.de === 'bot')[0].texto = '¡Hola! Soy Pris. ¿Cuál de los looks te gustó?';
  BASE.wa_chats[0].ultimo_ts = new Date(mediodia.getTime() - 30 * 60000).toISOString();
  const antesDe = ENVIOS.length;
  const n1 = await callar(T.barrerSeguimientos)(mediodia);
  ok(n1 === 1 && ENVIOS.length === antesDe + 1 && ENVIOS[ENVIOS.length - 1].text.body === S1, 'el barrido le manda el primer seguimiento');
  ok(mensajes('bot').some(m => m.texto === S1), 'y queda guardado en la conversacion para que el equipo lo vea');
  /* La base de mentira fecha lo que guarda con su propio reloj: se pone en la hora de la prueba. */
  mensajes('bot').find(m => m.texto === S1).ts = mediodia.toISOString();
  const n2 = await callar(T.barrerSeguimientos)(mediodia);
  ok(n2 === 0 && ENVIOS.length === antesDe + 1, 'volver a barrer no lo repite');
  BASE.wa_chats[0].tomado = true;
  ok((await callar(T.barrerSeguimientos)(new Date(mediodia.getTime() + 4 * 3600000))) === 0, 'y un chat tomado por una persona no recibe nada');

  console.log(fallos ? `\n${fallos} prueba(s) fallaron.\n` : '\nTodo en orden.\n');
  process.exit(fallos ? 1 : 0);
})().catch(e => { console.error('La prueba revento:', e); process.exit(1); });
