-- Emprestimo/doacao/permuta/troca da FARMACIA: o documento gerado ja da baixa
-- do que sai (antes so gerava o termo; a CAF ficava com saldo a mais).
-- Pedido da Rebeca/Cris (CAF) 17/12/2026, liberado pelo Adonias 18/12.

alter table public.loan_items add column if not exists baixas jsonb;
comment on column public.loan_items.baixas is
  'Farmacia, itens enviados: [{movimento_id, lote_id, quantidade}] das SAIDA_AVULSA geradas pelo documento. null = sem baixa.';

-- Da baixa dos itens enviados ainda sem baixa. Devolve quantos itens baixou.
create or replace function public.fn_emprestimo_farmacia_baixar(p_loan_id uuid, p_uid uuid, p_estoque text default 'CAF')
returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
declare
  v_loan public.loans%rowtype;
  v_loc uuid;
  it record;
  v_lot uuid;
  r record;
  v_mov uuid;
  v_b jsonb;
  v_n integer := 0;
begin
  select * into v_loan from public.loans where id = p_loan_id;
  if not found then raise exception 'Registro não encontrado.'; end if;
  if coalesce(v_loan.modulo, '') <> 'farmacia' then return 0; end if;
  if v_loan.categoria not in ('emprestimo', 'doacao', 'permuta', 'troca_validade') then return 0; end if;
  select id into v_loc from public.stock_locations where code = coalesce(p_estoque, 'CAF');
  if v_loc is null then raise exception 'Estoque % não encontrado.', p_estoque; end if;

  for it in
    select li.*, pi.name as pname
      from public.loan_items li
      left join public.pharmacy_items pi on pi.id = li.item_id
     where li.loan_id = p_loan_id and li.direcao = 'enviando' and li.baixas is null
     order by li.item_nome
  loop
    if it.item_id is null or it.pname is null then
      raise exception 'Item enviado "%": escolha o medicamento na lista (precisa ser do cadastro para sair do estoque).', it.item_nome;
    end if;
    perform public.fn_saidas_conferir_saldo(it.item_id, 'pharmacy', v_loc, it.quantity::integer);

    v_lot := null;
    if nullif(btrim(coalesce(it.batch_number, '')), '') is not null then
      select e.id into v_lot from public.expiry_tracking e
       where e.item_id = it.item_id and e.location_id = v_loc
         and upper(btrim(coalesce(e.batch_number, ''))) = upper(btrim(it.batch_number))
       order by (coalesce(e.current_quantity, 0) >= it.quantity) desc,
                (e.expiry_date is not distinct from it.expiry_date) desc,
                e.current_quantity desc nulls last
       limit 1;
      if v_lot is null then
        raise exception 'Item "%": o lote % não existe no estoque %.', it.item_nome, it.batch_number, coalesce(p_estoque, 'CAF');
      end if;
    end if;

    v_b := '[]'::jsonb;
    for r in select * from public.fn_saidas_consumir_lotes(it.item_id, v_loc, it.quantity::integer, v_lot, true,
                 case when v_loan.categoria = 'troca_validade' then 'troca por validade, registro nº ' || v_loan.loan_number end)
    loop
      insert into public.stock_movements(item_id, item_type, movement_type, direction, quantity, source_location_id,
        reason, reason_detail, destino_tipo, destino_nome, expiry_tracking_id, performed_by, notes, unit_cost)
      values (it.item_id, 'pharmacy', 'SAIDA_AVULSA', 'out', r.quantidade, v_loc,
        v_loan.categoria, 'Registro nº ' || v_loan.loan_number, 'unidade_externa', v_loan.destino,
        r.lote_id, p_uid, null, it.valor_unit)
      returning id into v_mov;
      v_b := v_b || jsonb_build_object('movimento_id', v_mov, 'lote_id', r.lote_id, 'quantidade', r.quantidade);
    end loop;
    update public.loan_items set baixas = v_b where id = it.id;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- Devolve ao estoque o que o documento baixou (edicao/exclusao).
create or replace function public.fn_emprestimo_farmacia_estornar(p_loan_id uuid, p_uid uuid, p_motivo text)
returns integer
language plpgsql security definer set search_path to 'public', 'pg_temp'
as $$
declare
  it record;
  b jsonb;
  m record;
  v_n integer := 0;
