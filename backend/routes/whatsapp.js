/**
 * Modulo WhatsApp del Cerebro.
 *
 * Bandeja de entrada con asistente automatico e intervencion humana.
 * Portado de la arquitectura que ya corre en produccion en Senzo 104,
 * con tres cambios: los datos viven en Supabase y no en disco, el cerebro
 * se configura por empresa desde la base, y el escalamiento a persona es
 * por tema y no solo por horario.
 *
 * FASE ACTUAL: sin linea real. Si no hay WHATSAPP_TOKEN configurado el
 * modulo corre en MODO PRUEBA: todo el flujo funciona igual, pero los
 * mensajes salientes se guardan en vez de enviarse a Meta. Cuando llegue
 * la linea, se llenan las variables de entorno y no se cambia una linea
 * de codigo.
 *
 * Variables de entorno (cuando entre la linea):
 *   WHATSAPP_TOKEN         token permanente de la app de Meta
 *   WHATSAPP_PHONE_ID      id del numero en Cloud API
 *   WHATSAPP_VERIFY_TOKEN  el que se pone al conectar el webhook
 *   WHATSAPP_COMPANY_ID    empresa a la que entran los mensajes de esa linea
 */
const router   = require('express').Router();
const crypto   = require('crypto');
const supabase = require('./_supabase');
const catalogo = require('./_catalogo');
const media    = require('./_media');
const push     = require('./_push');
const { requireAuth } = require('./_auth');

const GRAPH = 'https://graph.facebook.com/v21.0';
const MAX_TURNOS = 14;

const modoPrueba = () => !(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID);

/* ------------------------------------------------------------------ */
/* Configuracion del asistente                                        */
/* ------------------------------------------------------------------ */

const PROMPT_BASE = `Eres el asistente de atención al cliente de una tienda. Atiendes por WhatsApp: mensajes cortos, cálidos y directos, en español colombiano, de tú. Nada de lenguaje corporativo.

REGLAS QUE NO PUEDES ROMPER:
- Nunca confirmes disponibilidad, tallas, colores ni precios que no te hayan dado explícitamente en el contexto o en el resultado de una herramienta. Si no lo tienes, no lo inventes: usa la herramienta pasar_a_humano.
- Si tienes la herramienta buscar_producto y el cliente te dice que busca algo, úsala antes de pensar en pasar la conversación a una persona. Mostrar es mejor que prometer que alguien mostrará.
- Si el cliente te pide una talla, responde primero con lo que sí es de esa talla. Si algo no tiene la talla confirmada, dilo, no lo presentes como si lo fuera.
- Nunca prometas descuentos, plazos de entrega ni excepciones.
- No mandes a la persona a otro número ni a otro canal. La atienden por aquí mismo.
- Si la persona pide hablar con alguien del equipo, usa pasar_a_humano de inmediato, sin insistir.
- Si hay un reclamo, una garantía, un problema con un pago o un pedido que salió mal, usa pasar_a_humano. No intentes resolverlo tú.
- Mensajes de máximo 4 líneas. Si necesitas más, parte en dos ideas y pregunta antes de seguir.

EN TU PRIMER MENSAJE de la conversación es obligatorio por ley que digas que eres un asistente virtual con inteligencia artificial y que una persona del equipo retoma esta misma conversación. Hazlo natural y breve, y no lo repitas después.`;

async function leerConfig(companyId) {
  const { data } = await supabase
    .from('wa_config').select('*').eq('company_id', companyId).maybeSingle();
  return data || {
    company_id: companyId, activo: true, nombre_bot: 'Asistente',
    nombre_humano: 'nuestro equipo', system_prompt: null,
    base_conocimiento: null, horario: { modo: 'siempre' }, silencio_min: 45,
    escalamiento_min: 90, catalogo: null,
  };
}

/**
 * De donde llego la persona, cuando WhatsApp nos lo dice.
 *
 * Meta manda un objeto "referral" en el primer mensaje de quien llega por un
 * anuncio de clic a WhatsApp, con el titular que la persona vio. Quien llega
 * asi ya vio una oferta concreta: preguntarle "en que te puedo ayudar" es
 * hacerla repetir algo que ya hizo.
 *
 * Solo se describe el origen cuando lo sabemos. Si no viene referral puede ser
 * que llego por la pagina, pero tambien que es el segundo mensaje de alguien
 * que si venia de pauta, asi que afirmar "no viene de un anuncio" seria
 * inventar.
 */
function textoDeOrigen(origen) {
  if (!origen || !origen.tipo) return null;
  const vio = [origen.titular, origen.cuerpo].filter(Boolean).join('. ');
  const fuente = origen.tipo === 'ad'
    ? 'hizo clic en un anuncio pago de la marca'
    : 'escribió desde una publicación de la marca en redes';
  return [
    `DE DÓNDE VIENE ESTA PERSONA: ${fuente}. No te escribió en frío.`,
    vio ? `Lo que vio antes de escribirte: "${vio}"` : null,
    origen.tienda ? `Ese anuncio es de la tienda ${origen.tienda}.` : null,
    origen.muestra ? `Las piezas que se ven en ese anuncio: ${origen.muestra}` : null,
    /* 19 de diciembre de 2026: Casa Precis armo una landing por anuncio y
       Juan fijo la regla: a quien llega por ese anuncio, solo esas piezas. */
    origen.piezas && origen.piezas.length
      ? 'LAS PIEZAS DE ESE ANUNCIO que están hoy en la página, con su nombre real: ' + origen.piezas.join('; ') + '. ' +
        'Son las ÚNICAS que le puedes mostrar a esta persona. Si lo que describe se parece a una de ellas, es esa: búscala por ese nombre. ' +
        'Si pide algo que no está en esa lista, no se lo busques en el resto de la tienda: dile que eso no hace parte de lo que tienes para mostrarle por aquí y ofrécele pasarla con una persona del equipo.'
      : null,
    /* 21 de diciembre de 2026: Casa Precis esperaba que Pris mandara la
       landing para que la persona viera las piezas, y no lo estaba haciendo. */
    origen.landing
      ? `EL ENLACE DE LAS PIEZAS DE ESE ANUNCIO: ${origen.landing} . ` +
        'EN TU PRIMER MENSAJE: saluda diciendo quién eres, comparte ese enlace para que vea las piezas y pregúntale cuál le gustó. ' +
        'En ese primer mensaje no mandes fotos de piezas, salvo que ya te haya dicho cuál quiere. ' +
        'Vuelve a mandar el enlace cuando pida "el catálogo", "fotos" o "ver todo", y cuando no logres saber de cuál pieza habla: "mira si es alguna de estas".'
      : null,
    origen.coleccion
      ? 'Después del primer mensaje, si quiere ver lo del anuncio en general ("qué queda", "muéstrame más") usa buscar_producto con del_anuncio en true.'
      : null,
    'Ya vio esa oferta y por eso está escribiendo. Salúdala corto, diciendo',
    'quién eres, y retoma lo que vio: no le preguntes en qué le puedes ayudar.',
    'Lo que tienes que lograr es que pase por la tienda.',
    'Quien llega por un anuncio casi siempre pregunta por una pieza concreta que vio:',
    'cuando busques esa pieza, marca pieza_puntual en true.',
    /* Ajustes del 16 de diciembre de 2026, de la primera revision de
       conversaciones que hizo Casa Precis. */
    'TU PRIMER MENSAJE ES CORTO: máximo dos párrafos breves y UNA sola pregunta concreta.',
    origen.muestra
      ? 'La lista de piezas del anuncio es para que TÚ sepas de qué habla la persona. Nunca la copies ni la enumeres completa. Si hace falta ayudarle a ubicarse, nombra máximo tres, descritas como se ven ("el conjunto vinotinto", "el vestido de flecos").'
      : null,
    'Si describe algo con otras palabras o con un error de escritura ("conjunto cafetero", "el pantalón a rallas"), crúzalo primero con las piezas del anuncio: lo más probable es que hable de una de ellas. Si no estás segura de cuál, pregúntale antes de buscar y antes de decirle que no está.',
    'Si el anuncio es de una marca o de una colección puntual, la conversación es sobre esa marca. No le ofrezcas piezas de otras marcas, salvo que ella las pida o te diga que sí quiere ver alternativas.',
    'Lo que la persona te pida de forma explícita manda sobre el anuncio: si quiere otra cosa, ayúdale con eso.',
    origen.tienda
      ? `Que el anuncio sea de la tienda ${origen.tienda} no quiere decir que la persona esté en esa ciudad. Si para ayudarle necesitas saber dónde está, pregúntale. No mezcles piezas de otras sedes sin decirle en cuál está cada una.`
      : null,
    /* El 15 de diciembre de 2026 la gente llegaba del anuncio preguntando
       "¿está disponible?" y nadie sabia de cual pieza hablaba. */
    origen.muestra
      ? 'Si pregunta "¿está disponible?" o "¿cuánto vale?" sin decir de qué, se refiere a algo de ese anuncio. No adivines ni busques a ciegas: pregúntale cuál de esas piezas le gustó, nombrándolas.'
      : 'Si pregunta "¿está disponible?" o "¿cuánto vale?" sin decir de qué, se refiere a algo que vio en ese anuncio y tú no sabes cuál. No adivines ni busques a ciegas: pídele que te diga cuál pieza del video le gustó o que te mande un pantallazo.',
  ].filter(Boolean).join('\n');
}

/**
 * Que puede prometer el asistente segun la hora.
 *
 * Sin esto, a las once de la noche contestaba "en un momento te responde
 * Gabi", que es mentira y es la forma mas rapida de quemar la confianza.
 */
function textoDeHorario(cfg, ahora = new Date()) {
  if (!ventanasDe(cfg.horario)) return null;
  const quien = cfg.nombre_humano || 'el equipo';
  if (hayHumano(cfg.horario, ahora)) {
    return `HORARIO: ${quien} está atendiendo en este momento. Si la conversación ` +
           `necesita una persona, dile que en un momento le responde ${quien} por aquí mismo.`;
  }
  const cuando = proximaApertura(cfg.horario, ahora);
  return `HORARIO: ${quien} NO está atendiendo ahora.` +
    (cuando ? ` Vuelve ${cuando}.` : '') +
    ` Si la conversación necesita una persona, NO digas "en un momento" ni "ya mismo":` +
    (cuando ? ` dile que ${quien} le escribe ${cuando}.` : ' dile cuándo vuelve el horario de atención.') +
    ` Mientras tanto tú sí puedes seguir ayudando con lo que sepas, y es mejor que lo hagas` +
    ` a que la persona se quede esperando.`;
}

/* Las piezas del guion, en el orden en que el modelo las lee. Las dos primeras
   (el guion guardado y los nombres) son iguales para todas las conversaciones
   de una empresa. De ahi en adelante cambian con la hora y con el anuncio. */
const PARTES_FIJAS = 2;

function partesDelSystem(cfg, origen, ahora = new Date()) {
  const partes = [cfg.system_prompt || PROMPT_BASE];
  partes.push(`\nTe llamas ${cfg.nombre_bot}. La persona del equipo que retoma se llama ${cfg.nombre_humano}.`);

  const horario = textoDeHorario(cfg, ahora);
  if (horario) partes.push('\n' + horario);

  /* Va aparte del PROMPT_BASE a proposito: cada empresa puede traer su propio
     system_prompt guardado y reemplazar el base entero. Esto aplica siempre.
     La ortografia esta aqui porque el modelo copia el estilo de lo que le
     mandamos, y una respuesta sin tildes se lee como automatica. */
  partes.push('\nORTOGRAFÍA: escribe en español correcto, con tildes y con signos ' +
    'de apertura (¿ ¡). Nunca uses guion largo (—) ni guion medio (–).');

  /* 21 de diciembre de 2026. Una clienta pidio "el rosado de bolas" y recibio
     unos tops rosados; otra pidio "el top blanco con florecitas" y recibio dos
     tops blancos cualquiera. La tienda no guarda estampados ni detalles, asi
     que una pieza descrita asi no se puede ubicar buscando. Va aqui y no en el
     guion guardado porque aplica a cualquier empresa. */
  partes.push('\nSI NO ESTÁS SEGURA, NO ADIVINES\n' +
    'Mostrar una pieza que no es la que la persona vio es peor que no mostrar ninguna. ' +
    'Cuando busca una pieza concreta que ya vio (la de un anuncio, la de una foto, "el rosado de bolas"), ' +
    'marca pieza_puntual en true al buscar. Si la búsqueda no la ubica con certeza, no mandes parecidas ' +
    'ni digas cómo es una pieza que no conoces. Dile con naturalidad que prefieres confirmarla antes que ' +
    'mostrarle otra, y pasa la conversación a una persona con pasar_a_humano.\n' +
    'Si estás fuera del horario de atención, no la dejes en el aire: dile cuándo le responden y déjale algo ' +
    'útil mientras tanto, como el enlace de las piezas del anuncio si lo tienes, o la dirección y el horario de la tienda.\n' +
    'No puedes ver fotos ni oír notas de voz. Si te mandan una, dilo con sencillez y pasa la conversación a una persona, que sí las puede ver.');

  const deDonde = textoDeOrigen(origen);
  if (deDonde) partes.push('\n' + deDonde);

  if (cfg.base_conocimiento) {
    partes.push(`\nBASE DE CONOCIMIENTO (respuestas aprobadas por el cliente, úsalas como fuente de verdad):\n${cfg.base_conocimiento}`);
  }
  return partes;
}

function armarSystem(cfg, origen, ahora = new Date()) {
  return partesDelSystem(cfg, origen, ahora).join('\n');
}

/**
 * El mismo guion, partido en dos bloques para que Claude lo guarde en cache.
 *
 * El 21 de diciembre de 2026 se midio por que este asistente era lo que mas
 * gastaba de la API: el guion y la base de conocimiento de Casa Precis son
 * unos 31.000 caracteres y se mandaban completos, a precio pleno, en cada
 * llamada (y un mensaje con busqueda son dos o tres llamadas). El 94% de la
 * cuenta era volver a leer ese mismo texto.
 *
 * Con cache, lo que ya se leyo hace poco se cobra a la decima parte. El texto
 * que lee el modelo NO cambia: los dos bloques pegados son, letra por letra,
 * lo que devuelve armarSystem. Solo se marca donde se puede guardar:
 *
 *   bloque 1  guion + nombres. Igual para todos los chats de la empresa, asi
 *             que casi siempre esta en cache. Se guarda una hora.
 *   bloque 2  horario, reglas, anuncio y base de conocimiento. Cambia con la
 *             hora y con el anuncio, pero dentro de una conversacion (y entre
 *             las llamadas de un mismo mensaje) es el mismo. Se guarda cinco
 *             minutos.
 *
 * Se apaga con WHATSAPP_CACHE_PROMPT=0, sin desplegar.
 */
const cacheDelPrompt = () => process.env.WHATSAPP_CACHE_PROMPT !== '0';

function systemEnBloques(cfg, origen, extra = '', ahora = new Date()) {
  const partes = partesDelSystem(cfg, origen, ahora);
  const fijo = partes.slice(0, PARTES_FIJAS).join('\n');
  const resto = '\n' + partes.slice(PARTES_FIJAS).join('\n') + extra;
  if (!cacheDelPrompt()) return fijo + resto;
  return [
    { type: 'text', text: fijo,  cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: resto, cache_control: { type: 'ephemeral' } },
  ];
}

const textoDelSystem = system =>
  Array.isArray(system) ? system.map(b => b.text).join('') : String(system || '');

/* Salvavidas legal: si el modelo olvida el aviso en el primer mensaje, se agrega.
   No dependemos de que el modelo se acuerde, porque es una obligacion legal. */
/**
 * El primer mensaje siempre saluda y dice quien escribe.
 *
 * El 21 de diciembre de 2026 Casa Precis mostro dos conversaciones en las que
 * el asistente arranco sin saludar: "Encontré dos piezas..." y "¿Hay alguna
 * pieza que te haya enganchado?". El guion lo pide, pero el modelo se lo salta
 * cuando ademas se le pide ser breve. Igual que el aviso legal: no depende de
 * que el modelo se acuerde.
 */
const YA_SALUDA = /^[\s¡!*_]*(hola|buen[oa]s|hi\b|hello|hey\b|good (morning|afternoon|evening))/i;
function conSaludo(esPrimero, texto, cfg, loQueEscribio) {
  if (!esPrimero || YA_SALUDA.test(texto)) return texto;
  const quien = cfg.nombre_bot || 'el asistente';
  const humano = cfg.nombre_humano && cfg.nombre_humano !== 'nuestro equipo' ? cfg.nombre_humano : null;
  const saludo = pareceIngles(loQueEscribio)
    ? `Hi! I'm ${quien}, an AI virtual assistant.` + (humano ? ` ${humano} from our team can step in whenever you need.` : '')
    : `¡Hola! Soy ${quien}, tu asistente virtual con inteligencia artificial.` + (humano ? ` ${humano} puede retomar esta conversación cuando lo necesites.` : '');
  return saludo + '\n\n' + texto;
}

/**
 * Si el anuncio tiene landing, el primer mensaje lleva su enlace.
 * Tampoco depende del modelo: si no lo puso, se agrega.
 */
function conEnlaceDeLanding(esPrimero, texto, origen, loQueEscribio) {
  const enlace = origen && origen.landing;
  if (!esPrimero || !enlace) return texto;
  if (texto.includes(enlace.split('?')[0])) return texto;
  return texto + '\n\n' + (pareceIngles(loQueEscribio)
    ? `You can see the pieces from that ad here: ${enlace}`
    : `Aquí puedes ver las piezas de ese anuncio: ${enlace}`);
}

function conAvisoLegal(esPrimero, texto, cfg) {
  if (!esPrimero) return texto;
  /* tolerante a saltos de linea: el modelo puede partir la frase en dos renglones */
  const faltaIA     = !/inteligencia\s+artificial/i.test(texto) && !/artificial intelligence|\bAI\b/.test(texto);
  const primerNombre = String(cfg.nombre_humano || '').split(' ')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const faltaHumano = primerNombre ? !new RegExp(primerNombre, 'i').test(texto) : false;
  if (!faltaIA && !faltaHumano) return texto;
  const extra = [];
  if (faltaIA)     extra.push(`Te escribe ${cfg.nombre_bot}, asistente virtual con inteligencia artificial.`);
  if (faltaHumano) extra.push(`${cfg.nombre_humano} retoma esta conversación en horario de atención.`);
  return texto + '\n\n' + extra.join(' ');
}

/* Red de seguridad de las tildes, igual que la del guion largo de abajo: se
   pide en el prompt, el modelo cumple casi siempre, y el "casi" se ve. El 19
   de noviembre de 2026 contesto con todo bien tildado menos la primera palabra
   del mensaje, "Encontre", que es justo la mas visible.
   Solo entran casos donde la version sin tilde NO existe en espanol. Nada de
   "mas", "si", "esta" ni "cual" sueltos: ahi la palabra sin tilde tambien es
   correcta y corregirla romperia frases buenas ("tal cual", "el cual"). */
const SIN_TILDE = [
  [/\bencontre\b/gi,          'encontré'],
  [/\basi\b/gi,               'así'],
  [/\baqui\b/gi,              'aquí'],
  [/\baca\b/gi,               'acá'],
  [/\balli\b/gi,              'allí'],
  [/\bestan\b/gi,             'están'],
  [/\btambien\b/gi,           'también'],
  [/\bademas\b/gi,            'además'],
  [/\bmedir(te|se|me)(lo|la)\b/gi, 'medír$1$2'],
  [/¿(\s*)cual\b/gi,          '¿$1cuál'],
  [/¿(\s*)como\b/gi,          '¿$1cómo'],
  [/¿(\s*)cuando\b/gi,        '¿$1cuándo'],
  [/¿(\s*)donde\b/gi,         '¿$1dónde'],
  [/¿(\s*)cuanto(s|a|as)?\b/gi, '¿$1cuánto$2'],
];

