-- Registrar devolução de empréstimo da farmácia (22/12/2026).
--
-- Rebeca (farmácia) perguntou como registrar que o Hospital 2 de Julho devolveu
-- as 50 Cefepima do empréstimo nº 62. Antes eram dois passos soltos: Nova
-- Entrada (Pagamento de empréstimo) e depois Encerrar. Agora um só: informa
-- lote/validade/quantidade do que voltou, entra na CAF pelo mesmo caminho da
-- Nova Entrada (registrar_entrada_farmacia, tipo "Pagamento de empréstimo") e o
-- registro fica Encerrado. A rodada da entrada fica em loans.devolucao_rodada
-- (separada de entrada_rodada da permuta, que a edição refaz). Excluir o
-- registro anula essa entrada também.

alter table public.loans add column if not exists devolucao_rodada uuid;
alter table public.loans add column if not exists devolvido_em timestamptz;
alter table public.loans add column if not exists devolvido_por uuid;

create or replace function public.emprestimo_farmacia_devolucao(p_loan_id uuid, p_itens jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_uid uuid := auth.uid();
  v_loan public.loans%rowtype;
  v_grupo uuid := gen_random_uuid();
  v_entrada jsonb;
  v_itens jsonb := '[]'::jsonb;
  it jsonb;
  v_nome text;
  v_n integer := 0;
begin
  if v_uid is null then raise exception 'Usuario nao autenticado.'; end if;
  if not public.fn_farmacia_opera_entradas() then
    raise exception 'Sem permissao para registrar entrada na farmácia.';
  end if;

  select * into v_loan from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Registro não encontrado.'; end if;
  if coalesce(v_loan.modulo, '') <> 'farmacia' then
    raise exception 'Só registros da farmácia.';
  end if;
  if v_loan.categoria <> 'emprestimo' then
    raise exception 'Devolução é só para empréstimo (permuta já entra pelos itens recebidos).';
  end if;
  if v_loan.status <> 'pending' then
    raise exception 'O nº % não está pendente.', v_loan.loan_number;
  end if;
  if v_loan.devolucao_rodada is not null then
    raise exception 'A devolução do nº % já foi registrada.', v_loan.loan_number;
  end if;
  if p_itens is null or jsonb_typeof(p_itens) <> 'array' or jsonb_array_length(p_itens) = 0 then
    raise exception 'Informe o que voltou.';
  end if;

  for it in select value from jsonb_array_elements(p_itens) loop
    v_n := v_n + 1;
    if nullif(it->>'item_id', '') is null then
      raise exception 'Linha %: escolha o medicamento.', v_n;
    end if;
    select name into v_nome from public.pharmacy_items where id = (it->>'item_id')::uuid;
    if v_nome is null then
      raise exception 'Linha %: não é medicamento da farmácia.', v_n;
    end if;
    if coalesce((it->>'quantity')::integer, 0) <= 0 then
      raise exception '"%": quantidade inválida.', v_nome;
    end if;
    if nullif(btrim(coalesce(it->>'batch_number', '')), '') is null then
      raise exception '"%": informe o lote.', v_nome;
    end if;
    if nullif(it->>'expiry_date', '') is null then
      raise exception '"%": informe a validade.', v_nome;
    end if;
    v_itens := v_itens || jsonb_build_array(jsonb_build_object(
      'item_id', it->>'item_id', 'quantity', (it->>'quantity')::integer,
      'unit_price', coalesce(nullif(it->>'unit_price', '')::numeric, 0),
      'batch_number', btrim(it->>'batch_number'), 'expiry_date', it->>'expiry_date'));
  end loop;

  v_entrada := public.registrar_entrada_farmacia(
    null, current_date, null, null, v_loan.destino, v_itens,
    'Pagamento de empréstimo', 'CAF', current_date,
    'Devolução do empréstimo nº ' || v_loan.loan_number || ' (' || v_loan.destino || ')',
    v_grupo, true, false);

  update public.loans
     set status = 'closed', devolucao_rodada = v_grupo, devolvido_em = now(), devolvido_por = v_uid
   where id = p_loan_id;

  insert into public.audit_logs (table_name, record_id, user_id, action, entity_type, entity_id, old_data, new_data)
  values ('loans', p_loan_id, v_uid, 'DEVOLUCAO_EMPRESTIMO', 'pharmacy', p_loan_id,
          jsonb_build_object('status', v_loan.status),
          jsonb_build_object('status', 'closed', 'devolucao_rodada', v_grupo, 'itens', v_itens));

  return jsonb_build_object('loan_number', v_loan.loan_number, 'itens', jsonb_array_length(v_itens));
end $$;

revoke all on function public.emprestimo_farmacia_devolucao(uuid, jsonb) from public, anon;
grant execute on function public.emprestimo_farmacia_devolucao(uuid, jsonb) to authenticated;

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

  -- Devolução registrada (empréstimo pago de volta): a entrada na CAF sai também.
  if v_loan.devolucao_rodada is not null then
    v_ids := null;
    select array_agg(id) into v_ids
      from public.stock_entries
     where entry_group_id = v_loan.devolucao_rodada and anulada_em is null;
    if v_ids is not null then
      perform public.farmacia_anular_entrada(v_ids, 'Exclusão do registro nº ' || v_loan.loan_number || ' (devolução): ' || btrim(p_motivo));
      v_anuladas := v_anuladas + array_length(v_ids, 1);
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

revoke all on function public.emprestimo_farmacia_excluir(uuid, text) from public, anon;
grant execute on function public.emprestimo_farmacia_excluir(uuid, text) to authenticated;
