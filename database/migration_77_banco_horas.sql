-- =============================================================================
-- Migration 77 - Banco de horas do RH (13/11/2026, versao 7.3.0)
--
-- O RH sobe o relatorio "Saldo de Horas" (abas BANCO DE HORAS e HORAS EXTRAS)
-- pela pagina /banco-horas, sem login (decisao do Tiago). Cada envio e uma foto
-- acumulada da competencia (26 do mes anterior a 25). O app le estas tabelas so
-- ao abrir Boletim Gerencial -> Banco de Horas e a previa da Visao Operacao:
-- elas NAO entram na sincronizacao automatica (egress).
--
--   * bh_envios   um registro por recebimento, mesmo repetido (o Tiago quer o
--                 recebimento registrado). Vale o ultimo do dia: os anteriores
--                 do mesmo periodo e mesmo dia ficam com substituido = true.
--   * bh_saldos   uma linha por pessoa: horas negativas e positivas do banco
--                 (ate a 10a hora do dia), em horas decimais.
--   * bh_he_dia   uma linha por pessoa e dia: HE 55% (depois da 10a hora) e
--                 HE 100% (feriado). Pagamento certo, nao compensa.
--
-- Escrita: so pela funcao bh_receber_envio (security definer), que confere o
-- formato e grava tudo numa transacao. O anon nao insere direto nas tabelas.
-- =============================================================================

create table if not exists public.bh_envios (
  id bigint generated always as identity primary key,
  periodo text not null check (periodo ~ '^\d{4}-(0[1-9]|1[0-2])$'),   -- competencia AAAA-MM (26 do mes anterior a 25)
  recebido_em timestamptz not null default now(),
  dia_ref date not null default ((now() at time zone 'America/Sao_Paulo')::date),
  arquivo text,
  hash text,                       -- SHA-256 do arquivo (so para identificar repeticao)
  qtd_pessoas integer not null default 0,
  qtd_he integer not null default 0,
  substituido boolean not null default false
);
create index if not exists bh_envios_periodo_idx on public.bh_envios (periodo, dia_ref, recebido_em);

create table if not exists public.bh_saldos (
  envio_id bigint not null references public.bh_envios (id) on delete cascade,
  nome text not null,
  departamento text,
  filial text,
  negativas numeric(8,2) not null default 0,   -- vem negativo (ex.: -6,45)
  positivas numeric(8,2) not null default 0,
  primary key (envio_id, nome)
);

create table if not exists public.bh_he_dia (
  envio_id bigint not null references public.bh_envios (id) on delete cascade,
  nome text not null,
  dia date not null,
  he55 numeric(8,2) not null default 0,
  he100 numeric(8,2) not null default 0,
  primary key (envio_id, nome, dia)
);

alter table public.bh_envios enable row level security;
alter table public.bh_saldos enable row level security;
alter table public.bh_he_dia enable row level security;
revoke all on public.bh_envios, public.bh_saldos, public.bh_he_dia from anon, authenticated;
grant select on public.bh_envios, public.bh_saldos, public.bh_he_dia to anon;
drop policy if exists "leitura_app" on public.bh_envios;
create policy "leitura_app" on public.bh_envios for select to anon using (true);
drop policy if exists "leitura_app" on public.bh_saldos;
create policy "leitura_app" on public.bh_saldos for select to anon using (true);
drop policy if exists "leitura_app" on public.bh_he_dia;
create policy "leitura_app" on public.bh_he_dia for select to anon using (true);

-- Recebe um envio inteiro. p = {
--   periodo: 'AAAA-MM', arquivo: text, hash: text,
--   saldos: [{nome, departamento, filial, negativas, positivas}],
--   he:     [{nome, dia: 'AAAA-MM-DD', he55, he100}] }
create or replace function public.bh_receber_envio(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_periodo text := p->>'periodo';
  v_id bigint;
  v_dia date := (now() at time zone 'America/Sao_Paulo')::date;
  v_ini date;
  v_fim date;
  v_saldos integer := coalesce(jsonb_array_length(p->'saldos'), 0);
  v_he integer := coalesce(jsonb_array_length(p->'he'), 0);
  v_subst integer;
begin
  if v_periodo is null or v_periodo !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    raise exception 'Periodo invalido: %', coalesce(v_periodo, '(vazio)');
  end if;
  if v_saldos = 0 then raise exception 'O arquivo nao trouxe ninguem no banco de horas.'; end if;
  if v_saldos > 2000 or v_he > 20000 then raise exception 'Arquivo grande demais para um relatorio de banco de horas.'; end if;

  -- Competencia: 26 do mes anterior a 25 do mes. Dia de HE fora dela e recusado
  -- (com 5 dias de folga para o RH fechar o periodo).
  v_fim := (v_periodo || '-25')::date;
  v_ini := ((v_periodo || '-01')::date - interval '1 month')::date + 25;
  if exists (select 1 from jsonb_array_elements(coalesce(p->'he', '[]'::jsonb)) e
             where (e->>'dia')::date < v_ini - 5 or (e->>'dia')::date > v_fim + 5) then
    raise exception 'Ha dias de hora extra fora da competencia % (% a %).', v_periodo, v_ini, v_fim;
  end if;

  update public.bh_envios set substituido = true
   where periodo = v_periodo and dia_ref = v_dia and not substituido;
  get diagnostics v_subst = row_count;

  insert into public.bh_envios (periodo, dia_ref, arquivo, hash, qtd_pessoas, qtd_he)
  values (v_periodo, v_dia, left(p->>'arquivo', 200), left(p->>'hash', 64), v_saldos, v_he)
  returning id into v_id;

  insert into public.bh_saldos (envio_id, nome, departamento, filial, negativas, positivas)
  select v_id, upper(trim(e->>'nome')), left(e->>'departamento', 120), left(e->>'filial', 30),
         coalesce((e->>'negativas')::numeric, 0), coalesce((e->>'positivas')::numeric, 0)
    from jsonb_array_elements(p->'saldos') e
   where coalesce(trim(e->>'nome'), '') <> ''
  on conflict (envio_id, nome) do update
     set negativas = public.bh_saldos.negativas + excluded.negativas,
         positivas = public.bh_saldos.positivas + excluded.positivas;

  insert into public.bh_he_dia (envio_id, nome, dia, he55, he100)
  select v_id, upper(trim(e->>'nome')), (e->>'dia')::date,
         sum(coalesce((e->>'he55')::numeric, 0)), sum(coalesce((e->>'he100')::numeric, 0))
    from jsonb_array_elements(coalesce(p->'he', '[]'::jsonb)) e
   where coalesce(trim(e->>'nome'), '') <> ''
   group by 1, 2, 3;

  return jsonb_build_object('id', v_id, 'periodo', v_periodo, 'dia_ref', v_dia,
                            'pessoas', v_saldos, 'he', v_he, 'substituidos', v_subst);
end;
$$;

revoke all on function public.bh_receber_envio(jsonb) from public;
grant execute on function public.bh_receber_envio(jsonb) to anon;
