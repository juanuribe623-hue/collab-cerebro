/**
 * Catalogo de Shopify, para que el asistente pueda mostrar producto en vez de
 * prometer que alguien mas lo hara.
 *
 * Dos caminos, y el primero que haya es el que se usa:
 *
 *   1. Storefront API (si hay token). Es la via oficial: limites documentados,
 *      no la bloquean, y ademas sabe en cual de las tiendas fisicas esta cada
 *      pieza, que es lo que de verdad le sirve al cliente.
 *   2. /products.json (sin token). El JSON publico que usa la tienda para
 *      pintarse. Sirve de respaldo, pero Shopify bloquea a los clientes que no
 *      son un navegador: probado contra la tienda real, el navegador recibia
 *      200 y el servidor 429 en el mismo segundo.
 *
 * El token NUNCA va en la base ni en el codigo: va en una variable de entorno,
 * y la configuracion de la empresa solo dice como se llama esa variable.
 *
 * Todo lo que sale de aqui pasa por limpio(), porque termina dentro del prompt
 * del modelo y el titulo de un producto lo escribe una persona: no queremos que
 * un nombre de prenda se convierta en una instruccion.
 *
 * Dos limites que el que lea esto debe tener presentes:
 *   1. Es el inventario que Shopify conoce. Hay producto en sala que nunca se
 *      subio a la tienda.
 *   2. "disponible" tambien es cierto cuando la tienda permite vender sin
 *      stock. No es una garantia. El asistente ofrece, nunca promete.
 */

const TTL_MS      = 30 * 60 * 1000;  /* el catalogo de moda se mueve, pero no cada minuto */
const TIMEOUT_MS  = 15000;
const REINTENTOS  = 5;
const ESPERA_MAX  = 30000;

/* Storefront API */
const VERSION_API  = '2026-01';
const POR_PAGINA   = 100;
const VARIANTES    = 50;             /* ninguna prenda de esta casa tiene mas */
const MAX_PAGINAS  = 60;             /* 60 x 100 = 6.000 productos, techo de seguridad */
/* Una pagina de 100 productos cuesta 226 puntos (medido). El balde se rellena
   a 100 por segundo, asi que menos de dos segundos entre paginas se gana un
   THROTTLED. Como esto corre por detras, se va con calma. */
const PAUSA_GQL_MS = 2500;

/* La Storefront traduce los nombres de opcion al idioma de quien pregunta.
   Sin este header "Talla" llega como "Size" y el emparejamiento de tallas se
   cae en silencio. Comprobado contra la tienda real. */
const IDIOMA = 'es-CO';

/* products.json, el respaldo */
const POR_PAGINA_JSON = 250;
const PAUSA_JSON_MS   = 1500;        /* aqui si hay que ir despacio o cae el 429 */
const UA = 'CollabCerebro/1.0 (asistente WhatsApp; +https://collab.com.co)';

const dormir = ms => new Promise(r => setTimeout(r, ms));

/* Cuanto puede esperar un cliente de WhatsApp a que cargue el catalogo la
   primera vez. Mas que esto se siente abandono. */
const ESPERA_CLIENTE_MS = 12000;

const cache   = new Map();  /* dominio -> { ts, productos, via } */
const enVuelo = new Map();  /* dominio -> Promise, para no pedir lo mismo dos veces a la vez */
const fallido = new Set();  /* dominios que ya no cargan ni reintentando */

/* ------------------------------------------------------------------ */
/* Normalizacion                                                       */
/* ------------------------------------------------------------------ */

const sinTildes = s => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/* Todo lo que viene de Shopify pasa por aqui antes de tocar el prompt:
   sin caracteres de control, sin saltos de linea, con tope de largo. */
const limpio = (s, max = 120) => String(s || '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

const TALLAS = {
  xs: 'xs', s: 's', small: 's', m: 'm', medium: 'm', l: 'l', large: 'l',
  xl: 'xl', xxl: 'xxl', u: 'unica', unica: 'unica', uni: 'unica', ut: 'unica',
};

/** "Talla S" -> "s", "38" -> "38", "Unica" -> "unica". */
function normTalla(t) {
  const x = sinTildes(t).replace(/^talla\s*/, '').replace(/\s+/g, '');
  if (!x) return '';
  if (TALLAS[x]) return TALLAS[x];
  return x;  /* numericas (36, 38, 8, 10) y combinadas (m/l) se dejan como vienen */
}

/* El nombre de la opcion lo escribe una persona, asi que esta mal escrito a
   veces: en este catalogo conviven "Talla", "TALLA", "Talla ", "Taller",
   "Tamano", "Tamano de accesorio", "Talla del calzado", "Color", "COLOR" y
   hasta "Color" con tilde. Por eso se compara por prefijo y sin tildes.
   Y se acepta "size" porque la Storefront API traduce los nombres segun el
   idioma de quien pregunta: sin pedirlo en espanol, "Talla" llega como
   "Size". Lo pedimos en espanol (ver IDIOMA mas abajo), pero si algun dia
   ese header se pierde, aqui no se rompe nada. */
const esNombreDe = (nombre, tipo) => {
  const n = sinTildes(nombre);
  return tipo === 'talla'
    ? (n.startsWith('tall') || n.includes('tamano') || n.startsWith('size'))
    : (n.startsWith('color') || n.startsWith('colour'));
};

function indiceOpcion(options, tipo) {
  return (options || []).findIndex(o => esNombreDe(typeof o === 'string' ? o : o && o.name, tipo));
}

/** Arma la ficha comun a partir de campos ya extraidos, venga de donde venga. */
function ficha({ handle, titulo, marca, tags, imagen, publicado, variantes }) {
  const disponibles = variantes.filter(v => v.disponible);
  return {
    handle: String(handle || ''),
    titulo: limpio(titulo, 90),
    marca:  limpio(marca, 50),
    tags:   (tags || []).map(t => sinTildes(t)).filter(Boolean).slice(0, 30),
    imagen: imagen || null,
    desde:  new Date(publicado || 0).getTime() || 0,
    variantes,
    disponibles,
    precioMin: disponibles.length ? Math.min(...disponibles.map(v => v.precio)) : null,
  };
}

/** Forma de /products.json: las opciones son option1, option2, option3. */
function normalizar(p) {
  const iTalla = indiceOpcion(p.options, 'talla');
  const iColor = indiceOpcion(p.options, 'color');
  const valor  = (v, i) => (i >= 0 ? v['option' + (i + 1)] : null);

  return ficha({
    handle: p.handle, titulo: p.title, marca: p.vendor, tags: p.tags,
    imagen: (p.images && p.images[0] && p.images[0].src) || null,
    publicado: p.published_at || p.created_at,
    variantes: (p.variants || []).map(v => ({
      id:         null,   /* products.json no da el id global, no hay sedes por este camino */
      talla:      normTalla(valor(v, iTalla)),
      color:      sinTildes(valor(v, iColor)),
      precio:     Math.round(Number(v.price) || 0),
      disponible: Boolean(v.available),
    })),
  });
}

/** Forma de la Storefront API: cada variante trae sus opciones con nombre. */
function normalizarGQL(p) {
  const opcion = (v, tipo) => {
    const o = (v.selectedOptions || []).find(x => esNombreDe(x.name, tipo));
    return o ? o.value : null;
  };
  return ficha({
    handle: p.handle, titulo: p.title, marca: p.vendor, tags: p.tags,
    imagen: p.featuredImage && p.featuredImage.url,
    publicado: p.publishedAt,
    variantes: ((p.variants && p.variants.nodes) || []).map(v => ({
      id:         v.id || null,
      talla:      normTalla(opcion(v, 'talla')),
      color:      sinTildes(opcion(v, 'color')),
      precio:     Math.round(Number(v.price && v.price.amount) || 0),
      disponible: Boolean(v.availableForSale),
      cantidad:   Number.isFinite(v.quantityAvailable) ? v.quantityAvailable : null,
    })),
  });
}

/* ------------------------------------------------------------------ */
/* Configuracion y validacion                                          */
/* ------------------------------------------------------------------ */

/* El dominio sale de la configuracion de la empresa, no del mensaje del
   cliente, pero igual se valida: sin esto un dominio mal puesto convierte
   al servidor en un cliente HTTP hacia donde sea. */
function dominioValido(d) {
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(String(d || ''));
}

/* La configuracion guarda el NOMBRE de la variable de entorno, no el token.
   Asi el secreto vive solo en Railway y la base se puede leer sin riesgo. */
function tokenDe(cfgCatalogo) {
  const nombre = (cfgCatalogo && cfgCatalogo.token_env) || 'SHOPIFY_STOREFRONT_TOKEN';
  if (!/^[A-Z][A-Z0-9_]*$/.test(nombre)) return null;
  return process.env[nombre] || null;
}

/* ------------------------------------------------------------------ */
/* Carga por la Storefront API                                         */
/* ------------------------------------------------------------------ */

/* quantityAvailable necesita el permiso de inventario y, si falta, Shopify no
   devuelve el campo vacio: tumba la consulta entera y nos quedamos sin
   catalogo. Como el dato es un lujo ("queda una sola") y no un requisito, se
   pide aparte y se puede quitar sin que nada mas se caiga. */
const qProductos = conCantidad => `
query Catalogo($cursor: String) {
  products(first: ${POR_PAGINA}, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      handle
      title
      vendor
      tags
      publishedAt
      featuredImage { url }
      variants(first: ${VARIANTES}) {
        nodes {
          id
          availableForSale${conCantidad ? '\n          quantityAvailable' : ''}
          price { amount }
          selectedOptions { name value }
        }
      }
    }
  }
}`;

const Q_SEDES = `
query Sedes($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on ProductVariant {
      id
      storeAvailability(first: 10) {
        nodes { available location { name } }
      }
    }
  }
}`;

async function gql(dominio, token, query, variables) {
  let ultimoError;
  for (let intento = 0; intento < REINTENTOS; intento++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(`https://${dominio}/api/${VERSION_API}/graphql.json`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'accept-language': IDIOMA,
          'X-Shopify-Storefront-Access-Token': token,
        },
        body: JSON.stringify({ query, variables }),
      });

      if (r.status === 430 || r.status === 429 || r.status >= 500) {
        ultimoError = new Error(`Storefront ${r.status}`);
        await dormir(Math.min(1000 * Math.pow(2, intento), ESPERA_MAX));
        continue;
      }
      if (!r.ok) {
        /* 401/403 = token malo o sin permisos. Reintentar no arregla eso. */
        throw new Error(`Storefront ${r.status}: ${(await r.text()).slice(0, 200)}`);
      }

      const j = await r.json();
      if (j.errors && j.errors.length) {
        const msg = j.errors.map(e => e.message).join('; ').slice(0, 300);
        /* THROTTLED llega con 200 y errores adentro: eso si vale reintentarlo. */
        if (/throttl/i.test(msg)) {
          ultimoError = new Error('Storefront throttled');
          await dormir(Math.min(2000 * Math.pow(2, intento), ESPERA_MAX));
          continue;
        }
        throw new Error(`Storefront: ${msg}`);
      }
      return j.data;
    } catch (e) {
      if (e.name !== 'AbortError') throw e;
      ultimoError = e;
    } finally {
      clearTimeout(t);
    }
  }
  throw ultimoError || new Error('Storefront no respondio');
}