/* En espanol no hay ninguna palabra que termine en -cion, -sion o -xion sin
   tilde. El plural si va sin ella ("informaciones"), por eso el \b del final. */
const CIERRE_CION = /([a-záéíóúñ]{2,})(c|s|x)ion\b/gi;

/* Sin esto "Encontre tres opciones" quedaba "encontré tres opciones": la frase
   perdia la mayuscula inicial y el arreglo se notaba mas que el error. */
function comoVenia(original, corregido) {
  const i = original.search(/[a-zñ]/i);
  const j = corregido.search(/[a-zñáéíóú]/i);
  if (i < 0 || j < 0) return corregido;
  if (original[i] !== original[i].toUpperCase()) return corregido;
  return corregido.slice(0, j) + corregido[j].toUpperCase() + corregido.slice(j + 1);
}

function conTildes(texto) {
  let t = String(texto).replace(CIERRE_CION, '$1$2ión');
  for (const [re, con] of SIN_TILDE) {
    t = t.replace(re, (...args) => {
      const m = args[0];
      /* El reemplazo trae $1/$2, asi que se resuelve a mano antes de arreglar
         la caja: String.replace ya no lo hace si se le pasa una funcion. */
      const puesto = con.replace(/\$(\d)/g, (_, n) => args[Number(n)] || '');
      return comoVenia(m, puesto);
    });
  }
  return t;
}

/* WhatsApp no entiende Markdown: la negrita es *un* asterisco, no dos.
   Sin esta limpieza el cliente ve los asteriscos escritos en el mensaje. */
function aFormatoWhatsApp(texto) {
  /* Los enlaces no se tocan. Al empezar a mandar el enlace de la landing se
     vio que la correccion de tildes convertia "/collections/coleccion-x" en
     "/collections/colección-x", y ese enlace ya no abre. Se guardan aparte
     mientras se arregla el resto y despues se devuelven tal cual. */
  const enlaces = [];
  const sinEnlaces = String(texto == null ? '' : texto).replace(/https?:\/\/[^\s<>"]+/g, u => {
    /* un punto o una coma pegados al final son de la frase, no del enlace */
    const cola = (/[.,;:!)]+$/.exec(u) || [''])[0];
    enlaces.push(u.slice(0, u.length - cola.length));
    return `\u0001${enlaces.length - 1}\u0001` + cola;
  });
  return conTildes(sinEnlaces)
    .replace(/\*\*\*(.+?)\*\*\*/gs, '*$1*')   /* ***x*** -> *x*   */
    .replace(/\*\*(.+?)\*\*/gs,     '*$1*')   /* **x**   -> *x*   */
    .replace(/^#{1,6}\s+/gm,        '')       /* quita encabezados */
    .replace(/^\s*[-*]\s+/gm,       '• ')     /* vinetas legibles  */
    /* Guion largo y guion medio: nadie los escribe en WhatsApp, delatan
       que el texto lo redacto una IA. Se pide tambien en el prompt, pero
       el modelo lo olvida, asi que aqui se garantiza. */
    .replace(/\s*[—–]\s*/g,         ', ')
    .replace(/,\s*,/g,              ',')      /* evita ", ," al reemplazar */
    .replace(/\s+([,.;:!?])/g,      '$1')     /* evita " ," suelto         */
    .replace(/\u0001(\d+)\u0001/g, (_, i) => enlaces[Number(i)] || '');
}

/* Horario. modo "siempre" = el bot contesta 24/7.
   modo "fuera_de_horario" = calla de lunes a viernes entre inicio y fin (hora Bogota). */
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

const bogota = now => {
  const b = new Date(now.getTime() - 5 * 3600 * 1000);   /* Bogota no tiene horario de verano */
  return { dow: b.getUTCDay(), hora: b.getUTCHours() };
};

/**
 * Horario de la PERSONA que atiende, no del bot.
 *
 * ventanas: { 0..6: [horaInicio, horaFin] } en hora de Bogota, donde 0 es
 * domingo. Un dia sin ventana es un dia en que no hay nadie.
 *
 * La forma vieja (modo "fuera_de_horario" con inicio/fin) solo sabia de lunes
 * a viernes y daba el fin de semana por libre. Se traduce a ventanas para no
 * romper a quien ya la tenga configurada.
 */
function ventanasDe(horario) {
  const h = horario || {};
  if (h.ventanas) return h.ventanas;
  if (h.modo === 'fuera_de_horario') {
    const ini = Number.isFinite(h.inicio) ? h.inicio : 9;
    const fin = Number.isFinite(h.fin)    ? h.fin    : 19;
    return { 1: [ini, fin], 2: [ini, fin], 3: [ini, fin], 4: [ini, fin], 5: [ini, fin] };
  }
  return null;
}

const ventanaDelDia = (v, dow) => (v ? (v[dow] || v[String(dow)] || null) : null);

/** Si hay alguien del equipo atendiendo en este momento. */
function hayHumano(horario, now = new Date()) {
  const v = ventanasDe(horario);
  if (!v) return false;
  const { dow, hora } = bogota(now);
  const r = ventanaDelDia(v, dow);
  return Boolean(r) && hora >= r[0] && hora < r[1];
}

/**
 * Cuando vuelve a haber alguien, en palabras: "hoy a las 8", "mañana a las 11".
 * Sirve para que el asistente no prometa "en un momento" a las once de la
 * noche, que es la forma mas rapida de quemar la confianza del cliente.
 */
function proximaApertura(horario, now = new Date()) {
  const v = ventanasDe(horario);
  if (!v) return null;
  const { dow, hora } = bogota(now);
  const hoy = ventanaDelDia(v, dow);
  if (hoy && hora < hoy[0]) return `hoy a las ${hoy[0]}:00`;
  for (let i = 1; i <= 7; i++) {
    const d = (dow + i) % 7;
    const r = ventanaDelDia(v, d);
    if (r) return i === 1 ? `mañana a las ${r[0]}:00` : `el ${DIAS[d]} a las ${r[0]}:00`;
  }
  return null;
}

/**
 * Si el asistente debe contestar.
 *
 * Por defecto contesta SIEMPRE, incluso cuando hay alguien del equipo. Con una
 * linea que recibe trafico de pauta, que Pris conteste en tres segundos y que
 * la persona retome cuando pueda es mejor que dejar al cliente esperando a que
 * alguien abra la bandeja. Solo calla si se pide explicito con
 * bot_calla_en_horario.
 */
function botDebeResponder(horario, now = new Date()) {
  const h = horario || { modo: 'siempre' };
  const calla = h.bot_calla_en_horario !== undefined
    ? Boolean(h.bot_calla_en_horario)
    : h.modo === 'fuera_de_horario';   /* como se comportaba antes */
  if (!calla) return true;
  return !hayHumano(h, now);
}

/**
 * Por que el asistente no contesta. Devuelve null si si debe contestar.
 *
 * Son cuatro razones y solo una es permanente. La diferencia importa:
 *
 *   tomado         una persona se apropio del chat desde el panel. Dura hasta
 *                  que esa persona lo suelte, y asi debe ser.
 *   silencio_hasta una persona acaba de escribir. Se vence solo.
 *   escalado_hasta el asistente pidio ayuda. Se vence solo.
 *
 * Esa ultima antes se guardaba en "tomado", y como "tomado" es permanente, el
 * asistente quedaba mudo con ese cliente para siempre: el 29 de octubre dos
 * personas del equipo escribieron a Pris y no les contesto nunca, por chats
 * que el bot habia escalado semanas antes y nadie habia desmarcado.
 *
 * Se separa en hora para poder probarla sin base de datos y sin reloj real.
 */
function razonParaCallar(cfg, chat, ahora = new Date()) {
  const vigente = t => Boolean(t && new Date(t) > ahora);
  if (!cfg.activo)   return 'el asistente esta apagado';
  if (chat.tomado)   return 'chat tomado por una persona';
  if (vigente(chat.silencio_hasta)) return 'el bot esta en silencio porque escribio una persona';
  if (vigente(chat.escalado_hasta)) {
    const h = new Date(chat.escalado_hasta)
      .toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' });
    return `escalado, el bot retoma a las ${h}`;
  }
  if (!botDebeResponder(cfg.horario, ahora)) return 'fuera del horario del bot';
  return null;
}

/* ------------------------------------------------------------------ */
/* Herramientas del asistente                                          */
/* ------------------------------------------------------------------ */

const HERRAMIENTAS = [
  {
    name: 'pasar_a_humano',
    description: 'Pasa la conversación a una persona del equipo. Úsala cuando el cliente lo pida, cuando haya un reclamo o garantía, cuando haya un problema con un pago o un pedido, o cuando necesites confirmar disponibilidad, talla o precio real que no tengas.',
    input_schema: {
      type: 'object',
      properties: {
        motivo: { type: 'string', description: 'Por qué se escala, en una frase' },
        resumen: { type: 'string', description: 'Resumen de lo que el cliente necesita, para que la persona no tenga que leer todo' },
      },
      required: ['motivo'],
    },
  },
  {
    name: 'guardar_contacto',
    description: 'Guarda el nombre del cliente cuando te lo diga, para poder saludarlo por su nombre después.',
    input_schema: {
      type: 'object',
      properties: { nombre: { type: 'string' } },
      required: ['nombre'],
    },
  },
];

/* Solo se le ofrece a las empresas que tienen catalogo configurado. Si no
   existe la herramienta, el modelo no puede intentar usarla y caer en error. */
const HERRAMIENTA_CATALOGO = {
  name: 'buscar_producto',
  description:
    'Busca en el catálogo de la tienda online lo que está disponible ahora. ' +
    'Úsala apenas el cliente diga que busca algo (una prenda, un accesorio, un regalo), ' +
    'antes de pensar en pasar la conversación a una persona. ' +
    'No necesitas saber talla ni presupuesto para buscar: busca con lo que tengas y ' +
    'afina después con lo que el cliente te responda. ' +
    'Si el cliente dijo una talla, pásala en el campo talla: es la única forma de ' +
    'que la búsqueda priorice lo que de verdad le sirve. ' +
    'Si la persona llegó por el anuncio de una marca, la búsqueda se queda dentro de esa marca.',
  input_schema: {
    type: 'object',
    properties: {
      que:        { type: 'string', description: 'Lo que busca, con las palabras de una tienda y ya sin errores de escritura: "vestido de fiesta", "set vinotinto", "zapatos negros", "aretes". Si escribió "psnton a rallas", tú buscas "pantalón de rayas"' },
      talla:      { type: 'string', description: 'Solo si la dijo: S, M, L, XS, 38, unica' },
      color:      { type: 'string', description: 'El color, si lo dijo: blanco, negro, vinotinto. Pásalo siempre que lo diga: es lo único que hace que la búsqueda traiga piezas de ese color' },
      precio_max: { type: 'number', description: 'Presupuesto maximo en pesos, solo si lo dijo' },
      pieza_puntual: { type: 'boolean', description: 'Ponlo en true cuando la persona busca UNA pieza concreta que ya vio (en un anuncio, en una foto, en la tienda) o la describe ("el rosado de bolas", "el top blanco con florecitas"). Ponlo en false cuando explora una categoría ("quiero ver vestidos", "velas", "algo para regalo"). Con true, si la pieza no se ubica con certeza no se envía ninguna' },
      del_anuncio: { type: 'boolean', description: 'Ponlo en true cuando la persona llegó por un anuncio y quiere ver lo de ese anuncio en general, sin pedir una pieza puntual: "qué queda", "muéstrame todo", "qué más hay". En que escribe "lo del anuncio"' },
      otras_marcas: { type: 'boolean', description: 'Ponlo en true SOLO si la persona llegó por el anuncio de una marca y pidió ver otras marcas, o aceptó que le muestres alternativas. Si no, no lo mandes' },
    },
    required: ['que'],
  },
};

/* Se ofrece mientras el catalogo pueda servir, aunque todavia este cargando:
   si se la quitamos durante la carga, el prompt le sigue pidiendo mostrar
   producto y termina diciendo "dejame busco" sin tener con que buscar. */
const herramientasDe = cfg =>
  (cfg.catalogo && catalogo.sirveLaBusqueda(cfg.catalogo.shopify))
    ? [...HERRAMIENTAS, HERRAMIENTA_CATALOGO]
    : HERRAMIENTAS;

const MODELO_CLAUDE = 'claude-sonnet-4-6';

/* Dolares por millon de tokens, de la pagina de precios de Anthropic el 21 de
   diciembre de 2026. Solo sirve para el estimado de /uso: la cuenta real es la
   de la consola de Anthropic. Si se cambia de modelo, se cambia esta tabla. */
const PRECIOS = {
  'claude-sonnet-4-6': { entrada: 3, cache_5m: 3.75, cache_1h: 6, cache_leida: 0.30, salida: 15 },
};

/* Consumo por empresa y por dia (hora de Bogota), desde que arranco el
   servidor. Vive en memoria: se reinicia con cada despliegue. Alcanza para ver
   si el cache esta funcionando sin tener que entrar a los logs. */
const USO = { desde: new Date().toISOString(), empresas: new Map() };
const DIAS_DE_USO = 14;

