/**
 * Pruebas de la traduccion de la pauta de Meta a la tabla curada.
 * 3 de diciembre de 2026.
 *
 * Lo que se protege aqui es UNA cosa: que nunca se puedan comparar peras con
 * manzanas. En noviembre el carrusel parecia costar 55 pesos por resultado y
 * los conjuntos de mensajes 2.856, y la conclusion obvia era mover todo el
 * presupuesto al carrusel. Era falso: el "resultado" del carrusel era un clic
 * y el de los otros una conversacion de WhatsApp.
 *
 * La defensa no es acordarse. Es que conversaciones, clics_enlace y
 * visitas_pagina sean columnas distintas y no exista ninguna columna que las
 * junte. Estas pruebas verifican que siga siendo asi.
 *
 *   node probar-pauta.js
 */
process.env.SUPABASE_URL         = process.env.SUPABASE_URL         || 'https://ejemplo.supabase.co';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'llave-de-mentira';

const { tiendaDe, objetivoDe, aFila, accion } = require('./routes/_meta_ads');
const { _test: sheets } = require('./routes/_sheets');

let fallos = 0;
const ok = (c, msg) => { if (!c) { console.log('  FALLA  ' + msg); fallos++; } else console.log('  ok     ' + msg); };

const EMPRESA = '00000000-0000-0000-0000-000000000001';

console.log('\nDe cual tienda es la campaña');

ok(tiendaDe('Casa Precis | Tienda Calle 79 | Octubre') === '79', 'la 79 se reconoce');
ok(tiendaDe('CP 109 Apertura') === '109', 'la 109 se reconoce');
ok(tiendaDe('Casa Precis Cartagena Ciudad amurallada') === 'cartagena', 'Cartagena se reconoce');
ok(tiendaDe('Claustro de Santo Domingo') === 'cartagena', 'la sede de Cartagena por su direccion tambien');
ok(tiendaDe('Black Month general') === 'sin definir',
   'una campaña sin sede queda marcada, no se le adivina una tienda');
ok(tiendaDe(null) === 'sin definir' && tiendaDe('') === 'sin definir', 'sin nombre no revienta');

/* Esta es la que importa: "Cartagena 79" tiene los dos numeros. Si ganara la
   79, la pauta de Cartagena se le cargaria a Bogota y el cruce con ventas
   quedaria mal para las dos sedes. */
ok(tiendaDe('CP Cartagena 79 diciembre') === 'cartagena',
   'si el nombre trae Cartagena y un numero de Bogota, gana Cartagena');

console.log('\nEl objetivo');

ok(objetivoDe('OUTCOME_TRAFFIC') === 'trafico', 'trafico');
ok(objetivoDe('LINK_CLICKS') === 'trafico', 'clics en el enlace es trafico');
ok(objetivoDe('MESSAGES') === 'mensajes', 'mensajes');
ok(objetivoDe('OUTCOME_ENGAGEMENT') === 'mensajes', 'interaccion cuenta como mensajes');
ok(objetivoDe('OUTCOME_AWARENESS') === 'alcance', 'reconocimiento es alcance');
ok(objetivoDe('ALGO_QUE_META_INVENTE') === 'otro',
   'un objetivo nuevo cae en otro, no se lo tragan los demas');

console.log('\nLas acciones de Meta');

const acciones = [
  { action_type: 'post_engagement', value: '231' },
  { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '4' },
  { action_type: 'landing_page_view', value: '35' },
];
ok(accion(acciones, 'onsite_conversion.messaging_conversation_started_7d') === 4,
   'se saca la conversacion iniciada');
ok(accion(acciones, 'landing_page_view') === 35, 'se saca la visita a la pagina');
ok(accion(acciones, 'no_existe') === 0, 'lo que no vino da cero');
ok(accion(null, 'x') === 0 && accion('no es lista', 'x') === 0,
   'si Meta no manda acciones no revienta');

console.log('\nLa fila curada: lo que de verdad protege de la mala lectura');