async function cargarPorAPI(dominio, token) {
  const productos = [];
  let cursor = null;
  let conCantidad = true;

  for (let p = 0; p < MAX_PAGINAS; p++) {
    if (p > 0) await dormir(PAUSA_GQL_MS);

    let d;
    try {
      d = await gql(dominio, token, qProductos(conCantidad), { cursor });
    } catch (e) {
      /* Al token le falta el permiso de inventario. Se sigue sin ese campo en
         vez de quedarse sin catalogo, y se avisa para que alguien lo arregle. */
      if (conCantidad && /quantityAvailable/i.test(e.message)) {
        console.warn(`[catalogo] ${dominio}: el token no tiene permiso de inventario, ` +
                     'sigo sin las cantidades. Falta unauthenticated_read_product_inventory.');
        conCantidad = false;
        d = await gql(dominio, token, qProductos(false), { cursor });
      } else {
        throw e;
      }
    }

    const page = d && d.products;
    if (!page) break;
    productos.push(...(page.nodes || []).map(normalizarGQL));
    if (!page.pageInfo || !page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return productos.filter(p => p.handle && p.titulo);
}

/**
 * En que tiendas fisicas esta cada variante. Se pregunta solo por las piezas
 * que se le van a mostrar al cliente, no por las dos mil del catalogo: pedir
 * esto para todo seria carisimo y casi todo se descartaria.
 *
 * Si falla, se devuelve vacio y el asistente sigue sin el dato. Saber en que
 * sede esta es un lujo, no un requisito.
 */
/* Shopify guarda las sedes como "Precis 109", que es como las nombro quien
   las cargo. Al cliente se le dice "Calle 109". El mapa va en la
   configuracion de la empresa, y si no hay, se usa el nombre tal cual. */
function nombreSede(nombre, alias) {
  if (!alias) return nombre;
  const clave = Object.keys(alias).find(k => sinTildes(k) === sinTildes(nombre));
  return clave ? alias[clave] : nombre;
}

async function sedesDe(dominio, token, ids, alias) {
  if (!token || !ids.length) return new Map();
  try {
    const d = await gql(dominio, token, Q_SEDES, { ids: ids.slice(0, 10) });
    const mapa = new Map();
    for (const n of (d && d.nodes) || []) {
      if (!n || !n.id || !n.storeAvailability) continue;
      mapa.set(n.id, (n.storeAvailability.nodes || [])
        .filter(s => s.available && s.location && s.location.name)
        .map(s => nombreSede(limpio(s.location.name, 40), alias)));
    }
    return mapa;
  } catch (e) {
    console.error('[catalogo] sedes:', e.message);
    return new Map();
  }
}

/* ------------------------------------------------------------------ */
/* Carga por products.json (respaldo, sin token)                       */
/* ------------------------------------------------------------------ */

async function traerPaginaJson(dominio, pagina) {
  let ultimoError;
  for (let intento = 0; intento < REINTENTOS; intento++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(
        `https://${dominio}/products.json?limit=${POR_PAGINA_JSON}&page=${pagina}`,
        { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': UA } },
      );
      if (r.status === 429 || r.status >= 500) {
        const espera = Number(r.headers.get('retry-after')) * 1000 || PAUSA_JSON_MS * Math.pow(2, intento + 1);
        ultimoError = new Error(`Shopify ${r.status}`);
        await dormir(Math.min(espera, ESPERA_MAX));
        continue;
      }
      if (!r.ok) throw new Error(`Shopify ${r.status}`);
      const j = await r.json();
      return Array.isArray(j.products) ? j.products : [];
    } catch (e) {
      if (e.name !== 'AbortError') throw e;
      ultimoError = e;
    } finally {
      clearTimeout(t);
    }
  }
  throw ultimoError || new Error('Shopify no respondio');
}

async function cargarPorJson(dominio) {
  const crudos = [];
  for (let p = 1; p <= 20; p++) {
    if (p > 1) await dormir(PAUSA_JSON_MS);
    const lote = await traerPaginaJson(dominio, p);
    crudos.push(...lote);
    if (lote.length < POR_PAGINA_JSON) break;
  }
  return crudos.map(normalizar).filter(p => p.handle && p.titulo);
}

/* ------------------------------------------------------------------ */
/* Colecciones: la landing de cada anuncio                             */
/* ------------------------------------------------------------------ */

/**
 * El 19 de diciembre de 2026 Casa Precis armo en su tienda una coleccion por
 * cada anuncio, con las piezas que de verdad se ven en el. La regla que puso
 * Juan ese dia: a quien llega por un anuncio que tiene coleccion se le
 * muestran SOLO piezas de esa coleccion.
 *
 * Aqui solo se trae la lista de piezas de la coleccion, en el orden en que el
 * equipo las puso. Precio, tallas y disponibilidad salen del catalogo, que ya
 * esta cargado.
 */
const MANEJO_COLECCION = /^[a-z0-9][a-z0-9-]{0,99}$/;

/* Acepta el enlace completo que copia el equipo o solo el nombre de la
   coleccion. El enlace tiene que ser de la tienda configurada: sin esto, un
   enlace cualquiera pondria al servidor a pedirle datos a otro sitio. */
function manejoDeColeccion(valor, dominio) {
  const v = String(valor || '').trim().toLowerCase();
  if (!v) return null;
  if (MANEJO_COLECCION.test(v)) return v;
  let u;
  try { u = new URL(/^https?:\/\//.test(v) ? v : 'https://' + v); } catch (_) { return null; }
  const host = u.hostname.replace(/^www\./, '');
  if (!dominio || host !== String(dominio).toLowerCase().replace(/^www\./, '')) return null;
  const m = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?collections\/([^/?#]+)/.exec(u.pathname);
  return m && MANEJO_COLECCION.test(m[1]) ? m[1] : null;
}

const Q_COLECCION = `
query Coleccion($handle: String!, $cursor: String) {
  collection(handle: $handle) {
    products(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { handle }
    }
  }
}`;

/* Por la API de la tienda. Devuelve [] si la API no conoce esa coleccion. */
async function coleccionPorAPI(dominio, token, manejo) {
  const handles = [];
  let cursor = null;
  for (let p = 0; p < 4; p++) {
    const d = await gql(dominio, token, Q_COLECCION, { handle: manejo, cursor });
    const c = d && d.collection;
    if (!c) return [];
    handles.push(...((c.products && c.products.nodes) || []).map(n => n && n.handle).filter(Boolean));
    if (!c.products || !c.products.pageInfo || !c.products.pageInfo.hasNextPage) break;
    cursor = c.products.pageInfo.endCursor;
  }
  return handles;
}

/* Por la pagina publica de la tienda, la misma que abre cualquier cliente. */
async function coleccionPorJson(dominio, manejo) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`https://${dominio}/collections/${manejo}/products.json?limit=${POR_PAGINA_JSON}`,
      { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': UA } });
    if (r.status === 404) return [];
    if (!r.ok) throw new Error(`Shopify ${r.status}`);
    const j = await r.json();
    return (Array.isArray(j.products) ? j.products : []).map(x => x && x.handle).filter(Boolean);
  } finally { clearTimeout(t); }
}

/**
 * Dos caminos, y el segundo no es un adorno. Una coleccion recien creada
 * puede estar publicada en la tienda en linea y todavia no en el canal de la
 * API: la API contesta que no existe aunque cualquiera la abra en la pagina.
 * Si la API no la trae, se pide por la pagina publica antes de darla por
 * vacia. Devuelve tambien por cual camino llego, para poder comprobarlo.
 */
async function cargarColeccion(dominio, token, manejo) {
  if (token) {
    try {
      const h = await coleccionPorAPI(dominio, token, manejo);
      if (h.length) return { handles: h, via: 'API de la tienda' };
      console.warn(`[catalogo] coleccion ${manejo}: la API no la trae, pruebo por la pagina publica`);
    } catch (e) {
      console.warn(`[catalogo] coleccion ${manejo}: la API fallo (${e.message}), pruebo por la pagina publica`);
    }
  }
  return { handles: await coleccionPorJson(dominio, manejo), via: 'página pública' };
}

const colecciones = new Map();   /* dominio/manejo -> { ts, handles } */
const colEnVuelo  = new Map();

/* Igual que el catalogo: si ya hay una copia se devuelve esa de una y se
   refresca por detras. La primera vez toca esperar. */
function coleccionDe(dominio, token, manejo) {
  if (!dominioValido(dominio) || !MANEJO_COLECCION.test(String(manejo || ''))) return Promise.resolve(null);
  const llave = dominio + '/' + manejo;
  const hit = colecciones.get(llave);
  const refrescarla = () => {
    if (colEnVuelo.has(llave)) return colEnVuelo.get(llave);
    const pr = cargarColeccion(dominio, token, manejo)
      .then(({ handles, via }) => {
        colecciones.set(llave, { ts: Date.now(), handles, via });
        console.log(`[catalogo] coleccion ${manejo}: ${handles.length} piezas via ${via}`);
        return handles;
      })
      .catch(e => {
        console.error(`[catalogo] coleccion ${manejo} fallo:`, e.message);
        if (hit) { colecciones.set(llave, { ...hit, ts: Date.now() - TTL_MS + 60000 }); return hit.handles; }
        throw e;
      })
      .finally(() => colEnVuelo.delete(llave));
    colEnVuelo.set(llave, pr);
    return pr;
  };
  if (hit) {
    if (Date.now() - hit.ts >= TTL_MS) refrescarla().catch(() => {});
    return Promise.resolve(hit.handles);
  }
  return refrescarla();
}

/* Las piezas de una coleccion que hoy se pueden mostrar, en su orden.
   null si no se pudo saber (la tienda no respondio o no hay tal coleccion):
   quien llama decide que hacer, pero nunca es "mostrar cualquier cosa". */
async function piezasDeColeccion(cfgCatalogo, manejo) {
  const dominio = cfgCatalogo && cfgCatalogo.shopify;
  if (!dominio || !manejo) return null;
  const token = tokenDe(cfgCatalogo);
  let handles;
  try { handles = await conTiempo(coleccionDe(dominio, token, manejo), ESPERA_CLIENTE_MS); }
  catch (_) { return null; }
  if (!handles || !handles.length) return null;
  const productos = await conTiempo(catalogoDe(dominio, token), ESPERA_CLIENTE_MS);
  const porHandle = new Map(productos.map(x => [x.handle, x]));
  return handles.map(h => porHandle.get(h)).filter(x => x && x.disponibles.length);
}

/**
 * Como esta una landing AHORA, vista desde este servidor: cuantas piezas trae,
 * cuantas se pueden mostrar y por cual camino llego. Es para comprobar, desde
 * la bandeja, que el asistente de verdad puede leerla. No usa copia guardada.
 */
async function estadoDeColeccion(cfgCatalogo, manejo) {
  const dominio = cfgCatalogo && cfgCatalogo.shopify;
  const m = manejoDeColeccion(manejo, dominio);
  if (!m) return { coleccion: String(manejo || ''), ok: false, error: 'el nombre de la colección no es válido' };
  const token = tokenDe(cfgCatalogo);
  try {
    /* Se lee de nuevo, sin copia. Si sale bien, de paso queda fresca para el
       asistente; si sale mal, la copia que el tenia no se toca. */
    const { handles, via } = await cargarColeccion(dominio, token, m);
    if (handles.length) colecciones.set(dominio + '/' + m, { ts: Date.now(), handles, via });
    const productos = await conTiempo(catalogoDe(dominio, token), ESPERA_CLIENTE_MS);
    const porHandle = new Map(productos.map(x => [x.handle, x]));
    const enCatalogo = (handles || []).map(h => porHandle.get(h)).filter(Boolean);
    const disponibles = enCatalogo.filter(x => x.disponibles.length);
    return {
      coleccion: m, ok: disponibles.length > 0, via,
      en_la_landing: (handles || []).length,
      /* piezas de la landing que el catalogo del asistente todavia no conoce */
      sin_catalogo: (handles || []).length - enCatalogo.length,
      disponibles: disponibles.length,
      primeras: disponibles.slice(0, 3).map(x => x.titulo),
    };
  } catch (e) {
    return { coleccion: m, ok: false, error: String(e.message || e).slice(0, 160) };
  }
}

/* El enlace de la landing, para cuando la persona pide "el catalogo". */
function linkDeColeccion(dominio, manejo, utm) {
  const u = new URLSearchParams({ utm_source: 'whatsapp', utm_medium: 'asistente', utm_campaign: (utm && utm.campaign) || 'asistente-whatsapp' });
  return `https://${dominio}/collections/${manejo}?${u}`;
}

/* ------------------------------------------------------------------ */
/* Cache                                                               */
/* ------------------------------------------------------------------ */

function refrescar(dominio, token) {
  if (enVuelo.has(dominio)) return enVuelo.get(dominio);
  const anterior = cache.get(dominio);
  const via = token ? 'Storefront API' : 'products.json';

  const promesa = (token ? cargarPorAPI(dominio, token) : cargarPorJson(dominio))
    .then(productos => {
      if (!productos.length) throw new Error('el catalogo vino vacio');
      cache.set(dominio, { ts: Date.now(), productos, via });
      fallido.delete(dominio);
      console.log(`[catalogo] ${dominio}: ${productos.length} productos via ${via}`);
      return productos;
    })
    .catch(e => {
      /* Si falla la recarga pero habia algo cacheado, es mejor dato viejo que
         ninguno: el asistente queda mudo si no le devolvemos nada. */
      if (anterior) {
        console.error(`[catalogo] ${dominio} fallo, sigo con lo que tenia:`, e.message);
        cache.set(dominio, { ...anterior, ts: Date.now() - TTL_MS + 60000 });
        return anterior.productos;
      }
      throw e;
    })
    .finally(() => enVuelo.delete(dominio));

  enVuelo.set(dominio, promesa);
  return promesa;
}

/**
 * Catalogo vigente del dominio.
 *
 * Cargarlo entero toma su tiempo, y el cliente esta esperando en WhatsApp. Por
 * eso cuando el cache esta vencido se devuelve lo viejo de una y se refresca
 * por detras: media hora de desfase en un catalogo de moda no le cambia la
 * vida a nadie, veinte segundos de silencio si.
 */
async function catalogoDe(dominio, token) {
  if (!dominioValido(dominio)) throw new Error('Dominio de catalogo invalido');
  const hit = cache.get(dominio);
  if (hit) {
    if (Date.now() - hit.ts >= TTL_MS) refrescar(dominio, token).catch(() => {});
    return hit.productos;
  }
  return refrescar(dominio, token);  /* primera vez: toca esperar */
}

/**
 * Si vale la pena ofrecerle la herramienta de busqueda al asistente.
 *
 * Al principio esto exigia catalogo ya cargado, y resulto peor el remedio:
 * durante el minuto que tarda en cargar despues de cada despliegue, el
 * asistente se quedaba sin la herramienta, pero el prompt le sigue diciendo
 * que muestre producto. Entonces decia "dejame busco lo que tenemos" y no
 * buscaba nada, porque no tenia con que. Paso de verdad el 29 de octubre.
 *
 * Ahora solo se niega cuando el catalogo ya se dio por vencido. Mientras
 * carga se ofrece igual, y buscarEnTienda espera un rato razonable.
 */
const sirveLaBusqueda = dominio => Boolean(dominio) && !fallido.has(dominio);

/**
 * Se llama al arrancar, para que el primer cliente no pague la espera.
 * Un fallo no es definitivo: se reintenta unas cuantas veces espaciadas.
 */
function precalentar(cfgCatalogo, intento = 0) {
  const dominio = cfgCatalogo && cfgCatalogo.shopify;
  if (!dominioValido(dominio)) return Promise.resolve();
  const token = tokenDe(cfgCatalogo);
  if (!token) {
    console.warn(`[catalogo] ${dominio} sin token de Storefront, voy por products.json ` +
                 '(Shopify suele bloquear este camino desde un servidor)');
  }
  return refrescar(dominio, token).catch(e => {
    console.error(`[catalogo] no pude precalentar ${dominio} (intento ${intento + 1}):`, e.message);
    if (intento < 4) {
      const espera = 5 * 60000 * (intento + 1);
      console.log(`[catalogo] reintento en ${espera / 60000} min`);
      setTimeout(() => precalentar(cfgCatalogo, intento + 1), espera).unref();
    } else {
      fallido.add(dominio);
      console.error(`[catalogo] ${dominio} no carga. El asistente queda sin la herramienta de busqueda.`);
    }
  });
}

/* Para que el cliente no se quede esperando a que baje el catalogo entero.
   La carga sigue por detras: lo que se abandona es la espera, no el trabajo. */
const conTiempo = (promesa, ms) => Promise.race([
  promesa,
  new Promise((_, rechazar) => {
    const t = setTimeout(() => rechazar(new Error('CATALOGO_CARGANDO')), ms);
    if (t.unref) t.unref();
  }),
]);

/* ------------------------------------------------------------------ */
/* Busqueda                                                            */
/* ------------------------------------------------------------------ */

/* Palabras que no distinguen nada y solo meten ruido en el puntaje. */
const VACIAS = new Set([
  'de', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'para', 'con',
  'por', 'que', 'en', 'y', 'o', 'mi', 'me', 'al', 'del', 'algo', 'tipo',
  'quiero', 'busco', 'necesito', 'tienen', 'tienes', 'hay', 'ropa',
]);

/* Sin repetidas: con "para el día a día" la palabra "dia" entraba dos veces y
   pesaba el doble. */
const palabras = s => [...new Set(sinTildes(s).split(/[^a-z0-9]+/).filter(w => w.length > 2 && !VACIAS.has(w)))];

/* Las palabras de un texto, enteras. La busqueda compara PALABRAS, no pedazos.
   El 15 de diciembre de 2026 una clienta pidio vestidos "para el dia a dia" y
   recibio unas medias: "dia" esta dentro de "me-dia-s", y con comparar pedazos
   eso contaba como coincidencia. */
const enPalabras = s => sinTildes(s).split(/[^a-z0-9]+/).filter(Boolean);

/* "vestido" y "vestidos", "pantalon" y "pantalones" son la misma palabra. */
const formas = w => [w, w.endsWith('s') ? w.slice(0, -1) : null, w.endsWith('es') ? w.slice(0, -2) : null].filter(x => x && x.length > 2);
const mismaPalabra = (a, b) => { const fb = formas(b); return formas(a).some(x => fb.includes(x)); };
const tienePalabra = (lista, k) => lista.some(w => mismaPalabra(w, k));

/* Dos palabras para lo mismo. La clienta dice "conjunto" y en la tienda la
   pieza se llama "set": sin esto la busqueda no los junta. Corta a proposito:
   cada pareja de mas es una coincidencia que nadie pidio. */
/* "cartera" y "bolso": el 19 de diciembre de 2026, con la landing del anuncio,
   quien pedia "la cartera plateada" no encontraba el bolso plateado que era. */
const SINONIMOS = { conjunto: ['set'], set: ['conjunto'], cartera: ['bolso'], bolso: ['cartera'] };
const variantesDe = k => [k, ...(SINONIMOS[k] || SINONIMOS[k.replace(/s$/, '')] || [])];

/* Para comparar frases enteras: sin tildes, sin signos, con un espacio a cada
   lado. " manuela cabrales " esta dentro de " coleccion de manuela cabrales ". */
const enFrase = s => ' ' + sinTildes(s).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';

/**
 * Los colores, como los dice la gente y como los guarda la tienda.
 *
 * El 17 de diciembre de 2026 una clienta pidio "una blusa elegante blanca" y
 * recibio dos blusas azules, una de ellas de denim. La busqueda trataba
 * "blanca" como una palabra mas del nombre, no la encontraba en ninguna parte
 * y devolvia las blusas mas nuevas. En la tienda el color si esta, pero como
 * opcion de cada pieza y en masculino: "blanco".
 *
 * Cada renglon: como lo puede decir el cliente y que palabras de la tienda
 * cuentan como ese color. Salio de mirar los 33 valores reales de Casa Precis.
 */
const COLORES = [
  { dicho: ['blanco', 'blanca', 'marfil', 'ivory'],                 tienda: ['blanco', 'marfil', 'ivory'] },
  { dicho: ['negro', 'negra'],                                      tienda: ['negro'] },
  { dicho: ['azul'],                                                tienda: ['azul'] },
  { dicho: ['rojo', 'roja'],                                        tienda: ['rojo'] },
  { dicho: ['verde'],                                               tienda: ['verde'] },
  { dicho: ['amarillo', 'amarilla'],                                tienda: ['amarillo'] },
  { dicho: ['gris'],                                                tienda: ['gris'] },
  { dicho: ['beige', 'nude'],                                       tienda: ['beige', 'nude', 'taupe'] },
  { dicho: ['rosado', 'rosada', 'rosa'],                            tienda: ['rosado', 'rosa', 'fucsia'] },
  { dicho: ['fucsia'],                                              tienda: ['fucsia'] },
  { dicho: ['morado', 'morada', 'lila', 'violeta'],                 tienda: ['morado', 'lila'] },
  { dicho: ['naranja', 'anaranjado', 'anaranjada'],                 tienda: ['naranja'] },
  { dicho: ['vinotinto', 'vinotinta', 'vino'],                      tienda: ['vinotinto', 'vino'] },
  { dicho: ['dorado', 'dorada', 'oro'],                             tienda: ['dorado', 'oro'] },
  { dicho: ['plateado', 'plateada', 'plata'],                       tienda: ['plateado', 'plata'] },
  { dicho: ['cafe', 'marron', 'chocolate'],                         tienda: ['cafe', 'chocolate'] },
];
/* Palabras que son color y tambien otra cosa: un cafe, un vino, un chocolate,
   una rosa, una marca que se llama "De Oro". Filtran por color igual, pero no
   se sacan del texto: quien pregunta "tienen cafe" busca cafe, no bolsos cafes. */
const COLOR_DUDOSO = new Set(['oro', 'plata', 'cafe', 'chocolate', 'vino', 'rosa', 'marfil', 'lila', 'violeta', 'naranja']);

function colorDe(palabra) {
  const fs = formas(sinTildes(palabra));
  const c = COLORES.find(x => x.dicho.some(d => fs.includes(d)));
  return c ? { nombre: c.dicho[0], tienda: c.tienda, dudoso: fs.some(f => COLOR_DUDOSO.has(f)) } : null;
}

/**
 * Parte lo que pidieron en dos: las palabras que describen la pieza y los
 * colores. El color puede venir en el texto ("blusa blanca") o aparte, en el
 * campo color. Un color que no esta en la lista se busca tal cual.
 */
function leerPedido(texto, colorAparte) {
  const colores = [];
  const agregar = c => { if (c && !colores.some(x => x.nombre === c.nombre)) colores.push(c); };
  const claves = [];
  for (const w of palabras(texto)) {
    const c = colorDe(w);
    agregar(c);
    if (!c || c.dudoso) claves.push(w);
  }
  /* "Tienen cafe", "algo de oro": si lo unico que dijo es una de esas palabras
     de doble sentido, se busca como texto y no se filtra por color. */
  if (claves.length && claves.every(w => { const c = colorDe(w); return c && c.dudoso; })) colores.length = 0;
  for (const w of enPalabras(colorAparte)) {
    if (w.length < 3 || VACIAS.has(w)) continue;
    agregar(colorDe(w) || { nombre: w, tienda: [w], dudoso: false });
  }
  return { claves, colores };
}

/* Una variante es de ese color si lo dice su opcion de color. */
const varianteDeColor = (v, colores) =>
  colores.some(c => c.tienda.some(t => tienePalabra(enPalabras(v.color), t)));
/* Una pieza que no tiene el color cargado tambien lo es si lo dice su nombre o
   una etiqueta: "FALDA OJALILLO AZUL". La marca no cuenta: hay una que se
   llama Santo Azul y otra Ette De Oro, y con ellas una falda cafe salia como
   azul. Si la pieza si tiene color cargado, manda ese y no el nombre. */
const piezaDiceColor = (p, colores) => {
  if (p.disponibles.some(v => v.color)) return false;
  const donde = [...enPalabras(p.titulo), ...p.tags.flatMap(enPalabras)];
  return colores.some(c => c.tienda.some(t => tienePalabra(donde, t)));
};

/* Cuantas piezas se muestran por vez. El 17 de diciembre de 2026 Casa Precis
   dijo que tres fotos seguidas, cada una con su texto, se sentian abrumadoras.
   Quedan dos. Se cambia con WHATSAPP_MAX_PIEZAS (de 1 a 3). */
function maxPiezas(env = process.env) {
  const n = Math.floor(Number(env.WHATSAPP_MAX_PIEZAS));
  return n >= 1 && n <= 3 ? n : 2;
}
const EN_LETRAS = { 1: 'una', 2: 'dos', 3: 'tres' };
/* En cuantos nombres de la tienda puede estar una palabra para que siga
   contando como el nombre propio de una pieza. */
const NOMBRE_PROPIO_MAX = 4;

/* Las palabras del nombre que son propias de esa pieza: las que no son su
   categoria ("blusa") ni su color. Sirven para saber si el cliente la nombro. */
function palabrasPropias(p) {
  const deEtiquetas = p.tags.flatMap(enPalabras);
  return enPalabras(p.titulo).filter(w =>
    w.length > 2 && !VACIAS.has(w) && !colorDe(w) && !tienePalabra(deEtiquetas, w));
}

/**
 * Las marcas de la tienda que el anuncio nombra.
 *
 * El 16 de diciembre de 2026 una clienta llego por el anuncio de la coleccion
 * Flor de Mayo, de Manuela Cabrales, y recibio un llavero y un anillo de otra
 * marca: la busqueda encontro la palabra "flor" en cualquier parte de la
 * tienda. Con esto se sabe de que marca habla el anuncio, comparando su texto
 * con las marcas que de verdad existen en el catalogo.
 *
 * Se compara el nombre completo de la marca, no palabras sueltas, y se dejan
 * por fuera los nombres muy cortos, que aparecen por accidente en cualquier
 * frase.
 */
function marcasEnTexto(texto, productos) {
  const t = enFrase(texto);
  if (t.trim().length < 5) return [];
  const vistas = new Map();
  for (const p of productos || []) {
    const frase = enFrase(p.marca);
    const plano = frase.trim();
    if (plano.length < 5 || vistas.has(plano)) continue;
    if (t.includes(frase)) vistas.set(plano, { nombre: p.marca, plano });
  }
  return [...vistas.values()];
}

/**
 * La marca de la campaña, si el anuncio es de una sola.
 *
 * Solo cuenta lo que dice el anuncio mismo: el nombre que le puso el equipo,
 * su titular y su texto. Lo que el equipo escribio en "que muestra" no decide:
 * un anuncio de tienda puede mostrar piezas de ocho marcas y que solo una este
 * hoy en la pagina, y eso no lo vuelve una campaña de esa marca. Con las
 * marcas de "que muestra" no se restringe nada, solo se ponen primero.
 *
 * Dos cuidados, que salieron de mirar las 130 marcas reales de Casa Precis:
 *  - La tienda misma figura como marca ("Casa Precis") y casi todo anuncio la
 *    nombra. Esa no cuenta: se reconoce porque es el nombre del dominio.
 *  - Hay marcas de una sola palabra comun (Legado, Autora, Antigua, Senda).
 *    En el texto largo del anuncio pueden aparecer por accidente, asi que una
 *    marca de una palabra solo cuenta si esta en el nombre o en el titular,
 *    que son cortos y se escriben a proposito.
 */
function marcasDelAnuncio(anuncio, productos, dominio) {
  if (!anuncio) return { unica: null, todas: [] };
  const laTienda = String(dominio || '').split('.')[0].replace(/[^a-z0-9]/gi, '').toLowerCase();
  const sinLaTienda = lista => lista.filter(m => !laTienda || m.plano.replace(/ /g, '') !== laTienda);
  const enCorto = marcasEnTexto([anuncio.nombre, anuncio.titular].filter(Boolean).join(' . '), productos);
  const enLargo = marcasEnTexto(anuncio.cuerpo, productos).filter(m => m.plano.includes(' '));
  const propio  = sinLaTienda([...enCorto, ...enLargo.filter(m => !enCorto.some(x => x.plano === m.plano))]);
  const muestra = sinLaTienda(marcasEnTexto(anuncio.muestra, productos));
  const todas = [...propio, ...muestra.filter(m => !propio.some(x => x.plano === m.plano))];
  const unica = propio.length === 1 ? propio[0] : null;
  return { unica, todas };
}

/**
 * Filtra y ordena. Solo devuelve productos con al menos una variante
 * disponible que cumpla talla, color y presupuesto pedidos.
 *
 * f.soloMarca          deja unicamente las piezas de esa marca.
 * f.marcasPreferidas   a igual parecido, primero las piezas de esas marcas.
 * f.textoAnuncio       lo que el equipo escribio que muestra el anuncio. Solo
 *                      desempata: entre piezas igual de parecidas a lo pedido,
 *                      van primero las que se ven en el anuncio.
 */
/* Cuanto se parece una pieza a unas palabras. Cada palabra (o su sinonimo)
   cuenta una sola vez, por su mejor coincidencia. */
function puntosDeTexto(p, claves) {
  const titulo = enPalabras(p.titulo);
  const marca  = enPalabras(p.marca);
  let total = 0;
  for (const clave of claves) {
    let mejorDeLaClave = 0;
    for (const k of variantesDe(clave)) {
      let pts = 0;
      if (p.tags.some(t => mismaPalabra(t, k)))                  pts += 4;  /* etiqueta exacta: "vestidos" */
      else if (p.tags.some(t => tienePalabra(enPalabras(t), k))) pts += 2;  /* etiqueta de varias palabras */
      if (tienePalabra(titulo, k))                               pts += 3;
      if (tienePalabra(marca, k))                                pts += 2;
      if (pts > mejorDeLaClave) mejorDeLaClave = pts;
    }
    total += mejorDeLaClave;
  }
  return total;
}

function buscar(productos, f) {
  const pedido    = leerPedido(f.texto, f.sinColor ? '' : f.color);
  const claves    = pedido.claves;
  const colores   = f.sinColor ? [] : pedido.colores;
  const clavesAnuncio = palabras(f.textoAnuncio);
  const soloMarca = f.soloMarca ? enFrase(f.soloMarca).trim() : null;
  const preferidas = (f.marcasPreferidas || []).map(m => enFrase(m).trim());
  const talla     = normTalla(f.talla);
  const precioMax = Number(f.precioMax) > 0 ? Number(f.precioMax) : null;
  const precioMin = Number(f.precioMin) > 0 ? Number(f.precioMin) : null;

  const resultados = [];

  for (const p of productos) {
    const marcaPlana = enFrase(p.marca).trim();
    if (soloMarca && marcaPlana !== soloMarca) continue;
    /* f.soloHandles: las piezas de la landing del anuncio y su posicion. */
    if (f.soloHandles && !f.soloHandles.has(p.handle)) continue;
    /* Si pidio un color, la pieza tiene que ser de ese color y saberse: o lo
       dice una variante disponible, y entonces solo cuentan esas, o lo dice
       el nombre de la pieza. Antes pasaba cualquier pieza que no tuviera el
       color cargado, y casi ninguna busqueda filtraba de verdad. */
    let deColor = p.disponibles;
    if (colores.length) {
      const porVariante = p.disponibles.filter(v => varianteDeColor(v, colores));
      if (porVariante.length) deColor = porVariante;
      else if (!piezaDiceColor(p, colores)) continue;
    }
    /* Variantes que sirven: disponibles y dentro de lo que pidio el cliente. */
    const sirven = deColor.filter(v => {
      if (precioMax && v.precio > precioMax) return false;
      if (precioMin && v.precio < precioMin) return false;
      if (!talla) return true;
      /* Tres casos distintos, y antes se trataban como uno solo:
           v.talla === talla   calza, y lo sabemos
           'unica'             calza: un accesorio le queda a quien pidio S
           sin talla cargada   NO sabemos si calza
         El tercero sigue entrando, porque en este catalogo hay prendas sin
         talla en Shopify y esconderlas seria peor, pero entra MARCADO: antes
         se mezclaba con los otros dos y el cliente que pedia XL recibia como
         XL piezas de las que nadie habia verificado la talla. */
      return v.talla === talla || v.talla === 'unica' || !v.talla;
    });
    if (!sirven.length) continue;

    /* El puntaje del texto se cuenta aparte, porque es el que decide si el
       producto tiene algo que ver con lo que pidieron. Sumarle los puntos de
       talla antes de ese filtro hacia que un arete de talla unica entrara en
       una busqueda de vestidos solo por existir. */
    const puntajeTexto = puntosDeTexto(p, claves);
    if (claves.length && puntajeTexto === 0) continue;  /* pidio algo concreto y no se parece en nada */

    /* Sabemos que esta pieza le sirve a quien pidio esa talla. Si no se pidio
       talla, no hay nada que confirmar y todas cuentan como confirmadas. */
    const tallaConfirmada = !talla ||
      sirven.some(v => v.talla === talla || v.talla === 'unica');

    let puntaje = puntajeTexto;
    if (talla) {
      puntaje += sirven.some(v => v.talla === talla) ? 4 : 1;  /* exacta pesa mas que unica */
    }
    /* Solo ordena: una pieza de las marcas del anuncio no entra por serlo, pero
       si ya venia al caso, va primero. */
    if (preferidas.includes(marcaPlana)) puntaje += 2;

    /* tallaConfirmada NO toca el puntaje, y eso es deliberado. El orden que ya
       habia es correcto: con "vestidos talla XL" los textos empatan y el +4 de
       la talla exacta hace ganar al que si es XL. Se probo castigar aqui a la
       pieza de talla desconocida y el remedio salia peor: con "el kaftan
       mendelli en XL" la pieza que el cliente nombro se caia debajo de
       cualquier otro vestido que si fuera XL.
       El problema real nunca fue el orden, era que estas piezas se mostraban
       como si fueran de la talla pedida. Por eso la bandera solo viaja hasta
       el texto del modelo y el pie de foto, para decir la verdad. */
    /* Que tanto se parece a lo que se ve en el anuncio. No decide si entra. */
    const afin = clavesAnuncio.length ? puntosDeTexto(p, clavesAnuncio) : 0;
    resultados.push({ p, sirven, puntaje, puntajeTexto, tallaConfirmada, afin, pos: f.soloHandles ? f.soloHandles.get(p.handle) : 0 });
  }

  /* Lo que se parece poco a lo pedido, comparado con lo que mas se parece, se
     queda por fuera. Con "vestido fresco para el dia a dia" un accesorio que
     solo coincide en una palabra suelta no acompaña a los vestidos: es mejor
     mostrar dos piezas que vienen al caso que tres con una que no. */
  const mejor = Math.max(0, ...resultados.map(r => r.puntajeTexto));
  const alCaso = resultados.filter(r => r.puntajeTexto * 2 >= mejor);

  /* A igual puntaje, primero lo que se ve en el anuncio por el que llego la
     persona, y despues lo mas nuevo, que en moda es lo que vale.
     El 16 de diciembre de 2026, ya con la busqueda dentro de la marca, a
     quien pregunto "que piezas tienen" de la coleccion le salieron tres
     bolsos de $1.900.000, que eran lo mas nuevo, y no los conjuntos del video. */
  /* Dentro de una landing manda el orden en que el equipo puso las piezas. */
  alCaso.sort((a, b) => b.puntaje - a.puntaje || (f.soloHandles ? a.pos - b.pos : 0) || b.afin - a.afin || b.p.desde - a.p.desde);
  return alCaso;
}

const pesos = n => '$' + new Intl.NumberFormat('es-CO').format(Math.round(n));

/* El enlace va en el pie de cada foto y el cliente lo ve entero. Antes cargaba
   cinco parametros y ocupaba tres renglones del celular; el 16 de diciembre de
   2026 Casa Precis pidio enlaces mas legibles. Quedan los tres que identifican
   de donde vino la visita. La pieza ya va en la direccion misma, asi que
   utm_content y utm_term no decian nada nuevo. */
function linkDe(dominio, handle, utm) {
  const u = new URLSearchParams({
    utm_source:   'whatsapp',
    utm_medium:   'asistente',
    utm_campaign: (utm && utm.campaign) || 'asistente-whatsapp',
  });
  return `https://${dominio}/products/${handle}?${u}`;
}

/**
 * Lo que el asistente ve. Texto corto y plano: el modelo no necesita el JSON
 * completo y cada campo de mas es una oportunidad de que invente.
 */
function paraElModelo(items, tallaPedida, encabezado, avisos = []) {
  const tope = EN_LETRAS[maxPiezas()];
  const lineas = items.map((it, i) => {
    const tallas = it.tallas.join(', ');
    return `${i + 1}. ${it.titulo} | ${it.marca} | ${pesos(it.precio)}` +
           /* El color va escrito porque el 17 de diciembre de 2026 el
              asistente dijo "es blanca" de una blusa negra: no tenia el dato
              y lo supuso. */
           (it.colores && it.colores.length ? ` | color ${it.colores.join(', ')}` : ' | color sin cargar') +
           /* Solo se grita cuando el cliente pregunto por talla. Un arete no
              tiene talla y decirlo en cada busqueda es ruido que termina en
              una respuesta rara. */
           (tallas ? ` | tallas ${tallas}` : (tallaPedida ? ' | TALLA SIN CARGAR' : '')) +
           (it.sedes && it.sedes.length
             ? ` | SE PUEDE VER EN: ${it.sedes.join(' y ')}`
             : ' | no está en ninguna tienda, solo para envío');
  });
  const enTienda = items.filter(it => it.sedes && it.sedes.length);
  const sinTalla = tallaPedida ? items.filter(it => !it.tallaConfirmada) : [];
  return [
    ...(encabezado ? [encabezado, ''] : []),
    `Encontré ${items.length}:`,
    ...lineas,
    '',
    'Las fotos se le envían solas al cliente detrás de tu mensaje, con nombre,',
    'marca, precio, en qué tienda está y el link. No repitas precio ni link.',
    'Se envían las fotos de las piezas que nombres por su marca o por su nombre.',
    'Si alguna no viene al caso, no la nombres y no se le envía. Si no nombras',
    'ninguna, se le envían todas las de esta lista.',
    `Son máximo ${tope}. Después de mostrarlas espera a que la persona te diga cuál`,
    'le gustó: no busques ni mandes más piezas hasta que responda o te pida otras.',
    'Di cuántas son tal como están en esta lista, y de cada pieza di solo lo que',
    'aquí aparece. Si el color dice "sin cargar", no digas de qué color es.',
    '',
    ...(avisos.length ? [...avisos, ''] : []),
    /* Sin esta advertencia el modelo daba por hecho que todo lo devuelto era
       de la talla pedida, y terminaba ofreciendo como XL piezas de las que no
       sabemos la talla. */
    ...(sinTalla.length
      ? [`OJO CON LA TALLA: de ${sinTalla.length === items.length ? 'estas piezas' : sinTalla.length === 1 ? 'una de estas piezas' : `${sinTalla.length} de estas piezas`} ` +
         `no tenemos la talla cargada en el sistema. NO digas que son talla ${tallaPedida}. ` +
         'Dile que se la confirmas, o invítala a la tienda a medírsela, que es mejor.',
         '']
      : []),
    'LO QUE TIENES QUE LOGRAR CON ESTE MENSAJE: que la persona vaya a la tienda.',
    'Excepción: si ya te dijo que quiere comprar por aquí, que no puede ir o que',
    'está en otra ciudad, no la mandes a la tienda. Ayúdale a comprar por este chat.',
    enTienda.length
      ? `Nombra la sede donde está lo que le gustó (${[...new Set(enTienda.flatMap(i => i.sedes))].join(', ')}) ` +
        'e invítala a pasar a medírselo. Pregúntale cuál sede le queda mejor. ' +
        'Si varias piezas están en la misma sede, dilo: es una razón más para ir.'
      : 'Ninguna de estas está en tienda física, solo para envío. Aquí sí ofrece el envío.',
    '',
    'Ojo: que aparezca disponible no es garantía, el sistema puede ir un paso',
    'atrás de la sala. No prometas que está ni que se lo apartas: di que lo',
    'confirmas. Y hay producto en las tiendas que no está aquí.',
  ].join('\n');
}

/**
 * Punto de entrada unico para el asistente.
 * Devuelve { items, texto }; items va vacio si no hubo nada.
 */
async function buscarEnTienda(cfgCatalogo, filtros) {
  const dominio = cfgCatalogo && cfgCatalogo.shopify;
  if (!dominio) throw new Error('La empresa no tiene catalogo configurado');
  const token = tokenDe(cfgCatalogo);

  let productos;
  try {
    productos = await conTiempo(catalogoDe(dominio, token), ESPERA_CLIENTE_MS);
  } catch (e) {
    if (e.message !== 'CATALOGO_CARGANDO') throw e;
    /* Primera busqueda despues de un despliegue: el catalogo todavia esta
       bajando. Se le dice al modelo la verdad para que diga algo util en vez
       de prometer una busqueda que no ocurrio. */
    console.warn(`[catalogo] ${dominio} todavia cargando, el cliente no espera mas`);
    return {
      items: [],
      texto: 'El catálogo todavía se está cargando, no alcancé a traer las opciones. ' +
             'No digas que vas a buscar ni que ya buscaste. Pregúntale algo útil ' +
             'mientras tanto, como el color o la ocasión, y con eso vuelves a buscar ' +
             'en tu siguiente mensaje.',
    };
  }

  /* La landing del anuncio, si tiene. Manda sobre todo lo demas: con landing
     no se mira la marca ni se sale a otras piezas, ni aunque el modelo lo pida. */
  const manejo = manejoDeColeccion(filtros.anuncio && filtros.anuncio.coleccion, dominio);
  let soloHandles = null;
  if (manejo) {
    let handles = null;
    try { handles = await conTiempo(coleccionDe(dominio, token, manejo), ESPERA_CLIENTE_MS); }
    catch (e) { console.warn(`[catalogo] no pude leer la coleccion ${manejo}:`, e.message); }
    if (handles && handles.length) soloHandles = new Map(handles.map((h, i) => [h, i]));
    else {
      /* No se sabe cuales son las piezas del anuncio. Mostrar cualquier cosa
         de la tienda es justo lo que no se quiere. */
      return {
        items: [], coleccion: manejo,
        texto: 'En este momento no pude consultar las piezas del anuncio por el que llegó esta persona. ' +
               'No le muestres piezas de otra parte de la tienda. Dile que le confirmas con el equipo qué hay disponible ' +
               'de lo que vio y pasa la conversación a una persona.',
      };
    }
  }

  /* De que marca es el anuncio por el que llego la persona, si llego por uno. */
  const delAnuncio = soloHandles ? { unica: null, todas: [] } : marcasDelAnuncio(filtros.anuncio, productos, dominio);
  const marca = !filtros.fueraDelAnuncio && delAnuncio.unica ? delAnuncio.unica : null;
  const textoAnuncio = (filtros.anuncio && filtros.anuncio.muestra) || '';
  const pedido = leerPedido(filtros.texto, filtros.color);

  /* Lo que ya se le envio en esta conversacion no se vuelve a enviar.
     El 17 de diciembre de 2026 una clienta vio dos blusas, contesto "No
     gracias" y recibio otra vez las mismas dos. La unica razon para repetir
     una pieza es que la persona la nombre ("la Eira, ¿en que tallas?"). */
  const yaVistas = new Set((filtros.yaMostradas || []).map(t => enFrase(t).trim()).filter(Boolean));
  const repetidas = [];
  /* Nombrarla es decir una palabra que casi solo tiene esa pieza: "Eira",
     "Lume", "Vexillaria". "Flor", "denim" o "midi" estan en decenas de nombres
     y no nombran a ninguna: con ellas se repetiria lo mismo cada vez. */
  const enCuantas = new Map();
  const cuantasLaTienen = w => {
    if (!enCuantas.has(w)) enCuantas.set(w, productos.filter(x => tienePalabra(enPalabras(x.titulo), w)).length);
    return enCuantas.get(w);
  };
  const laNombro = p => palabrasPropias(p).some(w =>
    pedido.claves.some(k => mismaPalabra(k, w) && cuantasLaTienen(k) <= NOMBRE_PROPIO_MAX));
  const buscarNuevo = f => buscar(productos, { ...f, soloHandles }).filter(r => {
    if (!yaVistas.has(enFrase(r.p.titulo).trim())) return true;
    if (laNombro(r.p)) return true;
    if (!repetidas.some(x => x.p.handle === r.p.handle)) repetidas.push(r);
    return false;
  });
  const soloRepetidas = () => ({
    items: [], marca: marca ? marca.nombre : null,
    texto: `Con lo que pidió solo aparecen piezas que ya le mostraste en esta conversación (${repetidas.slice(0, 4).map(r => r.p.titulo).join(', ')}). ` +
           'No se le vuelven a enviar, y tú no las repitas ni las vuelvas a ofrecer. ' +
           'Dile en una línea que con lo que busca eso es lo que aparece por ahora, y hazle UNA sola pregunta para afinar ' +
           '(color, estilo, ocasión o presupuesto), o ofrécele que una persona del equipo le busque más opciones en la tienda.',
  });

  /* Pidio un color y de ese color no hay, pero la pieza si existe en otros.
     Lo peor que se puede hacer es mandarle otro color como si fuera el que
     pidio. Devuelve null si el problema no es el color. */
  const sinEseColor = () => {
    if (!pedido.colores.length) return null;
    const enOtros = buscar(productos, { ...filtros, soloHandles, sinColor: true, ...(marca ? { soloMarca: marca.plano } : {}) });
    if (!enOtros.length) return null;
    const pedidos = pedido.colores.map(c => c.nombre).join(' o ');
    const hay = [...new Set(enOtros.flatMap(r => r.sirven.map(v => v.color)).filter(Boolean))].slice(0, 6);
    return {
      items: [], marca: marca ? marca.nombre : null,
      texto: `En color ${pedidos} no encontré nada disponible en la página con lo que pidió` + (marca ? ` dentro de ${marca.nombre}. ` : '. ') +
             (hay.length ? `Sí aparece en otros colores: ${hay.join(', ')}. ` : 'Sí aparecen piezas parecidas, pero sin el color cargado. ') +
             `No le mandes esas como si fueran lo que pidió ni digas que alguna es ${pedidos}. ` +
             (marca ? 'No le muestres piezas de otras marcas por tu cuenta. ' : '') +
             (soloHandles ? 'Solo puedes mostrarle piezas del anuncio por el que llegó. ' : '') +
             `Dile con franqueza que en ${pedidos} no te aparece ahora, que no todo lo de la tienda está en la página, ` +
             'y pregúntale si quiere ver otro color o si prefiere que una persona del equipo lo confirme en la tienda.',
    };
  };

  /* Pidio una pieza concreta que ya vio y no se puede saber cual es. La tienda
     no guarda estampados ni detalles ("de bolas", "con florecitas"), asi que
     lo que saliera de una busqueda por palabras seria adivinar. No se manda
     ninguna. 21 de diciembre de 2026. */
  const noSeCual = () => {
    console.log('[catalogo] pieza puntual que no se ubica con certeza: no se envia ninguna');
    return {
      items: [], marca: marca ? marca.nombre : null, coleccion: soloHandles ? manejo : null, dudosa: true,
      texto: 'No pude ubicar con certeza la pieza que describe. La tienda no guarda estampados ni detalles, así que ' +
             'cualquier pieza que le mandes sería adivinar. No le mandes piezas parecidas ni describas ninguna. ' +
             (soloHandles ? 'Mándale el enlace de las piezas del anuncio y pregúntale si es alguna de esas. '
                          : 'Si todavía no lo has hecho, pídele UNA vez el nombre de la pieza o un pantallazo. ') +
             'Si eso no lo resuelve, dile que prefieres confirmarla antes que mostrarle otra y pasa la conversación ' +
             'a una persona del equipo, que sí puede ver fotos y revisar en la tienda.',
    };
  };

  let crudos, encabezado = null;
  if (marca) {
    crudos = buscarNuevo({ ...filtros, soloMarca: marca.plano, textoAnuncio });
    encabezado = `Esta persona llegó por el anuncio de ${marca.nombre}, así que busqué solo dentro de ${marca.nombre}.`;
    if (!crudos.length && repetidas.length) return soloRepetidas();
    if (!crudos.length) { const r = sinEseColor(); if (r) return r; }
    if (!crudos.length && filtros.piezaPuntual) return noSeCual();
    if (!crudos.length) {
      /* Con esas palabras no hay nada de la marca. Antes de salirse a otras
         marcas, que fue justo el error, se muestran las piezas de ella. */
      crudos = buscarNuevo({ ...filtros, texto: '', color: '', soloMarca: marca.plano, textoAnuncio });
      if (crudos.length) {
        encabezado = `Esta persona llegó por el anuncio de ${marca.nombre}. Con esas palabras no encontré nada ` +
          `dentro de ${marca.nombre}, así que estas son piezas de ${marca.nombre} que sí están disponibles. ` +
          'No le digas que son lo que pidió: preséntalas como lo que hay de la colección y pregúntale cuál se parece a lo que vio.';
      }
    }
    if (!crudos.length && repetidas.length) return soloRepetidas();
    if (!crudos.length) {
      console.log(`[catalogo] anuncio de ${marca.nombre}: no hay piezas de la marca que cumplan lo pedido`);
      return {
        items: [], marca: marca.nombre,
        texto: `Esta persona llegó por el anuncio de ${marca.nombre} y en la página no hay piezas de ${marca.nombre} ` +
               'disponibles con lo que pidió. Eso no quiere decir que no estén en la tienda: no todo lo de sala está cargado. ' +
               'No le muestres piezas de otras marcas por tu cuenta. Dile que le confirmas con el equipo qué hay de ' +
               `${marca.nombre} y pasa la conversación a una persona, o pregúntale si quiere ver algo parecido de otras marcas. ` +
               'Solo si te dice que sí, vuelve a buscar con otras_marcas en true.',
      };
    }
  } else if (soloHandles) {
    const nombreAnuncio = (filtros.anuncio && (filtros.anuncio.titular || filtros.anuncio.nombre)) || 'por el que llegó';
    const todoLoDelAnuncio = () => buscarNuevo({ ...filtros, texto: '', color: '', talla: filtros.talla, textoAnuncio });
    if (filtros.soloDelAnuncio) {
      /* Pidio ver lo del anuncio en general: "que queda", "todo", "el catalogo". */
      crudos = todoLoDelAnuncio();
      encabezado = `Estas son piezas del anuncio "${nombreAnuncio}", en el orden en que el equipo las puso.`;
    } else {
      crudos = buscarNuevo({ ...filtros, textoAnuncio });
      encabezado = `Esta persona llegó por el anuncio "${nombreAnuncio}" y busqué solo entre las piezas de ese anuncio.`;
      if (!crudos.length && !repetidas.length && filtros.piezaPuntual) return noSeCual();
      if (!crudos.length && !repetidas.length) {
        const r = sinEseColor(); if (r) return r;
        /* Dentro del anuncio no hay nada asi. Si en el resto de la tienda si,
           la persona esta pidiendo otra cosa: no se le manda nada. Si en
           ninguna parte hay, fue una forma general de preguntar. */
        const afuera = buscar(productos, { ...filtros });
        if (afuera.length) {
          console.log(`[catalogo] coleccion ${manejo}: lo que pidio no esta entre las piezas del anuncio`);
          return {
            items: [], coleccion: manejo,
            texto: 'Lo que pidió NO está entre las piezas del anuncio por el que llegó, y a quien llega por ese anuncio ' +
                   'solo se le muestran esas piezas. No busques de nuevo ni le ofrezcas nada de otra parte de la tienda. ' +
                   'Dile con franqueza que eso no hace parte de lo que tienes para mostrarle por aquí, y dale a escoger: ' +
                   'ver lo que sí hay del anuncio (nombra dos o tres tipos de pieza de la lista que tienes arriba) ' +
                   'o que una persona del equipo le ayude con lo que busca. Si escoge lo segundo, pasa la conversación a una persona.',
          };
        }
        crudos = todoLoDelAnuncio();
        if (crudos.length) {
          encabezado = `Con esas palabras no encontré nada, así que estas son piezas del anuncio "${nombreAnuncio}". ` +
            'No le digas que son lo que pidió: preséntalas como lo que hay del anuncio y pregúntale cuál fue la que vio.';
        }
      }
    }
    if (!crudos.length && repetidas.length) return soloRepetidas();
    if (!crudos.length) {
      return {
        items: [], coleccion: manejo,
        texto: 'De las piezas del anuncio por el que llegó no aparece ninguna disponible en la página con lo que pidió. ' +
               'Eso no quiere decir que no estén en la tienda. No le muestres piezas de otra parte. ' +
               'Dile que le confirmas con el equipo y pasa la conversación a una persona.',
      };
    }
  } else {
    crudos = buscarNuevo({ ...filtros, marcasPreferidas: delAnuncio.todas.map(m => m.plano), textoAnuncio });
    /* En toda la tienda hay demasiadas piezas parecidas: una pieza puntual
       solo se da por ubicada si la persona dijo su nombre. */
    if (filtros.piezaPuntual) {
      crudos = crudos.filter(r => laNombro(r.p));
      if (!crudos.length) return noSeCual();
    }
  }

  if (!crudos.length && repetidas.length) return soloRepetidas();

  if (!crudos.length) { const r = sinEseColor(); if (r) return r; }

  if (!crudos.length) {
    /* El 16 de diciembre de 2026 una clienta pidio el precio del "conjunto
       cafetero" y la respuesta fue que no aparecia en la web. No es lo mismo
       no encontrar unas palabras que saber que la pieza no existe. */
    return {
      items: [],
      texto: 'No encontré nada con esas palabras. Eso NO quiere decir que la pieza no exista: ' +
             'puede que la persona la haya descrito con otras palabras o con un error de escritura, ' +
             'y además no todo lo de sala está cargado en la página. ' +
             'No le digas que no está en la web ni que no la tenemos: todavía no sabes de cuál pieza habla. ' +
             'Primero confirma a cuál se refiere. Si llegó por un anuncio, pregúntale cuál de las piezas de ese anuncio es, ' +
             'nombrando dos o tres que se parezcan a lo que dijo. Si no, pídele una foto o que te la describa. ' +
             'Cuando ya sepas cuál es y siga sin aparecer, pasa la conversación a una persona para que revise en sala.',
    };
  }

  /* Se pregunta por las sedes de la variante mas barata de cada pieza, que es
     la que se le muestra al cliente. Si no hay token o falla, viene vacio.
     Se miran las diez primeras y no solo las que se van a mostrar, para poder
     preferir las que estan en la tienda del anuncio. */
  const barataDe = r => r.sirven.slice().sort((a, b) => a.precio - b.precio)[0];
  const candidatas = crudos.slice(0, 10);
  const sedes = await sedesDe(dominio, token, candidatas.map(r => (barataDe(r) || {}).id).filter(Boolean), cfgCatalogo.sedes);
  const sedesDeLaPieza = r => { const b = barataDe(r); return (b && b.id && sedes.get(b.id)) || []; };

  /* Quien llego por el anuncio de una tienda ve primero lo que esta en esa
     tienda. El 17 de diciembre de 2026 a una clienta del anuncio de la Calle
     79 se le ofrecio una blusa que solo estaba en Cartagena. Solo desempata:
     lo que mas se parece a lo pedido y lo que se ve en el anuncio siguen
     yendo antes. */
  const tiendaAnuncio = sinTildes((filtros.anuncio && filtros.anuncio.tienda) || '').trim();
  if (tiendaAnuncio && !soloHandles) {   /* en una landing manda el orden del equipo */
    const alla = r => (sedesDeLaPieza(r).some(sd => sinTildes(sd).trim() === tiendaAnuncio) ? 1 : 0);
    candidatas.sort((a, b) => b.puntaje - a.puntaje || b.afin - a.afin || alla(b) - alla(a));
  }
  const mostradas = candidatas.slice(0, maxPiezas());

  const items = mostradas.map(r => {
    const { p, sirven, tallaConfirmada } = r;
    const barata = barataDe(r);
    return {
      titulo: p.titulo,
      marca:  p.marca,
      precio: barata.precio,
      tallas: [...new Set(sirven.map(v => v.talla).filter(Boolean))],
      colores: [...new Set(sirven.map(v => v.color).filter(Boolean))].slice(0, 4),
      /* Viaja hasta el pie de foto: una pieza sin talla cargada no se puede
         anunciar como si fuera de la talla que pidio el cliente. */
      tallaConfirmada,
      sedes:  sedesDeLaPieza(r),
      imagen: p.imagen,
      url:    linkDe(dominio, p.handle, cfgCatalogo.utm),
    };
  });

  const avisos = [];
  /* Palabras del pedido que no coinciden con nada de lo que se muestra:
     "elegante", "de fiesta", "larga". La tienda no guarda eso, asi que la
     pieza salio por la otra palabra. Sin este aviso el asistente la presentaba
     como si fuera justo lo que pidieron. */
  const sinEco = pedido.claves.filter(k => !colorDe(k) && !mostradas.some(r => puntosDeTexto(r.p, [k]) > 0));
  const conEco = pedido.claves.filter(k => !sinEco.includes(k));
  if (sinEco.length && conEco.length) {
    avisos.push(`OJO: estas piezas salieron por "${conEco.join(' ')}". La tienda no dice si son "${sinEco.join('", "')}", ` +
                'así que no las presentes como si lo fueran. Di lo que sí sabes de cada una y pregúntale si alguna se parece a lo que busca.');
  }
  if (repetidas.length) {
    avisos.push(`Ya le habías mostrado antes: ${repetidas.slice(0, 4).map(r => r.p.titulo).join(', ')}. ` +
                'Esas no se le vuelven a enviar: no las ofrezcas otra vez, salvo que ella pregunte por alguna.');
  }
  if (tiendaAnuncio && items.some(it => it.sedes.length && !it.sedes.some(sd => sinTildes(sd).trim() === tiendaAnuncio))) {
    avisos.push(`Esta persona llegó por el anuncio de la tienda ${filtros.anuncio.tienda}. Alguna de estas piezas NO está en esa tienda: ` +
                'dilo claro al nombrarla, para que no vaya a buscarla donde no está.');
  }

  if (soloHandles) {
    avisos.push('A quien llega por este anuncio solo se le muestran piezas del anuncio. No busques ni ofrezcas nada por fuera, ' +
                'aunque te lo pida: si quiere otra cosa, pasa la conversación a una persona del equipo.');
  }

  return { items, marca: marca ? marca.nombre : null, coleccion: soloHandles ? manejo : null,
           texto: paraElModelo(items, normTalla(filtros.talla), encabezado, avisos) };
}

module.exports = { buscarEnTienda, precalentar, sirveLaBusqueda, pesos, maxPiezas,
                   manejoDeColeccion, piezasDeColeccion, linkDeColeccion, estadoDeColeccion };

/* Expuesto para probar la logica pura sin red ni base de datos. */
module.exports._test = {
  normalizar, normalizarGQL, buscar, normTalla, indiceOpcion,
  dominioValido, tokenDe, limpio, palabras, paraElModelo, mismaPalabra, sinTildes,
  marcasEnTexto, marcasDelAnuncio, linkDe, leerPedido, colorDe, palabrasPropias, maxPiezas,
  /* Para probar buscarEnTienda sin red: deja un catalogo ya cargado. */
  ponerCatalogo: (dominio, productos) => cache.set(dominio, { ts: Date.now(), productos }),
  ponerColeccion: (dominio, manejo, handles) => colecciones.set(dominio + '/' + manejo, { ts: Date.now(), handles }),
  olvidarColecciones: () => colecciones.clear(),
  manejoDeColeccion, coleccionDe,
};