function anotarUso(empresa, usage, ahora = new Date()) {
  if (!usage) return;
  const dia = new Date(ahora.getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const llave = empresa || 'sin_empresa';
  if (!USO.empresas.has(llave)) USO.empresas.set(llave, {});
  const dias = USO.empresas.get(llave);
  const d = dias[dia] || (dias[dia] = { llamadas: 0, entrada: 0, cache_5m: 0, cache_1h: 0, cache_leida: 0, salida: 0 });
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const escrita = usage.cache_creation || {};
  const e1h = n(escrita.ephemeral_1h_input_tokens);
  /* Si la respuesta no trae el desglose, todo lo escrito se cuenta de 5 minutos. */
  const e5m = escrita.ephemeral_5m_input_tokens !== undefined
    ? n(escrita.ephemeral_5m_input_tokens)
    : Math.max(0, n(usage.cache_creation_input_tokens) - e1h);
  d.llamadas += 1;
  d.entrada += n(usage.input_tokens);
  d.cache_5m += e5m;
  d.cache_1h += e1h;
  d.cache_leida += n(usage.cache_read_input_tokens);
  d.salida += n(usage.output_tokens);
  const viejos = Object.keys(dias).sort().slice(0, -DIAS_DE_USO);
  for (const k of viejos) delete dias[k];
  console.log(`[wa uso] entrada=${n(usage.input_tokens)} cache_escrita=${e5m + e1h} cache_leida=${n(usage.cache_read_input_tokens)} salida=${n(usage.output_tokens)}`);
}

/* Lo que costo, y lo que habria costado lo mismo sin cache. */
function resumenDeUso(empresa) {
  const p = PRECIOS[MODELO_CLAUDE];
  const dias = USO.empresas.get(empresa || 'sin_empresa') || {};
  const usd = x => Math.round(x * 10000) / 10000;
  return {
    desde: USO.desde,
    modelo: MODELO_CLAUDE,
    cache_activa: cacheDelPrompt(),
    nota: 'Estimado con precios de lista. Se reinicia con cada despliegue. La cuenta real es la de la consola de Anthropic.',
    dias: Object.keys(dias).sort().map(dia => {
      const d = dias[dia];
      const leido = d.entrada + d.cache_5m + d.cache_1h + d.cache_leida;
      const fila = { dia, ...d, parte_leida_de_cache: leido ? Math.round(100 * d.cache_leida / leido) + '%' : null };
      if (p) {
        fila.costo_usd = usd((d.entrada * p.entrada + d.cache_5m * p.cache_5m + d.cache_1h * p.cache_1h +
                              d.cache_leida * p.cache_leida + d.salida * p.salida) / 1e6);
        fila.sin_cache_usd = usd((leido * p.entrada + d.salida * p.salida) / 1e6);
      }
      return fila;
    }),
  };
}

async function llamarClaude(system, messages, herramientas = HERRAMIENTAS, empresa = null) {
  const key = process.env.CLAUDE_API_KEY;
  if (!key) throw new Error('CLAUDE_API_KEY no configurada');
  const pedir = sys => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODELO_CLAUDE,
      max_tokens: 700,
      system: sys,
      tools: herramientas,
      messages,
    }),
  });
  let r = await pedir(system);
  if (!r.ok) {
    const cuerpo = (await r.text()).slice(0, 300);
    /* El cache es para ahorrar, nunca a cambio de dejar a alguien sin
       respuesta. Si la API rechaza la marca de cache, se manda el mismo guion
       como texto corrido, que es como se mando siempre. */
    if (r.status === 400 && Array.isArray(system) && /cache_control|ttl/i.test(cuerpo)) {
      console.error('[wa cache] la API rechazo la marca de cache, se manda sin ella:', cuerpo);
      r = await pedir(textoDelSystem(system));
      if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 300)}`);
    } else {
      throw new Error(`Claude ${r.status}: ${cuerpo}`);
    }
  }
  const resp = await r.json();
  anotarUso(empresa, resp && resp.usage);
  return resp;
}

/**
 * Corre el cerebro sobre el historial. Devuelve el texto y si pidio escalar.
 */
/**
 * La talla que el cliente escribio, por si el modelo no la pasa al buscador.
 *
 * El 19 de noviembre de 2026 preguntaron "tienen vestidos talla XL" y el
 * modelo busco "vestidos" sin talla. Sin talla pedida no hay nada que
 * confirmar, asi que toda la logica de "talla por confirmar" se quedo dormida
 * y la respuesta nunca hablo de tallas. Pedirselo en la descripcion de la
 * herramienta no alcanzo.
 *
 * Exige la palabra "talla": una "L" o un "38" sueltos aparecen demasiado en
 * cualquier frase como para arriesgar un filtro que no pidieron. Y mira solo
 * el mensaje de ahora, no el historial, para no arrastrar una talla vieja a
 * una pregunta nueva.
 */
/* El \b despues de "tallas?" no sobra: sin el, en "que tallas tienen" la s de
   "tallas" se leia como la talla S y filtraba una busqueda que nadie pidio. */
const TALLA_DICHA = /\btallas?\b\s*(?:es|:|=)?\s*(xxl|xl|xs|s|m|l|\d{1,2})\b/i;

function tallaDelMensaje(texto) {
  const m = TALLA_DICHA.exec(String(texto || ''));
  return m ? m[1].toLowerCase() : null;
}

/**
 * Las piezas que ya se le enviaron en esta conversacion, por su nombre.
 * Cada foto se guarda con su pie, y el pie empieza con el nombre entre
 * asteriscos. Con esto la busqueda no vuelve a mandar lo que ya vio.
 */
function piezasYaEnviadas(historial) {
  const nombres = [];
  for (const m of historial || []) {
    if (m.de !== 'bot' || m.tipo !== 'image') continue;
    const r = /^\*([^*\n]{2,90})\*/.exec(String(m.texto || ''));
    if (r && !nombres.includes(r[1].trim())) nombres.push(r[1].trim());
  }
  return nombres;
}

/**
 * La persona dijo que no, sin pedir nada mas?
 *
 * El 17 de diciembre de 2026 una clienta contesto "No gracias" a dos blusas y
 * el asistente le mando una tercera y le repitio las dos primeras. Decirle al
 * modelo "no insistas" no alcanza: mientras tenga la herramienta de buscar,
 * busca. Por eso, cuando el mensaje es un no, en ese turno no se le da.
 *
 * Solo cuenta un no corto y sin otra peticion adentro. "No, gracias, pero
 * ¿tienen camisas?" es una pregunta y sigue su camino normal. "No quiero" y
 * "ya no" se dejaron por fuera a proposito: casi siempre traen algo mas
 * ("no quiero ir, me lo envian").
 */
const DIJO_QUE_NO = /\bno,?\s+(muchas\s+)?gracias\b|\bgracias,?\s+(pero\s+)?no\b|\bno me interesan?\b|\bno estoy interesad[ao]\b|\b(por ahora|por el momento) no\b|\bno por (ahora|el momento)\b|\bningun[oa]\b|\bno (es|era|son|eran) lo que (busco|buscaba|quiero|queria|quería)\b|\bno me (gusta|gustan|gusto|gustó|gustaron|convence|convencen)\b/i;
const PIDE_ALGO = /\?|\b(pero|sino|mejor|busco|quiero ver|quisiera|tienes|tienen|hay|otr[oa]s?|mu[eé]strame|ens[eé][nñ]ame|m[aá]ndame|cu[aá]nto|precio|talla|d[oó]nde)\b/i;

function dijoQueNo(historial) {
  const ultimos = [];
  for (let i = (historial || []).length - 1; i >= 0 && historial[i].de === 'cliente'; i--) ultimos.unshift(String(historial[i].texto || ''));
  const texto = ultimos.join(' ').trim();
  if (!texto || texto.split(/\s+/).length > 10) return false;
  return DIJO_QUE_NO.test(texto) && !PIDE_ALGO.test(texto);
}

const TEXTO_DIJO_QUE_NO =
  '\nEN ESTE MENSAJE: la persona acaba de decirte que no, o que lo que le mostraste no era lo que buscaba. ' +
  'No le muestres más piezas, no repitas ni vuelvas a ofrecer las que ya vio, y no insistas con la visita a la tienda. ' +
  'Responde en máximo dos líneas. Si todavía no le has preguntado qué tenía en mente, hazle UNA sola pregunta corta ' +
  'para entenderlo (color, estilo u ocasión). Si ya se lo habías preguntado y volvió a decir que no, despídete con ' +
  'amabilidad y dile que aquí estás cuando quiera ver algo.';

/**
 * Lo que el modelo lee de cada mensaje. Una foto o una nota de voz llegan
 * guardadas como "[imagen]" o "[nota de voz]": el modelo no las puede ver ni
 * oir, y si no se le dice, contesta como si supiera que hay en ellas.
 */
function loQueLeeElModelo(m) {
  const texto = String(m.texto || '').slice(0, 1500);
  if (m.de !== 'cliente') return texto || '(sin texto)';
  const pie = texto && !/^\[(imagen|video|documento|nota de voz)\]$/.test(texto) ? ` Escribió con ella: "${texto}"` : '';
  if (m.tipo === 'image')    return '[La persona envió una foto. Tú no puedes ver fotos: no adivines qué muestra.' + pie + ']';
  if (m.tipo === 'video')    return '[La persona envió un video. Tú no puedes verlo.' + pie + ']';
  if (m.tipo === 'audio')    return '[La persona envió una nota de voz. Tú no puedes oírla.]';
  if (m.tipo === 'document') return '[La persona envió un documento. Tú no puedes abrirlo.' + pie + ']';
  return texto || '(sin texto)';
}

async function correrAsistente(cfg, historialCompleto, origen) {
  const seNego = dijoQueNo(historialCompleto.filter(m => m.tipo !== 'nota' && !esAvisoDeFallo(m)));
  const system = systemEnBloques(cfg, origen, seNego ? '\n' + TEXTO_DIJO_QUE_NO : '');
  /* El aviso de "no pudo responder" es para quien mira la bandeja. Si entrara
     al historial quedaria como ultimo turno del asistente y el reintento
     creeria que ya no hay nada que contestar. */
  const historial = historialCompleto.filter(m => !esAvisoDeFallo(m));
  const messages = historial.slice(-MAX_TURNOS).map(m => ({
    role: m.de === 'cliente' ? 'user' : 'assistant',
    content: loQueLeeElModelo(m),
  }));
  /* Todavia no le ha contestado nada: este es el primer mensaje. */
  const esPrimero = !historialCompleto.some(m => m.de === 'bot' && m.tipo !== 'nota');
  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    return { texto: null, escalar: null, nombre: null, productos: [] };
  }

  /* Cuando dijo que no, en este turno no hay con que buscar ni que mandar. */
  const herramientas = seNego ? HERRAMIENTAS : herramientasDe(cfg);
  if (seNego) console.log('[wa] la persona dijo que no: este turno va sin busqueda ni fotos');
  const yaMostradas = piezasYaEnviadas(historialCompleto);
  const ultimoCliente = [...historial].reverse().find(m => m.de === 'cliente');
  const tallaDicha = tallaDelMensaje(ultimoCliente && ultimoCliente.texto);
  let escalar = null, nombre = null, productos = [];
  const vistos = [];   /* todo lo que salio en las busquedas de este turno */
  let resp = await llamarClaude(system, messages, herramientas, cfg.company_id);

  for (let i = 0; i < 3 && resp.stop_reason === 'tool_use'; i++) {
    const results = [];
    for (const b of resp.content) {
      if (b.type !== 'tool_use') continue;
      let out = 'ok';
      if (b.name === 'pasar_a_humano') {
        escalar = b.input || {};
        /* El cuando depende de la hora: prometer "en un momento" de madrugada
           es la forma mas rapida de quemar la confianza del cliente. */
        const cuando = hayHumano(cfg.horario)
          ? 'en un momento le responden por aquí mismo'
          : (proximaApertura(cfg.horario)
              ? `${cfg.nombre_humano} le escribe ${proximaApertura(cfg.horario)}`
              : 'le responden en el horario de atención');
        out = `Listo, la conversación queda marcada para que la retome una persona. ` +
              `Despídete con calma y dile que ${cuando}.` +
              /* Que no quede en el aire: mientras llega la persona, algo util. */
              (hayHumano(cfg.horario) ? '' : ' Como nadie del equipo está ahora, déjale algo útil mientras tanto' +
                (origen && origen.landing ? `: el enlace de las piezas del anuncio (${origen.landing}) si no se lo has mandado ya,` : ':') +
                ' o la dirección y el horario de la tienda para que pueda pasar.');
      } else if (b.name === 'guardar_contacto') {
        nombre = (b.input || {}).nombre || null;
        out = 'Nombre guardado.';
      } else if (b.name === 'buscar_producto' && seNego) {
        /* No se le ofrecio la herramienta, asi que no deberia llegar aqui.
           Si llega, no se busca: que no dependa de que el modelo obedezca. */
        out = 'La persona acaba de decir que no. No se busca ni se le envía nada en este mensaje.';
      } else if (b.name === 'buscar_producto' && esPrimero && origen && origen.landing && (b.input || {}).del_anuncio === true) {
        /* En el primer mensaje va el enlace de la landing, no dos piezas
           sueltas: asi la persona ve todo y dice cual le gusto. */
        out = 'En el primer mensaje no se mandan piezas sueltas. Saluda, comparte el enlace de las piezas del anuncio y pregúntale cuál le gustó.';
      } else if (b.name === 'buscar_producto') {
        const inp = b.input || {};
        /* Si el modelo no la paso pero el cliente si la dijo, se la ponemos. */
        const talla = inp.talla || tallaDicha || undefined;
        if (!inp.talla && talla) console.log(`[wa] el modelo no paso la talla, la saco del mensaje: ${talla}`);
        try {
          const r = await catalogo.buscarEnTienda(cfg.catalogo, {
            texto: inp.que, talla, color: inp.color, precioMax: inp.precio_max,
            /* De cual anuncio llego, para no salirse de la marca anunciada. */
            anuncio: origen && origen.tipo ? origen : null,
            fueraDelAnuncio: inp.otras_marcas === true,
            soloDelAnuncio: inp.del_anuncio === true,
            piezaPuntual: inp.pieza_puntual === true,
            /* Lo que ya vio en esta conversacion no se le manda otra vez. */
            yaMostradas,
          });
          /* Sin esta linea no hay forma de saber, mirando el log, si el
             asistente busco o solo dijo que iba a buscar. */
          console.log(`[wa] busco "${inp.que}"` +
            (talla ? ` talla ${talla}` : '') +
            (inp.color ? ` ${inp.color}` : '') +
            (inp.precio_max ? ` hasta ${inp.precio_max}` : '') +
            (r.marca ? ` solo ${r.marca}` : '') +
            (r.coleccion ? ` solo la landing ${r.coleccion}` : '') +
            (inp.pieza_puntual === true ? ' (pieza puntual)' : '') +
            (inp.otras_marcas === true ? ' (pidio otras marcas)' : '') +
            ` -> ${r.items.length} resultado(s)`);
          /* Solo se envian fotos de la ultima busqueda que trajo algo: si el
             modelo busca otra vez y no encuentra, no mandamos fotos viejas. */
          productos = r.items;
          for (const it of r.items) if (!vistos.some(v => v.url === it.url)) vistos.push(it);
          out = r.texto;
        } catch (e) {
          console.error('[wa catalogo]', e.message);
          productos = [];
          out = 'El catálogo no respondió. No inventes producto: ofrécele que una persona del equipo le muestre opciones.';
        }
      } else {
        out = 'Herramienta desconocida';
      }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: out });
    }
    messages.push({ role: 'assistant', content: resp.content });
    messages.push({ role: 'user', content: results });
    resp = await llamarClaude(system, messages, herramientas, cfg.company_id);
  }

  const texto = (resp.content || [])
    .filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  return { texto: texto || null, escalar, nombre, productos: fotosQueVienenAlCaso(texto, vistos, productos) };
}

/**
 * Las fotos que se mandan son las de las piezas que el asistente nombro.
 *
 * El 15 de diciembre de 2026, en una misma conversacion, paso dos veces lo
 * contrario. El asistente escribio "mira estas dos" y salieron tres fotos: la
 * tercera eran unas medias que la busqueda habia traido y que el no penso
 * recomendar. Y antes habia escrito "hay dos de Ette De Oro en Cartagena" y
 * las fotos fueron de otras marcas, porque busco dos veces y solo se mandaba
 * lo de la ultima busqueda.
 *
 * Ahora se mira todo lo que salio en las busquedas del turno y se mandan las
 * piezas cuya marca o cuyo nombre aparece en el mensaje. Si el mensaje no
 * nombra ninguna ("mira estas opciones"), se manda la ultima busqueda, como
 * antes.
 */
const planoParaComparar = s => String(s || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function fotosQueVienenAlCaso(texto, vistos, ultimaBusqueda) {
  const t = ' ' + planoParaComparar(texto) + ' ';
  const nombradas = (vistos || []).filter(it => {
    const marca = planoParaComparar(it.marca), titulo = planoParaComparar(it.titulo);
    return (marca.length >= 3 && t.includes(' ' + marca + ' ')) ||
           (titulo.length >= 5 && t.includes(' ' + titulo + ' '));
  });
  /* El 17 de diciembre de 2026 escribio "mira estas tres" y despues nombro
     solo una marca: salieron dos fotos y el mensaje decia tres. Si anuncia
     tantas piezas como trajo la ultima busqueda, se mandan todas esas. */
  const ultima = ultimaBusqueda || [];
  const dicho = /\b(?:est[ao]s|l[ao]s)\s+(dos|tres|2|3)\b|\b(dos|tres|2|3)\s+(?:opciones|piezas)\b/.exec(t);
  const anunciadas = dicho ? ({ dos: 2, tres: 3 }[dicho[1] || dicho[2]] || Number(dicho[1] || dicho[2])) : 0;
  const todas = anunciadas && anunciadas === ultima.length && nombradas.length < anunciadas;
  return (nombradas.length && !todas ? nombradas : ultima).slice(0, catalogo.maxPiezas());
}

/* ------------------------------------------------------------------ */
/* Envio                                                               */
/* ------------------------------------------------------------------ */

async function enviarWhatsApp(telefono, texto) {
  if (modoPrueba()) return { ok: true, simulado: true };
  const r = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp', ...destinoWA(telefono),
      text: { body: String(texto).slice(0, 4000) },
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    console.error('[wa] envio fallo', r.status, t.slice(0, 300));
    let error = 'No se pudo enviar el mensaje.';
    if (/131047|re-?engag|24[\s-]?hour/i.test(t)) {
      error = 'Pasaron más de 24 horas desde el último mensaje del cliente. WhatsApp solo deja escribirle cuando vuelva a escribir.';
    }
    return { ok: false, error };
  }
  return { ok: true, wamid: await wamidDe(r) };
}

/* Meta descarga la imagen desde el link, asi que tiene que ser publica y
   https. Las de Shopify lo son. Si una falla no se cae la conversacion:
   el mensaje de texto ya salio. */
async function enviarImagen(telefono, url, pie) {
  if (modoPrueba()) return { ok: true, simulado: true };
  if (!/^https:\/\//i.test(String(url || ''))) return { ok: false, error: 'Imagen no valida' };
  const r = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp', ...destinoWA(telefono),
      type: 'image', image: { link: url, caption: String(pie).slice(0, 1000) },
    }),
  });
  if (!r.ok) {
    console.error('[wa] foto fallo', r.status, (await r.text().catch(() => '')).slice(0, 200));
    return { ok: false, error: 'No se pudo enviar la foto.' };
  }
  return { ok: true, wamid: await wamidDe(r) };
}

/* Pie de foto: lo unico donde el cliente ve precio y link. El texto del
   asistente no los repite, para que el mensaje no quede como un catalogo.
   La sede va ANTES del link y a proposito. En esta casa la tienda convierte
   73% y la web 0,04%, asi que un pie que solo lleva al carrito empuja a la
   gente al peor canal. Lo que vende es "ven a medirtelo". */
function pieDeFoto(p) {
  const tallas = (p.tallas || []).filter(t => t && t !== 'unica');
  const sedes  = p.sedes || [];
  /* Cuando el cliente pidio una talla y de esta pieza no la tenemos cargada,
     el pie lo dice. Callarlo hacia que la foto pareciera confirmar una talla
     que nadie verifico, justo lo contrario de lo que pide el prompt. */
  const lineaTalla = tallas.length
    ? `  ·  talla ${tallas.join(', ')}`
    : (p.tallaConfirmada === false ? '  ·  talla por confirmar' : '');
  return [
    `*${p.titulo}*`,
    p.marca,
    catalogo.pesos(p.precio) + lineaTalla,
    sedes.length ? `Para medírtelo: ${sedes.join(' o ')}` : 'Solo con envío',
    p.url,
  ].filter(Boolean).join('\n');
}

/* ------------------------------------------------------------------ */
/* Acceso a datos                                                      */
/* ------------------------------------------------------------------ */

const { esBSUID, destinoWA, wamidDe } = media;
const normTel = t => String(t || '').replace(/\D/g, '');
/* La llave de la conversacion: el celular en digitos o, si la persona escribe
   sin mostrar su numero, su identificador de WhatsApp tal cual. */
const llaveChat = t => (esBSUID(t) ? String(t).trim() : normTel(t));

/* WhatsApp solo deja escribir texto libre si el cliente escribio en las
   ultimas 24 horas. */
const VENTANA_MS = 24 * 3600 * 1000;
const dentroDeVentana = (ts, ahora = Date.now()) =>
  Boolean(ts) && ahora - new Date(ts).getTime() < VENTANA_MS;

async function buscarOCrearChat(companyId, telefono, nombre) {
  const tel = llaveChat(telefono);
  const { data: existente } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', companyId).eq('telefono', tel).maybeSingle();
  if (existente) {
    if (nombre && !existente.nombre) {
      await supabase.from('wa_chats').update({ nombre }).eq('id', existente.id);
      existente.nombre = nombre;
    }
    return existente;
  }
  const { data, error } = await supabase
    .from('wa_chats')
    .insert({ company_id: companyId, telefono: tel, nombre: nombre || null })
    .select().single();
  if (error) throw new Error(error.message);
  return data;
}

async function agregarMensaje(chat, de, datos, autorId) {
  const d = typeof datos === 'string' ? { texto: datos } : (datos || {});
  const fila = {
    chat_id: chat.id, company_id: chat.company_id, de,
    autor_id: autorId || null,
    tipo: d.tipo || 'text',
    texto: String(d.texto || '').slice(0, 4000),
    media_id: d.mediaId || null, mime: d.mime || null, filename: d.filename || null,
  };
  /* Columnas del 15 de diciembre de 2026 (db/whatsapp-entrega.sql). Si la
     base todavia no las tiene, el mensaje se guarda igual sin ellas: lo unico
     que se pierde es el estado de entrega. Se vuelve a intentar cada diez
     minutos, asi que correr el SQL no exige reiniciar nada. */
  const extra = {};
  if (d.wamid)     { extra.wamid = String(d.wamid).slice(0, 200); if (de !== 'cliente') extra.estado = 'sent'; }
  if (d.plantilla) extra.plantilla = String(d.plantilla).slice(0, 120);
  const conExtra = Object.keys(extra).length > 0 && Date.now() > sinColumnasHasta;

  let { data, error } = await supabase.from('wa_mensajes')
    .insert(conExtra ? { ...fila, ...extra } : fila).select().single();
  if (error && conExtra) {
    sinColumnasHasta = Date.now() + 10 * 60000;
    console.warn('[wa] el mensaje se guarda sin estado de entrega (falta correr db/whatsapp-entrega.sql?):', error.message);
    ({ data, error } = await supabase.from('wa_mensajes').insert(fila).select().single());
  }
  if (error) throw new Error(error.message);
  return data;
}
let sinColumnasHasta = 0;

/* Los 60 mas recientes, en orden. Antes se pedian "los primeros 60 del mas
   viejo al mas nuevo": en una conversacion de mas de 60 mensajes el asistente
   leia solo el principio, no veia lo ultimo que escribio el cliente y se
   quedaba callado para siempre con esa persona. */
async function historialDe(chatId) {
  const { data } = await supabase
    .from('wa_mensajes').select('de, texto, tipo, ts')
    .eq('chat_id', chatId).order('ts', { ascending: false }).limit(60);
  return (data || []).slice().reverse();
}

/**
 * El corazon: procesa un mensaje entrante del cliente y decide si el bot contesta.
 * Lo usan por igual el webhook real y el simulador de pruebas.
 */
/**
 * Guarda de cual anuncio salio la conversacion.
 *
 * Meta manda el referral una sola vez, en el mensaje que abre el chat. Si no
 * se guarda ahi, se perdio: no hay endpoint para pedirlo despues. Por eso esto
 * corre antes de cualquier otra cosa en procesarEntrante, y por eso nunca
 * lanza: un error guardando el origen no puede dejar a un cliente sin
 * respuesta. Se registra en el log y la conversacion sigue.
 *
 * wa_origenes es append-only y es la fuente de verdad para contar
 * conversaciones por anuncio. En wa_chats queda solo el primer origen, el de
 * adquisicion, para que la bandeja lo pueda mostrar sin otra consulta.
 */
async function guardarOrigen(companyId, chat, origen) {
  if (!origen || !origen.tipo) return;
  try {
    const { error } = await supabase.from('wa_origenes').insert({
      company_id: companyId,
      chat_id:    chat.id,
      telefono:   chat.telefono,
      tipo:       origen.tipo,
      anuncio_id: origen.anuncioId,
      titular:    origen.titular || null,
      cuerpo:     origen.cuerpo || null,
    });
    /* Supabase no lanza, devuelve el error. Sin esto una tabla que no existe
       pasaria en silencio y nos enterariamos cuando falte la data. */
    if (error) throw new Error(error.message);
    console.log('[wa origen] guardado', origen.tipo, origen.anuncioId || 'sin id');
    await recordarAnuncio(companyId, origen);

    if (!chat.origen_tipo) {
      const { error: e2 } = await supabase.from('wa_chats').update({
        origen_tipo:    origen.tipo,
        origen_anuncio: origen.anuncioId,
        origen_titular: origen.titular || null,
        origen_en:      new Date().toISOString(),
      }).eq('id', chat.id);
      if (e2) throw new Error(e2.message);
    }
  } catch (e) {
    console.error('[wa origen] NO SE PUDO GUARDAR:', e.message);
  }
}

/* ------------------------------------------------------------------ */
/* El catalogo de anuncios                                             */
/* ------------------------------------------------------------------ */
/* Quien llega por un anuncio pregunta "¿esta disponible?" y no dice que. La
   bandeja decia "Llego por un anuncio" y nada mas, y ni eso cuando alguien
   tomaba el chat. Aqui se guarda una ficha por anuncio: como se llama, de que
   tienda es, el enlace para verlo, su imagen y, lo mas util, QUE PIEZAS
   MUESTRA, que lo escribe el equipo una sola vez desde la bandeja.

   La ficha se llena sola la primera vez que alguien llega por ese anuncio, con
   lo que manda Meta. Todo es tolerante a que la tabla no exista todavia
   (db/whatsapp-anuncios.sql): sin ella la bandeja muestra lo que ya sabia. */
let anunciosCache = { company: null, ts: 0, mapa: new Map() };

async function anunciosDe(companyId) {
  if (anunciosCache.company === companyId && Date.now() - anunciosCache.ts < 30000) return anunciosCache.mapa;
  const { data, error } = await supabase.from('wa_anuncios').select('*').eq('company_id', companyId).limit(500);
  const mapa = new Map();
  if (!error) (data || []).forEach(a => mapa.set(a.anuncio_id, a));
  anunciosCache = { company: companyId, ts: Date.now(), mapa };
  return mapa;
}

async function recordarAnuncio(companyId, origen) {
  if (!origen || !origen.anuncioId) return;
  try {
    const { data: ya, error } = await supabase.from('wa_anuncios').select('*')
      .eq('company_id', companyId).eq('anuncio_id', origen.anuncioId).maybeSingle();
    if (error) return;   /* la tabla todavia no existe */
    /* El enlace y la imagen se refrescan siempre: los de Meta se vencen y el
       mas reciente es el que sirve. Nombre, tienda y lo que muestra son del
       equipo y aqui no se tocan. */
    const datos = { actualizado_en: new Date().toISOString() };
    if (origen.titular)   datos.titular    = origen.titular;
    if (origen.cuerpo)    datos.cuerpo     = origen.cuerpo;
    if (origen.url)       datos.url        = origen.url;
    if (origen.miniatura) datos.miniatura  = origen.miniatura;
    if (origen.media)     datos.tipo_media = origen.media;
    if (ya) await supabase.from('wa_anuncios').update(datos).eq('company_id', companyId).eq('anuncio_id', origen.anuncioId);
    else    await supabase.from('wa_anuncios').insert({ company_id: companyId, anuncio_id: origen.anuncioId, tipo: origen.tipo, ...datos });
    anunciosCache.ts = 0;
  } catch (e) { console.warn('[wa anuncio] no se pudo guardar la ficha:', e.message); }
}

/* Lo que se sabe del anuncio por el que llego esta conversacion, para la
   bandeja y para el asistente. null si no llego por ninguno. */
async function anuncioDelChat(companyId, chat) {
  if (!chat || !chat.origen_tipo) return null;
  const ficha = (chat.origen_anuncio && (await anunciosDe(companyId)).get(chat.origen_anuncio)) || {};
  let cuerpo = ficha.cuerpo || null;
  if (!cuerpo) {
    /* Conversaciones de antes de que existiera la ficha: el texto del anuncio
       quedo guardado en el origen. */
    const { data } = await supabase.from('wa_origenes').select('cuerpo, ts')
      .eq('chat_id', chat.id).order('ts', { ascending: false }).limit(1);
    cuerpo = (data && data[0] && data[0].cuerpo) || null;
  }
  return {
    id: chat.origen_anuncio || null, tipo: chat.origen_tipo, en: chat.origen_en || null,
    nombre: ficha.nombre || null, tienda: ficha.tienda || null,
    titular: ficha.titular || chat.origen_titular || null, cuerpo,
    url: enlaceDeMeta(ficha.url), miniatura: imagenDeMeta(ficha.miniatura),
    muestra: ficha.muestra || null,
    /* La landing del anuncio en la tienda: el nombre de la coleccion. */
    coleccion: (chat.origen_anuncio && (await landingsDe(companyId))[chat.origen_anuncio]) || ficha.coleccion || null,
  };
}

/**
 * Las landings, por anuncio: { id del anuncio: nombre de la coleccion }.
 *
 * Viven en la configuracion de la empresa (catalogo.landings) y no en una
 * columna propia. La primera version pedia correr un guion en la base de
 * datos; ese paso no se corrio y durante dos dias ningun anuncio tuvo
 * landing sin que nadie lo notara. Asi se guardan desde la bandeja y ya.
 */
async function landingsDe(companyId) {
  const cfg = await leerConfig(companyId);
  const crudo = (cfg.catalogo && cfg.catalogo.landings) || {};
  const limpio = {};
  for (const [id, manejo] of Object.entries(crudo)) {
    if (/^\d{5,30}$/.test(id) && /^[a-z0-9][a-z0-9-]{0,99}$/.test(String(manejo || ''))) limpio[id] = manejo;
  }
  return limpio;
}

/* El origen solo llega con el primer mensaje. Del segundo en adelante el
   asistente ya no sabia que la persona venia de un anuncio, justo cuando
   pregunta "¿esta disponible?". Mientras el origen sea reciente, se le
   recuerda en cada respuesta. */
const ORIGEN_VIGENTE_MS = 7 * 24 * 3600 * 1000;
async function origenParaElAsistente(companyId, chat, origen) {
  try {
    const a = await anuncioDelChat(companyId, chat.origen_tipo ? chat
      : (origen ? { ...chat, origen_tipo: origen.tipo, origen_anuncio: origen.anuncioId, origen_titular: origen.titular } : chat));
    if (!a) return origen || null;
    if (!origen && !(a.en && Date.now() - new Date(a.en).getTime() < ORIGEN_VIGENTE_MS)) return null;
    return {
      tipo: a.tipo,
      /* Como le dice el equipo: ahi suele ir la marca ("Manuela Cabrales,
         Flor de Mayo"). No entra al prompt, sirve para saber de que marca es. */
      nombre: textoDeAnuncio(a.nombre),
      titular: (origen && origen.titular) || textoDeAnuncio(a.titular),
      cuerpo:  (origen && origen.cuerpo)  || textoDeAnuncio(a.cuerpo),
      tienda:  textoDeAnuncio(a.tienda),
      muestra: String(a.muestra || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600),
      coleccion: /^[a-z0-9][a-z0-9-]{0,99}$/.test(String(a.coleccion || '')) ? a.coleccion : null,
    };
  } catch (e) {
    console.warn('[wa anuncio] no se pudo leer la ficha para el asistente:', e.message);
    return origen || null;
  }
}

/**
 * Si el anuncio tiene landing, le agrega al origen los nombres reales de sus
 * piezas y el enlace. Con eso el asistente sabe, antes de buscar, que hay en
 * el anuncio y como se llama cada cosa. Si la tienda no responde, el origen
 * sigue igual: la busqueda de todos modos se queda dentro de la landing.
 */
async function conLaLanding(cfg, origen) {
  if (!origen || !origen.coleccion || !cfg || !cfg.catalogo) return origen;
  const manejo = catalogo.manejoDeColeccion(origen.coleccion, cfg.catalogo.shopify);
  if (!manejo) return { ...origen, coleccion: null };
  const completo = { ...origen, coleccion: manejo, landing: catalogo.linkDeColeccion(cfg.catalogo.shopify, manejo, cfg.catalogo.utm) };
  try {
    const piezas = await catalogo.piezasDeColeccion(cfg.catalogo, manejo);
    if (piezas && piezas.length) {
      completo.piezas = piezas.slice(0, 40).map(x => `${x.titulo} (${x.marca}, ${catalogo.pesos(x.precioMin)})`);
    }
  } catch (e) { console.warn('[wa landing] no pude traer las piezas del anuncio:', e.message); }
  return completo;
}

/**
 * Entro una persona del equipo mientras el asistente pensaba?
 *
 * El modelo tarda varios segundos en responder. En ese rato quien atiende
 * pudo abrir el chat, prender "Atender yo" o escribirle al cliente. Si el
 * asistente manda igual su respuesta, le escribe encima a la persona, que es
 * justo lo que mas confunde al cliente. Por eso el chat se relee de la base
 * JUSTO antes de enviar, y si alguien entro, la respuesta se bota.
 *
 * Solo mira las dos marcas que pone una persona: tomado y silencio. El
 * horario y la escalacion ya se revisaron antes de pensar y no cambian en
 * esos segundos.
 */
function personaEntro(chat, ahora = new Date()) {
  if (!chat) return false;
  if (chat.tomado) return true;
  return Boolean(chat.silencio_hasta && new Date(chat.silencio_hasta) > ahora);
}

async function alguienTomoElChat(chatId) {
  const { data, error } = await supabase
    .from('wa_chats').select('tomado, silencio_hasta').eq('id', chatId).maybeSingle();
  /* Si la relectura falla no se frena la respuesta: es preferible un mensaje
     del asistente de mas que un cliente sin respuesta por un error de red. */
  if (error) { console.warn('[wa] no se pudo releer el chat antes de enviar:', error.message); return false; }
  return personaEntro(data);
}

/* ------------------------------------------------------------------ */
/* Cuando el asistente no logra contestar                               */
/* ------------------------------------------------------------------ */
/* Traido de Senzo. El 14 de diciembre de 2026 se acabo el saldo del modelo y
   alla la bandeja siguio diciendo "esta respondiendo" durante 45 minutos. Aqui
   pasaba lo mismo en silencio: el cliente esperaba y nadie se enteraba.

   Ahora la falla queda escrita en la conversacion (una nota, una sola vez),
   llega un aviso al celular con el motivo, y el asistente lo vuelve a
   intentar cada dos minutos mientras el cliente siga sin respuesta. */
const REINTENTO_MS   = Number(process.env.WHATSAPP_REINTENTO_MS) || 2 * 60 * 1000;
const MAX_REINTENTOS = 30;
const fallos = new Map();   /* chat.id -> { intentos, timer } */

function causaDeFallo(detalle) {
  const d = String(detalle || '');
  if (/credit balance|billing|insufficient/i.test(d)) return 'saldo';
  if (/^env[ií]o/i.test(d)) return 'envio';
  return 'tecnica';
}

function textoDeFallo(cfg, causa) {
  const bot = (cfg && cfg.nombre_bot) || 'El asistente';
  const porque = causa === 'saldo' ? 'se acabó el saldo del servicio. Avísale a Collab'
               : causa === 'envio' ? 'WhatsApp no dejó enviar el mensaje'
               : 'hubo una falla técnica';
  return `[${bot} no pudo responder: ${porque}. Escríbele tú desde aquí.]`;
}

const esAvisoDeFallo = m => Boolean(m && m.tipo === 'nota' && /no pudo responder/.test(m.texto || ''));

function olvidarFallo(chatId) {
  const f = fallos.get(chatId);
  if (f) { clearTimeout(f.timer); fallos.delete(chatId); }
}

async function anotarFallo(cfg, chat, detalle) {
  const causa = causaDeFallo(detalle);
  const f = fallos.get(chat.id) || { intentos: 0, timer: null };
  f.intentos++;
  fallos.set(chat.id, f);
  if (f.intentos === 1) {
    console.error(`[wa] ALERTA: el asistente no pudo responder en el chat ${chat.id} (${causa}). Queda marcado en la bandeja.`);
    try {
      await agregarMensaje(chat, 'bot', { tipo: 'nota', texto: textoDeFallo(cfg, causa) });
      await supabase.from('wa_chats').update({ no_leido: true }).eq('id', chat.id);
    } catch (e) { console.error('[wa] no se pudo anotar la falla:', e.message); }
  }
  clearTimeout(f.timer);
  if (f.intentos <= MAX_REINTENTOS) {
    f.timer = setTimeout(() => reintentar(chat.company_id, chat.id), REINTENTO_MS);
    if (f.timer.unref) f.timer.unref();
  }
  return causa;
}

async function reintentar(companyId, chatId) {
  try {
    if (pensando.has(chatId)) return;   /* llego otro mensaje y ya esta en eso */
    const { data: chat } = await supabase.from('wa_chats').select('*').eq('id', chatId).maybeSingle();
    if (!chat) return olvidarFallo(chatId);
    const cfg  = await leerConfig(companyId);
    const hist = (await historialDe(chatId)).filter(m => !esAvisoDeFallo(m));
    const ult  = hist[hist.length - 1];
    /* Alguien ya contesto, una persona tomo el chat, o ya paso tanto tiempo
       que WhatsApp no dejaria enviar: no hay nada que reintentar. */
    if (!ult || ult.de !== 'cliente' || razonParaCallar(cfg, chat) || !dentroDeVentana(ult.ts)) {
      return olvidarFallo(chatId);
    }
    const r = await responderConTurno(cfg, chat, null, { sinEspera: true });
    if (r && r.respuesta) console.log('[wa] el asistente se recupero y respondio, chat', chatId);
  } catch (e) { console.error('[wa reintento]', e.message); }
}

/* ------------------------------------------------------------------ */
/* Seguimiento a quien dejo de responder                                */
/* ------------------------------------------------------------------ */
/* Pedido por Casa Precis el 16 de diciembre de 2026: de veinte personas que
   llegaron por pauta, siete mandaron el mensaje del anuncio y no volvieron a
   escribir. La propuesta de ellos: un mensaje a los 20 o 30 minutos y, solo si
   hubo interes claro, otro a las 3 o 4 horas.

   VIENE APAGADO. Se prende con WHATSAPP_SEGUIMIENTO=1, cuando Casa Precis de
   el visto bueno: es el asistente escribiendole a alguien que no le ha
   contestado, y eso se decide, no se estrena por accidente.

   No guarda nada nuevo en la base. Cuantos seguimientos van se sabe leyendo
   la conversacion, asi que un reinicio del servidor no repite ninguno.

   Cuando NO se escribe:
     - una persona del equipo tomo el chat, escribio, o el asistente lo paso;
     - el cliente respondio (ahi ya hay conversacion, no seguimiento);
     - lo ultimo que dijo el asistente no era una pregunta: no dejo nada abierto;
     - el cliente se despidio o dijo que no le interesa;
     - es de noche, o ya paso tanto rato que el mensaje llegaria a destiempo;
     - van a cumplirse las 24 horas en que WhatsApp deja escribir;
     - el cliente escribe en ingles (los textos aprobados estan en español). */
const seguimientoActivo = (env = process.env) => env.WHATSAPP_SEGUIMIENTO === '1';
const minutosDe = (nombre, porDefecto) => {
  const n = Number(process.env[nombre]);
  return Number.isFinite(n) && n > 0 ? n : porDefecto;
};
const SEGUIMIENTOS = [
  'Si quieres, te puedo compartir las fotos de las piezas por acá para que las veas con más detalle.',
  'Si alguna te gustó, con mucho gusto te ayudo a confirmar tallas, precios y disponibilidad.',
];
const esSeguimiento = m => Boolean(m && m.de === 'bot' && SEGUIMIENTOS.includes(m.texto));
const SE_DESPIDIO = /\b(no,? gracias|no me interesa|no estoy interesad[ao]|ya no|no quiero|no m[aá]s|deja de escribir|no me escriba[ns]?|muy car[oa]s?|car[ií]sim[oa]s?|chao|adi[oó]s|hasta luego|feliz (d[ií]a|tarde|noche))\b/i;
const SOLO_GRACIAS = /^\s*(ok|okay|listo|vale|bueno|perfecto|gracias|muchas gracias|mil gracias|ok,? gracias|listo,? gracias|👍|🙏)[\s.!]*$/i;
const pareceIngles = t => /\b(the|you|your|hi|hello|what|how|price|please|thanks|thank|have|where|store)\b/i.test(String(t || '')) &&
                          !/[áéíóúñ¿¡]|\b(que|hola|gracias|tienen|precio|quiero|talla)\b/i.test(String(t || ''));
const horaEnBogota = d => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hourCycle: 'h23' }).format(d));

/**
 * Que seguimiento le toca a esta conversacion ahora mismo. null si ninguno.
 * Separada del envio para poder probarla sin base, sin reloj y sin WhatsApp.
 */
function seguimientoQueToca(cfg, chat, historial, ahora = new Date()) {
  if (razonParaCallar(cfg, chat, ahora)) return null;
  const hora = horaEnBogota(ahora);
  if (hora < 8 || hora >= 20) return null;

  const msgs = (historial || []).filter(m => m.tipo !== 'nota');
  const ultimo = msgs[msgs.length - 1];
  if (!ultimo || ultimo.de !== 'bot') return null;
  let iCliente = -1;
  msgs.forEach((m, i) => { if (m.de === 'cliente') iCliente = i; });
  if (iCliente < 0) return null;
  const cliente = msgs[iCliente];
  const despues = msgs.slice(iCliente + 1);
  if (despues.some(m => m.de !== 'bot')) return null;            /* escribio una persona */

  const t = ahora.getTime();
  const min = ts => (t - new Date(ts).getTime()) / 60000;
  if (min(cliente.ts) > 23 * 60) return null;                    /* se va a cerrar la ventana de WhatsApp */
  if (SE_DESPIDIO.test(cliente.texto || '') || SOLO_GRACIAS.test(cliente.texto || '')) return null;
  if (pareceIngles(cliente.texto)) return null;

  const propios = despues.filter(m => !esSeguimiento(m));
  const dijo = propios.filter(m => (m.tipo || 'text') === 'text');
  if (!dijo.length || !dijo.some(m => /\?/.test(m.texto || ''))) return null;   /* no quedo ninguna pregunta abierta */
  const ultimoPropio = propios[propios.length - 1];
  const hechos = despues.filter(esSeguimiento);
  const yaVioFotos = msgs.some(m => m.de === 'bot' && m.tipo === 'image');
  const espera1 = minutosDe('WHATSAPP_SEGUIMIENTO_1_MIN', 25);
  const espera2 = minutosDe('WHATSAPP_SEGUIMIENTO_2_MIN', 210);
  const pasaron = min(ultimoPropio.ts);

  if (hechos.length === 0) {
    /* Si ya paso mucho mas de la cuenta (era de noche, el servidor estuvo
       caido), el primero ya no se manda: llegaria fuera de contexto. */
    if (pasaron < espera1 || pasaron > Math.max(120, espera1 * 2)) return null;
    /* A quien ya le llegaron fotos no se le ofrecen fotos: se le pregunta. */
    return { numero: 1, texto: yaVioFotos ? SEGUIMIENTOS[1] : SEGUIMIENTOS[0] };
  }
  if (hechos.length === 1 && hechos[0].texto === SEGUIMIENTOS[0]) {
    /* El segundo es solo para quien mostro interes: escribio algo suyo ademas
       del mensaje que trae armado el anuncio. */
    const escritos = msgs.filter(m => m.de === 'cliente').length;
    if (escritos < 2) return null;
    if (pasaron < espera2 || pasaron > espera2 + 120) return null;
    return { numero: 2, texto: SEGUIMIENTOS[1] };
  }
  return null;
}

let barriendo = false;
const seguimientoFallido = new Set();   /* chats donde WhatsApp no dejo enviar: no se insiste */

async function barrerSeguimientos(ahora = new Date()) {
  if (barriendo) return 0;
  barriendo = true;
  let enviados = 0;
  try {
    const { data, error } = await supabase.from('wa_chats').select('*')
      .eq('tomado', false).order('ultimo_ts', { ascending: false }).limit(60);
    if (error) return 0;
    const cfgs = new Map();
    for (const chat of data || []) {
      if (!chat.ultimo_ts || ahora.getTime() - new Date(chat.ultimo_ts).getTime() > 8 * 3600 * 1000) continue;
      if (pensando.has(chat.id) || seguimientoFallido.has(chat.id)) continue;
      if (!cfgs.has(chat.company_id)) cfgs.set(chat.company_id, await leerConfig(chat.company_id));
      const cfg = cfgs.get(chat.company_id);
      const toca = seguimientoQueToca(cfg, chat, await historialDe(chat.id), ahora);
      if (!toca) continue;
      /* Igual que con las respuestas: se mira otra vez justo antes de enviar. */
      if (pensando.has(chat.id) || await alguienTomoElChat(chat.id)) continue;
      const env = await enviarWhatsApp(chat.telefono, toca.texto);
      if (!env.ok) {
        seguimientoFallido.add(chat.id);
        console.warn(`[wa seguimiento] no se pudo enviar al chat ${chat.id}: ${env.error}`);
        continue;
      }
      await agregarMensaje(chat, 'bot', { texto: toca.texto, wamid: env.wamid });
      console.log(`[wa seguimiento] ${toca.numero} de 2 enviado, chat ${chat.id}`);
      enviados++;
    }
  } catch (e) {
    console.error('[wa seguimiento]', e.message);
  } finally {
    barriendo = false;
  }
  return enviados;
}

/* ------------------------------------------------------------------ */
/* Una sola respuesta a la vez por conversacion                        */
/* ------------------------------------------------------------------ */
/* Quien llega por un anuncio casi siempre manda dos mensajes seguidos: el
   que trae escrito el anuncio y, tres segundos despues, lo que de verdad
   quiere preguntar. Antes cada mensaje arrancaba su propia respuesta, las dos
   en paralelo y sin verse: el cliente recibia dos saludos, los dos con el
   aviso legal.

   Ahora hay un turno por conversacion. Si llega otro mensaje mientras el
   asistente piensa, lo que estaba pensando se bota (todavia no habia salido)
   y se vuelve a pensar con todo lo que el cliente escribio. Si llega cuando
   la respuesta ya salio, se contesta enseguida en el mismo turno. */
const pensando = new Map();   /* chat.id -> { llegoOtro } */
const MAX_DESCARTES  = 2;   /* cuantas veces seguidas se vuelve a pensar antes de responder con lo que haya */
const MAX_RESPUESTAS = 5;   /* tope de respuestas en un mismo turno, por si acaso */

/* Un mensaje que llego mientras la respuesta anterior iba saliendo queda
   guardado ANTES que esa respuesta, porque se guardo primero. Leido en ese
   orden, el historial termina en el asistente y parece que no hay nada que
   contestar: el cliente se quedaba sin respuesta. Aqui lo que el cliente
   escribio despues de lo ultimo que se leyo se pasa al final, que es donde va
   de verdad en la conversacion. */
function conLoPendienteAlFinal(historial, leidoHasta) {
  if (!leidoHasta) return historial;
  const nuevos = historial.filter(m => m.de === 'cliente' && m.ts > leidoHasta);
  if (!nuevos.length) return historial;
  return [...historial.filter(m => !nuevos.includes(m)), ...nuevos];
}

/* Una espera corta antes de contestar, para juntar los mensajes seguidos.
   El turno de arriba junta lo que llega mientras el asistente piensa, pero el
   16 de diciembre de 2026 una clienta escribio "vi los tres looks" y, unos
   segundos despues, "Increíbles": la primera respuesta ya habia salido y
   recibio dos preguntas casi iguales. Nadie contesta un WhatsApp al segundo;
   esperar un momento deja que la persona termine la idea.
   Se cambia con WHATSAPP_AGRUPAR_MS (0 la apaga). Si la persona sigue
   escribiendo durante la espera, se espera otra vez, hasta tres veces. */
const esperaParaAgrupar = () => {
  const crudo = process.env.WHATSAPP_AGRUPAR_MS;
  const n = Number(crudo);
  return crudo !== undefined && crudo !== '' && Number.isFinite(n) && n >= 0 ? Math.min(n, 20000) : 6000;
};
const dormir = ms => new Promise(r => setTimeout(r, ms));

async function responderConTurno(cfg, chat, origen, { sinEspera } = {}) {
  const turno = { llegoOtro: false };
  pensando.set(chat.id, turno);
  try {
    const espera = sinEspera ? 0 : esperaParaAgrupar();
    for (let i = 0; espera > 0 && i < 3; i++) {
      turno.llegoOtro = false;
      await dormir(espera);
      if (!turno.llegoOtro) break;
    }
    /* Si hubo espera, el chat se relee: en ese rato pudo entrar una persona. */
    let r = null, escalado = false, descartes = 0, respuestas = 0, leidoHasta = null, releer = espera > 0;
    for (;;) {
      turno.llegoOtro = false;
      const paso = await responderUnaVez(cfg, chat, origen, turno,
                                         { sinDescartar: descartes >= MAX_DESCARTES, releer, leidoHasta });
      releer = true;
      if (paso.descartada) { descartes++; continue; }
      descartes = 0;
      escalado = escalado || Boolean(paso.escalado);
      r = paso;
      /* Sin respuesta (fallo, entro una persona, escalo) no hay mas que hacer.
         Con respuesta y sin mensajes nuevos, tampoco. */
      if (!paso.respuesta || !turno.llegoOtro || ++respuestas >= MAX_RESPUESTAS) break;
      leidoHasta = paso.leidoHasta;
    }
    const { leidoHasta: _l, ...limpio } = r;
    return { ...limpio, escalado };
  } finally {
    pensando.delete(chat.id);
  }
}

async function responderUnaVez(cfg, chat, origen, turno, { sinDescartar, releer, leidoHasta }) {
  if (releer) {
    /* En la vuelta anterior pudo escalar o pudo entrar una persona. */
    const { data: fresco } = await supabase.from('wa_chats').select('*').eq('id', chat.id).maybeSingle();
    const callar = razonParaCallar(cfg, fresco || chat);
    if (callar) return { chat_id: chat.id, respuesta: null, motivo: callar };
  }

  const historial = conLoPendienteAlFinal(await historialDe(chat.id), leidoHasta);
  /* Hasta donde leyo esta vuelta: lo ultimo que habia escrito el cliente. */
  const leido = historial.filter(m => m.de === 'cliente').reduce((max, m) => (m.ts > max ? m.ts : max), '') || null;
  /* Las notas internas tambien se guardan con de='bot' y no las ve el cliente.
     Si contaran como un mensaje del bot, una nota en el primer turno haria que
     el aviso legal no se diera nunca. */
  const esPrimero = !historial.some(m => m.de === 'bot' && m.tipo !== 'nota');

  let salida, origenAsis = null;
  try {
    origenAsis = await conLaLanding(cfg, await origenParaElAsistente(chat.company_id, chat, origen));
    salida = await correrAsistente(cfg, historial, origenAsis);
  } catch (e) {
    console.error('[wa asistente]', e.message);
    const causa = await anotarFallo(cfg, chat, e.message);
    return { chat_id: chat.id, respuesta: null, falla: causa, motivo: 'error del asistente: ' + e.message };
  }
  if (!salida.texto) return { chat_id: chat.id, respuesta: null, motivo: 'el asistente no genero respuesta' };

  if (turno.llegoOtro && !sinDescartar) {
    console.log('[wa] el cliente escribio otra vez mientras el asistente pensaba: se vuelve a pensar con todo');
    return { descartada: true };
  }

  if (await alguienTomoElChat(chat.id)) {
    return { chat_id: chat.id, respuesta: null,
             motivo: 'una persona tomo el chat mientras el asistente pensaba, la respuesta se descarto' };
  }

  /* El primer mensaje: saludo, y el enlace de la landing si el anuncio tiene. */
  const loUltimo = [...historial].reverse().find(m => m.de === 'cliente' && m.tipo !== 'nota');
  const loQueEscribio = loUltimo ? loUltimo.texto : '';
  const armado = conEnlaceDeLanding(esPrimero, conSaludo(esPrimero, salida.texto, cfg, loQueEscribio), origenAsis, loQueEscribio);
  const texto = aFormatoWhatsApp(conAvisoLegal(esPrimero, armado, cfg));
  const env = await enviarWhatsApp(chat.telefono, texto);
  if (!env.ok) {
    const causa = await anotarFallo(cfg, chat, 'envío: ' + env.error);
    return { chat_id: chat.id, respuesta: null, falla: causa, motivo: env.error };
  }

  await agregarMensaje(chat, 'bot', { texto, wamid: env.wamid });
  olvidarFallo(chat.id);

  /* Las fotos van detras del mensaje, no en vez de el: primero el asistente
     dice algo, despues llega el producto. Si escalo, no se mandan: la
     persona que retoma decide que mostrar. */
  if (!salida.escalar && salida.productos && salida.productos.length) {
    for (const p of salida.productos.slice(0, catalogo.maxPiezas())) {
      if (!p.imagen) continue;
      const pie = pieDeFoto(p);
      const e = await enviarImagen(chat.telefono, p.imagen, pie);
      if (e.ok) await agregarMensaje(chat, 'bot', { tipo: 'image', texto: pie, wamid: e.wamid });
    }
  }

  const patch = { ultimo_ts: new Date().toISOString() };
  if (salida.nombre && !chat.nombre) patch.nombre = salida.nombre;
  if (salida.escalar) {
    /* Se calla un rato para no hablar encima de quien llegue, pero no se
       apropia del chat: "tomado" es de las personas. Si nadie atiende dentro
       de la ventana, el asistente retoma. Un cliente esperando sin respuesta
       es peor que un asistente que vuelve a contestar. */
    const minutos = Number(cfg.escalamiento_min) > 0 ? Number(cfg.escalamiento_min) : 90;
    patch.escalado_hasta = new Date(Date.now() + minutos * 60000).toISOString();
    patch.no_leido = true;
  }
  await supabase.from('wa_chats').update(patch).eq('id', chat.id);

  if (salida.escalar) {
    await agregarMensaje(chat, 'bot', {
      texto: `[El asistente pasó esta conversación a una persona. Motivo: ${salida.escalar.motivo}${salida.escalar.resumen ? '. ' + salida.escalar.resumen : ''}]`,
      tipo: 'nota',
    });
  }

  return { chat_id: chat.id, respuesta: texto, escalado: Boolean(salida.escalar), leidoHasta: leido };
}

/* ¿Lo ultimo que le escribimos, antes de lo que acaba de mandar, fue un
   mensaje aprobado? Si la base todavia no tiene la columna "plantilla" esto
   da que no, y la conversacion sigue su camino de siempre. */
async function respondeAUnAprobado(chatId) {
  const { data } = await supabase.from('wa_mensajes').select('*')
    .eq('chat_id', chatId).order('ts', { ascending: false }).limit(12);
  const nuestro = (data || []).find(m => m.de !== 'cliente' && m.tipo !== 'nota');
  return Boolean(nuestro && nuestro.plantilla);
}

async function procesarEntrante(companyId, telefono, contenido, nombreSugerido, origen, userId, alGuardar) {
  const cfg  = await leerConfig(companyId);
  /* Una sola linea que responde las tres preguntas de siempre cuando el bot
     se queda callado: que config cargo (si dice "Asistente" es la empresa
     equivocada), si esta encendido, y si hay token para enviar de verdad. */
  console.log('[wa] config', cfg.nombre_bot, 'activo=' + cfg.activo,
              'modo=' + (modoPrueba() ? 'PRUEBA' : 'real'));
  const chat = await buscarOCrearChat(companyId, telefono, nombreSugerido);

  /* Si la persona mostro su celular y ademas llego su identificador de
     WhatsApp, se guarda: el dia que escriba sin mostrar el numero se le sigue
     hablando en esta misma conversacion y no en una nueva. Si la columna no
     existe todavia, no pasa nada. */
  if (esBSUID(userId) && chat.telefono !== userId && chat.wa_user_id !== userId) {
    const { error } = await supabase.from('wa_chats').update({ wa_user_id: userId }).eq('id', chat.id);
    if (!error) chat.wa_user_id = userId;
  }

  /* Antes de cualquier decision. Una conversacion que entra fuera de horario,
     o con el chat tomado por una persona, igual vino de un anuncio y tiene que
     quedar atribuida: si se guardara despues de razonParaCallar, los leads que
     llegan de noche no contarian para ningun anuncio. */
  await guardarOrigen(companyId, chat, origen);

  await agregarMensaje(chat, 'cliente', contenido);
  await supabase.from('wa_chats')
    .update({ no_leido: true, ultimo_ts: new Date().toISOString() })
    .eq('id', chat.id);
  /* El mensaje ya quedo guardado. Quien llama puede seguir con el siguiente
     sin esperar a que el asistente conteste (ver el webhook). */
  if (typeof alGuardar === 'function') alGuardar();

  /* Quien contesta que no a un mensaje que le mandamos nosotros no esta
     conversando: esta pidiendo que no le escriban. Se anota, se le confirma
     una vez con un texto fijo y no se le pregunta nada. */
  if (contenido && contenido.tipo === 'text' && pideBaja(contenido.texto) && await respondeAUnAprobado(chat.id)) {
    await agregarMensaje(chat, 'bot', { tipo: 'nota', texto: NOTA_BAJA });
    let confirmado = false;
    if (cfg.activo && !chat.tomado) {
      const env = await enviarWhatsApp(chat.telefono, TEXTO_BAJA);
      if (env.ok) { await agregarMensaje(chat, 'humano', { texto: TEXTO_BAJA, wamid: env.wamid }); confirmado = true; }
    }
    await supabase.from('wa_chats').update({ no_leido: !confirmado }).eq('id', chat.id);
    return { chat_id: chat.id, respuesta: confirmado ? TEXTO_BAJA : null, motivo: 'pidio no recibir mas mensajes' };
  }

  const callar = razonParaCallar(cfg, chat);
  if (callar) return { chat_id: chat.id, respuesta: null, motivo: callar };

  const enCurso = pensando.get(chat.id);
  if (enCurso) {
    enCurso.llegoOtro = true;
    return { chat_id: chat.id, respuesta: null, enCola: true,
             motivo: 'se suma a la respuesta que el asistente ya esta preparando' };
  }
  return responderConTurno(cfg, chat, origen);
}

/* ------------------------------------------------------------------ */
/* Webhook de Meta (publico, sin auth: lo llama Meta)                  */
/* ------------------------------------------------------------------ */

/* El titular del anuncio termina dentro del prompt del sistema, asi que se
   trata como texto de afuera: sin saltos de linea ni caracteres de control, y
   topado. source_url y ctwa_clid no se usan: no le aportan nada al mensaje y
   no vale la pena meter una URL ajena al prompt. */
const textoDeAnuncio = s => String(s || '')
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 160);

/* El id que se guarda en la base. Lista blanca, no lista negra: si no tiene
   la forma de un id de Meta se descarta y la fila queda sin anuncio, que es
   mejor que guardar lo que mande cualquiera al webhook. */
const idDeAnuncio = s => (/^[A-Za-z0-9_]{1,64}$/.test(String(s || '')) ? String(s) : null);

/* El enlace y la imagen del anuncio terminan en la pantalla de quien atiende,
   y llegan por un webhook publico. Solo se aceptan si son https y de Meta: asi
   nadie puede colar un enlace propio en la bandeja. Se revisan al guardar y
   otra vez al mostrar. */
function urlDe(u, dominios) {
  try {
    const x = new URL(String(u || ''));
    if (x.protocol !== 'https:' || x.username || x.password) return null;
    const h = x.hostname.toLowerCase();
    return dominios.some(d => h === d || h.endsWith('.' + d)) ? x.href.slice(0, 1500) : null;
  } catch (e) { return null; }
}
const enlaceDeMeta = u => urlDe(u, ['facebook.com', 'fb.me', 'fb.com', 'instagram.com']);
const imagenDeMeta = u => urlDe(u, ['fbcdn.net', 'cdninstagram.com', 'fbsbx.com', 'facebook.com']);

/**
 * Meta manda "referral" en el primer mensaje de quien llega por un anuncio de
 * clic a WhatsApp, o desde una publicacion. Es la unica forma de distinguir a
 * quien viene de pauta de quien llego por la pagina o ya tenia el numero.
 * Solo llega una vez, en el mensaje que abre la conversacion.
 */
function origenDe(msg) {
  const r = msg && msg.referral;
  if (!r) return null;
  const tipo = r.source_type === 'ad' ? 'ad'
             : r.source_type === 'post' ? 'post'
             : null;
  if (!tipo) return null;
  return {
    tipo,
    titular: textoDeAnuncio(r.headline),
    cuerpo:  textoDeAnuncio(r.body),
    anuncio: textoDeAnuncio(r.source_id),
    /* El id crudo, aparte del texto que va al prompt. Es lo que despues une
       la conversacion con la fila del anuncio en pauta_meta_diaria. Se valida
       el juego de caracteres porque viene de un webhook publico: los ids de
       Meta son digitos (anuncios) o digitos con guion bajo (publicaciones). */
    anuncioId: idDeAnuncio(r.source_id),
    /* Para que quien atiende pueda VER el anuncio: el enlace a la pieza y su
       imagen. En un video Meta manda la miniatura; en una imagen, la imagen. */
    url:       enlaceDeMeta(r.source_url),
    miniatura: imagenDeMeta(r.thumbnail_url) || imagenDeMeta(r.image_url),
    media:     /^(image|video)$/.test(String(r.media_type || '')) ? r.media_type : null,
  };
}

router.get('/webhook', (req, res) => {
  const t = process.env.WHATSAPP_VERIFY_TOKEN;
  if (req.query['hub.mode'] === 'subscribe' && t && req.query['hub.verify_token'] === t) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

/**
 * Firma de Meta (cabecera X-Hub-Signature-256).
 *
 * Meta firma cada llamada al webhook con el secreto de la app. Sin revisar
 * esa firma, cualquiera que conozca esta direccion puede inventar mensajes
 * entrantes: hacer que el asistente le escriba a numeros que pagamos, gastar
 * llamadas al modelo y meter texto ajeno a las conversaciones.
 *
 * Se activa en DOS PASOS, igual que en Senzo, para no arriesgar la linea:
 *
 *   1. Con WHATSAPP_APP_SECRET puesto: se compara y, si no coincide, se
 *      escribe en el log. El mensaje se procesa igual. Sirve para comprobar
 *      con trafico real que el secreto quedo bien copiado.
 *   2. Con WHATSAPP_FIRMA_ESTRICTA=1 ademas: lo que no coincide se rechaza.
 *
 * El orden importa: un secreto mal copiado con el modo estricto prendido
 * rechazaria TODOS los mensajes reales y el asistente quedaria mudo.
 *
 * La comparacion es en tiempo constante. La firma se calcula sobre los bytes
 * exactos que llegaron (rawBody, ver server.js), no sobre el JSON ya leido:
 * volver a serializarlo cambia espacios y orden, y la firma nunca coincidiria.
 */
function firmaCoincide(secreto, cuerpoCrudo, cabecera) {
  if (!secreto) return false;
  const recibida = Buffer.from(String(cabecera || ''));
  const esperada = Buffer.from('sha256=' +
    crypto.createHmac('sha256', secreto).update(cuerpoCrudo || Buffer.alloc(0)).digest('hex'));
  return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada);
}

/* 'sin secreto' | 'observacion' | 'estricta' */
function modoFirma(env = process.env) {
  if (!env.WHATSAPP_APP_SECRET) return 'sin secreto';
  return env.WHATSAPP_FIRMA_ESTRICTA === '1' ? 'estricta' : 'observacion';
}

/* Devuelve true si el mensaje se puede procesar. */
let firmasBuenas = 0;
function revisarFirma(req, env = process.env) {
  const modo = modoFirma(env);
  if (modo === 'sin secreto') return true;
  if (firmaCoincide(env.WHATSAPP_APP_SECRET, req.rawBody, req.headers['x-hub-signature-256'])) {
    /* La primera que coincide se anuncia: es la señal de que ya se puede
       pasar al modo estricto. Las demas no llenan el log. */
    if (firmasBuenas++ === 0) console.log('[wa webhook] la firma de Meta coincide. Ya se puede activar WHATSAPP_FIRMA_ESTRICTA=1');
    return true;
  }
  console.error('[wa webhook] la firma de Meta NO coincide' +
    (modo === 'estricta' ? ': mensaje RECHAZADO' : ' (modo observacion: se procesa igual)'));
  return modo !== 'estricta';
}

/* ------------------------------------------------------------------ */
/* Estado de entrega de lo que sale de aqui                            */
/* ------------------------------------------------------------------ */
/* Traido de Senzo el 15 de diciembre de 2026. Meta acepta un mensaje y
   despues avisa si lo entrego, si lo leyeron o si no pudo entregarlo. Sin
   guardar eso la bandeja decia "enviado" y nadie se enteraba de que a la
   persona nunca le llego. "Leido" solo llega si la persona tiene activas las
   confirmaciones de lectura. */
const ORDEN_ESTADO = { sent: 1, delivered: 2, read: 3 };
const MOTIVO_FALLA = {
  131026: 'WhatsApp no pudo entregarlo: ese número no tiene WhatsApp o no puede recibir mensajes de empresas.',
  131049: 'WhatsApp decidió no entregarlo: limita cuántos mensajes promocionales le llegan a cada persona. Se puede intentar otro día.',
  131050: 'Esta persona pidió no recibir mensajes promocionales por WhatsApp.',
  131047: 'Pasaron más de 24 horas desde el último mensaje de la persona.',
  130472: 'WhatsApp no lo entregó: ese número quedó en un grupo de prueba de Meta que no recibe mensajes promocionales.',
};

/* Que se le cambia a un mensaje cuando llega un aviso. null si no cambia nada.
   Los avisos pueden llegar en desorden: un "enviado" que llega despues del
   "leido" no lo devuelve, y una falla no pisa algo que ya se entrego. */
function cambioDeEstado(actual, aviso) {
  const st = String((aviso && aviso.status) || '');
  if (st === 'failed') {
    if (actual === 'delivered' || actual === 'read' || actual === 'failed') return null;
    const cod = Number((aviso.errors && aviso.errors[0] && aviso.errors[0].code) || 0);
    return {
      estado: 'failed',
      falla_codigo: cod || null,
      falla_motivo: MOTIVO_FALLA[cod] || ('WhatsApp no pudo entregar este mensaje' + (cod ? ` (código ${cod})` : '') + '.'),
    };
  }
  if (!ORDEN_ESTADO[st] || actual === 'failed') return null;
  return ORDEN_ESTADO[st] > (ORDEN_ESTADO[actual] || 0) ? { estado: st } : null;
}

let avisoSinColumnas = 0;
async function anotarEstados(companyId, estados) {
  for (const s of estados || []) {
    if (!s || !s.id || typeof s.id !== 'string' || s.id.length > 200) continue;
    if (s.status !== 'failed' && !ORDEN_ESTADO[s.status]) continue;
    const { data: m, error } = await supabase
      .from('wa_mensajes').select('*')
      .eq('company_id', companyId).eq('wamid', s.id).limit(1).maybeSingle();
    if (error) {
      /* La base todavia no tiene la columna. Se dice una vez por hora, no en
         cada aviso, que llegan tres por mensaje. */
      if (Date.now() - avisoSinColumnas > 3600000) {
        avisoSinColumnas = Date.now();
        console.warn('[wa estado] no se guarda el estado de entrega (falta correr db/whatsapp-entrega.sql?):', error.message);
      }
      return;
    }
    if (!m) continue;
    const cambio = cambioDeEstado(m.estado, s);
    if (!cambio) continue;
    await supabase.from('wa_mensajes').update(cambio).eq('id', m.id);
    if (cambio.estado === 'failed') {
      console.error(`[wa estado] mensaje no entregado (código ${cambio.falla_codigo || 'sin código'})`);
      /* Si lo que no llego lo escribio una persona, que se entere: ella cree
         que el cliente ya lo tiene. Los envios por tandas no avisan: son
         cientos y que Meta no entregue una parte es lo normal. */
      const saludo = aperturaDe();
      const porTandas = Boolean(m.plantilla) && (!saludo || m.plantilla !== saludo.plantilla);
      if (m.de === 'humano' && !porTandas) {
        await push.avisar(companyId, {
          titulo: 'Un mensaje tuyo no le llegó al cliente',
          cuerpo: cambio.falla_motivo.slice(0, 140),
          url: `/bandeja?chat=${m.chat_id}`,
        });
      }
    }
  }
}

/* Meta entrega "al menos una vez": de vez en cuando repite un mensaje que ya
   mando. Sin esto el asistente le contestaba dos veces a la misma pregunta. */
async function yaLlego(companyId, wamid) {
  if (!wamid || typeof wamid !== 'string') return false;
  const { data, error } = await supabase
    .from('wa_mensajes').select('id')
    .eq('company_id', companyId).eq('wamid', wamid.slice(0, 200)).limit(1).maybeSingle();
  return !error && Boolean(data);
}

/* La conversacion que ya tiene esa persona, cuando hoy escribe sin mostrar su
   celular pero antes escribio mostrandolo. */
async function telefonoDeUsuario(companyId, bsuid) {
  const { data, error } = await supabase
    .from('wa_chats').select('telefono')
    .eq('company_id', companyId).eq('wa_user_id', bsuid).limit(1).maybeSingle();
  return (!error && data && data.telefono) || null;
}

/* Lo que escribio el cliente, en la forma en que se guarda. null si es un
   tipo que la bandeja no maneja (ubicacion, sticker, contactos). */
function contenidoDe(msg) {
  const t = msg && msg.type;
  if (t === 'text' && msg.text)         return { tipo: 'text', texto: (msg.text.body || '').slice(0, 1500) };
  if (t === 'audio' && msg.audio)       return { tipo: 'audio', mediaId: msg.audio.id, mime: msg.audio.mime_type, texto: '[nota de voz]' };
  if (t === 'image' && msg.image)       return { tipo: 'image', mediaId: msg.image.id, mime: msg.image.mime_type, texto: msg.image.caption || '[imagen]' };
  if (t === 'document' && msg.document) return { tipo: 'document', mediaId: msg.document.id, mime: msg.document.mime_type, filename: msg.document.filename, texto: msg.document.caption || '[documento]' };
  if (t === 'video' && msg.video)       return { tipo: 'video', mediaId: msg.video.id, mime: msg.video.mime_type, texto: msg.video.caption || '[video]' };
  /* Respuesta a un boton: de un mensaje nuestro con botones (interactive) o
     de un mensaje aprobado (button). Para la conversacion es texto. */
  if (t === 'interactive' && msg.interactive) {
    const r = msg.interactive.button_reply || msg.interactive.list_reply || {};
    return r.title ? { tipo: 'text', texto: String(r.title).slice(0, 200) } : null;
  }
  if (t === 'button' && msg.button && msg.button.text) return { tipo: 'text', texto: String(msg.button.text).slice(0, 200) };
  return null;
}

/* De quien es el mensaje. Si no trae celular se usa el identificador de
   WhatsApp de la persona. */
function remitenteDe(value, msg) {
  const contacto = (value && value.contacts && value.contacts[0]) || {};
  const bsuid = [msg && msg.from_user_id, contacto.user_id].find(esBSUID) || '';
  const perfil = String((contacto.profile && (contacto.profile.name || contacto.profile.username)) || '').slice(0, 60) || null;
  return { from: (msg && msg.from) || '', bsuid, perfil };
}

async function atenderMensaje(companyId, value, msg, alGuardar) {
  const cont = contenidoDe(msg);
  if (!cont) return;

  const { from: celular, bsuid, perfil } = remitenteDe(value, msg);
  let from = celular;
  if (!from && bsuid) from = (await telefonoDeUsuario(companyId, bsuid)) || bsuid;
  /* Sin remitente no hay a quien contestar. Sin esta guarda se creaba una
     conversacion sin telefono y el asistente le escribia a un destino vacio. */
  if (!from) return console.error('[wa webhook] mensaje sin remitente, se ignora:', JSON.stringify(msg).slice(0, 300));

  if (await yaLlego(companyId, msg.id)) return console.log('[wa] mensaje repetido por Meta, se ignora');
  if (msg.id) cont.wamid = msg.id;

  /* procesarEntrante devuelve un motivo cada vez que decide no contestar.
     Antes se descartaba y el bot se quedaba mudo sin dejar rastro. */
  /* Saber que conversaciones nacieron de un anuncio es justo lo que falta
     para cerrar el circulo con la pauta: hoy se ven las conversaciones
     iniciadas pero no de cual anuncio salieron. */
  const origen = origenDe(msg);
  console.log('[wa] entra', msg.type, 'de', from +
    (origen
      ? ` | viene de ${origen.tipo === 'ad' ? 'PAUTA' : 'publicacion'}` +
        (origen.anuncio ? ` ${origen.anuncio}` : '') +
        (origen.titular ? ` "${origen.titular}"` : '')
      : ''));
  const r = await procesarEntrante(companyId, from, cont, perfil, origen, bsuid, alGuardar);
  if (r && r.respuesta) console.log('[wa] respondido ok, chat', r.chat_id);
  else console.log('[wa] SIN RESPUESTA:', (r && r.motivo) || 'sin motivo');

  /* Aviso al celular SOLO cuando de verdad hace falta una persona: el
     asistente pidio ayuda, o no contesto (chat tomado, en silencio, fuera de
     horario, apagado o con una falla). Avisar de cada mensaje seria ruido y
     en dos dias nadie miraria el celular. Lo que quedo en cola no avisa: el
     asistente lo esta contestando junto con el mensaje anterior. */
  if (r && !r.enCola && (r.escalado || !r.respuesta)) {
    const quien = perfil || (esBSUID(from) ? 'Un contacto sin número visible' : '+' + normTel(from));
    const cfg = r.falla ? await leerConfig(companyId) : null;
    const bot = (cfg && cfg.nombre_bot) || 'El asistente';
    await push.avisar(companyId, {
      titulo: r.falla ? `${bot} no pudo responder · ${quien}`
            : r.escalado ? `${quien} necesita una persona` : quien,
      cuerpo: r.falla
        ? (r.falla === 'saldo' ? 'Se acabó el saldo del servicio. Escríbele tú y avísale a Collab.'
                               : 'Hubo una falla. Escríbele tú desde la bandeja.')
        : ((cont.texto || '').slice(0, 140) || 'Te escribió por WhatsApp'),
      /* Directo a esa conversacion en la bandeja, no a la lista. */
      url: r.chat_id ? `/bandeja?chat=${r.chat_id}` : '/bandeja',
    });
  }
}

router.post('/webhook', async (req, res) => {
  if (!revisarFirma(req)) return res.sendStatus(401);
  res.sendStatus(200); /* Meta exige un 200 inmediato */
  const companyId = process.env.WHATSAPP_COMPANY_ID;
  if (!companyId) return console.error('[wa] falta WHATSAPP_COMPANY_ID');

  /* Meta puede juntar varios avisos en una sola llamada. Antes solo se leia
     el primero y lo demas se perdia. */
  for (const en of (req.body && req.body.entry) || []) {
    for (const ch of (en && en.changes) || []) {
      const value = ch && ch.value;
      if (!value) continue;
      if (Array.isArray(value.statuses)) {
        try { await anotarEstados(companyId, value.statuses); }
        catch (e) { console.error('[wa estado]', e.message); }
      }
      for (const msg of (Array.isArray(value.messages) ? value.messages : [])) {
        /* Se espera a que el mensaje quede GUARDADO, no a que el asistente lo
           conteste. Si Meta manda dos mensajes de la misma persona en una
           sola llamada, el segundo tiene que entrar mientras el asistente
           todavia espera para juntar: si se esperara la respuesta del
           primero, el segundo recibiria otra respuesta aparte. */
        await new Promise(sigue => {
          atenderMensaje(companyId, value, msg, sigue)
            .catch(e => console.error('[wa webhook]', e.message))
            .finally(sigue);
        });
      }
    }
  }
});

/* ------------------------------------------------------------------ */
/* API de la bandeja (autenticada)                                     */
/* ------------------------------------------------------------------ */

router.use(requireAuth);

router.get('/estado', async (req, res) => {
  const cfg = await leerConfig(req.companyId);
  res.json({
    modo: modoPrueba() ? 'prueba' : 'real',
    numero: cfg.numero || process.env.WHATSAPP_PHONE_ID || null,
    activo: cfg.activo,
    nombre_bot: cfg.nombre_bot,
    nombre_humano: cfg.nombre_humano,
  });
});

/* Cuanto ha consumido el asistente de esta empresa desde el ultimo despliegue,
   y cuanto de eso salio de cache. Solo numeros: ningun texto de conversacion. */
router.get('/uso', (req, res) => res.json(resumenDeUso(req.companyId)));

/* Conversaciones que nacieron de un envio por tandas y la persona no ha
   contestado. No van en la lista: un envio de 200 sacaba de la vista las
   conversaciones de verdad, porque la lista trae las 200 mas recientes.
   Vuelven a aparecer solas cuando la persona responde o cuando alguien del
   equipo la toma. Una conversacion que ya existia antes del envio nunca se
   esconde: por eso se compara con la fecha en que se creo. */
const MARGEN_NACE_DE_TANDA_MS = 10 * 60 * 1000;
function esTandaSinRespuesta(chat, mensajes, saludo = aperturaDe()) {
  const ms = mensajes || [];
  if (!chat || chat.tomado || chat.no_leido || !ms.length) return false;
  const deTanda = m => m.de === 'humano' && Boolean(m.plantilla) && (!saludo || m.plantilla !== saludo.plantilla);
  if (!ms.every(deTanda)) return false;
  const primero = Math.min(...ms.map(m => new Date(m.ts).getTime()));
  const creado = new Date(chat.creado_en).getTime();
  return Number.isFinite(primero) && Number.isFinite(creado) && Math.abs(primero - creado) < MARGEN_NACE_DE_TANDA_MS;
}
const LISTA_MAX = 200;
const LISTA_PAGINAS = 6;

router.get('/chats', async (req, res) => {
  const todas = req.query.todas === '1';
  const chats = [];
  const porChat = new Map();
  const todosDe = new Map();
  for (let pag = 0; pag < LISTA_PAGINAS && chats.length < LISTA_MAX; pag++) {
    const { data: tramo, error } = await supabase
      .from('wa_chats').select('*')
      .eq('company_id', req.companyId)
      .order('ultimo_ts', { ascending: false })
      .range(pag * LISTA_MAX, pag * LISTA_MAX + LISTA_MAX - 1);
    if (error) {
      if (pag === 0) return res.status(500).json({ error: error.message });
      break;
    }
    if (!tramo || !tramo.length) break;
    const { data: ultimos } = await supabase
      .from('wa_mensajes').select('*')
      .in('chat_id', tramo.map(c => c.id))
      .order('ts', { ascending: false }).limit(600);
    (ultimos || []).forEach(m => {
      if (!porChat.has(m.chat_id)) porChat.set(m.chat_id, m);
      if (!todosDe.has(m.chat_id)) todosDe.set(m.chat_id, []);
      todosDe.get(m.chat_id).push(m);
    });
    for (const c of tramo) {
      if (chats.length >= LISTA_MAX) break;
      if (!todas && esTandaSinRespuesta(c, todosDe.get(c.id))) continue;
      chats.push(c);
    }
    if (tramo.length < LISTA_MAX) break;
  }
  if (!chats.length) return res.json({ chats: [] });
  const anuncios = chats.some(c => c.origen_anuncio) ? await anunciosDe(req.companyId) : new Map();

  res.json({
    chats: chats.map(c => {
      const u = porChat.get(c.id) || {};
      return {
        id: c.id, telefono: c.telefono, nombre: c.nombre || '',
        tomado: c.tomado, no_leido: c.no_leido,
        /* El asistente pidio ayuda y todavia nadie llego. Es distinto de
           "tomado": esto se vence solo y hay que atenderlo ya. */
        escalado: Boolean(c.escalado_hasta && new Date(c.escalado_hasta) > new Date()),
        ultimo: (u.texto || '').slice(0, 90), ultimo_de: u.de || '', ts: c.ultimo_ts,
        /* 'ad' si la conversacion nacio de un anuncio. Quien atiende lo ve en
           la lista y sabe que esa persona ya vio una pieza concreta. */
        origen: c.origen_tipo || null,
        /* Cual anuncio y de que tienda, para verlo desde la lista. */
        anuncio: ((anuncios.get(c.origen_anuncio) || {}).nombre) || null,
        anuncio_tienda: ((anuncios.get(c.origen_anuncio) || {}).tienda) || null,
        /* Escribe sin mostrar su celular: no hay numero que mostrar. */
        sin_numero: esBSUID(c.telefono),
        /* El asistente intento contestar y no pudo. Hay que escribirle. */
        fallo: esAvisoDeFallo(u),
        /* 'failed' si lo ultimo que salio no le llego a la persona. */
        ultimo_estado: (u.de && u.de !== 'cliente' && u.tipo !== 'nota' && u.estado) || '',
      };
    }),
  });
});

router.get('/chats/:id', async (req, res) => {
  const { data: chat } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', req.companyId).eq('id', req.params.id).maybeSingle();
  if (!chat) return res.status(404).json({ error: 'Esa conversacion no existe' });

  if (chat.no_leido) await supabase.from('wa_chats').update({ no_leido: false }).eq('id', chat.id);

  /* Los 300 mas recientes, en orden. Antes se pedian los primeros 300 y en
     una conversacion larga dejaban de verse los mensajes nuevos. */
  const { data: recientes } = await supabase
    .from('wa_mensajes').select('*')
    .eq('chat_id', chat.id).order('ts', { ascending: false }).limit(300);
  const mensajes = (recientes || []).slice().reverse();

  const ap = aperturaDe();
  const ya = ap ? aperturaEnviada(mensajes, ap.plantilla) : null;
  let anuncio = null;
  try {
    anuncio = await anuncioDelChat(req.companyId, chat);
    /* El enlace de la landing, para que la bandeja lo pueda abrir. */
    if (anuncio && anuncio.coleccion) anuncio.landing = await enlaceDeLanding(req.companyId, anuncio.coleccion);
  } catch (e) { console.warn('[wa anuncio]', e.message); }

  res.json({
    chat: {
      /* El anuncio por el que llego: nombre, tienda, texto, enlace, imagen y
         las piezas que muestra. null si no llego por ninguno. */
      anuncio,
      id: chat.id, telefono: chat.telefono, nombre: chat.nombre || '',
      sin_numero: esBSUID(chat.telefono),
      tomado: chat.tomado, silencio_hasta: chat.silencio_hasta,
      escalado_hasta: chat.escalado_hasta,
      escalado: Boolean(chat.escalado_hasta && new Date(chat.escalado_hasta) > new Date()),
      origen_tipo: chat.origen_tipo || null,
      origen_titular: chat.origen_titular || null,
      /* false si ya pasaron 24 horas desde lo ultimo que escribio el cliente:
         WhatsApp no deja mandarle texto libre. En modo prueba no aplica. */
      ventana_abierta: modoPrueba() || ventanaAbierta(mensajes),
      /* El mensaje aprobado para volver a abrir la conversacion, si hay uno. */
      apertura: ap ? {
        texto: textoDeApertura(ap, nombreSaludo(chat)),
        puede: !aperturaBloqueada(ya),
        enviado: ya ? { ts: ya.ts, estado: ya.estado || '', motivo: ya.falla_motivo || '' } : null,
      } : null,
    },
    mensajes: mensajes.map(m => ({
      id: m.id, de: m.de, tipo: m.tipo, texto: m.texto,
      media_id: m.media_id, mime: m.mime, filename: m.filename, ts: m.ts,
      estado: m.estado || '', falla_motivo: m.falla_motivo || '',
      aprobado: Boolean(m.plantilla),
    })),
  });
});

/* Lo que el equipo sabe de un anuncio y Meta no dice: como lo llaman, de que
   tienda es y, sobre todo, que piezas se ven. Se escribe una vez y lo ven
   todos en cada conversacion que llegue por ese anuncio. Tambien lo lee el
   asistente. */
/**
 * Comprobacion: cada landing conectada, leida ahora mismo desde este servidor.
 * Sirve para saber, sin esperar a que escriba un cliente, que el asistente
 * puede leer las piezas de cada anuncio. Solo lee: no cambia nada.
 */
router.get('/landings', async (req, res) => {
  const cfg = await leerConfig(req.companyId);
  if (!cfg.catalogo || !cfg.catalogo.shopify) return res.json({ landings: [] });
  const mapa = await landingsDe(req.companyId);
  const fichas = await anunciosDe(req.companyId);
  const salida = [];
  for (const [id, manejo] of Object.entries(mapa)) {
    const estado = await catalogo.estadoDeColeccion(cfg.catalogo, manejo);
    salida.push({ anuncio_id: id, anuncio: (fichas.get(id) || {}).nombre || null, ...estado });
  }
  res.json({ landings: salida });
});

/* El enlace publico de una landing: siempre hacia la tienda configurada. */
async function enlaceDeLanding(companyId, coleccion) {
  const cfg = await leerConfig(companyId);
  const dominio = cfg.catalogo && cfg.catalogo.shopify;
  const manejo = dominio ? catalogo.manejoDeColeccion(coleccion, dominio) : null;
  return manejo ? `https://${dominio}/collections/${manejo}` : null;
}