begin
  for it in select * from public.loan_items
             where loan_id = p_loan_id and direcao = 'enviando' and baixas is not null for update
  loop
    for b in select value from jsonb_array_elements(it.baixas) loop
      select * into m from public.stock_movements where id = (b->>'movimento_id')::uuid for update;
      if found and not exists (select 1 from public.stock_movements x
                                where x.linked_movement_id = m.id and x.movement_type = 'DEVOLUCAO_INT') then
        insert into public.stock_movements(item_id, item_type, movement_type, direction, quantity,
          target_location_id, reason, reason_detail, expiry_tracking_id, linked_movement_id, performed_by, notes)
        values (m.item_id, 'pharmacy', 'DEVOLUCAO_INT', 'in', m.quantity, m.source_location_id, null,
          'Estorno de saida avulsa', m.expiry_tracking_id, m.id, p_uid, left(p_motivo, 500));
        if m.expiry_tracking_id is not null then
          update public.expiry_tracking set current_quantity = current_quantity + m.quantity where id = m.expiry_tracking_id;
        end if;
        v_n := v_n + 1;
      end if;
    end loop;
    update public.loan_items set baixas = null where id = it.id;
  end loop;
  return v_n;
end $$;

revoke all on function public.fn_emprestimo_farmacia_baixar(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.fn_emprestimo_farmacia_estornar(uuid, uuid, text) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.emprestimo_farmacia_salvar(p_loan_id uuid, p_dados jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  v_estoque text := upper(coalesce(nullif(btrim(coalesce(p_dados->>'estoque', '')), ''), 'CAF'));
  v_baixas integer := 0;
begin
  if v_uid is null then raise exception 'Usuario nao autenticado.'; end if;
  if not public.fn_farmacia_opera_entradas() then
    raise exception 'Sem permissao para registrar empréstimo/doação da farmácia.';
  end if;
  if v_dest is null then raise exception 'Destino / fornecedor obrigatório.'; end if;
  if v_estoque not in ('CAF', 'SAT_1', 'SAT_2', 'SAT_T') then
    raise exception 'Estoque de saída inválido: %.', v_estoque;
  end if;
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
    -- o que tinha saido do estoque volta antes de regravar os itens enviados
    perform public.fn_emprestimo_farmacia_estornar(v_id, v_uid, 'Edição do registro nº ' || v_num);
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

  -- Baixa automatica do que sai (Rebeca/Cris 17/12): gerou o documento, saiu do estoque.
  v_baixas := public.fn_emprestimo_farmacia_baixar(v_id, v_uid, v_estoque);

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

  return jsonb_build_object('id', v_id, 'loan_number', v_num, 'baixas', v_baixas,
                            'entrada_caf', v_rec_depois is distinct from v_rec_antes and jsonb_array_length(v_rec_depois) > 0);
end $function$;

CREATE OR REPLACE FUNCTION public.emprestimo_farmacia_excluir(p_loan_id uuid, p_motivo text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_loan public.loans%rowtype;
  v_itens jsonb;
  v_ids uuid[];
  v_anuladas integer := 0;
begin
  if v_uid is null then raise exception 'Usuario nao autenticado.'; end if;
  select role into v_role from public.users where id = v_uid and coalesce(is_active, true);
  if coalesce(v_role, '') not in ('administrador', 'admin', 'gestor', 'manager') then
    raise exception 'Só gestor ou administrador pode excluir.';
  end if;
  if p_motivo is null or length(btrim(p_motivo)) < 3 then
    raise exception 'Informe o motivo da exclusão (mínimo 3 caracteres).';
  end if;

  select * into v_loan from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Registro não encontrado.'; end if;
  if coalesce(v_loan.modulo, '') <> 'farmacia' then
    raise exception 'Só registros da farmácia podem ser excluídos aqui (no almoxarifado use Estornar).';
  end if;

  -- O que entrou na CAF pela permuta sai de novo (recusa se parte já foi usada).
  if v_loan.entrada_rodada is not null then
    select array_agg(id) into v_ids
      from public.stock_entries
     where entry_group_id = v_loan.entrada_rodada and anulada_em is null;
    if v_ids is not null then
      perform public.farmacia_anular_entrada(v_ids, 'Exclusão do registro nº ' || v_loan.loan_number || ': ' || btrim(p_motivo));
      v_anuladas := array_length(v_ids, 1);
    end if;
  end if;

  -- o que saiu do estoque pelo documento volta
  perform public.fn_emprestimo_farmacia_estornar(p_loan_id, v_uid, 'Exclusão do registro nº ' || v_loan.loan_number || ': ' || btrim(p_motivo));

  select coalesce(jsonb_agg(to_jsonb(li)), '[]'::jsonb) into v_itens from public.loan_items li where li.loan_id = p_loan_id;
  insert into public.audit_logs (table_name, record_id, user_id, action, entity_type, entity_id, old_data, new_data)
  values ('loans', p_loan_id, v_uid, 'EXCLUIR_EMPRESTIMO', 'pharmacy', p_loan_id,
          to_jsonb(v_loan) || jsonb_build_object('loan_items', v_itens),
          jsonb_build_object('motivo', btrim(p_motivo), 'entradas_anuladas', v_anuladas));

  delete from public.loan_items where loan_id = p_loan_id;
  delete from public.loans where id = p_loan_id;
  return jsonb_build_object('excluido', v_loan.loan_number, 'entradas_anuladas', v_anuladas);
end $function$;
