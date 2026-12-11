-- Consignação na farmácia (pedido de 11/12/2026): os itens consignados entram na CAF, mas o
-- LOTE fica marcado como consignado e os relatórios de estoque mostram isso.
--
-- expiry_tracking.consignado: marcado por gatilho em toda entrada com tipo de aquisição
-- "Consignado"/"Consignação" (pela tela Empréstimos/Doações ou pela Nova Entrada).
-- Na tela Empréstimos/Doações a consignação só tem itens RECEBIDOS (o fornecedor manda, nada
-- sai), e o banco recusa se já existir na CAF um lote próprio do hospital com o mesmo número:
-- misturaria estoque próprio e consignado no mesmo lote.

alter table public.expiry_tracking add column if not exists consignado boolean not null default false;

create or replace function public.fn_entrada_marca_consignado()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if NEW.expiry_tracking_id is not null and coalesce(NEW.acquisition_type, '') ~* '^consign' then
    update public.expiry_tracking set consignado = true where id = NEW.expiry_tracking_id and not consignado;
  end if;
  return NEW;
end $$;

drop trigger if exists trg_entrada_marca_consignado on public.stock_entries;
create trigger trg_entrada_marca_consignado
  after insert on public.stock_entries
  for each row execute function public.fn_entrada_marca_consignado();

