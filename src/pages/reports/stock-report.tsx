import { useState, useEffect, useMemo } from 'react'
import {
  Package2, Pill, Download, Search, AlertTriangle,
  ChevronDown, ChevronUp, Filter, Printer
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTheme } from '@/contexts/theme'
import { useModule } from '@/contexts/module'
import { supabase } from '@/lib/supabase'
import * as XLSX from 'xlsx'
import { saveAs } from 'file-saver'
import { format } from 'date-fns'
import { buscarTodas, normalizarBusca } from '@/lib/utils/seguro'

interface StockItem {
  id: string
  code: string | null
  name: string
  category: string | null
  unit: string | null
  current_stock: number
  min_stock: number
  price: number | null
  last_purchase_price?: number | null
  reference_price?: number | null
  // Farmacia: saldo por local (codigo do local -> quantidade), de item_stocks
  porLocal?: Record<string, number>
  is_active: boolean
  batch_number?: string | null
  expiry_date?: string | null
  // Farmacia: classes do cadastro (curativo, sgv...) para o valor por categoria
  medication_class?: string | null
  medication_classes?: string[] | null
}

// Lote com saldo, do MESMO estoque que o relatorio soma (todos os estoques da
// farmacia: CAF + satelites; almoxarifado central no almox) — senao a soma dos
// lotes nao bate com o "Estoque Atual". Pedido de 22/09/2026: exportar lote e validade.
// consignado: lote de consignação (CAF). Fica marcado em tudo que o relatório mostra (11/12/2026).
interface LoteSaldo { lote: string; validade: string | null; qtd: number; consignado?: boolean }

const dataBR = (d: string | null | undefined) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '')
const textoLotes = (ls: LoteSaldo[]) =>
  ls.map((l) => `${l.consignado ? '[CONSIGNADO] ' : ''}${l.lote}${l.validade ? ` (${dataBR(l.validade)})` : ''}: ${l.qtd}`).join('; ')
const qtdConsignada = (ls: LoteSaldo[]) => ls.reduce((a, l) => a + (l.consignado ? l.qtd : 0), 0)
const validadeMaisProxima = (ls: LoteSaldo[]) =>
  ls.map((l) => l.validade).filter(Boolean).sort()[0] ?? null

// Valor por categoria (Andressa e Cris 13/10): cada item da farmacia cai em UM
// grupo, senao o item com duas classes seria somado duas vezes. Alto Custo e
// categoria do cadastro; Inflamavel, Higiene, SGV e Curativo sao classes (nessa
// ordem de prioridade); o resto pela categoria.
const GRUPOS_FARMACIA = ['Medicamento', 'Curativo', 'Solução de Grande Volume', 'Inflamável', 'Higiene e Limpeza', 'Alto Custo', 'Outros materiais'] as const
type GrupoFarmacia = typeof GRUPOS_FARMACIA[number]
function grupoFarmacia(i: StockItem): GrupoFarmacia {
  const cat = String(i.category ?? '').toUpperCase()
  const classes = (i.medication_classes && i.medication_classes.length ? i.medication_classes : [i.medication_class ?? ''])
  if (cat.startsWith('MEDICAMENTO ALTO CUSTO')) return 'Alto Custo'
  if (classes.includes('inflamavel')) return 'Inflamável'
  if (classes.includes('higiene_limpeza')) return 'Higiene e Limpeza'
  if (classes.includes('sgv')) return 'Solução de Grande Volume'
  if (classes.includes('curativo')) return 'Curativo'
  if (cat.startsWith('MEDICAMENTO')) return 'Medicamento'
  if (cat.startsWith('HIGIENE')) return 'Higiene e Limpeza'
  return 'Outros materiais'
}

type SortField = 'name' | 'code' | 'category' | 'current_stock' | 'min_stock' | 'status'
type SortDir = 'asc' | 'desc'
type StockFilter = 'all' | 'com_saldo' | 'normal' | 'low' | 'critical' | 'out'