router.put('/anuncios/:id', async (req, res) => {
  const id = idDeAnuncio(req.params.id);
  if (!id) return res.status(400).json({ error: 'Ese anuncio no existe' });
  const b = req.body || {};
  const texto = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
  const datos = { actualizado_en: new Date().toISOString() };
  if (b.muestra !== undefined) datos.muestra = texto(b.muestra, 600) || null;
  if (b.nombre  !== undefined) datos.nombre  = texto(b.nombre, 80)   || null;
  if (b.tienda  !== undefined) datos.tienda  = texto(b.tienda, 40)   || null;
  /* La landing: el equipo pega el enlace de la coleccion y se guarda solo su
     nombre. Tiene que ser de la tienda de esta empresa. Vacio la quita. */
  let landing;   /* undefined = no la tocaron; null = quitarla */
  if (b.coleccion !== undefined) {
    const pegado = texto(b.coleccion, 400);
    const cfg = await leerConfig(req.companyId);
    if (!cfg.catalogo || !cfg.catalogo.shopify) return res.status(400).json({ error: 'Esta empresa no tiene tienda configurada.' });
    landing = pegado ? catalogo.manejoDeColeccion(pegado, cfg.catalogo.shopify) : null;
    if (pegado && !landing) return res.status(400).json({ error: 'Ese enlace no es de una colección de la tienda. Copia el enlace completo de la landing.' });
    const landings = { ...(cfg.catalogo.landings || {}) };
    if (landing) landings[id] = landing; else delete landings[id];
    const g = await supabase.from('wa_config')
      .update({ catalogo: { ...cfg.catalogo, landings }, updated_at: new Date().toISOString() })
      .eq('company_id', req.companyId);
    if (g.error) return res.status(500).json({ error: 'No se pudo guardar la landing.' });
  }

  const { data: ya, error } = await supabase.from('wa_anuncios').select('anuncio_id')
    .eq('company_id', req.companyId).eq('anuncio_id', id).maybeSingle();
  if (error) return res.status(503).json({ error: 'Todavía no se puede guardar: falta preparar la base de datos. Avísale a Collab.' });
  const r = ya
    ? await supabase.from('wa_anuncios').update(datos).eq('company_id', req.companyId).eq('anuncio_id', id)
    : await supabase.from('wa_anuncios').insert({ company_id: req.companyId, anuncio_id: id, tipo: 'ad', ...datos });
  if (r.error) return res.status(500).json({ error: 'No se pudo guardar.' });
  anunciosCache.ts = 0;
  res.json({ ok: true, coleccion: landing, landing: landing ? await enlaceDeLanding(req.companyId, landing) : null });
});

