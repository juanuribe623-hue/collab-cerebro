/**
 * Collab Cerebro — Backend API (multi-tenant, cliente-facing).
 * Reusa los patrones del Collab Manager, pero aislado: solo modulos de contenido.
 *
 *   POST /claude                 -> proxy a Claude (llave de Collab via env)
 *   POST /apify                  -> proxy a Apify (llave de Collab via env)
 *   GET/PUT /api/trends          -> Banco de Tendencias (scoped por company_id)
 *   GET  /health                 -> health check
 */
require('dotenv').config();
const express = require('express');
const cors    = require('cors');

const app  = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    const allowed = [
      'http://localhost:5173',
      'http://127.0.0.1:5500',
      process.env.FRONTEND_URL,
    ].filter(Boolean);
    if (allowed.includes(origin)) return cb(null, true);
    if (origin.startsWith('file://') || origin === 'null') return cb(null, true);
    if (origin.includes('railway.app')) return cb(null, true);
    cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));
app.use(express.json({
  limit: '30mb',
  /* Para validar la firma de Meta hacen falta los bytes exactos que llegaron.
     Se guardan SOLO para el webhook de WhatsApp: guardarlos en todas las
     rutas duplicaria en memoria cada foto o video que sube la bandeja. */
  verify: (req, _res, buf) => {
    if (req.originalUrl && req.originalUrl.split('?')[0] === '/api/whatsapp/webhook') req.rawBody = buf;
  },
}));
app.use(express.static('public'));

/* La bandeja de WhatsApp vive sola en /bandeja, fuera del Cerebro: es lo que
   abre quien atiende clientes desde el celular. Usa las mismas rutas de
   /api/whatsapp, con la misma sesion. */
app.get('/bandeja', (_req, res) => res.sendFile(require('path').join(__dirname, 'public', 'bandeja.html')));

// Rutas de contenido (se iran sumando: calendar, insights)
app.use('/api/brief',       require('./routes/brief'));
app.use('/api/trends',      require('./routes/trends'));
app.use('/api/scripts',     require('./routes/scripts'));
app.use('/api/influencers', require('./routes/influencers'));
app.use('/api/watchlist',       require('./routes/watchlist'));
app.use('/api/agency-creators', require('./routes/agency'));
app.use('/api/calendar',        require('./routes/calendar'));
app.use('/api/insights',        require('./routes/insights'));
app.use('/api/tryon',           require('./routes/tryon'));
app.use('/api/i2v',             require('./routes/i2v'));
app.use('/api/transcribe',      require('./routes/transcribe'));
app.use('/api/whatsapp',        require('./routes/whatsapp'));
app.use('/api/erp',             require('./routes/erp'));
app.use('/api/pauta',           require('./routes/pauta'));
app.use('/',            require('./routes/proxy'));   // /claude y /apify

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

app.use((err, _req, res, _next) => {
  console.error('[ERROR]', err.message);
  res.status(500).json({ error: err.message });
});

/**
 * Sincronizacion de la pauta de Meta.
 *
 * Cada hora, no una vez al dia: Meta sigue corrigiendo las cifras de un dia
 * durante las 48 horas siguientes, y asi el tablero nunca muestra un numero
 * viejo por mucho tiempo. Cada vuelta vuelve a bajar los ultimos diez dias y
 * hace upsert, asi que correr de mas no duplica nada y los huecos de un
 * reinicio se tapan solos.
 *
 * Si falla, se escribe en el log y el servidor sigue. Un error bajando
 * numeros no puede tumbar el webhook de WhatsApp, que es lo que atiende
 * clientes de verdad.
 */
function programarPauta() {
  if (!process.env.META_ADS_TOKEN) {
    console.log('  · pauta de Meta: apagada (falta META_ADS_TOKEN)');
    return;
  }
  const { sincronizar } = require('./routes/pauta');

  const correr = async () => {
    try {
      const r = await sincronizar({});
      console.log(`[pauta] ${r.desde} a ${r.hasta}: ${r.guardadas} filas guardadas`,
                  r.hoja?.omitida ? `| hoja: ${r.hoja.omitida}` : `| hoja: ${r.hoja?.filas} filas`);
    } catch (e) {
      console.error('[pauta] fallo la sincronizacion:', e.message);
    }
  };

  /* A los dos minutos de arrancar, para que un despliegue refresque los datos
     sin esperar la hora completa. unref para que el timer no sostenga el
     proceso vivo si hay que apagarlo. */
  setTimeout(correr, 120000).unref();
  setInterval(correr, 3600000).unref();
  console.log('  · pauta de Meta: cada hora');
}

app.listen(PORT, () => {
  console.log('\n  ✓ Collab Cerebro API corriendo en http://localhost:' + PORT + '\n');
  /* Que se note en cada arranque en que estado esta la proteccion del webhook. */
  const { modoFirma } = require('./routes/whatsapp')._test;
  const firma = modoFirma();
  console.log('  · firma del webhook de WhatsApp: ' + (
    firma === 'estricta'    ? 'ESTRICTA, lo que no venga firmado por Meta se rechaza' :
    firma === 'observacion' ? 'en observacion, se compara y se registra pero no se rechaza' :
                              'SIN VALIDAR (falta WHATSAPP_APP_SECRET)'));
  programarPauta();
});
