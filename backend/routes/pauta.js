/**
 * Pauta de Meta: sincronizacion y lectura.
 *
 *   POST /api/pauta/sincronizar  -> baja Meta, guarda en Supabase, escribe la hoja
 *   GET  /api/pauta              -> las filas curadas (para el panel del Cerebro)
 *
 * El flujo es: Meta -> pauta_meta_diaria (fuente de verdad) -> Hoja de Google
 * -> Looker Studio. La hoja es una proyeccion, no el original: si hay que
 * cambiar como se ve, se cambia aqui y se vuelve a escribir.
 *
 * Se bajan siempre los ultimos dias completos, no solo ayer, por dos razones:
 * Meta sigue ajustando las cifras de un dia durante 48 o 72 horas, y si el
 * servidor estuvo caido los huecos se tapan solos en la siguiente vuelta.
 */
const router   = require('express').Router();
const crypto   = require('crypto');
const supabase = require('./_supabase');
const { requireAuth } = require('./_auth');
const { insightsDiarios, COLUMNAS_HOJA } = require('./_meta_ads');
const { reemplazarPestana } = require('./_sheets');

const DIAS_POR_DEFECTO   = 10;   // ventana que se vuelve a bajar en cada vuelta
const DIAS_EN_LA_HOJA    = 180;  // cuanto historico ve Looker
const PESTANA            = process.env.PAUTA_SHEET_TAB || 'Pauta';

/* Colombia no mueve la hora, asi que la fecha de Bogota es la de UTC menos
   cinco horas. Importa: el servidor de Railway corre en UTC, y a las 7 de la
   noche de Bogota alla ya es el dia siguiente. Sin esto, la sincronizacion de
   la noche pediria un dia que todavia no empezo. */
const fechaBogota = (desplazamientoDias = 0) =>
  new Date(Date.now() - 5 * 3600 * 1000 - desplazamientoDias * 86400 * 1000)
    .toISOString().slice(0, 10);

/* ------------------------------------------------------------------ */
/* El trabajo                                                          */
/* ------------------------------------------------------------------ */

async function sincronizar({ dias = DIAS_POR_DEFECTO, companyId } = {}) {
  const empresa = companyId || process.env.PAUTA_COMPANY_ID || process.env.WHATSAPP_COMPANY_ID;
  if (!empresa) throw new Error('falta PAUTA_COMPANY_ID (o WHATSAPP_COMPANY_ID) en el entorno');

  const hasta = fechaBogota(0);
  const desde = fechaBogota(Math.max(1, Math.min(90, Number(dias) || DIAS_POR_DEFECTO)));

  const filas = await insightsDiarios(empresa, desde, hasta);

  /* De a tandas: una cuenta con muchos anuncios por muchos dias puede pasar
     de mil filas, y mandarlas todas en una sola peticion la revienta. */
  let guardadas = 0;
  for (let i = 0; i < filas.length; i += 400) {
    const tanda = filas.slice(i, i + 400);
    const { error } = await supabase
      .from('pauta_meta_diaria')
      .upsert(tanda, { onConflict: 'company_id,fecha,anuncio_id' });
    if (error) throw new Error(`Guardando en Supabase: ${error.message}`);
    guardadas += tanda.length;
  }

  const hoja = await escribirHoja(empresa);

  return { desde, hasta, filas_de_meta: filas.length, guardadas, hoja };
}

/**
 * Proyecta la tabla curada a la hoja que lee Looker.
 *
 * Se lee de la vista, no de la tabla, para que la hoja traiga al lado las
 * conversaciones que de verdad entraron por WhatsApp. Mientras los anuncios
 * apunten al 302 esa columna va en cero, y el dia que apunten al 310
 * empieza a llenarse sola.
 */
async function escribirHoja(companyId) {
  const sheetId = process.env.PAUTA_SHEET_ID;
  if (!sheetId) return { omitida: 'falta PAUTA_SHEET_ID, los datos quedaron en Supabase' };

  const desde = fechaBogota(DIAS_EN_LA_HOJA);
  const { data, error } = await supabase
    .from('pauta_con_conversaciones')
    .select('fecha, tienda, campana, conjunto, anuncio, objetivo, gasto, alcance, ' +
            'frecuencia, conversaciones_meta, conversaciones_pris, clics_enlace, visitas_pagina')
    .eq('company_id', companyId)
    .gte('fecha', desde)
    .order('fecha', { ascending: false })
    .limit(20000);
  if (error) throw new Error(`Leyendo la vista: ${error.message}`);

  /* NO hay columna "resultados". Es a proposito, y es la razon de ser de esta
     tabla: conversaciones, clics y visitas van separadas, asi que nadie las
     puede sumar ni dividir el gasto entre la mezcla. */
  const valores = [COLUMNAS_HOJA];
  for (const f of (data || [])) {
    valores.push([
      f.fecha, f.tienda || '', f.campana || '', f.conjunto || '', f.anuncio || '',
      f.objetivo || '',
      Number(f.gasto) || 0, Number(f.alcance) || 0, Number(f.frecuencia) || 0,
      Number(f.conversaciones_meta) || 0, Number(f.conversaciones_pris) || 0,
      Number(f.clics_enlace) || 0, Number(f.visitas_pagina) || 0,
    ]);
  }

  return await reemplazarPestana(sheetId, PESTANA, valores);
}

/* ------------------------------------------------------------------ */
/* Rutas                                                              */
/* ------------------------------------------------------------------ */

/**
 * Comparacion en tiempo constante. Con == se puede adivinar el token caracter
 * por caracter midiendo cuanto tarda en responder.
 */
function tokenCorrecto(enviado) {
  const esperado = process.env.PAUTA_SYNC_TOKEN;
  /* Cerrado por defecto: sin token configurado, nadie puede disparar la
     sincronizacion desde afuera. Queda la ruta autenticada. */
  if (!esperado) return false;
  const a = Buffer.from(String(enviado || ''));
  const b = Buffer.from(esperado);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* Dispara la sincronizacion. Dos formas de entrar: el token de maquina, para
   el programador de tareas, o la sesion de un usuario del Cerebro. */
router.post('/sincronizar', async (req, res) => {
  const conToken = tokenCorrecto(req.headers['x-pauta-token']);

  if (!conToken) {
    /* Sin token de maquina se exige sesion. requireAuth se llama a mano
       porque esta ruta acepta las dos puertas. */
    return requireAuth(req, res, async () => {
      try {
        res.json(await sincronizar({ dias: req.body?.dias, companyId: req.companyId }));
      } catch (e) {
        console.error('[pauta] sincronizar:', e.message);
        res.status(502).json({ error: e.message });
      }
    });
  }

  try {
    res.json(await sincronizar({ dias: req.body?.dias }));
  } catch (e) {
    console.error('[pauta] sincronizar:', e.message);
    res.status(502).json({ error: e.message });
  }
});

/* Las filas curadas, para el panel. Scoped por empresa como todo lo demas. */
router.get('/', requireAuth, async (req, res) => {
  const dias = Math.max(1, Math.min(365, Number(req.query.dias) || 30));
  const { data, error } = await supabase
    .from('pauta_con_conversaciones')
    .select('*')
    .eq('company_id', req.companyId)
    .gte('fecha', fechaBogota(dias))
    .order('fecha', { ascending: false })
    .limit(5000);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

module.exports = router;
module.exports.sincronizar = sincronizar;
