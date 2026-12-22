-- Pedido repetido para o mesmo paciente em menos de 5 dias (colchao casca de
-- ovo, canulas): a tela avisa e exige motivo. Pedido da Rafa (coord.) 22/12.
-- Busca em TODOS os setores (o pedido pode ter sido lancado em outro posto),
-- por isso SECURITY DEFINER; devolve so o necessario para o aviso.
create or replace function public.fn_nome_paciente_norm(p text)
returns text language sql immutable as $$
  select btrim(regexp_replace(
    translate(lower(coalesce(p, '')),
      'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'),
    '[^a-z0-9]+', ' ', 'g'))
$$;

create or replace function public.pedido_paciente_recente(p_item_id uuid, p_paciente text, p_dias integer default 5)
returns table(request_number bigint, criado_em timestamptz, setor text, leito text, solicitante text, status text)
language plpgsql stable security definer set search_path to 'public', 'pg_temp'
as $$
declare
  v_nome text := public.fn_nome_paciente_norm(p_paciente);
begin
  if auth.uid() is null then raise exception 'Usuario nao autenticado.'; end if;
  if length(v_nome) < 3 then return; end if;
  return query
  select r.request_number::bigint, r.created_at, d.name, 
         nullif(btrim(substring(l.linha from 'Leito: ([^|]*)')), ''),
         u.full_name, r.status
    from public.requests r
    join lateral (
      select x as linha from regexp_split_to_table(coalesce(r.notes, ''), E'\n') x
       where x like '[Dados do Paciente]%'
    ) l on true
    left join public.departments d on d.id = r.department_id
    left join public.users u on u.id = r.requester_id
   where r.created_at >= now() - make_interval(days => greatest(coalesce(p_dias, 5), 1))
     and coalesce(r.status, '') not in ('cancelled', 'rejected', 'draft')
     and exists (select 1 from public.request_items ri
                  where ri.request_id = r.id
                    and (ri.warehouse_item_id = p_item_id or ri.pharmacy_item_id = p_item_id))
     and (
       public.fn_nome_paciente_norm(substring(l.linha from 'Nome: ([^|]*)')) = v_nome
       or public.fn_nome_paciente_norm(substring(l.linha from 'Nome: ([^|]*)')) like v_nome || ' %'
       or v_nome like public.fn_nome_paciente_norm(substring(l.linha from 'Nome: ([^|]*)')) || ' %'
     )
   order by r.created_at desc
   limit 5;
end $$;

revoke all on function public.pedido_paciente_recente(uuid, text, integer) from public, anon;
grant execute on function public.pedido_paciente_recente(uuid, text, integer) to authenticated;
