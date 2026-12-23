/**
 * Pruebas del envio del mensaje aprobado a una lista de clientes (reactivacion).
 *
 * Lo que cuidan:
 *  1. Que sin "enviar: true" no salga ni un mensaje.
 *  2. Que no salga nada fuera del horario comercial, ni domingos ni festivos.
 *  3. Que no se le escriba dos veces a la misma persona, ni a quien pidio que
 *     no, ni a quien esta hablando con nosotros, ni a quien atiende una persona.
 *  4. Que si Meta rechaza por algo de toda la cuenta (medio de pago), se pare.
 *  5. Que quien conteste "No, gracias" quede anotada, reciba una sola
 *     confirmacion y no pase por el modelo.
 *  6. Que quien conteste "Si, muestrame" siga con el asistente, como siempre.
 *
 * No toca Meta, ni el modelo, ni la base: los tres son dobles.
 *
 *   node probar-reactivacion.js
 */
process.env.SUPABASE_URL         = 'https://ejemplo.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'llave-de-mentira';
process.env.WHATSAPP_TOKEN       = 'token-de-mentira';
process.env.WHATSAPP_PHONE_ID    = '100200300';
process.env.CLAUDE_API_KEY       = 'llave-de-mentira';
process.env.WHATSAPP_AGRUPAR_MS  = '0';
process.env.WHATSAPP_PAUSA_TANDA_MS = '0';
delete process.env.WHATSAPP_SEGUIMIENTO;
delete process.env.WHATSAPP_TPL_SALUDO;

const path = require('path');
const EMPRESA = '11111111-1111-1111-1111-111111111111';
const USUARIO = '22222222-2222-2222-2222-222222222222';

/* ------------------------------------------------------------------ */
/* Base de mentira                                                     */
/* ------------------------------------------------------------------ */
const BASE = { wa_config: [], wa_chats: [], wa_mensajes: [], wa_origenes: [], wa_anuncios: [] };
let sec = 0;
const ahoraIso = () => new Date(Date.now() + (++sec)).toISOString();
const uuid = () => `00000000-0000-4000-8000-${String(++sec).padStart(12, '0')}`;

function consulta(tabla) {
  const q = { filtros: [], orden: null, tope: null, accion: 'select', fila: null, cambio: null };
  const filas = () => BASE[tabla].filter(f => q.filtros.every(fn => fn(f)));
  const correr = () => {
    if (q.accion === 'insert') {
      const f = { id: uuid(), ...q.fila };
      if (tabla === 'wa_mensajes' || tabla === 'wa_origenes') f.ts = f.ts || ahoraIso();
      if (tabla === 'wa_chats') Object.assign(f, { tomado: false, no_leido: false, silencio_hasta: null, escalado_hasta: null, ...q.fila, id: f.id });
      BASE[tabla].push(f);
      return { data: [f], error: null };
    }
    if (q.accion === 'update') { filas().forEach(f => Object.assign(f, q.cambio)); return { data: null, error: null }; }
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
    eq: (col, v) => { q.filtros.push(f => f[col] === v); return api; },
    in: (col, vs) => { q.filtros.push(f => vs.includes(f[col])); return api; },
    not: (col, op, v) => { q.filtros.push(op === 'is' && v === null ? f => f[col] != null : () => false); return api; },
    gte: (col, v) => { q.filtros.push(f => f[col] >= v); return api; },
    order: (col, o) => { q.orden = { col, asc: !o || o.ascending !== false }; return api; },
    limit: n => { q.tope = n; return api; },
    maybeSingle: async () => uno(),
    single: async () => uno(),
    then: (ok, mal) => Promise.resolve(correr()).then(ok, mal),
  };
  return api;
}
const poner = (ruta, exportado) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports: exportado, children: [], paths: [] };
};
poner(path.join(__dirname, 'routes/_supabase.js'), { from: consulta, storage: { from: () => ({}) } });
poner(path.join(__dirname, 'routes/_push.js'), {
  avisar: async () => {}, llavePublica: async () => null,
  suscribir: async () => true, desuscribir: async () => {}, destinoSeguro: () => true,
});

