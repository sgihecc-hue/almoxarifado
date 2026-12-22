-- Pacientes internados vindos da Regulacao (API pacientes-internados, ultima
-- passagem de plantao do NIR). Cada paciente tem o REGISTRO (= prontuario da
-- farmacia) como identificador: pedido de colchao/canula e trava de 5 dias
-- conferem por ele, sem depender de nome digitado nem de leito (giro de leito).
-- Sync a cada 15 min pelo pg_cron + pg_net; a chave fica no Vault (servidor).

create extension if not exists pg_cron;

create table if not exists public.pacientes_internados_regulacao (
  registro       text primary key,
  nome           text not null,
  nome_norm      text not null,
  andar          text not null,
  posto          text,
  enfermaria     text,
  leito          text,
  leito_label    text,
  isolamento     boolean not null default false,
  ativo          boolean not null default true,
  passagem_data  date,
  passagem_tipo  text,
  visto_em       timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);
create index if not exists idx_pir_nome_norm on public.pacientes_internados_regulacao (nome_norm);
alter table public.pacientes_internados_regulacao enable row level security;
drop policy if exists pir_select on public.pacientes_internados_regulacao;
create policy pir_select on public.pacientes_internados_regulacao for select to authenticated using (true);
revoke all on public.pacientes_internados_regulacao from anon;
grant select on public.pacientes_internados_regulacao to authenticated;

create table if not exists public.regulacao_sync (
  id           bigserial primary key,
  pedido_id    bigint,
  pedido_em    timestamptz not null default now(),
  processado_em timestamptz,
  status_http  integer,
  pacientes    integer,
  erro         text
);
alter table public.regulacao_sync enable row level security;
revoke all on public.regulacao_sync from anon, authenticated;

-- Processa a resposta mais recente ja recebida e dispara uma nova chamada.
create or replace function public.fn_regulacao_sync()
returns jsonb
language plpgsql security definer set search_path to 'public', 'net', 'pg_temp'
as $$
declare
  s record;
  r record;
  v_body jsonb;
  v_n integer := 0;
  v_key text;
  v_anon text;
  v_novo bigint;
begin
  -- 1) resposta pendente
  for s in select * from public.regulacao_sync where processado_em is null and pedido_id is not null order by id loop
    select * into r from net._http_response where id = s.pedido_id;
    if not found then
      if s.pedido_em < now() - interval '10 minutes' then
        update public.regulacao_sync set processado_em = now(), erro = 'sem resposta' where id = s.id;
      end if;
      continue;
    end if;
    if r.status_code is distinct from 200 then
      update public.regulacao_sync set processado_em = now(), status_http = r.status_code,
        erro = left(coalesce(r.error_msg, r.content::text, ''), 300) where id = s.id;
      continue;
    end if;
    begin
      v_body := r.content::jsonb;
    exception when others then
      update public.regulacao_sync set processado_em = now(), status_http = 200, erro = 'json invalido' where id = s.id;
      continue;
    end;
    if jsonb_typeof(v_body->'pacientes') <> 'array' or jsonb_array_length(v_body->'pacientes') = 0 then
      update public.regulacao_sync set processado_em = now(), status_http = 200, pacientes = 0,
        erro = 'lista vazia (mantida a anterior)' where id = s.id;
      continue;
    end if;

    insert into public.pacientes_internados_regulacao as t
      (registro, nome, nome_norm, andar, posto, enfermaria, leito, leito_label, isolamento, ativo,
       passagem_data, passagem_tipo, visto_em, atualizado_em)
    select distinct on (btrim(p->>'registro'))
           btrim(p->>'registro'),
           btrim(p->>'nome'),
           public.fn_nome_paciente_norm(p->>'nome'),
           p->>'andar',
           case p->>'andar' when 'terreo' then 'Posto Térreo' when 'primeiro_andar' then 'Posto 1º Andar'
                            when 'segundo_andar' then 'Posto 2º Andar' end,
           btrim(p->>'enfermaria'),
           btrim(p->>'leito'),
           nullif(ltrim(regexp_replace(coalesce(p->>'enfermaria', ''), '\D', '', 'g'), '0'), '') || upper(btrim(coalesce(p->>'leito', ''))),
           coalesce((p->>'isolamento')::boolean, false),
           true,
           nullif(v_body->>'data_plantao', '')::date,
           v_body->>'tipo_plantao',
           now(), now()
      from jsonb_array_elements(v_body->'pacientes') p
     where nullif(btrim(p->>'registro'), '') is not null
    on conflict (registro) do update set
      nome = excluded.nome, nome_norm = excluded.nome_norm, andar = excluded.andar, posto = excluded.posto,
      enfermaria = excluded.enfermaria, leito = excluded.leito, leito_label = excluded.leito_label,
      isolamento = excluded.isolamento, ativo = true, passagem_data = excluded.passagem_data,
      passagem_tipo = excluded.passagem_tipo, visto_em = now(),
      atualizado_em = case when (t.nome, t.leito_label, t.andar, t.ativo) is distinct from
                                (excluded.nome, excluded.leito_label, excluded.andar, true) then now() else t.atualizado_em end;
    get diagnostics v_n = row_count;

    -- quem saiu da passagem (alta/transferencia) fica inativo, nao some
    update public.pacientes_internados_regulacao
       set ativo = false, atualizado_em = now()
     where ativo and registro not in (
       select btrim(p->>'registro') from jsonb_array_elements(v_body->'pacientes') p
        where nullif(btrim(p->>'registro'), '') is not null);

    update public.regulacao_sync set processado_em = now(), status_http = 200, pacientes = v_n where id = s.id;
  end loop;

  -- 2) nova chamada (resposta chega assincrona; processada na proxima rodada)
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'sgi_regulacao_api_key';
  select decrypted_secret into v_anon from vault.decrypted_secrets where name = 'regulacao_anon_key';
  if v_key is null or v_anon is null then
    insert into public.regulacao_sync (pedido_id, processado_em, erro) values (null, now(), 'chave ausente no vault');
    return jsonb_build_object('erro', 'chave ausente');
  end if;
  select net.http_get(
    url := 'https://supabase.horizontetecnologico.cloud/functions/v1/pacientes-internados',
    headers := jsonb_build_object('x-api-key', v_key, 'Authorization', 'Bearer ' || v_anon, 'apikey', v_anon),
    timeout_milliseconds := 20000
  ) into v_novo;
  insert into public.regulacao_sync (pedido_id) values (v_novo);
  delete from public.regulacao_sync where pedido_em < now() - interval '7 days';
  return jsonb_build_object('processados', v_n, 'pedido', v_novo);
end $$;

revoke all on function public.fn_regulacao_sync() from public, anon, authenticated;

-- a cada 15 minutos (processa a resposta anterior e pede a lista de novo)
select cron.unschedule(jobid) from cron.job where jobname = 'sgi_regulacao_sync';
select cron.schedule('sgi_regulacao_sync', '*/15 * * * *', 'select public.fn_regulacao_sync()');
