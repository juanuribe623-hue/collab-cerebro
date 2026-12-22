/**
 * Pruebas del ahorro de API del 21 de diciembre de 2026.
 *
 * El asistente era lo que mas gastaba porque el guion y la base de
 * conocimiento (unos 31.000 caracteres en Casa Precis) viajaban completos y a
 * precio pleno en cada llamada. Ahora el guion va en dos bloques marcados
 * para que Claude los guarde en cache.
 *
 * Lo que aqui se cuida, en orden de importancia:
 *
 *  1. Que el modelo lea EXACTAMENTE el mismo texto que antes. El cache no
 *     puede cambiar ni una letra de lo que contesta el asistente.
 *  2. Que si la API rechaza la marca de cache, la persona igual reciba
 *     respuesta.
 *  3. Que el medidor de consumo sume bien.
 *
 *   node probar-costo.js
 */
process.env.SUPABASE_URL         = process.env.SUPABASE_URL         || 'https://ejemplo.supabase.co';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'llave-de-mentira';
process.env.CLAUDE_API_KEY       = 'llave-de-mentira';
delete process.env.WHATSAPP_CACHE_PROMPT;

const { _test: T } = require('./routes/whatsapp');

let fallos = 0;
const ok = (c, msg) => { if (!c) { console.log('  FALLA  ' + msg); fallos++; } else console.log('  ok     ' + msg); };

const AHORA = new Date('2026-12-21T15:00:00-05:00');
const CFG = {
  company_id: 'empresa-1', nombre_bot: 'Pris', nombre_humano: 'Gabi',
  system_prompt: 'Eres Pris, de Casa Precis.\nAtiendes por WhatsApp.',
  base_conocimiento: 'Horario de la 79: lunes a sábado.\nCambios: 30 días.',
  horario: { modo: 'siempre' },
};
const ORIGEN = T.origenParaElAsistente
  ? null   /* el origen real se arma con la ficha del anuncio; aqui basta el caso sin anuncio y uno a mano */
  : null;
const DE_PAUTA = { tipo: 'ad', titular: 'Lo que llegó esta semana', cuerpo: 'Piezas nuevas en la 79', anuncioId: '120252111241190615' };