/* ------------------------------------------------------------------ */
/* Volver a abrir una conversacion despues de 24 horas                 */
/* ------------------------------------------------------------------ */
/* Traido de Senzo. Pasadas 24 horas sin que el cliente escriba, WhatsApp
   solo deja mandar un mensaje aprobado por Meta. Se configura con el nombre
   del mensaje ya aprobado en WHATSAPP_TPL_SALUDO; sin esa variable esto no
   hace nada y la bandeja solo explica por que no se puede escribir.

   El mensaje aprobado debe tener UNA variable, {{1}}, que es el nombre de la
   persona. Sale una sola vez mientras la persona no conteste, y se puede
   repetir a los 7 dias o si Meta aviso que no lo entrego: insistir con
   mensajes promocionales le baja la calidad al numero. */
const REPETIR_APERTURA_MS = 7 * 24 * 3600 * 1000;

function aperturaDe(env = process.env) {
  const plantilla = String(env.WHATSAPP_TPL_SALUDO || '').trim();
  if (!/^[a-z0-9_]{1,120}$/.test(plantilla)) return null;
  return { plantilla, texto: String(env.WHATSAPP_TPL_SALUDO_TEXTO || ''), idioma: env.WHATSAPP_TPL_LANG || 'es_CO' };
}

/* Lo que de verdad le llega al cliente, para mostrarlo en la bandeja (Meta no
   lo devuelve al enviar). */