const conjuntoDeMensajes = aFila(EMPRESA, {
  date_start: '2026-12-02', ad_id: '120250481547760615',
  campaign_id: '1', campaign_name: 'Casa Precis | Tienda Calle 79 | Diciembre',
  adset_id: '2', adset_name: '79-A Contenido', ad_name: 'N1 El look completo',
  objective: 'OUTCOME_ENGAGEMENT',
  spend: '11221.37', impressions: '560', reach: '331', frequency: '1.691',
  inline_link_clicks: '8', actions: acciones,
});

ok(!('resultados' in conjuntoDeMensajes),
   'NO existe una columna resultados: es lo que hacia imposible comparar');
ok(conjuntoDeMensajes.conversaciones === 4, 'las conversaciones van en su propia columna');
ok(conjuntoDeMensajes.clics_enlace === 8, 'los clics van en otra');
ok(conjuntoDeMensajes.visitas_pagina === 35, 'y las visitas en otra');
ok(conjuntoDeMensajes.tienda === '79', 'la tienda sale del nombre de la campaña');
ok(conjuntoDeMensajes.objetivo === 'mensajes', 'el objetivo traducido');
ok(conjuntoDeMensajes.objetivo_meta === 'OUTCOME_ENGAGEMENT',
   'y el crudo de Meta se guarda igual, por si la traduccion falla');
ok(conjuntoDeMensajes.gasto === 11221.37, 'el gasto con dos decimales');
ok(conjuntoDeMensajes.frecuencia === 1.69, 'la frecuencia redondeada a dos');

const carrusel = aFila(EMPRESA, {
  date_start: '2026-12-02', ad_id: '999', campaign_name: 'CP 79 Carrusel',
  ad_name: 'Diseño colombiano', objective: 'OUTCOME_TRAFFIC',
  spend: '8125', impressions: '3540', reach: '1580', frequency: '2.24',
  inline_link_clicks: '147',
  actions: [{ action_type: 'landing_page_view', value: '35' }],
});

ok(carrusel.conversaciones === 0,
   'el carrusel de trafico no reporta conversaciones: queda en cero, no en nulo');
ok(carrusel.clics_enlace === 147, 'sus 147 clics estan donde corresponde');

/* La prueba de la trampa de noviembre: el carrusel y el conjunto de mensajes
   no tienen ningun campo en comun que se pueda dividir por el gasto. */
const campoComun = ['conversaciones', 'clics_enlace', 'visitas_pagina']
  .filter(c => conjuntoDeMensajes[c] > 0 && carrusel[c] > 0);
ok(!campoComun.includes('conversaciones'),
   'no hay un numero unico que mezcle conversaciones con clics entre los dos');

console.log('\nLo que falta se nota, no se adivina');

const sinNada = aFila(EMPRESA, { date_start: '2026-12-01', ad_id: '7' });
ok(sinNada.gasto === 0 && sinNada.alcance === 0 && sinNada.conversaciones === 0,
   'una fila vacia da ceros, nunca NaN, que en Looker se ve como texto roto');
ok(sinNada.tienda === 'sin definir', 'y la tienda queda sin definir');
ok(sinNada.campana === null, 'lo que no vino queda nulo, no en cadena vacia');

console.log('\nEl id de la hoja de Google antes de meterlo en una URL');

ok(sheets.idValido('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms') === true,
   'un id de hoja normal pasa');
ok(sheets.idValido('corto') === false, 'algo muy corto no pasa');
ok(sheets.idValido('1Bxi/../../etc/passwd') === false, 'con barras no pasa');
ok(sheets.idValido('1Bxi?alt=json&x=y') === false, 'con query no pasa');
ok(sheets.idValido('') === false && sheets.idValido(null) === false, 'vacio no pasa');

console.log('\nEl conversor del archivo exportado de Meta (4 de diciembre de 2026)');

/* Es el puente mientras llega el permiso de lectura: alguien exporta de Meta,
   esto lo deja con las mismas columnas que despues escribe el robot. */
const conv = require('./convertir-export-meta');
const { COLUMNAS_HOJA } = require('./routes/_meta_ads');

ok(conv.ENCABEZADOS === COLUMNAS_HOJA,
   'el conversor y el robot escriben las mismas columnas, de una sola definicion');
