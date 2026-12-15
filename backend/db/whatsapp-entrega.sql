-- ============================================================
-- WhatsApp: estado de entrega y contactos sin numero visible
-- 15 de diciembre de 2026. Mejoras traidas de Senzo 104.
--
-- Se puede correr mas de una vez sin dañar nada: solo agrega
-- columnas si no existen. No borra ni cambia ningun dato.
--
-- El servidor funciona igual antes y despues de correr esto.
-- Lo que se prende al correrlo:
--   * cada mensaje que sale muestra enviado, entregado, leido
--     o no entregado, con el motivo;
--   * un mensaje que Meta repite no se contesta dos veces;
--   * quien escribe sin mostrar su celular sigue en la misma
--     conversacion si antes habia escrito mostrandolo.
-- ============================================================

-- 1. Lo que Meta dice de cada mensaje.
ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS wamid        TEXT;     -- identificador del mensaje en WhatsApp
ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS estado       TEXT;     -- sent, delivered, read o failed
ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS falla_codigo INTEGER;  -- codigo de Meta cuando no se entrego
ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS falla_motivo TEXT;     -- el motivo, en español
ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS plantilla    TEXT;     -- nombre del mensaje aprobado, si lo fue

-- Los avisos de entrega llegan con el identificador: se busca por ahi.
CREATE INDEX IF NOT EXISTS idx_wa_mensajes_wamid
  ON wa_mensajes (company_id, wamid) WHERE wamid IS NOT NULL;

-- 2. Identificador de WhatsApp de la persona (para quien no muestra su celular).
ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS wa_user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_wa_chats_usuario
  ON wa_chats (company_id, wa_user_id) WHERE wa_user_id IS NOT NULL;

-- 3. Comprobacion: deben salir 6 filas.
SELECT table_name, column_name
FROM information_schema.columns
WHERE (table_name = 'wa_mensajes' AND column_name IN ('wamid','estado','falla_codigo','falla_motivo','plantilla'))
   OR (table_name = 'wa_chats'    AND column_name = 'wa_user_id')
ORDER BY table_name, column_name;
