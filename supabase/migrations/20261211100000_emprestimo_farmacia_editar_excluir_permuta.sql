-- Empréstimos / Doações da FARMÁCIA (tela /estoque/emprestimos), pedido de 11/12/2026:
--   1. editar e excluir um registro;
--   2. na permuta, os itens que CHEGAM têm os mesmos campos dos que saem (medicamento,
--      quantidade, lote, validade, valor) e entram no estoque da CAF.
--
-- Os itens recebidos ficam em loan_items com direcao = 'recebendo'. A entrada na CAF é feita
-- pela registrar_entrada_farmacia (mesmo caminho da Nova Entrada: lote, livro-razão, saldo) e
-- a rodada fica em loans.entrada_rodada. Editar refaz a entrada só se os recebidos mudaram;
-- excluir anula a entrada pela farmacia_anular_entrada, que recusa se parte já saiu da CAF.
-- O almoxarifado segue no fluxo dele (saída direta + estorno) e não usa estas funções.

alter table public.loan_items add column if not exists direcao text not null default 'enviando';
alter table public.loan_items drop constraint if exists loan_items_direcao_check;
alter table public.loan_items add constraint loan_items_direcao_check check (direcao in ('enviando', 'recebendo'));

alter table public.loans add column if not exists entrada_rodada uuid;
alter table public.loans add column if not exists updated_at timestamptz;
alter table public.loans add column if not exists updated_by uuid;

-- Recebidos de um registro num formato comparável (para saber se a edição mexeu neles).
create or replace function public.fn_emprestimo_recebidos(p_loan_id uuid)
returns jsonb
language sql
stable
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'item_id', item_id, 'quantity', quantity,
           'batch_number', public.fn_lote_normalizado(batch_number),
           'expiry_date', expiry_date, 'valor_unit', coalesce(valor_unit, 0))
         order by item_id, public.fn_lote_normalizado(batch_number), quantity, expiry_date), '[]'::jsonb)
    from public.loan_items
   where loan_id = p_loan_id and direcao = 'recebendo'
$$;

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
  v_env jsonb := coalesce(p_dados->'itens', '[]'::jsonb);
  v_rec jsonb;
  v_old public.loans%rowtype;
  v_rec_antes jsonb := '[]'::jsonb;
  v_rec_depois jsonb;
  v_ids uuid[];
  v_grupo uuid;
  v_entrada jsonb;
  it jsonb;
  v_n integer := 0;
begin
  if v_uid is null then raise exception 'Usuario nao autenticado.'; end if;
  if not public.fn_farmacia_opera_entradas() then
    raise exception 'Sem permissao para registrar empréstimo/doação da farmácia.';
  end if;
  if v_dest is null then raise exception 'Destino obrigatório.'; end if;
  if v_cat is null or v_cat not in ('emprestimo', 'doacao', 'permuta', 'troca_validade') then
    raise exception 'Categoria inválida.';
  end if;
  if jsonb_typeof(v_env) <> 'array' or jsonb_array_length(v_env) = 0 then
    raise exception 'Adicione pelo menos um item enviado.';
  end if;
  -- Itens que chegam só existem na permuta.
  v_rec := case when v_cat = 'permuta' then coalesce(p_dados->'recebidos', '[]'::jsonb) else '[]'::jsonb end;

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

  -- Entrada na CAF: só refaz quando o que chega mudou (editar o destino ou a observação
  -- não mexe no estoque).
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

    v_grupo := null;
    if jsonb_array_length(v_rec_depois) > 0 then
      v_grupo := gen_random_uuid();
      v_entrada := public.registrar_entrada_farmacia(
        null, current_date, null, null, v_dest,
        (select jsonb_agg(jsonb_build_object(
                  'item_id', li.item_id, 'quantity', li.quantity,
                  'unit_price', coalesce(li.valor_unit, 0),
                  'batch_number', li.batch_number, 'expiry_date', li.expiry_date))
           from public.loan_items li where li.loan_id = v_id and li.direcao = 'recebendo'),
        'Permuta', 'CAF', current_date, 'Permuta nº ' || v_num || ' com ' || v_dest,
        v_grupo, true, false);
    end if;
    update public.loans set entrada_rodada = v_grupo where id = v_id;
  end if;

  return jsonb_build_object('id', v_id, 'loan_number', v_num,
                            'entrada_caf', v_rec_depois is distinct from v_rec_antes and jsonb_array_length(v_rec_depois) > 0);
end $$;

create or replace function public.emprestimo_farmacia_excluir(p_loan_id uuid, p_motivo text)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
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

  select coalesce(jsonb_agg(to_jsonb(li)), '[]'::jsonb) into v_itens from public.loan_items li where li.loan_id = p_loan_id;
  insert into public.audit_logs (table_name, record_id, user_id, action, entity_type, entity_id, old_data, new_data)
  values ('loans', p_loan_id, v_uid, 'EXCLUIR_EMPRESTIMO', 'pharmacy', p_loan_id,
          to_jsonb(v_loan) || jsonb_build_object('loan_items', v_itens),
          jsonb_build_object('motivo', btrim(p_motivo), 'entradas_anuladas', v_anuladas));

  delete from public.loan_items where loan_id = p_loan_id;
  delete from public.loans where id = p_loan_id;
  return jsonb_build_object('excluido', v_loan.loan_number, 'entradas_anuladas', v_anuladas);
end $$;

revoke all on function public.emprestimo_farmacia_salvar(uuid, jsonb) from public, anon;
revoke all on function public.emprestimo_farmacia_excluir(uuid, text) from public, anon;
grant execute on function public.emprestimo_farmacia_salvar(uuid, jsonb) to authenticated;
grant execute on function public.emprestimo_farmacia_excluir(uuid, text) to authenticated;
