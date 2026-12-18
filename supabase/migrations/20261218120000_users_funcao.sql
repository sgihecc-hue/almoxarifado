-- Funcao/cargo do usuario (lista de colaboradores do RH, 16/09/2026), mostrada
-- junto do nome do solicitante nos pedidos (pedido da Rafa 17/12).
alter table public.users add column if not exists funcao text;