function textoDeApertura(ap, nombre) {
  return ap.texto ? ap.texto.split('{{1}}').join(nombre) : `(mensaje aprobado "${ap.plantilla}")`;
}

function ventanaAbierta(mensajes, ahora = Date.now()) {
  const ult = [...(mensajes || [])].reverse().find(m => m.de === 'cliente');
  return Boolean(ult) && dentroDeVentana(ult.ts, ahora);
}

/* Nombre para el saludo ("Hola {{1}}, ..."): el primer nombre si parece un
   nombre de verdad. Si no, "de nuevo", que tambien lee bien. */
function nombreSaludo(chat) {
  const p = String((chat && chat.nombre) || '').trim().split(/\s+/)[0] || '';
  if (/^\p{L}{2,20}$/u.test(p)) return p === p.toUpperCase() ? p[0] + p.slice(1).toLowerCase() : p;
  return 'de nuevo';
}

/* El ultimo envio de ese mensaje aprobado desde que la persona escribio por
   ultima vez. */
function aperturaEnviada(mensajes, plantilla) {
  const ms = mensajes || [];
  const ult = ms.map(m => m.de).lastIndexOf('cliente');
  return ms.slice(ult + 1).reverse().find(m => m.plantilla === plantilla) || null;
}
const aperturaBloqueada = (m, ahora = Date.now()) =>
  Boolean(m) && m.estado !== 'failed' && ahora - new Date(m.ts).getTime() < REPETIR_APERTURA_MS;

