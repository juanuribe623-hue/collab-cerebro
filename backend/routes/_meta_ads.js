/**
 * Lector de la pauta de Meta. Solo lectura: este modulo no crea, no pausa y
 * no cambia nada en la cuenta publicitaria. Baja numeros y los traduce a
 * filas limpias.
 *
 * El token va en la cabecera Authorization, no en la URL. En la URL quedaria
 * escrito en los logs de cualquier proxy del camino.
 *
 * Necesita en el entorno (Railway, nunca en el codigo):
 *   META_ADS_TOKEN        token de un usuario del sistema con permiso ads_read
 *   META_AD_ACCOUNT_ID    solo los digitos, sin el prefijo act_
 */
const GRAPH = 'https://graph.facebook.com/v21.0';

/* Los campos se piden explicitos. Pedir el default traeria columnas que no
   usamos y haria la respuesta mas pesada sin motivo. */
const CAMPOS = [
  'date_start', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name',
  'ad_id', 'ad_name', 'objective', 'spend', 'impressions', 'reach',
  'frequency', 'inline_link_clicks', 'actions',
].join(',');

/**
 * De cual tienda es la campaña. Sale del nombre, donde ya viene codificado.
 * Meta no tiene este dato y ningun conector lo trae; es el que despues
 * permite poner la pauta al lado de las ventas de cada sede.
 *
 * Se mira Cartagena primero: una campaña llamada "Cartagena 79" es de
 * Cartagena, no de la Calle 79. Si manaña nace una sede nueva, se agrega
 * una linea aqui y el historico se recalcula en la siguiente sincronizacion.
 */
function tiendaDe(nombreCampana) {
  const n = String(nombreCampana || '').toLowerCase();
  if (n.includes('cartagena') || n.includes('amurallada') || n.includes('santo domingo')) return 'cartagena';
  if (n.includes('109')) return '109';
  if (n.includes('79'))  return '79';
  return 'sin definir';
}

/**
 * Traduce el objetivo de Meta a una palabra que se entienda.
 *
 * Ojo: esta columna es descriptiva, no es la que protege de la mala lectura.
 * Lo que protege es que conversaciones, clics_enlace y visitas_pagina sean
 * columnas separadas. Si esta traduccion se equivoca con un objetivo nuevo,
 * igual no se pueden sumar peras con manzanas. Por eso tambien se guarda el
 * valor crudo en objetivo_meta.
 */
function objetivoDe(objective) {
  const o = String(objective || '').toUpperCase();
  if (o.includes('TRAFFIC') || o === 'LINK_CLICKS')              return 'trafico';
  if (o.includes('AWARENESS') || o === 'REACH')                  return 'alcance';
  if (o.includes('MESSAG') || o.includes('ENGAGEMENT') ||
      o.includes('LEAD')   || o.includes('SALES'))               return 'mensajes';
  return 'otro';
}

/* Meta devuelve las acciones como una lista de { action_type, value }. */
function accion(actions, tipo) {
  if (!Array.isArray(actions)) return 0;
  const a = actions.find(x => x && x.action_type === tipo);
  return a ? Math.round(Number(a.value) || 0) : 0;
}

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Una fila de Meta se vuelve una fila de pauta_meta_diaria. */
function aFila(companyId, r) {
  return {
    company_id:     companyId,
    fecha:          r.date_start,
    anuncio_id:     String(r.ad_id),
    campana_id:     r.campaign_id ? String(r.campaign_id) : null,
    campana:        r.campaign_name || null,
    conjunto_id:    r.adset_id ? String(r.adset_id) : null,
    conjunto:       r.adset_name || null,
    anuncio:        r.ad_name || null,
    objetivo:       objetivoDe(r.objective),
    objetivo_meta:  r.objective || null,
    tienda:         tiendaDe(r.campaign_name),
    gasto:          Math.round(num(r.spend) * 100) / 100,
    impresiones:    Math.round(num(r.impressions)),
    alcance:        Math.round(num(r.reach)),
    frecuencia:     Math.round(num(r.frequency) * 100) / 100,

    /* "Conversaciones de mensajes iniciadas", el mismo numero que muestra el
       administrador de anuncios para los conjuntos de mensajes. */
    conversaciones: accion(r.actions, 'onsite_conversion.messaging_conversation_started_7d'),
    clics_enlace:   Math.round(num(r.inline_link_clicks)),
    visitas_pagina: accion(r.actions, 'landing_page_view'),

    actualizado_en: new Date().toISOString(),
  };
}

/**
 * Baja el rango completo, pagina por pagina.
 * since / until en formato YYYY-MM-DD, hora de Bogota.
 */
async function insightsDiarios(companyId, since, until) {
  const token = process.env.META_ADS_TOKEN;
  const cuenta = String(process.env.META_AD_ACCOUNT_ID || '').replace(/\D/g, '');
  if (!token)  throw new Error('falta META_ADS_TOKEN en el entorno');
  if (!cuenta) throw new Error('falta META_AD_ACCOUNT_ID en el entorno (solo digitos)');

  const filas = [];
  let despues = null;
  let vueltas = 0;

  /* Se pagina con el cursor, no siguiendo paging.next.
     paging.next es una URL que viene DENTRO de la respuesta, y a cada pagina
     hay que mandarle el token en la cabecera. Seguirla tal cual seria mandar
     el token de Meta a la direccion que diga la respuesta. Armando la URL
     nosotros, el token nunca sale de graph.facebook.com. */
  while (vueltas < 50) {
    vueltas++;
    const params = new URLSearchParams({
      level: 'ad',
      time_increment: '1',
      time_range: JSON.stringify({ since, until }),
      fields: CAMPOS,
      limit: '500',
    });
    if (despues) params.set('after', despues);

    const r = await fetch(`${GRAPH}/act_${cuenta}/insights?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const j = await r.json().catch(() => null);

    if (!r.ok) {
      /* El mensaje de Meta se pasa tal cual porque es el que dice si falta el
         permiso ads_read o si el token expiro. Nunca se incluye el token. */
      const m = j?.error?.message || `HTTP ${r.status}`;
      throw new Error(`Meta respondio: ${m}`);
    }

    for (const fila of (j.data || [])) filas.push(aFila(companyId, fila));

    /* Solo hay otra pagina si Meta manda next Y un cursor para pedirla. */
    despues = (j.paging?.next && j.paging?.cursors?.after) || null;
    if (!despues) break;
  }

  return filas;
}

/**
 * Las columnas de la hoja que lee Looker, en su orden. Es el contrato con el
 * tablero de Juanma: el robot (routes/pauta.js) y el conversor manual
 * (convertir-export-meta.js) escriben exactamente esto. Vive en un solo
 * lugar para que no se puedan desalinear.
 *
 * NO hay columna "resultados". Es a proposito.
 */
const COLUMNAS_HOJA = [
  'fecha', 'tienda', 'campana', 'conjunto', 'anuncio', 'objetivo',
  'gasto', 'alcance', 'frecuencia',
  'conversaciones', 'conversaciones_whatsapp', 'clics_enlace', 'visitas_pagina',
];

module.exports = { insightsDiarios, tiendaDe, objetivoDe, aFila, accion, COLUMNAS_HOJA };
