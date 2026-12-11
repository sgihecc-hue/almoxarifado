import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Search, Download, AlertCircle,
  Loader2, ArrowUpDown, Pill, FileSpreadsheet, FileText,
  Plus, Edit, Trash2, PackageMinus, X, Layers, History
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { itemsService } from '@/lib/services/items'
import { stockService } from '@/lib/services/stock'
import { supabase } from '@/lib/supabase'
import type { ItemStockWithLocation } from '@/lib/types/stock'

interface LotRow {
  batch_number: string
  expiry_date: string | null
  current_quantity: number
  // Lote de consignação: está na CAF mas é do fornecedor (11/12/2026).
  consignado?: boolean
}
import { AdvancedFilters } from '@/components/inventory/advanced-filters'
import { EditStockDialog } from '@/components/inventory/edit-stock-dialog'
import { DeleteItemDialog } from '@/components/inventory/delete-item-dialog'
import { EditItemDialog } from '@/components/inventory/edit-item-dialog'
import { buscarTodas, hojeLocal, normalizarBusca } from '@/lib/utils/seguro'
import { useAuth } from '@/contexts/auth'
import { useModule } from '@/contexts/module'
import type { Item, FilterOptions } from '@/lib/services/items'
import { ImportDialog } from '@/components/inventory/import-dialog'
import { AddItemDialog } from '@/components/inventory/add-item-dialog'
import { SAT_T_SOROS } from '@/lib/constants/stock-locations'

interface PharmacyItemsProps {
  locationId?: string
  locationName?: string
  /** Forca o catalogo de farmacia (aba Mat-med e soros da CAF no Satelite Terreo). */
  catalogoFarmacia?: boolean
}

