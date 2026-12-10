-- =============================================================================
-- MIGRATION 104 — motoristas, ajudantes e veiculos: carimbo + guarda (10/12/2026)
-- =============================================================================
-- Aditiva e idempotente. Pode rodar antes do deploy da 7.26.1.
--
-- O DEFEITO. Elinaldo, Nanderson, Lucas Gomes e Lucas Carlos foram inativados
-- em 04/12 e de novo em 09/12 e voltaram a ativos. Nos logs de 09/12: edicao
-- as 13:47:58 e 13:48:10; as 13:48:20,9 outro aparelho baixou motoristas e as
-- 13:48:21,2, ainda no meio do download, reenviou os dois na versao antiga. O
-- pull anotava o hash novo antes de trocar a copia em memoria, e um envio
-- nesse intervalo via a copia velha como edicao local (corrigido no
-- cloudStore.js da 7.26.1). Estas tabelas nao tinham carimbo nem guarda.
--
-- O QUE FAZ
--   1. atualizado_em nas tres tabelas (nulo por padrao, sem backfill).
--   2. Guarda BEFORE UPDATE: ignora gravacao com carimbo que anda para tras.
--   3. Pela API, reativar (ativo, situacao), limpar o desligamento ou desfazer
--      exclusao exige carimbo MAIS NOVO. Vale tambem para build antiga, que nao
--      carimba: ate atualizar, ela nao reativa ninguem. SQL manual passa na 3.
--   4. Reaplica a inativacao dos quatro (desligamento 07/12 dos motoristas,
--      digitado em 04/12 e perdido pelo mesmo defeito).
-- =============================================================================

ALTER TABLE public.motoristas ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMP;
ALTER TABLE public.ajudantes  ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMP;
ALTER TABLE public.veiculos   ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMP;

CREATE OR REPLACE FUNCTION public.jr_guarda_cadastro()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  a jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF OLD.atualizado_em IS NOT NULL
     AND (NEW.atualizado_em IS NULL OR NEW.atualizado_em < OLD.atualizado_em) THEN
    RETURN NULL;
  END IF;

  IF coalesce(current_setting('request.method', true), '') = '' THEN
    RETURN NEW;
  END IF;

  IF NEW.atualizado_em IS NOT NULL
     AND (OLD.atualizado_em IS NULL OR NEW.atualizado_em > OLD.atualizado_em) THEN
    RETURN NEW;
  END IF;

  IF (a->>'ativo' = 'false' AND n->>'ativo' IS DISTINCT FROM 'false')
     OR (a->>'is_deleted' = 'true' AND n->>'is_deleted' IS DISTINCT FROM 'true')
     OR (a->>'data_desligamento' IS NOT NULL AND n->>'data_desligamento' IS NULL)
     OR (upper(a->>'situacao') = 'INATIVO' AND upper(n->>'situacao') IS DISTINCT FROM 'INATIVO') THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_motoristas_guarda ON public.motoristas;
CREATE TRIGGER trg_motoristas_guarda BEFORE UPDATE ON public.motoristas
  FOR EACH ROW EXECUTE FUNCTION public.jr_guarda_cadastro();
DROP TRIGGER IF EXISTS trg_ajudantes_guarda ON public.ajudantes;
CREATE TRIGGER trg_ajudantes_guarda BEFORE UPDATE ON public.ajudantes
  FOR EACH ROW EXECUTE FUNCTION public.jr_guarda_cadastro();
DROP TRIGGER IF EXISTS trg_veiculos_guarda ON public.veiculos;
CREATE TRIGGER trg_veiculos_guarda BEFORE UPDATE ON public.veiculos
  FOR EACH ROW EXECUTE FUNCTION public.jr_guarda_cadastro();

UPDATE public.motoristas
   SET ativo = false, data_desligamento = DATE '2026-12-07',
       atualizado_em = date_trunc('second', now() AT TIME ZONE 'America/Sao_Paulo')
 WHERE nome IN ('ELINALDO FERREIRA DE SOUZA', 'NANDERSON MOTA DE ARAUJO') AND ativo IS DISTINCT FROM false;
UPDATE public.ajudantes
   SET ativo = false,
       atualizado_em = date_trunc('second', now() AT TIME ZONE 'America/Sao_Paulo')
 WHERE nome IN ('LUCAS GOMES DA SILVA', 'LUCAS CARLOS DA ROCHA') AND ativo IS DISTINCT FROM false;

NOTIFY pgrst, 'reload schema';
