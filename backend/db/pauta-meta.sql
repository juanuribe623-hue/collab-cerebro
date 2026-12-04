-- =====================================================================
-- Pauta de Meta, una fila por anuncio por dia.
--
-- Esta es la tabla curada que alimenta el tablero de Looker. La diferencia
-- con cualquier conector del mercado son dos columnas:
--
--   1. NO existe una columna "resultados". Meta mete en ese campo cosas que
--      no se pueden comparar: en un conjunto de mensajes son conversaciones,
--      en uno de trafico son clics. Dividir el gasto por esa mezcla fue lo
--      que hizo ver el carrusel a 55 pesos y los demas a 2.856. Aqui
--      conversaciones, clics_enlace y visitas_pagina son columnas DISTINTAS,
--      asi que sumarlas o promediarlas es imposible por diseño.
--
--   2. La columna "tienda" sale de leer el nombre de la campaña. Meta no la
--      tiene y ningun conector la trae. Es la que despues permite cruzar la
--      pauta de Bogota contra las ventas de la 79 y la 109.
--
-- Correr en el editor SQL de Supabase.
-- =====================================================================

CREATE TABLE IF NOT EXISTS pauta_meta_diaria (
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  fecha           DATE NOT NULL,
  anuncio_id      TEXT NOT NULL,

  campana_id      TEXT,
  campana         TEXT,
  conjunto_id     TEXT,
  conjunto        TEXT,
  anuncio         TEXT,
  objetivo        TEXT,            -- 'mensajes' | 'trafico' | 'alcance' | 'otro'
  objetivo_meta   TEXT,            -- el valor crudo de Meta, por si la traduccion falla
  tienda          TEXT,            -- '79' | '109' | 'cartagena' | 'sin definir'

  gasto           NUMERIC(14,2) NOT NULL DEFAULT 0,
  impresiones     INT  NOT NULL DEFAULT 0,
  alcance         INT  NOT NULL DEFAULT 0,
  frecuencia      NUMERIC(8,2) NOT NULL DEFAULT 0,

  -- Cada objetivo tiene su columna. Nunca se mezclan.
  conversaciones  INT NOT NULL DEFAULT 0,
  clics_enlace    INT NOT NULL DEFAULT 0,
  visitas_pagina  INT NOT NULL DEFAULT 0,

  actualizado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- La llave es lo que hace que la sincronizacion sea idempotente: bajar el
  -- mismo dia dos veces actualiza la fila, no la duplica. Por eso se puede
  -- correr cada hora sin miedo y los huecos se tapan solos.
  PRIMARY KEY (company_id, fecha, anuncio_id)
);
CREATE INDEX IF NOT EXISTS idx_pauta_meta_fecha  ON pauta_meta_diaria (company_id, fecha DESC);
CREATE INDEX IF NOT EXISTS idx_pauta_meta_tienda ON pauta_meta_diaria (company_id, tienda, fecha DESC);

ALTER TABLE pauta_meta_diaria ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------
-- Vista de la fase 2: el anuncio al lado de las conversaciones que
-- realmente produjo, contadas de wa_origenes (lo que dice Meta que pago
-- contra lo que de verdad entro por WhatsApp).
--
-- Queda creada desde ahora aunque los anuncios todavia apunten al 302: el
-- dia que apunten al 310 empieza a dar numeros sola, sin tocar nada.
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW pauta_con_conversaciones AS
SELECT
  p.company_id,
  p.fecha,
  p.tienda,
  p.campana,
  p.conjunto,
  p.anuncio,
  p.anuncio_id,
  p.objetivo,
  p.gasto,
  p.alcance,
  p.frecuencia,
  p.conversaciones            AS conversaciones_meta,
  COALESCE(o.conversaciones_pris, 0) AS conversaciones_pris,
  p.clics_enlace,
  p.visitas_pagina
FROM pauta_meta_diaria p
LEFT JOIN (
  SELECT company_id, anuncio_id, (ts AT TIME ZONE 'America/Bogota')::date AS fecha,
         COUNT(*) AS conversaciones_pris
  FROM wa_origenes
  WHERE tipo = 'ad' AND anuncio_id IS NOT NULL
  GROUP BY company_id, anuncio_id, (ts AT TIME ZONE 'America/Bogota')::date
) o
  ON o.company_id = p.company_id
 AND o.anuncio_id = p.anuncio_id
 AND o.fecha      = p.fecha;