function getStockStatus(item: StockItem) {
  if (item.current_stock === 0) return { label: 'Sem Estoque', color: '#ef4444', bg: 'rgba(239,68,68,0.12)', key: 'out' }
  if (item.current_stock <= item.min_stock * 0.5) return { label: 'Crítico', color: '#f97316', bg: 'rgba(249,115,22,0.12)', key: 'critical' }
  if (item.current_stock <= item.min_stock) return { label: 'Estoque Baixo', color: '#eab308', bg: 'rgba(234,179,8,0.12)', key: 'low' }
  return { label: 'Normal', color: '#22c55e', bg: 'rgba(34,197,94,0.12)', key: 'normal' }
}

interface StockReportProps {
  type: 'pharmacy' | 'warehouse'
}

export function StockReport({ type }: StockReportProps) {
  const { mode } = useTheme()
  const [items, setItems] = useState<StockItem[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [stockFilter, setStockFilter] = useState<StockFilter>('all')
  const [grupoFilter, setGrupoFilter] = useState<GrupoFarmacia | 'all'>('all')
  const [sortField, setSortField] = useState<SortField>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [lotes, setLotes] = useState<Map<string, LoteSaldo[]>>(new Map())
  const [erro, setErro] = useState<string | null>(null)
  // Farmacia: locais (CAF, SAT_1, SAT_2, SAT_T) na ordem das colunas
  const [locais, setLocais] = useState<Array<{ id: string; code: string }>>([])
  // Farmácia: relatório de UM estoque (o do topo) ou de todos. Pedido da
  // Andressa (09/10): total, status, valor e lotes eram a soma das satélites.
  const { activeStock } = useModule()
  const [estoqueSel, setEstoqueSel] = useState<string>(() =>
    type === 'pharmacy' && activeStock && ['CAF', 'SAT_1', 'SAT_2', 'SAT_T'].includes(activeStock.code) ? activeStock.code : 'TODOS')
  const NOME_ESTOQUE: Record<string, string> = { CAF: 'CAF', SAT_1: 'Satélite 1', SAT_2: 'Satélite 2', SAT_T: 'Satélite Térreo', TODOS: 'Todos os estoques' }

  const table = type === 'pharmacy' ? 'pharmacy_items' : 'warehouse_items'
  const title = type === 'pharmacy' ? `Relatório de Estoque — Farmácia (${NOME_ESTOQUE[estoqueSel] ?? estoqueSel})` : 'Relatório de Estoque — Almoxarifado'
  const Icon = type === 'pharmacy' ? Pill : Package2

  const txt = mode === 'dark' ? '#e8f0ec' : '#0d2e1c'
  const txtSec = mode === 'dark' ? 'rgba(255,255,255,0.7)' : 'rgba(13,46,28,0.65)'
  const txtMut = mode === 'dark' ? 'rgba(255,255,255,0.4)' : 'rgba(13,46,28,0.4)'

  const glass: React.CSSProperties = {
    background: mode === 'dark' ? 'rgba(10,15,20,0.55)' : 'rgba(255,255,255,0.65)',
    backdropFilter: 'blur(30px)',
    WebkitBackdropFilter: 'blur(30px)',
    border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.5)'}`,
    borderRadius: 16,
  }

  const inputStyle: React.CSSProperties = {
    background: mode === 'dark' ? 'rgba(0,0,0,0.3)' : 'rgba(255,255,255,0.5)',
    border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'}`,
    borderRadius: 10, padding: '8px 12px', fontSize: 14,
    color: txt, outline: 'none',
  }

  useEffect(() => { loadItems() }, [estoqueSel])

  async function loadItems() {
    setLoading(true)
    setErro(null)
    try {
      const data = await buscarTodas<StockItem>((de, ate) =>
        supabase
          .from(table)
          .select('id, code, name, category, unit, current_stock, min_stock, price, last_purchase_price, is_active, batch_number, expiry_date'
            + (type === 'pharmacy' ? ', medication_class, medication_classes, reference_price' : ''))
          .eq('is_active', true)
          .order('name')
          .order('id')
          .range(de, ate) as unknown as PromiseLike<{ data: StockItem[] | null; error: unknown }>
      )

      // Locais do relatorio: farmacia = CAF + satelites; almox = ALMOX.
      const { data: locs, error: eLoc } = await supabase
        .from('stock_locations')
        .select('id, code')
        .in('code', type === 'pharmacy' ? (estoqueSel === 'TODOS' ? ['CAF', 'SAT_1', 'SAT_2', 'SAT_T'] : [estoqueSel]) : ['ALMOX'])
        .order('code')
      if (eLoc) throw eLoc
      const listaLocais = (locs || []) as Array<{ id: string; code: string }>

      if (type === 'pharmacy') {
        // O saldo da farmacia mora em item_stocks por local. pharmacy_items
        // .current_stock e so o da CAF: o relatorio mostrava so a CAF.
        type Saldo = { item_id: string; location_id: string; quantity: number }
        const saldos = await buscarTodas<Saldo>((de, ate) =>
          supabase
            .from('item_stocks')
            .select('item_id, location_id, quantity')
            .eq('item_type', 'pharmacy')
            .in('location_id', listaLocais.map((l) => l.id))
            .order('id')
            .range(de, ate) as unknown as PromiseLike<{ data: Saldo[] | null; error: unknown }>
        )
        const codigoPorId = new Map(listaLocais.map((l) => [l.id, l.code]))
        const porItem = new Map<string, Record<string, number>>()
        for (const s of saldos) {
          const m = porItem.get(s.item_id) ?? {}
          const cod = codigoPorId.get(s.location_id) ?? '?'
          m[cod] = (m[cod] ?? 0) + Number(s.quantity || 0)
          porItem.set(s.item_id, m)
        }
        for (const it of data) {
          const m = porItem.get(it.id) ?? {}
          it.porLocal = m
          it.current_stock = Object.values(m).reduce((a, b) => a + b, 0)
        }
      }

      setLocais(listaLocais)
      setItems(data)
      await loadLotes(listaLocais.map((l) => l.id))
    } catch (e) {
      console.error('Error loading items:', e)
      setErro('Não foi possível carregar o relatório de estoque. Verifique a conexão e tente de novo.')
      setItems([])
    } finally {
      setLoading(false)
    }
  }

  // Lotes com saldo do estoque do relatorio. Paginado: o Supabase devolve no
  // maximo 1000 linhas por consulta.
  async function loadLotes(locationIds: string[]) {
    type LinhaLote = { id: string; item_id: string; batch_number: string | null; expiry_date: string | null; current_quantity: number; consignado: boolean }
    const mapa = new Map<string, LoteSaldo[]>()
    if (locationIds.length) {
      const linhas = await buscarTodas<LinhaLote>((de, ate) =>
        supabase.from('expiry_tracking')
          .select('id, item_id, batch_number, expiry_date, current_quantity, consignado')
          .in('location_id', locationIds).gt('current_quantity', 0)
          .order('expiry_date', { ascending: true, nullsFirst: false })
          .order('id')
          .range(de, ate) as unknown as PromiseLike<{ data: LinhaLote[] | null; error: unknown }>
      )
      for (const r of linhas) {
        const lista = mapa.get(r.item_id) || []
        lista.push({ lote: r.batch_number || 's/ lote', validade: r.expiry_date, qtd: Number(r.current_quantity), consignado: !!r.consignado })
        mapa.set(r.item_id, lista)
      }
    }
    setLotes(mapa)
  }

  // Preco para valor em estoque: price esta vazio em todo o cadastro da
  // farmacia e em metade do almox -> ultimo preco de compra.
  // Farmacia (Andressa 21/10): ultima compra -> valor referencial -> preco,
  // pulando zero (ultima compra gravada 0 nao e "sem preco" para o ??).
  const precoDe = (i: StockItem) => type === 'pharmacy'
    ? (Number(i.last_purchase_price) || Number(i.reference_price) || Number(i.price) || 0)
    : (Number(i.last_purchase_price ?? i.price ?? 0) || 0)

  // Item sem lote cadastrado: usa o lote/validade gravados no proprio item
  // (modelo antigo do almox), quando houver.
  function lotesDoItem(item: StockItem): LoteSaldo[] {
    const ls = lotes.get(item.id)
    if (ls && ls.length) return ls
    if (item.batch_number || item.expiry_date) {
      return [{ lote: item.batch_number || 's/ lote', validade: item.expiry_date ?? null, qtd: item.current_stock }]
    }
    return []
  }

  const categories = useMemo(() => {
    const cats = new Set(items.map(i => i.category ?? ''))
    return Array.from(cats).sort((a, b) => a.localeCompare(b))
  }, [items])

  const filteredItems = useMemo(() => {
    let result = [...items]

    if (search.trim()) {
      // code/category podem ser nulos (itens sem codigo): antes
      // i.code.toLowerCase() derrubava a tela inteira ao buscar.
      const q = normalizarBusca(search)
      result = result.filter(i => normalizarBusca(i.name).includes(q) || normalizarBusca(i.code).includes(q))
    }

    if (categoryFilter !== 'all') {
      result = result.filter(i => (i.category ?? '') === categoryFilter)
    }

    if (type === 'pharmacy' && grupoFilter !== 'all') {
      result = result.filter(i => grupoFarmacia(i) === grupoFilter)
    }

    if (stockFilter === 'com_saldo') {
      // Só itens com saldo (Andressa, 09/10)
      result = result.filter(i => Number(i.current_stock) > 0)
    } else if (stockFilter !== 'all') {
      result = result.filter(i => getStockStatus(i).key === stockFilter)
    }

    result.sort((a, b) => {
      let cmp = 0
      switch (sortField) {
        case 'name': cmp = (a.name ?? '').localeCompare(b.name ?? ''); break
        case 'code': cmp = (a.code ?? '').localeCompare(b.code ?? ''); break
        case 'category': cmp = (a.category ?? '').localeCompare(b.category ?? ''); break
        case 'current_stock': cmp = a.current_stock - b.current_stock; break
        case 'min_stock': cmp = a.min_stock - b.min_stock; break
        case 'status': cmp = a.current_stock / Math.max(a.min_stock, 1) - b.current_stock / Math.max(b.min_stock, 1); break
      }
      return sortDir === 'asc' ? cmp : -cmp
    })

    return result
  }, [items, search, categoryFilter, grupoFilter, stockFilter, sortField, sortDir])

  // Stats
  const stats = useMemo(() => {
    const total = items.length
    const normal = items.filter(i => getStockStatus(i).key === 'normal').length
    const low = items.filter(i => getStockStatus(i).key === 'low').length
    const critical = items.filter(i => getStockStatus(i).key === 'critical').length
    const out = items.filter(i => getStockStatus(i).key === 'out').length
    const totalValue = items.reduce((sum, i) => sum + (i.current_stock * precoDe(i)), 0)
    return { total, normal, low, critical, out, totalValue }
  }, [items])

  // Farmacia: valor em estoque por grupo, do estoque escolhido no topo.
  const valorPorGrupo = useMemo(() => {
    if (type !== 'pharmacy') return []
    const acc = new Map<GrupoFarmacia, { itens: number; comSaldo: number; valor: number }>()
    for (const i of items) {
      const g = grupoFarmacia(i)
      const a = acc.get(g) ?? { itens: 0, comSaldo: 0, valor: 0 }
      a.itens += 1
      if (Number(i.current_stock) > 0) a.comSaldo += 1
      a.valor += i.current_stock * precoDe(i)
      acc.set(g, a)
    }
    return GRUPOS_FARMACIA.filter((g) => acc.has(g)).map((g) => ({ grupo: g, ...acc.get(g)! }))
  }, [items, type])
  const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  // Folha so com o valor por categoria, para levar a coordenacao (Cris 13/10).
  function imprimirValorPorCategoria() {
    const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    const linhas = valorPorGrupo.map((g) =>
      `<tr><td>${esc(g.grupo)}</td><td class="n">${g.comSaldo}</td><td class="n">${g.itens}</td><td class="n">${brl(g.valor)}</td></tr>`).join('')
    const comSaldo = valorPorGrupo.reduce((a, g) => a + g.comSaldo, 0)
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Valor em estoque por categoria</title>
<style>body{font-family:Arial,sans-serif;margin:32px;color:#111}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 16px;color:#555;font-size:13px}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{border:1px solid #ccc;padding:8px}th{background:#f2f2f2;text-align:left}
td.n,th.n{text-align:right}tfoot td{font-weight:bold;background:#fafafa}</style></head><body>
<h1>Farmácia HECC · Valor em estoque por categoria</h1>
<p>Estoque: ${esc(NOME_ESTOQUE[estoqueSel] ?? estoqueSel)} · Gerado em ${format(new Date(), "dd/MM/yyyy 'às' HH:mm")} · Valor pelo último preço de compra</p>
<table><thead><tr><th>Categoria</th><th class="n">Itens com saldo</th><th class="n">Itens</th><th class="n">Valor em estoque</th></tr></thead>
<tbody>${linhas}</tbody><tfoot><tr><td>TOTAL</td><td class="n">${comSaldo}</td><td class="n">${stats.total}</td><td class="n">${brl(stats.totalValue)}</td></tr></tfoot></table>
<script>window.onload=function(){window.print()}</script></body></html>`
    const w = window.open('', '_blank')
    if (!w) return
    w.document.write(html)
    w.document.close()
  }

  function toggleSort(field: SortField) {
    if (sortField === field) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    } else {
      setSortField(field)
      setSortDir('asc')
    }
  }

  const SortIcon = ({ field }: { field: SortField }) => {
    if (sortField !== field) return <ChevronDown size={12} style={{ opacity: 0.3 }} />
    return sortDir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />
  }

  function exportToExcel() {
    const data = filteredItems.map(item => {
      const status = getStockStatus(item)
      const linha: Record<string, string | number> = {
        'Código': item.code ?? '',
        'Nome': item.name,
        'Categoria': item.category ?? '',
        ...(type === 'pharmacy' ? { 'Grupo de valor': grupoFarmacia(item) } : {}),
        'Unidade': item.unit ?? '',
        'Estoque Atual': item.current_stock,
        'Estoque Mínimo': item.min_stock,
        'Preço Unit.': precoDe(item),
        'Valor Total': item.current_stock * precoDe(item),
        'Status': status.label,
        'Lotes': textoLotes(lotesDoItem(item)),
        'Qtd consignada (não é do hospital)': qtdConsignada(lotesDoItem(item)),
        'Validade mais próxima': dataBR(validadeMaisProxima(lotesDoItem(item))),
      }
      // Farmacia: saldo de cada estoque (CAF, SAT_1, SAT_2, SAT_T), no fim
      if (type === 'pharmacy') {
        for (const l of locais) linha[`Saldo ${l.code}`] = item.porLocal?.[l.code] ?? 0
      }
      return linha
    })

    const ws = XLSX.utils.json_to_sheet(data)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Estoque')

    // Farmacia: aba "Valor por categoria" (do estoque escolhido, sem filtro).
    if (type === 'pharmacy' && valorPorGrupo.length) {
      const resumo = [
        ...valorPorGrupo.map((g) => ({ 'Categoria': g.grupo, 'Itens': g.itens, 'Itens com saldo': g.comSaldo, 'Valor em estoque': g.valor })),
        { 'Categoria': 'TOTAL', 'Itens': stats.total, 'Itens com saldo': valorPorGrupo.reduce((a, g) => a + g.comSaldo, 0), 'Valor em estoque': stats.totalValue },
      ]
      const wsRes = XLSX.utils.json_to_sheet(resumo)
      wsRes['!cols'] = [{ wch: 28 }, { wch: 8 }, { wch: 16 }, { wch: 18 }]
      const fx = XLSX.utils.decode_range(wsRes['!ref'] || 'A1')
      for (let r = 1; r <= fx.e.r; r++) {
        const cel = wsRes[XLSX.utils.encode_cell({ r, c: 3 })]
        if (cel && typeof cel.v === 'number') cel.z = '#,##0.00'
      }
      XLSX.utils.book_append_sheet(wb, wsRes, 'Valor por categoria')
    }

    // Aba "Por lote": uma linha por lote com saldo, ordenada por validade.
    const porLote = filteredItems.flatMap((item) =>
      lotesDoItem(item).map((l) => ({
        'Código': item.code ?? '',
        'Nome': item.name,
        'Unidade': item.unit ?? '',
        'Lote': l.lote,
        'Validade': dataBR(l.validade),
        'Quantidade no lote': l.qtd,
        'Consignado': l.consignado ? 'SIM - CONSIGNADO' : 'Não',
      })))
    if (porLote.length) {
      const wsLote = XLSX.utils.json_to_sheet(porLote)
      wsLote['!cols'] = [{ wch: 20 }, { wch: 55 }, { wch: 8 }, { wch: 18 }, { wch: 12 }, { wch: 18 }, { wch: 18 }]
      if (wsLote['!ref']) wsLote['!autofilter'] = { ref: wsLote['!ref'] }
      XLSX.utils.book_append_sheet(wb, wsLote, 'Por lote')
    }

    // Formatacao (queixa de 22/09/2026: planilha "mal formatada"): largura por
    // coluna, filtro no cabecalho e dinheiro com 2 casas.
    ws['!cols'] = [
      { wch: 20 }, { wch: 55 }, { wch: 22 }, ...(type === 'pharmacy' ? [{ wch: 24 }] : []), { wch: 8 }, { wch: 13 }, { wch: 13 },
      { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 60 }, { wch: 22 }, { wch: 20 },
    ]
    if (ws['!ref']) ws['!autofilter'] = { ref: ws['!ref'] }
    const faixa = XLSX.utils.decode_range(ws['!ref'] || 'A1')
    for (let r = 1; r <= faixa.e.r; r++) {
      for (const c of (type === 'pharmacy' ? [7, 8] : [6, 7])) {
        const cel = ws[XLSX.utils.encode_cell({ r, c })]
        if (cel && typeof cel.v === 'number') cel.z = '#,##0.00'
      }
    }

    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
    const blob = new Blob([buf], { type: 'application/octet-stream' })
    const dateStr = format(new Date(), 'yyyy-MM-dd')
    saveAs(blob, `relatorio_estoque_${type}_${dateStr}.xlsx`)
  }

  const colunas = 7 + (type === 'pharmacy' ? locais.length : 0)

  const statCards = [
    { label: 'Total de Itens', value: stats.total, color: txt, filter: 'all' as StockFilter },
    { label: 'Com saldo', value: items.filter(i => Number(i.current_stock) > 0).length, color: '#0ea5e9', filter: 'com_saldo' as StockFilter },
    { label: 'Normal', value: stats.normal, color: '#22c55e', filter: 'normal' as StockFilter },
    { label: 'Estoque Baixo', value: stats.low, color: '#eab308', filter: 'low' as StockFilter },
    { label: 'Crítico', value: stats.critical, color: '#f97316', filter: 'critical' as StockFilter },
    { label: 'Sem Estoque', value: stats.out, color: '#ef4444', filter: 'out' as StockFilter },
  ]

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg" style={{ background: mode === 'dark' ? 'rgba(45,180,140,0.15)' : 'rgba(16,185,129,0.12)' }}>
            <Icon size={20} style={{ color: mode === 'dark' ? '#5ee8b8' : '#059669' }} />
          </div>
          <div>
            <h1 className="text-xl font-bold" style={{ color: txt }}>{title}</h1>
            <p className="text-sm" style={{ color: txtSec }}>
              {filteredItems.length} de {items.length} itens | Gerado em {format(new Date(), "dd/MM/yyyy 'as' HH:mm")}
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          {/* CSV removido daqui (22/09/2026): separado por ';', o Excel em
              ingles jogava tudo numa coluna so. O .xlsx abre certo em qualquer
              idioma e traz a aba "Por lote". */}
          <Button size="sm" className="bg-primary-500 hover:bg-primary-600 text-white" onClick={exportToExcel}>
            <Download size={14} className="mr-1" /> Excel
          </Button>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        {statCards.map((s) => (
          <button
            key={s.label}
            onClick={() => setStockFilter(stockFilter === s.filter ? 'all' : s.filter)}
            className="p-4 rounded-xl text-left transition-all"
            style={{
              ...glass,
              outline: stockFilter === s.filter ? `2px solid ${s.color}` : 'none',
              cursor: 'pointer',
            }}
          >
            <div className="text-2xl font-bold" style={{ color: s.color }}>{s.value}</div>
            <div className="text-xs font-medium mt-1" style={{ color: txtSec }}>{s.label}</div>
          </button>
        ))}
      </div>

      {/* Farmacia: valor por categoria (clique filtra a lista) */}
      {type === 'pharmacy' && valorPorGrupo.length > 0 && (
        <div className="p-4 rounded-xl" style={glass}>
          <div className="flex items-center justify-between mb-3">
            <div className="text-sm font-semibold" style={{ color: txt }}>Valor por categoria · {NOME_ESTOQUE[estoqueSel] ?? estoqueSel}</div>
            <div className="flex items-center gap-3">
              <div className="text-sm" style={{ color: txtSec }}>Total: <strong style={{ color: txt }}>{brl(stats.totalValue)}</strong></div>
              <Button size="sm" variant="outline" onClick={imprimirValorPorCategoria}>
                <Printer size={14} className="mr-1" /> Imprimir
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
            {valorPorGrupo.map((g) => (
              <button
                key={g.grupo}
                onClick={() => setGrupoFilter(grupoFilter === g.grupo ? 'all' : g.grupo)}
                className="p-3 rounded-lg text-left transition-all"
                style={{
                  background: mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.025)',
                  outline: grupoFilter === g.grupo ? '2px solid #10b981' : 'none',
                  cursor: 'pointer',
                }}
                title="Clique para filtrar a lista por esta categoria"
              >
                <div className="text-xs font-medium" style={{ color: txtSec }}>{g.grupo}</div>
                <div className="text-lg font-bold mt-1" style={{ color: txt }}>{brl(g.valor)}</div>
                <div className="text-xs mt-1" style={{ color: txtMut }}>{g.comSaldo} com saldo de {g.itens} itens</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {erro && (
        <div className="flex items-center justify-between gap-3 p-4 rounded-xl text-sm" style={{ background: 'rgba(239,68,68,0.12)', color: '#ef4444' }}>
          <span>{erro}</span>
          <Button size="sm" variant="outline" onClick={loadItems} disabled={loading}>Tentar de novo</Button>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 p-4 rounded-xl" style={glass}>
        <div className="relative flex-1 min-w-[200px]">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: txtMut }} />
          <input
            type="text"
            placeholder="Buscar por nome ou código..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ ...inputStyle, paddingLeft: 34, width: '100%' }}
          />
        </div>
        <div className="flex items-center gap-2">
          <Filter size={14} style={{ color: txtMut }} />
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={inputStyle}>
            <option value="all">Todas as categorias</option>
            {categories.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        {type === 'pharmacy' && (
          <select value={estoqueSel} onChange={(e) => setEstoqueSel(e.target.value)} style={inputStyle} title="Estoque do relatório">
            {['CAF', 'SAT_1', 'SAT_2', 'SAT_T', 'TODOS'].map((c) => <option key={c} value={c}>{NOME_ESTOQUE[c]}</option>)}
          </select>
        )}
      </div>

      {/* Table */}
      <div className="rounded-xl overflow-hidden" style={glass}>
        <table className="w-full">
          <thead>
            <tr style={{ borderBottom: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'}` }}>
              {[
                { label: 'Código', field: 'code' as SortField },
                { label: 'Nome', field: 'name' as SortField },
                { label: 'Categoria', field: 'category' as SortField },
                { label: 'Unidade', field: null },
                ...(type === 'pharmacy' ? locais.map((l) => ({ label: l.code, field: null })) : []),
                { label: type === 'pharmacy' ? 'Total' : 'Estoque Atual', field: 'current_stock' as SortField },
                { label: 'Estoque Mínimo', field: 'min_stock' as SortField },
                { label: 'Status', field: 'status' as SortField },
              ].map((col) => (
                <th
                  key={col.label}
                  onClick={col.field ? () => toggleSort(col.field!) : undefined}
                  className={`text-left px-4 py-3 text-xs font-semibold uppercase tracking-wider ${col.field ? 'cursor-pointer select-none' : ''}`}
                  style={{ color: txtMut }}
                >
                  <div className="flex items-center gap-1">
                    {col.label}
                    {col.field && <SortIcon field={col.field} />}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={colunas} className="text-center py-12" style={{ color: txtMut }}>Carregando...</td></tr>
            ) : erro ? (
              <tr><td colSpan={colunas} className="text-center py-12" style={{ color: '#ef4444' }}>Dados não carregados</td></tr>
            ) : filteredItems.length === 0 ? (
              <tr><td colSpan={colunas} className="text-center py-12" style={{ color: txtMut }}>Nenhum item encontrado</td></tr>
            ) : (
              filteredItems.map((item, i) => {
                const status = getStockStatus(item)
                return (
                  <tr
                    key={item.id}
                    style={{
                      borderBottom: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)'}`,
                      background: i % 2 === 0 ? (mode === 'dark' ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.015)') : 'transparent',
                    }}
                  >
                    <td className="px-4 py-3 text-sm" style={{ color: txtMut }}>{item.code}</td>
                    <td className="px-4 py-3 text-sm font-medium" style={{ color: txt }}>
                      {item.name}
                      {qtdConsignada(lotesDoItem(item)) > 0 && (
                        <span
                          className="ml-2 inline-block text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 align-middle"
                          title="Parte deste saldo é CONSIGNADA: está na CAF mas pertence ao fornecedor"
                        >
                          CONSIGNADO: {qtdConsignada(lotesDoItem(item))}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm" style={{ color: txtSec }}>{item.category}</td>
                    <td className="px-4 py-3 text-sm" style={{ color: txtMut }}>{item.unit}</td>
                    {type === 'pharmacy' && locais.map((l) => (
                      <td key={l.code} className="px-4 py-3 text-sm" style={{ color: txtSec }}>{item.porLocal?.[l.code] ?? 0}</td>
                    ))}
                    <td className="px-4 py-3 text-sm font-bold" style={{ color: status.key === 'normal' ? txt : status.color }}>
                      {item.current_stock}
                    </td>
                    <td className="px-4 py-3 text-sm" style={{ color: txtSec }}>{item.min_stock}</td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium" style={{
                        background: status.bg,
                        color: status.color,
                      }}>
                        {status.key !== 'normal' && <AlertTriangle size={10} />}
                        {status.label}
                      </span>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Summary */}
      {stats.totalValue > 0 && (
        <div className="text-sm text-right" style={{ color: txtMut }}>
          Valor estimado em estoque: <strong style={{ color: txt }}>R$ {stats.totalValue.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</strong>
        </div>
      )}
    </div>
  )
}

// Pharmacy Stock Report Page
export function PharmacyStockReport() {
  return <StockReport type="pharmacy" />
}

// Warehouse Stock Report Page
export function WarehouseStockReport() {
  return <StockReport type="warehouse" />
}
