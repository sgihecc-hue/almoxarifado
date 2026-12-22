-- Pedido atendido pela Satelite Terreo contava em dobro (22/12/2026).
--
-- atender_pedido_enfermagem da a baixa por criar_saida_material (stock_movements
-- SAIDA_AVULSA, setor_interno, nota "Pedido de enfermagem n. X", com lote) e
-- tambem conclui o pedido. v_warehouse_consumption e v_inventory_movements
-- somavam as duas coisas: desde 05/11, 300 pedidos / 120.323 unidades em dobro
-- (conferido: os 300 pedidos tem baixa com a mesma quantidade, nenhum sem baixa).
--
-- Fica a baixa (tem lote/validade e o local SAT_T); sai a linha do pedido.
-- A condicao repete fn_is_pedido_enfermagem + origem SAT_T + concluido depois
-- de 04/11 18:00 UTC; o gatilho fn_pedido_enfermagem_so_pela_satelite garante
-- que esses pedidos so concluem por atender_pedido_enfermagem.

do $$
declare
  v_cond constant text :=
    ' AND (NOT ((r.type = ''warehouse''::text)'
    || ' AND (r.source_location_id = ''6f3fdf99-829a-46bb-b354-19a44fa36324''::uuid)'
    || ' AND (r.completed_at >= ''2026-11-04 18:00:00+00''::timestamp with time zone)'
    || ' AND ((EXISTS (SELECT 1 FROM request_kits rk_d WHERE (rk_d.request_id = r.id)))'
    || ' OR (EXISTS (SELECT 1 FROM request_item_patients rip_d WHERE (rip_d.request_id = r.id)))'
    || ' OR ((r.created_at >= ''2026-11-04 18:00:00+00''::timestamp with time zone)'
    || ' AND (NOT (EXISTS (SELECT 1 FROM solicitacao_baixas_almox sba_d WHERE (sba_d.request_id = r.id))))))))';
  v_def text;
  v_de text;
  v_view text;
begin
  foreach v_view in array array['v_warehouse_consumption', 'v_inventory_movements']
  loop
    v_def := pg_get_viewdef(('public.' || v_view)::regclass);
    if v_def like '%rk_d.request_id%' then
      raise notice '% ja corrigida', v_view;
      continue;
    end if;
    v_de := case v_view
      when 'v_warehouse_consumption' then
        'WHERE ((r.type = ''warehouse''::text) AND (r.status = ANY (ARRAY[''delivered''::text, ''completed''::text]))'
      else
        'WHERE (r.status = ANY (ARRAY[''delivered''::text, ''completed''::text]))'
    end;
    if (length(v_def) - length(replace(v_def, v_de, ''))) / length(v_de) <> 1 then
      raise exception '%: esperava 1 ocorrencia do filtro do pedido', v_view;
    end if;
    execute format('create or replace view public.%I as %s', v_view, replace(v_def, v_de, v_de || v_cond));
  end loop;
end $$;
