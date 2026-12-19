-- ============================================================
-- WhatsApp: la landing de cada anuncio
-- 19 de diciembre de 2026.
--
-- Casa Precis armo en su tienda una coleccion por anuncio, con
-- las piezas que de verdad se ven en el. Con esta columna Pris
-- sabe cual es la landing de cada anuncio y, a quien llega por
-- ese anuncio, le muestra SOLO piezas de esa landing.
--
-- Se guarda el nombre de la coleccion (lo que va despues de
-- /collections/ en el enlace), no el enlace completo.
--
-- Se puede correr mas de una vez sin dañar nada. No borra ni
-- cambia nada de las conversaciones ni de lo que el equipo ya
-- escribio en cada anuncio.
-- ============================================================

ALTER TABLE wa_anuncios ADD COLUMN IF NOT EXISTS coleccion TEXT;

COMMENT ON COLUMN wa_anuncios.coleccion IS
  'Nombre de la coleccion de la tienda que sirve de landing del anuncio. Si tiene, el asistente solo muestra piezas de esa coleccion a quien llega por el anuncio. Null = busca en toda la tienda.';

-- Las cuatro landings que corresponden sin duda a un anuncio que
-- hoy escribe al 310. Las demas se ponen desde la bandeja.
UPDATE wa_anuncios a
SET coleccion = v.coleccion, actualizado_en = now()
FROM companies c,
     (VALUES
       ('120252088543080615', 'lo-que-llego-esta-semana-diciembre'),  -- Lo que llegó esta semana (G2), Calle 79
       ('120252088605830615', 'para-la-que-ya-lo-tiene-todo'),        -- Para la que ya lo tiene todo (G4), Calle 109
       ('120252088647080615', 'tres-planes-tres-looks'),              -- Tres planes, tres looks (G6), Cartagena
       ('120252088666980615', 'you-won-t-find-this-back-home')        -- You won't find this back home (G7), Cartagena
     ) AS v(anuncio_id, coleccion)
WHERE c.id = a.company_id
  AND c.name ILIKE '%casa precis%'
  AND a.anuncio_id = v.anuncio_id;

-- Para que el servidor vea la columna nueva de una vez.
NOTIFY pgrst, 'reload schema';

-- Comprobacion: cada anuncio con su landing.
SELECT a.nombre, a.tienda, a.coleccion AS landing
FROM wa_anuncios a
JOIN companies c ON c.id = a.company_id AND c.name ILIKE '%casa precis%'
ORDER BY (a.coleccion IS NULL), a.tienda, a.nombre;