(async () => {
  console.log('\nEl modelo lee el mismo texto que antes');

  for (const [nombre, cfg, origen, extra] of [
    ['sin anuncio', CFG, ORIGEN, ''],
    ['con anuncio', CFG, DE_PAUTA, ''],
    ['cuando la persona dijo que no', CFG, DE_PAUTA, '\nEN ESTE MENSAJE: la persona acaba de decirte que no.'],
    ['sin base de conocimiento', { ...CFG, base_conocimiento: null }, ORIGEN, ''],
    ['sin guion guardado (usa el de base)', { ...CFG, system_prompt: null }, ORIGEN, ''],
  ]) {
    const antes = T.armarSystem(cfg, origen, AHORA) + extra;
    const bloques = T.systemEnBloques(cfg, origen, extra, AHORA);
    ok(Array.isArray(bloques) && T.textoDelSystem(bloques) === antes, `${nombre}: los bloques pegados son, letra por letra, el guion de siempre`);
  }

  console.log('\nDonde se marca el cache');

  const b = T.systemEnBloques(CFG, DE_PAUTA, '', AHORA);
  ok(b.length === 2 && b.every(x => x.type === 'text' && x.text.length > 0), 'son dos bloques de texto, ninguno vacio');
  ok(b[0].cache_control.type === 'ephemeral' && b[0].cache_control.ttl === '1h', 'el guion fijo se guarda una hora');
  ok(b[1].cache_control.type === 'ephemeral' && !b[1].cache_control.ttl, 'lo que cambia con la hora y el anuncio se guarda cinco minutos');
  ok(b[0].text.startsWith('Eres Pris, de Casa Precis.') && !/DE DÓNDE VIENE/.test(b[0].text) && !/BASE DE CONOCIMIENTO/.test(b[0].text),
     'el primer bloque no lleva nada del anuncio ni de la hora: sirve para todos los chats');
  const otroChat = T.systemEnBloques(CFG, null, '', new Date('2026-12-22T09:00:00-05:00'));
  ok(otroChat[0].text === b[0].text, 'otro chat, otro dia y sin anuncio: el primer bloque es identico (por eso se reusa)');
  const mismoChat = T.systemEnBloques(CFG, DE_PAUTA, '', new Date(AHORA.getTime() + 20000));
  ok(JSON.stringify(mismoChat) === JSON.stringify(b), 'el mismo chat veinte segundos despues manda exactamente lo mismo (las llamadas de la busqueda leen de cache)');

  process.env.WHATSAPP_CACHE_PROMPT = '0';
  const apagado = T.systemEnBloques(CFG, DE_PAUTA, '', AHORA);
  ok(typeof apagado === 'string' && apagado === T.armarSystem(CFG, DE_PAUTA, AHORA), 'con WHATSAPP_CACHE_PROMPT=0 se manda el texto corrido de siempre');
  delete process.env.WHATSAPP_CACHE_PROMPT;

  console.log('\nSi la API rechaza la marca de cache, igual se contesta');

  const pedidos = [];
  const responder = (status, cuerpo) => ({ ok: status < 300, status,
    json: async () => cuerpo, text: async () => (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)) });
  const BUENA = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hola' }],
                  usage: { input_tokens: 400, cache_creation_input_tokens: 9000, cache_read_input_tokens: 0, output_tokens: 80,
                           cache_creation: { ephemeral_5m_input_tokens: 5000, ephemeral_1h_input_tokens: 4000 } } };

  let plan = [];
  global.fetch = async (url, opts) => {
    pedidos.push(JSON.parse(opts.body));
    return plan.shift();
  };
  const silencio = console.error; console.error = () => {};
  const log = console.log; console.log = () => {};

  plan = [responder(400, { error: { message: 'system.0.cache_control.ttl: Extra inputs are not permitted' } }), responder(200, BUENA)];
  let r = await T.llamarClaude(b, [{ role: 'user', content: 'Hola' }], [], 'empresa-x');
  console.log = log;
  ok(pedidos.length === 2 && Array.isArray(pedidos[0].system) && typeof pedidos[1].system === 'string', 'el primer intento va con cache; al rechazo, se repite como texto corrido');
  ok(pedidos[1].system === T.textoDelSystem(b), 'y ese texto es el mismo guion completo');
  ok(r.content[0].text === 'Hola', 'la persona recibe su respuesta');

  console.log = () => {};
  pedidos.length = 0;
  plan = [responder(400, { error: { message: 'messages: text content blocks must be non-empty' } })];
  let error = null;
  try { await T.llamarClaude(b, [{ role: 'user', content: '' }], [], 'empresa-x'); } catch (e) { error = e; }
  console.log = log;
  ok(pedidos.length === 1 && error && /Claude 400/.test(error.message), 'un 400 por otra causa NO se reintenta: falla como fallaba antes');

  console.log = () => {};
  pedidos.length = 0;
  plan = [responder(529, 'overloaded')];
  error = null;
  try { await T.llamarClaude(b, [{ role: 'user', content: 'Hola' }], [], 'empresa-x'); } catch (e) { error = e; }
  console.log = log;
  ok(pedidos.length === 1 && error && /Claude 529/.test(error.message), 'una caida de la API tampoco se reintenta aqui');

  console.log = () => {};
  pedidos.length = 0;
  plan = [responder(200, BUENA)];
  await T.llamarClaude(b, [{ role: 'user', content: 'Hola' }], [{ name: 'x' }], 'empresa-x');
  console.log = log; console.error = silencio;
  ok(pedidos[0].model === 'claude-sonnet-4-6' && pedidos[0].max_tokens === 700 && pedidos[0].tools.length === 1 &&
     Object.keys(pedidos[0]).sort().join() === 'max_tokens,messages,model,system,tools',
     'el pedido es el de siempre: mismo modelo, mismo tope de respuesta, mismas herramientas, nada mas');

  console.log('\nEl medidor de consumo');

  T.USO.empresas.clear();
  console.log = () => {};
  const dia = new Date('2026-12-21T15:00:00-05:00');
  T.anotarUso('empresa-1', BUENA.usage, dia);
  T.anotarUso('empresa-1', { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000, output_tokens: 60 }, dia);
  T.anotarUso('empresa-1', { input_tokens: 300, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 10 }, new Date('2026-12-22T01:00:00-05:00'));
  T.anotarUso('empresa-2', { input_tokens: 77, output_tokens: 7 }, dia);
  T.anotarUso('empresa-1', null, dia);
  T.anotarUso('empresa-1', { input_tokens: 'basura' }, dia);
  console.log = log;
  const res = T.resumenDeUso('empresa-1');
  const d21 = res.dias.find(d => d.dia === '2026-12-21');
  const d22 = res.dias.find(d => d.dia === '2026-12-22');
  ok(d21 && d21.llamadas === 3 && d21.entrada === 900 && d21.cache_1h === 4000 && d21.cache_5m === 5000 && d21.cache_leida === 9000 && d21.salida === 140,
     'suma por dia cada medidor (y un dato raro cuenta como cero, no rompe)');
  ok(d22 && d22.cache_5m === 1000 && d22.cache_1h === 0, 'sin desglose, lo escrito se cuenta como de cinco minutos; y la 1 a. m. de Bogota es el dia siguiente');
  ok(d21.parte_leida_de_cache === '48%', 'dice que parte de lo leido salio de cache');
  const esperado = (900 * 3 + 5000 * 3.75 + 4000 * 6 + 9000 * 0.30 + 140 * 15) / 1e6;
  ok(Math.abs(d21.costo_usd - esperado) < 0.0001 && d21.sin_cache_usd > 0, 'el costo estimado usa el precio de cada medidor');
  ok(res.dias.every(d => !('empresa' in d)) && T.resumenDeUso('empresa-2').dias[0].entrada === 77 && T.resumenDeUso('otra').dias.length === 0,
     'cada empresa ve solo lo suyo');
  ok(!/Hola|Precis|Pris/.test(JSON.stringify(res)), 'el resumen son solo numeros: ningun texto de conversacion ni del guion');

  console.log(fallos ? `\n${fallos} FALLAS\n` : '\nTodo pasa.\n');
  process.exit(fallos ? 1 : 0);
})().catch(e => { console.error('La prueba revento:', e); process.exit(1); });