create or replace function public.emprestimo_farmacia_salvar(p_loan_id uuid, p_dados jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid := p_loan_id;
  v_num integer;
  v_cat text := p_dados->>'categoria';
  v_dest text := nullif(btrim(coalesce(p_dados->>'destino', '')), '');
  v_obs text := nullif(btrim(coalesce(p_dados->>'observacao', '')), '');
  v_contra text := nullif(btrim(coalesce(p_dados->>'contrapartida', '')), '');
  v_env jsonb;
  v_rec jsonb;
  v_old public.loans%rowtype;
  v_rec_antes jsonb := '[]'::jsonb;
  v_rec_depois jsonb;
  v_ids uuid[];
  v_grupo uuid;
  v_caf uuid;
  v_tipo text;
  v_rotulo text;
  it jsonb;
  v_n integer := 0;
begin
  if v_uid is null then raise exception 'Usuario nao autenticado.'; end if;
  if not public.fn_farmacia_opera_entradas() then
    raise exception 'Sem permissao para registrar empréstimo/doação da farmácia.';
  end if;
  if v_dest is null then raise exception 'Destino / fornecedor obrigatório.'; end if;
  if v_cat is null or v_cat not in ('emprestimo', 'doacao', 'permuta', 'troca_validade', 'consignacao') then
    raise exception 'Categoria inválida.';
  end if;

  -- Consignação: só o que chega. Permuta: o que sai e o que chega. Demais: só o que sai.
  v_env := case when v_cat = 'consignacao' then '[]'::jsonb else coalesce(p_dados->'itens', '[]'::jsonb) end;
  v_rec := case when v_cat in ('permuta', 'consignacao') then coalesce(p_dados->'recebidos', '[]'::jsonb) else '[]'::jsonb end;
  v_tipo := case v_cat when 'consignacao' then 'Consignado' else 'Permuta' end;
  v_rotulo := case v_cat when 'consignacao' then 'Consignação' else 'Permuta' end;

  if v_cat <> 'consignacao' and (jsonb_typeof(v_env) <> 'array' or jsonb_array_length(v_env) = 0) then
    raise exception 'Adicione pelo menos um item enviado.';
  end if;
  if v_cat = 'consignacao' and jsonb_array_length(v_rec) = 0 then
    raise exception 'Consignação: adicione os itens recebidos.';
  end if;

  for it in select value from jsonb_array_elements(v_env) loop
    v_n := v_n + 1;
    if nullif(btrim(coalesce(it->>'item_nome', '')), '') is null then
      raise exception 'Item enviado %: nome obrigatório.', v_n;
    end if;
    if coalesce((it->>'quantity')::integer, 0) <= 0 then
      raise exception 'Item enviado "%": quantidade inválida.', it->>'item_nome';
    end if;
  end loop;
  for it in select value from jsonb_array_elements(v_rec) loop
    if nullif(it->>'item_id', '') is null then
      raise exception 'Item recebido "%": escolha o medicamento na lista (precisa ser do cadastro para entrar na CAF).', coalesce(it->>'item_nome', '');
    end if;
    if not exists (select 1 from public.pharmacy_items where id = (it->>'item_id')::uuid) then
      raise exception 'Item recebido "%" não é medicamento da farmácia.', coalesce(it->>'item_nome', '');
    end if;
    if coalesce((it->>'quantity')::integer, 0) <= 0 then
      raise exception 'Item recebido "%": quantidade inválida.', it->>'item_nome';
    end if;
    if nullif(btrim(coalesce(it->>'batch_number', '')), '') is null then
      raise exception 'Item recebido "%": informe o lote.', it->>'item_nome';
    end if;
    if nullif(it->>'expiry_date', '') is null then
      raise exception 'Item recebido "%": informe a validade.', it->>'item_nome';
    end if;
  end loop;

  if v_id is null then
    insert into public.loans (destino, categoria, status, observacao, contrapartida, created_by, modulo)
    values (v_dest, v_cat, case when v_cat = 'doacao' then 'closed' else 'pending' end, v_obs,
            case when v_cat = 'troca_validade' then v_contra else null end, v_uid, 'farmacia')
    returning id, loan_number into v_id, v_num;
  else
    select * into v_old from public.loans where id = v_id for update;
    if not found then raise exception 'Registro não encontrado.'; end if;
    if coalesce(v_old.modulo, '') <> 'farmacia' then
      raise exception 'Só registros da farmácia podem ser editados aqui.';
    end if;
    if v_old.status = 'cancelled' then raise exception 'Registro cancelado não pode ser editado.'; end if;
    v_num := v_old.loan_number;
    v_rec_antes := public.fn_emprestimo_recebidos(v_id);
    -- trocar a categoria entre permuta e consignação muda a natureza da entrada: refaz
    if v_old.categoria is distinct from v_cat then v_rec_antes := '["categoria alterada"]'::jsonb; end if;

    update public.loans
       set destino = v_dest,
           categoria = v_cat,
           observacao = v_obs,
           contrapartida = case when v_cat = 'troca_validade' then v_contra else null end,
           status = case
                      when v_cat = 'doacao' then 'closed'
                      when v_old.categoria = 'doacao' then 'pending'
                      else v_old.status
                    end,
           updated_at = now(),
           updated_by = v_uid
     where id = v_id;
    delete from public.loan_items where loan_id = v_id;
  end if;

  insert into public.loan_items (loan_id, direcao, item_id, item_nome, batch_number, expiry_date, quantity, valor_unit, valor_total)
  select v_id, 'enviando',
         nullif(x->>'item_id', '')::uuid,
         btrim(x->>'item_nome'),
         nullif(btrim(coalesce(x->>'batch_number', '')), ''),
         nullif(x->>'expiry_date', '')::date,
         (x->>'quantity')::integer,
         case when v_cat = 'troca_validade' then null else nullif(x->>'valor_unit', '')::numeric end,
         case when v_cat = 'troca_validade' then null else nullif(x->>'valor_total', '')::numeric end
    from jsonb_array_elements(v_env) x;

  insert into public.loan_items (loan_id, direcao, item_id, item_nome, batch_number, expiry_date, quantity, valor_unit, valor_total)
  select v_id, 'recebendo',
         (x->>'item_id')::uuid,
         btrim(coalesce(nullif(x->>'item_nome', ''), (select name from public.pharmacy_items where id = (x->>'item_id')::uuid))),
         btrim(x->>'batch_number'),
         (x->>'expiry_date')::date,
         (x->>'quantity')::integer,
         nullif(x->>'valor_unit', '')::numeric,
         nullif(x->>'valor_total', '')::numeric
    from jsonb_array_elements(v_rec) x;

  v_rec_depois := public.fn_emprestimo_recebidos(v_id);
  if v_rec_depois is distinct from v_rec_antes then
    if v_old.entrada_rodada is not null then
      select array_agg(id) into v_ids
        from public.stock_entries
       where entry_group_id = v_old.entrada_rodada and anulada_em is null;
      if v_ids is not null then
        perform public.farmacia_anular_entrada(v_ids, 'Edição do registro nº ' || v_num || ' (itens recebidos alterados)');
      end if;
    end if;

    -- Consignado não se mistura com lote próprio do hospital na CAF.
    if v_cat = 'consignacao' then
      select id into v_caf from public.stock_locations where code = 'CAF';
      for it in select value from jsonb_array_elements(v_rec) loop
        if exists (select 1 from public.expiry_tracking et
                    where et.item_id = (it->>'item_id')::uuid and et.location_id = v_caf
                      and public.fn_lote_normalizado(et.batch_number) = public.fn_lote_normalizado(it->>'batch_number')
                      and not et.consignado and coalesce(et.current_quantity, 0) > 0) then
          raise exception 'Já existe na CAF um lote % próprio do hospital de "%". Consignado não pode entrar no mesmo lote: confira o número do lote.',
            it->>'batch_number', it->>'item_nome';
        end if;
      end loop;
    end if;

    v_grupo := null;
    if jsonb_array_length(v_rec_depois) > 0 then
      v_grupo := gen_random_uuid();
      perform public.registrar_entrada_farmacia(
        null, current_date, null, null, v_dest,
        (select jsonb_agg(jsonb_build_object(
                  'item_id', li.item_id, 'quantity', li.quantity,
                  'unit_price', coalesce(li.valor_unit, 0),
                  'batch_number', li.batch_number, 'expiry_date', li.expiry_date))
           from public.loan_items li where li.loan_id = v_id and li.direcao = 'recebendo'),
        v_tipo, 'CAF', current_date, v_rotulo || ' nº ' || v_num || ' com ' || v_dest,
        v_grupo, true, false);
    end if;
    update public.loans set entrada_rodada = v_grupo where id = v_id;
  end if;

  return jsonb_build_object('id', v_id, 'loan_number', v_num,
                            'entrada_caf', v_rec_depois is distinct from v_rec_antes and jsonb_array_length(v_rec_depois) > 0);
end $$;

revoke all on function public.emprestimo_farmacia_salvar(uuid, jsonb) from public, anon;
grant execute on function public.emprestimo_farmacia_salvar(uuid, jsonb) to authenticated;