/* ------------------------------------------------------------------ */
/* Meta y el modelo, de mentira                                        */
/* ------------------------------------------------------------------ */
const ENVIOS = [];
const MODELO = [];
let meta = { falla: null };
const respuesta = (status, cuerpo) => ({
  ok: status < 400, status,
  json: async () => cuerpo, text: async () => (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)),
});
global.fetch = async (url, opts) => {
  const cuerpo = opts && opts.body && typeof opts.body === 'string' ? JSON.parse(opts.body) : {};
  if (String(url).includes('api.anthropic.com')) {
    MODELO.push(cuerpo);
    return respuesta(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claro, cuéntame qué estás buscando.' }] });
  }
  if (String(url).includes('graph.facebook.com')) {
    if (meta.falla) return respuesta(400, meta.falla);
    const n = ENVIOS.push(cuerpo);
    return respuesta(200, { messages: [{ id: 'wamid.SALE' + n }] });
  }
  throw new Error('llamada a la red que la prueba no esperaba: ' + url);
};

const wa = require('./routes/whatsapp');
const T = wa._test;

let fallos = 0;
const ok = (c, msg) => { if (!c) { console.log('  FALLA  ' + msg); fallos++; } else console.log('  ok     ' + msg); };
const limpiar = () => { Object.keys(BASE).forEach(k => { BASE[k].length = 0; }); ENVIOS.length = 0; MODELO.length = 0; meta.falla = null; };

/* Bogota es UTC-5. Diciembre de 2026: el 23 es miercoles, el 25 viernes
   festivo, el 26 sabado y el 27 domingo. */
const enBogota = (mes, dia, hora, min = 0) => new Date(Date.UTC(mes === 0 ? 2027 : 2026, mes, dia, hora + 5, min, 0));
const MIE_9AM = enBogota(11, 23, 9);
const TEXTO_A = 'Hola {{1}}, te escribimos de Casa Precis. Ya nos has visitado antes y queremos contarte que llegaron piezas nuevas de diseñadores colombianos a nuestras tiendas de Bogotá. ¿Quieres que te mostremos lo nuevo por aquí?';
const tanda = (contactos, extra = {}) => ({ plantilla: 'reactivacion_clientes_a', texto: TEXTO_A, contactos, ...extra });

(async () => {
  console.log('\nEl horario comercial');
  ok(enBogota(11, 23, 12).getUTCDay() === 3, 'el 23 de diciembre de 2026 es miércoles');
  ok(T.horarioComercial(MIE_9AM).ok, 'miércoles 9 a. m.: se puede');
  ok(T.horarioComercial(enBogota(11, 23, 7)).ok, 'miércoles 7 a. m. en punto: se puede');
  ok(!T.horarioComercial(enBogota(11, 23, 6, 59)).ok, 'miércoles 6:59 a. m.: todavía no');
  ok(T.horarioComercial(enBogota(11, 23, 18, 59)).ok, 'miércoles 6:59 p. m.: se puede');
  ok(!T.horarioComercial(enBogota(11, 23, 19)).ok, 'miércoles 7 p. m.: ya no');
  ok(T.horarioComercial(enBogota(11, 26, 8)).ok, 'sábado 8 a. m.: se puede');
  ok(!T.horarioComercial(enBogota(11, 26, 15)).ok, 'sábado 3 p. m.: ya no');
  ok(!T.horarioComercial(enBogota(11, 27, 11)).ok, 'domingo: nunca');
  ok(!T.horarioComercial(enBogota(11, 25, 11)).ok, '25 de diciembre: festivo');
  ok(!T.horarioComercial(enBogota(0, 1, 11)).ok, '1 de enero: festivo');
  ok(!T.horarioComercial(enBogota(11, 23, 22)).ok, 'miércoles 10 p. m. (ya es jueves en UTC): no');

  console.log('\nLos celulares de la lista');
  ok(T.telefonoDeLista('3107955970') === '573107955970', 'celular colombiano sin indicativo: se le pone el 57');
  ok(T.telefonoDeLista('+57 310 795 5970') === '573107955970', 'con indicativo, espacios y más: queda en dígitos');
  ok(T.telefonoDeLista('50761234567') === '50761234567', 'un celular de Panamá se respeta');
  ok(T.telefonoDeLista('2222222') === null, 'el relleno de caja 2222222 se descarta');
  ok(T.telefonoDeLista('3000000000') === null, 'el relleno 3000000000 se descarta');
  ok(T.telefonoDeLista('573333333333') === null, 'el relleno 3333333333 se descarta');
  ok(T.telefonoDeLista('') === null && T.telefonoDeLista(null) === null, 'vacío: se descarta');
  ok(T.telefonoDeLista('Revisar') === null, 'la celda que dice "Revisar": se descarta');

  console.log('\nEl nombre del saludo');
  ok(T.nombreDeLista('MARIA FERNANDA') === 'Maria Fernanda', 'en mayúsculas: queda con mayúscula inicial');
  ok(T.nombreDeLista('María José Pérez Gómez') === 'María José', 'máximo dos palabras');
  ok(T.nombreDeLista('ana') === 'Ana', 'en minúsculas');
  ok(T.nombreDeLista('') === 'de nuevo', 'sin nombre: "de nuevo"');
  ok(T.nombreDeLista('Cliente 123') === 'de nuevo', 'algo que no es un nombre: "de nuevo"');

  console.log('\nQué cuenta como "no me escriban"');
  ['No, gracias', 'no gracias.', 'NO', 'no', 'No más mensajes', 'no quiero recibir estos mensajes', 'No me interesa', 'stop', 'No muchas gracias']
    .forEach(t => ok(T.pideBaja(t), `"${t}" es una baja`));
  ['Sí, muéstrame', 'No, gracias, pero ¿tienen camisas?', 'no sé', 'No tengo viaje pero quiero ver', 'no quiero ir, me lo envían?', 'Hola']
    .forEach(t => ok(!T.pideBaja(t), `"${t}" no es una baja`));

  console.log('\nSin "enviar: true" no sale nada');
  limpiar();
  let r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111', nombre: 'Ana' }, { telefono: '3102222222', nombre: 'LUISA' }]), MIE_9AM);
  ok(r.status === 200 && r.json.simulado === true, 'responde como simulacro');
  ok(r.json.enviados === 2 && ENVIOS.length === 0, 'cuenta 2 que saldrían y no manda ninguno');
  ok(BASE.wa_chats.length === 0 && BASE.wa_mensajes.length === 0, 'no crea conversaciones ni mensajes');
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111', nombre: 'Ana' }], { enviar: 'true' }), MIE_9AM);
  ok(r.json.simulado === true && ENVIOS.length === 0, 'enviar: "true" como texto tampoco envía: tiene que ser true');

  console.log('\nLo que se rechaza antes de empezar');
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111' }], { enviar: true }), enBogota(11, 23, 20));
  ok(r.status === 409 && ENVIOS.length === 0, 'a las 8 p. m. no envía y lo dice');
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111' }], { enviar: true }), enBogota(11, 27, 11));
  ok(r.status === 409 && ENVIOS.length === 0, 'el domingo no envía');
  r = await T.reactivar(EMPRESA, USUARIO, tanda(Array.from({ length: T.TANDA_MAX + 1 }, (_, i) => ({ telefono: '31' + String(10000000 + i) }))), MIE_9AM);
  ok(r.status === 400, 'más de 100 contactos: se rechaza');
  r = await T.reactivar(EMPRESA, USUARIO, { plantilla: 'Reactivación; DROP', texto: TEXTO_A, contactos: [{ telefono: '3101111111' }] }, MIE_9AM);
  ok(r.status === 400, 'un nombre de mensaje con caracteres raros: se rechaza');
  r = await T.reactivar(EMPRESA, USUARIO, { plantilla: 'reactivacion_clientes_a', texto: 'Hola, sin nombre', contactos: [{ telefono: '3101111111' }] }, MIE_9AM);
  ok(r.status === 400, 'un texto sin {{1}}: se rechaza');
  r = await T.reactivar(EMPRESA, USUARIO, tanda([]), MIE_9AM);
  ok(r.status === 400, 'una lista vacía: se rechaza');

  console.log('\nUna tanda de verdad');
  limpiar();
  r = await T.reactivar(EMPRESA, USUARIO, tanda([
    { telefono: '3101111111', nombre: 'ANA MARIA' },
    { telefono: '310 111 1111', nombre: 'Ana otra vez' },
    { telefono: '2222222', nombre: 'Relleno' },
    { telefono: '50761234567', nombre: '' },
  ], { enviar: true }), MIE_9AM);
  ok(r.status === 200 && r.json.simulado === false, 'no es simulacro');
  ok(r.json.enviados === 2 && ENVIOS.length === 2, 'salen 2 de 4');
  ok(r.json.saltados.length === 2 && r.json.saltados[0].fila === 2 && /repetido/.test(r.json.saltados[0].motivo), 'la repetida se salta y dice por qué');
  ok(/no es válido/.test(r.json.saltados[1].motivo), 'el relleno de caja se salta');
  ok(ENVIOS[0].type === 'template' && ENVIOS[0].template.name === 'reactivacion_clientes_a' && ENVIOS[0].to === '573101111111', 'a Meta le llega el mensaje aprobado, al celular con 57');
  ok(ENVIOS[0].template.components[0].parameters[0].text === 'Ana Maria', 'con el nombre bien escrito');
  ok(ENVIOS[1].template.components[0].parameters[0].text === 'de nuevo', 'sin nombre, saluda "de nuevo"');
  ok(ENVIOS[0].template.language.code === 'es_CO', 'en el idioma con que se aprobó');
  ok(BASE.wa_chats.length === 2, 'queda una conversación por persona');
  const m0 = BASE.wa_mensajes[0];
  ok(m0.de === 'humano' && m0.plantilla === 'reactivacion_clientes_a' && m0.autor_id === USUARIO, 'el mensaje queda guardado, con quién lo envió');
  ok(m0.texto.startsWith('Hola Ana Maria, te escribimos de Casa Precis'), 'y con el texto que le llegó a ella');
  ok(BASE.wa_chats.every(c => c.tomado === false), 'la conversación no queda tomada: cuando conteste, responde el asistente');

  console.log('\nNo se le escribe dos veces');
  ENVIOS.length = 0;
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111', nombre: 'Ana' }, { telefono: '3103333333', nombre: 'Luz' }], { enviar: true }), MIE_9AM);
  ok(r.json.enviados === 1 && ENVIOS.length === 1 && ENVIOS[0].to === '573103333333', 'a la que ya se le escribió no le llega otro');
  ok(/últimos 30 días/.test(r.json.saltados[0].motivo), 'y dice por qué');

  console.log('\nSi contesta "No, gracias"');
  ENVIOS.length = 0; MODELO.length = 0;
  let e = await wa.procesarEntrante(EMPRESA, '573101111111', { tipo: 'text', texto: 'No, gracias' }, 'Ana');
  const chatAna = BASE.wa_chats.find(c => c.telefono === '573101111111');
  const deAna = BASE.wa_mensajes.filter(m => m.chat_id === chatAna.id);
  ok(MODELO.length === 0, 'no pasa por el modelo');
  ok(ENVIOS.length === 1 && ENVIOS[0].text.body === T.TEXTO_BAJA, 'recibe una sola confirmación, con el texto fijo');
  ok(deAna.some(m => m.tipo === 'nota' && m.texto === T.NOTA_BAJA), 'queda la nota en la conversación');
  ok(e.motivo === 'pidio no recibir mas mensajes', 'y el motivo queda en el resultado');
  ok(!deAna.some(m => m.de === 'bot' && m.tipo !== 'nota'), 'no queda ningún mensaje del asistente: si vuelve a escribir, se le presenta como siempre');
  ENVIOS.length = 0;
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111', nombre: 'Ana' }], { enviar: true }), new Date(MIE_9AM.getTime() + 63 * 24 * 3600 * 1000));   /* 63 dias: vuelve a caer en miercoles */
  ok(r.status === 200 && r.json.enviados === 0 && ENVIOS.length === 0 && /pidió no recibir/.test(r.json.saltados[0].motivo), 'dos meses después tampoco se le escribe');

  console.log('\nSi contesta "Sí, muéstrame"');
  ENVIOS.length = 0; MODELO.length = 0;
  e = await wa.procesarEntrante(EMPRESA, '573103333333', { tipo: 'text', texto: 'Sí, muéstrame' }, 'Luz');
  ok(MODELO.length === 1, 'contesta el asistente');
  const visto = JSON.stringify(MODELO[0].messages);
  ok(visto.includes('llegaron piezas nuevas'), 'y el asistente lee el mensaje que le mandamos');
  ok(ENVIOS.length >= 1 && /cuéntame qué estás buscando/.test(ENVIOS[ENVIOS.length - 1].text.body), 'le llega la respuesta');
  const chatLuz = BASE.wa_chats.find(c => c.telefono === '573103333333');
  ok(!BASE.wa_mensajes.some(m => m.chat_id === chatLuz.id && m.tipo === 'nota'), 'no queda marcada como baja');

  console.log('\nUn "no, gracias" en una conversación normal sigue como antes');
  limpiar();
  await wa.procesarEntrante(EMPRESA, '573105555555', { tipo: 'text', texto: 'Hola, busco un vestido' }, 'Eva');
  MODELO.length = 0; ENVIOS.length = 0;
  await wa.procesarEntrante(EMPRESA, '573105555555', { tipo: 'text', texto: 'No, gracias' }, 'Eva');
  ok(MODELO.length === 1, 'lo contesta el asistente');
  ok(!BASE.wa_mensajes.some(m => m.tipo === 'nota'), 'y no queda como baja');

  console.log('\nNo se le escribe a quien está hablando con nosotros ni a quien atiende una persona');
  ENVIOS.length = 0;
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3105555555', nombre: 'Eva' }], { enviar: true }), new Date());
  if (r.status === 200) ok(r.json.enviados === 0 && /hablando con nosotros/.test(r.json.saltados[0].motivo), 'la que escribió hace un momento se salta');
  else ok(r.status === 409, '(la prueba corre fuera del horario comercial: el envío se rechaza antes)');
  ok(T.razonParaSaltar({ tomado: false }, [{ de: 'cliente', ts: new Date().toISOString() }]) !== null, 'ventana abierta: se salta');
  ok(/persona del equipo/.test(T.razonParaSaltar({ tomado: true }, [])), 'tomada por una persona: se salta');
  ok(T.razonParaSaltar({ tomado: false }, [{ de: 'cliente', ts: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() }]) === null, 'escribió hace 40 días: sí se le puede escribir');
  ok(T.razonParaSaltar(null, []) === null, 'nunca ha escrito: sí se le puede escribir');
  ok(T.razonParaSaltar({ tomado: false }, [{ de: 'humano', plantilla: 'x', estado: 'failed', ts: new Date().toISOString() }]) === null, 'si el anterior no se entregó, se puede volver a intentar');

  console.log('\nSi la cuenta no tiene medio de pago, se para');
  limpiar();
  meta.falla = { error: { message: 'Business eligibility payment issue', code: 131042 } };
  r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3101111111' }, { telefono: '3102222222' }, { telefono: '3103333333' }], { enviar: true }), MIE_9AM);
  ok(r.json.enviados === 0 && r.json.fallidos.length === 1, 'falla el primero y no intenta los otros dos');
  ok(/medio de pago/.test(r.json.detenido || ''), 'y dice que falta el medio de pago');
  ok(BASE.wa_chats.length === 0 && BASE.wa_mensajes.length === 0, 'no queda nada guardado como enviado');

  console.log('\nEl tope del día');
  limpiar();
  process.env.WHATSAPP_TOPE_DIARIO = '3';
  /* La base de mentira fecha los mensajes con el reloj real, asi que "hoy" tiene que ser hoy. */
  const enB = new Date(Date.now() - 5 * 3600 * 1000);   /* el dia de hoy en Bogota, no en UTC */
  const hoy9am = new Date(Date.UTC(enB.getUTCFullYear(), enB.getUTCMonth(), enB.getUTCDate(), 14, 0, 0));
  if (T.horarioComercial(hoy9am).ok) {
    r = await T.reactivar(EMPRESA, USUARIO, tanda(['3101111111', '3102222222', '3103333333', '3104444444', '3106666666'].map(t => ({ telefono: t })), { enviar: true }), hoy9am);
    ok(r.json.enviados === 3 && ENVIOS.length === 3, 'con tope de 3, de 5 salen 3');
    ok(/tope de 3/.test(r.json.detenido || ''), 'y avisa que el resto queda para mañana');
    r = await T.reactivar(EMPRESA, USUARIO, tanda([{ telefono: '3107777777' }], { enviar: true }), hoy9am);
    ok(r.status === 409 && ENVIOS.length === 3, 'otra tanda el mismo día: se rechaza completa');
  } else {
    console.log('  (hoy es domingo o festivo: el tope se prueba un día hábil)');
  }
  delete process.env.WHATSAPP_TOPE_DIARIO;

  console.log('\nSi fallan los tres primeros por otra razón, también se para');
  limpiar();
  meta.falla = { error: { message: 'algo raro', code: 99999 } };
  r = await T.reactivar(EMPRESA, USUARIO, tanda(['3101111111', '3102222222', '3103333333', '3104444444', '3106666666'].map(t => ({ telefono: t })), { enviar: true }), MIE_9AM);
  ok(r.json.fallidos.length === 3 && /tres primeros/.test(r.json.detenido || ''), 'se detiene en el tercero');

  console.log('\nQuien pide que no la contacten dentro de una frase larga');
  for (const t of ['Hola por favor no me vuelvan a contactar', 'no me escriban más por favor', 'Dejen de escribirme', 'no quiero recibir más mensajes', 'Eliminen mi número de su lista', 'sáquenme de esa lista', 'No me vuelvan a escribir']) {
    ok(T.pideNoContacto(t), `"${t}" cuenta`);
  }
  for (const t of ['No, gracias, pero ¿tienen camisas?', 'no me han contestado', '¿me pueden contactar mañana?', 'No quiero ese, quiero el azul', 'Sí, muéstrame', 'no me llegó el pedido', 'escríbanme mañana', '']) {
    ok(!T.pideNoContacto(t), `"${t}" no cuenta`);
  }
  const hace40 = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
  ok(/no recibir/.test(T.razonParaSaltar({ tomado: false }, [{ de: 'cliente', texto: 'por favor no me vuelvan a contactar', ts: hace40 }]) || ''), 'aunque lo haya dicho hace 40 días y nadie dejó la nota, no se le escribe');
  ok(T.razonParaSaltar({ tomado: false }, [{ de: 'humano', texto: 'no me vuelvan a contactar', ts: hace40 }]) === null, 'solo cuenta si lo dijo la clienta');

  console.log('\nLa lista de la bandeja no muestra las tandas sin respuesta');
  const t0 = new Date('2026-12-23T15:05:00Z').toISOString();
  const t1 = new Date('2026-12-23T15:05:02Z').toISOString();
  const tanda1 = { de: 'humano', plantilla: 'regalos_navidad_24_6pm', ts: t1, estado: 'delivered' };
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, [tanda1]) === true, 'nació del envío y nadie contestó: no va en la lista');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, [{ ...tanda1, estado: 'failed' }]) === true, 'tampoco la que Meta no entregó');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, [{ ...tanda1, ts: new Date('2026-12-24T14:00:00Z').toISOString() }, tanda1]) === true, 'ni la que se reintentó al otro día');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, [{ de: 'cliente', texto: 'Sí, muéstrame', ts: new Date('2026-12-23T15:09:00Z').toISOString() }, tanda1]) === false, 'si contestó, sí va');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: true, creado_en: t0 }, [tanda1]) === false, 'si está sin leer, sí va');
  ok(T.esTandaSinRespuesta({ tomado: true, no_leido: false, creado_en: t0 }, [tanda1]) === false, 'si alguien del equipo la tomó, sí va');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: new Date('2026-12-10T15:00:00Z').toISOString() }, [tanda1]) === false, 'una conversación que ya existía antes del envío nunca se esconde');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, [{ de: 'humano', plantilla: 'saludo_casa_precis', ts: t1 }], { plantilla: 'saludo_casa_precis' }) === false, 'el saludo que manda una persona del equipo sí va');
  ok(T.esTandaSinRespuesta({ tomado: false, no_leido: false }, [tanda1]) === false && T.esTandaSinRespuesta({ tomado: false, no_leido: false, creado_en: t0 }, []) === false, 'si falta un dato, no se esconde nada');

  console.log(fallos ? `\n${fallos} prueba(s) fallaron\n` : '\nTodo bien\n');
  process.exit(fallos ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