export function PharmacyItems({ locationId, locationName, catalogoFarmacia = false }: PharmacyItemsProps = {}) {
  const { user } = useAuth()
  const { activeStock } = useModule()
  const navigate = useNavigate()
  // Local efetivo para filtrar os lotes: a prop da rota /inventory/stock/:id,
  // OU o estoque ativo do contexto quando a tela é aberta pela rota /inventory
  // (sem prop). Sem esse fallback, a rota sem prop listava os lotes de TODOS os
  // locais — e o dropdown de lote mostrava os lotes/saldos da CAF mesmo o
  // usuário estando num satélite (bug reportado). O activeStock.id é o mesmo
  // uuid de stock_locations usado em expiry_tracking.location_id.
  const effectiveLocationId = locationId ?? activeStock?.id
  // SAT_T é estoque de MATERIAL (warehouse), não medicamento. Quando o estoque
  // ativo é warehouse, a tela lê o catálogo de material e o saldo de material.
  const isWarehouseStock = !catalogoFarmacia && activeStock?.itemType === 'warehouse'
  const catalogItemType: 'pharmacy' | 'warehouse' = isWarehouseStock ? 'warehouse' : 'pharmacy'
  // Barra de rolagem horizontal ESPELHADA no topo da tabela. A tabela tem ~15
  // colunas e nao cabe na tela; com a barra so embaixo, era preciso rolar a
  // lista inteira pra chegar nela. Esta fica presa no topo (sticky) e continua
  // ao alcance com qualquer quantidade de itens. As duas ficam sincronizadas.
  const topScrollRef = useRef<HTMLDivElement>(null)
  const tableScrollRef = useRef<HTMLDivElement>(null)
  // Trava pra o onScroll de uma nao disparar o da outra em laco.
  const sincronizando = useRef(false)
  const [larguraTabela, setLarguraTabela] = useState(0)

  const espelharScroll = (de: HTMLDivElement | null, para: HTMLDivElement | null) => {
    if (!de || !para || sincronizando.current) return
    sincronizando.current = true
    para.scrollLeft = de.scrollLeft
    // libera no proximo frame: sem isso o scroll programatico reentra aqui
    requestAnimationFrame(() => { sincronizando.current = false })
  }

  const [items, setItems] = useState<Item[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [searchTerm, setSearchTerm] = useState('')
  const [sortColumn, setSortColumn] = useState<string | null>(null)
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc')
  const [filters, setFilters] = useState<FilterOptions>({
    categories: [],
    status: []
  })
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [showAddItemDialog, setShowAddItemDialog] = useState(false)
  const [showEditStockDialog, setShowEditStockDialog] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [selectedItem, setSelectedItem] = useState<Item | null>(null)
  // Removidos os checkboxes "Ocultar zerados" e "Ocultar sem lote/validade":
  // vinham marcados por padrão e escondiam itens que o usuário precisava ver.
  // Agora a tela sempre mostra TODOS os itens.
  const [showEditItemDialog, setShowEditItemDialog] = useState(false)
  // Modal de lotes do item
  const [lotModalItem, setLotModalItem] = useState<Item | null>(null)
  // Saldos por local (CAF, SAT_1, SAT_2, SAT_T) carregados em uma chamada.
  // Map<itemId, Map<locationCode, quantity>>
  const [stocksByItem, setStocksByItem] = useState<Map<string, Record<string, number>>>(new Map())
  // Local/prateleira por item x local. Map<itemId, Record<locationCode, shelf>>
  const [shelfByItem, setShelfByItem] = useState<Map<string, Record<string, string>>>(new Map())
  // Lotes ativos por item, ordenados por validade (FEFO).
  const [lotsByItem, setLotsByItem] = useState<Map<string, LotRow[]>>(new Map())
  // Índice do lote selecionado por item (default 0 = FEFO). Quando o usuário
  // troca o lote no dropdown, a coluna Validade atualiza pra refletir esse lote.
  const [selectedLotByItem, setSelectedLotByItem] = useState<Map<string, number>>(new Map())

  const handleEditItem = (item: Item) => {
    setSelectedItem(item)
    setShowEditItemDialog(true)
  }

  const canEdit = user?.role === 'administrador' || user?.role === 'gestor'
  // Operadores da farmácia podem editar o Local/prateleira do item no estoque
  // ativo (atendente e farmacêutico, além de gestor/admin). Igual à RLS de
  // UPDATE de item_stocks.
  const canEditLocal = ['administrador', 'admin', 'gestor', 'atendente', 'pharmacist'].includes(user?.role ?? '')

  // Validade que a coluna mostra: a do lote selecionado (default FEFO). Sem
  // lote no estoque ativo, nao ha validade — ordenar e filtrar usam isto para
  // ficarem coerentes com o que esta na tela.
  const getExpiry = (item: Item): string | null => {
    const lots = lotsByItem.get(item.id) ?? []
    const idx = selectedLotByItem.get(item.id) ?? 0
    return lots[idx]?.expiry_date ?? null
  }

  // Local/prateleira do item NO ESTOQUE ATIVO.
  const getShelf = (item: Item): string => {
    if (!activeStock) return ''
    return shelfByItem.get(item.id)?.[activeStock.code] ?? ''
  }

  // Grava o Local do item no estoque ativo (upsert em item_stocks — mexe só no
  // shelf_location, nunca na quantidade). Atualiza o estado local na hora.
  async function salvarShelf(item: Item, valor: string) {
    if (!activeStock) return
    const novo = valor.trim()
    const atual = getShelf(item)
    if (novo === atual) return
    // Otimista: reflete já na tela.
    setShelfByItem((prev) => {
      const next = new Map(prev)
      const sb = { ...(next.get(item.id) ?? {}) }
      if (novo) sb[activeStock.code] = novo
      else delete sb[activeStock.code]
      next.set(item.id, sb)
      return next
    })
    const { error } = await supabase
      .from('item_stocks')
      .upsert(
        {
          item_id: item.id,
          item_type: 'pharmacy',
          location_id: activeStock.id,
          shelf_location: novo || null,
        },
        { onConflict: 'item_id,item_type,location_id' }
      )
    if (error) console.error('salvarShelf', error)
  }

  // Saldo do item NO ESTOQUE ATIVO (CAF/SAT_1/SAT_2/SAT_T).
  // Cada satelite tem o seu proprio saldo em item_stocks; a coluna
  // "current_stock" da tabela pharmacy_items eh o total global fossilizado
  // no cadastro do item e nao serve pra visao multi-estoque.
  const getLocalQty = (item: Item): number => {
    if (!activeStock) return item.current_stock ?? 0
    const bucket = stocksByItem.get(item.id) ?? {}
    return bucket[activeStock.code] ?? 0
  }

  // Estoque minimo da farmacia (Cris 27/10): consumo medio/dia (dispensado ao
  // paciente nos ultimos 90 dias, liquido de devolucoes) x 45 dias de prazo.
  // Minimo digitado no cadastro (> 0) tem prioridade. So medicamento: o
  // Satelite Terreo (material) segue como era.
  const DIAS_PRAZO_FARMACIA = 45
  const [consumoDiaById, setConsumoDiaById] = useState<Map<string, number>>(new Map())
  const totalHospital = (item: Item): number =>
    Object.values(stocksByItem.get(item.id) ?? {}).reduce((a, b) => a + (Number(b) || 0), 0)
  const minimoDe = (item: Item): number => {
    const cadastro = Number(item.min_stock ?? 0)
    if (cadastro > 0 || catalogItemType !== 'pharmacy') return cadastro
    const cd = consumoDiaById.get(item.id) ?? 0
    return cd > 0 ? Math.ceil(cd * DIAS_PRAZO_FARMACIA) : 0
  }
  // Farmacia: estoque baixo olha o TOTAL do hospital (a compra e para todos);
  // material do satelite segue olhando o saldo do local.
  const baixoNoMinimo = (item: Item): boolean => {
    const m = minimoDe(item)
    if (m <= 0) return false
    return (catalogItemType === 'pharmacy' ? totalHospital(item) : getLocalQty(item)) <= m
  }

  useEffect(() => {
    // Recarrega ao trocar de estoque: os lotes são filtrados por local.
    loadItems()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLocationId])

  async function loadItems() {
    try {
      setLoading(true)
      setError(null)
      // Carrega itens, saldos por local e lotes ativos em paralelo
      const [pharmacyItems, allStocks, allLots] = await Promise.all([
        // Sem filtros aqui de propósito: eles são aplicados no cliente, sobre o
        // saldo do LOCAL (ver filteredItems). Passá-los aqui filtraria pelo
        // estoque global do cadastro e divergiria do que a tela mostra.
        // SAT_T (warehouse) lê o catálogo de material; os demais, medicamento.
        itemsService.getByType(catalogItemType),
        loadAllPharmacyStocks(),
        loadAllLots(),
      ])

      setItems(pharmacyItems)
      setStocksByItem(allStocks)
      setLotsByItem(allLots)
      if (catalogItemType === 'pharmacy') {
        const { data: cons, error: consErr } = await supabase.rpc('farmacia_consumo_diario', { p_dias: 90 })
        if (consErr) console.error('farmacia_consumo_diario:', consErr)
        setConsumoDiaById(new Map(((cons ?? []) as any[]).map((r) => [r.item_id as string, Number(r.consumo_dia)])))
      }
    } catch (error) {
      console.error('Error loading items:', error)
      setError('Erro ao carregar itens. Por favor, tente novamente.')
    } finally {
      setLoading(false)
    }
  }

  // Busca saldo de todos os itens de farmacia em todos os locais e agrupa por item_id.
  async function loadAllPharmacyStocks(): Promise<Map<string, Record<string, number>>> {
    try {
      // Lista os locais ativos uma vez (com cache no service) e depois busca todos
      // os saldos de cada local de uma so vez (paginacao 1k linhas eh suficiente).
      const locations = await stockService.getLocations()
      const result = new Map<string, Record<string, number>>()

      // Faz uma query por local. Sao 5 locais no maximo => 5 round-trips paralelos.
      const perLocation = await Promise.all(
        locations.map(async (loc) => {
          const rows = await stockService.getStocksByLocation(loc.id, catalogItemType)
          return { code: loc.code, rows }
        })
      )

      const shelves = new Map<string, Record<string, string>>()
      for (const { code, rows } of perLocation) {
        for (const r of rows as ItemStockWithLocation[]) {
          const bucket = result.get(r.item_id) ?? {}
          bucket[code] = r.quantity
          result.set(r.item_id, bucket)
          if (r.shelf_location) {
            const sb = shelves.get(r.item_id) ?? {}
            sb[code] = r.shelf_location
            shelves.set(r.item_id, sb)
          }
        }
      }
      setShelfByItem(shelves)
      return result
    } catch (e) {
      // Erro nao vira "saldo 0" em todos os itens: sobe para loadItems.
      console.error('loadAllPharmacyStocks failed:', e)
      throw new Error('Erro ao carregar os saldos por local.')
    }
  }

  // Busca os lotes ativos (saldo > 0) DESTE LOCAL e agrupa por item_id,
  // ordenados por validade (FEFO).
  //
  // FA4: o filtro por location_id é essencial. Sem ele a tela do Satélite
  // mostrava o lote/validade de um lote que está no CAF, mesmo com o item
  // zerado no satélite — dando a impressão de que havia lote ali.
  // Sem locationId (visão geral de farmácia, fora de um estoque específico)
  // continua listando os lotes de todos os locais.
  async function loadAllLots(): Promise<Map<string, LotRow[]>> {
    try {
      const result = new Map<string, LotRow[]>()
      // Material (SAT_T/warehouse) não tem lote/validade — sai sem lotes.
      if (isWarehouseStock) return result
      // Paginado de 1000 em 1000: o .limit(5000) antigo parava em 1000 (teto
      // do PostgREST) e ja sao ~969 lotes com saldo — lote sumiria da tela.
      type LinhaLote = LotRow & { id: string; item_id: string }
      const data = await buscarTodas<LinhaLote>((de, ate) => {
        let query = supabase
          .from('expiry_tracking')
          .select('id, item_id, batch_number, expiry_date, current_quantity, consignado')
          .gt('current_quantity', 0)
        if (effectiveLocationId) query = query.eq('location_id', effectiveLocationId)
        return query
          .order('expiry_date', { ascending: true, nullsFirst: false })
          .order('id')
          .range(de, ate) as unknown as PromiseLike<{ data: LinhaLote[] | null; error: unknown }>
      })
      for (const row of data) {
        const list = result.get(row.item_id) ?? []
        list.push({
          batch_number: row.batch_number,
          expiry_date: row.expiry_date,
          current_quantity: row.current_quantity,
          consignado: !!row.consignado,
        })
        result.set(row.item_id, list)
      }
      return result
    } catch (e) {
      // Erro nao vira "item sem lote": sobe para loadItems mostrar a faixa
      // de erro com "Tentar Novamente".
      console.error('loadAllLots failed:', e)
      throw new Error('Erro ao carregar os lotes do estoque.')
    }
  }

  const handleExport = async () => {
    try {
      // Exporta exatamente as linhas da tela, com o saldo do LOCAL ativo
      // (o current_stock do cadastro e o global, diferente do que aparece).
      await itemsService.exportToExcel(
        filteredItems.map((i) => ({ ...i, current_stock: getLocalQty(i) })),
        `itens_farmacia_${hojeLocal()}`
      )
    } catch (error) {
      console.error('Error exporting items:', error)
      setError('Erro ao exportar itens. Por favor, tente novamente.')
    }
  }

  void setShowEditStockDialog // keep reference

  const handleDelete = (item: Item) => {
    setSelectedItem(item)
    setShowDeleteDialog(true)
  }

  const handleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc')
    } else {
      setSortColumn(column)
      setSortDirection('asc')
    }
  }


  // Consumo médio mensal: o valor INFORMADO no cadastro tem prioridade; sem
  // ele, cai na média do histórico (comportamento anterior).
  // 11/12/2026: a coluna ficava zerada em quase tudo (só 14 de 304 itens têm
  // consumo digitado no cadastro e o histórico está vazio). Agora vale o
  // CALCULADO pelas saídas de prescrição (farmacia_consumo_diario, 90 dias,
  // líquido de devoluções) × 30; sem saída registrada, cai no informado.
  const consumoMensal = (item: Item): number => {
    const calc = consumoDiaById.get(item.id)
    if (calc != null && calc > 0) return calc * 30
    const informado = item.avg_monthly_consumption
    if (informado !== undefined && informado !== null && !Number.isNaN(informado)) {
      return Number(informado)
    }
    const history = Array.isArray(item.consumption_history) ? item.consumption_history : []
    return history.length
      ? history.reduce((acc, curr) => acc + (curr?.quantity || 0), 0) / history.length
      : 0
  }

  // Ponto de suprimento — mesma fórmula do almoxarifado (11/12/2026):
  // consumo/dia × prazo de reposição (do item, ou 30 dias) + estoque mínimo.
  // Fica aqui (e não solto no map) pra o filtro e a tabela nunca divergirem.
  const PRAZO_REPOSICAO_PADRAO = 30
  const pontoDePedido = (item: Item): number => {
    const cd = consumoMensal(item) / 30
    const prazo = item.lead_time_days && item.lead_time_days > 0 ? item.lead_time_days : PRAZO_REPOSICAO_PADRAO
    return Math.ceil(cd * prazo + minimoDe(item))
  }

  // Status do item no LOCAL atual — mesma regra do badge da coluna Status,
  // pra o filtro casar exatamente com o que aparece na tela.
  const statusLocal = (item: Item): 'out' | 'low' | 'critical' | 'normal' => {
    const qty = getLocalQty(item)
    if (qty === 0) return 'out'
    if (baixoNoMinimo(item)) return 'low'
    if (qty <= pontoDePedido(item)) return 'critical' // Ponto de Pedido
    return 'normal'
  }

  // Os filtros são aplicados AQUI (no cliente) e não na consulta ao banco.
  // Motivo: a consulta filtrava por pharmacy_items.current_stock /
  // reorder_status, que são os valores GLOBAIS do cadastro — mas a tela mostra
  // o saldo POR LOCAL (item_stocks). Filtrar no servidor escondia/mostrava
  // itens com base num número diferente do exibido. Além disso, o loadItems só
  // rodava ao trocar de local, então mexer no filtro não refazia a busca — por
  // isso "os filtros não filtravam".
  // Local, Validade e Consumo nao sao campos do item — sao calculados (Local
  // vem de item_stocks, Validade do lote selecionado, Consumo do cadastro ou
  // do historico). Por isso precisam de comparacao propria: o acesso direto
  // a[coluna] devolvia undefined e a lista nao mudava de ordem.
  const sortedItems = [...items].sort((a, b) => {
    if (!sortColumn) return 0
    const dir = sortDirection === 'asc' ? 1 : -1

    if (sortColumn === 'shelf_location') {
      const x = getShelf(a), y = getShelf(b)
      if (!x && !y) return 0
      if (!x) return 1            // sem local vai sempre pro fim
      if (!y) return -1
      return x.localeCompare(y, 'pt-BR') * dir
    }

    if (sortColumn === 'expiry_date') {
      const x = getExpiry(a), y = getExpiry(b)
      if (!x && !y) return 0
      if (!x) return 1            // sem validade vai sempre pro fim
      if (!y) return -1
      return (x < y ? -1 : x > y ? 1 : 0) * dir
    }

    if (sortColumn === 'consumo') {
      return (consumoMensal(a) - consumoMensal(b)) * dir
    }

    if (sortColumn === 'min_stock') {
      return (minimoDe(a) - minimoDe(b)) * dir
    }

    const aValue = a[sortColumn as keyof Item]
    const bValue = b[sortColumn as keyof Item]

    if (typeof aValue === 'string' && typeof bValue === 'string') {
      return aValue.localeCompare(bValue, 'pt-BR') * dir
    }
    if (typeof aValue === 'number' && typeof bValue === 'number') {
      return (aValue - bValue) * dir
    }
    return 0
  })

  // N16: categorias do filtro = as que existem no cadastro carregado (DISTINCT).
  // A lista fixa ('Medicamentos', 'Material Hospitalar') nao casava com o
  // Valor em R$ do estoque ativo (pedido da Andressa, 07/10): saldo do LOCAL x
  // valor unitário (última compra; sem ela, o referencial; sem ele, o preço antigo).
  const valorUnit = (item: Item) => {
    const x = item as any
    return Number(x.last_purchase_price) || Number(x.reference_price) || Number(item.price) || 0
  }
  const valorDe = (lista: Item[]) => {
    let total = 0, comSaldo = 0, semPreco = 0
    for (const i of lista) {
      const q = getLocalQty(i)
      if (q <= 0) continue
      comSaldo++
      const vu = valorUnit(i)
      if (!vu) semPreco++
      total += q * vu
    }
    return { total, comSaldo, semPreco }
  }
  const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  // cadastro real (MEDICAMENTO, MAT/MED...) e o filtro zerava a lista.
  const categoriasReais = [...new Set(items.map((i) => (i.category as string | null) ?? '').filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'pt-BR'))

  const filteredItems = sortedItems
    // Satelite Terreo, aba da CAF: so o mat-med e soros cadastrados nele
    // (Andressa 05/11), nao o catalogo inteiro de medicamento.
    // So mat-med e os soros (mesma regra da lista de pedido do Terreo):
    // medicamento antigo com saldo residual no Terreo nao entra (Andressa 09/11).
    .filter(item => !catalogoFarmacia || !activeStock ||
      ((stocksByItem.get(item.id) ?? {})[activeStock.code] !== undefined &&
        (['MAT/MED', 'Material Médico-Hospitalar'].includes(item.category as string) || SAT_T_SOROS.includes(item.id))))
    .filter(item =>
      searchTerm.trim() === '' ||
      normalizarBusca(item.name).includes(normalizarBusca(searchTerm)) ||
      normalizarBusca(item.code).includes(normalizarBusca(searchTerm))
    )
    .filter(item => !filters.categories?.length || filters.categories.includes(item.category))
    .filter(item => !filters.status?.length || filters.status.includes(statusLocal(item)))
    .filter(item => filters.minStock === undefined || getLocalQty(item) >= filters.minStock)
    .filter(item => filters.maxStock === undefined || getLocalQty(item) <= filters.maxStock)
    // Data de Validade: o campo ja existia nos filtros avancados, mas nenhuma
    // tela usava o valor — preenchia e nada acontecia. Compara com a validade
    // do lote exibido; item sem lote sai da lista quando ha filtro de data.
    .filter(item => {
      const range = filters.expiryDateRange
      if (!range?.start && !range?.end) return true
      const exp = getExpiry(item)
      if (!exp) return false
      if (range.start && exp < range.start.toISOString().slice(0, 10)) return false
      if (range.end && exp > range.end.toISOString().slice(0, 10)) return false
      return true
    })

  // Mede a largura real da tabela pra dar o mesmo curso a barra de cima.
  // Depende de `loading` porque enquanto carrega a tabela nem existe no DOM
  // (early return abaixo), e de filteredItems.length porque a largura muda
  // quando o conteudo muda. O ResizeObserver cobre o resto.
  useEffect(() => {
    const alvo = tableScrollRef.current
    if (!alvo) return
    const medir = () => setLarguraTabela(alvo.scrollWidth)
    medir()
    const ro = new ResizeObserver(medir)
    ro.observe(alvo)
    if (alvo.firstElementChild) ro.observe(alvo.firstElementChild)
    window.addEventListener('resize', medir)
    return () => { ro.disconnect(); window.removeEventListener('resize', medir) }
  }, [loading, filteredItems.length])

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <Loader2 className="w-8 h-8 text-primary-500 animate-spin mx-auto mb-4" />
          <p className="text-gray-500">Carregando itens...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <AlertCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
          <p className="text-red-500 mb-4">{error}</p>
          <Button onClick={loadItems}>Tentar Novamente</Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header — SEMPRE empilhado: titulo em cima full-width, botoes abaixo
          com flex-wrap. Nao usa flex-row porque comprimiam titulo em telas
          medias e o CAF ficava quebrado em varias linhas ("desconfigurado"). */}
      <div className="bg-white p-4 sm:p-6 rounded-xl shadow-sm border border-gray-100">
        <div className="flex flex-col gap-4 mb-6">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-blue-100 rounded-lg flex-shrink-0">
              <Pill className="w-6 h-6 text-blue-600" />
            </div>
            <div className="flex-1 min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold text-gray-900 leading-tight break-words">
                {locationName ? `Estoque — ${locationName}` : 'Itens da Farmácia'}
              </h1>
              <p className="text-xs sm:text-sm text-gray-500 mt-1">
                {isWarehouseStock ? 'Gestão do estoque de materiais' : 'Gestão avançada do estoque farmacêutico'}
              </p>
            </div>
          </div>
          {/* Barra de botoes — ocupa linha inteira abaixo do titulo,
              wrapa naturalmente em telas menores */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowImportDialog(true)}
            >
              <FileSpreadsheet className="w-4 h-4 mr-2" />
              Importar
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
            >
              <Download className="w-4 h-4 mr-2" />
              Exportar
            </Button>
            {/* Entrada e Saida agora aparecem em TODOS os estoques (CAF +
                satelites) e passam ?loc=<code> pra o form gravar no estoque
                CORRETO — antes iam sempre pra CAF, gerando erro reportado.
                O cadastro (catalogo) continua so no CAF, pq e um catalogo
                unico compartilhado por todos os estoques. */}
            {activeStock && (
              <>
                {/* "Nova Entrada" em TODOS os estoques de farmacia. Era so no
                    CAF, partindo da ideia de que satelite so recebe por
                    solicitacao/transferencia. Na pratica o satelite tambem faz
                    contagem fisica e precisa lancar o resultado — sem isto nao
                    havia como corrigir um saldo que a contagem mostrou MAIOR
                    que o sistema (a saida por ajuste so resolve o contrario).
                    A entrada e gravada no estoque ativo (?loc=), nunca no CAF. */}
                <Button
                  className="bg-emerald-600 hover:bg-emerald-700 text-white"
                  onClick={() => navigate(`/inventory/pharmacy/nf-entry?loc=${activeStock.code}`)}
                >
                  <FileText className="w-4 h-4 mr-2" />
                  Nova Entrada
                </Button>
                <Button
                  className="bg-red-600 hover:bg-red-700 text-white"
                  onClick={() => navigate(`/inventory/pharmacy/saida-lote?loc=${activeStock.code}`)}
                >
                  <PackageMinus className="w-4 h-4 mr-2" />
                  Registrar Saída
                </Button>
              </>
            )}
            {activeStock?.code === 'CAF' && (
              <Button
                variant="outline"
                onClick={() => navigate('/farmacia/catalogo')}
              >
                <Plus className="w-4 h-4 mr-2" />
                Cadastro
              </Button>
            )}
            <AdvancedFilters
              categories={categoriasReais}
              onFilterChange={setFilters}
              defaultFilters={filters}
            />
          </div>
        </div>

        <div className="relative">
          <Search className="w-4 h-4 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
          <Input
            placeholder="Buscar por nome, código..."
            className="pl-9"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>
        {(() => {
          const geral = valorDe(items)
          const filtrado = filteredItems.length !== items.length ? valorDe(filteredItems) : null
          return (
            <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-1 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-900">
              <span>
                Valor total do estoque{activeStock ? ` ${activeStock.name}` : ''}: <strong className="text-lg">{brl(geral.total)}</strong>
              </span>
              <span className="text-xs text-emerald-800">
                {items.length.toLocaleString('pt-BR')} itens ativos, {geral.comSaldo.toLocaleString('pt-BR')} com saldo neste estoque
                {geral.semPreco > 0 && <> · <strong>{geral.semPreco}</strong> sem valor (contam R$ 0)</>}
              </span>
              {filtrado && (
                <span className="text-xs text-emerald-800">Na lista filtrada: <strong>{brl(filtrado.total)}</strong></span>
              )}
            </div>
          )
        })()}
      </div>

      {/* Inventory Table — barra de rolagem sempre visivel embaixo, pra o
          usuario perceber que da pra rolar horizontal (a tabela tem ~15
          colunas e nao cabe em telas medias). */}
      {/* Barra de rolagem horizontal visivel (a tabela tem ~15 colunas e nao
          cabe na tela). Escopado na classe pra nao afetar outras telas. */}
      <style>{`
        .tabela-scroll-x { scrollbar-width: auto; scrollbar-color: rgba(71,85,105,0.7) rgba(100,116,139,0.15); }
        .tabela-scroll-x::-webkit-scrollbar { height: 14px; }
        .tabela-scroll-x::-webkit-scrollbar-track { background: rgba(100,116,139,0.15); border-radius: 7px; }
        .tabela-scroll-x::-webkit-scrollbar-thumb { background: rgba(71,85,105,0.7); border-radius: 7px; border: 3px solid transparent; background-clip: padding-box; }
        .tabela-scroll-x::-webkit-scrollbar-thumb:hover { background: rgba(51,65,85,0.9); background-clip: padding-box; }
      `}</style>
      {/* overflow-hidden no pai cortava a barra de rolagem do filho — por isso
          ela nao aparecia. Sem ele, a barra fica visivel embaixo da tabela. */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100">
        {/* Barra de rolagem de cima: so um espacador da largura da tabela.
            sticky pra nao sumir quando a lista e longa. */}
        <div
          ref={topScrollRef}
          onScroll={() => espelharScroll(topScrollRef.current, tableScrollRef.current)}
          className="overflow-x-scroll tabela-scroll-x sticky top-0 z-20 bg-white rounded-t-xl border-b border-gray-100"
          aria-hidden="true"
        >
          <div style={{ width: larguraTabela || '100%', height: 1 }} />
        </div>
        <div
          ref={tableScrollRef}
          onScroll={() => espelharScroll(tableScrollRef.current, topScrollRef.current)}
          className="overflow-auto pb-1 min-w-0 tabela-scroll-x max-h-[calc(100vh-180px)]"
        >
          <table className="w-full border-collapse min-w-[1400px]">
            {/* Títulos fixos ao rolar a lista (11/12/2026) */}
            <thead className="sticky top-0 z-10 shadow-[0_1px_0_0_#e5e7eb]">
              <tr className="bg-gray-50 border-b border-gray-100">
                <th
                  className="px-2 py-2 text-left text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('code')}
                >
                  <div className="flex items-center gap-1">
                    Código
                    {sortColumn === 'code' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th
                  className="px-2 py-2 text-left text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('name')}
                >
                  <div className="flex items-center gap-1">
                    Nome
                    {sortColumn === 'name' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th
                  className="px-2 py-2 text-left text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('category')}
                >
                  <div className="flex items-center gap-1">
                    Categoria
                    {sortColumn === 'category' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2 text-center text-xs font-medium text-gray-600 whitespace-nowrap">
                  Unidade
                </th>
                <th
                  className="px-2 py-2 text-left text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  title="Localização física (prateleira/seção) neste estoque"
                  onClick={() => handleSort('shelf_location')}
                >
                  <div className="flex items-center gap-1">
                    Local
                    {sortColumn === 'shelf_location' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2 text-left text-xs font-medium text-gray-600 whitespace-nowrap">
                  Lote
                </th>
                <th
                  className="px-2 py-2 text-left text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  title="Validade do lote exibido — ordena do mais próximo de vencer ao mais distante"
                  onClick={() => handleSort('expiry_date')}
                >
                  <div className="flex items-center gap-1">
                    Validade
                    {sortColumn === 'expiry_date' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2 text-right text-xs font-medium text-gray-600 whitespace-nowrap">
                  Última Compra
                </th>
                <th className="px-2 py-2 text-right text-xs font-medium text-gray-600 whitespace-nowrap">
                  Valor Ref.
                </th>
                <th
                  className="px-2 py-2 text-right text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('consumo')}
                >
                  <div className="flex items-center justify-end gap-1">
                    Consumo
                    {sortColumn === 'consumo' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th
                  className="px-2 py-2 text-right text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('current_stock')}
                  title={activeStock ? `Saldo no ${activeStock.name}` : 'Saldo global'}
                >
                  <div className="flex items-center justify-end gap-1">
                    Estoque {activeStock?.label ?? ''}
                    {sortColumn === 'current_stock' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2 text-left text-xs font-medium text-gray-600 whitespace-nowrap" title="Saldo nos outros estoques da farmacia">
                  Outros estoques
                </th>
                <th
                  className="px-2 py-2 text-right text-xs font-medium text-gray-600 cursor-pointer hover:bg-gray-100 whitespace-nowrap"
                  onClick={() => handleSort('min_stock')}
                >
                  <div className="flex items-center justify-end gap-1">
                    Mín.
                    {sortColumn === 'min_stock' && (
                      <ArrowUpDown className="w-3 h-3" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2 text-right text-xs font-medium text-gray-600 whitespace-nowrap">
                  Pto. Sup.
                </th>
                <th className="px-2 py-2 text-center text-xs font-medium text-gray-600 whitespace-nowrap">
                  Status
                </th>
                <th className="px-2 py-2 text-center text-xs font-medium text-gray-600 whitespace-nowrap">
                  Ações
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filteredItems.map((item) => {
                // Consumo calculado pelas prescrições (senão o informado no
                // cadastro). Mesma função do filtro, pra não divergir.
                const avgConsumption = consumoMensal(item)
                const supplyPoint = pontoDePedido(item)
                
                return (
                  <tr key={item.id}
                    className={(item as any).nao_padronizado ? 'bg-orange-100 hover:bg-orange-200' : 'hover:bg-gray-50'}
                    title={(item as any).nao_padronizado ? 'Medicamento não padronizado' : undefined}>
                    <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">{item.code}</td>
                    <td className="px-2 py-2 text-sm font-medium text-gray-900">
                      {item.name}
                      {(item as any).nao_padronizado && (
                        <span className="ml-1 inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-orange-500 text-white align-middle">NÃO PADRONIZADO</span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">{item.category}</td>
                    <td className="px-2 py-2 text-xs text-center text-gray-700 font-medium">{item.unit}</td>
                    <td className="px-2 py-2 text-xs whitespace-nowrap">
                      {!activeStock ? (
                        <span className="text-gray-300">—</span>
                      ) : canEditLocal ? (
                        <input
                          key={`${item.id}-${activeStock.code}-${getShelf(item)}`}
                          type="text"
                          defaultValue={getShelf(item)}
                          placeholder="—"
                          title="Local/prateleira neste estoque"
                          className="w-24 px-1.5 py-0.5 text-xs border border-transparent rounded hover:border-gray-200 focus:border-blue-400 focus:bg-white focus:outline-none bg-transparent"
                          onBlur={(e) => salvarShelf(item, e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                        />
                      ) : (
                        <span className="text-gray-600">{getShelf(item) || '—'}</span>
                      )}
                    </td>
                    {(() => {
                      // Lote selecionado (default FEFO = índice 0). Se houver
                      // múltiplos lotes, exibe um dropdown que permite trocar; a
                      // coluna Validade acompanha o lote escolhido.
                      const lots = lotsByItem.get(item.id) ?? []
                      const selectedIdx = selectedLotByItem.get(item.id) ?? 0
                      const currentLot = lots[selectedIdx] ?? lots[0]
                      // SEM fallback para item.batch_number/item.expiry_date:
                      // esses campos legados do item guardam o último lote já
                      // usado e continuavam sendo exibidos mesmo com o item
                      // zerado (sem nenhum lote com saldo neste local), dando a
                      // impressão de que havia lote. Item zerado agora mostra "—".
                      const batchDisplay = currentLot?.batch_number || '—'
                      const expiryDisplay = currentLot?.expiry_date || null
                      return (
                        <>
                          <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">
                            {lots.length > 1 ? (
                              <select
                                value={selectedIdx}
                                onChange={(e) => {
                                  const idx = Number(e.target.value)
                                  setSelectedLotByItem((prev) => {
                                    const next = new Map(prev)
                                    next.set(item.id, idx)
                                    return next
                                  })
                                }}
                                onClick={(e) => e.stopPropagation()}
                                className="h-7 px-1.5 py-0 text-xs font-medium bg-white border border-emerald-200 rounded hover:border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-500 cursor-pointer"
                                title={`${lots.length} lotes disponíveis — troque pra ver a validade correspondente`}
                              >
                                {lots.map((l, idx) => (
                                  <option key={`${l.batch_number}-${idx}`} value={idx}>
                                    {idx === 0 ? '★ ' : ''}{l.batch_number}
                                    {l.current_quantity ? ` (${l.current_quantity})` : ''}
                                    {l.consignado ? ' · CONSIGNADO' : ''}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="font-medium">{batchDisplay}</span>
                            )}
                          </td>
                          <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">
                            {expiryDisplay ? new Date(expiryDisplay + 'T00:00:00').toLocaleDateString('pt-BR') : '-'}
                          </td>
                        </>
                      )
                    })()}
                    <td className="px-2 py-2 text-xs text-right text-gray-600 whitespace-nowrap">
                      {(item as any).last_purchase_price != null
                        ? Number((item as any).last_purchase_price).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
                        : '-'}
                    </td>
                    <td className="px-2 py-2 text-xs text-right text-gray-600 whitespace-nowrap">
                      {(item as any).reference_price != null
                        ? Number((item as any).reference_price).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
                        : '-'}
                    </td>
                    <td className="px-2 py-2 text-xs text-right text-gray-600 whitespace-nowrap">
                      {Math.round(avgConsumption)} {item.unit}/mês
                    </td>
                    <td className="px-2 py-2 text-sm text-right font-medium whitespace-nowrap">
                      <button
                        onClick={() => setLotModalItem(item)}
                        className="inline-flex items-center gap-1 hover:text-blue-600 hover:underline cursor-pointer"
                        title="Ver lotes disponíveis"
                      >
                        {getLocalQty(item)} {item.unit}
                        {(lotsByItem.get(item.id) ?? []).length > 0 && (
                          <Layers className="w-3 h-3 text-blue-400" />
                        )}
                      </button>
                    </td>
                    <td className="px-2 py-2">
                      {(() => {
                        const bucket = stocksByItem.get(item.id) ?? {}
                        // Mostra os outros estoques da farmacia (exclui o local ativo — esse ja
                        // aparece na coluna principal). Sao 4 locais possiveis (CAF/SAT_1/SAT_2/SAT_T).
                        const OTHERS: Array<{ code: string; label: string }> = [
                          { code: 'CAF',   label: 'CAF' },
                          { code: 'SAT_1', label: 'S1'  },
                          { code: 'SAT_2', label: 'S2'  },
                          { code: 'SAT_T', label: 'ST'  },
                        ]
                        const list = OTHERS.filter((o) => o.code !== activeStock?.code)
                        const chip = (label: string, value: number) => (
                          <span
                            key={label}
                            className={`inline-flex items-center gap-0.5 px-1.5 py-0 text-[10px] rounded border whitespace-nowrap ${
                              value > 0
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                : 'bg-gray-50 border-gray-200 text-gray-400'
                            }`}
                            title={`${label}: ${value} ${item.unit}`}
                          >
                            <span className="font-medium">{label}</span>
                            <span>{value}</span>
                          </span>
                        )
                        return (
                          <div className="flex flex-wrap gap-0.5 justify-start">
                            {list.map((o) => chip(o.label, bucket[o.code] ?? 0))}
                          </div>
                        )
                      })()}
                    </td>
                    <td className="px-2 py-2 text-xs text-right text-gray-600 whitespace-nowrap">
                      {(() => {
                        const m = minimoDe(item)
                        const calc = catalogItemType === 'pharmacy' && !(Number(item.min_stock ?? 0) > 0)
                        const cd = consumoDiaById.get(item.id)
                        if (calc && !m) return <span className="text-gray-400" title="Sem dispensação nos últimos 90 dias">sem consumo</span>
                        return (
                          <span title={calc ? `${DIAS_PRAZO_FARMACIA} dias de consumo (${cd?.toLocaleString('pt-BR')}/dia nos últimos 90 dias)` : 'Informado no cadastro'}>
                            {m} {item.unit}
                          </span>
                        )
                      })()}
                    </td>
                    <td className="px-2 py-2 text-xs text-right text-gray-600 whitespace-nowrap">
                      {supplyPoint} {item.unit}
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex justify-center">
                        {(() => {
                          const localQty = getLocalQty(item)
                          if (localQty === 0)                     return <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-red-50 text-red-600 border border-red-200 whitespace-nowrap">Sem Estoque</span>
                          if (baixoNoMinimo(item))                return <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-yellow-50 text-yellow-600 border border-yellow-200 whitespace-nowrap">Estoque Baixo</span>
                          if (localQty <= supplyPoint)            return <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-blue-50 text-blue-600 border border-blue-200 whitespace-nowrap">Ponto Pedido</span>
                          return                                          <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-green-50 text-green-600 border border-green-200">Normal</span>
                        })()}
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex justify-center">
                        <div className="flex items-center gap-1">
                          {canEdit && (
                            <Button variant="outline" size="sm" onClick={() => handleEditItem(item)} title="Editar item" className="text-amber-600 border-amber-200 hover:bg-amber-50 h-8 px-2">
                              <Edit className="w-4 h-4" />
                            </Button>
                          )}
                          {/* Rotulo visivel: so o icone de olho ninguem descobria que
                              existe linha do tempo, entradas e saidas do item. */}
                          <Button variant="ghost" size="sm" onClick={() => navigate(`/inventory/${catalogItemType}/${item.id}`)} title="Linha do tempo, entradas e saídas do item" className="h-8 px-2 gap-1.5">
                            <History className="w-4 h-4" />
                            <span className="hidden sm:inline text-xs">Histórico</span>
                          </Button>
                          {canEdit && (
                            <Button variant="outline" size="sm" onClick={() => handleDelete(item)} title="Excluir" className="text-red-600 border-red-200 hover:bg-red-50 h-8 px-2">
                              <Trash2 className="w-4 h-4" />
                            </Button>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Import Dialog */}
      <ImportDialog
        type="pharmacy"
        open={showImportDialog}
        onOpenChange={setShowImportDialog}
        onSuccess={loadItems}
      />

      {/* Add Item Dialog */}
      <AddItemDialog
        type="pharmacy"
        open={showAddItemDialog}
        onOpenChange={setShowAddItemDialog}
        onSuccess={loadItems}
      />

      {/* Edit Stock Dialog */}
      {selectedItem && (
        <EditStockDialog
          item={selectedItem}
          type={catalogItemType}
          open={showEditStockDialog}
          onOpenChange={setShowEditStockDialog}
          onSuccess={() => {
            loadItems()
            setSelectedItem(null)
          }}
        />
      )}

      {/* Delete Item Dialog */}
      {selectedItem && (
        <DeleteItemDialog
          item={selectedItem}
          type="pharmacy"
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
          onSuccess={() => {
            loadItems()
            setSelectedItem(null)
          }}
        />
      )}

      {/* Edit Item Dialog */}
      {selectedItem && (
        <EditItemDialog
          item={selectedItem}
          type={catalogItemType}
          allowLotEdit={isWarehouseStock}
          locationId={effectiveLocationId}
          open={showEditItemDialog}
          onOpenChange={(open) => {
            setShowEditItemDialog(open)
            if (!open) setSelectedItem(null)
          }}
          onSuccess={() => {
            loadItems()
            setSelectedItem(null)
          }}
        />
      )}

      {/* Lot detail modal */}
      {lotModalItem && (() => {
        const lots = lotsByItem.get(lotModalItem.id) ?? []
        const today = Date.now()
        function expiryBand(d: string | null): { bg: string; text: string; label: string } {
          if (!d) return { bg: '#f9fafb', text: '#6b7280', label: '—' }
          const days = Math.floor((new Date(d + 'T00:00:00').getTime() - today) / 86400000)
          if (days < 0) return { bg: '#fef2f2', text: '#dc2626', label: 'Vencido' }
          if (days <= 30) return { bg: '#fef2f2', text: '#dc2626', label: `${days}d` }
          if (days <= 90) return { bg: '#fffbeb', text: '#d97706', label: `${days}d` }
          return { bg: '#f0fdf4', text: '#16a34a', label: `${days}d` }
        }
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ background: 'rgba(0,0,0,0.55)' }}
            onClick={() => setLotModalItem(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between px-5 py-4 border-b border-gray-100">
                <div>
                  <h2 className="text-base font-bold text-gray-900 flex items-center gap-2">
                    <Layers className="w-4 h-4 text-blue-500" />
                    Lotes — {lotModalItem.name}
                  </h2>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {/* Saldo DO LOCAL (item_stocks), não o current_stock global
                        do cadastro — este último mostrava, por exemplo, "-1 Un"
                        no Satélite enquanto a linha da tabela exibia "1 Un". */}
                    Estoque{activeStock ? ` no ${activeStock.label}` : ' total'}:{' '}
                    <strong>{getLocalQty(lotModalItem)} {lotModalItem.unit}</strong> · {lots.length} lote(s) rastreado(s)
                  </p>
                </div>
                <button
                  onClick={() => setLotModalItem(null)}
                  className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="overflow-y-auto max-h-80 px-5 py-3 space-y-2">
                {lots.length === 0 ? (
                  <p className="text-sm text-gray-500 py-4 text-center">Nenhum lote rastreado para este item.</p>
                ) : (
                  lots.map((lot, idx) => {
                    const band = expiryBand(lot.expiry_date)
                    return (
                      <div
                        key={`${lot.batch_number}-${idx}`}
                        className="flex items-center justify-between gap-3 p-3 rounded-xl border text-sm"
                        style={{ background: band.bg, borderColor: band.bg === '#f9fafb' ? '#e5e7eb' : band.bg }}
                      >
                        <div className="flex items-center gap-2">
                          {idx === 0 && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 border border-emerald-200 font-semibold">FEFO</span>
                          )}
                          <span className="font-semibold text-gray-900">Lote {lot.batch_number}</span>
                          {lot.consignado && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 font-bold"
                              title="Lote consignado: está na CAF mas pertence ao fornecedor"
                            >
                              CONSIGNADO
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-4 text-xs">
                          <span className="text-gray-600">
                            Val.: {lot.expiry_date ? new Date(lot.expiry_date + 'T00:00:00').toLocaleDateString('pt-BR') : '—'}
                          </span>
                          <span className="font-medium px-2 py-0.5 rounded-full" style={{ color: band.text, background: band.bg === '#f9fafb' ? '#f3f4f6' : undefined }}>
                            {band.label}
                          </span>
                          <span className="font-bold text-gray-800">{lot.current_quantity} {lotModalItem.unit}</span>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
              <div className="px-5 py-3 border-t border-gray-100 flex justify-end">
                <Button size="sm" variant="outline" onClick={() => setLotModalItem(null)}>Fechar</Button>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}