ok(!COLUMNAS_HOJA.includes('resultados'), 'y entre ellas no existe "resultados"');

const exportado = [
  '"Nombre de la campaña","Nombre del conjunto de anuncios","Nombre del anuncio","Día","Objetivo","Importe gastado (COP)","Alcance","Frecuencia","Clics en el enlace","Conversaciones con mensajes iniciadas","Visitas a la página de destino"',
  '"CP 79 Contenido Nov 2026","79-A Contenido","N1 El look completo","2026-12-02","Interacción","11221.37","331","1.691843","8","4",""',
  '"CP 79 Carrusel Producto Nov 2026","79-D Carrusel","Carrusel, diseño colombiano","2026-12-02","Tráfico","8125","1580","2.24","147","","35"',
  '"CP Cartagena Nov 2026","CTG-A","N5 Ciudad amurallada","2026-12-01","Interacción","8005.6","150","2.86","3","1",""',
  '"","","","","","27351.97","2061","","158","5","35"',
].join('\n');
const r = conv.convertir(exportado);

ok(r.filas.length === 3, 'salen las tres filas de anuncios');
ok(r.saltadas === 1, 'la fila de totales de Meta no entra como si fuera un anuncio');
const n1 = r.filas.find(f => f[4] === 'N1 El look completo');
ok(n1[1] === '79' && n1[5] === 'mensajes', 'la tienda y el objetivo quedan igual que por el robot');
ok(n1[6] === 11221.37 && n1[9] === 4 && n1[11] === 8, 'gasto, conversaciones y clics en su columna');
const car = r.filas.find(f => f[4] === 'Carrusel, diseño colombiano');
ok(car, 'un nombre de anuncio con coma adentro no parte la fila');
ok(car[5] === 'trafico' && car[9] === 0 && car[11] === 147 && car[12] === 35,
   'el carrusel: cero conversaciones, 147 clics, 35 visitas');
ok(r.filas[0][0] >= r.filas[2][0], 'ordenado del dia mas reciente al mas viejo');

console.log('\nNumeros en los dos idiomas');
ok(conv.decimal('11221.37') === 11221.37, 'punto decimal');
ok(conv.decimal('11.221,37') === 11221.37, 'miles con punto y decimal con coma');
ok(conv.decimal('11,221.37') === 11221.37, 'miles con coma y decimal con punto');
ok(conv.decimal('16.700') === 16700, 'dieciseis mil setecientos, no dieciseis coma siete');
ok(conv.decimal('1,87') === 1.87, 'la frecuencia con coma decimal');
ok(conv.decimal('1.691843') === 1.691843, 'una frecuencia con muchos decimales no se toma por miles');
ok(conv.decimal('') === 0 && conv.decimal('n/a') === 0, 'vacio da cero');
ok(conv.entero('1.580') === 1580 && conv.entero('1,580') === 1580, 'el alcance sin separadores');
ok(conv.fechaIso('02/12/2026') === '2026-12-02', 'una fecha que paso por Excel vuelve a su forma');

console.log('\nCuando el archivo viene mal exportado, se dice que falta');
let msj = '';
try { conv.convertir('"Nombre de la campaña","Importe gastado"\n"X","5"\n'); } catch (e) { msj = e.message; }
ok(msj.includes('Día') && msj.includes('Nombre del anuncio'),
   'sin dia y sin anuncio no entrega un archivo a medias: explica que columnas faltan');

console.log('\nSeguridad: el nombre de un anuncio no puede volverse una formula');
const csv = conv.aCsv({ encabezados: ['a'], filas: [['=HYPERLINK("http://malo")'], ['+57 310'], ['normal']] });
ok(csv.includes('"\'=HYPERLINK'), 'lo que empieza con = queda como texto');
ok(csv.includes('"\'+57 310"'), 'lo que empieza con + tambien');
ok(csv.includes('"normal"'), 'y un texto normal no se toca');

console.log(fallos ? `\n${fallos} FALLAS\n` : '\nTodo pasa.\n');
process.exit(fallos ? 1 : 0);
