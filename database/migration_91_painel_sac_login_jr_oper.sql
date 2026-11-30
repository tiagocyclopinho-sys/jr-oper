-- =============================================================================
-- Migration 91 - Painel do SAC (devolucoes pelo WhatsApp): login do JR-Oper
--
-- Decisao do Tiago (30/11/2026): o painel usa o MESMO usuario e senha do
-- JR-Oper, como o /acerto. Sai a senha fixa do painel.
-- Entra qualquer usuario ATIVO do JR-Oper (nome, comeco do nome ou e-mail).
-- A senha e conferida pela acerto__hash_app (mesma conta da sha256Sync do app).
-- 5 erros seguidos em 15 min bloqueiam o usuario por 15 min.
-- Sessao de 12 h; no banco fica so o hash do token.
-- Tudo fechado ao publico: so a Edge Function painel-devolucoes (chave secreta).
-- =============================================================================

create table if not exists public.painel_sac_sessoes (
  token_hash  text primary key,
  usuario_id  bigint not null,
  nome        text not null,
  criada_em   timestamptz not null default now(),
  expira_em   timestamptz not null
);
create table if not exists public.painel_sac_falhas (
  id          bigint generated always as identity primary key,
  usuario_id  bigint not null,
  em          timestamptz not null default now()
);
create index if not exists ix_painel_sac_falhas on public.painel_sac_falhas(usuario_id, em);
alter table public.painel_sac_sessoes enable row level security;
alter table public.painel_sac_falhas  enable row level security;

create or replace function public.painel_sac_entrar(p_login text, p_senha text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  termo text := lower(trim(coalesce(p_login, '')));
  senha text := trim(coalesce(p_senha, ''));
  us record;
  qtd integer;
  h text;
  ok boolean;
  token text;
begin
  if length(termo) < 3 then return json_build_object('erro', 'LOGIN_INVALIDO'); end if;
  select count(*) into qtd from public.usuarios
   where coalesce(ativo, true) and (lower(email) = termo or lower(nome) = termo);
  if qtd = 0 then
    select count(*) into qtd from public.usuarios
     where coalesce(ativo, true) and left(lower(nome), length(termo)) = termo;
    if qtd > 1 then return json_build_object('erro', 'LOGIN_AMBIGUO'); end if;
    if qtd = 0 then perform public.acerto__hash_app('x'); return json_build_object('erro', 'LOGIN_INVALIDO'); end if;
    select id, nome, senha_hash into us from public.usuarios
     where coalesce(ativo, true) and left(lower(nome), length(termo)) = termo;
  elsif qtd = 1 then
    select id, nome, senha_hash into us from public.usuarios
     where coalesce(ativo, true) and (lower(email) = termo or lower(nome) = termo);
  else
    return json_build_object('erro', 'LOGIN_AMBIGUO');
  end if;

  if (select count(*) from public.painel_sac_falhas
       where usuario_id = us.id and em > now() - interval '15 minutes') >= 5 then
    return json_build_object('erro', 'BLOQUEADO');
  end if;

  -- o proprio hash nunca vale como senha
  if senha = '' or senha ~* '^[a-f0-9]{64}$' then
    ok := false;
  else
    h := public.acerto__hash_app(senha);
    ok := (h <> '' and h = us.senha_hash)
       or (us.senha_hash !~* '^[a-f0-9]{64}$' and us.senha_hash = senha);   -- senha antiga sem hash (o app aceita)
  end if;

  if not ok then
    insert into public.painel_sac_falhas (usuario_id) values (us.id);
    return json_build_object('erro', 'LOGIN_INVALIDO');
  end if;

  delete from public.painel_sac_falhas where usuario_id = us.id;
  delete from public.painel_sac_sessoes where expira_em < now();
  token := encode(gen_random_bytes(24), 'hex');
  insert into public.painel_sac_sessoes (token_hash, usuario_id, nome, expira_em)
  values (encode(digest(token, 'sha256'), 'hex'), us.id, us.nome, now() + interval '12 hours');
  return json_build_object('token', token, 'nome', us.nome);
end $$;

create or replace function public.painel_sac_sessao(p_token text) returns json
language sql security definer set search_path = public, extensions as $$
  select json_build_object('usuario_id', s.usuario_id, 'nome', s.nome)
    from public.painel_sac_sessoes s
    join public.usuarios u on u.id = s.usuario_id and coalesce(u.ativo, true)
   where s.token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex')
     and s.expira_em > now()
$$;

create or replace function public.painel_sac_sair(p_token text) returns void
language sql security definer set search_path = public, extensions as $$
  delete from public.painel_sac_sessoes where token_hash = encode(digest(coalesce(p_token, ''), 'sha256'), 'hex')
$$;

revoke all on function public.painel_sac_entrar(text, text), public.painel_sac_sessao(text),
  public.painel_sac_sair(text) from public, anon, authenticated;
grant execute on function public.painel_sac_entrar(text, text), public.painel_sac_sessao(text),
  public.painel_sac_sair(text) to service_role;

-- A senha fixa antiga deixa de valer
delete from public.bot_config where chave = 'painel_sac_senha_sha256';

-- ROLLBACK:
-- drop function if exists public.painel_sac_entrar(text, text), public.painel_sac_sessao(text), public.painel_sac_sair(text);
-- drop table if exists public.painel_sac_sessoes, public.painel_sac_falhas;
