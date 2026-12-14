-- Tour guiado (Driver.js): quais guias cada usuario ja viu.
-- Fica no banco (nao no localStorage) pra nao voltar quando a enfermeira
-- troca de computador. Nomes de tour sao lista fechada.

alter table public.users add column if not exists tours_vistos jsonb not null default '{}'::jsonb;

create or replace function public.tour_status()
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select jsonb_build_object(
    'enfermagem', public.fn_eh_enfermagem(auth.uid()),
    'vistos', coalesce((select u.tours_vistos from public.users u where u.id = auth.uid()), '{}'::jsonb)
  )
$$;

create or replace function public.marcar_tour_visto(p_tour text)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if auth.uid() is null then
    raise exception 'Não autenticado';
  end if;
  if p_tour not in ('pedido_tipo', 'pedido_detalhes', 'pedido_itens', 'pedido_revisao') then
    raise exception 'Tour desconhecido: %', p_tour;
  end if;
  update public.users
     set tours_vistos = coalesce(tours_vistos, '{}'::jsonb) || jsonb_build_object(p_tour, now())
   where id = auth.uid();
end;
$$;

grant execute on function public.tour_status() to authenticated;
grant execute on function public.marcar_tour_visto(text) to authenticated;
