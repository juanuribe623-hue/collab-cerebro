-- ============================================================
-- WhatsApp: la ficha de cada anuncio
-- 15 de diciembre de 2026.
--
-- Quien llega por un anuncio pregunta "¿esta disponible?" y no
-- dice de que. Con esta tabla la bandeja muestra, en cada
-- conversacion, cual anuncio fue, de que tienda, su imagen, el
-- enlace para verlo y QUE PIEZAS MUESTRA. Eso ultimo lo escribe
-- el equipo una sola vez, desde la bandeja, y tambien lo lee Pris.
--
-- Se puede correr mas de una vez sin dañar nada. No borra ni
-- cambia ningun dato de las conversaciones. Si el equipo ya
-- escribio que muestra un anuncio, volver a correr esto no lo
-- toca: solo repone el nombre y la tienda de los cinco de abajo.
-- ============================================================

CREATE TABLE IF NOT EXISTS wa_anuncios (
  company_id     UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  anuncio_id     TEXT NOT NULL,            -- el id del anuncio en Meta
  tipo           TEXT,                     -- 'ad' o 'post'
  nombre         TEXT,                     -- como le dice el equipo
  tienda         TEXT,                     -- Calle 79, Calle 109, Cartagena
  titular        TEXT,                     -- lo que manda Meta
  cuerpo         TEXT,                     -- el texto del anuncio
  url            TEXT,                     -- enlace para ver el anuncio
  miniatura      TEXT,                     -- imagen del anuncio
  tipo_media     TEXT,                     -- image o video
  muestra        TEXT,                     -- las piezas que se ven, escrito por el equipo
  creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, anuncio_id)
);

-- Igual que las demas tablas: el servidor entra con la llave de
-- servicio y nadie mas puede leerla directo desde el navegador.
ALTER TABLE wa_anuncios ENABLE ROW LEVEL SECURITY;

-- Los cinco anuncios de diciembre que apuntan al 310.
INSERT INTO wa_anuncios (company_id, anuncio_id, tipo, nombre, tienda)
SELECT c.id, v.anuncio_id, 'ad', v.nombre, v.tienda
FROM companies c
CROSS JOIN (VALUES
  ('120252088543080615', 'Lo que llegó esta semana (G2)',               'Calle 79'),
  ('120252088543070615', 'El look completo (N1)',                       'Calle 79'),
  ('120252088605830615', 'Para la que ya lo tiene todo (G4)',           'Calle 109'),
  ('120252088647080615', 'Tres planes, tres looks (G6)',                'Cartagena'),
  ('120252088666980615', 'You won''t find this back home (G7, inglés)', 'Cartagena')
) AS v(anuncio_id, nombre, tienda)
WHERE c.name ILIKE '%casa precis%'
ON CONFLICT (company_id, anuncio_id)
DO UPDATE SET nombre = EXCLUDED.nombre, tienda = EXCLUDED.tienda, actualizado_en = now();

-- Comprobacion: cada anuncio con las conversaciones que ha traido.
SELECT a.nombre, a.tienda, count(DISTINCT o.chat_id) AS conversaciones,
       (a.muestra IS NOT NULL) AS ya_dice_que_muestra
FROM wa_anuncios a
JOIN companies c ON c.id = a.company_id AND c.name ILIKE '%casa precis%'
LEFT JOIN wa_origenes o ON o.company_id = a.company_id AND o.anuncio_id = a.anuncio_id
GROUP BY a.company_id, a.nombre, a.tienda, a.muestra
ORDER BY a.tienda, a.nombre;