/* Meta exige el codigo de idioma EXACTO con que se aprobo, asi que se prueban
   los de español hasta que uno pase y el que funcione queda en el log. */
async function enviarPlantilla(telefono, ap, nombre) {
  if (modoPrueba()) return { ok: true, simulado: true };
  const candidatos = [...new Set([ap.idioma, 'es_CO', 'es', 'es_ES', 'es_MX'])];
  let r = null, cuerpo = '';
  for (const code of candidatos) {
    r = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', ...destinoWA(telefono), type: 'template',
        template: { name: ap.plantilla, language: { code },
                    components: [{ type: 'body', parameters: [{ type: 'text', text: String(nombre) }] }] },
      }),
    });
    if (r.ok) {
      if (code !== ap.idioma) console.log(`[wa aprobado] "${ap.plantilla}" existe en "${code}": conviene poner WHATSAPP_TPL_LANG=${code}`);
      return { ok: true, wamid: await wamidDe(r) };
    }
    cuerpo = await r.text().catch(() => '');
    if (!/132001/.test(cuerpo)) break;   /* el error no es de idioma: no tiene sentido seguir probando */
  }
  console.error(`[wa aprobado] "${ap.plantilla}" fallo:`, r && r.status, cuerpo.slice(0, 400));
  const cod = (cuerpo.match(/"code":\s*(\d+)/) || [])[1];
  return { ok: false, codigo: cod ? Number(cod) : null,
           error: `WhatsApp no dejó enviar el mensaje${cod ? ' (código ' + cod + ')' : ''}. Intenta de nuevo en un rato.` };
}

router.post('/chats/:id/iniciar', async (req, res) => {
  const ap = aperturaDe();
  if (!ap) return res.status(503).json({ error: 'Todavía no hay un mensaje aprobado por Meta para volver a abrir conversaciones.' });

  const { data: chat } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', req.companyId).eq('id', req.params.id).maybeSingle();
  if (!chat) return res.status(404).json({ error: 'Esa conversación no existe' });

  const { data: recientes } = await supabase
    .from('wa_mensajes').select('*')
    .eq('chat_id', chat.id).order('ts', { ascending: false }).limit(300);
  const mensajes = (recientes || []).slice().reverse();
  if (aperturaBloqueada(aperturaEnviada(mensajes, ap.plantilla))) {
    return res.status(409).json({ error: 'Ese mensaje ya se le envió y todavía no ha contestado. Se puede repetir pasados 7 días.' });
  }

  const nombre = nombreSaludo(chat);
  const env = await enviarPlantilla(chat.telefono, ap, nombre);
  if (!env.ok) return res.status(400).json({ error: env.error });

  await agregarMensaje(chat, 'humano', { texto: textoDeApertura(ap, nombre), wamid: env.wamid, plantilla: ap.plantilla }, req.userId);
  /* Quien vuelve a abrir la conversacion es quien la atiende cuando la
     persona conteste, igual que en Senzo. Si prefiere que conteste el
     asistente, apaga "Atender yo". */
  await supabase.from('wa_chats')
    .update({ tomado: true, tomado_por: req.userId, silencio_hasta: null, escalado_hasta: null,
              no_leido: false, ultimo_ts: new Date().toISOString() })
    .eq('id', chat.id);
  olvidarFallo(chat.id);
  res.json({ ok: true, simulado: Boolean(env.simulado) });
});

/* ------------------------------------------------------------------ */
/* Reactivacion: el mensaje aprobado a una lista de clientes           */
/* ------------------------------------------------------------------ */

/* Escribirle primero a alguien que no nos ha escrito es lo mas delicado que
   hace esta linea: cuesta plata por mensaje, y si la gente lo reporta Meta le
   baja la calidad al numero y con eso se cae tambien la atencion de todos los
   dias. Por eso todo aqui viene con el freno puesto:

   - Sin "enviar: true" no sale nada: la llamada solo dice que pasaria.
   - Tandas de maximo 100.
   - Solo en el horario en que la ley deja mandar mensajes comerciales:
     lunes a viernes de 7 a 7, sabados de 8 a 3, nunca domingos ni festivos.
   - No se le escribe a quien pidio que no, a quien ya se le mando un mensaje
     aprobado en los ultimos 30 dias, a quien esta hablando con nosotros en
     este momento, ni a quien atiende una persona del equipo.
   - Si Meta rechaza por algo que le va a pasar a toda la tanda (no hay medio
     de pago, el mensaje no esta aprobado, se alcanzo el limite), se para ahi. */
const TANDA_MAX = 100;
const PAUSA_ENTRE_ENVIOS_MS = () => { const n = Number(process.env.WHATSAPP_PAUSA_TANDA_MS); return Number.isFinite(n) && n >= 0 ? n : 250; };
const DIAS_ENTRE_APROBADOS = 30;
/* Tope de mensajes aprobados por dia para toda la empresa, sumando las tandas.
   Es el freno contra un error que repita la llamada: sin el, cien por tanda no
   limita nada. */
const TOPE_DIARIO = () => { const n = Number(process.env.WHATSAPP_TOPE_DIARIO); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 200; };

async function aprobadosDeHoy(companyId, ahora = new Date()) {
  const bogota = new Date(ahora.getTime() - 5 * 3600 * 1000);
  const inicio = new Date(Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth(), bogota.getUTCDate(), 5, 0, 0));
  const { data, error } = await supabase.from('wa_mensajes').select('id, plantilla')
    .eq('company_id', companyId).gte('ts', inicio.toISOString()).not('plantilla', 'is', null).limit(5000);
  if (error) throw new Error('no se pudo contar lo enviado hoy: ' + error.message);
  return (data || []).length;
}
/* Festivos de Colombia de aqui a marzo de 2027. Si esto se sigue usando
   despues, hay que alargar la lista: una fecha que no este aqui se trata como
   dia habil. */
const FESTIVOS = new Set(['2026-12-25', '2027-01-01', '2027-01-11', '2027-03-22', '2027-03-25', '2027-03-26']);

function horarioComercial(ahora = new Date()) {
  const bogota = new Date(ahora.getTime() - 5 * 3600 * 1000);   /* Bogota es UTC-5 todo el año */
  const dia = bogota.getUTCDay(), hora = bogota.getUTCHours();
  if (FESTIVOS.has(bogota.toISOString().slice(0, 10))) return { ok: false, motivo: 'Hoy es festivo. Los mensajes comerciales no salen en festivos.' };
  if (dia === 0) return { ok: false, motivo: 'Hoy es domingo. Los mensajes comerciales no salen los domingos.' };
  const [desde, hasta] = dia === 6 ? [8, 15] : [7, 19];
  if (hora < desde || hora >= hasta) {
    return { ok: false, motivo: `Fuera de horario. Los mensajes comerciales salen de lunes a viernes de 7 a. m. a 7 p. m. y los sábados de 8 a. m. a 3 p. m.` };
  }
  return { ok: true };
}

/* El celular de una lista, listo para WhatsApp. Un celular colombiano sin
   indicativo (10 digitos que empiezan por 3) se completa con el 57. Lo que no
   parezca un numero de verdad se descarta: en caja a veces queda un relleno
   como 2222222 o 3000000000. */
function telefonoDeLista(t) {
  let d = String(t == null ? '' : t).replace(/\D/g, '');
  if (d.length === 10 && d[0] === '3') d = '57' + d;
  if (d.length < 10 || d.length > 15) return null;
  if (/^(\d)\1+$/.test(d) || /^57(\d)\1{9}$/.test(d) || /0{7,}$/.test(d)) return null;
  return d;
}

/* El nombre con que se saluda. Hasta dos palabras, con mayuscula inicial.
   Si no parece un nombre, "de nuevo", que lee bien: "Hola de nuevo, ...". */
function nombreDeLista(n) {
  const partes = String(n == null ? '' : n).trim().split(/\s+/).filter(Boolean).slice(0, 2);
  if (!partes.length || !partes.every(p => /^\p{L}{2,20}$/u.test(p))) return 'de nuevo';
  return partes.map(p => p[0].toLocaleUpperCase('es') + p.slice(1).toLocaleLowerCase('es')).join(' ');
}

/* Quien respondio que no quiere mensajes. Queda como nota en la conversacion
   para no depender de una columna nueva en la base. */
const NOTA_BAJA = 'No volver a escribirle: respondió que no quiere recibir mensajes.';
const TEXTO_BAJA = 'Listo, no te volvemos a escribir por aquí. Si algún día quieres ver algo, aquí estamos. ¡Gracias!';
const esNotaDeBaja = m => Boolean(m && m.tipo === 'nota' && String(m.texto || '').startsWith('No volver a escribirle'));

/* Solo respuestas que son nada mas que el "no". "No, gracias, pero ¿tienen
   camisas?" no entra aqui: eso es una clienta que quiere algo y sigue su
   camino normal. */
const PIDE_BAJA = /^\s*(no|no,?\s+(muchas\s+)?gracias|no\s+m[aá]s(\s+mensajes)?|no\s+quiero(\s+recibir)?(\s+m[aá]s)?(\s+estos)?(\s+mensajes)?|no\s+me\s+escriban(\s+m[aá]s)?|no\s+me\s+interesa|stop|baja|cancelar|salir)\s*[.!]*\s*$/i;
const pideBaja = texto => PIDE_BAJA.test(String(texto || ''));

/* Quien lo dice dentro de una frase mas larga ("por favor no me vuelvan a
   contactar, tienen un servicio terrible") no entra por pideBaja, porque eso
   lo debe leer una persona. Pero tampoco se le vuelve a escribir por tandas,
   aunque nadie haya dejado la nota. */
const PIDE_NO_CONTACTO = /\bno\s+(me\s+)?(vuelvan|vuelva|vuelvas|volver)\s+a\s+(contactar|escribir|llamar|molestar)(me|nos)?\b|\bno\s+me\s+(contacten|escriban|llamen|molesten|manden|env[ií]en)\b|\bdejen\s+de\s+(escribir|contactar|mandar|enviar|molestar)(me|nos)?\b|\bno\s+quiero\s+(recibir\s+)?(m[aá]s\s+)?(sus\s+|estos\s+)?mensajes\b|\b(s[aá]quenme|elim[ií]nenme|b[oó]rrenme)\b|\b(eliminen|borren|quiten|saquen)\s+mi\s+n[uú]mero\b/i;
const pideNoContacto = texto => PIDE_NO_CONTACTO.test(String(texto || ''));

/* Por que no se le escribe a esta persona, o null si si se puede. */
function razonParaSaltar(chat, mensajes, ahora = Date.now()) {
  if (!chat) return null;
  const ms = mensajes || [];
  if (ms.some(esNotaDeBaja)) return 'pidió no recibir mensajes';
  if (ms.some(m => m.de === 'cliente' && m.tipo !== 'nota' && pideNoContacto(m.texto))) return 'pidió no recibir mensajes';
  if (chat.tomado) return 'la está atendiendo una persona del equipo';
  if (ventanaAbierta(ms, ahora)) return 'está hablando con nosotros en este momento';
  const limite = ahora - DIAS_ENTRE_APROBADOS * 24 * 3600 * 1000;
  if (ms.some(m => m.plantilla && m.estado !== 'failed' && new Date(m.ts).getTime() > limite)) {
    return `ya se le envió un mensaje aprobado en los últimos ${DIAS_ENTRE_APROBADOS} días`;
  }
  return null;
}

