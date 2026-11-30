-- Painel TV (detalhe do pedido): saldo do item vinha de pharmacy_items.current_stock,
-- que e o espelho do saldo da CAF (fn_sync_legacy_stock_columns). Pedido atendido
-- por satelite mostrava o saldo da CAF. Mesmo erro do aviso "saida sem saldo"
-- (Andressa 30/11, pedido 50774).
-- A TV roda sem login e item_stocks so e legivel por authenticated, entao o saldo
-- vem por esta funcao: so itens de farmacia DAQUELE pedido, no estoque que atende
-- (mesma regra da atender_solicitacao_farmacia). Nao expoe nada alem do que a TV
-- ja mostrava (um numero de saldo por item).
create or replace function public.tv_saldo_itens_pedido(p_request_id uuid)
returns table(item_id uuid, saldo integer)
language sql stable security definer set search_path = public, pg_temp
as $$
  with r as (
    select coalesce(q.source_location_id,
                    public.fn_local_do_setor(q.destination_department_id),
                    (select id from public.stock_locations where code = 'CAF')) as loc
      from public.requests q where q.id = p_request_id and q.type = 'pharmacy'
  )
  select ri.pharmacy_item_id, coalesce(s.quantity, 0)::integer
    from public.request_items ri
    cross join r
    left join public.item_stocks s on s.item_id = ri.pharmacy_item_id and s.location_id = r.loc
   where ri.request_id = p_request_id and ri.pharmacy_item_id is not null
$$;
grant execute on function public.tv_saldo_itens_pedido(uuid) to anon, authenticated;