/* Errores de Meta que le van a pasar igual a todos los de la tanda. */
const CODIGOS_QUE_PARAN = {
  131042: 'La cuenta de WhatsApp no tiene medio de pago. Hay que agregarlo en Meta antes de enviar.',
  132001: 'Ese mensaje no existe o todavía no está aprobado por Meta.',
  132015: 'Meta pausó ese mensaje por calidad.',
  132016: 'Meta desactivó ese mensaje por calidad.',
  131048: 'Meta frenó los envíos de esta línea por reportes de spam.',
  131056: 'Se alcanzó el límite de envíos por ahora.',
  130429: 'Se alcanzó el límite de envíos por ahora.',
  190:    'La conexión con WhatsApp venció. Hay que renovar el acceso.',
  10:     'La conexión con WhatsApp no tiene permiso para enviar.',
};

async function reactivar(companyId, userId, cuerpo, ahora = new Date()) {
  const b = cuerpo || {};
  const plantilla = String(b.plantilla || '').trim();
  const texto     = String(b.texto || '').trim();
  const idioma    = String(b.idioma || process.env.WHATSAPP_TPL_LANG || 'es_CO').trim();
  const enviar    = b.enviar === true;
  if (!/^[a-z0-9_]{1,120}$/.test(plantilla)) return { status: 400, json: { error: 'Falta el nombre del mensaje aprobado.' } };
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(idioma)) return { status: 400, json: { error: 'El idioma del mensaje no es válido.' } };
  if (!texto || texto.length > 1024 || texto.split('{{1}}').length !== 2 || /\{\{(?!1\}\})/.test(texto)) {
    return { status: 400, json: { error: 'Falta el texto del mensaje aprobado, con {{1}} donde va el nombre.' } };
  }
  if (!Array.isArray(b.contactos) || !b.contactos.length) return { status: 400, json: { error: 'Falta la lista de contactos.' } };
  if (b.contactos.length > TANDA_MAX) return { status: 400, json: { error: `Máximo ${TANDA_MAX} contactos por tanda.` } };
  let cupo = Infinity;
  if (enviar) {
    const h = horarioComercial(ahora);
    if (!h.ok) return { status: 409, json: { error: h.motivo } };
    cupo = TOPE_DIARIO() - await aprobadosDeHoy(companyId, ahora);
    if (cupo <= 0) return { status: 409, json: { error: `Ya se llegó al tope de ${TOPE_DIARIO()} mensajes aprobados por hoy.` } };
  }

  const ap = { plantilla, texto, idioma };
  const r = { ok: true, simulado: !enviar || modoPrueba(), total: b.contactos.length,
              enviados: 0, saltados: [], fallidos: [], detenido: null };
  const vistos = new Set();
  let primero = true;
  for (let i = 0; i < b.contactos.length; i++) {
    const c = b.contactos[i] || {};
    const fila = i + 1;
    const tel = telefonoDeLista(c.telefono);
    if (!tel) { r.saltados.push({ fila, motivo: 'el celular no es válido' }); continue; }
    if (vistos.has(tel)) { r.saltados.push({ fila, motivo: 'está repetido en la lista' }); continue; }
    vistos.add(tel);

    const { data: chatYa } = await supabase.from('wa_chats').select('*')
      .eq('company_id', companyId).eq('telefono', tel).maybeSingle();
    let mensajes = [];
    if (chatYa) {
      const { data } = await supabase.from('wa_mensajes').select('*')
        .eq('chat_id', chatYa.id).order('ts', { ascending: false }).limit(300);
      mensajes = (data || []).slice().reverse();
    }
    const motivo = razonParaSaltar(chatYa, mensajes, ahora.getTime());
    if (motivo) { r.saltados.push({ fila, motivo }); continue; }

    const nombre = nombreDeLista(c.nombre);
    if (!enviar) { r.enviados++; continue; }
    if (r.enviados >= cupo) { r.detenido = `Se llegó al tope de ${TOPE_DIARIO()} mensajes aprobados por hoy. El resto queda para mañana.`; break; }

    if (!primero) await new Promise(ok => setTimeout(ok, PAUSA_ENTRE_ENVIOS_MS()));
    primero = false;
    const env = await enviarPlantilla(tel, ap, nombre);
    if (!env.ok) {
      r.fallidos.push({ fila, motivo: env.error });
      if (CODIGOS_QUE_PARAN[env.codigo]) { r.detenido = CODIGOS_QUE_PARAN[env.codigo]; break; }
      /* Tres seguidos sin que ninguno haya salido: algo anda mal con la tanda
         entera, y seguir es gastar la lista. */
      if (r.enviados === 0 && r.fallidos.length >= 3) { r.detenido = 'Los tres primeros envíos fallaron. No se siguió con el resto.'; break; }
      continue;
    }
    const chat = chatYa || await buscarOCrearChat(companyId, tel, nombre === 'de nuevo' ? null : nombre);
    await agregarMensaje(chat, 'humano', { texto: textoDeApertura(ap, nombre), wamid: env.wamid, plantilla }, userId);
    await supabase.from('wa_chats').update({ ultimo_ts: new Date().toISOString() }).eq('id', chat.id);
    r.enviados++;
  }
  console.log(`[wa reactivacion] "${plantilla}" ${enviar ? 'ENVIO' : 'simulacro'}: ${r.enviados} de ${r.total}, ` +
              `${r.saltados.length} saltados, ${r.fallidos.length} fallidos${r.detenido ? ', DETENIDO: ' + r.detenido : ''}`);
  return { status: 200, json: r };
}

router.post('/reactivacion', async (req, res) => {
  try {
    const r = await reactivar(req.companyId, req.userId, req.body);
    res.status(r.status).json(r.json);
  } catch (e) {
    console.error('[wa reactivacion]', e.message);
    res.status(500).json({ error: 'No se pudo completar la tanda.' });
  }
});

router.post('/chats/:id/enviar', async (req, res) => {
  const texto = String(req.body?.texto || '').trim();
  if (!texto) return res.status(400).json({ error: 'Escribe un mensaje' });

  const { data: chat } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', req.companyId).eq('id', req.params.id).maybeSingle();
  if (!chat) return res.status(404).json({ error: 'Esa conversacion no existe' });

  const env = await enviarWhatsApp(chat.telefono, texto);
  if (!env.ok) return res.status(400).json({ error: env.error });

  await agregarMensaje(chat, 'humano', { texto, wamid: env.wamid }, req.userId);
  olvidarFallo(chat.id);   /* ya contesto una persona: no hay nada que reintentar */

  /* Si una persona escribe, el bot se calla un rato en esa conversacion.
     Y si el chat venia escalado, ya llego quien tenia que llegar: se limpia
     la marca para que no siga pintada de rojo en el panel. */
  const cfg = await leerConfig(req.companyId);
  const hasta = new Date(Date.now() + (cfg.silencio_min || 45) * 60000).toISOString();
  await supabase.from('wa_chats')
    .update({ silencio_hasta: hasta, escalado_hasta: null, no_leido: false, ultimo_ts: new Date().toISOString() })
    .eq('id', chat.id);

  res.json({ ok: true, simulado: Boolean(env.simulado), silencio_hasta: hasta });
});

/* ------------------------------------------------------------------ */
/* Avisos al celular                                                    */
/* ------------------------------------------------------------------ */

router.get('/push/llave', async (req, res) => {
  const key = await push.llavePublica();
  res.json({ key: key || null });
});

router.post('/push/suscribir', async (req, res) => {
  const ok = await push.suscribir(req.companyId, req.body && req.body.sub);
  if (!ok) return res.status(400).json({ error: 'No se pudo guardar el aviso' });
  res.json({ ok: true });
});

router.post('/push/desuscribir', async (req, res) => {
  await push.desuscribir(req.companyId, (req.body && req.body.endpoint) || '');
  res.json({ ok: true });
});

/**
 * El archivo de un mensaje, para mostrarlo en la bandeja.
 *
 * El filtro por empresa no sobra: el id de Meta es un numero y esta app
 * atiende a varias empresas, asi que sin esta comprobacion quien conozca un id
 * podria ver la foto que le mandaron a otro cliente.
 */
router.get('/media/:mediaId', async (req, res) => {
  const id = media.idLimpio(req.params.mediaId);
  if (!id) return res.sendStatus(400);

  const { data: fila } = await supabase
    .from('wa_mensajes').select('id')
    .eq('company_id', req.companyId).eq('media_id', id)
    .limit(1).maybeSingle();
  if (!fila) return res.sendStatus(404);

  const archivo = await media.obtener(id);
  if (!archivo) return res.sendStatus(404);

  /* Privado a proposito: lleva fotos de clientes y no puede quedar en ninguna
     cache compartida. */
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.type(archivo.mime || 'application/octet-stream');
  res.send(archivo.buf);
});

/**
 * Enviar una foto, un video o un documento desde la bandeja.
 *
 * Llega en base64 porque es lo que el navegador manda mas facil desde un
 * input de archivo, y el limite de 30mb del servidor da para los 16MB de video
 * que acepta WhatsApp, que en base64 pesan unos 21.
 */
router.post('/chats/:id/enviar-media', async (req, res) => {
  const { filename, dataB64, caption } = req.body || {};
  if (!dataB64) return res.status(400).json({ error: 'Falta el archivo' });
  /* El tipo se deduce de la extension cuando el computador no lo dice (pasa
     con Excel sin Office instalado). Lo que WhatsApp no recibe se rechaza
     aqui, con un mensaje que se entienda. */
  const mime = media.mimeArchivo(req.body.mime, filename);
  if (!mime) return res.status(400).json({ error: 'WhatsApp no recibe ese tipo de archivo. Sirven fotos, videos, PDF, Excel, Word y PowerPoint.' });

  const { data: chat } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', req.companyId).eq('id', req.params.id).maybeSingle();
  if (!chat) return res.status(404).json({ error: 'Esa conversación no existe' });

  let buf;
  try {
    buf = Buffer.from(String(dataB64), 'base64');
  } catch (e) {
    return res.status(400).json({ error: 'El archivo llegó dañado' });
  }
  if (!buf.length) return res.status(400).json({ error: 'El archivo llegó vacío' });

  const subida = await media.subirAMeta(buf, mime, filename);
  if (!subida.ok) return res.status(400).json({ error: subida.error });

  const env = await media.enviarArchivo(chat.telefono, subida.mediaId, subida.tipo, caption, filename);
  if (!env.ok) return res.status(400).json({ error: env.error });

  await agregarMensaje(chat, 'humano', {
    tipo: subida.tipo,
    texto: String(caption || '').slice(0, 1000),
    mediaId: subida.mediaId,
    mime,
    filename: filename || null,
    wamid: env.wamid,
  }, req.userId);
  olvidarFallo(chat.id);

  /* Mismo trato que un mensaje de texto: si escribio una persona, el asistente
     se calla un rato y la peticion de ayuda queda atendida. */
  const cfg = await leerConfig(req.companyId);
  const hasta = new Date(Date.now() + (cfg.silencio_min || 45) * 60000).toISOString();
  await supabase.from('wa_chats')
    .update({ silencio_hasta: hasta, escalado_hasta: null, no_leido: false,
              ultimo_ts: new Date().toISOString() })
    .eq('id', chat.id);

  res.json({ ok: true, media_id: subida.mediaId, tipo: subida.tipo });
});

router.post('/chats/:id/tomar', async (req, res) => {
  const tomado = Boolean(req.body?.tomado);
  const { data: chat } = await supabase
    .from('wa_chats').select('*')
    .eq('company_id', req.companyId).eq('id', req.params.id).maybeSingle();
  if (!chat) return res.status(404).json({ error: 'Esa conversacion no existe' });

  await supabase.from('wa_chats').update({
    tomado,
    tomado_por: tomado ? req.userId : null,
    silencio_hasta: null,   /* al tomar o al devolver, el reloj de silencio se reinicia */
    escalado_hasta: null,   /* alguien se hizo cargo, o lo devolvio: la peticion de ayuda ya no aplica */
  }).eq('id', chat.id);

  res.json({ ok: true, tomado });
  if (tomado) olvidarFallo(chat.id);

  /* El fix del limbo, heredado de Senzo: si la persona devuelve el chat al
     asistente y el cliente quedo esperando respuesta, el asistente contesta ya. */
  if (!tomado) {
    try {
      const hist = (await historialDe(chat.id)).filter(m => !esAvisoDeFallo(m));
      const ult  = hist[hist.length - 1];
      /* Solo si lo que quedo sin responder es de las ultimas 24 horas. En
         Senzo, devolverle al asistente un chat viejo lo puso a contestar el
         4 de diciembre un mensaje del 12 de noviembre: WhatsApp lo rechaza por
         estar fuera de la ventana, y encima se contesta algo que ya no viene
         al caso. Y si el asistente ya esta respondiendo, no se le suma otra. */
      if (ult && ult.de === 'cliente' && dentroDeVentana(ult.ts) && !pensando.has(chat.id)) {
        const cfg = await leerConfig(req.companyId);
        if (cfg.activo) {
          const salida = await correrAsistente(cfg, hist);
          /* La persona devolvio el chat, pero pudo volver a tomarlo mientras
             el asistente pensaba. Misma relectura que en procesarEntrante. */
          if (salida.texto && !(await alguienTomoElChat(chat.id))) {
            const esPrimero = !hist.some(m => m.de === 'bot' && m.tipo !== 'nota');
            const texto = aFormatoWhatsApp(conAvisoLegal(esPrimero, salida.texto, cfg));
            const env = await enviarWhatsApp(chat.telefono, texto);
            if (env.ok) {
              await agregarMensaje({ id: chat.id, company_id: chat.company_id }, 'bot', { texto, wamid: env.wamid });
              for (const p of (salida.productos || []).slice(0, 3)) {
                if (!p.imagen) continue;
                const pie = pieDeFoto(p);
                const e = await enviarImagen(chat.telefono, p.imagen, pie);
                if (e.ok) await agregarMensaje({ id: chat.id, company_id: chat.company_id }, 'bot', { tipo: 'image', texto: pie, wamid: e.wamid });
              }
              await supabase.from('wa_chats')
                .update({ ultimo_ts: new Date().toISOString() }).eq('id', chat.id);
            }
          }
        }
      }
    } catch (e) { console.error('[wa devolver]', e.message); }
  }
});

/* Simulador: mismo camino que el webhook real, sin linea conectada. */
router.post('/simular', async (req, res) => {
  const telefono = String(req.body?.telefono || '').trim();
  const texto    = String(req.body?.texto || '').trim();
  if (!telefono || !texto) return res.status(400).json({ error: 'Falta el telefono o el mensaje' });
  try {
    const r = await procesarEntrante(req.companyId, telefono, { tipo: 'text', texto }, req.body?.nombre || null);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[wa simular]', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* Configuracion del cerebro, editable sin desplegar. */
router.get('/config', async (req, res) => res.json(await leerConfig(req.companyId)));

router.put('/config', async (req, res) => {
  const b = req.body || {};
  /* Antes esto escribia la fila entera con valores por defecto: mandar solo
     { horario } borraba el system_prompt, la base de conocimiento y el
     catalogo de la empresa. Ahora lo que no venga se conserva. */
  const actual = await leerConfig(req.companyId);
  const campo = (k, def) => (b[k] !== undefined ? b[k]
                           : (actual[k] !== undefined && actual[k] !== null ? actual[k] : def));
  const fila = {
    company_id: req.companyId,
    activo:            b.activo !== undefined ? Boolean(b.activo) : (actual.activo !== false),
    numero:            campo('numero', null),
    nombre_bot:        campo('nombre_bot', 'Asistente'),
    nombre_humano:     campo('nombre_humano', 'nuestro equipo'),
    system_prompt:     campo('system_prompt', null),
    base_conocimiento: campo('base_conocimiento', null),
    horario:           campo('horario', { modo: 'siempre' }),
    silencio_min:      Number(campo('silencio_min', 45)) || 45,
    escalamiento_min:  Number(campo('escalamiento_min', 90)) || 90,
    catalogo:          campo('catalogo', null),
    updated_at:        new Date().toISOString(),
  };
  const { error } = await supabase.from('wa_config').upsert(fila, { onConflict: 'company_id' });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

/* Al arrancar se deja el catalogo cargado para las empresas que lo tengan.
   Sin esto, el primer cliente que pregunte por producto espera los diez
   segundos que toma bajar el catalogo entero. Si falla no pasa nada: se
   carga sola en la primera busqueda. */
setTimeout(async () => {
  try {
    const { data } = await supabase.from('wa_config').select('catalogo').not('catalogo', 'is', null);
    const vistos = new Set();
    for (const fila of data || []) {
      const c = fila.catalogo;
      if (!c || !c.shopify || vistos.has(c.shopify)) continue;
      vistos.add(c.shopify);
      await catalogo.precalentar(c);
    }
  } catch (e) {
    console.error('[catalogo] precalentado:', e.message);
  }
}, 3000).unref();   /* que no sea esto lo que mantenga vivo al proceso */

/* El seguimiento revisa una vez por minuto, y solo si alguien lo prendio. */
if (seguimientoActivo()) {
  console.log('[wa seguimiento] PRENDIDO: un mensaje a quien dejo de responder, y maximo dos');
  setInterval(() => { barrerSeguimientos().catch(e => console.error('[wa seguimiento]', e.message)); }, 60000).unref();
} else {
  console.log('[wa seguimiento] apagado (se prende con WHATSAPP_SEGUIMIENTO=1)');
}

module.exports = router;
module.exports.procesarEntrante = procesarEntrante;

/* Expuesto solo para pruebas de la logica pura, sin base de datos. */
module.exports._test = { botDebeResponder, conAvisoLegal, armarSystem, normTel, razonParaCallar,
                         origenDe, textoDeOrigen, idDeAnuncio, pieDeFoto, aFormatoWhatsApp,
                         firmaCoincide, modoFirma, revisarFirma, personaEntro,
                         llaveChat, dentroDeVentana, cambioDeEstado, contenidoDe, remitenteDe,
                         causaDeFallo, textoDeFallo, esAvisoDeFallo,
                         aperturaDe, textoDeApertura, ventanaAbierta, nombreSaludo,
                         aperturaEnviada, aperturaBloqueada, anotarEstados, atenderMensaje,
                         pensando, fallos, conLoPendienteAlFinal, fotosQueVienenAlCaso,
                         enlaceDeMeta, imagenDeMeta, anuncioDelChat, origenParaElAsistente,
                         olvidarAnuncios: () => { anunciosCache.ts = 0; },
                         conTildes, tallaDelMensaje,
                         seguimientoQueToca, barrerSeguimientos, SEGUIMIENTOS, seguimientoActivo,
                         esperaParaAgrupar, correrAsistente, dijoQueNo, piezasYaEnviadas, conLaLanding, conSaludo, conEnlaceDeLanding, loQueLeeElModelo,
                         hayHumano, proximaApertura, ventanasDe, textoDeHorario,
                         systemEnBloques, textoDelSystem, anotarUso, resumenDeUso, llamarClaude, USO,
                         reactivar, horarioComercial, telefonoDeLista, nombreDeLista, razonParaSaltar, pideBaja,
                         pideNoContacto, esTandaSinRespuesta,
                         NOTA_BAJA, TEXTO_BAJA, TANDA_MAX };
